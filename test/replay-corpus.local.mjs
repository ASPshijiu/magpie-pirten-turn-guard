// Read-only replay. No gateway, terminal launcher, tool execution or live session files.
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import os from 'node:os'
import path from 'node:path'
import { parseArgs } from 'node:util'
import { inflateSync } from 'node:zlib'
import { onProvider } from '../privacy.middleware.mjs'
import { candidate } from '../handoff.mjs'

const { values } = parseArgs({options: {
  session: {type:'string'}, category: {type:'string'}, 'protect-magpie': {type:'boolean'}, 'as-new': {type:'boolean'}
}})
// Recorded threads predate the new defaults. --as-new replays them as threads started today.
const asNew = values['as-new'] === true
const newThread = '01b00000-0000-7000-8000-000000000000'
const protectMagpie = values['protect-magpie'] === true
const home = process.env.CODEX_HOME || path.join(os.homedir(), '.codex')
const db = new DatabaseSync(path.join(home, 'pirten-replay', 'history.sqlite'), {readOnly:true})
const decode = blob => JSON.parse(inflateSync(blob).toString('utf8'))
const stats = {sessions:0, routes:0, replayed:0, changed:0, partialHistories:0, markerSamples:0}
const labels = new Map()
const mask = db.prepare("SELECT payload FROM events WHERE source='masking' AND session=? AND route=?")
const rollout = db.prepare("SELECT payload FROM snapshots WHERE agent='codex' AND session=? AND format='rollout' ORDER BY length DESC, rowid DESC LIMIT 1")
const legacy = db.prepare("SELECT payload FROM snapshots WHERE session=? AND format='legacy' AND source IN ('state.json','state_fast.json')")
const nativeMarker = /^\{\{[A-Z][A-Z0-9_]*_[a-z2-7]{8}\}\}$/

// Counts are from before plugin execution. The observed rejection remains a
// rejection even if the current middleware passes this local regression check.
function checkMarkers(row) {
  const record = mask.get(row.session, row.route)
  if (!record) return
  const markers = decode(record.payload).values.filter(v =>
    nativeMarker.test(v.p) || (v.k === 'IP' && /^public-ip-[a-z]{8}$/.test(v.p))).map(v => v.p)
  if (!markers.length) return
  const text = markers.join('\n')
  const body = {input:[{type:'function_call_output', output:text}]}
  const ctx = {agent:'codex', protocol:'responses', provider:{id:row.provider},
    session:row.session, options:{providers:[row.provider], protectTools:true}}
  onProvider(body, ctx)
  const output = body.input[0].output
  assert.ok(output === text, 'Lost native mapping on route ' + row.route)
  if (protectMagpie) {
    // The audit has no offsets. Use its actual markers in both the result
    // and a nested tool description, leaving the recorded history intact.
    body.tools = [{type:'function', name:'read', parameters:{type:'object',
      properties:{path:{type:'string', description:markers[0]}}}}]
    ctx.options.protectMagpie = true
    assert.ok(onProvider(body, ctx), 'Missing Magpie pass on route ' + row.route)
    const updated = JSON.stringify(body)
    assert.ok(!markers.some(marker => updated.includes(marker)), 'Marker retained on route ' + row.route)
  }
  stats.markerSamples++
}

function checkAttempts() {
  const query = db.prepare("SELECT session,category,payload FROM events WHERE source='usage'")
  let attempts = 0
  let errors = 0
  for (const event of query.all()) {
    if (values.session && values.session !== event.session) continue
    if (values.category && values.category !== event.category) continue
    const row = decode(event.payload)
    attempts++
    if (event.category) errors++
    const match = candidate(row, Date.parse(row.t) + Number(row.ms), row.provider)
    if (match) {
      assert.ok(row.status === 400 && row.upstream_status === 400 && row.agent === 'codex' &&
        // A rejected compaction ends the turn and is continued too.
        (!row.kind || (row.kind === 'compact' && match.compact)) && row.ep.split(' → ')[0] === '/v1/responses' && match.id === row.session, 'Unexpected handoff candidate')
    // The plugin's own review requests (agent pirten_guard) are never continued.
    } else if (!row.kind && row.agent === 'codex' && ['turn_limit','context_limit'].includes(event.category) && row.session?.[14] === '7') {
      assert.fail('Missed local limit candidate on route ' + row.route_id)
    }
  }
  console.log('Recorded provider attempts', attempts, 'with errors', errors)
  return attempts
}

// These expectations are independent of the middleware. Check real tool results,
// including every prefix that retransmits them, without logging their content.
const copiedReference = /pirten_ref:v[0-9]+:[A-Za-z0-9_-]+/
const literalAssignment = /^[ \t]*(?:api_key|access_token|password|client_secret)\s*[:=]\s*([\w-]{10,})\s*$/gim
const authDefinition = /\bauthorization\\*["'\x60]?\s*\]?\s*[:=]\s*\\*["'\x60]?(?:bearer|basic)\b/i
let references = 0, assignments = 0, headers = 0
function checkResult(original, actual, session) {
  if (typeof original !== 'string') return
  assert.ok(typeof actual === 'string', 'Missing result in ' + session)
  if (authDefinition.test(original)) {
    assert.ok(!authDefinition.test(actual), 'Authentication header retained in ' + session)
    headers++
  }
  if (copiedReference.test(original)) {
    assert.ok(!copiedReference.test(actual), 'Historical reference retained in ' + session)
    references++
  }
  for (const [, value] of original.matchAll(literalAssignment)) {
    if (!/[0-9]/.test(value) || !/[a-z]/i.test(value)) continue
    assert.ok(!actual.includes(value), 'Unmasked assignment in ' + session)
    assignments++
  }
}

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b)

