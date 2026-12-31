import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile, appendFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import assert from 'node:assert/strict'
import { candidate, promptFor, readHandoff, sessionSurface, surfaceFile } from '../handoff.mjs'
import { launchDesktop, launchHandoff, transfer } from '../launch.mjs'
import { appServer, handoffStarted, marker, openDesktopThread, prepareSuccessor, successorFor } from '../successor.mjs'
import { isStopped, recordStop, rejectedContinuation } from '../stop.mjs'
import { followUsage } from '../pirten.hooks.mjs'

// No Codex process, desktop app, console or network is used here.
const time = new Date(2026, 0, 1, 12)
const uuid = n => {
  const stamp = time.getTime().toString(16).padStart(12, '0')
  return stamp.slice(0, 8) + '-' + stamp.slice(8) + '-7000-8000-00000000000' + n
}
const id = uuid(1), successor = uuid(2), provider = 'pirten', model = 'pirten/gpt-6.3-astra'
const row = {session: id, native_session: id, t: time.toISOString(), ms: 0, agent: 'codex', req: model,
  provider, ep: '/v1/responses', status: 400, upstream_status: 400, client_ip: '127.0.0.1'}
const limit = 'pirten: 本会话累计调用已达 100 次上限，请新开会话继续'
const record = (type, payload, at = time) => JSON.stringify({timestamp: at.toISOString(), type, payload}) + '\n'
const user = (text, at) => record('response_item', {type: 'message', role: 'user', content: [{type: 'input_text', text}]}, at)

async function home(t) {
  const parent = await realpath(os.tmpdir())
  const root = await mkdtemp(path.join(parent, 'magpie-pirten-test-'))
  t.after(async () => {
    assert.ok(path.basename(await realpath(root)).startsWith('magpie-pirten-test-'))
    await rm(root, {recursive: true, force: true})
  })
  await mkdir(path.join(root, 'sessions', '2026', '01', '01'), {recursive: true})
  return root
}
const rolloutFile = (root, thread) => path.join(root, 'sessions', '2026', '01', '01', 'rollout-2026-01-01T12-00-00-' + thread + '.jsonl')
const meta = (thread, patch = {}) => ({id: thread, source: 'cli', originator: 'codex-tui', model_provider: 'magpie', ...patch})

async function stopped(root, thread = id, patch = {}) {
  const turn = {model, turn_id: 'task', cwd: root, sandbox_policy: {type: 'danger-full-access'},
    approval_policy: 'never', effort: 'xhigh'}
  await writeFile(rolloutFile(root, thread), record('session_meta', {...meta(thread, patch), cwd: root}) +
    record('event_msg', {type: 'task_started', turn_id: 'task'}) + record('turn_context', turn) +
    user('<environment_context>x</environment_context>') + user('修复接续') +
    record('event_msg', {type: 'task_complete', turn_id: 'task', error: {message: limit}}))
  return candidate({...row, session: thread, native_session: thread}, +time, provider)
}

test('the app-server client speaks JSON lines and refuses server requests', async t => {
  const root = await home(t)
  const fake = path.join(root, 'fake-codex.mjs')
  await writeFile(fake, `
    import { createInterface } from 'node:readline'
    const send = message => process.stdout.write(JSON.stringify(message) + '\\n')
    createInterface({input: process.stdin}).on('line', line => {
      const message = JSON.parse(line)
      if (message.method === 'ask') {
        send({id: 99, method: 'item/commandExecution/requestApproval', params: {}})
        send({method: 'thread/started', params: {}})
      }
      if (message.method && message.id !== undefined) send({id: message.id, result: {method: message.method, argv: process.argv.slice(2)}})
      if (message.id === 99) send({method: 'declined', params: message.error})
    })
  `)
  const server = appServer([process.execPath, fake], process.env)
  assert.deepEqual(await server.call('ask', {}), {method: 'ask', argv: ['app-server', '--stdio']})
  await server.close()
  await assert.rejects(server.call('again', {}), /app-server/)
  const missing = appServer([path.join(root, 'no-such-codex.exe')], process.env)
  await assert.rejects(missing.call('initialize', {}), /app-server/)
})

