import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { candidate, findRollout, readHandoff } from '../handoff.mjs'
import { onProvider } from '../privacy.middleware.mjs'
import { transfer } from '../launch.mjs'

const codexHome = process.env.CODEX_HOME || path.join(os.homedir(), '.codex')
const usageFile = path.join(os.homedir(), '.config', 'magpie', 'usage.jsonl')
const reference = /pirten_ref:v[0-9]+:[A-Za-z0-9_-]+={0,2}/g

async function requireLocalFile(file, label) {
  try {
    return await readFile(file, 'utf8')
  } catch (error) {
    assert.fail(`本机历史回放缺少 ${label}，无法验证真实故障链路: ${error.code}`)
  }
}

async function usageRows() {
  return (await requireLocalFile(usageFile, 'Magpie usage.jsonl'))
    .split('\n').filter(Boolean).map(line => JSON.parse(line))
}

// Classify expected outcomes from the gateway, before invoking plugin code.
// Replaying today's EOF would hide old limits when the user later continued.
const failures = (await usageRows()).filter(row =>
  ['pirten', 'p2'].includes(row.provider) && row.agent === 'codex' && !row.kind &&
  row.status === 400 && row.upstream_status === 400 && row.ep === '/v1/responses' &&
  /^[a-f0-9]{8}-[a-f0-9]{4}-7/i.test(row.session) && (!row.native_session || row.native_session === row.session) &&
  (!row.client_ip || ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(row.client_ip)))

async function historyFor(row) {
  const file = await findRollout(codexHome, row.session)
  assert.ok(file, '找不到本机会话 ' + row.session.slice(0, 8))
  const records = (await requireLocalFile(file, 'rollout')).split('\n').filter(Boolean).map(line => JSON.parse(line))
  return {file, records}
}

function snapshot(records, ended, label) {
  let nearest = -1
  let distance = 10001
  for (const [index, record] of records.entries()) {
    if (record.type !== 'event_msg' || record.payload.type !== 'task_complete' || !record.payload.error) continue
    const delta = Math.abs(Date.parse(record.timestamp) - ended)
    if (delta < distance) {
      nearest = index
      distance = delta
    }
  }
  assert.notEqual(nearest, -1, label + ' 未找到对应的失败轮次')
  // Include command bookkeeping which can arrive even a minute later.
  let end = nearest + 1
  while (records[end]?.payload?.type === 'item_completed' &&
         records[end].payload.item?.type === 'CommandExecution' &&
         records[end].payload.turn_id === records[nearest].payload.turn_id) end++
  return records.slice(0, end)
}

function serialize(records) {
  return records.map(record => JSON.stringify(record)).join('\n') + '\n'
}

async function replay(row, expected, checkDuplicate) {
  const label = row.session.slice(0, 8) + ' ' + row.t
  const ended = Date.parse(row.t) + Number(row.ms)
  const request = candidate(row, ended, row.provider)
  assert.ok(request, label + ' 未识别本机网关记录')
  const history = await historyFor(row)
  const records = snapshot(history.records, ended, label)
  const parent = records.filter(r => r.type === 'response_item' && r.payload.role === 'user')
    .flatMap(r => r.payload.content).map(p => p.text?.match(/^【Pirten 自动接续 ([a-f0-9-]+)】/)?.[1]).find(Boolean)
  const root = await mkdtemp(path.join(os.tmpdir(), 'pirten-history-replay-'))
  try {
    const file = path.join(root, path.relative(codexHome, history.file))
    await mkdir(path.dirname(file), {recursive:true})
    await writeFile(file, serialize(records))
    // Validate chains against their original read-only receipts before moving
    // the working directory into the isolated terminal simulation.
    const result = await readHandoff(codexHome, file, request)
    assert.equal(Boolean(result), expected, label)
    if (expected) {
      assert.equal(result.brief.parent, parent, label)
      const edits = records.filter(r => r.type === 'event_msg' && r.payload.type === 'item_completed' &&
        r.payload.item?.type === 'FileChange' && r.payload.item.status === 'completed')
      const paths = new Set(edits.flatMap(r => Object.keys(r.payload.item.changes)))
      if (paths.size <= 80) {
        for (const name of paths) assert.ok(result.brief.files.includes(name), label + ' 摘要遗漏成功修改的文件')
      }
    }
    // A receipt is bound to the original cwd. Only standalone launches can
    // be moved to an empty directory without changing their chain of trust.
    if (parent && expected) return false
    for (const record of records) {
      if (record.type === 'session_meta' || record.type === 'turn_context') record.payload.cwd = root
    }
    await writeFile(file, serialize(records))
    let launches = 0
    const launch = async (turn, brief, saved) => {
      launches++
      assert.equal(turn.model, request.model)
      assert.equal(brief.source, request.id)
      const stored = JSON.parse(await readFile(saved, 'utf8'))
      assert.equal(Object.hasOwn(stored, 'rollout'), false)
      assert.equal(Object.hasOwn(stored, 'sourceLog'), false)
      return 'launched'
    }
    assert.equal(await transfer(root, request, launch), expected ? 'launched' : 'skipped', label)
    if (checkDuplicate) assert.equal(await transfer(root, request, launch), 'duplicate', label)
    assert.equal(launches, expected ? 1 : 0, label)
    return true
  } finally {
    await rm(root, {recursive:true, force:true})
  }
}

