// Prepare the continuation thread through the local Codex app server. Nothing
// here calls a model: the handoff waits in the new thread's queue until a Codex
// window the user can see opens that thread.
import { execFile, spawn } from 'node:child_process'
import { createReadStream, existsSync } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { createInterface } from 'node:readline'
import path from 'node:path'
import { promisify } from 'node:util'
import { branchPrompt, findRollout, handoffTag, surfaceFile, userText } from './handoff.mjs'

const run = promisify(execFile)
const threadId = /^[a-f0-9]{8}-[a-f0-9]{4}-7[a-f0-9]{3}-[a-f0-9]{4}-[a-f0-9]{12}$/
const sandboxTypes = {'danger-full-access': 'dangerFullAccess', 'workspace-write': 'workspaceWrite', 'read-only': 'readOnly'}
const permissionProfiles = {'danger-full-access': ':danger-full-access', 'workspace-write': ':workspace', 'read-only': ':read-only'}
export const marker = '本会话由 Pirten百轮守护 自动建立，用于接续上一个会话。'

export function appServer(codex, env, timeout = 60_000) {
  const child = spawn(codex[0], [...codex.slice(1), 'app-server', '--stdio'],
    {env, windowsHide: true, shell: false, stdio: ['pipe', 'pipe', 'ignore']})
  const waiting = new Map()
  let sequence = 0, failed
  const exited = new Promise(resolve => { child.once('exit', resolve); child.once('error', resolve) })
  function fail(error) {
    failed ??= error
    for (const call of waiting.values()) call.reject(failed)
    waiting.clear()
  }
  child.on('error', () => fail(new Error('app-server-missing')))
  child.on('close', () => fail(new Error('app-server-closed')))
  child.stdin.on('error', () => fail(new Error('app-server-closed')))
  const send = message => child.stdin.write(JSON.stringify(message) + '\n')
  createInterface({input: child.stdout}).on('line', line => {
    let message
    try { message = JSON.parse(line) } catch { return }
    // Setup calls never need an approval. Refuse anything the server asks.
    if (message.method) {
      if (message.id !== undefined) send({id: message.id, error: {code: -32601, message: 'unsupported'}})
      return
    }
    const call = waiting.get(message.id)
    if (!call) return
    waiting.delete(message.id)
    if (message.error) call.reject(new Error('app-server-refused'))
    else call.resolve(message.result)
  })
  return {
    notify: (method, params) => send({method, params}),
    call(method, params) {
      if (failed) return Promise.reject(failed)
      const id = ++sequence
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => { waiting.delete(id); reject(new Error('app-server-timeout')) }, timeout)
        waiting.set(id, {
          resolve: value => { clearTimeout(timer); resolve(value) },
          reject: error => { clearTimeout(timer); reject(error) }
        })
        send({id, method, params})
      })
    },
    // The writer lock is released when the process exits, so wait for it.
    async close() {
      if (child.exitCode !== null) return
      const timer = setTimeout(() => child.kill(), 10_000)
      child.stdin.end()
      await exited
      clearTimeout(timer)
    }
  }
}

export async function withServer(codex, env, work) {
  const server = appServer(codex, env)
  try {
    // The name stays our own: it is recorded as the thread's originator.
    await server.call('initialize', {clientInfo: {name: 'pirten_guard', title: 'Pirten百轮守护', version: '1'},
      capabilities: {experimentalApi: true, requestAttestation: false}})
    server.notify('initialized', {})
    return await work(server)
  } finally {
    await server.close()
  }
}

