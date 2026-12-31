import { createReadStream } from 'node:fs'
import { createHash } from 'node:crypto'
import { lstat, open as openFile, readFile, readdir, stat, unlink, writeFile } from 'node:fs/promises'
import { createInterface } from 'node:readline'
import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import * as zlib from 'node:zlib'

const sessionId = /^[a-f0-9]{8}-[a-f0-9]{4}-7[a-f0-9]{3}-[a-f0-9]{4}-[a-f0-9]{12}$/i
export const handoffTag = /^【Pirten 自动接续 ([0-9a-f-]+)】/
// Also recognize this optional opening question in older handoff chains.
export const branchPrompt = '查询当前git分支'
// The message asking a root agent to replace a rejected subagent.
export const childNotice = /^【Pirten 子代理接续】/
const seconds = 1000

// Request kinds where an agent does the user's work. Titles, memory and other
// background calls stay out.
export const agentKinds = new Set(['collab_spawn', 'review', 'compact'])

export function isLocalCodexUsage(row, {includeGuard = false} = {}) {
  return (row?.agent === 'codex' || (includeGuard && row?.agent === 'pirten_guard')) && sessionId.test(row.session) &&
    (!row.client_ip || ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(row.client_ip)) &&
    (!row.native_session || row.native_session === row.session)
}

export function isCli(meta, id) {
  return meta?.id === id && meta.source === 'cli' && meta.originator === 'codex-tui' &&
    meta.model_provider === 'magpie' && (!meta.thread_source || meta.thread_source === 'user')
}

// The window a thread belongs to. 'successor' marks a thread this plugin
// prepared; its recorded surface says which window opens it.
export function sessionSurface(meta, id) {
  if (meta?.id !== id || meta.model_provider !== 'magpie' ||
      (meta.thread_source && meta.thread_source !== 'user')) return
  if (meta.source === 'cli' && meta.originator === 'codex-tui') return 'cli'
  if (meta.source !== 'vscode') return
  if (meta.originator === 'codex-tui') return 'shared'
  if (meta.originator === 'Codex Desktop' || meta.originator === 'codex_work_desktop') return 'desktop'
  if (meta.originator === 'pirten_guard') return 'successor'
}

export const surfaceFile = (home, thread) => path.join(home, 'pirten-handoff', 'successors', thread + '.json')

export async function threadSurface(home, meta, id) {
  const surface = sessionSurface(meta, id)
  if (surface !== 'successor') return surface
  // A fork keeps the originator of the thread it came from, so it opens in the
  // window recorded for that thread.
  let thread = id, from = meta.forked_from_id
  for (let hop = 0; hop < 8; hop++) {
    try {
      const saved = JSON.parse(await readFile(surfaceFile(home, thread), 'utf8'))
      if (['cli', 'shared', 'desktop'].includes(saved.surface)) return saved.surface
      return
    } catch (error) {
      if (error instanceof SyntaxError) return
      if (error.code !== 'ENOENT') throw error
    }
    if (!sessionId.test(from)) return
    thread = from
    from = (await threadMeta(home, thread))?.forked_from_id
  }
}

async function threadMeta(home, id) {
  const file = await findRollout(home, id)
  if (!file) return
  try { return await sessionMeta({file}) } catch { /* half written */ }
}

export function selectedProviders(options) {
  const ids = Array.isArray(options?.providers) ? options.providers : [options?.provider]
  return new Set(ids.filter(id => typeof id === 'string' && /^[a-z0-9][\w.-]*$/i.test(id)))
}

export function isModelRoute(model) {
  return typeof model === 'string' && /^[\w.-]+(?:\/[\w.-]+)+$/.test(model)
}

export function isLimitError(text) {
  return /(?:累计调用已达|当前会话已达)\s*100\s*(?:次|轮)上限|上下文已接近\s*250\s*K\s*上限/i.test(text || '')
}

