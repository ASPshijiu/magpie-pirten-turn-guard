// Continue subagents that a supplier rejected. Codex accepts no input for a
// subagent thread, so one visible message is queued on the root conversation,
// or on the thread that continued it, and that agent starts new subagents.
// Nothing is typed and no model is called here.
import { createReadStream } from 'node:fs'
import { mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises'
import { createInterface } from 'node:readline'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { childNotice, findRollout, isLocalCodexUsage, isModelRoute, threadSurface, unsafeFailure, userText } from './handoff.mjs'
import { appServer, handoffStarted, openDesktopThread } from './successor.mjs'
import { notifyHostParent } from './codexhost.mjs'
import { notifyBelayParent } from './belay.mjs'

const threadId = /^[a-f0-9]{8}-[a-f0-9]{4}-7[a-f0-9]{3}-[a-f0-9]{4}-[a-f0-9]{12}$/i
const reviewPrompt = /^review [0-9a-f]{40}(?:[0-9a-f]{24})?，仓库「/
const folder = home => path.join(home, 'pirten-handoff', 'children')
const recordFile = (home, child) => path.join(folder(home), child + '.json')
const briefFile = (home, child) => path.join(folder(home), child + '.brief.json')
// Waiting sends nothing, so a long parent turn or a slow continuation is fine.
const patience = 30 * 60_000

export function childCandidate(row, now, provider, maxAge = 60_000, includeGuard = false, mac) {
  if (mac && unsafeFailure([row?.err,row?.err_type,row?.err_code].join(' '))) return
  if (!provider || row?.kind !== 'collab_spawn' || row.err_type === 'agent_canceled' ||
      !isLocalCodexUsage(row,mac?.target ?? {includeGuard},mac?.desktop && includeGuard) || row.provider !== provider || row.status !== 400 ||
      row.upstream_status !== 400 || !['/v1/responses', ...(mac ? ['/backend-api/codex/responses'] : [])].includes((row.ep || '').split(' → ')[0])) return
  const model = row.req || (row.model && provider + '/' + row.model)
  if (!isModelRoute(model) && !(mac?.desktop && typeof model==='string' && /^[\w.-]+$/.test(model))) return
  const startedAt = Date.parse(row.t)
  const ended = startedAt + Number(row.ms)
  if (!Number.isFinite(ended) || ended < startedAt || Math.abs(now - ended) > maxAge) return
  // The usage row only names the root conversation, not the subagent thread.
  return {id: row.session, provider, model, startedAt, ended, child: true,
    ...(mac ? {target:mac.target,desktopOnly:!isModelRoute(model) || row.agent==='pirten_guard'} : {})}
}

function clip(text, max) {
  if (text.length <= max) return text
  let head = max / 2, tail = text.length - max / 2
  if (/[\uD800-\uDBFF]/.test(text[head - 1])) head--
  if (/[\uDC00-\uDFFF]/.test(text[tail])) tail++
  return text.slice(0, head) + '\n…中间内容已省略…\n' + text.slice(tail)
}

// One pass over a thread record, keeping only what the decisions need.
async function scan(file) {
  const seen = {spawns: [], users: [], progress: [], files: new Set(), replies: 0}
  const lines = createInterface({input: createReadStream(file), crlfDelay: Infinity})
  for await (const line of lines) {
    let record
    try { record = JSON.parse(line) } catch { continue }
    const item = record.payload
    const at = Date.parse(record.timestamp)
    if (record.type === 'session_meta') seen.meta ??= item
    else if (record.type === 'turn_context') seen.turn = item
    else if (record.type === 'token_usage_record') seen.replies++
    else if (record.type === 'event_msg') {
      if (item.type === 'task_started') seen.running = item.turn_id
      if (item.type === 'turn_aborted') seen.running = seen.end = undefined
      if (item.type === 'task_complete') {
        seen.running = undefined
        seen.end = {at, error: Boolean(item.error),turn:item.turn_id,unsafe:unsafeFailure(item.error?.message)}
      }
      const done = item.type === 'item_completed' && item.item
      if (done?.type === 'CollabAgentToolCall' && done.tool === 'spawn_agent') {
        for (const child of done.receiver_thread_ids || []) seen.spawns.push(child)
      }
      if (done?.type === 'SubAgentActivity' && done.kind === 'started') seen.spawns.push(done.agent_thread_id)
      if (done?.type === 'FileChange' && done.status === 'completed') {
        for (const name of Object.keys(done.changes || {})) seen.files.add(name)
      }
      if (done?.type === 'CommandExecution' && Number.isInteger(done.exit_code)) {
        seen.lastCommand = {exitCode: done.exit_code, at: record.timestamp}
      }
    } else if (record.type === 'response_item') {
      // A multi-agent v2 child starts with a copy of its parent's history. Its
      // own work begins with the task sent to it, whose text is sealed.
      const own = seen.meta?.source?.subagent?.thread_spawn?.agent_path
      if (item.type === 'agent_message' && own && item.recipient === own) {
        seen.users = []
        seen.progress = []
        seen.sealed = true
      }
      if (item.type === 'message' && item.role === 'user') {
        const text = userText(item)
        if (text) seen.users.push({text, at})
      }
      if (item.type === 'message' && item.role === 'assistant') {
        const text = (item.content || []).map(part => part.text || '').join('\n').trim()
        if (text) seen.progress.push(clip(text, 2000))
      }
    }
  }
  return seen
}

async function open(home, id) {
  if (!threadId.test(id)) return
  const file = await findRollout(home,id,'desktop')
  if (file) return scan(file)
}

// Every subagent under this root whose last turn failed with the rejected request.
export async function failedChildren(home, request) {
  const found = [], queue = [{thread: request.id, depth: 0}], visited = new Set()
  while (queue.length) {
    const {thread, depth} = queue.shift()
    if (depth > 3 || visited.has(thread)) continue
    visited.add(thread)
    const seen = await open(home, thread)
    if (!seen) continue
    for (const child of seen.spawns) queue.push({thread: child, depth: depth + 1})
    if (!depth || seen.meta?.thread_source !== 'subagent' || seen.meta.id !== thread) continue
    if (!seen.end?.error || seen.running || Math.abs(seen.end.at - request.ended) > 10_000) continue
    if (request.target && (seen.end.unsafe || seen.end.turn!==seen.turn?.turn_id)) continue
    if (seen.turn?.model !== request.model && !(request.target && request.model===request.provider+'/'+seen.turn?.model)) continue
    // A rejected idle review is not an interrupted task.
    if (reviewPrompt.test(seen.users.at(-1)?.text || '')) continue
    const spawn = seen.meta.source?.subagent?.thread_spawn
    found.push({child: thread, root: request.id, parent: spawn?.parent_thread_id || request.id, depth,
      nickname: spawn?.agent_nickname || spawn?.agent_path || thread.slice(0, 8), role: spawn?.agent_role,
      spawnedAt: Date.parse(seen.meta.timestamp) || 0, stoppedAt: seen.end.at, replies: seen.replies,
      cwd: seen.turn?.cwd || seen.meta.cwd, model: seen.turn?.model,
      task: seen.sealed ? [] : seen.users.filter(user => !childNotice.test(user.text))
        .map(user => clip(user.text, 16000)).slice(-6),
      progress: seen.progress.slice(-12), files: [...seen.files].slice(0, 80), lastCommand: seen.lastCommand})
  }
  return found
}

async function records(home) {
  let names
  try { names = await readdir(folder(home)) } catch (error) {
    if (error.code === 'ENOENT') return []
    throw error
  }
  const found = []
  for (const name of names.filter(name => /^[a-f0-9-]{36}\.json$/i.test(name))) {
    try { found.push(JSON.parse(await readFile(path.join(folder(home), name), 'utf8'))) } catch { /* half written */ }
  }
  return found
}

const save = (home, record, options) =>
  writeFile(recordFile(home, record.child), JSON.stringify(record), {mode: 0o600, ...options})

function alive(owner) {
  if (!owner) return false
  try {
    process.kill(owner, 0)
    return true
  } catch (error) {
    return error.code !== 'ESRCH'
  }
}

// One message per failed subagent. A claim left by a failed attempt or a dead
// host is taken over.
async function claim(home, child, request) {
  const record = {child: child.child, root: child.root, parent: child.parent, nickname: child.nickname,
    provider: request.provider, model: request.model, startedAt: request.startedAt, ended: request.ended,
    stoppedAt: child.stoppedAt, spawnedAt: child.spawnedAt, replies: child.replies, owner: process.pid,
    status: 'pending'}
  try {
    await save(home, record, {flag: 'wx'})
    return record
  } catch (error) {
    if (error.code !== 'EEXIST') throw error
  }
  let prior
  try { prior = JSON.parse(await readFile(recordFile(home, child.child), 'utf8')) } catch { return }
  const attempts = prior.attempts || 1
  if (child.stoppedAt > prior.stoppedAt) {
    // Re-tasked and rejected again: at most one more message for this thread.
    const waiting = prior.status === 'pending'
    if (attempts >= 2 || (waiting && prior.owner !== process.pid && alive(prior.owner))) return
    record.attempts = attempts + (waiting ? 0 : 1)
  } else {
    if (prior.status !== 'pending' || alive(prior.owner)) return
    record.attempts = attempts
    record.attempt = prior.attempt
  }
  await save(home, record)
  return record
}

async function handoffFiles(home, thread, name) {
  let folders
  try { folders = await readdir(path.join(home, 'pirten-handoff')) } catch { return [] }
  const found = []
  for (const entry of folders.filter(entry => entry === thread || entry.startsWith(thread + '.'))) {
    const file = path.join(home, 'pirten-handoff', entry, name)
    try {
      found.push({body: JSON.parse(await readFile(file, 'utf8')), at: (await stat(file)).mtimeMs})
    } catch (error) {
      if (!['ENOENT', 'ENOTDIR'].includes(error.code) && !(error instanceof SyntaxError)) throw error
    }
  }
  return found
}

const createdAt = id => parseInt(id.replaceAll('-', '').slice(0, 12), 16)

// The thread that now holds the root's work: the root itself, or the thread its
// limit continuation created. `wait` means that continuation is not ready.
async function current(home, root, now) {
  let thread = root
  for (let hop = 0; hop < 6; hop++) {
    const seen = await open(home, thread)
    if (!seen) return {}
    if (!seen.end?.error) return {thread, seen}
    const next = (await handoffFiles(home, thread, 'successor.json'))
      .filter(entry => threadId.test(entry.body.thread) && !entry.body.cancelled &&
        createdAt(entry.body.thread) >= seen.end.at - 5000)
      .sort((a, b) => b.at - a.at)[0]
    if (next && await handoffStarted(home, next.body.thread, thread)) {
      thread = next.body.thread
      continue
    }
    const receipt=(await handoffFiles(home,thread,'launch.lock')).find(entry=>
      threadId.test(entry.body?.reader) && entry.at>=seen.end.at && /^[0-9a-f]{64}$/.test(entry.body.digest))
    if (receipt && await handoffStarted(home,receipt.body.reader,thread)) {
      thread=receipt.body.reader
      continue
    }
    // Never message a thread that is being continued: it would only fail again.
    const continuing = next || (await handoffFiles(home, thread, 'brief.json'))
      .some(entry => entry.at >= seen.end.at - 5000)
    // Another kind of failure starts no continuation. Give one a minute to show.
    return {thread, seen, wait: Boolean(continuing) || now() - seen.end.at < 60_000}
  }
  return {thread, wait: true}
}

export const childPrompt = list => '【Pirten 子代理接续】这些子代理被供应商拒绝后中断：' +
  list.map(item => '「' + item.nickname + '」见「' + item.file + '」').join('；') +
  '。仍需要的任务请派新的子代理完成，让它用 UTF-8 读取对应文件了解任务和进度；文件里没有任务原文时，按你掌握的原任务交代。' +
  '已经另派、已经做完或不再需要的直接说明，不要重做。保留已有修改，遵守原授权，避免重复提交、发送或部署。'

async function server(codex, home, work, start) {
  const env = {...process.env, CODEX_HOME: home}
  delete env.CODEX_INTERNAL_ORIGINATOR_OVERRIDE
  const app = start(codex, env)
  try {
    await app.call('initialize', {clientInfo: {name: 'pirten_guard', title: 'Pirten百轮守护', version: '1'},
      capabilities: {experimentalApi: true, requestAttestation: false}})
    app.notify('initialized', {})
    return await work(app)
  } finally {
    await app.close()
  }
}

async function queued(app, thread, clientId) {
  let cursor
  do {
    const page = await app.call('thread/queue/list', {threadId: thread, cursor})
    const entry = page.data.find(entry => entry.clientUserMessageId === clientId)
    if (entry) return entry.id
    cursor = page.nextCursor
  } while (cursor)
}

// `entries` maps each client message id to the thread whose queue holds it.
async function withdraw(home, codex, entries, start) {
  await server(codex, home, async app => {
    for (const [clientId, thread] of entries) {
      const id = await queued(app, thread, clientId)
      if (id) await app.call('thread/queue/delete', {threadId: thread, queuedSubmissionId: id})
    }
  }, start)
}

// A supplier pause or turning monitoring off cancels messages not yet run.
export async function withdrawSubagents(home, codex, keep = () => false, start = appServer) {
  const sent = new Map()
  for (const record of await records(home)) {
    if (keep(record.provider)) continue
    if (record.status === 'queued') sent.set(record.clientId, record.thread)
    if (record.status === 'pending' || record.status === 'queued') await save(home, {...record, status: 'cancelled'})
  }
  if (sent.size) await withdraw(home, await (typeof codex === 'function' ? codex() : codex), sent, start)
}

// Why this failure needs no message, or nothing when it should get one.
async function skip(home, record, root, all) {
  // The same subagent was given more work after it failed.
  const child = await open(home, record.child)
  if (child && (child.running || child.end?.at !== record.stoppedAt)) return 'parent-handled'
  // Bound a chain of replacements that keep failing until the user speaks again.
  const spoke = Math.max(0, ...root.users.filter(user => !childNotice.test(user.text)).map(user => user.at))
  const sent = all.filter(other => other.root === record.root && other.notified > spoke)
  if (!sent.some(other => record.spawnedAt > other.notified)) return
  if (record.replies < 3) return 'subagent-early-limit'
  if (new Set(sent.map(other => other.clientId)).size >= 3) return 'subagent-loop-guard'
}

const sending = new Map()

// Send one message for every failure of this root that is still waiting.
async function deliver(home, root, options) {
  const {codex, signal, pause, now, start, desktop, allowed} = options
  const mine = async () => (await records(home)).filter(record => record.root === root &&
    record.status === 'pending' && record.owner === process.pid)
  const close = async (list, status, extra) => {
    for (const record of list) await save(home, {...record, ...extra, status})
    return status
  }
  const deadline = now() + patience
  let target
  for (;;) {
    const waiting = await mine()
    if (!waiting.length) return 'in-notice'
    if (signal?.aborted || !await allowed()) return close(waiting, 'cancelled')
    target = await current(home, root, now)
    if (!target.thread) return close(waiting, 'missing')
    const parents = []
    for (const record of waiting) {
      if (record.parent !== root) parents.push(await open(home, record.parent))
    }
    // Let the turns that might still replace these subagents finish first.
    if (!target.wait && !target.seen.running && !parents.some(parent => parent?.running)) break
    if (now() >= deadline) {
      // Still wanted: give the claim up and come back later.
      for (const record of waiting) await save(home, {...record, owner: 0})
      return 'subagent-waiting'
    }
    await pause(3000)
  }
  const top = await open(home, root)
  const all = await records(home)
  const list = []
  for (const record of await mine()) {
    const reason = await skip(home, record, top, all)
    if (reason) await close([record], reason)
    else list.push({...record, file: briefFile(home, record.child)})
  }
  // A lost reply must not send the same failure twice.
  for (const record of [...list]) {
    if (!record.attempt) continue
    const history = await open(home, record.attempt.thread)
    if (!history?.users.some(user => childNotice.test(user.text) && user.text.includes(record.child))) continue
    await close([{...record, file: undefined}], 'delivered', record.attempt)
    list.splice(list.indexOf(record), 1)
  }
  if (!list.length) return 'handled'
  const {meta,turn,end}=target.seen
  let surface=await threadSurface(home,meta,target.thread,!!options.mac)
  const changed = seen => !seen || seen.running || !seen.end || seen.end.error || seen.end.turn!==end?.turn ||
    seen.turn?.turn_id!==turn?.turn_id || seen.users.some(user=>user.at>seen.end.at)
  if (options.mac) {
    if (meta?.id!==target.thread || meta.source!=='vscode' || meta.thread_source && meta.thread_source!=='user' ||
        !['openai','magpie'].includes(meta.model_provider) || changed(target.seen) || !turn?.turn_id || end.turn!==turn.turn_id ||
        typeof meta.cwd!=='string' || !path.isAbsolute(meta.cwd) || turn.cwd!==meta.cwd || turn.approval_policy!=='never' ||
        turn.sandbox_policy?.type!=='danger-full-access') return close(list,'parent-changed')
    if (meta.originator==='belay' && options.mac.belay && options.target==='belay') surface='belay'
    if (meta.originator==='codexhost_identity_reader' && options.target==='codexhost' && !options.desktopOnly) surface='codexhost'
    if (surface==='desktop' && (!options.mac.desktop || options.target!=='codexhost')) surface=undefined
    if (!['desktop','codexhost','belay'].includes(surface)) return close(list,'unsupported-surface')
  }
  if (!surface) return close(list, 'unsupported-surface')
  const clientId = 'pirten-child-' + list[0].child
  const attempt = {thread: target.thread, clientId, notified: now()}
  if (surface==='belay' || surface==='codexhost') {
    if (!await allowed() || signal?.aborted) return close(list,'cancelled')
    // 原生客户端直接接收消息，先记下发送意图。丢失响应时不能猜测未送达。
    const clean=list.map(record=>({...record,file:undefined}))
    await close(clean,'sending',attempt)
    const current=async()=>{
      const latest=await open(home,target.thread)
      return !signal?.aborted && await allowed() && !changed(latest)
    }
    let sent=false
    try {
      sent=surface==='belay' ? await notifyBelayParent(target.thread,turn,childPrompt(list),current,options.belayConnect) :
        await notifyHostParent(home,target.thread,turn,childPrompt(list),current,options.connect,options.run)
    } catch { /* 不能确认是否送达，保留记录防止重发。 */ }
    await close(clean,sent?'delivered':'unconfirmed',attempt)
    return sent?'subagent-resumed':'subagent-unconfirmed'
  }
  try {
    if (!codex) throw new Error('app-server-missing')
    const skipped=await server(codex, home, async app => {
      for (const record of [...list]) {
        if (!record.attempt || !await queued(app, record.attempt.thread, record.attempt.clientId)) continue
        await close([{...record, file: undefined}], 'queued', record.attempt)
        list.splice(list.indexOf(record), 1)
      }
      if (!list.length || await queued(app, target.thread, clientId)) return
      if (options.mac) {
        const threadId=target.thread
        const queue=await app.call('thread/queue/list',{threadId,limit:1})
        if (queue.data?.length!==0 || queue.nextCursor || (await app.call('thread/goal/get',{threadId})).goal!==null ||
            changed(await open(home,threadId))) return 'parent-changed'
      }
      if (signal?.aborted || !await allowed()) throw new Error('cancelled')
      for (const record of list) await save(home, {...record, file: undefined, attempt})
      await app.call('thread/queue/add', {threadId: target.thread, clientUserMessageId: clientId,
        input: [{type: 'text', text: childPrompt(list), text_elements: []}]})
    }, start)
    if (skipped) return close(list.map(record=>({...record,file:undefined})),skipped)
    if (!list.length) return 'subagent-queued'
  } catch (error) {
    // Give the claim up so the retry can take these failures again.
    for (const record of list) await save(home, {...record, file: undefined, attempt, owner: 0})
    return 'app-server-failed'
  }
  const sent = attempt
  await close(list.map(record => ({...record, file: undefined})), 'queued', sent)
  // The desktop app runs the queue once it shows the thread.
  if (surface === 'desktop') await desktop(target.thread)
  for (let poll = 0; poll < 30; poll++) {
    if ((await open(home, target.thread))?.users.some(user => childNotice.test(user.text) &&
        user.text.includes(list[0].child))) {
      await close(list.map(record => ({...record, file: undefined})), 'delivered', sent)
      return 'subagent-resumed'
    }
    if (signal?.aborted || !await allowed()) {
      await withdraw(home, codex, new Map([[clientId, target.thread]]), start)
      return close(list.map(record => ({...record, file: undefined})), 'cancelled', sent)
    }
    await pause(2000)
  }
  return 'subagent-queued'
}

export async function continueSubagents(home, request, options = {}) {
  const settings = {pause: sleep, now: Date.now, start: appServer, desktop: openDesktopThread,
    target:request.target,desktopOnly:request.desktopOnly,
    allowed: async () => true, ...options}
  let children = await failedChildren(home, request)
  // Codex may flush the failed turn after the gateway logged the response.
  while (!children.length && settings.now() < request.ended + 10_000 && !settings.signal?.aborted) {
    await settings.pause(500)
    children = await failedChildren(home, request)
  }
  if (!children.length) return 'subagent-not-found'
  await mkdir(folder(home), {recursive: true, mode: 0o700})
  let claimed = 0
  for (const child of children) {
    if (!await claim(home, child, request)) continue
    claimed++
    await writeFile(briefFile(home, child.child), JSON.stringify(child, null, 2), {mode: 0o600})
  }
  if (!claimed) return 'duplicate'
  // Jobs for one root take turns, so parallel failures share one message.
  const turn = (sending.get(request.id) || Promise.resolve()).catch(() => {})
    .then(() => deliver(home, request.id, settings))
  sending.set(request.id, turn)
  try {
    return await turn
  } finally {
    if (sending.get(request.id) === turn) sending.delete(request.id)
  }
}