for (const [title, pattern, expected] of [
  ['100-call', /100\s*(?:次|轮)上限/, true],
  ['250K', /250\s*K\s*上限/i, true],
  ['invalid history reference', /历史上下文引用无效/, false]
]) {
  test('replays all local ' + title + ' failures at the original turn', async t => {
    const rows = failures.filter(row => pattern.test(row.err || ''))
    assert.ok(rows.length, '缺少本机历史 ' + title)
    const seen = new Set()
    let duplicateChecks = 0
    for (const row of rows) {
      const repeated = expected && seen.has(row.session)
      const simulated = await replay(row, expected, repeated)
      if (repeated && simulated) duplicateChecks++
      seen.add(row.session)
    }
    if (title === '100-call') assert.ok(duplicateChecks > 0, '缺少重复的真实 400 回放')
    t.diagnostic(title + ' rows=' + rows.length + ' duplicate checks=' + duplicateChecks)
  })
}

function referenceCount(text) {
  reference.lastIndex = 0
  const count = (text.match(reference) || []).length
  reference.lastIndex = 0
  return count
}

test('replays sensitive-content stops without a handoff and checks repeated command literals before and after native masking', async t => {
  const rows = failures.filter(row => row.err?.includes('疑似真实密钥'))
  let hits = 0
  for (const row of rows) {
    const {records} = await historyFor(row)
    const history = snapshot(records, Date.parse(row.t) + Number(row.ms), row.t)
    const command = history.findLast(r => r.type === 'response_item' && r.payload.type === 'custom_tool_call')?.payload
    if (typeof command?.input !== 'string' || !command.input.includes('const sample =')) continue
    const scheme = ['Be', 'arer'].join('')
    const sample = command.input.match(new RegExp(scheme + ' +([a-zA-Z0-9_.-]+)'))?.[1]
    if (!sample || command.input.split(sample).length < 3) continue
    hits++
    const marker = '{{' + 'AUTH_HEADER_abcd2345' + '}}'
    // Model just the first replacement. Never run, log or resend recorded commands.
    for (const input of [command.input, command.input.replace(sample, marker)]) {
      const item = {type:command.type, input, call_id:command.call_id}
      const body = {input:[item]}
      const ctx = {agent:'codex',protocol:'responses',provider:{id:row.provider},
        options:{providers:[row.provider],protectTools:true}}
      assert.ok(onProvider(body,ctx), '工具调用未经过脱敏')
      assert.ok(!item.input.includes(sample) && !item.input.includes(scheme), '命令中仍有重复样例或认证方案')
      assert.equal(item.input.split(marker).length, input.split(marker).length)
      assert.equal(onProvider(body,ctx), undefined)
    }
    await replay(row, false, false)
  }
  assert.ok(hits > 0, '缺少含重复模拟值的真实命令')
  t.diagnostic('repeated command cases=' + hits)
})

test('replays real tool outputs and removes only copied supplier references', async () => {
  const rows = failures.filter(row => /历史上下文引用无效/.test(row.err || ''))
  const sessions = new Map(rows.map(row => [row.session, row]))
  let outputCount = 0
  let referenceCountTotal = 0
  for (const row of sessions.values()) {
    const {records} = await historyFor(row)
    for (const record of records) {
      const item = record.payload
      if (record.type !== 'response_item' || item?.type !== 'custom_tool_call_output') continue
      const count = referenceCount(JSON.stringify(item.output))
      if (!count) continue
      outputCount++
      referenceCountTotal += count
      const body = {input: [
        {type: 'reasoning', encrypted_content: 'pirten_ref:v1:' + 'r'.repeat(48)},
        {type: 'custom_tool_call_output', call_id: item.call_id, output: structuredClone(item.output)}
      ]}
      const result = onProvider(body, {
        agent: 'codex', protocol: 'responses', provider: {id: 'p2'},
        options: {enabled: true, providers: ['p2'], protectTools: true}
      })
      assert.equal(referenceCount(JSON.stringify(result?.input?.[1]?.output ?? body.input[1].output)), 0,
        `工具输出仍保留历史引用: ${row.session.slice(0, 8)}`)
      assert.equal(referenceCount(result?.input?.[0]?.encrypted_content || ''), 1,
        '活动推理字段被错误改写')

      const untouched = structuredClone(item.output)
      assert.equal(onProvider({input: [{type: 'custom_tool_call_output', output: untouched}]}, {
        agent: 'codex', protocol: 'responses', provider: {id: 'other'},
        options: {enabled: true, providers: ['p2'], protectTools: true}
      }), undefined)
      assert.deepEqual(untouched, item.output)
      const normal = structuredClone(item.output)
      assert.equal(onProvider({input: [{type: 'custom_tool_call_output', output: normal}]}, {
        agent: 'claude', protocol: 'responses', provider: {id: 'p2'},
        options: {enabled: true, providers: ['p2'], protectTools: true}
      }), undefined)
      assert.deepEqual(normal, item.output)
    }
  }
  assert.ok(outputCount > 0, '本机历史没有找到真实工具输出引用')
  assert.ok(referenceCountTotal >= outputCount)
})

