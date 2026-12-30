import { existsSync, unlinkSync } from 'node:fs'
import { mkdir, readFile, readdir, rm, stat, writeFile, unlink } from 'node:fs/promises'
import { execFile, spawn } from 'node:child_process'
import { promisify } from 'node:util'
import { setTimeout as sleep } from 'node:timers/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { branchPrompt, digest, findRollout, isModelRoute, promptFor, readHandoff } from './handoff.mjs'
import { archiveChannel, launchCodexHost, sourceGoal } from './codexhost.mjs'
import { launchBelay } from './belay.mjs'

const helper = fileURLToPath(new URL('./same_tab.py', import.meta.url))
const python = path.join(process.env.SystemRoot || 'C:\\Windows', 'py.exe')

const runGit = promisify(execFile)

async function currentBranch(cwd) {
  try {
    const { stdout } = await runGit('git', ['--no-optional-locks', '-C', cwd, 'branch', '--show-current'],
      { windowsHide: true, timeout: 2000, maxBuffer: 4096, encoding: 'utf8' })
    return stdout.trim() || undefined
  } catch {
    // Git may be unavailable, or the original working directory may not be a repository.
    return undefined
  }
}

// Exists from the lock's creation until the first key or the new tab. Whoever
// sends must remove it first.
const unsentMarker = saved => path.join(path.dirname(saved), 'launch.unsent')

// A restarted host leaves its lock behind. It may be taken over only while the
// marker proves nothing was sent and the owning process is gone.
async function abandoned(lock, unsent) {
  if (!existsSync(unsent)) return false
  const owner = Number(await readFile(lock, 'utf8'))
  if (!Number.isSafeInteger(owner) || owner <= 0) return false
  try {
    process.kill(owner, 0)
  } catch (error) {
    return error.code === 'ESRCH'
  }
  return false
}

function helperArgs(turn, brief, file, askBranch) {
  const args = ['-3', '-I', '-B', helper, file, turn.model, promptFor(brief.source, file)]
  if (askBranch === true) args.push(branchPrompt)
  return args
}

export function terminalArgs(turn, brief, file, codex, askBranch = false) {
  const { cwd, source } = brief
  const sandbox = turn.sandbox_policy?.type
  const args = ['-w', '0', 'new-tab', '--title', 'Pirten百轮守护', '-d', cwd,
    ...(askBranch === true ? [python, ...helperArgs(turn, brief, file, true)] : []),
    ...codex, '-C', cwd,
    '-m', turn.model, '-c', 'model_provider=magpie']
  if (!isModelRoute(turn.model) || !path.isAbsolute(cwd) ||
      !['read-only', 'workspace-write', 'danger-full-access'].includes(sandbox) ||
      !['never', 'on-request'].includes(turn.approval_policy)) throw new Error('unsupported-profile')
  // Keep CLI defaults for unrestricted sessions. Never elevate a more restricted session.
  if (sandbox !== 'danger-full-access') args.push('-s', sandbox)
  if (turn.approval_policy === 'on-request') args.push('-a', 'on-request')
  if (/^[a-z-]+$/.test(turn.effort || '')) args.push('-c', 'model_reasoning_effort=' + turn.effort)
  if (askBranch !== true) args.push(promptFor(source, file))
  // Windows Terminal treats semicolons as command separators even inside arguments.
  if (args.some(arg => /[;\r\n\0]/.test(arg))) throw new Error('unsupported-path')
  return args
}

export function findCodex(search = process.env.PATH || '') {
  const dirs = search.split(path.delimiter).map(dir => dir.replaceAll('"', '')).filter(dir => path.isAbsolute(dir))
  const native = dirs.map(dir => path.join(dir, 'codex.exe')).find(existsSync)
  if (native) return [native]
  // A desktop app often has the npm directory on PATH, without the CLI's private bin.
  const node = dirs.map(dir => path.join(dir, 'node.exe')).find(existsSync)
  const script = dirs.map(dir => path.join(dir, 'node_modules', '@openai', 'codex', 'bin', 'codex.js')).find(existsSync)
  if (node && script) return [node, script]
}

export function openTerminal(turn, brief, file, askBranch = false) {
  const wt = path.join(process.env.LOCALAPPDATA, 'Microsoft', 'WindowsApps', 'wt.exe')
  const codex = findCodex()
  if (!codex || !existsSync(wt)) throw new Error('cli-missing')
  // Fall back to a direct handoff if the optional queue helper is unavailable.
  const args = terminalArgs(turn, brief, file, codex, askBranch === true && existsSync(python))
  return new Promise((resolve, reject) => {
    const child = spawn(wt, args, { stdio: 'ignore', windowsHide: true, shell: false })
    child.once('error', reject)
    child.once('exit', code => code === 0 ? resolve() : reject(new Error('terminal-exit')))
  })
}

