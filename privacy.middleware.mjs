// Magpie calls this after native masking, once for each upstream attempt.
// Never store values or try to undo native placeholders.
const hidden = '[已隐藏敏感值]'
const nativeValue = /^\{\{[A-Z][A-Z0-9_]*_[A-Za-z0-9]{8}\}\}$/
const variable = /^(?:\$\{[\w.:-]+\}|\$(?:env:)?[A-Z_][A-Z0-9_]*|%\w+%|[*•]+)$/
const assignment = /^([ \t]*(?:[-*+|>][ \t]+)?(?:export[ \t]+|set[ \t]+)?["']?(?:[a-z0-9_.-]+[_.-])?(?:secret|passphrase|passwd|password|pwd|token|api[_-]?key|private[_-]?key|client[_-]?secret|access[_-]?key(?:[_-]?(?:id|secret))?|connection[_-]?string|database[_-]?url|db[_-]?(?:host|user|username|url)|ssh[_-]?(?:host|user)|redis[_-]?(?:host|url)|authorization|cookie|x-api-key|x-auth-token|登录口令|登录密码|数据库密码|数据库用户|服务器账号|运维账号|访问密钥|管理后台地址|服务器地址|内网地址|堡垒机地址|生产环境地址|测试环境地址)["']?[ \t]*(?:[:=：]|\|)[ \t]*)([^\r\n]+)/gim
const sshTarget = /(\b(?:ssh|scp|sftp|rsync)[ \t]+[^\r\n|;&]{0,240}?\b)([a-z0-9_.-]+@[a-z0-9_.-]+)(?=[:\s'"]|$)/gi
const remote = /^([ \t]*[\w.-]+[ \t]+)(\S+)([ \t]+\((?:fetch|push)\)[ \t]*\r?$)/gim
const privateKey = /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----|$)/g

function maskAssignment(line, prefix, value) {
  const trimmed = value.trim()
  const plain = trimmed.replace(/^[\x60"']|[\x60"']$/g, '')
  if (!plain || nativeValue.test(plain) || variable.test(plain) || plain === hidden) return line
  // Keep source references and declarations usable, including common env lookups.
  if (/^(?:(?:process\.env|import\.meta\.env|os\.environ)(?:\.\w+|\[["']\w+["']\])|(?:os\.getenv|System\.getenv)\(["']\w+["']\)|string|boolean|number|null|undefined|true|false)[,;]?$/i.test(plain)) return line
  return prefix + hidden
}

// Tool text can contain a verbatim copy of a different thread's JSONL.
// These are plain text copies, not the active reasoning.encrypted_content.
// Keep the reference prefix out of the replacement as well.
const copiedReference = /pirten_ref:v[0-9]+:[A-Za-z0-9_-]+={0,2}/g
// Source listings often put the header inside a dict, after a line number,
// or concatenate the scheme with a variable. Redact the value expression.
const inlineAuth = /(\b(?:proxy-)?authorization["'\x60]?[ \t]*[:=][ \t]*)(?:[frb]{1,2})?(["'\x60])?(?:bearer|basic)\b[^\r\n,}]*/gi

function maskHeaders(text) {
  if (!/authorization/i.test(text)) return text
  // Keep the exec result envelope valid and preserve the other output lines.
  if (text.trimStart().startsWith('{') && text.includes('"output"')) {
    try {
      const result = JSON.parse(text)
      if (typeof result.output === 'string') {
        const output = redactHeaderValues(result.output)
        if (output !== result.output) return JSON.stringify({...result, output})
      }
    } catch { /* Plain text starting with a brace is still a source listing. */ }
  }
  return redactHeaderValues(text)
}

function redactHeaderValues(text) {
  return text.replace(inlineAuth, (_, prefix, quote = '') => prefix + quote + hidden + quote)
}

function protect(text, maskSecrets) {
  if (typeof text !== 'string' || !text) return text
  if (text.includes('pirten_ref:')) text = text.replace(copiedReference, '[已移除历史引用]')
  if (!maskSecrets) return text
  let out = text.includes('PRIVATE KEY') ? text.replace(privateKey, hidden) : text
  out = maskHeaders(out)
  out = out.replace(assignment, maskAssignment)
  if (out.includes('@')) out = out.replace(sshTarget, '$1' + hidden)
  if (out.includes('(fetch)') || out.includes('(push)')) out = out.replace(remote, '$1' + hidden + '$3')
  return out
}

export function onProvider(body, ctx) {
  const options = ctx.options || {}
  if (ctx.protocol !== 'responses' || ctx.agent !== 'codex') return
  const maskSecrets = options.protectTools !== false
  if (!maskSecrets && options.enabled === false) return
  const ids = Array.isArray(options.providers) ? options.providers : [options.provider]
  const id = ctx.provider && ctx.provider.id
  if (!id || !ids.includes(id) || !body || !Array.isArray(body.input)) return
  let changed = false
  for (const item of body.input) {
    if (!item || (item.type !== 'function_call_output' && item.type !== 'custom_tool_call_output')) continue
    if (typeof item.output === 'string') {
      const next = protect(item.output, maskSecrets)
      if (next !== item.output) {
        item.output = next
        changed = true
      }
    } else if (Array.isArray(item.output)) {
      for (const part of item.output) {
        if (!part || (part.type !== 'input_text' && part.type !== 'text' && part.type !== 'output_text')) continue
        const next = protect(part.text, maskSecrets)
        if (next !== part.text) {
          part.text = next
          changed = true
        }
      }
    }
  }
  if (changed) return body
}