// Match the supplier that served the request and keep the model Codex asked for.
export function candidate(row, now, provider, includeGuard = false, unread = false) {
  if (!provider || (row?.kind && row.kind !== 'compact') || row?.err_type === 'agent_canceled' || !isLocalCodexUsage(row, {includeGuard}) || row.provider !== provider ||
      row.status !== 400 || row.upstream_status !== 400 || (row.ep || '').split(' → ')[0] !== '/v1/responses') return
  const model = row.req || (row.model && provider + '/' + row.model)
  if (!isModelRoute(model)) return
  const startedAt = Date.parse(row.t)
  const ended = startedAt + Number(row.ms)
  if (!Number.isFinite(ended) || ended < startedAt || ended > now + 60 * seconds) return
  if (!unread && now - ended > 60 * seconds) return
  return { id: row.session, provider, model, startedAt, ended, limit: isLimitError(row.err),
    ...(row.kind === 'compact' && {compact: true}), ...(row.agent === 'pirten_guard' && {background: true}) }
}

async function entries(folder) {
  try { return await readdir(folder) } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return []
    throw error
  }
}

// Codex CLI uses the local date at thread creation, also encoded in its UUIDv7.
// sessions/YYYY/MM/DD folders from the day before that, in case the time zone moved.
async function* dayFolders(home, id) {
  const made = new Date(parseInt(id.replaceAll('-', '').slice(0, 12), 16) - 86_400_000)
  const [y, m, d] = [made.getFullYear(), made.getMonth() + 1, made.getDate()].map(n => String(n).padStart(2, '0'))
  const root = path.join(home, 'sessions')
  for (const year of await entries(root)) {
    if (year < y) continue
    for (const month of await entries(path.join(root, year))) {
      if (year + month < y + m) continue
      for (const day of await entries(path.join(root, year, month))) {
        if (year + month + day < y + m + d) continue
        const folder = path.join(root, year, month, day)
        yield [folder, await entries(folder)]
      }
    }
  }
}

// A thread's current record. A rewind or revert continues the same thread in
// rollout-<time>-<thread>_<branch>.jsonl, dated when it happened.
export async function findRollout(home, id) {
  if (!sessionId.test(id)) return
  let original, branch, newest = ''
  for await (const [folder, names] of dayFolders(home, id)) {
    for (const name of names) {
      if (!name.startsWith('rollout-') || !name.endsWith('.jsonl')) continue
      const stem = name.slice(0, -6)
      if (stem.endsWith('-' + id)) original ??= path.join(folder, name)
      const at = stem.lastIndexOf('-' + id + '_')
      const suffix = at < 0 ? '' : stem.slice(at + id.length + 2)
      // UUIDv7 branch ids sort by the time they were made.
      if (sessionId.test(suffix) && suffix > newest) {
        newest = suffix
        branch = path.join(folder, name)
      }
    }
  }
  return branch || original
}

// The file behind a history reference: a thread id names that thread's original
// record, any other id names one branch.
async function findBase(home, ref) {
  const named = names => ['.jsonl', '.jsonl.zst'].flatMap(suffix => names.filter(name =>
    name.startsWith('rollout-') && (name.endsWith('-' + ref + suffix) || name.endsWith('_' + ref + suffix))))[0]
  for await (const [folder, names] of dayFolders(home, ref)) {
    const name = named(names)
    if (name) return path.join(folder, name)
  }
  const archive = path.join(home, 'archived_sessions')
  const name = named(await entries(archive))
  if (name) return path.join(archive, name)
}

// The lines of a record, or of its first `end` bytes.
async function* linesOf(segment) {
  if (segment.text) return yield* segment.text
  const input = createReadStream(segment.file, segment.end === undefined ? undefined : {end: segment.end - 1})
  try { yield* createInterface({input, crlfDelay: Infinity}) } finally { input.destroy() }
}

async function sessionMeta(segment) {
  for await (const line of linesOf(segment)) {
    const record = JSON.parse(line)
    return record.type === 'session_meta' ? record.payload : undefined
  }
}

// A referenced record must reach the referenced byte, at the end of a line.
async function baseSegment(file, end) {
  if (file.endsWith('.zst')) {
    // Node has this from 22.15 and Magpie's Bun has it too.
    const decompress = zlib.zstdDecompressSync || globalThis.Bun.zstdDecompressSync
    const data = Buffer.from(decompress(await readFile(file)))
    if (data[end - 1] !== 10) throw new Error('history-unreadable')
    return {file, end, text: data.toString('utf8', 0, end - 1).split('\n')}
  }
  const handle = await openFile(file)
  try {
    const last = Buffer.alloc(1)
    await handle.read(last, 0, 1, end - 1)
    if (last[0] !== 10) throw new Error('history-unreadable')
  } finally { await handle.close() }
  return {file, end}
}

