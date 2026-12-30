import { spawnSync } from 'node:child_process'
import test from 'node:test'
import assert from 'node:assert/strict'
import { appendFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { branchPrompt, candidate, cleanupReadBrief, promptFor } from '../handoff.mjs'
import { followUsage, handoffDelay } from '../pirten.hooks.mjs'
import { helperResult, launchHandoff, launchPending, recoverFocus, recoverWaiting, terminalArgs, transfer } from '../launch.mjs'

const time = new Date(2026, 0, 1, 12)
const stamp = time.getTime().toString(16).padStart(12, '0')
const id = stamp.slice(0, 8) + '-' + stamp.slice(8) + '-7000-8000-000000000001'
const row = {
  session: id, native_session: id, t: time.toISOString(), ms: 0, agent: 'codex',
  model: 'gpt-6.3-astra', provider: 'pirten', ep: '/v1/responses',
  status: 400, upstream_status: 400, client_ip: '127.0.0.1'
}
const request = candidate(row, +time, row.provider)
const limit = 'pirten: 本会话累计调用已达 100 次上限，请新开会话继续（前面已合格记录不受影响）'
const record = (type, payload) => JSON.stringify({timestamp: time, type, payload}) + '\n'
const user = text => record('response_item', {type: 'message', role: 'user', content: [{type: 'input_text', text}]})
const started = record('event_msg', {type: 'task_started', turn_id: 'task'})
const ended = message => record('event_msg', {type: 'task_complete', turn_id: 'task', error: {message}})

async function fixture(t, model = request.model) {
  const parent = await realpath(os.tmpdir())
  const home = await mkdtemp(path.join(parent, 'magpie-pirten-test-'))
  t.after(async () => {
    const absolute = await realpath(home)
    assert.equal(path.dirname(absolute), parent)
    assert.ok(path.basename(absolute).startsWith('magpie-pirten-test-'))
    await rm(absolute, {recursive: true, force: true})
  })
  const dir = path.join(home, 'sessions', '2026', '01', '01')
  await mkdir(dir, {recursive: true})
  const file = path.join(dir, 'rollout-2026-01-01T12-00-00-' + id + '.jsonl')
  const meta = {id, source: 'cli', originator: 'codex-tui', model_provider: 'magpie', cwd: home}
  const turn = {model, turn_id: 'task', cwd: home, sandbox_policy: {type:'workspace-write'}, approval_policy: 'on-request'}
  const log = record('session_meta', meta) + started + record('turn_context', turn) +
    user('# AGENTS.md instructions for demo') + user('继续检查，不要推送') +
    record('response_item', {type:'reasoning', text:'private'}) +
    record('compacted', {replacement_history: []}) +
    record('response_item', {type:'custom_tool_call', call_id:'c', name:'exec', input:'*** Update File: main.ts'}) +
    record('response_item', {type:'custom_tool_call_output', call_id:'c', output:'private'})
  await writeFile(file, log + ended(limit))
  return {home, file, log, turn}
}

test('Only recent local Codex rejections from the selected supplier qualify', () => {
  assert.equal(request.id, id)
  assert.equal(candidate(row, +time), undefined)
  assert.equal(candidate(row, +time, ''), undefined)
  assert.equal(candidate(row, +time, '我的供应商'), undefined)
  for (const patch of [{agent:'other'}, {provider:'other'}, {status:200}, {upstream_status:429},
    {ep:'/v1/responses/compact'}, {session:'invalid'}, {client_ip:'192.0.2.1'}, {native_session:'child'}]) {
    assert.equal(candidate({...row, ...patch}, +time, row.provider), undefined)
  }
  assert.equal(candidate(row, +time + 61000, row.provider), undefined)
})

test('The elapsed usage poll counts toward the wait, including saved delay preferences', () => {
  const ended = request.ended
  for (const seconds of [undefined, 1, 3, 5, 10, 30]) {
    const delay = (seconds || 1) * 1000
    assert.equal(handoffDelay(ended, seconds, ended + 870), delay - 870)
    assert.equal(handoffDelay(ended, seconds, ended + delay + 100), 0)
    assert.equal(handoffDelay(ended, seconds, ended - 200), delay)
  }
})

test('Start at EOF, handle split writes, ignore success and malformed records', async t => {
  const {home} = await fixture(t)
  const file = path.join(home, 'usage.jsonl')
  const line = JSON.stringify(row) + '\n'
  await writeFile(file, line)
  const found = []
  const read = followUsage(file, event => found.push(event))
  await appendFile(file, 'bad pirten\n' + JSON.stringify({...row, status:200}) + '\n' + line.slice(0, 30))
  await read(+time, row.provider)
  assert.deepEqual(found, [])
  await appendFile(file, line.slice(30))
  await read(+time, row.provider)
  await read(+time, row.provider)
  assert.deepEqual(found, [request])
})

test('Selected supplier can hand off its own model or the original routing group', async t => {
  for (const model of ['alternate/gpt-6.3-astra', 'group/coding']) {
    const {home, file, log} = await fixture(t, model)
    const usage = path.join(home, 'usage.jsonl')
    const rejected = {...row, provider: 'alternate', req: model}
    assert.equal(candidate(rejected, +time, row.provider), undefined)
    assert.equal(candidate({...rejected, req: 'alternate;bad/model'}, +time, 'alternate'), undefined)
    await writeFile(usage, '')
    const found = []
    const read = followUsage(usage, event => found.push(event))
    await appendFile(usage, [row, rejected].map(value => JSON.stringify(value) + '\n').join(''))
    await read(+time, 'alternate')
    assert.deepEqual(found, [{...request, provider: 'alternate', model}])

    const alternateLimit = limit.replace('pirten: ', '')
    await writeFile(file, log + ended('HTTP 400: invalid request'))
    assert.equal(await transfer(home, found[0], () => assert.fail('unexpected launch')), 'skipped')
    await writeFile(file, log + ended(alternateLimit))
    assert.equal(await transfer(home, found[0], (turn, brief, saved) => {
      const args = terminalArgs(turn, brief, saved, ['codex.exe'])
      assert.equal(args[args.indexOf('-m') + 1], model)
    }), 'launched')
  }
})

test('p2 can require a new session at the 250K context limit before 100 calls', async t => {
  const model = 'p2/gpt-6.2-sol'
  const {home, file, log} = await fixture(t, model)
  const message = 'p2: 当前会话上下文已接近 250K 上限，请直接新开一个会话继续（此前已完成的轮次会自动保留计入通过率） (HTTP 400, invalid_request_error)'
  const rejected = candidate({...row, provider:'p2', req:model}, +time, 'p2')
  await writeFile(file, log + ended('p2: 当前会话上下文已接近 250K 上限'))
  assert.equal(await transfer(home, rejected, () => assert.fail('unexpected launch')), 'skipped')
  await writeFile(file, log + ended(message))
  const status = await transfer(home, rejected, (turn, brief) => {
    assert.equal(turn.model, model)
    assert.equal(brief.source, id)
  })
  assert.equal(status, 'launched')
})

test('Concurrent and repeated events produce one launch, with a local brief only', async t => {
  const {home} = await fixture(t)
  let count = 0
  async function launch(turn, brief, file) {
    count++
    const saved = await readFile(file, 'utf8')
    assert.equal(saved.includes('private'), false)
    assert.equal(brief.user.length, 1)
    assert.equal(brief.user[0].text, '继续检查，不要推送')
    assert.deepEqual(brief.files, ['main.ts'])
    assert.equal(brief.lastTool.resultLine, 9)
    const args = terminalArgs(turn, brief, file, ['codex.exe'])
    assert.equal(args[args.indexOf('-C') + 1], home)
    assert.equal(args.at(-1), promptFor(id, file))
    assert.equal(args.includes(branchPrompt), false)
    assert.equal(args.join(' ').includes('不要推送'), false)
    assert.ok(args.includes('workspace-write') && args.includes('on-request') && args.includes(request.model))
    assert.throws(() => terminalArgs(turn, {...brief, cwd:home+';x'}, file, ['codex.exe']))
  }
  const results = await Promise.all([transfer(home, request, launch), transfer(home, request, launch)])
  assert.deepEqual(results.sort(), ['duplicate','launched'])
  assert.equal(await transfer(home, request, launch), 'duplicate')
  assert.equal(count, 1)
})

test('Ordinary failure, interruption, later activity, other model and subagent do not launch', async t => {
  const {home, file, log} = await fixture(t)
  const blocked = () => assert.fail('unexpected launch')
  for (const content of [
    log + ended('HTTP 400'), log + ended(''), log + ended(limit) + started,
    log + record('event_msg', {type:'turn_aborted'}), log.replace('codex-tui','other') + ended(limit),
    log + record('event_msg', {type:'turn_aborted', turn_id:'task'}) + ended(limit),
    log.replace('pirten/gpt','other/gpt') + ended(limit), log.replace('"cli"', '"agent"') + ended(limit)
  ]) {
    await writeFile(file, content)
    assert.equal(await transfer(home, request, blocked), 'skipped')
  }
})

const lateCommand = (turn_id = 'task', exit_code = 0) => record('event_msg', {
  type:'item_completed', turn_id, item:{type:'CommandExecution', status:'completed', exit_code}
})

test('Only a delayed command completion from the failed turn may follow the limit', async t => {
  const {home, file, log} = await fixture(t)
  const before = log + ended(limit) + lateCommand()
  for (const extra of [lateCommand('other'), started, user('继续'), record('event_msg', {type:'turn_aborted'}),
    record('event_msg', {type:'item_completed', turn_id:'task', item:{type:'UserMessage'}})]) {
    await writeFile(file, before + extra + lateCommand())
    assert.equal(await transfer(home, request, () => assert.fail('new activity')), 'skipped')
  }
  await writeFile(file, before + lateCommand('task', 1))
  assert.equal(await transfer(home, request, (turn, brief) => {
    assert.equal(brief.lastCommand.exitCode, 1)
  }), 'launched')
})

test('A command finishing during the console wait refreshes the pending brief once', async t => {
  const {home, file} = await fixture(t)
  let attempts = 0, clock = 0
  const run = (turn, brief, saved, options) => launchPending(turn, brief, saved, options, async () => {
    if (++attempts === 1) {
      clock += 1800 // command completion arrives after the short terminal retry window
      await appendFile(file, lateCommand('task', -1))
      return 'session-changed'
    }
    assert.equal(JSON.parse(await readFile(saved, 'utf8')).lastCommand.exitCode, -1)
    return 'same-tab'
  }, async () => {}, () => clock)
  assert.equal(await transfer(home, request, run), 'same-tab')
  assert.equal(attempts, 2)
})

test('A new user turn during the console wait cancels even if another command finishes', async t => {
  const {home, file} = await fixture(t)
  let attempts = 0
  const run = (turn, brief, saved, options) => launchPending(turn, brief, saved, options, async () => {
    attempts++
    await appendFile(file, started + lateCommand())
    return 'session-changed'
  }, async () => {})
  assert.equal(await transfer(home, request, run), 'session-changed')
  assert.equal(attempts, 1)
})

test('Completed file changes include escaped patches and renames, excluding failed proposals', async t => {
  const {home, file, log} = await fixture(t)
  const edit = (status, changes) => record('event_msg', {
    type:'item_completed', turn_id:'task', item:{type:'FileChange', status, changes}
  })
  const from = path.join(home,'old.js'), to = path.join(home,'new.js')
  const patch = record('response_item', {type:'custom_tool_call', call_id:'patch', name:'exec',
    input:JSON.stringify('*** Begin Patch\n*** Update File: old.js\n*** End Patch')})
  await writeFile(file, log + patch + edit('failed', {'main.ts':{type:'update'}}) +
    edit('completed', {[from]:{type:'update', move_path:to, unified_diff:'private diff'}}) +
    edit('completed', {[to]:{type:'update'}, 'gone.js':{type:'delete'}}) + ended(limit))
  assert.equal(await transfer(home, request, (turn, brief) => {
    assert.deepEqual(brief.files, [from, to, 'gone.js'])
  }), 'launched')
})

test('Failed launch releases lock and the next handoff carries forward user requirements', async t => {
  const {home, file, log} = await fixture(t)
  await assert.rejects(transfer(home, request, () => {throw new Error('launch-failed')}), /launch-failed/)
  let prompt
  await transfer(home, request, (turn, brief, saved) => {prompt = promptFor(id, saved)})
  const second = id.slice(0,-1) + '7'
  const next = log.replace(id, second).replace(user('继续检查，不要推送'), user(prompt) + user('追加要求'))
  await writeFile(file.replace(id,second), next + ended(limit))
  const result = await transfer(home, {...request, id:second}, (turn, brief) => {
    assert.deepEqual(brief.user.map(item => item.text), ['继续检查，不要推送', '追加要求'])
  })
  assert.equal(result, 'launched')
})

test('native Codex context is omitted without dropping user text in the same record', async t => {
  const {home, file, log} = await fixture(t)
  const mixed = record('response_item', {type:'message', role:'user', content:[
    {type:'input_text', text:'# AGENTS.md instructions for demo\nold rules'},
    {type:'input_text', text:'<environment_context>old environment</environment_context>'},
    {type:'input_text', text:'核对分支'}
  ]})
  await writeFile(file, log + mixed + user('<subagent_notification>old result</subagent_notification>') + ended(limit))
  const status = await transfer(home, request, (turn, brief) => {
    assert.deepEqual(brief.user.map(item => item.text), ['继续检查，不要推送', '核对分支'])
  })
  assert.equal(status, 'launched')
})

test('Handoff keeps real instructions and the last command exit code without raw log text', async t => {
  const {home, file, log} = await fixture(t)
  const header = '# AGENTS.md instructions\n\n<INSTRUCTIONS>\nproject rules\n</INSTRUCTIONS>'
  const command = (exit_code, turn_id = 'task') => record('event_msg', {
    type:'item_completed', turn_id, item:{type:'CommandExecution', exit_code,
      command:'private command', aggregated_output:'private output'}
  })
  const mixed = record('response_item', {type:'message', role:'user', content:[
    {type:'input_text', text:header}, {type:'input_text', text:'确认本地修改'}
  ]})
  await writeFile(file, log + user(header) + mixed + command(0) + command(1) + command(0, 'other') + ended(limit))
  assert.equal(await transfer(home, request, async (turn, brief, saved) => {
    const content = await readFile(saved, 'utf8')
    assert.deepEqual(brief.user.map(item => item.text), ['继续检查，不要推送','确认本地修改'])
    assert.deepEqual(brief.lastCommand, { exitCode: 1, at: time.toISOString() })
    assert.doesNotMatch(content, /private|project rules|\.jsonl/)
    assert.equal(brief.rollout, undefined)
  }), 'launched')
})

test('Upgrading mid-chain removes copied references and injected rules even after brief cleanup', async t => {
  const {home, file, log} = await fixture(t)
  const reader = id.slice(0, -1) + '6'
  const oldRef = 'pirten_ref:v1:' + 'a'.repeat(50)
  let saved
  await transfer(home, request, (turn, brief, path) => { saved = path })
  const legacy = JSON.parse(await readFile(saved, 'utf8'))
  legacy.rollout = file
  legacy.user.unshift({text:'# AGENTS.md instructions\n\n<INSTRUCTIONS>\nold rules\n</INSTRUCTIONS>'})
  legacy.progress.push({text:'检查中 ' + oldRef, source:id})
  const body = JSON.stringify(legacy, null, 2)
  await writeFile(saved, body)
  const receiving = log.replace(id, reader).replace(user('继续检查，不要推送'), user(promptFor(id, saved)))
  const read = record('response_item', {type:'function_call_output', output:body})
  await writeFile(file.replace(id,reader), receiving + read + record('token_usage_record', {}) +
    user('继续 ' + oldRef) + ended(limit))
  assert.equal(await cleanupReadBrief(home, reader), 'removed')
  assert.equal(await transfer(home, {...request, id:reader}, async (turn, brief, path) => {
    assert.doesNotMatch(await readFile(path, 'utf8'), /pirten_ref:|old rules|\.jsonl/)
    assert.equal(brief.user[0].text, '继续检查，不要推送')
    assert.equal(brief.user.length, 2)
    assert.match(brief.user[1].text, /^继续 /)
    assert.match(brief.progress[0].text, /^检查中 /)
  }), 'launched')
})

test('a branch question without an automatic handoff remains a user requirement', async t => {
  const {home, file, log} = await fixture(t)
  await writeFile(file, log.replace(user('继续检查，不要推送'), user(branchPrompt)) + ended(limit))
  await transfer(home, request, (turn, brief) => {
    assert.deepEqual(brief.user.map(item => item.text), [branchPrompt])
  })
})

test('Use current tab by default. Never duplicate an in-progress switch or overwrite a draft', async t => {
  const {home} = await fixture(t)
  const separate = () => assert.fail('unexpected new tab')
  const current = code => (turn, brief, saved, options) => {
    return launchHandoff(turn, brief, saved, options, async () => code, separate)
  }
  assert.equal(await transfer(home, request, current(11)), 'busy')
  assert.equal(await transfer(home, request, current(25)), 'composer-not-focused')
  assert.equal(await transfer(home, request, current(23)), 'limit-not-visible')
  assert.equal(await transfer(home, request, current(18)), 'new-thread-active-or-closed')
  assert.equal(await transfer(home, request, current(19)), 'new-writer-not-exclusive')
  assert.equal(await transfer(home, request, current(helperResult(33, 'pirten-win32=6'))), 'terminal-io-read-6')
  assert.equal(await transfer(home, request, current(helperResult(35, 'pirten-win32=5'))), 'terminal-io-write-5')
  assert.equal(await transfer(home, request, current(helperResult(37, 'pirten-win32=5\r\n'))), 'terminal-io-cursor-5')
  assert.equal(helperResult(37, 'unexpected diagnostic'), 'terminal-io-cursor')
  assert.equal(helperResult(17, 'pirten-focus=42'), 17)
  assert.equal(helperResult(17, 'pirten-check=paste-19\npirten-focus=42'), 17)
  assert.equal(helperResult(17, 'pirten-focus=0'), 17)
  assert.equal(await transfer(home, request, current(1)), 'helper-exit-1')
  await assert.rejects(transfer(home, request, current(12)), /same-tab-incomplete/)
  assert.equal(await transfer(home, request, current(0)), 'same-tab')
  assert.equal(await transfer(home, request, current(0)), 'duplicate')
})

test('Only explicit new-tab mode can start another terminal after the original closes', async t => {
  const {home, turn} = await fixture(t)
  const brief = {source: id, cwd: home}
  let count = 0
  const separate = () => { count++ }
  const unexpected = () => assert.fail('unexpected switch')
  assert.equal(await launchHandoff(turn, brief, 'brief.json', {tabMode:'new'}, unexpected, separate), 'new-tab')
  assert.equal(await launchHandoff(turn, brief, 'brief.json', {tabMode:'same'}, () => 10, separate), 'terminal-unavailable')
  assert.equal(count, 1)
})

test('The original tab waits for focus and never launches another terminal, including on helper code 28', async () => {
  for (const tabMode of [undefined, 'same']) {
    for (const code of [20, 21, 22, 23, 25, 28, 29, 'terminal-io-before-read-6']) {
      let clock = 0, attempts = 0, sent = 0
      const options = {tabMode, current: () => true, backgroundCurrent: () => true}
      const forbidden = () => assert.fail('opened another terminal for ' + code)
      const run = (...args) => launchHandoff(...args, () => {
        attempts++
        if (clock >= 2000) {
          sent++
          return 0
        }
        clock += 1200
        return code
      }, forbidden)
      const result = await launchPending({}, {}, '', options, run, ms => { clock += ms }, () => clock, forbidden)
      assert.equal(result, 'same-tab')
      assert.ok(attempts > 1)
      assert.equal(sent, 1)
    }
  }
})

test('After /new, six more writers at paste never cause duplicate or a second launch',
    {skip: process.platform !== 'win32'}, async t => {
  // Dec 30 18:26/18:28. Exercise claim_typing and claimed against the SAME
  // temporary file. TerminalReplay intercepts the console, clock and every key.
  const {home} = await fixture(t)
  await writeFile(path.join(home, 'config.toml'), 'model_provider="magpie"\nmodel=' + JSON.stringify(request.model))
  const locks = path.join(home, 'thread-writer-locks')
  await mkdir(locks)
  await writeFile(path.join(locks, id + '.lock'), '')
  const script = String.raw`
import io, json, sys
from pathlib import Path
from unittest.mock import Mock, patch
sys.path.insert(0, sys.argv[1])
import test_same_tab as replay
tab = replay.tab
saved, replay.MODEL, prompt = Path(sys.argv[2]), sys.argv[3], sys.argv[4]
home = saved.parents[2]
locks = home / "thread-writer-locks"
unsent = saved.with_name("launch.unsent")
env = {"PIRTEN_GUARD_PROVIDER": "pirten", "PIRTEN_GUARD_UNSENT": str(unsent)}
case = replay.TerminalReplay()
case.setUp()
try:
    case.picker = None
    def send(pid, text):
        assert not unsent.exists()
        case.send(pid, text)
        if len(case.sent) == 2:
            (locks / case.new.name).touch()
            case.frame = case.welcome(str(home))
        if text == prompt:
            case.frame = case.welcome(str(home), "› " + prompt)
    def screen(expected=None):
        if len(case.sent) == 2:
            # The first replacement check already enumerated the outgoing writer.
            for i in range(3, 9):
                (locks / ("01234567-89aa-7000-8000-00000000000%d.lock" % i)).touch()
        return case.frame
    diagnostic = io.StringIO()
    with patch.object(tab, "kernel", Mock()), patch.dict(tab.os.environ, env, clear=True), \
         patch.object(tab.time, "time", create=True, return_value=1000), \
         patch.object(tab, "send", send), patch.object(tab, "screen", screen), \
         patch.object(tab.sys, "stderr", diagnostic):
        code = tab.main(saved, replay.MODEL, prompt)
    print(json.dumps([code, diagnostic.getvalue(), case.sent]))
finally:
    case.doCleanups()
`
  const forbidden = () => assert.fail('opened another terminal')
  const keys = []
  const run = (turn, brief, saved, options) => launchHandoff(turn, brief, saved, options, () => {
    assert.equal(keys.length, 0, 'restarted the helper after /new')
    const child = spawnSync('py', ['-3', '-I', '-B', '-c', script, import.meta.dirname, saved, turn.model, promptFor(id, saved)],
      {encoding:'utf8', windowsHide:true, timeout:10000})
    assert.equal(child.status, 0, child.stderr)
    const [code, diagnostic, sent] = JSON.parse(child.stdout)
    keys.push(...sent)
    assert.equal(options.claimed(), true)
    return helperResult(code, diagnostic)
  }, forbidden)
  const launch = (...args) => launchPending(...args, run, async () => {}, () => 0, forbidden)
  const result = await transfer(home, {...request, tabMode:'same'}, launch)
  assert.equal(result, 'same-tab')
  const root = path.join(home, 'pirten-handoff')
  assert.deepEqual(keys, ['/new', '\r', promptFor(id, path.join(root, id, 'brief.json')), '\r'])
  for (const file of [path.join(id, 'launch.unsent'), id + '.focus.json', id + '.waiting.json']) {
    await assert.rejects(readFile(path.join(root, file)), {code:'ENOENT'})
  }
  assert.equal(await transfer(home, request, forbidden), 'duplicate')
})

test('A post-key diagnostic cannot re-enter the pre-key focus wait', async t => {
  for (const [code, check, expected] of [[17, 'paste-19', 'handoff-text-unconfirmed'],
    [17, 'enter-19', 'handoff-text-unconfirmed'], [14, '', 'new-command-changed']]) {
    const {home} = await fixture(t)
    const forbidden = () => assert.fail('retried after a key')
    const run = (turn, brief, saved, options) => launchHandoff(turn, brief, saved, options, async () => {
      await rm(path.join(path.dirname(saved), 'launch.unsent'))
      return helperResult(code, (check ? 'pirten-check=' + check + '\r\n' : '') + 'pirten-focus=42\r\n')
    }, forbidden)
    const result = await transfer(home, {...request, tabMode:'same'}, (...args) =>
      launchPending(...args, run, forbidden, () => 0, forbidden))
    assert.equal(result, expected)
  }
})

test('A blocked original tab stops on takeover or timeout and leaves its brief for recovery', async t => {
  for (const takeover of [true, false]) {
    const {home, file} = await fixture(t)
    const writer = path.join(home, 'thread-writer-locks', id + '.lock')
    await mkdir(path.dirname(writer))
    await writeFile(writer, '')
    let attempts = 0, clock = 0
    const forbidden = () => assert.fail('unexpected new tab')
    const run = (...args) => launchHandoff(...args, () => { attempts++; return 28 }, forbidden)
    const wait = async ms => {
      clock += ms
      if (takeover) await appendFile(file, started)
    }
    const result = await transfer(home, {...request, tabMode:'same'}, (...args) =>
      launchPending(...args, run, wait, () => clock, forbidden))
    assert.equal(result, takeover ? 'session-changed' : 'same-tab-not-ready')
    if (takeover) assert.equal(attempts, 1)
    else assert.ok(clock > 280000 && clock <= 300000)
    const dir = path.join(home, 'pirten-handoff', id)
    assert.equal(JSON.parse(await readFile(path.join(dir, 'brief.json'), 'utf8')).source, id)
    for (const name of ['launch.lock', 'launch.unsent']) {
      await assert.rejects(readFile(path.join(dir, name)), {code:'ENOENT'})
    }
  }
})

test('A verified background limit opens just one tab with the same source, model and cwd', async t => {
  const {home} = await fixture(t)
  const opened = []
  const writer = path.join(home, 'thread-writer-locks', id + '.lock')
  await mkdir(path.dirname(writer))
  await writeFile(writer, '')
  const fallback = (turn, brief, file, options) =>
    launchHandoff(turn, brief, file, options, () => 28, (turn, brief, file, ask) => {
      opened.push(terminalArgs(turn, brief, file, ['codex.exe'], ask))
    })
  const automatic = {...request, tabMode:'auto'}
  const [a, b] = await Promise.all([transfer(home, automatic, fallback), transfer(home, automatic, fallback)])
  assert.deepEqual([a,b].sort(), ['background-tab', 'duplicate'])
  assert.equal(opened.length, 1)
  const args = opened[0]
  assert.equal(args[args.indexOf('-C') + 1], home)
  assert.equal(args[args.indexOf('-m') + 1], request.model)
  assert.equal(args.at(-1), promptFor(id, path.join(home, 'pirten-handoff', id, 'brief.json')))
  assert.equal(await transfer(home, request, fallback), 'duplicate')
})

test('A changed route waits in the original tab and keeps -m in opt-in automatic mode', {skip: process.platform !== 'win32'}, async t => {
  // The welcome page can show the same model name on two different routes.
  // Use the real helper's decision with an isolated home and a fake console.
  const script = [
    'import json, sys',
    'from pathlib import Path',
    'from unittest.mock import Mock, patch',
    'sys.path.insert(0, sys.argv[1])',
    'from test_same_tab import TerminalReplay, tab',
    'case = TerminalReplay()',
    'case.setUp()',
    'try:',
    '    case.picker = None',
    '    with patch.object(tab, "kernel", Mock()), patch.dict(tab.os.environ, {}, clear=True):',
    '        code = tab.main(Path(sys.argv[2]), sys.argv[3], sys.argv[4])',
    '    print(json.dumps([code, len(case.sent)]))',
    'finally:',
    '    case.doCleanups()'
  ].join('\n')
  for (const model of ['original/gpt-6.3-astra', 'group/coding']) {
    const {home} = await fixture(t, model)
    await writeFile(path.join(home, 'config.toml'), 'model_provider="magpie"\nmodel="default/gpt-6.3-astra"')
    await mkdir(path.join(home, 'thread-writer-locks'))
    await writeFile(path.join(home, 'thread-writer-locks', id + '.lock'), '')
    const original = candidate({...row, req: model}, +time, row.provider)
    const opened = []
    const run = (turn, brief, file, options) => launchHandoff(turn, brief, file, options, () => {
      const child = spawnSync('py', ['-3', '-I', '-B', '-c', script, import.meta.dirname, file, turn.model, promptFor(id, file)],
        {encoding:'utf8', windowsHide:true, timeout:10000})
      assert.equal(child.status, 0, child.stderr)
      const [code, keys] = JSON.parse(child.stdout)
      assert.equal(keys, 0)
      return code
    }, (turn, brief, file) => opened.push(terminalArgs(turn, brief, file, ['codex.exe'])))
    assert.equal(await transfer(home, original, run), 'same-tab-not-ready')
    assert.equal(opened.length, 0)
    const automatic = {...original, tabMode:'auto'}
    const statuses = await Promise.all([transfer(home, automatic, run), transfer(home, automatic, run)])
    assert.deepEqual(statuses.sort(), ['background-tab', 'duplicate'])
    assert.equal(opened.length, 1)
    const [args] = opened
    assert.equal(args[args.indexOf('-m') + 1], model)
    assert.equal(args[args.indexOf('-C') + 1], home)
    assert.equal(args[args.indexOf('-c') + 1], 'model_provider=magpie')
    assert.equal(args.at(-1), promptFor(id, path.join(home, 'pirten-handoff', id, 'brief.json')))
  }
})

test('A helper that already claimed the first key also blocks a separate tab', async t => {
  for (const tabMode of ['auto', 'new']) {
    const {home} = await fixture(t)
    const writer = path.join(home, 'thread-writer-locks', id + '.lock')
    await mkdir(path.dirname(writer))
    await writeFile(writer, '')
    let opened = 0
    const result = await transfer(home, {...request, tabMode}, async (turn, brief, file, options) => {
      const marker = path.join(path.dirname(file), 'launch.unsent')
      await rm(marker) // Simulate a surviving helper taking the marker first.
      return launchHandoff(turn, brief, file, options, () => 28, () => { opened++ })
    })
    assert.equal(result, 'duplicate')
    assert.equal(opened, 0)
    assert.equal(await transfer(home, request, () => assert.fail('claimed')), 'duplicate')
  }
})

test('Cancel the background launch when the source closes, changes or a new request arrives', async t => {
  const {home, file} = await fixture(t)
  const writer = path.join(home, 'thread-writer-locks', id + '.lock')
  const run = async (act, active) => transfer(home, {...request, active, tabMode:'auto'}, (turn, brief, saved, options) =>
    launchHandoff(turn, brief, saved, options, async () => {
      await act()
      return 28
    }, () => assert.fail('must not open a new tab')))
  assert.equal(await run(() => {}), 'session-changed')
  await mkdir(path.dirname(writer))
  await writeFile(writer, '')
  let active = true
  assert.equal(await run(() => { active = false }, () => active), 'session-changed')
  assert.equal(await run(() => appendFile(file, started)), 'session-changed')
})

test('Draft and layout waits keep the lock, cancel on activity and never retry after key input', async t => {
  const {home} = await fixture(t)
  const run = (turn, brief, saved, options) => {
    const states = ['composer-not-empty', 'layout-unrecognized', helperResult(43, 'pirten-win32=6'), 'same-tab']
    return launchPending(turn, brief, saved, options, () => states.shift(), async () => {
      assert.equal(await transfer(home, request, () => assert.fail('duplicate launch')), 'duplicate')
    })
  }
  assert.equal(await transfer(home, request, run), 'same-tab')
  const opts = {current: () => true}
  for (const status of ['new-command-not-recognized', 'new-thread-not-found', 'terminal-io-write-5', 'terminal-io-read-6',
      'handoff-text-unconfirmed', 'new-composer-not-ready', 'new-thread-active-or-closed',
      'new-writer-not-exclusive', 'terminal-unavailable']) {
    assert.equal(await launchPending({}, {}, '', opts, () => status, () => assert.fail('retry')), status)
  }
  let attempts = 0, clock = 0
  const result = await launchPending({}, {}, '', opts, () => {
    attempts++
    return 'composer-not-empty'
  }, async delay => { clock += delay }, () => clock)
  assert.equal(result, 'composer-not-empty')
  assert.ok(attempts > 1 && clock < 300000)
})

test('A completed handoff receipt survives a waiting job and prevents another launch', async t => {
  const {home} = await fixture(t)
  const writer = path.join(home, 'thread-writer-locks', id + '.lock')
  await mkdir(path.dirname(writer))
  await writeFile(writer, '')
  const receipt = JSON.stringify({reader:'already-received', digest:'saved'})
  const lock = path.join(home, 'pirten-handoff', id, 'launch.lock')
  const result = await transfer(home, {...request, tabMode:'auto'}, (turn, brief, saved, options) =>
    launchHandoff(turn, brief, saved, options, async () => {
      await writeFile(lock, receipt)
      return 28
    }, () => assert.fail('already received')))
  assert.equal(result, 'session-changed')
  assert.equal(await readFile(lock, 'utf8'), receipt)
  assert.equal(await transfer(home, request, () => assert.fail('already completed')), 'duplicate')
})

test('only an explicit boolean enables the branch question in each launch mode', async t => {
  const {home, turn} = await fixture(t)
  const brief = {source: id, cwd: home}
  for (const askBranch of [undefined, false, 'true', true]) {
    for (const tabMode of ['same', 'auto', 'new']) {
      const seen = []
      const capture = (turn, brief, file, value) => { seen.push(value); return 0 }
      await launchHandoff(turn, brief, 'brief.json', {tabMode, askBranch}, capture, capture)
      assert.deepEqual(seen, [askBranch === true])
    }
    const args = terminalArgs(turn, brief, 'brief.json', ['codex.exe'], askBranch)
    assert.equal(args.filter(value => value === promptFor(id, 'brief.json')).length, 1)
    assert.equal(args.includes(branchPrompt), askBranch === true)
    assert.equal(args.some(value => value.endsWith('same_tab.py')), askBranch === true)
  }
})

test('Only a full read followed by model activity deletes the brief, and the chain continues', async t => {
  const {home, file, log} = await fixture(t)
  let saved
  await transfer(home, request, (turn, brief, path) => { saved = path })
  const body = await readFile(saved, 'utf8')
  const reader = id.slice(0, -1) + '8'
  const next = file.replace(id, reader)
  const prefix = log.replace(id, reader).replace(user('继续检查，不要推送'), user(branchPrompt))
  await writeFile(next, prefix)
  assert.equal(await cleanupReadBrief(home, reader), 'waiting')
  const start = prefix + user(promptFor(id, saved))
  const output = text => record('response_item', {
    type:'custom_tool_call_output', call_id:'read',
    output: [{type:'input_text', text:'Script completed'}, {type:'input_text', text:'Output:\r\n' + text + '\r\n'}]
  })
  const reply = record('token_usage_record', {})
  await writeFile(next, start + output(body.slice(0, -12)) + reply)
  assert.equal(await cleanupReadBrief(home, reader), 'waiting')
  await appendFile(next, output(body.replaceAll('\n', '\r\n')))
  assert.equal(await cleanupReadBrief(home, reader), 'waiting')
  assert.equal(await readFile(saved, 'utf8'), body)
  await appendFile(next, reply + user('新要求') + ended(limit))
  const usage = path.join(home, 'usage.jsonl')
  await writeFile(usage, '')
  const successes = []
  const poll = followUsage(usage, () => assert.fail('unexpected launch'), session => successes.push(session))
  await appendFile(usage, JSON.stringify({...row, session:reader, native_session:reader, status:200, upstream_status:200}) + '\n')
  await poll(+time, 'alternate')
  assert.deepEqual(successes, [reader])
  assert.equal(await cleanupReadBrief(home, reader), 'removed')
  assert.equal(await cleanupReadBrief(home, reader), 'absent')
  await assert.rejects(readFile(saved), {code:'ENOENT'})
  assert.equal(await transfer(home, request, () => assert.fail('duplicate')), 'duplicate')
  const receipt = JSON.parse(await readFile(path.join(path.dirname(saved), 'launch.lock'), 'utf8'))
  assert.deepEqual(Object.keys(receipt), ['reader', 'digest'])
  assert.equal(await transfer(home, {...request, id:reader}, (turn, brief) => {
    assert.deepEqual(brief.user.map(item => item.text), ['继续检查，不要推送', '新要求'])
  }), 'launched')
})

test('An unrelated conversation or a changed brief cannot trigger cleanup', async t => {
  const {home, file, log} = await fixture(t)
  let saved
  await transfer(home, request, (turn, brief, path) => { saved = path })
  const body = await readFile(saved, 'utf8')
  const reader = id.slice(0, -1) + '9'
  const next = file.replace(id, reader)
  const read = record('response_item', {type:'function_call_output', output:body}) + record('token_usage_record', {})
  const start = log.replace(id, reader)
  await writeFile(next, start + read)
  assert.equal(await cleanupReadBrief(home, reader), 'unrelated')
  await writeFile(next, start.replace(user('继续检查，不要推送'), user(promptFor(id, saved))) + read)
  const replacement = body.replace('继续检查', '稍后检查')
  await writeFile(saved, replacement)
  assert.equal(await cleanupReadBrief(home, reader), 'waiting')
  assert.equal(await readFile(saved, 'utf8'), replacement)
})

test('Host recovery only resumes a recent saved replacement for an unchanged monitored source', async t => {
  const {home, file} = await fixture(t)
  await transfer(home, request, async () => 'same-tab')
  const state = {provider:row.provider, model:request.model, owner:String(process.pid), target:id.slice(0,-1) + '6',
    pid:1234, askBranch:true, created:+time}
  const marker = path.join(home, 'pirten-handoff', id + '.waiting.json')
  const check = async (change, expected = []) => {
    await writeFile(marker, JSON.stringify({...state, ...change}))
    const recovered = await recoverWaiting(home, new Set([row.provider]), async (turn, brief, saved, ask, provider, raw) => {
      assert.equal(brief.source, id)
      assert.equal(turn.model, request.model)
      assert.equal(provider, row.provider)
      assert.equal(ask, true)
      assert.deepEqual(JSON.parse(raw), state)
      return 0
    }, +time + 65000)
    assert.deepEqual(recovered, expected)
  }
  await check({}, [[id.slice(0,8), 'same-tab-recovered']])
  for (const patch of [{created:+time-120000}, {provider:'other'}, {model:'other/route'},
    {owner:'stale'}, {target:id}, {target:'../other'}, {pid:0}]) await check(patch)
  await appendFile(file, user('我来继续'))
  await check({})
})

for (const format of ['object', 'tuple']) test('Wrapped exec ' + format + ' requires an exact read and a later response, then survives another handoff', async t => {
  const {home, file, log} = await fixture(t)
  let saved
  await transfer(home, request, (turn, brief, path) => { saved = path })
  const body = await readFile(saved, 'utf8')
  const reader = id.slice(0,-1) + '4'
  const next = file.replace(id, reader)
  const start = log.replace(id, reader).replace(user('继续检查，不要推送'), user(promptFor(id, saved)))
  const wrapped = value => record('response_item', {type:'custom_tool_call_output', output:[
    {type:'input_text', text:'Script completed'},
    {type:'input_text', text:JSON.stringify(format === 'tuple' ? [0, value + '\r\n', null] :
      {exit_code:0, output:value.replaceAll('\n','\r\n') + '\r\n'})}
  ]})
  const reply = record('token_usage_record', {})
  await writeFile(next, start + wrapped(body.slice(0,-5)) + wrapped(body.replace('继续检查','错误内容')) + reply)
  assert.equal(await cleanupReadBrief(home, reader), 'waiting')
  await appendFile(next, wrapped(body))
  assert.equal(await cleanupReadBrief(home, reader), 'waiting')
  await appendFile(next, reply + user('核对进度') + ended(limit))
  assert.equal(await cleanupReadBrief(home, reader), 'removed')
  assert.equal(await transfer(home, {...request, id:reader}, (turn, brief) => {
    assert.deepEqual(brief.user.map(item => item.text), ['继续检查，不要推送', '核对进度'])
  }), 'launched')
})

test('A lock left by a restarted host is reclaimed only when no key was ever sent', async t => {
  const dead = spawnSync(process.execPath, ['-e', '']).pid
  for (const [owner, unsent, expected] of [
    [dead, true, 'launched'],
    [dead, false, 'duplicate'], // keys may already have been typed
    [process.ppid, true, 'duplicate'] // the owner is still running
  ]) {
    const {home} = await fixture(t)
    const folder = path.join(home, 'pirten-handoff', id)
    await mkdir(folder, {recursive: true})
    await writeFile(path.join(folder, 'launch.lock'), String(owner))
    if (unsent) await writeFile(path.join(folder, 'launch.unsent'), '')
    let launches = 0
    assert.equal(await transfer(home, request, () => { launches++; return 'launched' }), expected)
    assert.equal(launches, expected === 'launched' ? 1 : 0)
  }
})

test('Opt-in automatic mode uses one short wait across all pre-input retries', async () => {
  for (const duration of [0, 1200]) {
    let clock = 0, attempts = 0, opened = 0
    const options = {tabMode:'auto', current: () => true, backgroundCurrent: () => true}
    const result = await launchPending({}, {}, '', options, () => {
      attempts++
      clock += duration
      return duration ? 'layout-unrecognized' : 'terminal-attach-retry'
    }, ms => { clock += ms }, () => clock, () => { opened++ })
    assert.equal(result, 'background-tab')
    assert.equal(opened, 1)
    assert.ok(clock <= 2000, 'pre-input wait took ' + clock + 'ms')
    if (!duration) assert.ok(attempts >= 2, 'retry a transient attach failure')
  }
})

test('A short attach failure cannot start a full poll after the remaining time runs out', async () => {
  for (const durations of [[0, 0, 1200], [750, 1200], [200, 1400], [1100, 1200]]) {
    let clock = 0, opened = 0, i = 0
    const options = {tabMode:'auto', current: () => true, backgroundCurrent: () => true}
    const outcome = await launchPending({}, {}, '', options, () => {
      clock += durations[i++] ?? 1200
      return i < durations.length ? 'terminal-attach-retry' : 'layout-unrecognized'
    }, ms => { clock += ms }, () => clock, () => { opened++ })
    assert.equal(outcome, 'background-tab')
    assert.equal(opened, 1)
    assert.ok(clock <= 1600, durations + ' took ' + clock + 'ms')
  }
})

test('Replaying a draft followed by an unreadable screen never assumes the draft was cleared', async () => {
  let clock = 0
  const result = await launchPending({}, {}, '', {tabMode:'auto', current: () => true, backgroundCurrent: () => true},
    () => clock ? 'layout-unrecognized' : 'composer-not-empty',
    ms => { clock += ms }, () => clock, () => assert.fail('draft still unconfirmed'))
  assert.equal(result, 'layout-unrecognized')
})

test('Automatic mode can launch one separate tab after failed checks unless a draft or closure intervenes', async t => {
  for (const [status, closed, expected] of [
    ['layout-unrecognized', false, 'background-tab'],
    ['composer-not-focused', false, 'background-tab'],
    ['limit-not-visible', false, 'background-tab'],
    ['terminal-io-before-read-6', false, 'background-tab'],
    ['composer-not-empty', false, 'composer-not-empty'], // the user is writing
    ['layout-unrecognized', true, 'layout-unrecognized'] // the source was closed
  ]) {
    const {home} = await fixture(t)
    if (!closed) {
      const writer = path.join(home, 'thread-writer-locks', id + '.lock')
      await mkdir(path.dirname(writer))
      await writeFile(writer, '')
    }
    let clock = 0, opened = 0
    const run = (turn, brief, saved, options) => launchPending(turn, brief, saved, options, () => status,
      async delay => { clock += delay }, () => clock, () => { opened++ })
    assert.equal(await transfer(home, {...request, tabMode:'auto'}, run), expected, status)
    assert.equal(opened, expected === 'background-tab' ? 1 : 0, status)
    if (opened) assert.equal(await transfer(home, request, () => assert.fail('duplicate')), 'duplicate')
  }
})

test('A verified idle limit stays pending past five minutes, then continues exactly once in place', async () => {
  let clock = 0, keys = 0, checks = 0, hiccups = 0
  const options = {tabMode:'same', current: () => true}
  const forbidden = () => assert.fail('must not open a new tab')
  const run = (...args) => launchHandoff(...args, () => {
    checks++
    if (clock >= 345000 && !hiccups) {
      hiccups++
      return 29 // transient attach failure after five minutes
    }
    if (clock < 8 * 60000 + 19000) return helperResult(25, 'pirten-frame=-1,36,3 footer 42\n')
    assert.equal(options.focusPid, 42)
    keys++
    return 0
  }, forbidden)
  const status = await launchPending({}, {}, '', options, run, ms => {
    assert.ok(clock < 550000)
    clock += ms
  }, () => clock, forbidden)
  assert.equal(status, 'same-tab')
  assert.equal(keys, 1)
  assert.equal(hiccups, 1)
  assert.ok(checks < 45)
})

test('A draft, changed writer or takeover stops a prolonged focus wait without key input', async () => {
  for (const end of ['draft','pid','takeover']) {
    let clock = 0
    const options = {tabMode:'same', current: () => clock < 330000 || end !== 'takeover'}
    const run = (...args) => launchHandoff(...args, () => {
      if (clock >= 330000 && end === 'draft') return 22
      const pid = clock >= 330000 ? 43 : 42
      return helperResult(25, 'pirten-frame=-1,36,3 footer ' + pid + '\n')
    }, () => assert.fail('new tab'))
    const result = await launchPending({}, {}, '', options, run, ms => {
      assert.ok(clock < 400000)
      clock += ms
    }, () => clock)
    assert.equal(result, end === 'draft' ? 'composer-not-empty' : 'session-changed')
    assert.ok(clock >= 330000)
  }
  for (const text of ['pirten-frame=-1,36,3 footer 0', 'arbitrary 42', 'pirten-frame=-1,36,3 footer 42\nsecret']) {
    assert.equal(helperResult(25, text), 25)
  }
})

test('Reload can resume only the original unsent focus wait, never a draft, changed turn or completed /new', async t => {
  const dead = String(spawnSync(process.execPath, ['-e', ''], {windowsHide:true}).pid)
  const providers = new Set([row.provider])
  for (const end of ['ready', 'started', 'claimed', 'closed', 'user', 'wrong-turn']) {
    const {home, file} = await fixture(t)
    const writer = path.join(home, 'thread-writer-locks', id + '.lock')
    await mkdir(path.dirname(writer))
    await writeFile(writer, '')
    const root = path.join(home, 'pirten-handoff')
    const marker = path.join(root, id + '.focus.json')
    const lock = path.join(root, id, 'launch.lock')
    const unsent = path.join(root, id, 'launch.unsent')
    const original = {...request, tabMode:'same'}
    let focus
    // Capture the real pre-key files at the first sleep, then simulate host exit.
    await transfer(home, original, async (turn, brief, saved, options) => {
      await options.saveFocus(42)
      focus = JSON.parse(await readFile(marker, 'utf8'))
      assert.deepEqual(await recoverFocus(home, providers), [], 'owner alive')
      assert.equal(focus.pid, 42)
      assert.equal(focus.turn, 'task')
      assert.equal(focus.owner, String(process.pid))
      return 'composer-not-focused'
    })
    await assert.rejects(readFile(marker), {code:'ENOENT'})
    await writeFile(lock, dead)
    focus.owner = dead
    if (end === 'wrong-turn') focus.turn = 'other'
    await writeFile(marker, JSON.stringify(focus))
    if (end !== 'claimed') await writeFile(unsent, '')
    if (end === 'closed') await rm(writer)
    if (end === 'user') await appendFile(file, started)
    assert.deepEqual(await recoverFocus(home, new Set(['other'])), [])
    const pending = await recoverFocus(home, providers)
    if (end === 'claimed' || end === 'closed') {
      assert.deepEqual(pending, [])
      continue
    }
    assert.equal(pending.length, 1)
    if (end === 'started') await rm(unsent)
    let launches = 0
    const run = async (turn, brief, saved, options) => {
      assert.equal(options.focusPid, 42)
      assert.equal(options.tabMode, 'same')
      assert.equal(await readFile(unsent, 'utf8'), '')
      launches++
      await rm(unsent)
      return 'same-tab'
    }
    const resume = pending[0]
    assert.equal(await transfer(home, {...resume, tabMode:'auto'}, run),
      end === 'user' ? 'skipped' : 'session-changed')
    const result = await transfer(home, {...resume, tabMode:'same'}, run)
    assert.equal(result, {ready:'same-tab', started:'duplicate', user:'skipped', 'wrong-turn':'session-changed'}[end])
    assert.equal(launches, end === 'ready' ? 1 : 0)
    if (end === 'ready') assert.deepEqual(await recoverFocus(home, providers), [])
    if (end === 'started') await assert.rejects(readFile(unsent), {code:'ENOENT'})
  }
})
