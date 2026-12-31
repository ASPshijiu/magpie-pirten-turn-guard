import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile, appendFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import assert from 'node:assert/strict'
import { candidate, promptFor, readHandoff, sessionSurface, surfaceFile } from '../handoff.mjs'
import { confirmHandoff, launchDesktop, launchHandoff, transfer } from '../launch.mjs'
import { appServer, handoffStarted, marker, openDesktopThread, prepareSuccessor, successorFor } from '../successor.mjs'
import { isStopped, recordStop, supplierStop } from '../stop.mjs'
import { followUsage, observedClient, reviewLauncher } from '../pirten.hooks.mjs'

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

function fakeServers(root, calls, patch = {}, cold = {}) {
  let servers = 0
  const queue = []
  const open = async (codex, env, work) => {
    const server = ++servers
    return work({
      async call(method, params) {
        calls.push({server, method, params})
        if (method === 'thread/start' || method === 'thread/resume') {
          return {thread: {id: successor, source: 'vscode', originator: 'pirten_guard'}, model, modelProvider: 'magpie',
            cwd: root, approvalPolicy: 'never', approvalsReviewer: 'user', reasoningEffort: 'xhigh',
            activePermissionProfile: {id: ':danger-full-access'}, sandbox: {type: 'dangerFullAccess'}, ...patch,
            ...(method === 'thread/resume' ? cold : {})}
        }
        if (method === 'thread/settings/update') {
          const thread_settings = {model, model_provider_id: 'magpie', approval_policy: params.approvalPolicy,
            approvals_reviewer: 'user', reasoning_effort: params.effort, service_tier: params.serviceTier,
            permission_profile: {type: 'disabled'}, disabled_plugin_ids: params.disabledPluginIds}
          await writeFile(rolloutFile(root, successor), record('session_meta', meta(successor)) +
            record('event_msg', {type: 'thread_settings_applied', thread_id: successor, thread_settings}))
        }
        if (method === 'thread/queue/list') return {data: [...queue]}
        if (method === 'thread/queue/add') {
          const queuedSubmission = {id: 'item-' + calls.length, ...params}
          queue.push(queuedSubmission)
          return {queuedSubmission}
        }
        if (method === 'thread/queue/delete') {
          const i = queue.findIndex(entry => entry.id === params.queuedSubmissionId)
          assert.ok(i >= 0)
          queue.splice(i, 1)
        }
        return {}
      }
    })
  }
  open.queue = queue
  return open
}

const original = {model, turn_id: 'task', sandbox_policy: {type: 'danger-full-access'}, approval_policy: 'never',
  approvals_reviewer: 'user', effort: 'xhigh', applied: {service_tier: 'priority'}}

test('cold reload verifies the full policy and route before queueing, including temporary directory exclusions', async t => {
  const root = await home(t)
  const turn = {...original, sandbox_policy: {type: 'workspace-write', writable_roots: [root],
    network_access: false, exclude_tmpdir_env_var: true, exclude_slash_tmp: true}}
  const sandbox = {type: 'workspaceWrite', writableRoots: [root], networkAccess: false,
    excludeTmpdirEnvVar: true, excludeSlashTmp: true}
  const calls = []
  const input = {turn, cwd: root}
  const open = fakeServers(root, calls, {sandbox})
  assert.equal(await prepareSuccessor(['codex'], root, input, open), successor)
  const [start, note, settings, reload] = calls
  assert.equal(start.params.config.sandbox_workspace_write.exclude_slash_tmp, true)
  assert.equal(start.params.allowProviderModelFallback, false)
  assert.equal(start.params.serviceTier, 'priority')
  assert.equal(note.method, 'thread/inject_items')
  assert.equal(note.params.items[0].content[0].text, marker)
  assert.deepEqual(settings.params.sandboxPolicy, sandbox)
  assert.equal(settings.params.permissions, undefined)
  assert.equal(settings.params.effort, 'xhigh')
  assert.deepEqual([reload.method, reload.server, reload.params], ['thread/resume', 2, {threadId: successor, excludeTurns: true}])
  for (const change of [{sandbox: {type: 'readOnly'}}, {model: 'other/model'}, {approvalPolicy: 'on-request'},
    {modelProvider: 'openai'}, {thread: {id: 'bad'}}, {thread: {id: successor, source: 'vscode', originator: 'codex-tui'}},
    {reasoningEffort: 'low'}, {approvalsReviewer: 'auto_review'}, {serviceTier: 'flex'}, {disabledPluginIds: ['x']},
    {cwd: 'different'}, ...[{networkAccess: true}, {excludeSlashTmp: false}, {writableRoots: []}, {excludeTmpdirEnvVar: false}]
      .map(diff => ({sandbox: {...sandbox, ...diff}}))]) {
    const bad = fakeServers(root, [], {sandbox}, change)
    await assert.rejects(prepareSuccessor(['codex'], root, input, bad), /app-server-profile/)
    assert.deepEqual(bad.queue, [])
  }
  await assert.rejects(prepareSuccessor(undefined, root, input, open), /app-server-missing/)
})