// Codex does not copy a fork's or a rewound thread's earlier records.
// session_meta.history_base names the record holding them and how much of it.
// Returns the parts oldest first and the thread's own file last, or nothing
// when a part cannot be read.
async function historyChain(home, file) {
  const chain = [{file}], seen = new Set()
  let base
  try { base = (await sessionMeta(chain[0]))?.history_base } catch (error) {
    // The own file may still be half written. Nothing is matched in it then.
    if (error instanceof SyntaxError) return chain
    throw error
  }
  try {
    while (base) {
      const {thread_id: ref, end_byte_offset: end} = base
      if (!sessionId.test(ref) || !Number.isSafeInteger(end) || end <= 0 || seen.has(ref)) return
      seen.add(ref)
      const found = await findBase(home, ref)
      if (!found) return
      const segment = await baseSegment(found, end)
      segment.next = base.end_ordinal_exclusive
      chain.unshift(segment)
      base = (await sessionMeta(segment)).history_base
    }
  } catch (error) {
    // A file held open for a moment is worth another try.
    if (['EBUSY', 'EAGAIN', 'EMFILE', 'ENFILE'].includes(error.code)) throw error
    return
  }
  return chain
}

// Every record line of a thread, including the history its file points back to.
export async function* threadLines(home, file) {
  for (const segment of await historyChain(home, file) || [{file}]) yield* linesOf(segment)
}

function messageText(item) {
  return item.content.filter(part => ['input_text', 'output_text', 'text'].includes(part.type))
    .map(part => part.text).join('\n').trim()
}