test('replays inline header redaction on the original tool outputs', async () => {
  const header = /\bauthorization["']?\s*[:=]\s*["']?bearer\b/i
  let hits = 0
  for (const row of failures.filter(row => row.err?.includes('接口认证头代码'))) {
    const {records} = await historyFor(row)
    for (const record of snapshot(records, Date.parse(row.t) + row.ms, row.t)) {
      const item = record.payload
      if (record.type !== 'response_item' || !['custom_tool_call_output','function_call_output'].includes(item.type)) continue
      const text = () => Array.isArray(item.output) ? item.output.map(p => p.text).join('\n') : item.output
      if (!header.test(text())) continue
      hits++
      const context = {agent:'codex', protocol:'responses', provider:{id:row.provider},
        options:{providers:[row.provider], protectTools:true}}
      // The local rollout precedes Magpie's native masking. Exercise both stages of the same sample.
      const marker = '{{' + 'SAMPLE_abcd2345' + '}}'
      const masked = {type:item.type, output:text().replace(header, match => match + ' ' + marker)}
      onProvider({input:[masked]}, context)
      assert.equal(masked.output.split(marker).length, 2, '原生占位符丢失或重复')
      assert.equal(header.test(masked.output), false, '含占位符的认证头仍出现在工具输出中')
      onProvider({input:[item]}, context)
      assert.equal(/\bauthorization["']?\s*[:=]/i.test(text()), false, '工具输出中仍有认证头定义')
      assert.equal(/\bbearer\b/i.test(text()), false, '工具输出中仍有认证方式或拼接代码')
    }
  }
  assert.ok(hits > 0, '缺少行内认证头的真实工具输出')
})

// 供应商检查的是整个请求。这里还原报错时发出的全部历史，不按记录类型挑样本。
function requestAt(records, ended) {
  let input = []
  for (const record of records) {
    if (Date.parse(record.timestamp) > ended) break
    if (record.type === 'compacted') input = structuredClone(record.payload.replacement_history || [])
    else if (record.type === 'response_item') input.push(structuredClone(record.payload))
  }
  return input
}

// 加密推理字段插件读不到也不改写，不参与检查。
function visibleText(value, out = []) {
  if (typeof value === 'string') out.push(value)
  else if (value && typeof value === 'object') {
    for (const [key, child] of Object.entries(value)) if (key !== 'encrypted_content') visibleText(child, out)
  }
  return out
}

function parses(text) {
  try { JSON.parse(text); return true } catch { return false }
}

test('replays the whole request behind each content rejection and leaves no header code', async t => {
  const header = /authorization\\*["'\x60]?\s*\]?\s*[:=]\s*\\*["'\x60]?(?:bearer|basic)\b/i
  const rows = failures.filter(row => /接口认证头代码|敏感违规内容|疑似真实密钥/.test(row.err || ''))
  assert.ok(rows.length, '缺少本机历史里的内容拦截')
  const leaks = []
  const carried = new Set()
  for (const row of rows) {
    const {records} = await historyFor(row)
    const input = requestAt(records, Date.parse(row.t) + Number(row.ms))
    const kind = item => item.type + (item.role ? ':' + item.role : '')
    const dirty = items => items.filter(item => visibleText(item).some(text => header.test(text)))
    for (const item of dirty(input)) carried.add(kind(item))
    const calls = input.filter(item => item.type === 'function_call' && parses(item.arguments))
    onProvider({input}, {agent:'codex', protocol:'responses', provider:{id:row.provider},
      options:{providers:[row.provider], protectTools:true}})
    for (const item of calls) assert.ok(parses(item.arguments), '调用参数不再是合法 JSON')
    for (const item of dirty(input)) leaks.push(row.session.slice(-8) + ' ' + row.t.slice(5, 16) + ' ' + kind(item))
  }
  t.diagnostic('rejections=' + rows.length + ' header code found in: ' + [...carried].join(', '))
  assert.ok(carried.size, '样本里没有认证头代码，测试没有覆盖到故障')
  assert.deepEqual(leaks, [], '处理后的请求仍带认证头代码')
})
