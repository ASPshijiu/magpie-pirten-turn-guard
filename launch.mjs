import { accessSync, constants, existsSync, readdirSync, unlinkSync } from 'node:fs'
import { chmod, mkdir, readFile, readdir, rm, stat, writeFile, unlink } from 'node:fs/promises'
import { execFile, spawn } from 'node:child_process'
import { promisify } from 'node:util'
import { setTimeout as sleep } from 'node:timers/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { branchPrompt, findRollout, isModelRoute, promptFor, readHandoff } from './handoff.mjs'

const winHelper = fileURLToPath(new URL('./same_tab.py', import.meta.url))
const macHelper = fileURLToPath(new URL('./same_tab_macos.py', import.meta.url))
const winPython = path.join(process.env.SystemRoot || 'C:\\Windows', 'py.exe')

const runExecFile = promisify(execFile)

function isExecutable(file) {
  if (!file) return false
  try {
    accessSync(file, constants.X_OK)
    return true
  } catch {
    return false
  }
}

export function findPython(platform = process.platform, search = process.env.PATH || '') {
  if (platform === 'win32') return existsSync(winPython) ? winPython : undefined
  const dirs = [
    '/usr/bin',
    '/opt/homebrew/bin',
    '/usr/local/bin',
    ...search.split(path.delimiter).filter(dir => path.isAbsolute(dir))
  ]
  const seen = new Set()
  for (const dir of dirs) {
    if (seen.has(dir)) continue
    seen.add(dir)
    const candidate = path.join(dir, 'python3')
    if (isExecutable(candidate)) return candidate
  }
}