function switchTab(turn, brief, saved, askBranch, provider, resume = '') {
  if (!existsSync(python)) return Promise.resolve(26)
  const args = helperArgs(turn, brief, saved, askBranch)
  return new Promise((resolve, reject) => {
    const child = spawn(python, args, { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true, shell: false,
      env: { ...process.env, PIRTEN_GUARD_PROVIDER: provider || '', PIRTEN_GUARD_RESUME: resume,
        PIRTEN_GUARD_UNSENT: unsentMarker(saved) } })
    let diagnostic = ''
    child.stderr.on('data', chunk => {
      if (diagnostic.length < 64) diagnostic += chunk.subarray(0, 64).toString('ascii')
    })
    child.once('error', reject)
    child.once('close', code => {
      // Cursor column, rows above and below. Explains a rejected screen.
      const shape = /^pirten-frame=-?\d+,\d+,\d+/.exec(diagnostic)
      if (shape) console.warn('[pirten-handoff]', shape[0])
      resolve(helperResult(code, diagnostic))
    })
  })
}

// Only the low byte of the process exit status reaches us on Bun for
// Windows. Accept one numeric diagnostic only, never print raw stderr.
const ioStages = ['open-output', 'geometry', 'read', 'open-input', 'write', 'file', 'cursor']
export function helperResult(code, diagnostic) {
  const preflight = code >= 41 && code <= 47
  const stage = ioStages[code - (preflight ? 41 : 31)]
  if (!stage) return code
  const number = /^pirten-win32=(\d{1,10})$/.exec(diagnostic.trim())
  return (preflight ? 'terminal-io-before-' : 'terminal-io-') + stage + (number ? '-' + number[1] : '')
}

// Only fixed labels leave the helper. Never log terminal rows or drafts.
const switchFailures = new Map([
  [10, 'terminal-unavailable'],
  [13, 'new-command-not-recognized'],
  [14, 'new-command-changed'],
  [15, 'new-thread-not-found'],
  [16, 'new-composer-not-ready'],
  [17, 'handoff-text-unconfirmed'],
  [18, 'new-thread-active-or-closed'],
  [19, 'new-writer-not-exclusive'],
  [20, 'layout-unrecognized'],
  [21, 'model-mismatch'],
  [22, 'composer-not-empty'],
  [23, 'limit-not-visible'],
  [24, 'session-changed'],
  [25, 'composer-not-focused'],
  [26, 'python-missing'],
  [27, 'terminal-io-error'],
  [29, 'terminal-attach-retry']
])

export async function launchHandoff(turn, brief, file, options = {}, same = switchTab, separate = openTerminal) {
  const askBranch = options.askBranch === true
  async function startTab(status) {
    if (options.claimTab && !options.claimTab()) return 'duplicate'
    await separate(turn, brief, file, askBranch)
    return status
  }
  if (options.tabMode !== 'new') {
    const code = await same(turn, brief, file, askBranch, options.provider)
    if (code === 0) return 'same-tab'
    // Only the helper can prove a live background source, before sending
    // any keys. Never launch on a single failed check or a partial switch.
    // launchPending decides what happens after the retries run out.
    if (code === 28) {
      if (!options.backgroundCurrent || !await options.backgroundCurrent()) return 'session-changed'
      return startTab('background-tab')
    }
    if (code === 11) return 'busy'
    if (switchFailures.has(code)) return switchFailures.get(code)
    if (typeof code === 'string' && code.startsWith('terminal-io-')) return code
    if (code === 12) throw new Error('same-tab-incomplete')
    return Number.isInteger(code) ? 'helper-exit-' + code : 'helper-stopped'
  }
  return startTab('new-tab')
}

// Retry only failures that occurred BEFORE the first key. Keep the same
// exclusive launch.lock across retries. No second attempt after /new or wt.
const retryable = new Set(['layout-unrecognized', 'composer-not-empty',
  'composer-not-focused', 'limit-not-visible', 'model-mismatch', 'terminal-attach-retry'])

// A draft means the user is writing there, so it never ends in a new tab.
const unconfirmed = status => status !== 'composer-not-empty' &&
  (retryable.has(status) || /^terminal-io-before-/.test(status))

