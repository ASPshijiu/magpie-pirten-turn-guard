import { open } from 'node:fs/promises'
import { inScope } from './config.mjs'
import { digest, finalReply, findRollout, isLocalCodexUsage, isModelRoute, threadLines } from './handoff.mjs'

// The gateway records model round trips, not individual tools in a parallel batch.
// Keep only counters and fingerprints, committed together with the usage offset.
export function trackUsage(progress, row, mac, preferences, now) {
  if ((row.kind && row.kind !== 'compact') || (row.thread_id && row.thread_id !== row.session)) return
  const belay = mac?.belay && row.agent === 'belay'
  if (!isLocalCodexUsage(row, belay ? 'belay' : {includeGuard:true})) return
  const endpoint = typeof row.ep === 'string' && row.ep.split(' → ')[0]
  if (endpoint !== '/v1/responses' && !(mac && endpoint === '/backend-api/codex/responses')) return
  const startedAt = Date.parse(row.t)
  const ended = startedAt + Number(row.ms)
  if (!Number.isFinite(ended) || ended < startedAt || ended > now + 60_000) return
  const provider = row.provider, id = row.session
  const key = provider + ':' + id
  const previous = progress.get(key)
  const success = row.status === 200 && (!row.upstream_status || row.upstream_status === 200) &&
    !row.kind && !row.err_type && (!row.stop || row.stop === 'completed')
  const response = typeof row.response_id === 'string' && row.response_id ? digest(row.response_id) : undefined
  const fingerprint = (response || digest(JSON.stringify([row.rid, row.t, row.ms, row.status]))).slice(0, 16)
  if (previous?.seen.some(item => item.key === fingerprint)) return
  const attempts = Number.isSafeInteger(row.tries) && row.tries > 0 ? row.tries : 1
  const count = (row.upstream_status || row.status === 200) ? attempts : 0
  const reply = success && Boolean(response)
  const seen = [...(previous?.seen || []).slice(-99), {key:fingerprint, count, reply}]
  const rounds = seen.filter(item => item.reply).length
  const calls = seen.reduce((total, item) => total + item.count, 0)
  const entry = {provider, id, rounds, calls, seen}
  progress.delete(key)
  progress.set(key, entry)
  if (progress.size > 256) progress.delete(progress.keys().next().value)

  // A historical backfill only seeds counters. A fresh main response must
  // match the final response of the local Codex turn before it can be sent.
  if (!preferences || !success || !response || now - ended > 10_000) return
  const model = row.req || (row.model && provider + '/' + row.model)
  const bare = mac?.desktop && !belay && typeof model === 'string' && /^[\w.-]+$/.test(model)
  if (!isModelRoute(model) && !bare) return
  const request = {id, provider, model, startedAt, ended, limit:true, trigger:'turn',
    preemptive:{rounds, calls, response},
    ...(row.agent === 'pirten_guard' && {background:true}),
    ...(mac && {target:belay ? 'belay' : 'codexhost'}),
    ...(bare && {desktopOnly:true})}
  if (inScope(preferences, request)) entry.waiting = request
}

// Inspect only the tail while tools are running. readHandoff verifies the
// complete history, response fingerprint, model and turn again after the delay.
async function completion(home, request, seen) {
  const file = await findRollout(home, request.id)
  if (!file) return
  let handle
  try {
    handle = await open(file, 'r')
    const {size} = await handle.stat()
    const length = Math.min(size, 128 * 1024)
    const bytes = Buffer.alloc(length)
    const {bytesRead} = await handle.read(bytes, 0, length, size - length)
    if (bytesRead !== length || bytes.at(-1) !== 10) return
    for (const line of bytes.toString('utf8').split('\n').reverse()) {
      if (!line.trim()) continue
      const {type, payload, timestamp} = JSON.parse(line)
      if (type === 'session_meta') continue
      if (type !== 'event_msg' || !payload) return
      if (['thread_settings_applied', 'token_count', 'thread_name_updated'].includes(payload.type)) continue
      const ended = Date.parse(timestamp)
      if (payload.type === 'task_complete' && !payload.error && typeof payload.turn_id === 'string' &&
          payload.turn_id && ended >= request.startedAt && Math.abs(ended - request.ended) <= 10_000) {
        if (finalReply({type, payload}, payload.turn_id)) return null
        const preemptive = await ownUsage(home, file, request, seen, payload.turn_id)
        if (preemptive === null) return null
        if (preemptive) return {...request, preemptive, turn:payload.turn_id, ended}
      }
      return
    }
  } catch (error) {
    // A busy or partially written rollout cannot block unrelated HTTP 400 recovery.
    if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) {
      console.warn('[pirten-handoff]', request.id.slice(0, 8), 'preempt-read-failed')
    }
  } finally { await handle?.close() }
}

// Some gateway records carry only a session ID. Match every successful
// response to the thread that actually received it, including after a restart.
async function ownUsage(home, file, request, seen, turn) {
  const own = new Set()
  let last, inTurn = false
  for await (const line of threadLines(home, file)) {
    if (!line.includes('token_usage_record') && !line.includes('task_started') &&
        !(inTurn && (line.includes('"message"') || line.includes('AgentMessage')))) continue
    const record = JSON.parse(line)
    const {type, payload} = record
    if (type === 'event_msg' && payload?.type === 'task_started') inTurn = payload.turn_id === turn
    if (inTurn && finalReply(record, turn)) return null
    if (type !== 'token_usage_record' || payload?.thread_id !== request.id || typeof payload.response_id !== 'string') continue
    last = digest(payload.response_id)
    own.add(last.slice(0, 16))
  }
  if (last !== request.preemptive.response) return
  let rounds = 0, calls = 0
  for (const item of seen) {
    if (item.reply && !own.has(item.key)) continue
    if (item.reply) rounds++
    calls += item.count
  }
  return {rounds, calls, response:last}
}

export async function completedHandoffs(progress, home, now, preferences, collect) {
  let changed = false
  for (const [key, entry] of progress) {
    if (!entry.waiting) continue
    const {waiting, ...counts} = entry
    if (now - waiting.ended <= 10_000 && inScope(preferences, waiting)) {
      const request = await completion(home, waiting, entry.seen)
      // undefined can mean the rollout is still being flushed. An answered
      // turn (null) is terminal: clear waiting without persisting a job.
      if (request === undefined) continue
      if (request) collect(request)
    }
    progress.set(key, counts)
    changed = true
  }
  return changed
}