async function currentBranch(cwd) {
  try {
    const { stdout } = await runExecFile('git', ['--no-optional-locks', '-C', cwd, 'branch', '--show-current'],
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

function validateLaunchProfile(turn, brief) {
  const { cwd } = brief
  const sandbox = turn.sandbox_policy?.type
  if (!isModelRoute(turn.model) || !path.isAbsolute(cwd) ||
      !['read-only', 'workspace-write', 'danger-full-access'].includes(sandbox) ||
      !['never', 'on-request'].includes(turn.approval_policy)) {
    throw new Error('unsupported-profile')
  }
  return sandbox
}

function helperArgs(turn, brief, file, askBranch, platform = process.platform) {
  const helper = platform === 'darwin' ? macHelper : winHelper
  const prefix = platform === 'darwin' ? ['-I', '-B', helper] : ['-3', '-I', '-B', helper]
  const args = [...prefix, file, turn.model, promptFor(brief.source, file)]
  if (askBranch === true) args.push(branchPrompt)
  return args
}

export function codexArgs(turn, brief, file, codex, { includePrompt = true } = {}) {
  const { cwd, source } = brief
  const sandbox = validateLaunchProfile(turn, brief)
  const args = [...codex, '-C', cwd, '-m', turn.model, '-c', 'model_provider=magpie']
  // Keep CLI defaults for unrestricted sessions. Never elevate a more restricted session.
  if (sandbox !== 'danger-full-access') args.push('-s', sandbox)
  if (turn.approval_policy === 'on-request') args.push('-a', 'on-request')
  if (/^[a-z-]+$/.test(turn.effort || '')) args.push('-c', 'model_reasoning_effort=' + turn.effort)
  if (includePrompt) args.push(promptFor(source, file))
  if (args.some(arg => /[\r\n\0]/.test(arg))) throw new Error('unsupported-path')
  return args
}

export function terminalArgs(turn, brief, file, codex, askBranch = false) {
  const { cwd } = brief
  validateLaunchProfile(turn, brief)
  const args = ['-w', '0', 'new-tab', '--title', 'Pirten百轮守护', '-d', cwd,
    ...(askBranch === true ? [winPython, ...helperArgs(turn, brief, file, true, 'win32')] : []),
    ...codexArgs(turn, brief, file, codex, { includePrompt: askBranch !== true })]
  // Windows Terminal treats semicolons as command separators even inside arguments.
  if (args.some(arg => /[;\r\n\0]/.test(arg))) throw new Error('unsupported-path')
  return args
}

function macSearchDirs(search = process.env.PATH || '') {
  const homeDir = os.homedir()
  const dirs = [
    ...search.split(path.delimiter).map(dir => dir.replaceAll('"', '')).filter(dir => path.isAbsolute(dir)),
    '/opt/homebrew/bin',
    '/usr/local/bin',
    path.join(homeDir, '.local', 'bin'),
    path.join(homeDir, '.npm-global', 'bin'),
    path.join(homeDir, '.bun', 'bin'),
    path.join(homeDir, '.volta', 'bin'),
    path.join(homeDir, '.fnm', 'current', 'bin')
  ]
  const nvmDir = path.join(homeDir, '.nvm', 'versions', 'node')
  if (existsSync(nvmDir)) {
    try {
      const versions = readdirSync(nvmDir).sort().reverse()
      for (const ver of versions) dirs.push(path.join(nvmDir, ver, 'bin'))
    } catch { /* ignore unreadable nvm directory */ }
  }
  return [...new Set(dirs)]
}

const macAppCodexPaths = [
  '/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex',
  '/Applications/Codex.app/Contents/Resources/codex-cli/bin/codex',
  '/Applications/Codex.app/Contents/Resources/codex'
]

export function findCodex(search = process.env.PATH || '', platform = process.platform) {
  if (platform === 'win32') {
    const dirs = search.split(path.delimiter).map(dir => dir.replaceAll('"', '')).filter(dir => path.isAbsolute(dir))
    const native = dirs.map(dir => path.join(dir, 'codex.exe')).find(existsSync)
    if (native) return [native]
    // A desktop app often has the npm directory on PATH, without the CLI's private bin.
    const node = dirs.map(dir => path.join(dir, 'node.exe')).find(existsSync)
    const script = dirs.map(dir => path.join(dir, 'node_modules', '@openai', 'codex', 'bin', 'codex.js')).find(existsSync)
    if (node && script) return [node, script]
    return undefined
  }

  const dirs = macSearchDirs(search)
  for (const dir of dirs) {
    const candidate = path.join(dir, 'codex')
    if (isExecutable(candidate)) return [candidate]
  }
  for (const appPath of macAppCodexPaths) {
    if (isExecutable(appPath)) return [appPath]
  }
  const node = dirs.map(dir => path.join(dir, 'node')).find(isExecutable)
  const prefixes = [...dirs.map(dir => path.dirname(dir)), '/opt/homebrew/lib', '/usr/local/lib']
  for (const prefix of prefixes) {
    const candidates = [
      path.join(prefix, 'node_modules', '@openai', 'codex', 'bin', 'codex.js'),
      path.join(prefix, 'lib', 'node_modules', '@openai', 'codex', 'bin', 'codex.js')
    ]
    const script = candidates.find(existsSync)
    if (node && script) return [node, script]
  }
}

export function shellQuote(arg) {
  return "'" + String(arg).replaceAll("'", "'\\''") + "'"
}

function appleScriptString(value) {
  return '"' + String(value).replaceAll('\\', '\\\\').replaceAll('"', '\\"') + '"'
}

export function macLaunchArgv(turn, brief, file, codex,
    { askBranch = false, wrapPty = false, python = findPython('darwin') } = {}) {
  const baseCodex = codexArgs(turn, brief, file, codex, { includePrompt: askBranch !== true })
  if (askBranch === true && python) {
    return [python, ...helperArgs(turn, brief, file, true, 'darwin'), ...baseCodex]
  }
  if (wrapPty && python) {
    return [python, '-I', '-B', macHelper, '--wrap', '--', ...baseCodex]
  }
  return baseCodex
}

function findMacTool(name) {
  for (const dir of macSearchDirs()) {
    const full = path.join(dir, name)
    if (isExecutable(full)) return full
  }
}

function spawnChecked(command, args, errorLabel = 'terminal-exit') {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: 'ignore', windowsHide: true, shell: false })
    child.once('error', reject)
    child.once('exit', code => {
      if (code === 0) return resolve()
      const err = new Error(errorLabel)
      err.exitCode = code
      reject(err)
    })
  })
}

