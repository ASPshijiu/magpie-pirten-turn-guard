// Native idle reviews run off the request path, in Magpie's Bun worker.
// The index locates threads. Only the live rollout and matched gateway
// responses can authorize a review.
import { execFile } from 'node:child_process'
import { createReadStream, existsSync } from 'node:fs'
import { mkdir, readFile, readdir, realpath, rename, rm, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { createInterface } from 'node:readline'
import { setTimeout as sleep } from 'node:timers/promises'
import { isDeepStrictEqual as equal, promisify } from 'node:util'
import * as zlib from 'node:zlib'
import { isLocalCodexUsage, isModelRoute, sessionSurface, samePath, threadSurface } from './handoff.mjs'
import { scanLog, usageArchives } from './logs.mjs'
import { sandboxFor, threadId, withServer, writerHeld } from './successor.mjs'
import { indexedThreads, parentOf } from './threads.mjs'

const run = promisify(execFile)
const idle = 30 * 60_000
const retry = 10 * 60_000
const reviewHeadroom = 10
const reviews = new Set()
export const finishReviews = () => Promise.allSettled([...reviews])
const context = /^(?:# AGENTS\.md instructions|Sent by Codex from task |<(?:environment_context|turn_aborted|subagent_notification|external_browser_tabs|codex_delegation|permissions instructions|collaboration_mode|system_reminder|send_user_message))/
const report = (id, status) => console.info('[pirten-review]', id.slice(-8), status)
const stamp = async file => {
  const info = await stat(file)
  return {size: info.size, mtime: info.mtimeMs}
}

async function* events(file) {
  const parse = line => JSON.parse(line)
  if (file.endsWith('.zst')) {
    const decompress = zlib.zstdDecompressSync || globalThis.Bun?.zstdDecompressSync
    const bytes = Buffer.from(decompress(await readFile(file)))
    if (bytes.at(-1) !== 10) throw new Error('incomplete-record')
    for (const line of bytes.toString('utf8').split('\n')) if (line.trim()) yield parse(line)
    return
  }
  const input = createReadStream(file)
  try {
    let ended = false
    const lines = createInterface({input, crlfDelay: Infinity})
    input.on('data', chunk => { ended = chunk.at(-1) === 10 })
    for await (const line of lines) if (line.trim()) yield parse(line)
    if (!ended) throw new Error('incomplete-record')
  } finally { input.destroy() }
}

export function indexResponse(index, row) {
  if (!row?.response_id || !row.provider || row.status !== 200 || (row.kind && row.kind !== 'collab_spawn') ||
      !isLocalCodexUsage(row, {includeGuard: true}) || row.ep?.split(' → ')[0] !== '/v1/responses') return
  // A group route can hide the model. Use the served model when available.
  const model = row.req || row.provider + '/' + row.model
  const replyLimit = /(?:^|[/._-])gemini(?:[\d._-]|$)/i.test(row.model || model) ? 140 : 130
  const entry = {session: row.session, model, replyLimit,
    provider: row.provider, tools: Boolean(row.up_parts?.tools)}
  const id = row.response_id
  index.set(id, index.has(id) && !equal(index.get(id), entry) ? null : entry)
}

async function responseIndex(file, cache) {
  const archives = await usageArchives(file)
  const versions = await Promise.all(archives.map(stamp))
  if (!equal(cache.archives, {archives, versions})) {
    const past = new Map()
    for (const name of archives) {
      try { await scanLog(name, row => indexResponse(past, row)) }
      catch { report('worker', 'unreadable-archive') }
    }
    cache.past = past
    cache.archives = {archives, versions}
    cache.live = undefined
  }
  const live = existsSync(file) ? await stamp(file) : null
  if (!equal(cache.live, live)) {
    const index = new Map(cache.past)
    if (live) await scanLog(file, row => indexResponse(index, row))
    cache.index = index
    cache.live = live
  }
  return cache.index
}

function restoreSettings(turn, applied) {
  const approvalPolicy = turn.approval_policy
  const sandbox = turn.sandbox_policy
  if (!approvalPolicy || !sandbox) return
  if (applied && (!equal(applied.approval_policy, approvalPolicy) || applied.model !== turn.model ||
      !equal(applied.permission_profile, turn.permission_profile))) return
  const profile = applied?.active_permission_profile?.id
  if (profile && !profile.startsWith(':')) return {approvalPolicy, permissions: profile}
  if (sandbox.type === 'danger-full-access') return {approvalPolicy, permissions: ':danger-full-access'}
  if (sandbox.type === 'read-only' && !sandbox.network_access) return {approvalPolicy, permissions: ':read-only'}
  if (sandbox.type !== 'workspace-write') return
  const policy = sandboxFor(sandbox)
  return equal(policy, sandboxFor({type: 'workspace-write'}))
    ? {approvalPolicy, permissions: ':workspace'} : {approvalPolicy, sandboxPolicy: policy}
}

function hasQuestion(content) {
  const parts = typeof content === 'string' ? [{text: content}] : content || []
  return parts.some(part => part.text?.trim() && !context.test(part.text.trim()))
}

// Counts are per response ID, per provider and per child, even for siblings
// that share a gateway session. Never retain prompts or tool output.
export async function summarize(records, id, index, observation = {}, home) {
  let meta, session, parent, turn, started, complete, latest, applied, restored, workspace
  const counts = new Map(), replies = new Set(), calls = new Map()
  const pending = new Set(), returned = new Set()
  let questions = 0, missing = 0, asked = false, trusted = true, state = 'waiting'
  for await (const {type, payload: item, timestamp} of records) {
    if (type === 'session_meta') {
      if (meta || item.id !== id || item.model_provider !== 'magpie') return
      parent = item.source?.subagent?.thread_spawn?.parent_thread_id
      session = item.session_id || id
      if (!threadId.test(session)) return
      if (parent) {
        if (!threadId.test(parent) || parent === id || (observation.parent && observation.parent !== parent) ||
            (item.parent_thread_id && item.parent_thread_id !== parent)) return
        trusted = item.thread_source === 'subagent' &&
          ['codex-tui', 'Codex Desktop', 'codex_work_desktop', 'pirten_guard'].includes(item.originator)
        Object.assign(observation, {parent, session})
      } else if (session !== id || observation.parent || !sessionSurface(item, id)) return
      meta = item
    } else if (type === 'turn_context') {
      turn = item
      complete = restored = undefined
      if (item.sandbox_policy?.type === 'workspace-write') workspace = item
    } else if (type === 'event_msg') {
      if (item.type === 'task_started') {
        started = item.turn_id
        turn = complete = latest = restored = undefined
        state = 'running'
        pending.clear()
        returned.clear()
        asked = false
      } else if (item.type === 'thread_settings_applied' && item.thread_id === id) {
        applied = item.thread_settings
        if (complete) restored = applied
      } else if (item.type === 'turn_aborted') {
        state = 'aborted'
        started = complete = undefined
      } else if (item.type === 'task_complete') {
        const ok = !item.error && item.turn_id === started
        state = ok ? 'completed' : 'error'
        complete = ok ? Date.parse(timestamp) : undefined
      }
    } else if (type === 'response_item') {
      complete = undefined
      if (item.type === 'message' && item.role === 'user') asked ||= hasQuestion(item.content)
      if (item.call_id && ['function_call', 'custom_tool_call'].includes(item.type)) pending.add(item.call_id)
      if (item.call_id && ['function_call_output', 'custom_tool_call_output'].includes(item.type)) returned.add(item.call_id)
    } else if (type === 'token_usage_record') {
      complete = latest = undefined
      const rid = item.response_id
      const own = meta && started && item.thread_id === id && [session, id].includes(item.session_id) && item.turn_id === started
      if (own && !rid) missing++
      const fresh = own && rid && !replies.has(rid)
      if (fresh) {
        replies.add(rid)
        if (asked) questions++
      }
      const row = index.get(rid)
      if (own && row && [session, id].includes(row.session) && row.model === item.model) {
        latest = row
        if (fresh) {
          const values = counts.get(row.provider) || {questions: 0, replies: 0, tools: false, pair: false}
          values.replies++
          if (asked) values.questions++
          values.tools ||= row.tools
          for (const call of returned) if (calls.get(call) === row.provider) values.pair = true
          for (const call of pending) calls.set(call, row.provider)
          counts.set(row.provider, values)
        }
      }
      pending.clear()
      returned.clear()
      asked = false
    }
  }
  if (!meta) return
  let unmatched = missing + replies.size
  for (const stats of counts.values()) {
    stats.missingQuestions = Math.max(0, 2 - stats.questions)
    stats.missingReplies = Math.max(0, 15 - stats.replies)
    unmatched -= stats.replies
  }
  Object.assign(observation, {state: trusted ? state : 'unverified', localQuestions: questions,
    localReplies: replies.size, provider: latest?.provider ?? null, byProvider: Object.fromEntries(counts)})
  if (missing) observation.missingResponseIds = missing
  if (unmatched) observation.unmatchedReplies = unmatched
  if (!trusted || !turn || !latest || !Number.isFinite(complete) || !threadId.test(started) ||
      turn.turn_id !== started || latest.model !== turn.model || !isModelRoute(turn.model) || (parent && unmatched)) return
  const cwd = turn.cwd || meta.cwd
  let permissions = restoreSettings(turn, applied)
  if (restored && !permissions && restored.model === turn.model && restored.cwd === cwd) {
    const profile = restored.active_permission_profile?.id
    if (profile && restored.approval_policy) permissions = {permissions: profile, approvalPolicy: restored.approval_policy}
    else if (workspace?.cwd === cwd && workspace.permission_profile) permissions = restoreSettings(workspace, restored)
  }
  Object.assign(observation, {turn: started, finished: complete})
  // A plugin-created session can belong to either the terminal or the desktop.
  // Without its original window record, never take its writer in the background.
  const surface = !parent && (home ? await threadSurface(home, meta, id) : sessionSurface(meta, id))
  const requiresOwner = !parent && !['cli', 'shared', 'exec'].includes(surface)
  return {thread: id, session, parent, turn: started, model: latest.model, provider: latest.provider, cwd, permissions,
    replyLimit: latest.replyLimit,
    requiresOwner, finished: complete, direct: !(parent && meta.multi_agent_version === 'v2'), ...counts.get(latest.provider)}
}

function reviewStatus(target, record, settings, now) {
  if (record.archived) return 'archived'
  if (!target) return record.state === 'completed' ? 'unverified' : record.state
  if (target.finished < settings.reviewSince) return 'before-enabled'
  if (!settings.providers.includes(target.provider)) return 'unselected'
  if (target.replies >= target.replyLimit) return 'limit'
  if (!target.missingQuestions && !target.missingReplies && target.tools && target.pair) return 'complete'
  if (target.replies > target.replyLimit - reviewHeadroom) return 'near-limit'
  if (!target.direct) return 'unsupported'
  return now - target.finished >= idle ? 'due' : 'waiting'
}

async function rollout(home, row) {
  const root = path.join(home, row.archived ? 'archived_sessions' : 'sessions')
  if (!row.rollout_path || !threadId.test(row.id)) return
  let file = row.rollout_path.replace(/^\\\\\?\\(?=[A-Z]:\\)/i, '')
  if (!existsSync(file) && file.endsWith('.jsonl')) file += '.zst'
  if (!existsSync(file)) return
  file = await realpath(file)
  const relative = path.relative(await realpath(root), file)
  if (relative.startsWith('..') || path.isAbsolute(relative)) return
  if (file.endsWith('-' + row.id + '.jsonl') || file.endsWith('-' + row.id + '.jsonl.zst')) return file
}

function sameThread(thread, target) {
  return thread?.id === target.thread && thread.modelProvider === 'magpie' && thread.model === target.model &&
    thread.sessionId === target.session && (thread.parentThreadId ?? undefined) === target.parent &&
    thread.status?.type === 'idle' && (!thread.cwd || samePath(thread.cwd, target.cwd))
}

async function lastTurn(server, threadId) {
  const response = await server.call('thread/turns/list', {threadId, limit: 1, sortDirection: 'desc'})
  return response.data[0]
}

async function restoreReview(server, target, turn, file) {
  const before = await stamp(file)
  let context, applied
  for await (const {type, payload} of events(file)) {
    if (type === 'turn_context') {
      context = payload
      applied = undefined
    }
    if (type === 'event_msg' && payload.type === 'thread_settings_applied') applied = payload.thread_settings
  }
  if (!turn || context?.turn_id !== turn || context.approval_policy !== 'never' ||
      context.sandbox_policy?.type !== 'read-only' || context.sandbox_policy.network_access ||
      context.model !== target.model || (applied && (applied.approval_policy !== 'never' ||
        applied.model !== target.model || !equal(applied.permission_profile, context.permission_profile)))) return false
  const threadId = target.thread
  const last = await lastTurn(server, threadId)
  if (last?.id !== turn || last.status === 'inProgress') return false
  const {thread} = await server.call('thread/read', {threadId})
  if (!sameThread(thread, target) || !equal(before, await stamp(file))) return false
  await server.call('thread/settings/update', {threadId, ...target.permissions})
  return true
}

async function finishReview(server, target, turn, file) {
  for (const delay of [0, 150, 400, 1000]) {
    if (delay) await sleep(delay)
    if (await restoreReview(server, target, turn, file)) return
  }
  report(target.thread, 'review-settings-changed')
}

// Only a checked, idle thread may receive the review. Keep the server
// until its completion notification, then restore exactly that turn.
export async function directReview(server, shared, target, file, prompt, claim) {
  if (target.requiresOwner && !shared) return 'owner-required'
  if (!target.permissions) return 'settings-unavailable'
  const threadId = target.thread
  if (target.permissions.sandboxPolicy) {
    const {config} = await server.call('config/read', {cwd: target.cwd, includeLayers: false})
    if (config.sandbox_mode !== 'workspace-write' ||
        !equal(sandboxFor({...config.sandbox_workspace_write, type: 'workspace-write'}), target.permissions.sandboxPolicy)) {
      return 'settings-unavailable'
    }
  }
  if ((await server.call('thread/queue/list', {threadId})).data.length) return 'queued-pending'
  const {thread} = shared ? await server.call('thread/read', {threadId})
    : await server.call('thread/resume', {threadId, excludeTurns: true})
  if (!sameThread(thread, target) || thread.canAcceptDirectInput !== true) return 'not-writable'
  const latest = await lastTurn(server, threadId)
  if (latest?.id !== target.turn || latest.status !== 'completed' || latest.error || !await claim()) return 'changed'
  server.holdForTurn(threadId)
  const {turn} = await server.call('turn/start', {threadId, input: [{type: 'text', text: prompt, text_elements: []}],
    approvalPolicy: 'never', sandboxPolicy: {type: 'readOnly', networkAccess: false}})
  // Let an already submitted review finish restoring its settings when
  // the switch is turned off. Bound the wait if the server stops responding.
  let timeout
  const limit = new Promise(resolve => { timeout = setTimeout(resolve, 30 * 60_000) })
  const finished = Promise.race([server.finished, limit]).then(() => finishReview(server, target, turn.id, file))
    .catch(() => report(threadId, 'review-restore-failed'))
    .finally(() => {
      clearTimeout(timeout)
      reviews.delete(finished)
    })
  reviews.add(finished)
  server.finished = finished
  return 'submitted'
}

async function deliver(home, commands, target, file, prompt, claim, claimed) {
  // The owner can disappear after the scan. Use only the proxy in this case,
  // never a standalone app-server that would resume and lock the conversation.
  const shared = target.requiresOwner || await writerHeld(home, target.thread)
  const env = {...process.env, CODEX_HOME: home}
  delete env.CODEX_INTERNAL_ORIGINATOR_OVERRIDE
  for (const command of commands) {
    try {
      return await withServer(command, env, server => directReview(server, shared, target, file, prompt, claim), shared)
    } catch {
      // A lost turn/start acknowledgement is never retried.
      if (claimed()) return 'unconfirmed'
    }
  }
  return shared ? 'owner-busy' : 'unavailable'
}

async function nextCommit(repo, ledger) {
  const files = new Set((await readdir(ledger)).filter(name => name.endsWith('.commit')))
  const {stdout} = await run('git', ['--no-optional-locks', '-C', repo, 'rev-list', '--date-order',
    '--max-count=' + (files.size + 1), 'HEAD'], {windowsHide: true, timeout: 10000, encoding: 'ascii',
    env: {...process.env, GIT_NO_LAZY_FETCH: '1', GIT_TERMINAL_PROMPT: '0'}})
  return stdout.split(/\r?\n/).find(sha => /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(sha) && !files.has(sha + '.commit'))
}

// Use the same exclusive receipts as the Python helper across upgrades,
// overlapping hosts and restarts. Release only before the first possible send.
export async function assignReview(target, repo, ledger, current, send) {
  const key = target.thread + '-' + target.turn
  const receipt = path.join(ledger, key + '.turn')
  if (existsSync(receipt)) return 'already-sent'
  if (!path.isAbsolute(repo) || /^(?:\\\\|\/\/)|[\r\n\t\0]/.test(repo) || !(await stat(repo)).isDirectory()) return 'invalid-repo'
  const sha = await nextCommit(repo, ledger)
  if (!sha) return 'no-commit'
  const mark = path.join(ledger, sha + '.commit')
  let claimed = false
  async function claim() {
    if (claimed || !await current()) return false
    let ownTurn = false, ownCommit = false
    try {
      await writeFile(receipt, sha, {flag: 'wx', mode: 0o600})
      ownTurn = true
      await writeFile(mark, key, {flag: 'wx', mode: 0o600})
      ownCommit = true
      claimed = await current()
      return claimed
    } catch (error) {
      if (error.code === 'EEXIST') return false
      throw error
    } finally {
      if (ownCommit && !claimed) await rm(mark, {force: true})
      if (ownTurn && !claimed) await rm(receipt, {force: true})
    }
  }
  const prompt = 'review ' + sha + '，仓库「' + repo + '」。只读本地 Git 提交及相关源码，遵守该仓库 AGENTS.md。' +
    '只报告真实可触发的问题，给出文件、行号、触发条件和影响。没有发现就直说。' +
    '不改文件，不联网，不探测，不提交或推送，不部署，不派子代理。'
  return send(prompt, claim, () => claimed)
}

async function saveTracking(file, settings, now, threads) {
  const data = {version: 1, updatedAt: now, reviewSince: settings.reviewSince,
    selectedProviders: [...settings.providers].sort(), threads}
  const tmp = file + '.' + process.pid + '.' + now + '.tmp'
  try {
    await writeFile(tmp, JSON.stringify(data, null, 2), {mode: 0o600})
    await rename(tmp, file)
  } finally { await rm(tmp, {force: true}) }
}

export function reviewScanner(home, usage, {lookup = indexedThreads, send = deliver, now = Date.now,
    output = path.join(home, 'pirten-handoff')} = {}) {
  const ledger = path.join(output, 'reviews')
  const tracking = path.join(output, 'subagents.json')
  const cache = {}, known = new Map()
  let children, previous, dirty = false
  return async (settings, commands, active) => {
    if (!existsSync(path.join(home, 'state_5.sqlite'))) throw new Error('missing-index')
    const since = settings.reviewSince
    const rows = await lookup(home, since)
    if (!children) {
      try {
        const saved = JSON.parse(await readFile(tracking, 'utf8'))
        if (saved.version === 1 && saved.threads) children = saved.threads
      } catch (error) {
        if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error
      }
      children ||= {}
    }
    await mkdir(ledger, {recursive: true, mode: 0o700})
    const time = now()
    let sent = 0, index
    if (!equal(previous, settings)) {
      dirty = true
      known.clear()
    }
    const update = (id, record) => {
      if (!equal(children[id], record)) {
        children[id] = record
        dirty = true
      }
    }
    for (const row of rows) {
      const id = row.id
      if (!threadId.test(id)) continue
      const parent = parentOf(row)
      const child = row.thread_source === 'subagent' || Boolean(parent)
      const archived = Boolean(row.archived), updatedAt = row.updated_at_ms
      const old = children[id]
      const historical = archived || updatedAt < since
      if (historical && child && old && old.updatedAt === updatedAt && old.archived === archived &&
          (!parent || old.parent === parent) && !['missing', 'unreadable'].includes(old.state)) {
        if (!archived && old.finished && old.review !== 'before-enabled') update(id, {...old, review: 'before-enabled'})
        continue
      }
      if (!child && (historical || !settings.providers.length || !commands.length || sent >= 3)) continue
      const record = {archived, updatedAt, state: 'unverified', ...(parent && {parent})}
      let file, version, target, status
      try {
        file = await rollout(home, row)
        if (!file) {
          if (child) update(id, {...old, ...record, state: 'missing', review: 'missing'})
          continue
        }
        version = await stamp(file)
        if (!child && time - version.mtime < idle) continue
        const prior = known.get(id)
        if (prior && prior.file === file && equal(version, prior.version) && prior.updatedAt === updatedAt &&
            !prior.unmatched && time < prior.next) continue
        index ||= await responseIndex(usage, cache)
        target = await summarize(events(file), id, index, record, home)
        if (!equal(version, await stamp(file))) continue
        status = reviewStatus(target, record, settings, time)
        if (child) update(id, {...record, review: status})
        if (status !== 'due') {
          const next = status === 'waiting' ? target.finished + idle : Infinity
          known.set(id, {file, version, updatedAt, next, unmatched: record.unmatchedReplies || !target})
          continue
        }
      } catch {
        if (child) update(id, {...old, ...record, state: 'unreadable', review: 'unreadable'})
        continue
      }
      if (!commands.length || sent >= 3 || historical || Boolean(target.parent) !== child ||
          (child && (!parent || target.parent !== parent)) || time - version.mtime < idle) continue
      async function current() {
        if (!await active()) return false
        const live = (await lookup(home, since)).find(row => row.id === id)
        return live && !live.archived && live.updated_at_ms >= since && await rollout(home, live) === file &&
          equal(version, await stamp(file)) && await active()
      }
      try {
        if (!await current()) continue
        if (target.requiresOwner && !await writerHeld(home, id)) status = 'owner-required'
        else status = await assignReview(target, settings.reviewRepo || target.cwd, ledger, current,
          (prompt, claim, claimed) => send(home, commands, target, file, prompt, claim, claimed))
      } catch { status = 'unavailable' }
      if (status === 'submitted' || status === 'unconfirmed') sent++
      const next = ['submitted', 'unconfirmed', 'already-sent'].includes(status) ? Infinity : time + retry
      known.set(id, {file, version, updatedAt, next})
      if (child) update(id, {...record, review: status})
      report(id, status)
    }
    if (dirty && await active()) {
      await saveTracking(tracking, settings, time, children)
      previous = settings
      dirty = false
    }
  }
}
