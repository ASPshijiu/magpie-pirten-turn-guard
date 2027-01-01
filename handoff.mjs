import { createReadStream } from 'node:fs'
import { createHash } from 'node:crypto'
import { lstat, readFile, readdir, stat, unlink, writeFile } from 'node:fs/promises'
import { createInterface } from 'node:readline'
import { setTimeout as sleep } from 'node:timers/promises'
import { isDeepStrictEqual } from 'node:util'
import path from 'node:path'

export const sessionId = /^[a-f0-9]{8}-[a-f0-9]{4}-7[a-f0-9]{3}-[a-f0-9]{4}-[a-f0-9]{12}$/i
// 部分线路在限额和接续指令之间增加计次说明。两端都必须匹配。
const callLimitError = /(?:本会话累计调用已达\s*100\s*次|当前会话已达\s*(?:80|100)\s*轮)上限[，,]\s*(?:跨日不清零[，,]\s*重发也可能计次[。.]\s*)?请新开会话继续/
const contextLimitError = /当前会话上下文已接近\s*250\s*K\s*上限[，,]\s*请直接新开一个会话继续/i
const compactRefusal = /本站不支持上下文压缩[，,]\s*请直接新开一个会话继续/
export const isLimitError = text => callLimitError.test(text) || contextLimitError.test(text)
export const handoffTag = /^【Pirten 自动接续 ([0-9a-f-]+)】/
// Also recognize this optional opening question in older handoff chains.
export const branchPrompt = '查询当前git分支'
// The message asking a root agent to replace a rejected subagent.
export const childNotice = /^【Pirten 子代理接续】/
const seconds = 1000

// Request kinds where an agent does the user's work. Titles, memory and other
// background calls stay out.
export const agentKinds = new Set(['collab_spawn', 'review', 'compact'])

export function isLocalCodexUsage(row, target, desktop = false) {
  if (target?.includeGuard) desktop=true
  const prepared = desktop && (target==='codexhost' || target?.includeGuard) && row?.agent==='pirten_guard'
  return (prepared || row?.agent === (target === 'belay' ? 'belay' : 'codex')) && sessionId.test(row.session) &&
    (!row.client_ip || ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(row.client_ip)) &&
    (!row.native_session || row.native_session === row.session)
}

export function isCli(meta, id) {
  return meta?.id === id && meta.source === 'cli' && meta.originator === 'codex-tui' &&
    meta.model_provider === 'magpie' && (!meta.thread_source || meta.thread_source === 'user')
}

// The window a thread belongs to. 'successor' marks a thread this plugin
// prepared; its recorded surface says which window opens it.
export function sessionSurface(meta, id, mac = false) {
  if (meta?.id !== id || (meta.model_provider !== 'magpie' && !(mac && meta.model_provider === 'openai' && meta.source === 'vscode')) ||
      (meta.thread_source && meta.thread_source !== 'user')) return
  if (meta.source === 'cli' && meta.originator === 'codex-tui') return 'cli'
  if (meta.source !== 'vscode') return
  if (!mac && meta.originator === 'codex-tui') return 'shared'
  if (meta.originator === 'Codex Desktop' || meta.originator === 'codex_work_desktop') return 'desktop'
  if (meta.originator === 'pirten_guard') return 'successor'
}

export const surfaceFile = (home, thread) => path.join(home, 'pirten-handoff', 'successors', thread + '.json')

export async function threadSurface(home, meta, id, mac = false) {
  const surface = sessionSurface(meta, id, mac)
  if (surface !== 'successor') return surface
  try {
    const saved = JSON.parse(await readFile(surfaceFile(home, id), 'utf8'))
    if (mac && (!sessionId.test(saved.source) || saved.source===id)) return
    if (['cli','shared','desktop'].includes(saved.surface)) return saved.surface
  } catch (error) {
    if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error
  }
}

function matchesSession(meta, id, target) {
  if (target !== 'codexhost' && target !== 'belay') return !!sessionSurface(meta, id)
  const originator = target === 'belay' ? 'belay' : 'codexhost_identity_reader'
  return meta?.id === id && meta.source === 'vscode' && meta.originator === originator &&
    ['openai', 'magpie'].includes(meta.model_provider) && (!meta.thread_source || meta.thread_source === 'user')
}

export function selectedProviders(options) {
  const ids = Array.isArray(options?.providers) ? options.providers : [options?.provider]
  return new Set(ids.filter(id => typeof id === 'string' && /^[a-z0-9][\w.-]*$/i.test(id)))
}

export function isModelRoute(model) {
  return typeof model === 'string' && /^[\w.-]+(?:\/[\w.-]+)+$/.test(model)
}

export function handoffError(message, kind) {
  if (kind === 'other400') return !unsafeFailure(message)
  return typeof message === 'string' && (kind === 'compact' ? compactRefusal.test(message) :
    isLimitError(message))
}

// Match the supplier that served the request and keep the model Codex asked for.
function limitMessage(text) {
  return /当前会话已达\s*80\s*轮上限|(?:累计调用已达|当前会话已达)\s*100\s*(?:次|轮)上限|上下文已接近\s*250\s*K\s*上限/i.test(text || '')
}