export async function openMacTerminal(turn, brief, file, askBranch = false, options = {}) {
  const codex = findCodex(process.env.PATH || '', 'darwin')
  if (!codex) throw new Error('cli-missing')
  const python = findPython('darwin')
  // In 'same' mode, wrap fallback tabs in our stdlib PTY guard so the next
  // 100-turn limit in that tab can stay in the same tab via /new.
  const wrapPty = options.wrapPty ?? (options.tabMode !== 'new' && Boolean(python))
  const argv = macLaunchArgv(turn, brief, file, codex, {
    askBranch: askBranch === true,
    wrapPty,
    python
  })
  const hint = options.terminalHint || ''

  if (hint === 'tmux') {
    const tmux = findMacTool('tmux')
    if (tmux) {
      try {
        await spawnChecked(tmux, ['new-window', '-c', brief.cwd, '-n', 'Pirten百轮守护', '--', ...argv])
        return
      } catch { /* Fall back to Terminal.app below. */ }
    }
  }

  if (hint === 'wezterm') {
    const wezterm = findMacTool('wezterm')
    if (wezterm) {
      try {
        await spawnChecked(wezterm, ['cli', 'spawn', '--cwd', brief.cwd, '--', ...argv])
        return
      } catch { /* Fall back to Terminal.app below. */ }
    }
  }

  if (hint === 'kitty') {
    const kitty = findMacTool('kitty')
    if (kitty) {
      try {
        await spawnChecked(kitty, ['@', 'launch', '--type=tab', '--cwd=' + brief.cwd, '--', ...argv])
        return
      } catch { /* Fall back to Terminal.app below. */ }
    }
  }

  if (hint === 'iterm2') {
    const shellCmd = `cd -- ${shellQuote(brief.cwd)} && exec ${argv.map(shellQuote).join(' ')}`
    const script = [
      'tell application "iTerm2"',
      '  if (count of windows) = 0 then',
      `    create window with default profile command ${appleScriptString(shellCmd)}`,
      '  else',
      '    tell current window',
      `      create tab with default profile command ${appleScriptString(shellCmd)}`,
      '    end tell',
      '  end if',
      'end tell'
    ].join('\n')
    try {
      await spawnChecked('/usr/bin/osascript', ['-e', script])
      return
    } catch { /* Fall back to Terminal.app below. */ }
  }

  // Default macOS Terminal.app launch via a private self-deleting .command launcher.
  // Uses LaunchServices (`open -a Terminal`) so zero AppleScript or Accessibility
  // permissions are required and UTF-8 / quotes in cwd or prompt are never mangled.
  const launcher = path.join(path.dirname(file), 'launch.command')
  const extraPath = ['/opt/homebrew/bin', '/usr/local/bin', path.join(os.homedir(), '.local', 'bin')].join(':')
  const script = [
    '#!/bin/sh',
    'rm -f -- "$0"',
    `export PATH="${extraPath}:$PATH"`,
    "printf '\\033]0;Pirten百轮守护\\007'",
    `cd -- ${shellQuote(brief.cwd)} || exit 1`,
    `exec ${argv.map(shellQuote).join(' ')}`
  ].join('\n') + '\n'
  await writeFile(launcher, script, { mode: 0o700 })
  await chmod(launcher, 0o700)
  await spawnChecked('/usr/bin/open', ['-a', 'Terminal', launcher])
}

export function openTerminal(turn, brief, file, askBranch = false, options = {}) {
  if (process.platform === 'darwin') {
    return openMacTerminal(turn, brief, file, askBranch, options)
  }
  const wt = path.join(process.env.LOCALAPPDATA, 'Microsoft', 'WindowsApps', 'wt.exe')
  const codex = findCodex()
  if (!codex || !existsSync(wt)) throw new Error('cli-missing')
  // Fall back to a direct handoff if the optional queue helper is unavailable.
  const args = terminalArgs(turn, brief, file, codex, askBranch === true && existsSync(winPython))
  return spawnChecked(wt, args)
}