function fakeServers(calls, patch = {}) {
  let servers = 0
  return async (codex, env, work) => {
    const server = ++servers
    return work({
      notify() {},
      async call(method, params) {
        calls.push({server, method, params})
        if (method === 'thread/start') {
          return {thread: {id: successor, source: 'vscode', originator: 'pirten_guard'}, model, modelProvider: 'magpie',
            approvalPolicy: 'never',
            sandbox: {type: 'dangerFullAccess'}, ...patch}
        }
        return {}
      }
    })
  }
}

test('the new thread copies the stopped settings and queues from a second process', async () => {
  const calls = []
  const turn = {model, sandbox_policy: {type: 'danger-full-access'}, approval_policy: 'never', effort: 'xhigh'}
  const input = {turn, cwd: 'D:\\work', prompt: '交接', source: id}
  assert.equal(await prepareSuccessor(['codex'], 'D:\\home', input, fakeServers(calls)), successor)
  const [start, note, settings, queue] = calls
  assert.deepEqual(start.params, {cwd: 'D:\\work', model, modelProvider: 'magpie', approvalPolicy: 'never',
    sandbox: 'danger-full-access', threadSource: 'user', config: {model_reasoning_effort: 'xhigh'}})
  assert.equal(note.method, 'thread/inject_items')
  assert.equal(note.params.items[0].content[0].text, marker)
  assert.deepEqual([settings.method, settings.server], ['thread/settings/update', 1])
  assert.deepEqual(settings.params, {threadId: successor, permissions: ':danger-full-access',
    approvalPolicy: 'never', model, effort: 'xhigh'})
  assert.deepEqual([queue.method, queue.server, queue.params.threadId, queue.params.input[0].text],
    ['thread/queue/add', 2, successor, '交接'])
  for (const patch of [{sandbox: {type: 'readOnly'}}, {model: 'other/model'}, {approvalPolicy: 'on-request'},
    {modelProvider: 'openai'}, {thread: {id: 'bad'}}, {thread: {id: successor, source: 'vscode', originator: 'codex-tui'}}]) {
    await assert.rejects(prepareSuccessor(['codex'], 'D:\\home', input, fakeServers([], patch)), /app-server-profile/)
  }
  await assert.rejects(prepareSuccessor(undefined, 'D:\\home', input, fakeServers([])), /app-server-profile/)
})

test('one prepared thread per stopped turn, and never a second one after it started', async t => {
  const root = await home(t)
  let made = 0
  const input = {turn: {turn_id: 'task'}, brief: {source: id, cwd: root}, surface: 'cli', prompt: 'x'}
  await mkdir(path.join(root, 'pirten-handoff', id), {recursive: true})
  const prepare = async () => { made++; return successor }
  assert.deepEqual(await successorFor(root, input, ['codex'], prepare), {thread: successor, started: false})
  assert.deepEqual(await successorFor(root, input, ['codex'], prepare), {thread: successor, started: false})
  assert.deepEqual(JSON.parse(await readFile(surfaceFile(root, successor), 'utf8')), {surface: 'cli', source: id})
  await writeFile(rolloutFile(root, successor), record('session_meta', meta(successor)) + user(promptFor(id, 'brief.json')))
  assert.equal(await handoffStarted(root, successor, id), true)
  assert.deepEqual(await successorFor(root, input, ['codex'], prepare), {thread: successor, started: true})
  assert.equal(made, 1)
  assert.equal(await handoffStarted(root, uuid(3), id), false)
})

