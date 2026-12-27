import test from 'node:test'
import assert from 'node:assert/strict'
import { onProvider } from '../privacy.middleware.mjs'
import { promptFor } from '../handoff.mjs'

const reference = 'pirten_ref:' + 'v1:' + 'a-B_7'.repeat(10)
const own = 'pirten_ref:' + 'v1:' + 'q'.repeat(50)
const line = JSON.stringify({type: 'reasoning', encrypted_content: reference})
const context = {
  agent: 'codex', protocol: 'responses', provider: {id: 'p2'},
  options: {enabled: true, providers: ['p2', 'pirten'], protectTools: true}
}

test('Replayed tool output loses its copied references, never the live reasoning item', () => {
  const control = [
    {type: 'reasoning', id: 'rs_local', encrypted_content: own},
    {type: 'message', role: 'user', content: [{type: 'input_text', text: '继续'}]},
    {type: 'custom_tool_call', input: 'read', call_id: 'a'}
  ]
  const body = {input: [...structuredClone(control), {
    type: 'custom_tool_call_output', call_id: 'a', output: [
      {type: 'input_text', text: 'Script completed'},
      {type: 'input_text', text: [line, line, line].join('\r\n')},
      {type: 'input_image', image_url: 'data:image/png;base64,AAA='}
    ]
  }]}
  const result = onProvider(body, context)
  assert.deepEqual(result.input.slice(0, 3), control)
  const tool = result.input[3]
  assert.equal(tool.call_id, 'a')
  assert.equal(tool.output[0].text, 'Script completed')
  assert.equal(tool.output[2].image_url, 'data:image/png;base64,AAA=')
  assert.equal(tool.output[1].text.includes(reference), false)
  assert.equal(tool.output[1].text.split('\r\n').length, 3)
  for (const row of tool.output[1].text.split('\r\n')) {
    assert.equal(JSON.parse(row).encrypted_content, '[已移除历史引用]')
  }
  assert.equal(onProvider(result, context), undefined)
})

test('Selected Codex providers only, including old tool output replayed on later requests', () => {
  const body = () => ({input: [
    {type: 'function_call_output', output: 'before ' + reference + ' after'},
    {type: 'message', role: 'user', content: [{type: 'input_text', text: '再检查一下'}]}
  ]})
  for (const patch of [{agent:'other'}, {protocol:'chat'}, {provider:{id:'other'}},
    {options:{...context.options, enabled:false, protectTools:false}}]) {
    const original = body()
    assert.equal(onProvider(original, {...context, ...patch}), undefined)
    assert.deepEqual(original, body())
  }
  for (const id of ['pirten','p2']) {
    const result = onProvider(body(), {...context, provider:{id}, options:{...context.options, protectTools:false}})
    assert.equal(result.input[0].output, 'before [已移除历史引用] after')
  }
})

test('Handoff points to the brief and avoids a raw session log read', () => {
  const prompt = promptFor('example', 'local/brief.json')
  assert.match(prompt, /local\/brief\.json/)
  assert.match(prompt, /不要为接续读取或输出旧会话原始日志/)
})

test('Inline authentication headers in source and wrapped tool output are redacted locally', () => {
  const code = '    headers={"Authorization": "Bearer " + sampleVariable},'
  const content = [code, '45: headers = { authorization: "Basic demoValue" }',
    'const authorizationStatus = true', 'Authorization policies'].join('\r\n')
  const wrapped = JSON.stringify({exit_code:0, output:content})
  const body = {input:[
    {type:'function_call_output', output:content},
    {type:'custom_tool_call_output', output:[{type:'input_text', text:wrapped}]},
    {type:'custom_tool_call', input:code}
  ]}
  const original = structuredClone(body)
  assert.equal(onProvider(body, {...context, options:{...context.options, protectTools:false}}), undefined)
  assert.deepEqual(body, original)
  const result = onProvider(body, context)
  const masked = result.input[0].output
  assert.doesNotMatch(masked, /Bearer|Basic|sampleVariable|demoValue/)
  assert.doesNotMatch(masked.split('\r\n').slice(0, 2).join('\n'), /authorization|headers\s*=/i)
  assert.match(masked, /const authorizationStatus = true\r\nAuthorization policies/)
  assert.deepEqual(JSON.parse(result.input[1].output[0].text), {exit_code:0, output:masked})
  assert.equal(result.input[2].input, code)
  assert.equal(onProvider(result, context), undefined)
})

