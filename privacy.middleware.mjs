// Magpie calls this after native masking, once for each upstream attempt.
// Never store values or try to undo native placeholders.
const hidden = '[已隐藏敏感值]'
// Match Magpie's lowercase base32 suffix, not arbitrary template variables.
const nativeMarker = /\{\{[A-Z][A-Z0-9_]*_[a-z2-7]{8}\}\}/g
// An IP alias is a complete host label. It may be followed by a port or
// punctuation, but a matching substring of a real domain is ordinary text.
const ipAlias = /(^|[^\w.-])public-ip-[a-z]{8}(?![\w-]|\.[\w-])/gi
const variable = /^(?:\$\{[\w.:-]+\}|\$(?:env:)?[A-Z_][A-Z0-9_]*|%\w+%|[*•]+)$/
const assignment = /^([ \t]*(?:[-*+|>][ \t]+)?(?:export[ \t]+|set[ \t]+)?["']?(?:[a-z0-9_.-]+[_.-])?(?:secret|passphrase|passwd|password|pwd|token|api[_-]?key|private[_-]?key|client[_-]?secret|access[_-]?key(?:[_-]?(?:id|secret))?|connection[_-]?string|database[_-]?url|db[_-]?(?:host|user|username|url)|ssh[_-]?(?:host|user)|redis[_-]?(?:host|url)|authorization|cookie|x-api-key|x-auth-token|登录口令|登录密码|数据库密码|数据库用户|服务器账号|运维账号|访问密钥|管理后台地址|服务器地址|内网地址|堡垒机地址|生产环境地址|测试环境地址)["']?[ \t]*(?:[:=：]|\|)[ \t]*)([^\r\n]+)/gim
const sshTarget = /(\b(?:ssh|scp|sftp|rsync)[ \t]+[^\r\n|;&]{0,240}?\b)([a-z0-9_.-]+@[a-z0-9_.-]+)(?=[:\s'"]|$)/gi
const remote = /^([ \t]*[\w.-]+[ \t]+)(\S+)([ \t]+\((?:fetch|push)\)[ \t]*\r?$)/gim
const privateKey = /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----|$)/g

// Keep reversible mappings through the normal tool pass. The optional final
// pass can then omit them from the selected provider's copy only.
function maskValue(value) {
  const markers = value.match(nativeMarker)
  return markers ? markers.join(' ') : hidden
}

function maskAssignment(line, prefix, value) {
  // A comparison at the start of a source line also looks like an assignment.
  if (/\bauthorization\s*=$/i.test(prefix) && /^[=>]/.test(value)) return line
  const jsonString = /^\s*"[^"]+"\s*:\s*$/.test(prefix) && /^("(?:[^"\\]|\\.)*")(\s*,?\s*)$/.exec(value)
  const trimmed = jsonString ? jsonString[1] : value.trim()
  const plain = trimmed.replace(/^[\x60"']|[\x60"']$/g, '')
  if (!plain || variable.test(plain) || plain === hidden) return line
  // Keep source references and declarations usable, including common env lookups.
  if (/^(?:(?:process\.env|import\.meta\.env|os\.environ)(?:\.\w+|\[["']\w+["']\])|(?:os\.getenv|System\.getenv)\(["']\w+["']\)|string|boolean|number|null|undefined|true|false)[,;]?$/i.test(plain)) return line
  const masked = maskValue(plain)
  if (masked === plain) return line
  return prefix + (jsonString ? JSON.stringify(masked) + jsonString[2] : masked)
}

// Tool text can contain a verbatim copy of a different thread's JSONL.
// These are plain text copies, not the active reasoning.encrypted_content.
// Keep the reference prefix out of the replacement as well.
const copiedReference = /pirten_ref:v[0-9]+:[A-Za-z0-9_-]+={0,2}/g
// Drop the complete header definition. Keeping the key and trying to parse
// just the secret leaves parts of interpolations and multiline expressions.
const headerKey = /^(?:proxy-)?authorization$/i
const headerAssignment = /\b(?:proxy-)?authorization\b(?:\\?["'\x60])?(?:\s*\])?\s*(?:[:：]|=(?![=>]))(?![ \t]*(?:string|boolean|number|true|false|null|undefined)[ \t]*(?:[,;}]|$))/i
const headerSetter = /\b(?:(?:set|add|append)(?:request)?(?:header)?|header)\s*\(\s*(?:\\?["'\x60]|HttpHeaders\.)(?:proxy-)?authorization(?:\\?["'\x60])?\s*,/i

// A command transcript can wrap a pretty-printed object or array in log lines.
// Match standalone delimiters at the same indentation, then validate with JSON.parse.
function maskLogRecords(text) {
  if (!text.includes('\n')) return text
  const lines = /^[ \t]*[\[{][ \t]*\r?$|^[ \t]*[\]}][ \t]*\r?$/gm
  let start, indent, end = 0, result = ''
  for (const hit of text.matchAll(lines)) {
    const space = hit[0].search(/\S/)
    if (/[\[{]/.test(hit[0])) {
      if (start === undefined || space <= indent) {
        start = hit.index + space
        indent = space
      }
    } else if (start !== undefined && space === indent) {
      const stop = hit.index + space + 1
      const record = text.slice(start, stop)
      const masked = maskHeaderJson(record)
      if (masked !== undefined && masked !== record) {
        result += text.slice(end, start) + masked
        end = stop
      }
      start = undefined
    }
  }
  return end ? result + text.slice(end) : text
}

function maskHeaders(text) {
  if (!/authorization/i.test(text)) return text
  const result = maskHeaderJson(text)
  if (result !== undefined) return result
  text = maskLogRecords(text)

  let continued = false
  return text.replace(/[^\r\n]+/g, line => {
    if (!line.trim()) return line
    if (!continued && line !== text && /authorization/i.test(line)) {
      const row = maskHeaderJson(line)
      if (row !== undefined) return row
    }
    const field = headerAssignment.exec(line) || headerSetter.exec(line)
    if (!continued && !field) return line
    const value = field ? line.slice(field.index + field[0].length) : line
    continued = !value.trim() || /[+\\(]\s*$/.test(value)
    return maskValue(line)
  })
}

// Remove the header name too. Keep markers on their original record, even
// when the record already has a field named like the redaction label.
function maskHeaderFields(record) {
  const keys = Object.keys(record)
  const sensitive = key => headerKey.test(key) && record[key] !== null && typeof record[key] !== 'boolean'
  if (!keys.some(sensitive)) return record

  const cleaned = Object.create(null)
  let index = 0
  for (const key of keys) {
    const value = record[key]
    if (!sensitive(key)) {
      cleaned[key] = value
      continue
    }
    const masked = maskValue(typeof value === 'string' ? value : JSON.stringify(value))
    if (masked === hidden) continue
    let label
    do {
      index++
      label = hidden + index
    } while (Object.prototype.hasOwnProperty.call(record, label))
    cleaned[label] = masked
  }
  return cleaned
}

// Magpie's engine has neither JSON.rawJSON nor the reviver's source text, so
// number literals cross the round trip as tagged strings. This keeps long IDs
// and decimal amounts verbatim.
const numberTag = '\u0000pirten-number:'
const jsonToken = /"(?:[^"\\]|\\.)*"|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g
const taggedNumber = /"\\u0000pirten-number:([-+.\deE]+)"/g

// Only a complete JSON result can be handled separately from surrounding log lines.
function maskHeaderJson(text, cleanString = maskHeaders) {
  if (!/^\s*[\[{"]/.test(text)) return
  let changed = false
  try {
    JSON.parse(text) // Tagging numbers must never turn invalid text into JSON.
    const tagged = text.replace(jsonToken, token => token[0] === '"' ? token : JSON.stringify(numberTag + token))
    const result = JSON.parse(tagged, (key, value) => {
      if (value && typeof value === 'object' && !Array.isArray(value)) {
        const masked = maskHeaderFields(value)
        if (masked !== value) changed = true
        return masked
      }
      if (typeof value !== 'string' || value.startsWith(numberTag) || headerKey.test(key)) return value
      // Compacting JSON must not hide a sibling credential from the assignment rule below.
      if (key && (key + '=' + value).search(assignment) === 0) {
        const masked = maskAssignment(value, '', value)
        if (masked !== value) {
          changed = true
          return masked
        }
      }
      const masked = cleanString(value)
      if (masked !== value) changed = true
      return masked
    })
    return changed ? JSON.stringify(result).replace(taggedNumber, '$1') : text
  } catch { /* A partial result stays in the multiline header scan. */ }
}

function protect(text, maskSecrets) {
  if (typeof text !== 'string' || !text) return text
  if (text.includes('pirten_ref:')) text = text.replace(copiedReference, '[已移除历史引用]')
  if (!maskSecrets) return text
  let out = text.includes('PRIVATE KEY') ? text.replace(privateKey, maskValue) : text
  out = maskHeaders(out)
  out = out.replace(assignment, maskAssignment)
  if (out.includes('@')) out = out.replace(sshTarget, '$1' + hidden)
  if (out.includes('(fetch)') || out.includes('(push)')) {
    out = out.replace(remote, (_, prefix, url, suffix) => prefix + maskValue(url) + suffix)
  }
  return out
}

// The same literal may appear in a later assertion without the header name.
// Native masking may already have replaced the first copy, so hiding the
// complete script is safer than trying to reconstruct a value from a marker.
function protectCommand(text) {
  if (headerAssignment.test(text) || headerSetter.test(text)) return maskValue(text)
  return protect(text, true)
}

// Operate on decoded command strings, not on the serialized argument envelope.
function protectArguments(text, jsonRequired) {
  if (typeof text !== 'string' || !text) return text
  const parsed = maskHeaderJson(text, protectCommand)
  if (parsed !== undefined) return parsed
  const next = protectCommand(text)
  if (!jsonRequired || next === text) return next
  return JSON.stringify({ redacted: maskValue(text) })
}

const isText = part => part && (part.type === 'input_text' || part.type === 'text' || part.type === 'output_text')

function metadata(value) {
  if (typeof value !== 'string') return value || {}
  try { return JSON.parse(value) || {} } catch { return {} }
}

function childRequest(body, ctx) {
  if (ctx.kind === 'collab_spawn') return true
  const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-7[a-f0-9]{3}-[a-f0-9]{4}-[a-f0-9]{12}$/i
  for (const raw of [body.client_metadata, body.metadata]) {
    const client = metadata(raw)
    const turn = metadata(client['x-codex-turn-metadata'])
    const thread = turn.thread_id || client.thread_id
    const session = turn.session_id || client.session_id || ctx.session
    if (uuid.test(thread) && uuid.test(session) && thread !== session) return true
  }
  return false
}

// Codex puts the assignment and the result notification in user-role items.
// Redact the decoded result, keeping the notification envelope and agent ID.
function delegatedText(text, child, secrets) {
  if (typeof text !== 'string') return text
  const notice = /^(\s*<subagent_notification>\s*)([\s\S]*?)(\s*<\/subagent_notification>\s*)$/.exec(text)
  if (notice) {
    const clean = value => protect(value, secrets)
    const result = secrets ? maskHeaderJson(notice[2], clean) : undefined
    return notice[1] + (result ?? clean(notice[2])) + notice[3]
  }
  if (!child) return text
  const structured = secrets ? maskHeaderJson(text, value => protect(value, true)) : undefined
  return structured ?? protect(text, secrets)
}

// Use the latest Codex environment, never a guessed workspace or a directory
// from a tool transcript. Commands may contain JSON-escaped Windows paths.
function workingDirectoryPattern(input) {
  if (!Array.isArray(input)) return
  for (let i = input.length - 1; i >= 0; i--) {
    const item = input[i]
    if (item?.role !== 'user') continue
    const parts = Array.isArray(item.content) ? item.content : [item.content]
    for (const part of parts) {
      const text = typeof part === 'string' ? part : part?.text
      if (typeof text !== 'string' || !text.trimStart().startsWith('<environment_context>')) continue
      const cwd = /<cwd>([^<\r\n]+)<\/cwd>/.exec(text)?.[1]?.trim()
      if (!cwd || cwd.length > 1024 || !cwd.match(nativeMarker)) return
      if (!/^(?:[a-z]:[\\/]|\/|\{\{LOCAL_ROOT_)/i.test(cwd)) return
      const paths = [cwd, JSON.stringify(cwd).slice(1, -1), cwd.replace(/\\/g, '/')]
      const variants = paths.map(p => p.replace(/[.*+?^$()|{}[\]\\]/g, '\\$&'))
      return new RegExp('(^|[\\s"\'=:(>「])(?:' + variants.join('|') +
        ')(?=$|[\\\\/\\s"\'<)」,;])', 'g')
    }
  }
}

// Masking precedes onProvider. Magpie inspects the resulting body again,
// including nested tool definitions. Leave protocol references and sealed
// data intact. No access to original values or changes to the reply stream.
const opaqueField = /^(?:encrypted_content|signature|thoughtSignature|thought_signature|reasoning_opaque|image_url|file_data|audio|id|ids|model|role|type|namespace|server_label|server_name|prompt_cache_key|continuation_token)$|_(?:id|ids)$/

function protectMagpieValues(body) {
  const cwd = workingDirectoryPattern(body.input)
  const pending = [body]
  let changed = 0
  while (pending.length) {
    const object = pending.pop()
    for (const key of Object.keys(object)) {
      const value = object[key]
      if (value && typeof value === 'object') {
        pending.push(value)
        continue
      }
      if (typeof value !== 'string' || opaqueField.test(key)) continue
      let clean = value
      // The existing non-reversible label is safe inside serialized strings.
      // Replacing spans directly preserves JSON escaping and numeric literals.
      if (value.includes('{{')) {
        if (cwd) clean = clean.replace(cwd, '$1.')
        clean = clean.replace(nativeMarker, hidden)
      }
      if (/public-ip-/i.test(clean)) clean = clean.replace(ipAlias, '$1' + hidden)
      if (clean !== value) {
        object[key] = clean
        changed++
      }
    }
  }
  return changed
}

export function onProvider(body, ctx) {
  const options = ctx.options || {}
  if (ctx.protocol !== 'responses' || ctx.agent !== 'codex') return
  // Older installs only stored protectTools for all three categories.
  const maskTools = options.protectTools !== false
  const maskReplies = options.protectReplies ?? maskTools
  const maskSubagents = options.protectSubagents ?? maskTools
  const magpie = options.protectMagpie === true
  const handoff = options.enabled !== false
  const cleanHistory = maskTools || maskReplies || maskSubagents || handoff
  if (!cleanHistory && !magpie) return
  const ids = Array.isArray(options.providers) ? options.providers : [options.provider]
  const id = ctx.provider && ctx.provider.id
  if (!id || !ids.includes(id) || !body || typeof body !== 'object') return
  const input = Array.isArray(body.input) ? body.input : []
  const child = (maskSubagents || handoff) && childRequest(body, ctx)
  const changed = { results: 0, calls: 0, replies: 0, delegated: 0 }
  // Handoff still removes copied references from results and delegated text.
  const filters = {
    results: text => protect(text, maskTools),
    calls: (text, field) => protectArguments(text, field === 'arguments'),
    replies: text => protect(text, true),
    delegated: text => delegatedText(text, child, maskSubagents)
  }
  const clean = (holder, field, kind) => {
    const next = filters[kind](holder[field], field)
    if (next === holder[field]) return
    holder[field] = next
    changed[kind]++
  }
  const cleanText = (item, field, kind) => {
    const value = item[field]
    if (typeof value === 'string') clean(item, field, kind)
    else if (Array.isArray(value)) {
      for (const part of value) if (isText(part)) clean(part, 'text', kind)
    }
  }
  for (const item of cleanHistory ? input : []) {
    if (!item) continue
    if (item.type === 'function_call_output' || item.type === 'custom_tool_call_output') {
      if (maskTools || handoff) cleanText(item, 'output', 'results')
    } else if (item.role === 'user') {
      if (maskSubagents || handoff) cleanText(item, 'content', 'delegated')
    } else if (maskTools && item.type === 'custom_tool_call') {
      clean(item, 'input', 'calls')
    } else if (maskTools && item.type === 'function_call') {
      clean(item, 'arguments', 'calls')
    } else if (maskReplies && item.role === 'assistant') {
      cleanText(item, 'content', 'replies')
    }
  }
  const { results, calls, replies, delegated } = changed
  const fields = magpie ? protectMagpieValues(body) : 0
  if (!results && !calls && !replies && !delegated && !fields) return
  // Counts only. This is how a live run can be confirmed without test requests.
  const session = typeof ctx.session === 'string' && /^[a-f0-9]{8}-/i.test(ctx.session) ? ctx.session.slice(0, 8) : '-'
  const counts = `results=${results} calls=${calls} replies=${replies} delegated=${delegated}`
  console.info?.('[pirten-privacy]', session, magpie ? counts + ' magpie=' + fields : counts)
  return body
}