export async function launchPending(turn, brief, saved, options, launch = launchHandoff,
    pause = sleep, now = Date.now, separate = openTerminal) {
  const deadline = now() + 5 * 60_000
  let delay = 2000
  let status
  for (;;) {
    if (!await options.current()) return 'session-changed'
    status = await launch(turn, brief, saved, options)
    // The helper reports session-changed only before sending any keys.
    // A late command exit can change the file during its console wait.
    if (status === 'session-changed' && now() < deadline && await options.refresh?.()) continue
    if (!retryable.has(status) && !/^terminal-io-before-/.test(status)) return status
    if (now() + delay >= deadline) break
    await pause(delay)
    if (now() >= deadline) break
    delay = Math.min(delay * 2, 15000)
  }
  // Every attempt stopped before the first key. Continue without reading the
  // screen, as long as the source is still open and stopped at the same limit.
  if (!unconfirmed(status) || !options.backgroundCurrent || !await options.backgroundCurrent()) return status
  if (options.claimTab && !options.claimTab()) return 'duplicate'
  await separate(turn, brief, saved, options.askBranch === true)
  return 'background-tab'
}

export async function transfer(home, request, launch, connect = archiveChannel) {
  const belay = request.target === 'belay'
  launch ??= belay ? launchBelay : request.target === 'codexhost' ? launchCodexHost : launchPending
  const file = await findRollout(home, request.id, request.target)
  if (!file) return 'missing'
  const result = await readHandoff(home, file, request)
  if (!result) return 'skipped'
  const active = () => !request.active || request.active(result.belayAgents)
  if (!active()) return 'continued'
  const { turn, brief } = result
  if (belay && (result.goal.triggered || result.goal.updated || result.goal.status && result.goal.status !== 'complete')) {
    return 'belay-goal-stopped'
  }
  let { version, sourceDigest, runningCommands, commandTurns } = result
  if (!(await stat(brief.cwd)).isDirectory()) return 'missing-directory'
  const goal = request.target === 'codexhost'
    ? await sourceGoal(home, request.id, result.goal, request.continueGoal === true, connect)
    : null
  if (goal === false) return 'codexhost-goal-stopped'
  if (goal) brief.goalHandoff = true
  const folder = path.join(home, 'pirten-handoff', brief.source)
  await mkdir(folder, { recursive: true, mode: 0o700 })
  const saved = path.join(folder, 'brief.json')
  const lock = path.join(folder, 'launch.lock')
  const owner = String(process.pid)
  async function release(rejected = false) {
    // cleanupReadBrief may already have replaced the PID with the receipt
    // for a reader that took over while this attempt was waiting.
    if (await readFile(lock, 'utf8') !== owner) return
    if (request.target === 'codexhost' || belay) {
      if (!rejected && !existsSync(unsentMarker(saved))) return
      await rm(saved, { force: true })
    }
    await rm(unsentMarker(saved), { force: true })
    await unlink(lock)
  }
  try {
    await writeFile(lock, owner, { flag: 'wx', mode: 0o600 })
    await writeFile(unsentMarker(saved), '', { mode: 0o600 })
  } catch (error) {
    if (error.code !== 'EEXIST') throw error
    if (!await abandoned(lock, unsentMarker(saved))) return 'duplicate'
    // Keep the existing marker: an orphaned helper may still claim it first.
    await writeFile(lock, owner, { mode: 0o600 })
  }
  try {
    brief.gitBranch = await currentBranch(brief.cwd)
    let briefDigest
    async function saveBrief() {
      brief.sourceBytes = version.size
      if (belay && request.deleteBelayOriginal && runningCommands.length && runningCommands.every(id=>/^\d+$/.test(id))) {
        brief.backgroundNote = '原会话交接时仍有 ' + runningCommands.length + ' 项后台命令。完成任务后请在原授权范围内核实并正常释放本任务独占且已用完的临时资源。保留仍在使用、归属不明或其他会话依赖的进程。'
      } else delete brief.backgroundNote
      const body = JSON.stringify(brief, null, 2)
      if (belay) briefDigest = digest(body)
      await writeFile(saved, body, { mode: 0o600 })
    }
    await saveBrief()
    async function includeCommands(ids) {
      const merged = new Set([...runningCommands,...ids])
      if (merged.size === runningCommands.length) return
      runningCommands = [...merged]
      await saveBrief()
    }
    async function refresh() {
      if (!active()) return false
      const latest = await readHandoff(home, file, request)
      if (!latest || latest.version.size <= version.size || latest.turn.turn_id !== turn.turn_id ||
          latest.brief.stoppedAt !== brief.stoppedAt || await readFile(lock, 'utf8') !== owner) return false
      version = latest.version
      sourceDigest = latest.sourceDigest
      runningCommands = latest.runningCommands
      commandTurns = latest.commandTurns
      brief.lastCommand = latest.brief.lastCommand
      await saveBrief()
      const info = await stat(file)
      return info.size === version.size && info.mtimeMs === version.mtimeMs &&
        active()
    }
    async function current() {
      if (belay && await findRollout(home, request.id, 'belay') !== file) return false
      const info = await stat(file)
      if (info.size > version.size) return refresh()
      return info.size === version.size && info.mtimeMs === version.mtimeMs &&
        active()
    }
    function claimTab() {
      // Compete with claim_typing() in the helper using a single atomic unlink.
      // A surviving helper may have claimed it during the last source check.
      try {
        unlinkSync(unsentMarker(saved))
        return true
      } catch (error) {
        if (error.code === 'ENOENT') return false
        throw error
      }
    }
    async function backgroundCurrent() {
      const writer = path.join(home, 'thread-writer-locks', request.id + '.lock')
      if (!existsSync(writer) || !await current()) return false
      // Revalidate the last turn and its exact error after the console wait.
      // A visible pane, or a 400 on its own, is never sufficient evidence.
      const latest = await readHandoff(home, file, request)
      if (!latest || latest.brief.stoppedAt !== brief.stoppedAt || latest.turn.turn_id !== turn.turn_id) return false
      return await readFile(lock, 'utf8') === owner && await current() && existsSync(writer) && existsSync(saved)
    }
    if (!await current()) {
      await release()
      return 'continued'
    }
    function onHandoff(reader, readerTurn, proof) {
      if (belay && (!request.deleteBelayOriginal || !proof || brief.pendingQuestions?.length)) return
      request.onHandoff?.({ source: brief.source, sourceTurn: turn.turn_id, cwd: brief.cwd,
        provider: request.provider, sourceBytes: version.size, sourceMtime: version.mtimeMs, sourceDigest, runningCommands,
        ...(belay ? {belay:{...proof,sourceFile:file,briefDigest,kind:request.kind},commandTurns,belayAgents:result.belayAgents} : {}),
        reader, readerTurn, ...(goal ? { goal } : {}) })
    }
    const status = await launch(turn, brief, saved, { provider: request.provider, tabMode: request.tabMode, askBranch: request.askBranch === true,
      ...(belay ? {belayConnect:request.belayConnect,kind:request.kind,
        includeCommands:request.deleteBelayOriginal ? includeCommands : undefined} : {}),
      current, refresh, backgroundCurrent, claimTab, onHandoff, saveBrief,
      questionTurns: result.questionTurns, connect: () => connect(home) })
    const helperFailure = typeof status === 'string' && /^(?:terminal-io-|helper-)/.test(status)
    const rejected = request.target === 'codexhost' && /^codexhost-start-rejected-/.test(status)
    if (belay || rejected || status === 'busy' || status === 'codexhost-unavailable' || status === 'codexhost-question-pending' ||
        helperFailure || [...switchFailures.values()].includes(status)) {
      await release(rejected)
    }
    return status ?? 'launched'
  } catch (error) {
    await release()
    throw error
  }
}