function switchTab(turn, brief, saved, askBranch, provider, resume = '') {
  const python = findPython()
  if (!python) return Promise.resolve({ code: 26, terminalHint: '' })
  const args = helperArgs(turn, brief, saved, askBranch, process.platform)
  return new Promise((resolve, reject) => {
    const child = spawn(python, args, {
      stdio: ['ignore', 'ignore', 'pipe'],
      windowsHide: true,
      shell: false,
      env: {
        ...process.env,
        PIRTEN_GUARD_PROVIDER: provider || '',
        PIRTEN_GUARD_RESUME: resume,
        PIRTEN_GUARD_UNSENT: unsentMarker(saved)
      }
    })
    let diagnostic = ''
    child.stderr.on('data', chunk => {
      if (diagnostic.length < 160) diagnostic += chunk.subarray(0, 160).toString('ascii')
    })
    child.once('error', reject)
    child.once('close', code => {
      // Cursor column, rows above and below. Explains a rejected screen.
      const shape = /^pirten-frame=-?\d+,\d+,\d+/m.exec(diagnostic)
      if (shape) console.warn('[pirten-handoff]', shape[0])
      const termMatch = /^pirten-term=(tmux|iterm2|wezterm|kitty|terminal)$/m.exec(diagnostic)
      const terminalHint = termMatch ? termMatch[1] : ''
      const mapped = helperResult(code, diagnostic)
      resolve(terminalHint ? { code: mapped, terminalHint } : mapped)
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
  const number = /^pirten-(?:win32|errno)=(\d{1,10})$/m.exec(diagnostic.trim())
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

function unpackSwitchResult(raw) {
  if (raw && typeof raw === 'object' && 'code' in raw) return raw
  return { code: raw, terminalHint: '' }
}

let desktopGuiTail = Promise.resolve()

function pidAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error.code !== 'ESRCH'
  }
}

async function acquireDesktopGuiFileLock(lockDir, { timeoutMs = 60_000, staleMs = 60_000, pollMs = 250 } = {}) {
  if (!lockDir) return () => Promise.resolve()
  await mkdir(lockDir, { recursive: true, mode: 0o700 })
  const lockFile = path.join(lockDir, '.desktop-gui.lock')
  const token = JSON.stringify({ pid: process.pid, at: Date.now(), nonce: Math.random().toString(36).slice(2) })
  const deadline = Date.now() + timeoutMs
  for (;;) {
    try {
      await writeFile(lockFile, token, { flag: 'wx', mode: 0o600 })
      return async () => {
        try {
          if (await readFile(lockFile, 'utf8') === token) await unlink(lockFile)
        } catch { /* Lock already removed or expired. */ }
      }
    } catch (error) {
      if (error.code !== 'EEXIST') return () => Promise.resolve()
      try {
        const raw = await readFile(lockFile, 'utf8')
        const meta = JSON.parse(raw)
        const age = Date.now() - Number(meta?.at || 0)
        if (!(age >= 0 && age < staleMs) || !pidAlive(Number(meta?.pid))) {
          await unlink(lockFile).catch(() => {})
          continue
        }
      } catch {
        try {
          const info = await stat(lockFile)
          if (Date.now() - info.mtimeMs >= staleMs) {
            await unlink(lockFile).catch(() => {})
            continue
          }
        } catch { continue }
      }
      if (Date.now() >= deadline) return () => Promise.resolve()
      await sleep(pollMs)
    }
  }
}

// Serialize Codex Desktop GUI & clipboard handoffs across concurrent sessions
// so two threads hitting the limit at once never clobber each other's composer or clipboard.
export function withDesktopGuiQueue(lockDir, fn, lockOpts) {
  const run = async () => {
    const release = await acquireDesktopGuiFileLock(lockDir, lockOpts)
    try {
      return await fn()
    } finally {
      await release()
    }
  }
  const next = desktopGuiTail.then(run, run)
  desktopGuiTail = next.then(() => {}, () => {})
  return next
}

export function copyToClipboard(text, platform = process.platform) {
  const command = platform === 'darwin' ? '/usr/bin/pbcopy' : 'clip.exe'
  return new Promise((resolve, reject) => {
    const child = spawn(command, [], {
      stdio: ['pipe', 'ignore', 'ignore'],
      windowsHide: true,
      shell: false,
      env: { ...process.env, LANG: 'en_US.UTF-8', LC_CTYPE: 'UTF-8' }
    })
    child.once('error', reject)
    child.once('exit', code => code === 0 ? resolve() : reject(new Error('clipboard-exit')))
    child.stdin.end(String(text), 'utf8')
  })
}

export function notifyDesktop(title, subtitle, message, platform = process.platform) {
  if (platform !== 'darwin') return Promise.resolve()
  const script = [
    'on run argv',
    '  display notification (item 3 of argv) with title (item 1 of argv) subtitle (item 2 of argv) sound name "Glass"',
    'end run'
  ].join('\n')
  return spawnChecked('/usr/bin/osascript', ['-e', script, title, subtitle, message], 'notify-exit').catch(() => {})
}

function normalizeDesktopCliTurn(turn) {
  const sandboxType = ['read-only', 'workspace-write', 'danger-full-access'].includes(turn.sandbox_policy?.type)
    ? turn.sandbox_policy.type
    : 'workspace-write'
  const approval = ['never', 'on-request'].includes(turn.approval_policy)
    ? turn.approval_policy
    : 'on-request'
  return { ...turn, sandbox_policy: { type: sandboxType }, approval_policy: approval }
}

export async function detectRuntimeClient(home, id, metaClient, platform = process.platform) {
  if (metaClient === 'desktop' || platform !== 'darwin') return metaClient
  const lock = path.join(home, 'thread-writer-locks', id + '.lock')
  if (!existsSync(lock)) return metaClient
  try {
    const { stdout } = await runExecFile('/usr/sbin/lsof', ['-n', '-P', '-t', '--', lock],
      { timeout: 3000, maxBuffer: 4096, encoding: 'utf8' })
    const pids = stdout.split(/\s+/).filter(v => /^\d+$/.test(v))
    for (const pid of pids) {
      const { stdout: psOut } = await runExecFile('/bin/ps', ['-o', 'tty=,args=', '-p', pid],
        { timeout: 2000, maxBuffer: 8192, encoding: 'utf8' })
      const line = psOut.trim()
      // Codex Desktop runs sessions inside `codex ... app-server` with no TTY (`??`),
      // even when the thread was originally created by Codex CLI and resumed in Desktop.
      if (/^\?+\s+/.test(line) && /\bapp-server\b/.test(line)) return 'desktop'
    }
  } catch { /* Lock not held or lsof exited 1 -> keep metadata classification. */ }
  return metaClient
}

export function automateCodexDesktop(cwd, prompt, opts = {}, legacyBundleId = 'com.openai.codex') {
  const {
    platform = process.platform,
    bundleId = 'com.openai.codex',
    saved = ''
  } = typeof opts === 'string' ? { platform: opts, bundleId: legacyBundleId } : (opts || {})
  if (platform !== 'darwin') return Promise.reject(new Error('desktop-auto-unsupported'))
  const python = findPython('darwin')
  if (!python) return Promise.reject(new Error('python-missing'))
  const args = ['-I', '-B', macHelper, '--desktop-auto', cwd, prompt, bundleId]
  if (saved) args.push(saved)
  return spawnChecked(python, args, 'desktop-auto-failed')
}

export async function launchDesktopHandoff(turn, brief, saved, options = {},
    { copy = copyToClipboard, notify = notifyDesktop, automate = automateCodexDesktop, separate = openTerminal, settleMs } = {}) {
  const project = path.basename(brief.cwd) || brief.cwd
  const prompt = promptFor(brief.source, saved)
  if (options.desktopMode === 'cli') {
    if (options.current && !await options.current()) return 'session-changed'
    if (options.claimTab && !options.claimTab()) return 'duplicate'
    const cliTurn = normalizeDesktopCliTurn(turn)
    await separate(cliTurn, brief, saved, options.askBranch === true, { tabMode: 'same', terminalHint: '' })
    await notify('Pirten百轮守护', 'Codex Desktop 已达上限，已转终端自动接续',
      `已在终端自动启动 Codex CLI 继续任务（目录：${project}）`)
    return 'desktop-cli-tab'
  }
  const lockDir = options.handoffRoot || (saved ? path.dirname(path.dirname(saved)) : '')
  const pauseAfter = Number.isFinite(settleMs) ? settleMs : (automate === automateCodexDesktop ? 600 : 0)
  return withDesktopGuiQueue(lockDir, async () => {
    if (options.current && !await options.current()) return 'session-changed'
    if (options.claimTab && !options.claimTab()) return 'duplicate'
    await copy(prompt)
    if (options.desktopMode === 'desktop-auto') {
      try {
        await automate(brief.cwd, prompt, { saved })
        if (pauseAfter > 0) await sleep(pauseAfter)
        await notify('Pirten百轮守护', '已在 Codex Desktop 自动新建会话并发送',
          `已在原项目目录新建会话并继续任务（目录：${project}）`)
        return 'desktop-auto'
      } catch (error) {
        const msg = error?.exitCode === 44
          ? `交接提示已填入输入框，但未确认自动发送（可能锁屏或窗口失焦），切回 Codex 点发送即可（目录：${project}）`
          : `请在原项目新建会话并按 ⌘V → 回车，或在系统设置›辅助功能允许 Magpie（目录：${project}）`
        await notify('Pirten百轮守护', '自动按键未确认或窗口切换，已退回剪贴板', msg)
        return 'desktop-auto-fallback-clipboard'
      }
    }
    await notify('Pirten百轮守护', 'Codex Desktop 已达上限，交接提示已复制',
      `请在 Codex Desktop 按 ⌘N 新建会话，再按 ⌘V 粘贴继续（目录：${project}）`)
    return 'desktop-clipboard'
  })
}

export async function launchHandoff(turn, brief, file, options = {}, same = switchTab, separate = openTerminal) {
  if (options.client === 'desktop') {
    return launchDesktopHandoff(turn, brief, file, options, { separate })
  }
  const askBranch = options.askBranch === true
  async function startTab(status, terminalHint = '') {
    if (options.claimTab && !options.claimTab()) return 'duplicate'
    const tabOpts = { tabMode: options.tabMode, terminalHint: terminalHint || options.terminalHint || '' }
    if (separate === openTerminal || separate.length >= 5) await separate(turn, brief, file, askBranch, tabOpts)
    else await separate(turn, brief, file, askBranch)
    return status
  }
  if (options.tabMode !== 'new') {
    const raw = await same(turn, brief, file, askBranch, options.provider)
    const { code, terminalHint } = unpackSwitchResult(raw)
    if (terminalHint) options.terminalHint = terminalHint
    if (code === 0) return 'same-tab'
    // Only the helper can prove a live background source, before sending
    // any keys. Never launch on a single failed check or a partial switch.
    // launchPending decides what happens after the retries run out.
    if (code === 28) {
      if (!options.backgroundCurrent || !await options.backgroundCurrent()) return 'session-changed'
      return startTab('background-tab', terminalHint)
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
// exclusive launch.lock across retries. No second attempt after /new or new-tab.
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
  const tabOpts = { tabMode: options.tabMode, terminalHint: options.terminalHint || '' }
  if (separate === openTerminal || separate.length >= 5) await separate(turn, brief, saved, options.askBranch === true, tabOpts)
  else await separate(turn, brief, saved, options.askBranch === true)
  return 'background-tab'
}

export async function transfer(home, request, launch = launchPending, resolveClient = detectRuntimeClient) {
  const file = await findRollout(home, request.id)
  if (!file) return 'missing'
  const result = await readHandoff(home, file, request)
  if (!result) return 'skipped'
  const { turn, brief } = result
  const client = await resolveClient(home, brief.source, result.client)
  if (client === 'desktop' && (!request.desktopMode || request.desktopMode === 'off')) return 'skipped'
  let { version } = result
  if (!(await stat(brief.cwd)).isDirectory()) return 'missing-directory'
  const folder = path.join(home, 'pirten-handoff', brief.source)
  await mkdir(folder, { recursive: true, mode: 0o700 })
  const saved = path.join(folder, 'brief.json')
  const lock = path.join(folder, 'launch.lock')
  const owner = String(process.pid)
  async function release() {
    // cleanupReadBrief may already have replaced the PID with the receipt
    // for a reader that took over while this attempt was waiting.
    if (await readFile(lock, 'utf8') !== owner) return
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
    async function saveBrief() {
      brief.sourceBytes = version.size
      await writeFile(saved, JSON.stringify(brief, null, 2), { mode: 0o600 })
    }
    await saveBrief()
    async function refresh() {
      if (request.active && !request.active()) return false
      const latest = await readHandoff(home, file, request)
      if (!latest || latest.version.size <= version.size || latest.turn.turn_id !== turn.turn_id ||
          latest.brief.stoppedAt !== brief.stoppedAt || await readFile(lock, 'utf8') !== owner) return false
      version = latest.version
      brief.lastCommand = latest.brief.lastCommand
      await saveBrief()
      const info = await stat(file)
      return info.size === version.size && info.mtimeMs === version.mtimeMs &&
        (!request.active || request.active())
    }
    async function current() {
      const info = await stat(file)
      if (info.size > version.size) return refresh()
      return info.size === version.size && info.mtimeMs === version.mtimeMs &&
        (!request.active || request.active())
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
    const status = await launch(turn, brief, saved, {
      provider: request.provider,
      tabMode: request.tabMode,
      askBranch: request.askBranch === true,
      desktopMode: request.desktopMode,
      handoffRoot: path.join(home, 'pirten-handoff'),
      client,
      current, refresh, backgroundCurrent, claimTab
    })
    const helperFailure = typeof status === 'string' && /^(?:terminal-io-|helper-)/.test(status)
    if (status === 'busy' || helperFailure || [...switchFailures.values()].includes(status)) {
      await release()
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
      const { code } = unpackSwitchResult(await resume(original.turn, brief, saved, pending.askBranch === true, pending.provider, raw))
      results.push([id.slice(0, 8), code === 0 ? 'same-tab-recovered' : switchFailures.get(code) || 'recovery-stopped'])
    } catch (error) {
      if (error.code !== 'ENOENT') results.push([id.slice(0, 8), 'recovery-stopped'])
    }
  }
  return results
}
