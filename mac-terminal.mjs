import { accessSync, constants, existsSync, readdirSync } from 'node:fs'
import { chmod, writeFile } from 'node:fs/promises'
import { spawn } from 'node:child_process'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { branchPrompt, briefPrompt, isModelRoute, sessionId } from './handoff.mjs'

const macHelper = fileURLToPath(new URL('./same_tab_macos.py', import.meta.url))

function isExecutable(file) {
  if (!file) return false
  try {
    accessSync(file, constants.X_OK)
    return true
  } catch {
    return false
  }
}

export function findPython(search = process.env.PATH || '') {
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

function helperArgs(turn, brief, file, askBranch) {
  const args = ['-I', '-B', macHelper, file, turn.model, briefPrompt(brief, file).replace(/[\r\n]+/g, ' ')]
  if (askBranch) args.push(branchPrompt)
  return args
}

function codexArgs(turn, brief, file, codex, { includePrompt = true } = {}) {
  const { cwd } = brief
  const sandbox = validateLaunchProfile(turn, brief)
  const args = [...codex, '-C', cwd, '-m', turn.model, '-c', 'model_provider=magpie']
  // Keep CLI defaults for unrestricted sessions. Never elevate a more restricted session.
  if (sandbox !== 'danger-full-access') args.push('-s', sandbox)
  if (turn.approval_policy === 'on-request') args.push('-a', 'on-request')
  if (/^[a-z-]+$/.test(turn.effort || '')) args.push('-c', 'model_reasoning_effort=' + turn.effort)
  if (includePrompt) args.push(briefPrompt(brief, file).replace(/[\r\n]+/g, ' '))
  if (args.some(arg => /[\r\n\0]/.test(arg))) throw new Error('unsupported-path')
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
  '/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex',
  '/Applications/Codex.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex',
  '/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex',
  '/Applications/Codex.app/Contents/Resources/codex-cli/bin/codex',
  '/Applications/Codex.app/Contents/Resources/codex'
]

export function findCodex(search = process.env.PATH || '') {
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
    { askBranch = false, wrapPty = false, python = findPython() } = {}) {
  if (askBranch && !python) throw new Error('python-missing')
  const baseCodex = codexArgs(turn, brief, file, codex, { includePrompt: askBranch !== true })
  if (askBranch) {
    return [python, ...helperArgs(turn, brief, file, true), ...baseCodex]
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
  const codex = findCodex()
  if (!codex) throw new Error('cli-missing')
  const python = findPython()
  // Wrap fallback tabs in our stdlib PTY guard so the next
  // 100-turn limit in that tab can stay in the same tab via /new.
  const wrapPty = Boolean(python)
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
  return openLauncher(brief.cwd, file, argv)
}

export async function openMacResume(command, cwd, thread, file) {
  if (!sessionId.test(thread) || !command?.length || !path.isAbsolute(cwd) ||
      [cwd, ...command].some(value => /[\r\n\0]/.test(value))) return false
  await openLauncher(cwd, file, [...command, 'resume', thread])
  return true
}

async function openLauncher(cwd, file, argv) {
  // Uses LaunchServices (`open -a Terminal`) so zero AppleScript or Accessibility
  // permissions are required and UTF-8 / quotes in cwd or prompt are never mangled.
  const launcher = path.join(path.dirname(file), 'launch.command')
  const codexHome = path.resolve(path.dirname(file), '../..')
  const extraPath = ['/opt/homebrew/bin', '/usr/local/bin', path.join(os.homedir(), '.local', 'bin')].join(':')
  const script = [
    '#!/bin/sh',
    'rm -f -- "$0"',
    `export PATH=${shellQuote(extraPath)}:"$PATH"`,
    `export CODEX_HOME=${shellQuote(codexHome)}`,
    "printf '\\033]0;Pirten百轮守护\\007'",
    `cd -- ${shellQuote(cwd)} || exit 1`,
    `exec ${argv.map(shellQuote).join(' ')}`
  ].join('\n') + '\n'
  await writeFile(launcher, script, { mode: 0o700, flag: 'wx' })
  await chmod(launcher, 0o700)
  await spawnChecked('/usr/bin/open', ['-a', 'Terminal', launcher])
}

export function switchMacTab(turn, brief, saved, askBranch, provider, resume = '') {
  const python = findPython()
  if (!python) return Promise.resolve({ code: 26, terminalHint: '' })
  const args = helperArgs(turn, brief, saved, askBranch)
  return new Promise((resolve, reject) => {
    const child = spawn(python, args, {
      stdio: ['ignore', 'ignore', 'pipe'],
      windowsHide: true,
      shell: false,
      env: {
        ...process.env,
        PIRTEN_GUARD_PROVIDER: provider || '',
        PIRTEN_GUARD_RESUME: resume,
        PIRTEN_GUARD_UNSENT: path.join(path.dirname(saved), 'launch.unsent')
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
      resolve({code, diagnostic, terminalHint})
    })
  })
}