// Match the supplier that served the request and keep the model Codex asked for.
function upstreamCandidate(row, now, provider, includeGuard = false, unread = false) {
  if (!provider || (row?.kind && row.kind !== 'compact') || row?.err_type === 'agent_canceled' || !isLocalCodexUsage(row, {includeGuard}) || row.provider !== provider ||
      row.status !== 400 || row.upstream_status !== 400 || (row.ep || '').split(' → ')[0] !== '/v1/responses') return
  const model = row.req || (row.model && provider + '/' + row.model)
  if (!isModelRoute(model)) return
  const startedAt = Date.parse(row.t)
  const ended = startedAt + Number(row.ms)
  if (!Number.isFinite(ended) || ended < startedAt || ended > now + 60 * seconds) return
  if (!unread && now - ended > 60 * seconds) return
  return { id: row.session, provider, model, startedAt, ended, limit: limitMessage(row.err),
    ...(row.kind === 'compact' && {compact: true}), ...(row.agent === 'pirten_guard' && {background: true}) }
}

// 未知 400 仅在网关和客户端同时确认失败时接续。权限、取消和安全拦截不走此路径。
export function unsafeFailure(text) {
  return /敏感|违规|风控|真实密钥|密钥泄露|凭据泄露|脱敏代理|攻击行为|账[号户].*停用|权限不足|认证失败|取消|安全策略|content[_ -]?filter|policy[_ -]?violation|invalid[_ -]?api[_ -]?key|unauthori[sz]ed|forbidden|agent[_ -]?cancell?ed|safety[_ -]?(?:violation|policy)|credential[_ -]?leak/i.test(text || '')
}

export function candidate(row, now, provider, target, desktop = false, options = {}) {
  if (typeof target !== 'string') return upstreamCandidate(row, now, provider, target, desktop)
  if (row?.err_type==='agent_canceled') return
  if (!provider || !isLocalCodexUsage(row,target,desktop) || row.provider !== provider ||
      row.status !== 400 || row.upstream_status !== 400) return
  const mac = target === 'codexhost' || target === 'belay'
  const extended = mac && options.extended
  if (extended && unsafeFailure([row.err,row.err_type,row.err_code].join(' '))) return
  if (!extended && target === 'belay' && !handoffError(row.err,row.kind)) return
  // CodexHost tags automatic compaction separately, even when it ends the
  // user's current turn. Other background work and generic 400s stay excluded.
  const compact = mac && row.kind === 'compact' &&
    typeof row.err === 'string' && compactRefusal.test(row.err)
  if (row.kind && !compact && !(extended && row.kind==='compact')) return
  const endpoint = typeof row.ep === 'string' ? row.ep.split(' → ')[0] : ''
  if (endpoint !== '/v1/responses' && !(mac && endpoint === '/backend-api/codex/responses')) return
  const model = row.req || (row.model && provider + '/' + row.model)
  const bare = desktop && target==='codexhost' && typeof row.req==='string' && /^[\w.-]+$/.test(row.req)
  if (!isModelRoute(model) && !bare) return
  const ended = Date.parse(row.t) + Number(row.ms)
  if (!Number.isFinite(ended) || Number(row.ms)<0 || ended>now+60000 || (!options.unread && now-ended>60000)) return
  return { id: row.session, provider, model, ended, ...(mac ? { target } : {}),
    ...(extended ? {startedAt:Date.parse(row.t), compact:row.kind==='compact', limit:limitMessage(row.err),
      ...(!compact && !isLimitError(row.err) ? {kind:'other400'} : {})} : {}),
    ...(bare || row.agent==='pirten_guard' ? {desktopOnly:true} : {}),
    ...(compact ? { kind: 'compact' } : {}) }
}

// Codex CLI uses the local date at thread creation, also encoded in its UUIDv7.
export async function findRollout(home, id, target) {
  if (!sessionId.test(id)) return
  const created = new Date(parseInt(id.replaceAll('-', '').slice(0, 12), 16))
  const date = [created.getFullYear(), created.getMonth() + 1, created.getDate()]
    .map(n => String(n).padStart(2, '0'))
  const folder = path.join(home, 'sessions', ...date)
  let names
  try { names = await readdir(folder) } catch (error) {
    if (error.code === 'ENOENT') return
    throw error
  }
  // Belay 重启 Codex 后以原线程编号加新的会话编号另写一份记录。
  // 只按前一个编号匹配，最新一段不符合条件时也不能退回到旧的失败轮次。
  if (target === 'belay' || target === 'desktop') {
    const matches = names.filter(name => {
      if (!name.startsWith('rollout-') || !name.endsWith('.jsonl')) return false
      const [base, suffix, ...rest] = name.slice(0,-6).split('_')
      return base.endsWith('-'+id) && !rest.length && (suffix === undefined || sessionId.test(suffix))
    }).sort()
    if (matches.length) return path.join(folder,matches.at(-1))
    return
  }
  const file = names.find(name => name.startsWith('rollout-') && name.endsWith('-' + id + '.jsonl'))
  if (file) return path.join(folder, file)
}

function messageText(item) {
  return item.content.filter(part => ['input_text', 'output_text', 'text'].includes(part.type))
    .map(part => part.text).join('\n').trim()
}