test('terminal handoff queues first and only then passes the thread to the helper', async t => {
  const root = await home(t)
  const request = await stopped(root)
  const prepared = []
  const prepare = async (homeDir, input) => { prepared.push(input); return {thread: successor, started: false} }
  const status = await transfer(root, request, (turn, brief, saved, options) => launchHandoff(turn, brief, saved, options,
    (turn, brief, file, ask, provider, resume, pid, thread) => {
      assert.equal(thread, successor)
      assert.equal(ask, false)
      return 0
    }), prepare)
  assert.equal(status, 'resumed')
  assert.equal(prepared[0].surface, 'cli')
  assert.equal(prepared[0].turn.effort, 'xhigh')
  assert.match(prepared[0].prompt, new RegExp('^【Pirten 自动接续 ' + id + '】'))
})

test('a failed preparation or the branch question keeps the /new path', async t => {
  for (const [patch, prepare] of [
    [{}, async () => { throw new Error('app-server-profile') }],
    [{askBranch: true}, () => assert.fail('branch question needs /new')],
    [{queue: false}, () => assert.fail('queue turned off')]
  ]) {
    const root = await home(t)
    const request = {...await stopped(root), ...patch}
    const status = await transfer(root, request, (turn, brief, saved, options) => {
      assert.equal(options.successor, undefined)
      return 'same-tab'
    }, prepare)
    assert.equal(status, 'same-tab')
  }
})

test('desktop sessions open the prepared thread instead of typing', async t => {
  for (const originator of ['Codex Desktop', 'codex_work_desktop']) {
    const root = await home(t)
    const request = await stopped(root, id, {source: 'vscode', originator, thread_source: 'user'})
    const opened = []
    const status = await transfer(root, request, () => assert.fail('no console for the desktop app'),
      async () => ({thread: successor, started: false}),
      async (homeDir, brief, thread, options) => {
        assert.equal(options.claim(), true)
        opened.push(thread)
        return 'desktop'
      })
    assert.equal(status, 'desktop')
    assert.deepEqual(opened, [successor])
    assert.equal(await transfer(root, request, () => assert.fail('again'), () => assert.fail('again')), 'duplicate')
  }
})

test('desktop preparation failure releases the lock for a later attempt', async t => {
  const root = await home(t)
  const request = await stopped(root, id, {source: 'vscode', originator: 'Codex Desktop'})
  const status = await transfer(root, request, () => assert.fail('no console'), async () => { throw new Error('app-server-timeout') })
  assert.equal(status, 'app-server-failed')
  await assert.rejects(readFile(path.join(root, 'pirten-handoff', id, 'launch.lock')), {code: 'ENOENT'})
})

test('the desktop link is checked, opened once per attempt and confirmed by the rollout', async t => {
  const root = await home(t)
  const starts = []
  const start = (file, args, options) => {
    starts.push({file, args, options})
    const child = new EventEmitter()
    process.nextTick(() => child.emit('exit', 0))
    return child
  }
  await openDesktopThread(successor, start)
  assert.match(starts[0].file, /rundll32\.exe$/)
  assert.deepEqual(starts[0].args, ['url.dll,FileProtocolHandler', 'codex://threads/' + successor])
  assert.equal(starts[0].options.shell, false)
  for (const bad of ['x', successor + '&calc', '../' + successor]) assert.throws(() => openDesktopThread(bad, start))

  let opens = 0
  const options = {current: async () => true, claim: () => true}
  const open = async () => {
    if (++opens === 2) await writeFile(rolloutFile(root, successor), user(promptFor(id, 'brief.json')))
  }
  assert.equal(await launchDesktop(root, {source: id}, successor, options, open, async () => {}), 'desktop')
  assert.equal(opens, 2)
  await rm(rolloutFile(root, successor))
  opens = 0
  assert.equal(await launchDesktop(root, {source: id}, successor, options, async () => { opens++ }, async () => {}),
    'desktop-not-opened')
  assert.equal(opens, 3)
  assert.equal(await launchDesktop(root, {source: id}, successor, {...options, claim: () => false}, open), 'duplicate')
})