test('one prepared thread per stopped turn, and never a second one after it started', async t => {
  const root = await home(t)
  const calls = [], open = fakeServers(root, calls)
  const input = {turn: original, brief: {source: id, cwd: root}, surface: 'cli', prompt: promptFor(id, 'brief.json')}
  await mkdir(path.join(root, 'pirten-handoff', id), {recursive: true})
  for (let attempt = 0; attempt < 2; attempt++) {
    const result = await successorFor(root, input, ['codex'], open)
    assert.equal(result.thread, successor)
    assert.equal(result.started, false)
    assert.equal(open.queue.length, 1)
    assert.equal(open.queue[0].input[0].text, input.prompt)
  }
  assert.equal(calls.find(c => c.method === 'thread/queue/add').server, 3)
  assert.deepEqual(JSON.parse(await readFile(surfaceFile(root, successor), 'utf8')), {surface: 'cli', source: id})
  await writeFile(rolloutFile(root, successor), record('session_meta', meta(successor)) + user(input.prompt))
  assert.equal(await handoffStarted(root, successor, id), true)
  assert.deepEqual(await successorFor(root, input, ['codex'], open), {thread: successor, started: true})
  assert.equal(calls.filter(c => c.method === 'thread/start').length, 1)
  assert.equal(await handoffStarted(root, uuid(3), id), false)
})

test('cancelled terminal and desktop handoffs withdraw only their own message before reopening', async t => {
  for (const surface of ['cli', 'shared', 'desktop']) {
    for (const reason of ['activity', 'abort', 'stop', 'timeout']) {
      const root = await home(t)
      const request = await stopped(root, id, surface === 'cli' ? {} : {
        source:'vscode', originator: surface === 'shared' ? 'codex-tui' : 'Codex Desktop'})
      const open = fakeServers(root, [])
      const controller = new AbortController()
      const prepare = (home, input) => successorFor(home, input, ['codex'], open)
      const launch = async (...args) => {
        assert.equal(open.queue.length, 1)
        open.queue.push({id:'manual', clientUserMessageId:'user', input:[{text:'keep'}]})
        if (reason === 'abort') controller.abort()
        if (reason === 'activity') await appendFile(rolloutFile(root, id), user('停止'))
        if (reason === 'stop') await recordStop(root, {session: uuid(3), category:'safety-violation'})
        if (reason === 'timeout') return surface === 'desktop' ? 'desktop-not-opened' : 'handoff-text-unconfirmed'
        assert.equal(await args[3].current(), false)
        return 'session-changed'
      }
      const result = await transfer(root, {...request, signal: controller.signal}, launch, prepare, launch)
      assert.equal(result, reason === 'timeout' ? (surface === 'desktop' ? 'desktop-not-opened' : 'handoff-text-unconfirmed') : 'session-changed')
      assert.deepEqual(open.queue.map(x => x.id), ['manual'])
    }
  }
})

