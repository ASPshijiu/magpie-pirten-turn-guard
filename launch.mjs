import { existsSync, unlinkSync } from 'node:fs'
import { mkdir, readFile, readdir, rm, stat, writeFile, unlink } from 'node:fs/promises'
import { execFile, spawn } from 'node:child_process'
import { promisify } from 'node:util'
import { setTimeout as sleep } from 'node:timers/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { branchPrompt, digest, findRollout, isModelRoute, promptFor, readHandoff } from './handoff.mjs'
import { findDesktopCodex, handoffStarted, openDesktopThread, successorFor } from './successor.mjs'

import { archiveChannel, launchCodexHost, sourceGoal } from './codexhost.mjs'
import { launchBelay } from './belay.mjs'
import { createMacDesktop } from './desktop.mjs'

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

// Exists from the lock's creation until the first key or the desktop link.
// Whoever sends must remove it first.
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

export function findCodex(search = process.env.PATH || '') {
  const dirs = search.split(path.delimiter).map(dir => dir.replaceAll('"', '')).filter(dir => path.isAbsolute(dir))
  const native = dirs.map(dir => path.join(dir, 'codex.exe')).find(existsSync)
  if (native) return [native]
  // A desktop app often has the npm directory on PATH, without the CLI's private bin.
  const node = dirs.map(dir => path.join(dir, 'node.exe')).find(existsSync)
  const script = dirs.map(dir => path.join(dir, 'node_modules', '@openai', 'codex', 'bin', 'codex.js')).find(existsSync)
  if (node && script) return [node, script]
}

function switchTab(turn, brief, saved, askBranch, provider, resume = '', focusPid, successor) {
  if (!existsSync(python)) return Promise.resolve(26)
  const args = helperArgs(turn, brief, saved, askBranch)
  return new Promise((resolve, reject) => {
    const child = spawn(python, args, { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true, shell: false,
      env: { ...process.env, PIRTEN_GUARD_PROVIDER: provider || '', PIRTEN_GUARD_RESUME: resume,
        PIRTEN_GUARD_PID: String(focusPid || ''), PIRTEN_GUARD_UNSENT: unsentMarker(saved),
        PIRTEN_GUARD_SUCCESSOR: successor || '' } })
    let diagnostic = ''
    child.stderr.on('data', chunk => {
      if (diagnostic.length < 64) diagnostic += chunk.subarray(0, 64).toString('ascii')
    })
    child.once('error', reject)
    child.once('close', code => {
      // Cursor column, rows above and below. Explains a rejected screen.
      const shape = /^pirten-frame=-?\d+,\d+,\d+(?: (?:footer|history|hidden|caret)\b)?/.exec(diagnostic)
      if (shape) console.warn('[pirten-handoff]', brief.source.slice(0, 8), shape[0])
      const check = /^pirten-check=(?:paste|echo|enter)-\d{2}(?=\r?\n|$)/.exec(diagnostic)
      if (check) console.warn('[pirten-handoff]', brief.source.slice(0, 8), check[0].trim())
      resolve(helperResult(code, diagnostic))
    })
  })
}

// Only the low byte of the process exit status reaches us on Bun for
// Windows. Parse only the fixed diagnostic fields, never print raw stderr.
const ioStages = ['open-output', 'geometry', 'read', 'open-input', 'write', 'file', 'cursor']
export function helperResult(code, diagnostic) {
  // Only an idle source frame can start a pre-key focus wait. Older helpers
  // also emitted a PID after /new, when launch.unsent was already consumed.
  if (code === 25 || code === 28) {
    const focus = /^pirten-frame=-?\d+,\d+,\d+ (?:footer|history|hidden|caret) ([1-9]\d{0,9})$/.exec(diagnostic.trim())
    if (focus && Number(focus[1]) <= 0xffffffff) return {code, pid: Number(focus[1])}
  }
  const preflight = code >= 41 && code <= 47
  const stage = ioStages[code - (preflight ? 41 : 31)]
  if (!stage) return code
  const number = /^pirten-win32=(\d{1,10})$/.exec(diagnostic.trim())
  return (preflight ? 'terminal-io-before-' : 'terminal-io-') + stage + (number ? '-' + number[1] : '')
}

// Only fixed labels leave the helper. Never log terminal rows or drafts.
const switchFailures = new Map([
  [9, 'resume-unconfirmed'],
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
  [28, 'same-tab-not-ready'],
  [29, 'terminal-attach-retry']
])

