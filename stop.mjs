// Stop automatic continuation after a supplier rejects one. Only a handoff that
// was actually sent counts; delivery failures of this plugin never do.
import { createReadStream } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { createInterface } from 'node:readline'
import path from 'node:path'
import { branchPrompt, findRollout, handoffTag, isLimitError, isLocalCodexUsage, sessionSurface, userText } from './handoff.mjs'

// Rate limits, timeouts and client cancellations say nothing about the request.
const transient = new Set([408, 409, 425, 429, 499])
const minimumReplies = 3
const file = home => path.join(home, 'pirten-handoff', 'stopped.json')

function category(text) {
  if (isLimitError(text)) return 'early-limit'
  if (/占位符|脱敏代理/.test(text)) return 'masking-placeholder'
  if (/历史上下文引用|invalid_vault_reference/.test(text)) return 'invalid-reference'
  return 'rejected'
}

function rejectionRow(row, providers) {
  if (!providers.has(row?.provider) || row.kind || !isLocalCodexUsage(row) ||
      (row.ep || '').split(' → ')[0] !== '/v1/responses' || row.err_type === 'agent_canceled') return false
  const rejected = status => status >= 400 && status < 500 && !transient.has(status)
  return rejected(row.status) && (row.upstream_status === undefined || rejected(row.upstream_status))
}

// A continuation that was refused before the user typed anything of their own.
export async function rejectedContinuation(home, row, providers) {
  if (!rejectionRow(row, providers)) return
  const ended = Date.parse(row.t) + Number(row.ms)
  if (!Number.isFinite(ended)) return
  let rollout
  try { rollout = await findRollout(home, row.session) } catch (error) {
    if (error.code === 'ENOENT') return
    throw error
  }
  if (!rollout) return
  let continuation = false, first = true, replies = 0
  const lines = createInterface({input: createReadStream(rollout), crlfDelay: Infinity})
  for await (const line of lines) {
    let record
    try { record = JSON.parse(line) } catch { continue }
    const item = record.payload
    if (record.type === 'session_meta' && !sessionSurface(item, row.session)) return
    if (Date.parse(record.timestamp) > ended) continue
    if (record.type === 'token_usage_record') replies++
    if (record.type !== 'response_item' || item.type !== 'message' || item.role !== 'user') continue
    const text = userText(item)
    if (!text && !item.content.some(part => part.type === 'input_image')) continue
    if (continuation) return // the user has taken over
    if (first && text === branchPrompt) {
      first = false
      continue
    }
    if (!handoffTag.test(text)) return
    continuation = true
  }
  if (!continuation) return
  const reason = category(String(row.err || ''))
  // A session that did real work before reaching its limit is a normal chain.
  if (reason === 'early-limit' && replies >= minimumReplies) return
  return {session: row.session, category: reason}
}

export async function recordStop(home, rejection, now = Date.now()) {
  await mkdir(path.dirname(file(home)), {recursive: true, mode: 0o700})
  await writeFile(file(home), JSON.stringify({...rejection, at: now}), {mode: 0o600})
}

// The settings page resumes by saving a later timestamp.
export async function isStopped(home, resumedAt) {
  try {
    const record = JSON.parse(await readFile(file(home), 'utf8'))
    return record.at > (Number(resumedAt) || 0)
  } catch (error) {
    if (error.code === 'ENOENT' || error instanceof SyntaxError) return false
    throw error
  }
}