test('a daemon-owned terminal resumes in the original tab and the next limit keeps that route', async t => {
  const root = await home(t)
  const request = await stopped(root, id, {source:'vscode', originator:'codex-tui', thread_source:'user'})
  const calls = [], open = fakeServers(root, calls)
  const commands = []
  const status = await transfer(root, request, (turn, brief, saved, options) => launchHandoff(turn, brief, saved, options,
    async (turn, brief, file, ask, provider, resume, pid, thread, control) => {
      assert.equal(control.surface, 'shared')
      assert.equal(thread, successor)
      assert.equal(ask, false)
      commands.push('/resume ' + thread)
      assert.equal(open.queue.length, 1)
      const next = meta(thread, {source:'vscode', originator:'pirten_guard'})
      await writeFile(rolloutFile(root, thread), record('session_meta', next) + user(open.queue.shift().input[0].text))
      return 0
    }), (home, input) => successorFor(home, input, ['codex'], open), () => assert.fail('opened desktop'))
  assert.equal(status, 'resumed')
  assert.deepEqual(commands, ['/resume ' + successor])
  assert.equal(await observedClient(root, successor), 'shared')
  assert.equal(calls.filter(c => c.method === 'thread/queue/add').length, 1)
  assert.equal(await transfer(root, request, () => assert.fail('retyped command')), 'duplicate')
})

test('terminal handoff queues first and only then passes the thread to the helper', async t => {
  const root = await home(t)
  const request = await stopped(root)
  const prepared = []
  const prepare = async (homeDir, input) => { prepared.push(input); return {thread: successor, started: false} }
  const status = await transfer(root, request, (turn, brief, saved, options) => launchHandoff(turn, brief, saved, options,
    async (turn, brief, file, ask, provider, resume, pid, thread) => {
      assert.equal(thread, successor)
      assert.equal(ask, false)
      await writeFile(rolloutFile(root, successor), user(prepared[0].prompt))
      return 0
    }), prepare)
  assert.equal(status, 'resumed')
  assert.equal(prepared[0].surface, 'cli')
  assert.equal(prepared[0].turn.effort, 'xhigh')
  assert.match(prepared[0].prompt, new RegExp('^【Pirten 自动接续 ' + id + '】'))
})

test('an open thread is confirmed only after its own handoff message is recorded', async t => {
  const root = await home(t)
  const file = rolloutFile(root, successor)
  await writeFile(file, record('session_meta', meta(successor)) + user(promptFor(uuid(3), 'other.json')))
  assert.equal(await confirmHandoff(root, successor, id, async () => {}), false)
  let waits = 0
  const received = await confirmHandoff(root, successor, id, async () => {
    if (++waits === 3) await appendFile(file, user(promptFor(id, 'brief.json')))
  })
  assert.ok(received)
  assert.equal(waits, 3)
})

