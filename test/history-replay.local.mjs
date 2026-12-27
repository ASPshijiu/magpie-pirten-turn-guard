import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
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

function requestFor(row) {
  return candidate(row, Date.parse(row.t) + Number(row.ms), row.provider)
}

async function replayableRows(predicate, expected) {
  const rows = []
  for (const row of await usageRows()) {
    if (!predicate(row)) continue
    const request = requestFor(row)
    if (!request) continue
    const file = await findRollout(codexHome, request.id)
    if (!file) continue
    const result = await readHandoff(codexHome, file, request)
    if (Boolean(result) === expected) rows.push({row, request, file})
  }
  assert.ok(rows.length, `没有找到能复现的${expected ? '有效' : '无效'}历史会话`)
  return rows
}

async function copyRollout(source, root) {
  const destination = path.join(root, path.relative(codexHome, source))
  await mkdir(path.dirname(destination), {recursive: true})
  const records = (await readFile(source, 'utf8')).split('\n').filter(Boolean).map(line => JSON.parse(line))
  for (const record of records) {
    if (record.type === 'session_meta' || record.type === 'turn_context') record.payload.cwd = root
  }
  await writeFile(destination, records.map(record => JSON.stringify(record)).join('\n') + '\n')
  return destination
}

async function replayTransfer(sample, callback) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'pirten-history-replay-'))
  try {
    await copyRollout(sample.file, root)
    return await callback(root, sample.request)
  } finally {
    await rm(root, {recursive: true, force: true})
  }
}

test('replays a real 250K rejection through usage, rollout, brief and launch', async () => {
  const [sample] = await replayableRows(row => row.provider === 'p2' && row.err?.includes('250K') &&
    row.status === 400 && row.upstream_status === 400 && !row.kind, true)
  let captured
  const status = await replayTransfer(sample, (root, request) => transfer(root, request,
    async (turn, brief, saved) => {
      captured = {turn, brief, saved: JSON.parse(await readFile(saved, 'utf8'))}
      return 'launched'
    }))
  assert.equal(status, 'launched')
  assert.equal(captured.turn.model, sample.request.model)
  assert.equal(captured.brief.source, sample.request.id)
  assert.equal(captured.brief.rollout, undefined)
  assert.equal(Object.hasOwn(captured.saved, 'rollout'), false)
  assert.equal(Object.hasOwn(captured.saved, 'sourceLog'), false)
})

test('replays a real 100-call rejection and a real historical-reference rejection separately', async () => {
  const [limit] = await replayableRows(row => row.provider === 'pirten' &&
    /100\s*(?:次|轮)/.test(row.err || '') && row.status === 400 && row.upstream_status === 400 && !row.kind, true)
  assert.equal(await replayTransfer(limit, (root, request) => transfer(root, request, () => 'launched')),
    'launched')

  const [invalid] = await replayableRows(row => row.provider === 'p2' && row.err?.includes('历史') &&
    row.status === 400 && row.upstream_status === 400 && !row.kind, false)
  assert.equal(await replayTransfer(invalid, (root, request) => transfer(root, request, () => {
    assert.fail('历史引用无效不应启动交接')
  })), 'skipped')
})

test('replays repeated real 400 rows and keeps the duplicate launch guard', async () => {
  const rows = await usageRows()
  const groups = new Map()
  for (const row of rows) {
    if (!['pirten', 'p2'].includes(row.provider) || row.status !== 400 || row.upstream_status !== 400 || row.kind) continue
    const request = requestFor(row)
    if (!request) continue
    const list = groups.get(request.id) || []
    list.push({row, request})
    groups.set(request.id, list)
  }
  let sample
  for (const list of groups.values()) {
    if (list.length < 2) continue
    const file = await findRollout(codexHome, list[0].request.id)
    if (!file) continue
    const result = await readHandoff(codexHome, file, list[0].request)
    if (result) {
      sample = {file, request: list[0].request}
      break
    }
  }
  assert.ok(sample, '没有找到重复真实 400 的可交接会话')
  await replayTransfer(sample, async (root, request) => {
    let launches = 0
    const launch = async () => { launches++; return 'launched' }
    assert.equal(await transfer(root, request, launch), 'launched')
    assert.equal(await transfer(root, request, launch), 'duplicate')
    assert.equal(launches, 1)
  })
})

async function localRollouts(dir) {
  const result = []
  for (const entry of await readdir(dir, {withFileTypes: true})) {
    const file = path.join(dir, entry.name)
    if (entry.isDirectory()) result.push(...await localRollouts(file))
    else if (entry.name.startsWith('rollout-') && entry.name.endsWith('.jsonl')) result.push(file)
  }
  return result
}

function referenceCount(text) {
  reference.lastIndex = 0
  const count = (text.match(reference) || []).length
  reference.lastIndex = 0
  return count
}

test('replays real tool outputs and removes only copied supplier references', async () => {
  const files = await localRollouts(path.join(codexHome, 'sessions'))
  let outputCount = 0
  let referenceCountTotal = 0
  for (const file of files) {
    let records
    try { records = (await readFile(file, 'utf8')).split('\n').filter(Boolean).map(line => JSON.parse(line)) } catch { continue }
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
        `工具输出仍保留历史引用: ${path.basename(file)}`)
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