// Magpie may restart its plugin host while the CLI still owns both writers.
// Resume only the post-/new wait, never replay a 400 or open a second tab.
export async function recoverWaiting(home, providers, resume = switchTab, now = Date.now()) {
  const root = path.join(home, 'pirten-handoff')
  const results = []
  if (!existsSync(root)) return results
  for (const name of await readdir(root)) {
    const id = /^([a-f0-9-]{36})\.waiting\.json$/.exec(name)?.[1]
    if (!id) continue
    try {
      const marker = path.join(root, name)
      const raw = await readFile(marker, 'utf8')
      const pending = JSON.parse(raw)
      const age = now - pending.created
      if (!(age >= 0 && age <= 180000) || !providers.has(pending.provider) ||
          !isModelRoute(pending.model) || !Number.isSafeInteger(pending.pid) || pending.pid <= 0 ||
          !/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(pending.target) ||
          pending.target === id) continue
      const folder = path.join(root, id)
      const saved = path.join(folder, 'brief.json')
      const owner = await readFile(path.join(folder, 'launch.lock'), 'utf8')
      if (!/^\d+$/.test(owner) || owner !== pending.owner) continue
      const brief = JSON.parse(await readFile(saved, 'utf8'))
      const source = await findRollout(home, id)
      if (!source || brief.source !== id) continue
      const original = await readHandoff(home, source, { id, model: pending.model, ended: Date.parse(brief.stoppedAt) })
      if (!original || original.version.size !== brief.sourceBytes || original.brief.cwd !== brief.cwd ||
          original.brief.stoppedAt !== brief.stoppedAt) continue
      const code = await resume(original.turn, brief, saved, pending.askBranch === true, pending.provider, raw)
      results.push([id.slice(0, 8), code === 0 ? 'same-tab-recovered' : switchFailures.get(code) || 'recovery-stopped'])
    } catch (error) {
      if (error.code !== 'ENOENT') results.push([id.slice(0, 8), 'recovery-stopped'])
    }
  }
  return results
}