test('Header assignments and setters omit the full definition, including continued values', () => {
  const snippets = [
    'headers["Authorization"] = sessionValue',
    'headers.Authorization = buildValue()',
    'headers.set("Authorization", sessionValue)',
    'request.addHeader("Proxy-Authorization",\n  sessionValue)',
    '{"Authorization":\n  sessionValue}',
    '[log] headers.Authorization =\n  sessionValue',
    '  "Authorization":\r\n    "Bearer " +\r\n    sessionValue,',
    'curl -H "authorization: Bearer $sessionValue"',
    'Authorization: ' + 'Basic demoValue' + '==',
    '82: headers={"Authorization": f"Bearer {sessionValue}"},'
  ]
  for (const snippet of snippets) {
    const output = 'start\n' + snippet + '\nend'
    const body = {input:[{type:'function_call_output', output}]}
    const masked = onProvider(body, context)?.input[0].output
    assert.match(masked, /^start\n[\s\S]*\nend$/)
    assert.doesNotMatch(masked, /authorization|sessionValue|buildValue|bearer|demoValue/i)
    assert.equal(onProvider(body, context), undefined)
  }
})

test('Removing auth from JSON preserves nested output, nearby fields and ordinary text', () => {
  const sibling = 'sibling-demo-value'
  const output = JSON.stringify({status:200, headers:{Authorization:'Bearer demo', Accept:'application/json'},
    result:{output:'first\nheaders.Authorization = buildValue()\nlast'}, note:'Authorization policies',
    token:sibling}, null, 2)
  const body = {input:[{type:'custom_tool_call_output', output}]}
  const changed = JSON.parse(onProvider(body, context).input[0].output)
  assert.deepEqual(changed.headers, {Accept:'application/json'})
  assert.equal(changed.status, 200)
  assert.equal(changed.note, 'Authorization policies')
  assert.notEqual(changed.token, sibling)
  assert.match(changed.result.output, /^first\n[^\n]+\nlast$/)
  assert.doesNotMatch(changed.result.output, /authorization|buildValue/i)
})

test('Permission comparisons, type declarations and flags are ordinary tool output', () => {
  const source = [
    'if (state.authorization === false) showLogin()',
    'const allowed = user.authorization == null',
    'authorization === true && openPanel()',
    'const check = authorization => Boolean(authorization)',
    'type Session = { authorization: boolean; roles: string[] }',
    '  authorization: string;',
    'const flags = { authorization: false, enabled: true }'
  ].join('\n')
  for (const output of [source, JSON.stringify({authorization:false, state:{authorization:null}})]) {
    const body = {input:[{type:'function_call_output', output}]}
    assert.equal(onProvider(body, context), undefined)
    assert.equal(body.input[0].output, output)
  }
})

test('Structured redaction preserves the exact numeric text of nearby IDs and amounts', () => {
  const row = '{"headers":{"Authorization":"Bearer demo"},"id":1234567890123456789,"amount":15.2300}'
  const expected = '{"headers":{},"id":1234567890123456789,"amount":15.2300}'
  const item = {type:'function_call_output', output:row}
  onProvider({input:[item]}, context)
  assert.equal(item.output, expected)
})

test('Masking credentials on individual JSON lines keeps quotes, commas and adjacent values', () => {
  const sample = 'local sample'
  const output = JSON.stringify({token:sample, status:200, cookie:sample}, null, 2)
  const item = {type:'function_call_output', output}
  onProvider({input:[item]}, context)
  const masked = JSON.parse(item.output)
  assert.equal(masked.status, 200)
  assert.equal(typeof masked.token, 'string')
  assert.equal(typeof masked.cookie, 'string')
  assert.ok(!item.output.includes(sample))
  assert.equal(onProvider({input:[item]}, context), undefined)
})

test('A JSON result in a command log keeps the rest of the row after redaction', () => {
  const row = '{"Authorization":"Bearer demo","id":1234567890123456789,"status":200}'
  const expected = '{"id":1234567890123456789,"status":200}'
  for (const [source, masked] of [[row, expected], ['first\r\n' + row + '\r\nlast', 'first\r\n' + expected + '\r\nlast']]) {
    const item = {type:'function_call_output', output:JSON.stringify({exit_code:0, output:source})}
    onProvider({input:[item]}, context)
    assert.deepEqual(JSON.parse(item.output), {exit_code:0, output:masked})
    assert.equal(onProvider({input:[item]}, context), undefined)
  }
})
