// Prepare the continuation thread through the local Codex app server. Nothing
// here calls a model: the handoff waits in the new thread's queue until a Codex
// window the user can see opens that thread.
import { execFile, spawn } from 'node:child_process'
import { createReadStream, existsSync } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { createInterface } from 'node:readline'
import path from 'node:path'
import { isDeepStrictEqual as equal, promisify } from 'node:util'
import { findRollout, handoffTag, surfaceFile, userText } from './handoff.mjs'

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

async function withServer(codex, env, work) {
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

function profileError() {
  throw new Error('app-server-profile')
}

function sandboxFor(policy) {
  const type = sandboxTypes[policy?.type]
  if (!Object.hasOwn(sandboxTypes, policy?.type)) profileError()
  const result = {type}
  if (type !== 'dangerFullAccess') result.networkAccess = policy.network_access ?? false
  if (type === 'workspaceWrite') {
    result.writableRoots = policy.writable_roots ?? []
    result.excludeTmpdirEnvVar = policy.exclude_tmpdir_env_var ?? false
    result.excludeSlashTmp = policy.exclude_slash_tmp ?? false
  }
  return result
}

function threadOptions(turn, cwd) {
  const prior = turn.applied || {}
  const policy = sandboxFor(turn.sandbox_policy)
  const model = turn.model
  if (!model || !turn.approval_policy || (prior.model && prior.model !== model) ||
      (prior.model_provider_id && prior.model_provider_id !== 'magpie') ||
      (prior.cwd && prior.cwd !== cwd) || (prior.approval_policy && !equal(prior.approval_policy, turn.approval_policy)) ||
      (prior.permission_profile && turn.permission_profile && !equal(prior.permission_profile, turn.permission_profile))) profileError()
  if (prior.reasoning_effort && turn.effort && prior.reasoning_effort !== turn.effort) profileError()
  const effort = turn.effort ?? prior.reasoning_effort
  const serviceTier = turn.service_tier ?? prior.service_tier ?? null
  const approvalsReviewer = turn.approvals_reviewer ?? prior.approvals_reviewer
  const disabledPluginIds = turn.disabled_plugin_ids ?? prior.disabled_plugin_ids ?? []
  const common = {model, approvalPolicy: turn.approval_policy, approvalsReviewer, serviceTier}
  const profile = prior.active_permission_profile?.id
  const config = {}
  if (effort) config.model_reasoning_effort = effort
  if (turn.summary) config.model_reasoning_summary = turn.summary
  if (policy.type === 'workspaceWrite' && !profile) {
    config.sandbox_workspace_write = {
      network_access: policy.networkAccess, writable_roots: policy.writableRoots,
      exclude_tmpdir_env_var: policy.excludeTmpdirEnvVar, exclude_slash_tmp: policy.excludeSlashTmp
    }
  }
  const start = {...common, cwd, modelProvider: 'magpie', allowProviderModelFallback: false,
    runtimeWorkspaceRoots: prior.runtime_workspace_roots, threadSource: 'user', config,
    ...(profile ? {permissions: profile} : {sandbox: turn.sandbox_policy.type})}
  // A generic :workspace profile drops custom roots and both temporary-directory exclusions.
  const standard = equal(policy, sandboxFor({type: turn.sandbox_policy.type}))
  const permissions = profile || (standard && permissionProfiles[turn.sandbox_policy.type])
  const update = {...common, disabledPluginIds, effort, summary: turn.summary,
    personality: turn.personality ?? prior.personality, collaborationMode: prior.collaboration_mode,
    ...(permissions ? {permissions} : {sandboxPolicy: policy})}
  return {start, update, policy}
}

function checkThread(response, options, id) {
  const {start, update, policy} = options
  if (!threadId.test(id) || response?.thread?.id !== id || response.thread.source !== 'vscode' ||
      response.thread.originator !== 'pirten_guard' || response.modelProvider !== start.modelProvider ||
      response.cwd !== start.cwd || response.model !== start.model || !equal(response.sandbox, policy) ||
      !equal(response.approvalPolicy, start.approvalPolicy) ||
      (start.approvalsReviewer && response.approvalsReviewer !== start.approvalsReviewer) ||
      (start.runtimeWorkspaceRoots && !equal(response.runtimeWorkspaceRoots, start.runtimeWorkspaceRoots)) ||
      (update.effort && response.reasoningEffort !== update.effort)) profileError()
}

// Read the settings persisted by Codex itself. Some versions report serviceTier=null
// over RPC even when the thread has an explicit priority tier in its rollout.
async function checkPersisted(home, thread, turn, update) {
  const file = await findRollout(home, thread)
  if (!file) profileError()
  let applied, context
  for await (const line of createInterface({input: createReadStream(file), crlfDelay: Infinity})) {
    if (!line.trim()) continue
    const {type, payload} = JSON.parse(line)
    if (type === 'turn_context') context = payload
    if (type === 'event_msg' && payload.type === 'thread_settings_applied' && payload.thread_id === thread) {
      applied = payload.thread_settings
    }
    if ((type === 'event_msg' && payload.type === 'task_started') ||
        (type === 'response_item' && payload.role === 'user' && userText(payload))) profileError()
  }
  const expected = turn.permission_profile ?? turn.applied?.permission_profile
  if (!applied || (expected && !equal(applied.permission_profile, expected)) ||
      (turn.file_system_sandbox_policy && !equal(context?.file_system_sandbox_policy, turn.file_system_sandbox_policy)) ||
      applied.model !== turn.model || applied.model_provider_id !== 'magpie' ||
      (turn.applied?.runtime_workspace_roots && !equal(applied.runtime_workspace_roots, turn.applied.runtime_workspace_roots)) ||
      !equal(applied.approval_policy, update.approvalPolicy) ||
      (update.approvalsReviewer && applied.approvals_reviewer !== update.approvalsReviewer) ||
      (applied.service_tier ?? null) !== update.serviceTier ||
      (applied.reasoning_effort ?? null) !== (update.effort ?? null) ||
      (update.summary && (applied.reasoning_summary ?? context?.summary) !== update.summary) ||
      (update.personality && (applied.personality ?? context?.personality) !== update.personality) ||
      !equal(applied.disabled_plugin_ids ?? [], update.disabledPluginIds) ||
      (update.collaborationMode && !equal(applied.collaboration_mode, update.collaborationMode))) profileError()
}

function environment(home) {
  const env = {...process.env, CODEX_HOME: home}
  delete env.CODEX_INTERNAL_ORIGINATOR_OVERRIDE
  return env
}

async function verifyEmptyThread(codex, home, thread, turn, options, open) {
  // Cold resume, with no settings overrides and no queued input, exposes defaults
  // that would otherwise silently replace the original policy on desktop.
  const resumed = await open(codex, environment(home), server =>
    server.call('thread/resume', {threadId: thread, excludeTurns: true}))
  checkThread(resumed, options, thread)
  if (!equal(resumed.disabledPluginIds ?? [], options.update.disabledPluginIds) ||
      (options.update.permissions && resumed.activePermissionProfile?.id !== options.update.permissions) ||
      (resumed.serviceTier && resumed.serviceTier !== options.update.serviceTier)) profileError()
  await checkPersisted(home, thread, turn, options.update)
}

export async function prepareSuccessor(codex, home, {turn, cwd}, open = withServer) {
  if (!codex) throw new Error('app-server-missing')
  const options = threadOptions(turn, cwd)
  const thread = await open(codex, environment(home), async server => {
    const started = await server.call('thread/start', options.start)
    const threadId = started?.thread?.id
    checkThread(started, options, threadId)
    await server.call('thread/inject_items', {threadId, items: [
      {type: 'message', role: 'developer', content: [{type: 'input_text', text: marker}]}]})
    await server.call('thread/settings/update', {threadId, ...options.update})
    return threadId
  })
  await verifyEmptyThread(codex, home, thread, turn, options, open)
  return thread
}

// List/delete works on an unloaded thread. Resuming a queued thread to inspect
// it would itself trigger delivery. Never remove a user's own queued messages.
export async function withdrawHandoff(codex, home, thread, source, open = withServer) {
  const clientId = 'pirten-' + source
  return open(codex, environment(home), async server => {
    let cursor
    const matches = []
    let foreign = false
    do {
      const page = await server.call('thread/queue/list', {threadId: thread, cursor})
      for (const entry of page.data) {
        if (entry.clientUserMessageId === clientId && entry.input?.[0]?.text?.match(handoffTag)?.[1] === source) {
          matches.push(entry.id)
        } else foreign = true
      }
      cursor = page.nextCursor
    } while (cursor)
    for (const queuedSubmissionId of matches) {
      await server.call('thread/queue/delete', {threadId: thread, queuedSubmissionId})
    }
    return !foreign
  })
}

// True once the queued handoff has reached the thread's history.
export async function handoffStarted(home, thread, source) {
  let file
  try { file = await findRollout(home, thread) } catch (error) {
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

// Keep the thread identity before adding input, so a cancelled or interrupted
// preparation can always be reconciled without creating a second task.
export async function successorFor(home, {turn, brief, prompt, surface, current}, codex, open = withServer) {
  const source = brief.source
  const saved = path.join(home, 'pirten-handoff', source, 'successor.json')
  let prior
  try {
    prior = JSON.parse(await readFile(saved, 'utf8'))
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
  if (!codex) throw new Error('app-server-missing')
  let thread
  if (prior && threadId.test(prior.thread)) {
    if (await handoffStarted(home, prior.thread, source)) return {thread: prior.thread, started: true}
    const empty = await withdrawHandoff(codex, home, prior.thread, source, open)
    if (prior.turn === turn.turn_id) {
      if (!empty) throw new Error('session-changed')
      thread = prior.thread
      await verifyEmptyThread(codex, home, thread, turn, threadOptions(turn, brief.cwd), open)
    }
  }
  if (!thread) {
    thread = await prepareSuccessor(codex, home, {turn, cwd: brief.cwd}, open)
    await mkdir(path.dirname(surfaceFile(home, thread)), {recursive: true, mode: 0o700})
    await writeFile(surfaceFile(home, thread), JSON.stringify({surface, source}), {mode: 0o600})
    await writeFile(saved, JSON.stringify({thread, turn: turn.turn_id}), {mode: 0o600})
  }
  const cancel = async () => {
    if (await handoffStarted(home, thread, source)) return
    try {
      await withdrawHandoff(codex, home, thread, source, open)
    } catch {
      // Listing again after a lost response is safe even if deletion succeeded.
      await withdrawHandoff(codex, home, thread, source, open)
    }
  }
  try {
    await open(codex, environment(home), async server => {
      const pending = await server.call('thread/queue/list', {threadId: thread})
      if (pending.data.length || (current && !await current())) throw new Error('session-changed')
      await server.call('thread/queue/add', {threadId: thread, clientUserMessageId: 'pirten-' + source,
        input: [{type: 'text', text: prompt, text_elements: []}]})
    })
  } catch (error) {
    await cancel()
    throw error
  }
  return {thread, started: false, cancel}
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