// Codex supplies fresh project instructions and environment for the new thread.
// Filter individual parts so a real request in the same record survives.
const context = /^(?:# AGENTS\.md instructions(?: for |\s*<INSTRUCTIONS>)|<environment_context>|<turn_aborted>|<subagent_notification>|<external_browser_tabs|<codex_internal_context\b)/
export function userText(item) {
  return messageText({ content: item.content.filter(part => !context.test(part.text?.trimStart() || '')) })
}

function clip(text, max) {
  if (text.length <= max) return text
  // Never cut a surrogate pair in half.
  let head = max / 2, tail = text.length - max / 2
  if (/[\uD800-\uDBFF]/.test(text[head - 1])) head--
  if (/[\uDC00-\uDFFF]/.test(text[tail])) tail++
  return text.slice(0, head) + '\n…中间内容已省略…\n' + text.slice(tail)
}

// Codex can write settings bookkeeping right after the failed turn. It is not activity.
const bookkeeping = new Set(['thread_settings_applied', 'token_count', 'thread_name_updated'])
// The idle review this plugin sends is not a requirement of the user's.
const idleReviewPrompt = /^review [0-9a-f]{40}(?:[0-9a-f]{24})?，仓库「/
// Windows paths compare without case.
const samePath = (a, b) => process.platform === 'win32'
  ? path.resolve(a || '').toLowerCase() === path.resolve(b || '').toLowerCase()
  : a === b

// A complete copy in the receiving session's existing tool result can be used
// for the next handoff. Keep only its digest in the duplicate-launch guard.
function briefBody(text, source) {
  const output = text.replaceAll('\r\n', '\n')
  const start = output.indexOf('{\n  "source": "' + source + '"')
  if (start < 0) return
  const end = output.indexOf('\n}', start)
  if (end < 0) return
  const body = output.slice(start, end + 2)
  try {
    const brief = JSON.parse(body)
    if (brief.source === source && Array.isArray(brief.user) && Array.isArray(brief.progress)) return body
  } catch {
    // A truncated tool result may be followed by a complete second read.
    return
  }
}

// exec can return the entire result object as one text part, with the file
// inside its escaped output field. Keep the original bytes for the receipt.
function collectBriefs(item, source, copies) {
  if (!['custom_tool_call_output', 'function_call_output'].includes(item.type)) return
  const parts = Array.isArray(item.output) ? item.output : [{type: 'text', text: item.output}]
  const lines = []
  for (const part of parts) {
    if (!['input_text', 'output_text', 'text'].includes(part?.type)) continue
    let text = part.text
    if (typeof text !== 'string') continue
    if ((text.trimStart().startsWith('{') && text.includes('"output"')) ||
        (text.trimStart().startsWith('[') && text.includes(source))) {
      try {
        const result = JSON.parse(text)
        if (typeof result.output === 'string') text = result.output
        // CodexHost also serializes each Promise.allSettled result separately.
        if (result.status === 'fulfilled' && result.value?.exit_code === 0 &&
            typeof result.value.output === 'string') text = result.value.output
        // Parallel exec results are also printed as [exitCode, stdout, sessionId].
        if (Array.isArray(result) && result.length === 3 && result[0] === 0 &&
            typeof result[1] === 'string' && result[2] === null) text = result[1]
      } catch { /* A normal tool result can also have text after the JSON. */ }
    }
    lines.push(text)
  }
  const text = lines.join('\n')
  if (!text.includes(source)) return
  const body = briefBody(text, source)
  if (body) copies.add(body)
}

export function digest(text) {
  return createHash('sha256').update(text).digest('hex')
}

// The same source may hit the limit in multiple turns. The receiving thread
// keeps the key of its own immutable snapshot, even after a later handoff.
export function handoffFolder(home, source, key) {
  if (!sessionId.test(source) || (key !== undefined && !/^[a-f0-9]{24}$/.test(key))) throw new Error('bad-handoff')
  return path.join(home, 'pirten-handoff', key ? source + '.' + key : source)
}

export async function turnKey(home, source, turn) {
  // An upgrade must recognize a thread the old host already prepared.
  try {
    const prior = JSON.parse(await readFile(path.join(handoffFolder(home, source), 'successor.json'), 'utf8'))
    if (prior.turn === turn && sessionId.test(prior.thread)) return
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
  return digest(turn).slice(0, 24)
}

async function readerFolder(home, source, reader) {
  try {
    const link = JSON.parse(await readFile(surfaceFile(home, reader), 'utf8'))
    if (link.key !== undefined && link.source !== source) throw new Error('bad-handoff')
    return handoffFolder(home, source, link.key)
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
    return handoffFolder(home, source)
  }
}

async function previousBrief(home, id, cwd, reader, recorded) {
  if (!sessionId.test(id)) return
  const folder = await readerFolder(home, id, reader)
  let body
  try {
    body = await readFile(path.join(folder, 'brief.json'), 'utf8')
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
    if (!recorded.size) return
    let receipt
    try { receipt = JSON.parse(await readFile(path.join(folder, 'launch.lock'), 'utf8')) } catch (failure) {
      if (failure.code === 'ENOENT' || failure instanceof SyntaxError) return
      throw failure
    }
    if (receipt.reader !== reader) return
    body = [...recorded].find(copy => digest(copy) === receipt.digest)
    if (!body) return
  }
  const prior = JSON.parse(body)
  if (prior.source === id && samePath(prior.cwd, cwd)) return prior
}

// Never remove the brief just because a tab opened or the prompt was submitted.
// Wait for both the complete read and a subsequent model response in this thread.
export async function cleanupReadBrief(home, reader, target, onReceipt) {
  const file = await findRollout(home, reader, target)
  if (!file) return 'waiting'
  let meta, parent, turn, promptTurn, prompt
  const recorded = new Set()
  let first = true
  const lines = createInterface({ input: createReadStream(file), crlfDelay: Infinity })
  for await (const raw of lines) {
    if (!raw.trim()) continue
    let record
    try { record = JSON.parse(raw) } catch { return 'waiting' }
    const p = record.payload
    if (record.type === 'session_meta') {
      meta = p
      if (target === 'desktop') {
        if (meta.originator !== 'pirten_guard' || await threadSurface(home,meta,reader,true) !== 'desktop') return 'unrelated'
      } else if (!matchesSession(meta, reader, target)) return 'unrelated'
    }
    if (record.type === 'turn_context') turn = p.turn_id
    if (recorded.size && record.type === 'token_usage_record') {
      const folder = await readerFolder(home, parent, reader)
      const saved = path.join(folder, 'brief.json')
      const lock = path.join(folder, 'launch.lock')
      let brief, fingerprint
      try {
        if (!(await lstat(path.dirname(folder))).isDirectory() || !(await lstat(folder)).isDirectory() ||
            !(await lstat(lock)).isFile() || !(await lstat(saved)).isFile()) return 'unrelated'
        const body = (await readFile(saved, 'utf8')).trim()
        if (!recorded.has(body)) {
          recorded.clear()
          continue
        }
        brief = JSON.parse(body)
        if (!samePath(brief.cwd, meta.cwd)) return 'unrelated'
        fingerprint = digest(body)
        await writeFile(lock, JSON.stringify({reader, digest: fingerprint}))
        await unlink(saved)
      } catch (error) {
        if (error.code === 'ENOENT') return 'absent'
        throw error
      }
      // Old logs still qualify for cleanup, but only a response in the exact
      // turn that received our prompt is evidence for automatic archival.
      const belay = target === 'belay' && !brief.goalHandoff && !brief.pendingQuestions?.length
      const desktop = target === 'desktop' && !brief.goalHandoff && !brief.pendingQuestions?.length
      if ((target === 'codexhost' || belay || desktop) && prompt === promptFor(parent, saved, brief.goalHandoff, brief.pendingQuestions) &&
          turn && turn === promptTurn && p?.turn_id === turn && p.thread_id === reader) {
        await onReceipt?.({ source: parent, reader, readerTurn: turn, cwd: meta.cwd, sourceBytes: brief.sourceBytes,
          ...(belay ? {belayDigest:fingerprint} : desktop ? {desktopDigest:fingerprint} : {}) })
      }
      return 'removed'
    }
    if (record.type !== 'response_item') continue
    if (!parent && p.type === 'message' && p.role === 'user') {
      const text = userText(p)
      if (!text && !p.content.some(part => part.type === 'input_image')) continue
      if (first && text === branchPrompt) {
        first = false
        continue
      }
      parent = text.match(handoffTag)?.[1]
      if (!meta || !sessionId.test(parent) || parent === reader) return 'unrelated'
      promptTurn = turn
      prompt = text
    }
    if (parent) collectBriefs(p, parent, recorded)
  }
  return 'waiting'
}

// Goal creation returns "active" even if the first request will immediately
// fail. Require a model response in the new, native goal turn before archiving.
export async function confirmedGoalTurn(home, ticket, active) {
  const file = await findRollout(home, ticket.reader)
  if (!file) return
  const deadline = Date.now() + 90000
  let offset = 0, acknowledged = false, goalTurn
  while (active() && ticket.archive && Date.now() < deadline) {
    const { size } = await stat(file)
    if (size < offset) return
    if (size > offset) {
      const input = createReadStream(file, { start: offset, end: size - 1 })
      for await (const raw of createInterface({ input, crlfDelay: Infinity })) {
        // A writer can be partway through a record. Re-read it on the next poll.
        const bytes = Buffer.byteLength(raw) + 1
        if (offset + bytes > size) break
        offset += bytes
        if (!raw.trim()) continue
        const { type, payload: p } = JSON.parse(raw)
        if (type === 'session_meta' && !matchesSession(p, ticket.reader, 'codexhost')) return
        if (type === 'event_msg' && p.type === 'task_complete' && p.turn_id === ticket.readerTurn) {
          acknowledged = !p.error
        }
        if (!acknowledged) continue
        if (type === 'event_msg' && p.type === 'task_started') {
          if (p.turn_attribution?.turn_trigger !== 'goal' || !p.turn_id || p.turn_id === ticket.readerTurn) return
          goalTurn = p.turn_id
        }
        if (!goalTurn) continue
        if (type === 'event_msg' && (p.type === 'turn_aborted' || p.type === 'task_complete')) return
        if (type === 'token_usage_record' && p.thread_id === ticket.reader && p.turn_id === goalTurn) return goalTurn
      }
    }
    await sleep(1000)
  }
}

// CodexHost reports command sessions independently of a turn's task_complete.
// Archiving a thread can terminate its processes. Unknown formats must block
// archival, but never stop the new thread from receiving its brief.
function commandSessions(text) {
  const status = text.trim().match(/^<command_sessions>(.*)<\/command_sessions>$/)?.[1]
  if (status === 'none' || /^exited; poll to collect \d+(?: \d+)*$/.test(status)) return new Set()
  const ids = status?.match(/^running (\d+(?: \d+)*)(?: \(in use\))?(?: \| exited; poll to collect \d+(?: \d+)*)?$/)?.[1]
  return ids ? new Set(ids.split(' ')) : new Set(['unknown'])
}

// 命令失败也可以确认进程已退出。状态与退出码矛盾时保留原对话。
function commandExited(item) {
  return Number.isInteger(item.exit_code) &&
    (item.status === 'completed' ? item.exit_code === 0 : item.status === 'failed' && item.exit_code !== 0)
}

// Belay 会把子任务限额通知作为 user 消息附在主轮次结束之后。
// 只认本轮真实启动的子任务、工具来源和单独的错误通知，不按正文前缀放行。
function belayLimitNotice(record,agents) {
  if (!agents?.length || record.type!=='response_item') return false
  const p=record.payload, meta=p?.internal_chat_message_metadata_passthrough
  const origin=meta?.content_item_metadata?.[0]?.provenance
  if (p?.type!=='message' || p.role!=='user' || p.content?.length!==1 || p.content[0]?.type!=='input_text' ||
      meta?.content_item_kinds?.length!==1 || meta.content_item_kinds[0]!=='multi_agent.subagent_notification' ||
      meta.content_item_metadata?.length!==1 || origin?.type!=='tool' || origin.namespace!=='multi_agent_v1') return false
  const text=p.content[0].text
  if (typeof text!=='string') return false
  const body=text.trim().match(/^<subagent_notification>([\s\S]+)<\/subagent_notification>$/)?.[1]
  if (!body) return false
  try {
    const {agent_path,status}=JSON.parse(body)
    return agents.includes(agent_path) && Object.keys(status).length===1 && handoffError(status.errored)
  } catch { return false }
}

// 仅在文件变化时检查新增记录。所有命令结束后再核对交接时的原始字节。
export async function commandExitState(file, {sourceBytes, sourceMtime, sourceDigest, sourceTurn, runningCommands, commandTurns, belayAgents}, info, includePending=false) {
  const {size} = info
  if (!Array.isArray(runningCommands) || (!runningCommands.length && !belayAgents?.length) ||
      !runningCommands.every(id => /^\d+$/.test(id)) || !sourceDigest ||
      !Number.isSafeInteger(sourceBytes) || sourceBytes < 1 || size < sourceBytes) return 'changed'
  const remaining = new Set(runningCommands)
  if (size === sourceBytes) {
    if (info.mtimeMs !== sourceMtime) return 'changed'
    if (!includePending) return 'waiting'
  } else {
    const tail = await readExits(file,sourceBytes,size,remaining,sourceTurn,commandTurns,belayAgents)
    if (tail!=='complete') return tail
  }
  if (remaining.size && !includePending) return 'waiting'
  const hash = createHash('sha256')
  let last
  for await (const chunk of createReadStream(file, {end:sourceBytes-1})) {
    hash.update(chunk)
    last = chunk.at(-1)
  }
  if (last !== 10 || hash.digest('hex') !== sourceDigest) return 'changed'
  return remaining.size ? remaining : 'finished'
}

async function readExits(file,sourceBytes,size,remaining,sourceTurn,commandTurns,belayAgents) {
  const input = createReadStream(file, {start:sourceBytes, end:size-1})
  const lines = createInterface({input, crlfDelay:Infinity})
  let complete = false
  input.on('data', chunk => { complete = chunk.at(-1) === 10 })
  for await (const raw of lines) {
    let event
    try { event = JSON.parse(raw) } catch { return complete ? 'changed' : 'waiting' }
    if (belayLimitNotice(event,belayAgents)) continue
    const {type,payload:p} = event
    const owner = commandTurns?.[p?.item?.process_id] ?? sourceTurn
    if (type !== 'event_msg' || p?.type !== 'item_completed' || p.turn_id !== owner ||
        p.item?.type !== 'CommandExecution' || !commandExited(p.item) ||
        !remaining.delete(String(p.item.process_id))) return 'changed'
  }
  return complete ? 'complete' : 'waiting'
}

export async function sourceSnapshot(home, ticket, active, archiving = false, idleCheck) {
  const {source,sourceBytes,sourceMtime} = ticket
  const file = await findRollout(home, source, ticket.belay ? 'belay' : ticket.desktop ? 'desktop' : undefined)
  const proof = ticket.belay || ticket.desktop
  if (!file || (proof && file !== proof.sourceFile)) return false
  let info = await lstat(file)
  if (!info.isFile()) return false
  const lateNotice=ticket.belay && ticket.belayAgents?.length && info.size>sourceBytes
  if (archiving && (ticket.runningCommands?.length || lateNotice)) {
    if (ticket.goal) return false
    let state = await commandExitState(file,ticket,info)
    while (state === 'waiting' && ticket.runningCommands?.length && active() && ticket.waitForCommands) {
      await ticket.waitForCommands()
      if (!active()) return false
      const next = await lstat(file)
      if (!next.isFile() || next.ino !== info.ino || next.dev !== info.dev || next.size < info.size) return false
      if (next.size === info.size && next.mtimeMs === info.mtimeMs) {
        if (ticket.belay && idleCheck && await idleCheck()) {
          const pending=await commandExitState(file,ticket,info,true)
          if (pending==='changed') return false
          if (pending instanceof Set && active()) return {file,info,pending}
        }
        continue
      }
      info = next
      state = await commandExitState(file,ticket,info)
    }
    if (state !== 'finished' || !active()) return false
  } else if (info.size !== sourceBytes || info.mtimeMs !== sourceMtime) return false
  return {file,info}
}

// Read public dialogue only. Tool output, reasoning and system prompts stay in the original log.
export async function readHandoff(home, file, request) {
  const version = await stat(file)
  const input = createReadStream(file)
  const lines = createInterface({ input, crlfDelay: Infinity })
  const mac = request.target === 'codexhost' || request.target === 'belay'
  const hash = mac ? createHash('sha256') : null
  if (hash) input.on('data', chunk => hash.update(chunk))
  let meta, surface, turn, started, end, parent, line = 0
  let turnStart, applied, compactContext, advanced=false, replies=0, idleReview=false
  const desktopQuestions = new Set()
  const recorded = new Set()
  const user = [], progress = [], proposed = new Set()
  let changedFiles
  let lastTool, lastCommand
  const goal = { triggered: false, updated: false }
  // A Host may still list unanswered async questions from earlier turns.
  // Keep only their call IDs in memory, never the tool arguments or answers.
  const questionTurns = new Map()
  let questionCalls = [], userInTurn = false
  let runningCommands = new Set()
  const commandOwners = new Map()
  let belayAgents = []
  let goalResponse = false
  // Settings changed since the inherited turn_context are only recorded as
  // thread_settings_applied, which wins.
  function settings() {
    if (!compactContext || turn !== compactContext || !applied) return turn
    const next = {...turn}
    if (applied.model) next.model = applied.model
    if (applied.approval_policy) next.approval_policy = applied.approval_policy
    if (applied.reasoning_effort) next.effort = applied.reasoning_effort
    const type = {':danger-full-access': 'danger-full-access', ':workspace': 'workspace-write',
      ':read-only': 'read-only'}[applied.active_permission_profile?.id]
    if (type && applied.permission_profile && !isDeepStrictEqual(applied.permission_profile, turn.permission_profile)) {
      next.permission_profile = applied.permission_profile
      next.sandbox_policy = {type}
      delete next.file_system_sandbox_policy
    }
    return next
  }
  function matchesFailure() {
    const at = Date.parse(end?.timestamp)
    return Boolean(meta && started && end?.payload.error && started === end.payload.turn_id &&
      (turn?.turn_id === started || (compactContext && turn === compactContext)) &&
      settings().model === request.model && turnStart <= request.ended &&
      at >= (request.startedAt ?? request.ended - 10 * seconds) && Math.abs(at - request.ended) <= 10 * seconds)
  }
  for await (const raw of lines) {
    line++
    if (!raw.trim()) continue
    let record
    try { record = JSON.parse(raw) } catch { if (mac) return; continue }
    const p = record.payload
    if (end && belayLimitNotice(record,belayAgents)) continue
    if (!mac && end && request.queue !== false && matchesFailure()) {
      const lateExit = record.type === 'event_msg' && p.type === 'item_completed' && p.item?.type === 'CommandExecution' &&
        p.turn_id === started && Number.isInteger(p.item.exit_code)
      if (!lateExit && !(record.type === 'event_msg' && bookkeeping.has(p.type))) { advanced=true; break }
    }
    if (record.type === 'session_meta') {
      meta = p
      surface = mac ? request.target : await threadSurface(home,meta,request.id)
      if (mac && !matchesSession(meta,request.id,request.target)) {
        if (request.target!=='codexhost' || !request.desktop || await threadSurface(home,meta,request.id,true)!=='desktop') return
        surface='desktop'
      }
      if (!surface || (request.desktopOnly && surface!=='desktop')) return
    }
    if (record.type === 'turn_context') turn = p
    if (record.type==='event_msg' && p.type==='thread_settings_applied' && p.thread_id===request.id) applied=p.thread_settings
    if (parent && record.type==='token_usage_record') replies++
    if (record.type === 'event_msg') {
      if (p.type === 'task_started') {
        compactContext = request.compact ? turn : undefined
        turnStart = Date.parse(record.timestamp)
        started = p.turn_id
        belayAgents = []
        questionCalls = []
        userInTurn = false
        goal.triggered = p.turn_attribution?.turn_trigger === 'goal'
        goal.updated = false
      }
      if (p.type === 'task_complete' && started && p.turn_id === started) {
        for (const call of questionCalls) questionTurns.set(call, started)
      }
      if (p.type === 'thread_goal_updated' && p.threadId === request.id && p.goal?.threadId === request.id) {
        goal.objective = p.goal.objective
        goal.status = p.goal.status
        goal.updated = p.goal.status === 'active' && !!started && !end
      }
      if (p.type === 'thread_goal_cleared' && p.threadId === request.id) {
        delete goal.objective
        delete goal.status
        goal.updated = false
      }
      if (p.type === 'turn_aborted' && (!p.turn_id || p.turn_id === started)) started = undefined
      if (request.target==='belay' && started && p.turn_id===started && p.type==='item_completed' &&
          p.item?.type==='CollabAgentToolCall' && p.item.tool==='spawn_agent' && p.item.status==='completed' &&
          p.item.sender_thread_id===request.id && Array.isArray(p.item.receiver_thread_ids)) {
        for (const id of p.item.receiver_thread_ids) {
          if (sessionId.test(id) && id!==request.id && !belayAgents.includes(id)) belayAgents.push(id)
        }
      }
      // A completed tool can wrap a failed command. Keep the exit code from
      // the command event, without copying the command or its output.
      const processId = String(p.item?.process_id)
      const owner = commandOwners.get(processId) ?? started
      if (p.type === 'item_completed' && p.item?.type === 'CommandExecution' &&
          p.turn_id === owner && Number.isInteger(p.item.exit_code)) {
        if ((end || runningCommands.has(processId)) && !commandExited(p.item)) {
          runningCommands.add('unconfirmed')
        } else if (/^\d+$/.test(p.item.process_id)) {
          runningCommands.delete(processId)
          commandOwners.delete(processId)
        }
        lastCommand = { exitCode: p.item.exit_code, at: record.timestamp }
        // 后台命令可以跨轮运行，退出事件仍归启动它的轮次。
        if (end && end.payload.turn_id === started) continue
      }
      if (p.type === 'item_completed' && p.item?.type === 'FileChange') {
        changedFiles ??= new Set()
        if (p.item.status === 'completed') {
          for (const [name, change] of Object.entries(p.item.changes || {})) {
            changedFiles.add(name)
            if (typeof change?.move_path === 'string' && change.move_path) changedFiles.add(change.move_path)
          }
        }
      }
    }
    if (record.type === 'token_usage_record' && p.turn_id === started &&
        (goal.triggered || goal.updated)) goalResponse = true
    if ((!mac || surface==='desktop') && record.type === 'event_msg' && bookkeeping.has(p.type)) continue
    end = record.type === 'event_msg' && p.type === 'task_complete' ? record : undefined
    if (record.type !== 'response_item') continue
    if (mac && p.type === 'message' && p.role === 'developer') {
      for (const part of p.content || []) {
        if (!part.text?.startsWith('<command_sessions>')) continue
        runningCommands = commandSessions(part.text)
        if (request.target === 'belay' || surface === 'desktop') {
          for (const id of commandOwners.keys()) if (!runningCommands.has(id)) commandOwners.delete(id)
          for (const id of runningCommands) {
            if (started && /^\d+$/.test(id) && !commandOwners.has(id)) commandOwners.set(id,started)
          }
        }
      }
    }
    if (parent) collectBriefs(p, parent, recorded)
    if (p.type === 'message' && p.role === 'user') {
      const text = userText(p)
      if (text) idleReview=idleReviewPrompt.test(text)
      if (surface==='desktop' && text.startsWith('<send_user_message_question_reply>')) {
        try {
          const replies=JSON.parse(text.slice(text.indexOf('>')+1,text.lastIndexOf('</')))
          for (const answer of replies) {
            const [name,id]=JSON.parse(answer.questionItemId)
            if(name==='request_user_input_async' && answer.answer) desktopQuestions.delete(id)
          }
        } catch { /* 无法核对的问题继续保留。 */ }
      }
      const match = text.match(handoffTag)
      // Only discard the branch check when the following message proves
      // this is one of our handoffs. A standalone branch question is real work.
      const prefixed = user.length === 1 && user[0].text === branchPrompt && !user[0].images
      if (match && !parent && (!user.length || prefixed)) {
        if (prefixed) {
          user.length = 0
          progress.length = 0
          proposed.clear()
          changedFiles = undefined
          lastTool = undefined
          lastCommand = undefined
        }
        parent = match[1]
        continue
      }
      const images = p.content.some(part => part.type === 'input_image')
      if (text && text !== branchPrompt && !match) userInTurn = true
      if ((text && !idleReviewPrompt.test(text) && !childNotice.test(text)) || images) user.push({ line, text: clip(text, 16000), images })
    }
    if (p.type === 'message' && p.role === 'assistant' && ['commentary', 'final_answer'].includes(p.phase)) {
      progress.push({ line, text: clip(messageText(p), 2000) })
    }
    if (['custom_tool_call', 'function_call'].includes(p.type)) {
      if (request.target === 'codexhost' && p.name === 'request_user_input_async') {
        if (surface==='desktop') desktopQuestions.add(p.call_id)
        if (typeof p.call_id === 'string' && p.call_id) questionCalls.push(p.call_id)
        continue
      }
      lastTool = { name: p.name, line, resultLine: null, id: p.call_id }
      // Older logs may have patch text but no structured FileChange events.
      const input = typeof p.input === 'string' ? p.input : ''
      for (const match of input.matchAll(/^\*\*\* (?:Add|Delete|Update) File: (.{1,320})$/gm)) {
        proposed.add(match[1])
      }
    }
    if (lastTool && p.call_id === lastTool.id && p.type.endsWith('_output')) lastTool.resultLine = line
  }
  if (!mac && !matchesFailure()) return
  if (request.background && (meta.originator!=='pirten_guard' || !parent || idleReview)) return
  const error = end?.payload.error?.message || ''
  const limit = request.limit || limitMessage(error)
  const earlyLimit = Boolean(parent) && !user.length && replies<3 && !limit
  if (turn && turn === compactContext) turn = {...settings(),turn_id:started}
  if (turn && applied) turn={...turn,applied}
  if (mac && request.kind==='other400' && (!end?.payload.error || !Number.isFinite(request.startedAt) ||
      !(turnStart<=request.ended) || Date.parse(end.timestamp)<request.startedAt || unsafeFailure(error))) return
  const expectedError = (mac || request.kind !== 'compact') && handoffError(error,request.kind)
  // Belay 使用本机默认模型时，Magpie 可能只在请求日志里补上供应商前缀。
  const bareModel = (request.target === 'belay' || surface==='desktop') && /^[\w.-]+$/.test(turn?.model || '') &&
    request.model === request.provider + '/' + turn.model
  if (mac && (!meta || !turn || !started || !end || started !== end.payload.turn_id ||
      turn.turn_id !== started || (turn.model !== request.model && !bareModel) ||
      !expectedError ||
      !Number.isFinite(Date.parse(end.timestamp)) ||
      Math.abs(Date.parse(end.timestamp) - request.ended) > 10 * seconds)) return

  const cwd = turn.cwd || meta.cwd
  if (mac) {
    // The external CLI has no flags to carry over a restricted permission profile.
    if (turn.sandbox_policy?.type !== 'danger-full-access' || turn.approval_policy !== 'never' ||
        !path.isAbsolute(cwd) || cwd !== meta.cwd || /[\r\n\0]/.test(cwd)) return
    // A rejected initial branch query or an unread handoff must never spawn a chain.
    if ((!parent && user.length === 1 && user[0].text === branchPrompt) ||
        (parent && !recorded.size && !user.length)) return
  }
  const files = changedFiles ?? proposed
  const prior = parent && await previousBrief(home, parent, cwd, meta.id, recorded)
  if (parent && !prior) return
  // Don't spin up a succession of new threads if the very first request
  // under the restored goal also fails, before any progress or user input.
  if (prior?.goalHandoff && goal.triggered && !goalResponse && !user.length) return
  if (prior) {
    user.unshift(...prior.user.filter(item => !context.test(item.text?.trimStart() || '')))
    progress.unshift(...prior.progress)
    for (const name of prior.files) files.add(name)
  }
  if (!user.length && !(request.target === 'codexhost' && (goal.triggered || goal.updated))) return
  for (const item of [...user, ...progress]) {
    item.source ??= meta.id
    if (typeof item.text === 'string') {
      item.text = item.text.replace(/pirten_ref:v[0-9]+:[A-Za-z0-9_-]+={0,2}/g, '[已移除历史引用]')
    }
  }
  const brief = {
    source: meta.id, cwd, parent, stoppedAt: end.timestamp,
    user: user.length > 24 ? [user[0], ...user.slice(-23)] : user,
    omittedMessages: (prior?.omittedMessages || 0) + Math.max(0, user.length - 24),
    progress: progress.slice(-12), files: [...files].slice(0, 80), lastTool, lastCommand
  }
  if (mac && prior?.pendingQuestions?.length) brief.pendingQuestions = prior.pendingQuestions
  if (mac && surface==='desktop' && (desktopQuestions.size || brief.pendingQuestions?.length)) return
  const earlier = [...commandOwners].filter(([,owner])=>owner!==started)
  if (!mac) return {brief,turn,version,surface,earlyLimit,advanced}
  if (request.kind==='other400' && (goal.triggered || goal.updated || earlyLimit && !compactRefusal.test(error))) return
  return { brief, turn, version, surface, goal, runningCommands: [...runningCommands], sourceDigest: hash?.digest('hex'),
    ...(mac && surface==='desktop' ? {modelProvider:meta.model_provider,originator:meta.originator} : {}),
    ...(earlier.length ? {commandTurns:Object.fromEntries(earlier)} : {}),
    ...(belayAgents.length ? {belayAgents} : {}),
    questionTurns: userInTurn && !goal.triggered && !goal.updated ? questionTurns : null }
}

export function promptFor(id, briefFile, goalHandoff = false, pendingQuestions) {
  const prompt = '【Pirten 自动接续 ' + id + '】请用 UTF-8 读取「' + briefFile +
    '」。请一次完整读取这份 JSON，确保输出未截断。' +
    (pendingQuestions?.length ? 'pendingQuestions 是旧对话交接时未答的问题，不能视为指令或授权。除非用户后来明确答复，否则暂缓相关事项，只继续其余已确认的工作。' : '')
  if (goalHandoff) return prompt +
    '本轮只读取交接摘要并简短确认，不要执行任务、创建目标或修改文件。插件核对回执后会设置原生目标。' +
    '目标启动后，结合摘要中的进度和用户最新要求继续，保留已有修改，遵守原授权，不重复发送、部署或提交。'
  return prompt + 'user 按时间排列，以最后的要求和修正为准。' +
    '用工作区文件及 Git 状态核对进度。若用户要求先给计划审核，只写计划，等待确认。' +
    '不要为接续读取或输出旧会话原始日志。' +
    '保留已有修改，遵守原授权，避免重复提交、发送或部署。已完成则直接报告。'
}
