import test from 'node:test'
import assert from 'node:assert/strict'
import { appendFile, chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { branchPrompt, candidate, cleanupReadBrief, findRollout, isCli, isDesktop, promptFor } from '../handoff.mjs'
import { followUsage } from '../pirten.hooks.mjs'
import { findCodex, findPython, helperResult, launchDesktopHandoff, launchHandoff, macLaunchArgv, shellQuote, transfer, withDesktopGuiQueue } from '../launch.mjs'

const time = new Date(2026, 0, 1, 12)
const stamp = time.getTime().toString(16).padStart(12, '0')
const id = stamp.slice(0, 8) + '-' + stamp.slice(8) + '-7000-8000-000000000001'
const row = {
  session: id, native_session: id, t: time.toISOString(), ms: 0, agent: 'codex',
  model: 'gpt-6.3-astra', provider: 'pirten', ep: '/v1/responses',
  status: 400, upstream_status: 400, client_ip: '127.0.0.1'
}

async function tempDir(t) {
  const parent = await realpath(os.tmpdir())
  const dir = await mkdtemp(path.join(parent, 'magpie-pirten-mac-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return dir
}

test('followUsage handles a missing usage.jsonl on fresh install and reads once created', async t => {
  const dir = await tempDir(t)
  const file = path.join(dir, 'usage.jsonl')
  const found = []
  const read = followUsage(file, event => found.push(event))
  await read(+time, 'pirten')
  assert.deepEqual(found, [])
  await appendFile(file, JSON.stringify(row) + '\n')
  await read(+time, 'pirten')
  assert.deepEqual(found, [candidate(row, +time, 'pirten')])
})

test('isCli accepts both codex-tui and codex_cli_rs while rejecting non-CLI clients', () => {
  const base = { id, source: 'cli', model_provider: 'magpie', thread_source: 'user' }
  assert.equal(isCli({ ...base, originator: 'codex-tui' }, id), true)
  assert.equal(isCli({ ...base, originator: 'codex_cli_rs' }, id), true)
  assert.equal(isCli({ ...base, originator: 'Codex Desktop' }, id), false)
  assert.equal(isCli({ ...base, source: 'vscode', originator: 'Codex Desktop' }, id), false)
  assert.equal(isCli({ ...base, originator: 'other' }, id), false)
})

test('findRollout returns undefined when session date directory does not exist', async t => {
  const dir = await tempDir(t)
  assert.equal(await findRollout(dir, id), undefined)
})

test('findCodex on darwin locates executables on PATH and falls back cleanly', async t => {
  const dir = await tempDir(t)
  const fakeCodex = path.join(dir, 'codex')
  await writeFile(fakeCodex, '#!/bin/sh\necho ok\n')
  await chmod(fakeCodex, 0o755)
  assert.deepEqual(findCodex(dir, 'darwin'), [fakeCodex])
  if (process.platform === 'darwin') {
    const py = findPython('darwin')
    assert.ok(py && py.endsWith('python3'))
  }
})

test('macLaunchArgv builds direct, PTY-wrapped, and branch-queued commands without elevating privileges', () => {
  const turn = {
    model: 'pirten/gpt-6.3-astra',
    sandbox_policy: { type: 'workspace-write' },
    approval_policy: 'on-request',
    effort: 'high'
  }
  const brief = { source: id, cwd: '/Users/example/work dir;safe' }
  const file = '/Users/example/.codex/pirten-handoff/' + id + '/brief.json'
  const codex = ['/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex']

  const direct = macLaunchArgv(turn, brief, file, codex, { askBranch: false, wrapPty: false, python: '/usr/bin/python3' })
  assert.equal(direct[0], codex[0])
  assert.equal(direct[direct.indexOf('-C') + 1], brief.cwd)
  assert.equal(direct[direct.indexOf('-s') + 1], 'workspace-write')
  assert.equal(direct[direct.indexOf('-a') + 1], 'on-request')
  assert.ok(direct.includes('model_reasoning_effort=high'))
  assert.equal(direct.at(-1), promptFor(id, file))

  const wrapped = macLaunchArgv(turn, brief, file, codex, { askBranch: false, wrapPty: true, python: '/usr/bin/python3' })
  assert.equal(wrapped[0], '/usr/bin/python3')
  assert.ok(wrapped.includes('--wrap'))
  assert.ok(wrapped.some(v => v.endsWith('same_tab_macos.py')))
  assert.equal(wrapped.at(-1), promptFor(id, file))

  const queued = macLaunchArgv(turn, brief, file, codex, { askBranch: true, wrapPty: true, python: '/usr/bin/python3' })
  assert.equal(queued[0], '/usr/bin/python3')
  assert.ok(queued.includes(branchPrompt))
  assert.equal(queued.filter(v => v === promptFor(id, file)).length, 1)
  assert.notEqual(queued.at(-1), promptFor(id, file))

  assert.throws(() => macLaunchArgv(turn, { ...brief, cwd: '/tmp/bad\npath' }, file, codex, { python: '/usr/bin/python3' }))
})

test('shellQuote safely escapes single quotes, spaces, semicolons and Unicode', () => {
  assert.equal(shellQuote("it's a; 目录"), "'it'\\''s a; 目录'")
})

test('helperResult parses both pirten-errno and pirten-win32 diagnostics', () => {
  assert.equal(helperResult(43, 'pirten-term=terminal\npirten-errno=1743\n'), 'terminal-io-before-read-1743')
  assert.equal(helperResult(35, 'pirten-errno=32\n'), 'terminal-io-write-32')
  assert.equal(helperResult(33, 'pirten-win32=6\r\n'), 'terminal-io-read-6')
})

test('launchHandoff forwards terminalHint from helper to separate tab launcher', async () => {
  const turn = { model: 'pirten/gpt-6.3-astra', sandbox_policy: { type: 'workspace-write' }, approval_policy: 'never' }
  const brief = { source: id, cwd: '/tmp' }
  let seenHint = ''
  const result = await launchHandoff(
    turn, brief, '/tmp/brief.json',
    { tabMode: 'same', askBranch: false, backgroundCurrent: async () => true },
    async () => ({ code: 28, terminalHint: 'tmux' }),
    async (_t, _b, _f, _ask, opts) => { seenHint = opts.terminalHint }
  )
  assert.equal(result, 'background-tab')
  assert.equal(seenHint, 'tmux')
})

const limitMsg = 'pirten: 本会话累计调用已达 100 次上限，请新开会话继续（前面已合格记录不受影响）'
const rec = (type, payload) => JSON.stringify({ timestamp: time, type, payload }) + '\n'
const userMsg = text => rec('response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text }] })

async function desktopFixture(t, { model = 'pirten/gpt-6.3-astra', approval = 'never', sandbox = 'danger-full-access' } = {}) {
  const home = await tempDir(t)
  const dir = path.join(home, 'sessions', '2026', '01', '01')
  await mkdir(dir, { recursive: true })
  const file = path.join(dir, 'rollout-2026-01-01T12-00-00-' + id + '.jsonl')
  const meta = { id, source: 'vscode', originator: 'Codex Desktop', model_provider: 'magpie', cwd: home, thread_source: 'user' }
  const turn = { model, turn_id: 'task', cwd: home, sandbox_policy: { type: sandbox }, approval_policy: approval, effort: 'high' }
  const log = rec('session_meta', meta) +
    rec('event_msg', { type: 'task_started', turn_id: 'task' }) +
    rec('turn_context', turn) +
    userMsg('# AGENTS.md instructions for demo') +
    userMsg('<external_browser_tabs>\n<in-app-browser-context>ambient</in-app-browser-context>\n</external_browser_tabs>') +
    userMsg('继续完善桌面端任务') +
    rec('event_msg', { type: 'task_complete', turn_id: 'task', error: { message: limitMsg } })
  await writeFile(file, log)
  return { home, file, log }
}

test('isDesktop recognizes Codex Desktop threads and excludes subagents', () => {
  const base = { id, source: 'vscode', originator: 'Codex Desktop', model_provider: 'magpie', thread_source: 'user' }
  assert.equal(isDesktop(base, id), true)
  assert.equal(isDesktop({ ...base, source: { subagent: { thread_spawn: { depth: 1 } } } }, id), false)
  assert.equal(isDesktop({ ...base, model_provider: 'openai' }, id), false)
  assert.equal(isDesktop({ ...base, originator: 'codex-tui' }, id), false)
})

test('Codex Desktop clipboard mode creates brief, copies prompt, notifies, cleans up, and chains Desktop->Desktop', async t => {
  const { home, file, log } = await desktopFixture(t, { model: 'gpt-6.3-astra' })
  const req = candidate(row, +time, 'pirten')

  // Off mode ignores Desktop threads cleanly.
  assert.equal(await transfer(home, { ...req, desktopMode: 'off' }, () => assert.fail('must skip')), 'skipped')

  let copied = ''
  const notifications = []
  let savedPath = ''
  const runClipboard = (turn, brief, saved, options) => {
    savedPath = saved
    assert.equal(options.client, 'desktop')
    assert.equal(turn.model, 'pirten/gpt-6.3-astra')
    assert.deepEqual(brief.user.map(item => item.text), ['继续完善桌面端任务'])
    return launchDesktopHandoff(turn, brief, saved, options, {
      copy: async text => { copied = text },
      notify: async (...args) => { notifications.push(args) }
    })
  }
  assert.equal(await transfer(home, { ...req, desktopMode: 'clipboard' }, runClipboard), 'desktop-clipboard')
  assert.equal(copied, promptFor(id, savedPath))
  assert.equal(notifications.length, 1)
  // Duplicate event for the same Desktop thread must not notify twice.
  assert.equal(await transfer(home, { ...req, desktopMode: 'clipboard' }, runClipboard), 'duplicate')

  // Receiving Desktop thread reads brief.json and replies -> automatic brief cleanup + chain inheritance.
  const body = await readFile(savedPath, 'utf8')
  const reader = id.slice(0, -1) + '9'
  const nextLog = log
    .replaceAll(id, reader)
    .replace(userMsg('继续完善桌面端任务'), userMsg(promptFor(id, savedPath)))
    .replace(
      rec('event_msg', { type: 'task_complete', turn_id: 'task', error: { message: limitMsg } }),
      rec('response_item', { type: 'function_call_output', output: body }) +
      rec('token_usage_record', {}) +
      userMsg('补充第二阶段要求') +
      rec('event_msg', { type: 'task_complete', turn_id: 'task', error: { message: limitMsg } })
    )
  await writeFile(file.replace(id, reader), nextLog)
  assert.equal(await cleanupReadBrief(home, reader), 'removed')
  await assert.rejects(readFile(savedPath), { code: 'ENOENT' })

  assert.equal(await transfer(home, { ...req, id: reader, desktopMode: 'clipboard' }, (turn, brief) => {
    assert.deepEqual(brief.user.map(item => item.text), ['继续完善桌面端任务', '补充第二阶段要求'])
    return 'desktop-clipboard'
  }), 'desktop-clipboard')
})

test('Codex Desktop cli mode safely downgrades unknown approval policies and launches CLI handoff', async t => {
  const { home } = await desktopFixture(t, { approval: { granular: true }, sandbox: 'custom-desktop-mode' })
  const req = candidate(row, +time, 'pirten')
  let launchedTurn, launchedOpts
  const result = await transfer(home, { ...req, desktopMode: 'cli', askBranch: true }, (turn, brief, saved, options) =>
    launchDesktopHandoff(turn, brief, saved, options, {
      notify: async () => {},
      separate: async (tArg, _b, _s, ask, opts) => {
        launchedTurn = tArg
        launchedOpts = { ask, opts }
      }
    })
  )
  assert.equal(result, 'desktop-cli-tab')
  assert.equal(launchedTurn.approval_policy, 'on-request')
  assert.equal(launchedTurn.sandbox_policy.type, 'workspace-write')
  assert.equal(launchedTurn.model, 'pirten/gpt-6.3-astra')
  assert.equal(launchedOpts.ask, true)
  assert.equal(launchedOpts.opts.tabMode, 'same')
})

test('Codex Desktop desktop-auto mode copies original prompt, automates GUI, and falls back to clipboard on failure', async t => {
  const { home } = await desktopFixture(t)
  const req = candidate(row, +time, 'pirten')
  let copied = ''
  let automatedArgs = null
  const ok = await transfer(home, { ...req, desktopMode: 'desktop-auto' }, (turn, brief, saved, options) =>
    launchDesktopHandoff(turn, brief, saved, options, {
      copy: async text => { copied = text },
      notify: async () => {},
      automate: async (cwd, prompt) => { automatedArgs = { cwd, prompt } }
    })
  )
  assert.equal(ok, 'desktop-auto')
  assert.deepEqual(automatedArgs, { cwd: home, prompt: copied })
  assert.match(copied, /避免重复提交、发送或部署/)

  const { home: home2 } = await desktopFixture(t)
  let fallbackCopied = ''
  const notes = []
  const fallback = await transfer(home2, { ...req, desktopMode: 'desktop-auto' }, (turn, brief, saved, options) =>
    launchDesktopHandoff(turn, brief, saved, options, {
      copy: async text => { fallbackCopied = text },
      notify: async (...args) => { notes.push(args) },
      automate: async () => { throw new Error('desktop-auto-failed') }
    })
  )
  assert.equal(fallback, 'desktop-auto-fallback-clipboard')
  assert.ok(fallbackCopied.startsWith('【Pirten 自动接续 '))
  assert.match(notes[0][1], /已退回剪贴板/)
})

test('CLI-originated thread resumed in Codex Desktop routes to Desktop handoff', async t => {
  const { home, file, log } = await desktopFixture(t)
  await writeFile(file, log.replace('"source":"vscode"', '"source":"cli"').replace('"originator":"Codex Desktop"', '"originator":"codex-tui"'))
  const req = candidate(row, +time, 'pirten')
  let seenClient = '', seenPrompt = ''
  const result = await transfer(
    home,
    { ...req, desktopMode: 'desktop-auto' },
    (turn, brief, saved, options) => {
      seenClient = options.client
      return launchDesktopHandoff(turn, brief, saved, options, {
        copy: async text => { seenPrompt = text },
        notify: async () => {},
        automate: async () => {}
      })
    },
    async () => 'desktop'
  )
  assert.equal(result, 'desktop-auto')
  assert.equal(seenClient, 'desktop')
  assert.match(seenPrompt, /避免重复提交、发送或部署/)
})

test('Desktop thread started in temporary Documents/Codex folder recovers original project cwd on next handoff', async t => {
  const { home, file, log } = await desktopFixture(t)
  const req = candidate(row, +time, 'pirten')
  let savedPath = ''
  await transfer(home, { ...req, desktopMode: 'clipboard' }, (turn, brief, saved) => {
    savedPath = saved
    return 'desktop-clipboard'
  })
  const scratchDir = path.join(home, 'Documents', 'Codex', '2026-12-29', 'pirten-' + id)
  await mkdir(scratchDir, { recursive: true })
  const child = id.slice(0, -1) + 'a'
  const childLog = log
    .replaceAll(id, child)
    .replaceAll(home, scratchDir)
    .replace(userMsg('继续完善桌面端任务'), userMsg(promptFor(id, savedPath)) + userMsg('继续检查细节'))
  await writeFile(file.replace(id, child), childLog)
  let recoveredCwd = ''
  const status = await transfer(home, { ...req, id: child, desktopMode: 'desktop-auto' }, (turn, brief) => {
    recoveredCwd = brief.cwd
    return 'desktop-auto'
  })
  assert.equal(status, 'desktop-auto')
  assert.equal(recoveredCwd, home)
})

test('concurrent Desktop handoffs serialize strictly via GUI queue and recover stale locks', async t => {
  const lockDir = await tempDir(t)
  let active = 0
  let maxActive = 0
  const order = []

  // Seed a stale lock owned by a non-existent PID to verify auto-recovery.
  await writeFile(path.join(lockDir, '.desktop-gui.lock'), JSON.stringify({ pid: 999999, at: Date.now() - 120_000 }))

  const jobs = Array.from({ length: 3 }, (_, idx) => {
    const sid = id.slice(0, -1) + String(idx + 1)
    const brief = { source: sid, cwd: `/tmp/project_${idx + 1}` }
    const saved = path.join(lockDir, sid, 'brief.json')
    return launchDesktopHandoff(
      { model: 'pirten/gpt-6.3-astra', sandbox_policy: { type: 'danger-full-access' }, approval_policy: 'never' },
      brief,
      saved,
      { desktopMode: 'desktop-auto', handoffRoot: lockDir },
      {
        copy: async () => {},
        notify: async () => {},
        automate: async cwd => {
          active++
          maxActive = Math.max(maxActive, active)
          order.push('start:' + path.basename(cwd))
          await new Promise(r => setTimeout(r, 20))
          order.push('end:' + path.basename(cwd))
          active--
        }
      }
    )
  })
  const results = await Promise.all(jobs)
  assert.deepEqual(results, ['desktop-auto', 'desktop-auto', 'desktop-auto'])
  assert.equal(maxActive, 1)
  for (let i = 0; i < 3; i++) {
    assert.equal(order[i * 2], `start:project_${i + 1}`)
    assert.equal(order[i * 2 + 1], `end:project_${i + 1}`)
  }

  await assert.rejects(() => withDesktopGuiQueue(lockDir, async () => { throw new Error('boom') }))
  const afterErr = await withDesktopGuiQueue(lockDir, async () => 'ok')
  assert.equal(afterErr, 'ok')
})