test('a profile mismatch never falls back to /new, even with a legacy branch setting', async t => {
  const root = await home(t)
  const request = await stopped(root)
  for (const askBranch of [false, true]) {
    assert.equal(await transfer(root, {...request, askBranch}, () => assert.fail('unexpected key'),
      async () => { throw new Error('app-server-profile') }), 'app-server-profile')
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

const rejected = (patch = {}) => ({...row, session: successor, native_session: successor, t: new Date(+time - 100).toISOString(),
  ms: 100, err: 'pirten: 检测到 Magpie 等客户端脱敏代理用占位符替换真实内容，本会话已停止。', ...patch})
const providers = new Set([provider])

test('only explicit supplier restrictions pause other threads, including during a background review', () => {
  assert.deepEqual(supplierStop(rejected(), providers), {session: successor, category: 'masking-placeholder'})
  const err = 'pirten: 本会话已检测到疑似真实密钥或敏感违规内容，后续请求已自动中止；请清理后新开会话继续（账号未受影响）'
  assert.deepEqual(supplierStop({...row, err}, providers), {session: id, category: 'sensitive-content'})
  assert.equal(supplierStop(rejected({agent: 'pirten_guard'}), providers).category, 'masking-placeholder')
  assert.equal(candidate(rejected({agent: 'pirten_guard', err: limit}), +time, provider), undefined)
  for (const patch of [{status: 429, upstream_status: 429}, {status: 499, err_type: 'agent_canceled'}, {status: 502},
    {kind: 'memory_consolidation'}, {provider: 'other'}, {agent: 'claude'}, {ep: '/v1/responses/compact'},
    {upstream_status: undefined}, {upstream_status: 502}, {native_session: id}, {err: limit},
    {err: 'p2: 历史上下文引用无效'}, {err: 'p2: 本站只收文本，请去掉图片、音频、文件等非文本内容'},
    {status: 403, upstream_status: 403, err: 'pirten: No active subscription found for this group'}]) {
    assert.equal(supplierStop(rejected(patch), providers), undefined, JSON.stringify(patch))
  }
})

test('the stop persists until the settings page resumes it', async t => {
  const root = await home(t)
  assert.equal(await isStopped(root), false)
  await recordStop(root, supplierStop(rejected(), providers), 1000)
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

test('recorded client sources distinguish the shared TUI, independent TUI and desktop', async t => {
  const root = await home(t)
  for (const [patch, expected] of [[{}, 'cli'], [{source:'vscode'}, 'shared'],
      [{source:'vscode', originator:'Codex Desktop'}, 'desktop'], [{thread_source:'subagent'}, undefined]]) {
    await stopped(root, id, patch)
    assert.equal(await observedClient(root, id), expected)
  }
  await stopped(root, id, {source:'vscode', originator:'pirten_guard'})
  await mkdir(path.dirname(surfaceFile(root, id)), {recursive:true})
  await writeFile(surfaceFile(root, id), JSON.stringify({surface:'desktop', source:successor}))
  assert.equal(await observedClient(root, id), 'desktop')
})

test('desktop-only idle review waits for the bundled executable and uses it on the next tick', async () => {
  const launched = []
  let searches = 0
  const start = reviewLauncher(command => launched.push(command), () => undefined, async () => {
    searches++
    return ['desktop/codex.exe']
  })
  start()
  start()
  assert.deepEqual(launched, [])
  await new Promise(resolve => setImmediate(resolve))
  start()
  assert.equal(searches, 1)
  assert.deepEqual(launched, [['desktop/codex.exe']])
})

test('retry cannot resume a prepared thread with a manual message waiting', async t => {
  const root = await home(t)
  const calls = [], open = fakeServers(root, calls)
  const input = {turn: original, brief: {source: id, cwd: root}, surface: 'cli', prompt: promptFor(id, 'brief.json')}
  await mkdir(path.join(root, 'pirten-handoff', id), {recursive:true})
  await successorFor(root, input, ['codex'], open)
  open.queue.push({id:'manual', clientUserMessageId:'mine', input:[{text:'keep'}]})
  calls.length = 0
  await assert.rejects(successorFor(root, input, ['codex'], open), /session-changed/)
  assert.deepEqual(open.queue.map(item => item.id), ['manual'])
  assert.deepEqual(calls.map(c => c.method), ['thread/queue/list','thread/queue/delete'])
})

test('desktop cancellation after one link prevents all retries and removes the prepared message', async t => {
  const root = await home(t)
  const request = await stopped(root, id, {source:'vscode', originator:'Codex Desktop'})
  const open = fakeServers(root, [])
  const controller = new AbortController()
  const links = []
  const status = await transfer(root, {...request, signal:controller.signal}, () => assert.fail('no keys'),
    (home, input) => successorFor(home, input, ['codex'], open),
    (home, brief, thread, options) => launchDesktop(home, brief, thread, options,
      async target => { links.push(target) }, async () => { controller.abort() }))
  assert.equal(status, 'session-changed')
  assert.deepEqual(links, [successor])
  assert.deepEqual(open.queue, [])
})

test('a terminal writer lock alone cannot report delivery or leave a cancelled handoff queued', async t => {
  const root = await home(t)
  let checks = 0
  assert.equal(await confirmHandoff(root, successor, id, async () => {}, () => ++checks < 3), false)
  assert.equal(checks, 3)
  assert.equal(await confirmHandoff(root, successor, id, async () => {}), false)
  const file = rolloutFile(root, successor)
  await writeFile(file, user('ordinary message'))
  const ack = async () => appendFile(file, user(promptFor(id, 'brief.json')))
  assert.equal(await confirmHandoff(root, successor, id, ack), true)
})

test('a cancellation just after /resume cannot leave a stale queue or claim delivery', async t => {
  const root = await home(t)
  const request = await stopped(root)
  const open = fakeServers(root, [])
  const controller = new AbortController()
  const status = await transfer(root, {...request, signal:controller.signal}, () => {
    assert.equal(open.queue.length, 1)
    controller.abort()
    return 'resumed'
  }, (home, input) => successorFor(home, input, ['codex'], open))
  assert.equal(status, 'resume-unconfirmed')
  assert.deepEqual(open.queue, [])
})