function replay(input, instructions, session, provider) {
  // Rebuild the pre-masking view. Never carry a middleware edit to the next prefix.
  const body = {input:structuredClone(input), instructions}
  const ctx = {agent:'codex', protocol:'responses', session: asNew ? newThread : session, provider:{id:provider},
    options:{providers:[provider], protectTools:true, enabled:true, protectMagpie}}
  const result = onProvider(body, ctx)
  const output = (result || body).input
  assert.equal(output.length, input.length)
  // The same history must come out the same way every time it is sent.
  const again = {input:structuredClone(input), instructions}
  assert.ok(same((onProvider(again, ctx) || again).input, output), 'Unstable output in ' + session)
  // protectMagpie rewrites every field by design, so only check without it.
  if (asNew && !protectMagpie) {
    for (let i = 0; i < input.length; i++) {
      if (['function_call', 'custom_tool_call'].includes(input[i].type) || input[i].role === 'assistant') {
        assert.ok(same(output[i], input[i]), 'Model output rewritten in ' + session)
      }
    }
  }
  for (let i = 0; i < input.length; i++) {
    const item = input[i]
    const next = output[i]
    assert.ok(item.call_id === next.call_id && item.type === next.type && item.role === next.role &&
      item.encrypted_content === next.encrypted_content, 'Protocol fields changed in ' + session)
    if (['function_call_output', 'custom_tool_call_output'].includes(item.type)) {
      if (Array.isArray(item.output)) {
        for (const [j, part] of item.output.entries()) checkResult(part.text, next.output[j]?.text, session)
      } else checkResult(item.output, next.output, session)
    }
    if (item.type === 'function_call' && item.arguments !== next.arguments) {
      assert.doesNotThrow(() => JSON.parse(next.arguments), 'Invalid tool arguments in ' + session)
    }
  }
  return Boolean(result)
}

function replayRollout(blob, routes) {
  const history = inflateSync(blob).toString('utf8').split('\n').filter(Boolean).map(line => JSON.parse(line))
  const meta = history[0].payload
  assert.equal(meta.id, routes[0].session)
  let cursor = 0
  let input = []
  for (const row of routes) {
    // A route starts before its answer. A finish-time cutoff can include that answer.
    const at = Date.parse(row.time)
    while (cursor < history.length && Date.parse(history[cursor].timestamp) <= at) {
      const record = history[cursor++]
      if (record.type === 'compacted') input = record.payload.replacement_history || []
      if (record.type === 'response_item') input.push(record.payload)
    }
    if (!input.length) continue
    if (replay(input, meta.base_instructions?.text, row.session, row.provider)) stats.changed++
    stats.replayed++
    labels.get(row.category).replayed++
  }
}

function run() {
  const attempts = checkAttempts()
  const sessions = db.prepare("SELECT session FROM sessions WHERE agent='codex' ORDER BY session").all()
  const query = db.prepare("SELECT session,time,route,provider,category,status FROM events WHERE source='routing' AND agent='codex' AND session=? AND coalesce(kind,'')='' ORDER BY time,route")
  for (const {session} of sessions) {
    if (values.session && session !== values.session) continue
    const all = query.all(session)
    const routes = all.filter(r => !values.category || r.category === values.category)
    if (!routes.length) continue
    stats.sessions++
    stats.routes += routes.length
    for (const row of routes) {
      checkMarkers(row)
      if (!labels.has(row.category)) labels.set(row.category, {observed:0, replayed:0})
      labels.get(row.category).observed++
    }
    const file = rollout.get(session)
    if (file) {
      replayRollout(file.payload, routes)
    } else if (!values.category) {
      // Script snapshots have no trustworthy route offset. Exercise each as a
      // separate partial history. Never attribute a status to its last item.
      for (const {payload} of legacy.all(session)) {
        const state = decode(payload)
        const input = state.input_list || state.history
        if (Array.isArray(input) && input.length) {
          replay(input, undefined, session, routes[0].provider)
          stats.partialHistories++
        }
      }
    }
  }
  assert.ok(stats.routes || attempts, 'No matching history. Run npm run corpus:record first.')
  if (!values.session && !values.category) {
    assert.ok(stats.replayed, 'No saved rollouts exercised')
    assert.ok(references > 0 && headers > 0, 'Missing historical references or authentication header samples')
    assert.ok(stats.changed > 0, 'Middleware never changed a request')
  }
}

const info = console.info
try {
  // Keep a full run quiet. The only output is coverage and observed metadata.
  console.info = () => {}
  run()
} finally {
  console.info = info
  db.close()
}
console.table(Object.fromEntries([...labels].map(([label, counts]) => [label || 'success', counts])))
console.log('Offline middleware replay, historical outcomes only', {protectMagpie, asNew, references, headers, assignments, ...stats})