// Copy the stopped turn's settings, never wider ones.
export async function prepareSuccessor(codex, home, {turn, cwd, prompt, source, desktop}, open = withServer) {
  const sandbox = turn.sandbox_policy?.type
  if (!codex || !sandboxTypes[sandbox]) throw new Error('app-server-profile')
  const modelProvider = desktop?.modelProvider ?? 'magpie'
  // The recorded originator must be ours, not one inherited from another client.
  const env = {...process.env, CODEX_HOME: home}
  delete env.CODEX_INTERNAL_ORIGINATOR_OVERRIDE
  const thread = await open(codex, env, async server => {
    const started = await server.call('thread/start', {cwd, model: turn.model, modelProvider,
      ...(desktop ? {allowProviderModelFallback:false,projectId:desktop.projectId} : {}),
      approvalPolicy: turn.approval_policy, sandbox, threadSource: 'user',
      ...(turn.effort ? {config: {model_reasoning_effort: turn.effort}} : {})})
    if (!threadId.test(started?.thread?.id) || started.thread.id===source || started.model !== turn.model || started.modelProvider !== modelProvider ||
        (desktop && (started.cwd!==cwd || started.thread.cwd!==cwd || started.thread.threadSource!=='user' ||
          (started.thread.projectId??null)!==(desktop.projectId??null) || (turn.effort && started.reasoningEffort!==turn.effort))) ||
        started.sandbox?.type !== sandboxTypes[sandbox] || started.thread.source !== 'vscode' ||
        started.thread.originator !== 'pirten_guard' ||
        (typeof turn.approval_policy === 'string' && started.approvalPolicy !== turn.approval_policy)) {
      throw new Error('app-server-profile')
    }
    // thread/start alone writes nothing to disk. One short developer note does,
    // and keeps the settings above for whoever resumes the thread.
    await server.call('thread/inject_items', {threadId: started.thread.id, items: [
      {type: 'message', role: 'developer', content: [{type: 'input_text', text: marker}]}]})
    // A client that resumes without naming a sandbox (the desktop app does) falls
    // back to its own default, which can be wider. A permission profile persists.
    await server.call('thread/settings/update', {threadId: started.thread.id,
      permissions: permissionProfiles[sandbox], approvalPolicy: turn.approval_policy, model: turn.model,
      ...(turn.effort ? {effort: turn.effort} : {})})
    if (desktop) await server.call('thread/name/set', {threadId:started.thread.id,
      name:'Pirten 接续 · '+(path.basename(cwd)||'Codex').slice(0,70)+' · '+source.slice(-6)})
    return started.thread.id
  })
  // A second process adds the handoff. A server that has the thread loaded
  // would run it at once, before any window shows it.
  await open(codex, env, async server => {
    const add = (id,text) => server.call('thread/queue/add', {threadId:thread,clientUserMessageId:id,
      input:[{type:'text',text,text_elements:[]}]})
    if (desktop && !await desktop.current()) throw new Error('session-changed')
    if (desktop?.askBranch) await add('pirten-branch-'+source,branchPrompt)
    await add('pirten-'+source,prompt)
  })
  return thread
}

// True once the queued handoff has reached the thread's history.
export async function handoffStarted(home, thread, source) {
  let file
  try { file = await findRollout(home, thread, 'desktop') } catch (error) {
    if (error.code === 'ENOENT') return false
    throw error
  }
  if (!file) return false
  const lines = createInterface({input: createReadStream(file), crlfDelay: Infinity})
  for await (const line of lines) {
    let record
    try { record = JSON.parse(line) } catch { continue }
    const item = record.payload
    if (record.type === 'response_item' && item.type === 'message' && item.role === 'user' &&
        userText(item).match(handoffTag)?.[1] === source) return true
  }
  return false
}

// One prepared thread per stopped turn. A retry after a restart reuses it, and
// a thread that already received the handoff is never replaced.
export async function successorFor(home, {turn, brief, prompt, surface}, codex, prepare = prepareSuccessor) {
  const saved = path.join(home, 'pirten-handoff', brief.source, 'successor.json')
  try {
    const prior = JSON.parse(await readFile(saved, 'utf8'))
    if (prior.turn === turn.turn_id && threadId.test(prior.thread)) {
      return {thread: prior.thread, started: await handoffStarted(home, prior.thread, brief.source)}
    }
  } catch (error) {
    if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error
  }
  const thread = await prepare(codex, home, {turn, cwd: brief.cwd, prompt, source: brief.source})
  await mkdir(path.dirname(surfaceFile(home, thread)), {recursive: true, mode: 0o700})
  await writeFile(surfaceFile(home, thread), JSON.stringify({surface, source: brief.source}), {mode: 0o600})
  await writeFile(saved, JSON.stringify({thread, turn: turn.turn_id}), {mode: 0o600})
  return {thread, started: false}
}

// The desktop app registers codex://. Only a checked thread id reaches the URL,
// and it is passed as one argument without a shell.
export function openDesktopThread(thread, start = spawn) {
  if (!threadId.test(thread)) throw new Error('bad-thread')
  const handler = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'rundll32.exe')
  return new Promise((resolve, reject) => {
    const child = start(handler, ['url.dll,FileProtocolHandler', 'codex://threads/' + thread],
      {shell: false, windowsHide: true, stdio: 'ignore'})
    child.once('error', reject)
    child.once('exit', () => resolve())
  })
}

// Desktop-only installs have no codex on PATH. Use the copy inside the app.
export async function findDesktopCodex(query = run) {
  const powershell = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  try {
    const {stdout} = await query(powershell, ['-NoProfile', '-NonInteractive', '-Command',
      '(Get-AppxPackage -Name OpenAI.Codex).InstallLocation'], {windowsHide: true, timeout: 15_000, encoding: 'utf8'})
    const bundled = path.join(stdout.trim().split(/\r?\n/)[0], 'app', 'resources', 'codex.exe')
    if (path.isAbsolute(bundled) && existsSync(bundled)) return [bundled]
  } catch {
    // No desktop app, or PowerShell is unavailable.
  }
}