export async function launchHandoff(turn, brief, file, options = {}, same = switchTab) {
  const askBranch = options.askBranch === true
  const result = await same(turn, brief, file, askBranch, options.provider, '', options.focusPid, options.successor)
  const code = result?.code ?? result
  if ((code === 25 || code === 28) && result?.pid) {
    if (options.focusPid && options.focusPid !== result.pid) return 'session-changed'
    options.focusPid = result.pid
    return 'waiting-for-focus'
  }
  // With a prepared thread the helper only types /resume into the same window.
  if (code === 0) return options.successor ? 'resumed' : 'same-tab'
  if (code === 11) return 'busy'
  if (switchFailures.has(code)) return switchFailures.get(code)
  if (typeof code === 'string' && code.startsWith('terminal-io-')) return code
  if (code === 12) throw new Error('same-tab-incomplete')
  return Number.isInteger(code) ? 'helper-exit-' + code : 'helper-stopped'
}

// Retry only failures that occurred BEFORE the first key. Keep the same
// exclusive launch.lock across retries. No second attempt after a key.
const retryable = new Set(['layout-unrecognized', 'composer-not-empty',
  'composer-not-focused', 'limit-not-visible', 'model-mismatch', 'terminal-attach-retry',
  'same-tab-not-ready', 'waiting-for-focus'])
const transientView = new Set(['layout-unrecognized', 'composer-not-focused', 'terminal-attach-retry'])

export async function launchPending(turn, brief, saved, options, launch = launchHandoff,
    pause = sleep, now = Date.now) {
  // Keep the same launch lock while the original composer recovers.
  const pendingUntil = now() + 5 * 60_000
  let deadline = pendingUntil
  let delay = 150
  let sawDraft = false
  let watching = Boolean(options.focusPid)
  let status
  for (;;) {
    if (options.claimed?.()) return 'duplicate'
    if (!await options.current()) return 'session-changed'
    status = await launch(turn, brief, saved, options)
    // The helper reports session-changed only before sending any keys.
    // A late command exit can change the file during its console wait.
    if (status === 'session-changed' && (watching || now() < pendingUntil) && await options.refresh?.()) continue
    if (!retryable.has(status) && !/^terminal-io-before-/.test(status)) return status
    if (status === 'composer-not-empty' && !sawDraft) {
      // A later unreadable frame does not prove the user cleared the draft.
      sawDraft = true
      deadline = pendingUntil
      delay = 2000
    }
    // A confirmed empty composer at the limit is a live wait, not a
    // generic failure. Keep checking only this writer, even after five
    // minutes. A draft permanently removes this exception for this turn.
    const waiting = status === 'waiting-for-focus' && options.focusPid && !sawDraft
    if (waiting) {
      if (!watching) await options.saveFocus?.(options.focusPid)
      watching = true
      // One redraw or attach hiccup after a long wait must not terminate it.
      deadline = Math.max(pendingUntil, now() + 60000)
    } else if (watching && !transientView.has(status) && !/^terminal-io-before-/.test(status)) {
      deadline = pendingUntil
      await options.clearFocus?.()
      watching = false
    }
    if (waiting && now() + delay + 1200 > pendingUntil) {
      await pause(30000)
      continue
    }
    // Reserve a full helper poll before sleeping, then recheck for timer
    // drift. A late retry would otherwise add another 1.2s to the wait.
    const latestStart = deadline - 1200
    if (now() + delay > latestStart) break
    await pause(delay)
    if (!waiting && now() > latestStart) break
    delay = Math.min(delay * 2, 15000)
  }
  return status
}

// The desktop app has no console. Opening the prepared thread makes it run the
// queued handoff there, so nothing runs before the user's window shows it.
export async function launchDesktop(home, brief, thread, options, open = openDesktopThread, pause = sleep) {
  if (!await options.current()) return 'session-changed'
  if (!options.claim()) return 'duplicate'
  for (let attempt = 0; attempt < 3; attempt++) {
    // 桌面端已占用写入锁时，分支查询可能仍在进行。只观察同一线程。
    if (!attempt || !options.opened?.()) await open(thread)
    for (let poll = 0; poll < 20; poll++) {
      await pause(1000)
      if (await handoffStarted(home, thread, brief.source)) return 'desktop'
    }
    if (options.active && !options.active()) break
  }
  return 'desktop-not-opened'
}