test('surfaces are recognised and a prepared thread chains only with its record', async t => {
  assert.equal(sessionSurface(meta(id), id), 'cli')
  assert.equal(sessionSurface(meta(id, {source: 'vscode', originator: 'codex_vscode'}), id), undefined)
  assert.equal(sessionSurface(meta(id, {thread_source: 'subagent'}), id), undefined)
  assert.equal(sessionSurface(meta(id, {source: 'vscode', originator: 'pirten_guard'}), id), 'successor')
  const root = await home(t)
  const request = await stopped(root, id, {source: 'vscode', originator: 'pirten_guard'})
  const file = rolloutFile(root, id)
  assert.equal(await readHandoff(root, file, request), undefined)
  await mkdir(path.dirname(surfaceFile(root, id)), {recursive: true})
  await writeFile(surfaceFile(root, id), JSON.stringify({surface: 'cli', source: uuid(9)}))
  assert.equal((await readHandoff(root, file, request)).surface, 'cli')
})

async function continuation(root, extra = '', replies = 0) {
  const at = ms => new Date(+time + ms)
  await writeFile(rolloutFile(root, successor), record('session_meta', meta(successor, {source: 'vscode', originator: 'pirten_guard'})) +
    user('<environment_context>x</environment_context>', at(-5000)) + user(promptFor(id, 'brief.json'), at(-4000)) +
    record('token_usage_record', {}, at(-3000)).repeat(replies) + extra)
}
const rejected = (patch = {}) => ({...row, session: successor, native_session: successor, t: new Date(+time - 100).toISOString(),
  ms: 100, err: 'pirten: 检测到 Magpie 等客户端脱敏代理用占位符替换真实内容，本会话已停止。', ...patch})
const providers = new Set([provider])

test('a refused continuation stops automation; delivery and user turns do not', async t => {
  const root = await home(t)
  await continuation(root, '', 20)
  assert.deepEqual(await rejectedContinuation(root, rejected(), providers), {session: successor, category: 'masking-placeholder'})
  assert.equal((await rejectedContinuation(root, rejected({status: 403, upstream_status: 403, err: 'x'}), providers)).category, 'rejected')
  for (const patch of [{status: 429, upstream_status: 429}, {status: 499, err_type: 'agent_canceled'}, {status: 502},
    {kind: 'memory_consolidation'}, {provider: 'other'}, {agent: 'claude'}, {ep: '/v1/responses/compact'},
    {session: id, native_session: id}]) {
    assert.equal(await rejectedContinuation(root, rejected(patch), providers), undefined, JSON.stringify(patch))
  }
  // A normal limit after real work is the ordinary chain; an immediate one is not.
  assert.equal(await rejectedContinuation(root, rejected({err: limit}), providers), undefined)
  await continuation(root, '', 2)
  assert.equal((await rejectedContinuation(root, rejected({err: limit}), providers)).category, 'early-limit')
  // Once the user has typed something of their own, a rejection is theirs.
  await continuation(root, user('接着改这里', new Date(+time - 1000)))
  assert.equal(await rejectedContinuation(root, rejected(), providers), undefined)
  await continuation(root, user('之后才发的', new Date(+time + 5000)))
  assert.ok(await rejectedContinuation(root, rejected(), providers))
})

test('the stop persists until the settings page resumes it', async t => {
  const root = await home(t)
  assert.equal(await isStopped(root), false)
  await recordStop(root, {session: successor, category: 'rejected'}, 1000)
  assert.equal(await isStopped(root), true)
  assert.equal(await isStopped(root, 999), true)
  assert.equal(await isStopped(root, 1001), false)
})

test('rejections are judged before the same poll can schedule another continuation', async t => {
  const root = await home(t)
  const usage = path.join(root, 'usage.jsonl')
  await writeFile(usage, '')
  const order = []
  const read = followUsage(usage, () => order.push('schedule'), undefined, async () => {
    await new Promise(resolve => setImmediate(resolve))
    order.push('judged')
  })
  await appendFile(usage, JSON.stringify(row) + '\n')
  await read(+time, provider)
  assert.deepEqual(order, ['judged', 'schedule'])
})