// Codex supplies fresh project instructions and environment for the new thread.
// Filter individual parts so a real request in the same record survives.
// Also this plugin's own note after restarting a cut-off background turn.
const context = /^(?:# AGENTS\.md instructions(?: for |\s*<INSTRUCTIONS>)|<environment_context>|<turn_aborted>|<subagent_notification>|<external_browser_tabs|【Pirten 接续恢复】)/
export function userText(item) {
  return messageText({ content: item.content.filter(part => !context.test(part.text?.trimStart() || '')) })
}

// Pictures travel to the successor as input, capped in number and size.
const maxImages = 6, maxImageChars = 10_000_000

function imagesOf(item) {
  return item.content.filter(part => part.type === 'input_image' && typeof part.image_url === 'string' &&
    part.image_url.startsWith('data:image/'))
    .map(part => ({url: part.image_url, ...(part.detail && {detail: part.detail})}))
}

// The first picture usually shows the task. After it the newest matter most.
function withinCaps(images) {
  const kept = new Set()
  let size = 0
  for (const image of [...images.slice(0, 1), ...images.slice(1).reverse()]) {
    if (kept.size >= maxImages || size + image.url.length > maxImageChars) continue
    size += image.url.length
    kept.add(image)
  }
  return images.filter(image => kept.has(image))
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
export const samePath = (a, b) => process.platform === 'win32'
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

function digest(text) {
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

// `reader` is the thread that received the brief. A fork of it shares that
// history but can work in another directory, so either directory may match.
async function previousBrief(home, id, cwds, reader, recorded) {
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
  if (prior.source === id && cwds.some(cwd => cwd && samePath(prior.cwd, cwd))) return prior
}

// Never remove the brief just because a tab opened or the prompt was submitted.
// Wait for both the complete read and a subsequent model response in this thread.
export async function cleanupReadBrief(home, reader) {
  const file = await findRollout(home, reader)
  if (!file) return 'waiting'
  let meta, parent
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
      if (!sessionSurface(meta, reader)) return 'unrelated'
    }
    if (recorded.size && record.type === 'token_usage_record') {
      const folder = await readerFolder(home, parent, reader)
      const saved = path.join(folder, 'brief.json')
      const lock = path.join(folder, 'launch.lock')
      try {
        if (!(await lstat(path.dirname(folder))).isDirectory() || !(await lstat(folder)).isDirectory() ||
            !(await lstat(lock)).isFile() || !(await lstat(saved)).isFile()) return 'unrelated'
        const body = (await readFile(saved, 'utf8')).trim()
        if (!recorded.has(body)) {
          recorded.clear()
          continue
        }
        if (!samePath(JSON.parse(body).cwd, meta.cwd)) return 'unrelated'
        await writeFile(lock, JSON.stringify({reader, digest: digest(body)}))
        await unlink(saved)
      } catch (error) {
        if (error.code === 'ENOENT') return 'absent'
        throw error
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
    }
    if (parent) collectBriefs(p, parent, recorded)
  }
  return 'waiting'
}

// Read public dialogue only. Tool output, reasoning and system prompts stay in the original log.
export async function readHandoff(home, file, request) {
  const version = await stat(file)
  const chain = await historyChain(home, file)
  let meta, surface, turn, started, turnStart, end, parent, line = 0, replies = 0
  // Never continue from part of a conversation.
  let unreadable = !chain
  const recorded = new Set()
  const user = [], progress = [], proposed = new Set()
  // Sub-agent notices that no turn has finished with, and the pictures of user messages.
  let notices = [], carried = [], answered = false, textOnly = false, newImage = false
  const pictures = new Map()
  let recordMeta, reader
  let changedFiles, applied, compactContext, advanced = false
  let lastTool, lastCommand, idleReview = false
  // Settings are recorded apart from turn_context. Record order tells which is newer.
  let contextLine, contextAt, contextSettings, appliedLine, appliedAtEnd, failedMode, completedLine
  const appliedByMode = new Map()
  // A compaction without its own turn_context runs with the thread settings of
  // that moment.
  const inherited = () => Boolean(compactContext && turn === compactContext)
  function matchesFailure() {
    const at = Date.parse(end?.timestamp)
    if (!(meta && started && end?.payload.error && started === end.payload.turn_id &&
      (turn?.turn_id === started || inherited()) && turnStart <= request.ended &&
      at >= (request.startedAt ?? request.ended - 10 * seconds) && Math.abs(at - request.ended) <= 10 * seconds)) return false
    // Focus and /new recovery save the successor's model, which can be a later choice.
    return (inherited() && appliedAtEnd?.model || turn.model) === request.model ||
      (request.startedAt === undefined && applied?.model === request.model)
  }
  // The user's latest model, effort, approval and permission choices replace
  // what the failed turn ran with.
  function latestChoice() {
    if (!applied || !(inherited() || appliedLine > contextLine)) return turn
    const next = {...turn}
    if (applied.model) next.model = applied.model
    if (applied.approval_policy) next.approval_policy = applied.approval_policy
    // Switching to plan mode brings the preset's effort along, so take the
    // effort last chosen in the failed turn's own mode.
    const same = appliedByMode.get(failedMode?.mode ?? 'default')
    if (same && (inherited() || same.line > contextLine)) {
      // A default effort is left out of the record. Null keeps a later mode's
      // preset from standing in for it.
      next.effort = same.settings.reasoning_effort ?? turn.effort ?? null
    }
    const type = {':danger-full-access': 'danger-full-access', ':workspace': 'workspace-write',
      ':read-only': 'read-only'}[applied.active_permission_profile?.id]
    // Only built-in profiles can be reproduced. Older contexts record no profile.
    const switched = turn.permission_profile
      ? !isDeepStrictEqual(applied.permission_profile, turn.permission_profile)
      : type !== turn.sandbox_policy?.type
    // Reloading a thread with an unnamed policy can record the configured default
    // as its settings. Without a named profile, only take a switch that cannot widen.
    // A switch recorded while the failed turn still ran cannot be a reload.
    const midTurn = applied !== contextSettings && appliedLine < completedLine && applied.active_permission_profile
    const chosenByUser = midTurn || turn.active_permission_profile || contextSettings?.active_permission_profile ||
      type === 'read-only' || turn.sandbox_policy?.type === 'danger-full-access'
    if (type && applied.permission_profile && switched && chosenByUser) {
      next.permission_profile = applied.permission_profile
      // A switch records no sandbox expansion. Only the type is known here; the
      // permission profile itself is compared on the successor.
      next.sandbox_policy = {type}
      next.derived_sandbox = true
      delete next.file_system_sandbox_policy
    }
    return next
  }
  for (const segment of chain || [{file}]) {
    const own = segment.end === undefined
    let ordinal
    for await (const raw of linesOf(segment)) {
      line++
      if (!raw.trim()) continue
      let record
      // Codex may still be writing the last line.
      try { record = JSON.parse(raw) } catch { continue }
      const p = record.payload
      ordinal = record.ordinal ?? ordinal
      // Correlate the gateway error with its own completed turn. A later message
      // belongs to the next turn and must never enter the earlier brief.
      if (end && request.queue !== false && matchesFailure()) {
        const lateExit = record.type === 'event_msg' && p.type === 'item_completed' &&
          p.item?.type === 'CommandExecution' && p.turn_id === started && Number.isInteger(p.item.exit_code)
        if (!lateExit && record.type !== 'session_meta' && !(record.type === 'event_msg' && bookkeeping.has(p.type))) {
          advanced = true
          break
        }
      }
      // Opening a record is not activity.
      if (record.type === 'session_meta') {
        recordMeta = p
        if (!own) continue
        meta = p
        surface = await threadSurface(home, meta, request.id)
        if (!surface) return
        continue
      }
      if (record.type === 'turn_context') {
        // A compaction inside a turn records its context again. The mode, and
        // what changed since, count from the turn's first one.
        if (!p.turn_id || turn?.turn_id !== p.turn_id) {
          contextLine = line
          contextAt = Date.parse(record.timestamp)
          contextSettings = applied
          failedMode = applied?.collaboration_mode
        }
        turn = p
      }
      if (record.type === 'event_msg' && p.type === 'thread_settings_applied' && p.thread_id === request.id) {
        applied = p.thread_settings
        appliedLine = line
        appliedByMode.set(applied.collaboration_mode?.mode ?? 'default', {line, settings: applied})
        // Codex writes a turn's own settings right after its turn_context.
        // A later change, such as a switch into plan mode, is not the turn's.
        if (Date.parse(record.timestamp) - contextAt <= seconds) {
          contextSettings = applied
          failedMode = applied.collaboration_mode ?? failedMode
        }
        contextAt = undefined
      }
      if (parent && record.type === 'token_usage_record') replies++
      if (record.type === 'event_msg') {
        if (p.type === 'task_started') {
          // A standalone compact may end before it writes turn_context. It runs
          // with the last one, also after an interrupted turn.
          compactContext = request.compact ? turn : undefined
          started = p.turn_id
          turnStart = Date.parse(record.timestamp)
          failedMode = applied?.collaboration_mode
          contextAt = undefined
        }
        if (p.type === 'turn_aborted') {
          // The user stopped that turn, so its notice is not carried on.
          notices = notices.filter(notice => notice.turn !== (p.turn_id || started))
          if (!p.turn_id || p.turn_id === started) started = undefined
        }
        if (p.type === 'task_complete') {
          contextAt = undefined
          appliedAtEnd = applied
          if (p.turn_id && p.turn_id === turn?.turn_id) completedLine = line
          if (!p.error) {
            notices = []
            answered = true
            // A picture sent since then got through, so pictures are accepted again.
            if (newImage) textOnly = false
          } else if (p.error.message?.includes('只收文本')) textOnly = true
          newImage = false
        }
        // A completed tool can wrap a failed command. Keep the exit code from
        // the command event, without copying the command or its output.
        if (p.type === 'item_completed' && p.item?.type === 'CommandExecution' &&
            p.turn_id === started && Number.isInteger(p.item.exit_code)) {
          lastCommand = { exitCode: p.item.exit_code, at: record.timestamp }
          // An outstanding command can exit after task_complete. Only the
          // very same turn may append this bookkeeping without cancelling.
          if (end && end.payload.turn_id === p.turn_id) continue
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
      if (record.type === 'event_msg' && bookkeeping.has(p.type)) continue
      end = record.type === 'event_msg' && p.type === 'task_complete' ? record : undefined
      if (record.type !== 'response_item') continue
      if (parent) collectBriefs(p, parent, recorded)
      if (p.type === 'message' && p.role === 'user') {
        const text = userText(p)
        if (text) idleReview = idleReviewPrompt.test(text)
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
          // The thread that received this brief, and the pictures sent with it.
          reader = recordMeta
          carried = imagesOf(p)
          answered = false
          continue
        }
        if (childNotice.test(text)) {
          notices.push({line, text: clip(text, 16000), images: false, turn: started})
          continue
        }
        const images = p.content.some(part => part.type === 'input_image')
        if ((text && !idleReviewPrompt.test(text)) || images) {
          const item = { line, text: clip(text, 16000), images }
          user.push(item)
          if (images) {
            pictures.set(item, imagesOf(p))
            newImage = true
          }
        }
      }
      if (p.type === 'message' && p.role === 'assistant' && ['commentary', 'final_answer'].includes(p.phase)) {
        progress.push({ line, text: clip(messageText(p), 2000) })
      }
      if (['custom_tool_call', 'function_call'].includes(p.type)) {
        lastTool = { name: p.name, line, resultLine: null, id: p.call_id }
        // Older logs may have patch text but no structured FileChange events.
        const input = typeof p.input === 'string' ? p.input : ''
        for (const match of input.matchAll(/^\*\*\* (?:Add|Delete|Update) File: (.{1,320})$/gm)) {
          proposed.add(match[1])
        }
      }
      if (lastTool && p.call_id === lastTool.id && p.type.endsWith('_output')) lastTool.resultLine = line
    }
    // A referenced record must end just before the ordinal the reference names.
    if (segment.next !== undefined && ordinal !== undefined && ordinal !== segment.next - 1) unreadable = true
  }
  // The gateway supplies the upstream status. Codex must independently record
  // a failed final turn. The supplier's message may be empty or absent.
  if (!matchesFailure()) return
  if (request.background && meta.originator !== 'pirten_guard') return
  if (unreadable) return {status: 'history-unreadable', version, advanced}
  if (request.background && (!parent || idleReview)) return

  const cwd = turn.cwd || meta.cwd
  // Only count replies after the handoff. The optional branch check precedes
  // it, and an automatic review is not a user taking over this chain.
  const limit = request.limit || isLimitError(end.payload.error.message)
  const earlyLimit = Boolean(parent) && !user.length && replies < 3 && !limit
  // A sub-agent notice the failed work never finished with is part of it.
  user.push(...notices.map(({turn, ...notice}) => notice))
  user.sort((a, b) => a.line - b.line)
  const files = changedFiles ?? proposed
  const prior = parent && await previousBrief(home, parent, [cwd, reader?.cwd], reader?.id ?? meta.id, recorded)
  if (parent && !prior) return
  if (prior) {
    user.unshift(...prior.user.filter(item => !context.test(item.text?.trimStart() || '') &&
      !(answered && childNotice.test(item.text || ''))))
    progress.unshift(...prior.progress)
    for (const name of prior.files) files.add(name)
  }
  if (!user.length) return
  for (const item of [...user, ...progress]) {
    item.source ??= meta.id
    if (typeof item.text === 'string') {
      item.text = item.text.replace(/pirten_ref:v[0-9]+:[A-Za-z0-9_-]+={0,2}/g, '[已移除历史引用]')
    }
  }
  const kept = user.length > 24 ? [user[0], ...user.slice(-23)] : user
  // The successor sees a picture only when it comes with its own input. A
  // supplier that refused non-text input gets none.
  const shown = [...new Map([...carried, ...kept.flatMap(item => pictures.get(item) || [])]
    .map(image => [image.url, image])).values()]
  const attachments = textOnly ? [] : withinCaps(shown)
  const brief = {
    source: meta.id, cwd, parent, stoppedAt: end.timestamp,
    user: kept,
    omittedMessages: (prior?.omittedMessages || 0) + Math.max(0, user.length - 24),
    progress: progress.slice(-12), files: [...files].slice(0, 80), lastTool, lastCommand,
    ...(shown.length > attachments.length && {omittedImages: shown.length - attachments.length})
  }
  // The successor keeps the failed turn's collaboration mode. A later switch
  // into plan mode is never carried over.
  const mode = failedMode ?? (applied?.collaboration_mode?.mode === 'plan' ? undefined : applied?.collaboration_mode)
  turn = {...latestChoice(), ...(inherited() && {turn_id: started}), ...(attachments.length && {attachments})}
  // The service tier and active profile are recorded separately from turn_context.
  if (applied) {
    turn.applied = {...applied, model: turn.model, collaboration_mode: mode,
      reasoning_effort: turn.effort === undefined ? applied.reasoning_effort : turn.effort}
  }
  return { brief, turn, version, surface, earlyLimit, advanced }
}

export function promptFor(id, briefFile) {
  return '【Pirten 自动接续 ' + id + '】请用 UTF-8 读取「' + briefFile +
    '」。按 user 的要求和最新修正继续，用工作区文件及 Git 状态核对进度。' +
    '不要为接续读取或输出旧会话原始日志。' +
    '保留已有修改，遵守原授权，避免重复提交、发送或部署。已完成则直接报告。'
}