export async function transfer(home, request, launch, adapter, desktop = launchDesktop) {
  const connect = adapter ?? archiveChannel
  const prepare = adapter ?? successorFor
  const belay = request.target === 'belay'
  launch ??= belay ? launchBelay : request.target === 'codexhost' ? launchCodexHost : launchPending
  const desktopEnabled = request.target==='codexhost' && request.desktop===true
  const file = await findRollout(home, request.id, desktopEnabled?'desktop':request.target)
  if (!file) return 'missing'
  const result = await readHandoff(home, file, request)
  if (!result) return 'skipped'
  const active = () => !request.active || request.active(result.belayAgents)
  if (!active()) return 'continued'
  const { turn, brief, surface } = result
  const macDesktop = desktopEnabled && surface==='desktop'
  const recovery = request.focus
  if (recovery && (recovery.turn !== turn.turn_id || recovery.stoppedAt !== brief.stoppedAt)) return 'session-changed'
  if ((belay || macDesktop) && (result.goal.triggered || result.goal.updated || result.goal.status && result.goal.status !== 'complete')) {
    return belay ? 'belay-goal-stopped' : 'desktop-goal-stopped'
  }
  let { version, sourceDigest, runningCommands, commandTurns } = result
  if (!(await stat(brief.cwd)).isDirectory()) return 'missing-directory'
  const goal = request.target === 'codexhost' && !macDesktop
    ? await sourceGoal(home, request.id, result.goal, request.continueGoal === true, connect)
    : null
  if (goal === false) return 'codexhost-goal-stopped'
  if (goal) brief.goalHandoff = true
  const folder = path.join(home, 'pirten-handoff', brief.source)
  await mkdir(folder, { recursive: true, mode: 0o700 })
  const saved = path.join(folder, 'brief.json')
  const lock = path.join(folder, 'launch.lock')
  const owner = String(process.pid)
  const focusFile = path.join(home, 'pirten-handoff', brief.source + '.focus.json')
  const clearFocus = () => rm(focusFile, {force: true})
  async function saveFocus(pid) {
    if (!existsSync(unsentMarker(saved)) || await readFile(lock, 'utf8') !== owner) return
    await writeFile(focusFile, JSON.stringify({owner, pid, provider: request.provider, model: turn.model,
      turn: turn.turn_id, stoppedAt: brief.stoppedAt}), {mode: 0o600})
  }
  async function release(rejected = false) {
    // cleanupReadBrief may already have replaced the PID with the receipt
    // for a reader that took over while this attempt was waiting.
    if (await readFile(lock, 'utf8') !== owner) return
    if (existsSync(focusFile)) await clearFocus()
    if (!rejected && !existsSync(unsentMarker(saved))) return
    if (request.target === 'codexhost' || belay) {
      await rm(saved, { force: true })
    }
    await rm(unsentMarker(saved), { force: true })
    await unlink(lock)
  }
  let reclaim = Boolean(recovery)
  if (!reclaim) {
    try {
      await writeFile(lock, owner, { flag: 'wx', mode: 0o600 })
      await writeFile(unsentMarker(saved), '', { mode: 0o600 })
    } catch (error) {
      if (error.code !== 'EEXIST') throw error
      reclaim = true
    }
  }
  if (reclaim) {
    // A recovered wait must never recreate a consumed first-key marker.
    if (!await abandoned(lock, unsentMarker(saved))) return 'duplicate'
    if (recovery && await readFile(lock, 'utf8') !== recovery.owner) return 'duplicate'
    await writeFile(lock, owner, { mode: 0o600 })
  }
  try {
    if (recovery) await saveFocus(recovery.pid)
    else if (existsSync(focusFile)) await clearFocus()
    brief.gitBranch = await currentBranch(brief.cwd)
    let briefDigest
    async function saveBrief() {
      brief.sourceBytes = version.size
      if (belay && request.deleteBelayOriginal && runningCommands.length && runningCommands.every(id=>/^\d+$/.test(id))) {
        brief.backgroundNote = '原会话交接时仍有 ' + runningCommands.length + ' 项后台命令。完成任务后请在原授权范围内核实并正常释放本任务独占且已用完的临时资源。保留仍在使用、归属不明或其他会话依赖的进程。'
      } else delete brief.backgroundNote
      const body = JSON.stringify(brief, null, 2)
      if (belay || macDesktop) briefDigest = digest(body)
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
      if (!latest || latest.surface!==surface || latest.version.size <= version.size || latest.turn.turn_id !== turn.turn_id ||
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
      if (macDesktop && await findRollout(home,request.id,'desktop')!==file) return false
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
    if (!await current()) {
      await release()
      return 'continued'
    }
    if (macDesktop) {
      const client = request.macDesktop || createMacDesktop(home)
      const resultCode = await client.start(result,file,promptFor(brief.source,saved),{
        current,active,claimTab,onHandoff,askBranch:request.askBranch===true,kind:request.kind
      },desktop)
      await release()
      return resultCode
    }
    // Prepare the new thread before anything is sent. The handoff waits in its
    // queue, so only /resume has to be typed. The branch question needs /new.
    let successor
    if (surface === 'desktop' || (surface === 'cli' && request.askBranch !== true && request.queue !== false)) {
      try {
        const codex = surface === 'desktop' ? findCodex() || await findDesktopCodex() : findCodex()
        successor = await prepare(home, {turn, brief, surface, prompt: promptFor(brief.source, saved)}, codex)
      } catch (error) {
        console.warn('[pirten-handoff]', brief.source.slice(0, 8),
          /^[a-z-]+$/.test(error.message) ? error.message : 'app-server-failed')
        if (surface === 'desktop') {
          await release()
          return 'app-server-failed'
        }
      }
    }
    if (successor?.started) {
      await release()
      return 'already-continued'
    }
    if (surface === 'desktop') {
      const opened = await desktop(home, brief, successor.thread, {current, claim:claimTab, active})
      if (opened === 'session-changed') await release()
      return opened
    }
    function onHandoff(reader, readerTurn, proof) {
      if (belay && (!request.deleteBelayOriginal || !proof || brief.pendingQuestions?.length)) return
      request.onHandoff?.({ source: brief.source, sourceTurn: turn.turn_id, cwd: brief.cwd,
        provider: request.provider, sourceBytes: version.size, sourceMtime: version.mtimeMs, sourceDigest, runningCommands,
        ...(belay ? {belay:{...proof,sourceFile:file,briefDigest,kind:request.kind},commandTurns,belayAgents:result.belayAgents} : {}),
        ...(macDesktop ? {desktop:{...proof,briefDigest},commandTurns} : {}),
        reader, readerTurn, ...(goal ? { goal } : {}) })
    }
    const status = await launch(turn, brief, saved, { provider: request.provider, tabMode: request.tabMode, askBranch: request.askBranch === true,
      ...(belay ? {belayConnect:request.belayConnect,kind:request.kind,
        includeCommands:request.deleteBelayOriginal ? includeCommands : undefined} : {}),
      successor: successor?.thread, current, refresh, claimed: () => !existsSync(unsentMarker(saved)),
      focusPid: recovery?.pid, saveFocus, clearFocus, claimTab, onHandoff, saveBrief,
      questionTurns: result.questionTurns, connect: () => connect(home) })
    if (existsSync(focusFile)) await clearFocus()
    const helperFailure = typeof status === 'string' && /^(?:terminal-io-|helper-)/.test(status)
    const rejected = request.target === 'codexhost' && /^codexhost-start-rejected-/.test(status)
    if (belay || rejected || status === 'waiting-for-focus' || status === 'busy' || status === 'codexhost-unavailable' || status === 'codexhost-question-pending' ||
        helperFailure || [...switchFailures.values()].includes(status)) {
      await release(rejected)
    }
    return status ?? 'launched'
  } catch (error) {
    await release()
    throw error
  }
}

// Before /new, resume only an interrupted focus wait with its original
// unsent marker. transfer re-reads the exact turn and the helper pins the
// Codex writer. A leftover brief by itself is never scheduled.
export async function recoverFocus(home, providers) {
  const root = path.join(home, 'pirten-handoff')
  const requests = []
  if (!existsSync(root)) return requests
  for (const name of await readdir(root)) {
    const id = /^([a-f0-9]{8}-[a-f0-9]{4}-7[a-f0-9]{3}-[a-f0-9]{4}-[a-f0-9]{12})\.focus\.json$/.exec(name)?.[1]
    if (!id) continue
    try {
      const focus = JSON.parse(await readFile(path.join(root, name), 'utf8'))
      const ended = Date.parse(focus.stoppedAt)
      const {provider, model, pid, turn, owner} = focus
      if (!providers.has(provider) || !isModelRoute(model) || !Number.isFinite(ended) ||
          !Number.isSafeInteger(pid) || pid <= 0 || pid > 0xffffffff || !turn ||
          !existsSync(path.join(home, 'thread-writer-locks', id + '.lock'))) continue
      const lock = path.join(root, id, 'launch.lock')
      if (await readFile(lock, 'utf8') !== owner ||
          !await abandoned(lock, path.join(root, id, 'launch.unsent'))) continue
      requests.push({id, provider, model, ended, focus})
    } catch {
      // An incomplete marker or vanished source cannot authorize input.
    }
  }
  return requests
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
