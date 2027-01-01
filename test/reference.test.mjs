import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { onProvider } from '../privacy.middleware.mjs'
import { promptFor } from '../handoff.mjs'

const reference = 'pirten_ref:' + 'v1:' + 'a-B_7'.repeat(10)
const own = 'pirten_ref:' + 'v1:' + 'q'.repeat(50)
const line = JSON.stringify({type: 'reasoning', encrypted_content: reference})
// A thread from before model output stopped being rewritten by default.
const context = {
  agent: 'codex', protocol: 'responses', provider: {id: 'p2'}, session: '01a00000-0000-7000-8000-000000000001',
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

const scheme = ['Be', 'arer'].join('')
const basic = ['Ba', 'sic'].join('')

test('Inline authentication headers in source and wrapped tool output are redacted locally', () => {
  const code = '    headers={"Authorization": "' + scheme + ' " + sampleVariable},'
  const content = [code, '45: headers = { authorization: "' + basic + ' demoValue" }',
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
  assert.equal(result.input[2].input, '[已隐藏敏感值]')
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
    '  "Authorization":\r\n    "' + scheme + ' " +\r\n    sessionValue,',
    'curl -H "authorization: ' + scheme + ' $sessionValue"',
    'Authorization: ' + basic + ' demoValue' + '==',
    '82: headers={"Authorization": f"' + scheme + ' {sessionValue}"},'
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
  const output = JSON.stringify({status:200, headers:{Authorization:scheme + ' demo', Accept:'application/json'},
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
  const row = '{"headers":{"Authorization":"' + scheme + ' demo"},"id":1234567890123456789,"amount":15.2300}'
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
  const row = '{"Authorization":"' + scheme + ' demo","id":1234567890123456789,"status":200}'
  const expected = '{"id":1234567890123456789,"status":200}'
  for (const [source, masked] of [[row, expected], ['first\r\n' + row + '\r\nlast', 'first\r\n' + expected + '\r\nlast']]) {
    const item = {type:'function_call_output', output:JSON.stringify({exit_code:0, output:source})}
    onProvider({input:[item]}, context)
    assert.deepEqual(JSON.parse(item.output), {exit_code:0, output:masked})
    assert.equal(onProvider({input:[item]}, context), undefined)
  }
})

// Stand-ins for two values already masked by Magpie, before the provider middleware runs.
const first = '{{' + 'LOCAL_SAMPLE_a2b3c4d5' + '}}'
const second = '{{' + 'SAMPLE_67abcdef' + '}}'

test('Magpie protection removes reversible values only on the opted-in provider copy', () => {
  const unselected = {id:'other'}
  const body = {input:[{role:'user',content:first}], instructions:'before ' + second}
  const off = {...context.options, enabled:false, protectTools:false}
  const options = {...off, protectMagpie:true}
  for (const patch of [{options:off}, {options:{...off,protectMagpie:false}},
    {provider:unselected}, {agent:'claude'}, {protocol:'chat'}, {options:{...options,providers:[]}}]) {
    const copy = structuredClone(body)
    assert.equal(onProvider(copy, {...context,options,...patch}),undefined)
    assert.deepEqual(copy, body)
  }
  for (const id of ['pirten','p2']) {
    const ctx = {...context,options,provider:{id}}
    const copy = structuredClone(body)
    assert.ok(onProvider(copy,ctx))
    assert.ok(copy.input[0].content.trim())
    assert.ok(!JSON.stringify(copy).includes(first) && !JSON.stringify(copy).includes(second))
    assert.equal(onProvider(copy,ctx),undefined)
    const plain = {input:'prefix ' + first + ' end'}
    assert.ok(onProvider(plain,ctx))
    assert.ok(plain.input.startsWith('prefix ') && plain.input.endsWith(' end') && !plain.input.includes(first))
  }
})

test('the full Responses body includes tool schemas, nested user notifications and structured output', () => {
  const ctx = {...context,options:{...context.options,protectMagpie:true}}
  const preserved = '{{template}} {{NAME_0189abcd}} {{not_a_native_value}}'
  const notice = JSON.stringify({agent_id:'child',status:{completed:'see ' + first}})
  const args = '{"id":1234567890123456789,"price":1.20,"path":"' + second + '"}'
  const body = {
    instructions:'Read ' + first, metadata:{note:second},
    tools:[{type:'function', name:'read', parameters:{type:'object',properties:{
      path:{type:'string',description:'Read ' + second}, name:{description:first}}}}],
    input:[
      {role:'developer',content:[{type:'input_text',text:preserved + ' ' + second}]},
      {role:'user',content:'<subagent_notification>\n' + notice + '\n</subagent_notification>'},
      {type:'function_call',name:'read',call_id:'a',arguments:args},
      {type:'function_call_output',call_id:'a',output:[{type:'input_text',text:first}]},
      {type:'custom_tool_call',call_id:'b',input:'read ' + second},
      {type:'custom_tool_call_output',call_id:'b',output:{items:[{text:first}]}},
      {type:'reasoning',encrypted_content:own,summary:[{type:'summary_text',text:first}]},
      {role:'assistant',content:[{type:'output_text',text:second}]}
    ]
  }
  assert.ok(onProvider(body,ctx))
  assert.ok(!JSON.stringify(body).includes(first) && !JSON.stringify(body).includes(second))
  assert.ok(body.input[0].content[0].text.startsWith(preserved))
  assert.equal(JSON.parse(body.input[1].content.split('\n')[1]).agent_id,'child')
  assert.equal(typeof JSON.parse(body.input[2].arguments).path,'string')
  assert.ok(body.input[2].arguments.includes('1234567890123456789,"price":1.20'))
  assert.deepEqual(body.input.slice(2,6).map(i => i.call_id),['a','a','b','b'])
  assert.equal(body.input[6].encrypted_content,own)
  assert.equal(onProvider(body,ctx),undefined)
})

test('Magpie protection recognizes only the actual working directory, including serialized Windows paths', () => {
  const ctx = {...context,options:{...context.options,protectMagpie:true}}
  const root = '{{' + 'LOCAL_ROOT_abcd2345' + '}}'
  for (const cwd of [root, 'D:\\work (1)\\' + first]) {
    const item = {type:'function_call', arguments:JSON.stringify({cwd, file:cwd+'\\src\\app.js', other:cwd+'-old'})}
    const body = {input:[{role:'user',content:[{type:'input_text',text:
      '<environment_context>\n<cwd>' + cwd + '</cwd>\n</environment_context>'}]},item]}
    assert.ok(onProvider(body,ctx))
    const result = JSON.parse(item.arguments)
    assert.equal(result.cwd,'.')
    assert.equal(result.file,'.\\src\\app.js')
    assert.notEqual(result.other,'.-old')
    assert.ok(!JSON.stringify(body).includes(root) && !JSON.stringify(body).includes(first))
  }
})

test('Magpie protection leaves media, signatures, call references and ordinary text untouched', () => {
  const ctx = {...context,options:{...context.options,protectMagpie:true}}
  const body = {input:[
    {type:'message',role:'user',content:[{type:'input_image',image_url:'data:image/png;base64,AAA='}]},
    {type:'reasoning',encrypted_content:first,signature:second},
    {type:'function_call_output',call_id:first,output:'normal {{template}}'}
  ]}
  const copy = structuredClone(body)
  assert.equal(onProvider(copy,ctx),undefined)
  assert.deepEqual(copy,body)
})

test('Magpie IP aliases are removed at host boundaries only', () => {
  const host = 'public-ip-' + 'abcdefgh'
  const ordinary = ['my-' + host, host + '.example', 'service.' + host, host + '_test', 'abcdefgh'].join(' ')
  const body = {input:[{role:'user',content:ordinary + '\n' + host + ':443 ' + host.toUpperCase() + '.'}]}
  const original = structuredClone(body)
  assert.equal(onProvider(body, context),undefined)
  assert.deepEqual(body,original)
  const ctx = {...context,options:{...context.options,protectMagpie:true}}
  assert.ok(onProvider(body,ctx))
  const [kept, masked] = body.input[0].content.split('\n')
  assert.equal(kept,ordinary)
  assert.ok(!masked.toLowerCase().includes(host) && masked.includes(':443'))
  assert.equal(onProvider(body,ctx),undefined)
})

function checkPlaceholders(source, expected) {
  const item = {type:'function_call_output', output:source}
  const body = {input:[item]}
  onProvider(body, context)
  assert.doesNotMatch(item.output, /authorization|bearer|basic|rawSample|invalid_marker/i)
  assert.deepEqual(item.output.match(/\{\{[^{}]+\}\}/g) || [], expected)
  assert.equal(onProvider(body, context), undefined)
  return item.output
}

test('Headers retain only native placeholders, including repeated and continued values', () => {
  const source = [
    'before',
    'Authorization: ' + first,
    'headers.set("Proxy-Authorization",',
    '  "' + scheme + ' " + ' + second + ' +',
    '  rawSample + ' + first + ')',
    'curl -H "Authorization: ' + basic + ' ' + first + ' rawSample ' + second + '"',
    'Authorization: {{invalid_marker}} {{INVALID_012389AB}} rawSample',
    'after'
  ].join('\r\n')
  const output = checkPlaceholders(source, [first, second, first, first, second])
  const lines = output.split('\r\n')
  assert.equal(lines.length, 8)
  assert.equal(lines[0], 'before')
  assert.equal(lines[7], 'after')
  assert.equal(lines[1], first)
  assert.equal(lines[3].trim(), second)
  assert.equal(lines[4].trim(), first)
})

test('Nested JSON keeps native placeholders with their record and leaves siblings intact', () => {
  const label = checkPlaceholders('Authorization: rawSample', [])
  const headers = {Authorization:scheme + ' ' + first, [label + '1']:'existing', Accept:'text/plain',
    'Proxy-Authorization':['rawSample', second], Cookie:'rawSample ' + first}
  const row = JSON.stringify({headers, id:42, token:second})
  const input = JSON.stringify({output:'start\n' + row + '\nend', status:200})
  const result = JSON.parse(checkPlaceholders(input, [first, second, first, second]))
  assert.equal(result.status, 200)
  const record = JSON.parse(result.output.split('\n')[1])
  assert.equal(record.id, 42)
  assert.equal(record.headers.Accept, 'text/plain')
  assert.equal(record.headers[label + '1'], 'existing')
  assert.equal(record.headers.Cookie, first)
  assert.equal(record.token, second)
  assert.ok(Object.values(record.headers).includes(second))
})

// The gateway scans tool calls too. Only build the dummy block inside the test.
function boundary(tag) {
  const edge = '-'.repeat(5)
  return edge + tag + ' PRIVATE KEY' + edge
}

test('Reading the test source cannot trigger the native private key rule', async () => {
  const source = await readFile(new URL(import.meta.url), 'utf8')
  assert.equal(source.includes(boundary('BEGIN')), false)
})

test('Other masking rules keep the native markers without forwarding unmasked fragments', () => {
  const source = [
    'token=rawSample-' + first + '-' + second,
    'origin\t' + first + ' (fetch)',
    'origin\trawSample/' + second + ' (push)',
    boundary('BEGIN'), first, 'rawSample', boundary('END')
  ].join('\n')
  const output = checkPlaceholders(source, [first, second, first, second, first])
  assert.ok(output.includes('origin\t' + first + ' (fetch)'))
  const record = JSON.stringify({cookie: first + ' rawSample', id:12}, null, 2)
  assert.deepEqual(JSON.parse(checkPlaceholders(record, [first])), {cookie:first, id:12})
})

test('Text parts preserve the exact identifiers needed for a local reply round trip', () => {
  const output = [{type:'input_text', text:'Authorization: ' + scheme + ' ' + second},
    {type:'text', text:'Authorization: ' + first}, {type:'output_text', text:'cookie=' + second}]
  const body = {input:[{type:'custom_tool_call_output', output}]}
  const original = structuredClone(body)
  assert.equal(onProvider(body, {...context, options:{...context.options, protectTools:false}}), undefined)
  assert.deepEqual(body, original)
  onProvider(body, context)
  const lookup = new Map([[first, 'local-one'], [second, 'local-two']])
  const reply = output.map(part => part.text).join('\n')
  assert.equal(reply.replace(/\{\{[^{}]+\}\}/g, key => lookup.get(key)), 'local-two\nlocal-one\ncookie=local-two')
  assert.equal(onProvider(body, context), undefined)
})

test('New sessions return model output as received and clean local tool output every time', () => {
  // protectReplies was stored by older settings pages and does not apply here.
  const current = {...context, session: '01b00000-0000-7000-8000-000000000001', options: {...context.options, protectReplies: true}}
  const secret = 'api_key=' + ['offline', 'value'].join('-')
  const body = () => ({input: [
    {type: 'function_call', arguments: JSON.stringify({cmd: secret})},
    {type: 'custom_tool_call', input: secret},
    {role: 'assistant', content: [{type: 'output_text', text: secret}]},
    {type: 'function_call_output', output: secret}
  ]})
  const first = body()
  assert.ok(onProvider(first, current))
  assert.deepEqual(first.input.slice(0, 3), body().input.slice(0, 3))
  assert.equal(first.input[3].output.includes('offline-value'), false)
  const again = body()
  onProvider(again, current)
  assert.deepEqual(again, first)
  // prompt_cache_key carries the thread id when the session id is absent.
  const keyed = {...body(), prompt_cache_key: '01b00000-0000-7000-8000-000000000001'}
  onProvider(keyed, {...current, session: undefined})
  assert.deepEqual(keyed.input, first.input)
  const asked = body()
  assert.ok(onProvider(asked, {...current, options: {...context.options, rewriteToolCalls: true, rewriteReplies: true}}))
  assert.equal(JSON.stringify(asked).includes('offline-value'), false)
})

test('Requests from the plugin app-server client are cleaned like Codex requests', () => {
  const body = {input: [{type: 'function_call_output', output: 'api_key=' + ['offline', 'value'].join('-')}]}
  assert.ok(onProvider(body, {...context, agent: 'pirten_guard'}))
  assert.equal(body.input[0].output.includes('offline-value'), false)
})

test('New sessions mask structured results, continuations and every notification block', () => {
  const current = {...context, session: '01b00000-0000-7000-8000-000000000001'}
  const secret = ['offline', 'value'].join('-')
  const run = (items, ctx = current) => {
    const body = {input: structuredClone(items)}
    onProvider(body, ctx)
    const again = structuredClone(body)
    assert.equal(onProvider(again, ctx), undefined, 'masking is stable')
    return body.input
  }
  const output = text => ({type: 'function_call_output', output: text})
  const field = name => '{"' + name + '":"' + secret + '"}'
  const header = 'Author' + 'ization'
  const cases = [
    field('api_key'), field('token'), '[' + field('secret') + ']', 'result ' + field('api_key') + '\n' + field('database_url'),
    '{"api_key": 123456, "name": "kept"}', '"api_key": "' + secret + '"},', '"token": "' + secret + '"]',
    header + ': "Bear' + 'er " +\n    + "' + secret + '"', '[\n  "data": [\n  {\n    "token": "' + secret + '"\n  }\n'
  ]
  for (const text of cases) {
    const [item] = run([output(text)])
    assert.equal(item.output.includes(secret) || item.output.includes('123456'), false, text)
  }
  assert.equal(run([output('"api_key": "' + secret + '"},')])[0].output.endsWith('},'), true)
  assert.deepEqual(JSON.parse(run([output('{"api_key": 123456, "name": "kept"}')])[0].output).name, 'kept')
  const prose = '## ' + header + ':\n\n正文保持原样'
  assert.ok(run([output(prose)])[0].output.endsWith('\n\n正文保持原样'))
  const notice = value => '<subagent_notification>' + JSON.stringify({status: {completed: field(value)}}) + '</subagent_notification>'
  const [note] = run([{type: 'message', role: 'user', content: [{type: 'input_text', text: 'a ' + notice('api_key') + notice('token') + ' b'}]}])
  assert.equal(note.content[0].text.includes(secret), false)
  assert.ok(note.content[0].text.startsWith('a <subagent_notification>') && note.content[0].text.endsWith('</subagent_notification> b'))
})

test('New sessions mask values nested under credential keys and stay fast on deep structures', () => {
  const current = {...context, session: '01b00000-0000-7000-8000-000000000001'}
  const secret = ['offline', 'value'].join('-')
  const output = text => {
    const body = {input: [{type: 'function_call_output', output: text}]}
    onProvider(body, current)
    return body.input[0].output
  }
  for (const text of [JSON.stringify({api_key: {value: secret}}, null, 2), JSON.stringify({token: [secret]}, null, 2),
    '{"token": {"value": "' + secret + '"}}', '"token": "' + secret + '"}, // keep']) {
    const out = output(text)
    assert.equal(out.includes(secret), false, text)
    if (text.startsWith('{')) JSON.parse(out)
    if (text.endsWith('keep')) assert.ok(out.endsWith('}, // keep'))
  }
  const schema = JSON.stringify({properties: {password: {type: 'string', description: 'the login secret'}}}, null, 2)
  assert.equal(output(schema), schema)
  const started = Date.now()
  output('token\n' + '[\n'.repeat(4000) + ']\n'.repeat(4000))
  onProvider({input: [{type: 'message', role: 'user', content: '<subagent_notification> token=x\n'.repeat(20000)}]}, current)
  assert.ok(Date.now() - started < 5000, 'slow: ' + (Date.now() - started))
})


// Threads started after the inline-key release, and one from between the two releases.
const recent = {...context, session: '01b00000-0000-7000-8000-000000000001'}
const between = '01a2c81b-e100-7000-8000-000000000001'
const remoteHost = ['git', 'example', 'invalid'].join('.')
const listing = ['fetch', 'push'].map(way => 'origin\tgit@' + remoteHost + ':team/app.git (' + way + ')').join('\n')
const vendorKey = ['sk', 'Qm9x7Kp2Lr8Vt4Nw6Zb3'].join('-')
const plainKey = ['Qm9x7Kp2', 'Lr8Vt4Nw6'].join('')
const notification = status => ({type: 'message', role: 'user', content: [{type: 'input_text',
  text: '<subagent_notification>\n' + JSON.stringify({agent_path: 'child', status}) + '\n</subagent_notification>'}]})
const agentMessage = text => ({type: 'agent_message', author: '/root/a', recipient: '/root', content: [
  {type: 'input_text', text: 'Message Type: FINAL_ANSWER\nPayload:\n' + text}, {type: 'encrypted_content', encrypted_content: own}]})

test('New sessions clean remote listings and keys in every form of subagent delivery', () => {
  const body = {input: [
    notification({completed: listing}), notification({errored: listing}),
    {type: 'function_call_output', call_id: 'w', output: JSON.stringify({status: {child: {completed: listing}}, timed_out: false})},
    agentMessage(listing + '\n' + vendorKey)
  ]}
  assert.ok(onProvider(body, recent))
  const sent = JSON.stringify(body)
  assert.ok(!sent.includes(remoteHost) && !sent.includes(vendorKey))
  const inner = /<subagent_notification>([\s\S]*)<\/subagent_notification>/.exec(body.input[0].content[0].text)[1]
  assert.equal(JSON.parse(inner).agent_path, 'child')
  assert.equal(JSON.parse(body.input[2].output).timed_out, false)
  assert.equal(body.input[3].author, '/root/a')
  assert.equal(body.input[3].content[1].encrypted_content, own)
  assert.equal(onProvider(body, recent), undefined)
})

test('New sessions mask keys inside a sentence and leave ordinary identifiers alone', () => {
  const run = output => {
    const body = {input: [{type: 'function_call_output', output}]}
    const changed = onProvider(body, recent)
    assert.equal(onProvider(body, recent), undefined, output)
    return changed ? body.input[0].output : output
  }
  for (const output of [
    vendorKey, 'call it with ' + vendorKey + ' today', JSON.stringify({note: 'here\n' + vendorKey}),
    'call it with api_key=' + plainKey + ' today', 'the API Key: ' + plainKey + '.', '测试密钥是 ' + plainKey + ' ，别外传', '秘钥：' + plainKey + ' 在此',
    'token is ' + plainKey, 'GET /v1?page=2&api_key=' + plainKey,
    'set OPENAI_TOKEN=' + plainKey + ' first', 'with accessToken: "' + plainKey + '" here'
  ]) assert.ok(!run(output).includes(vendorKey) && !run(output).includes(plainKey), output)
  assert.ok(run('the API Key: ' + plainKey + '.').endsWith('.'))
  for (const output of [
    'commit 3f2a9c1d8e7b6a5f4c3d2e1f0a9b8c7d6e5f4a3b', 'the token is 3f2a9c1d8e7b6a5f4c3d2e1f0a9b8c7d6e5f4a3b',
    'request token: 123e4567-e89b-12d3-a456-426614174000', 'the secret: src/config2/v3/loader.ts',
    'const token = getSha256TokenValue(input2)', 'read token: config.oauth2.clientV2Value',
    'the secret is refresh_token_provider_v2', 'if (token==expectedSessionValue2x3) retry()',
    'class="sk-loading-spinner-animation-2"', 'the task-' + plainKey + ' job', 'max_tokens: 4096000000000000',
    'Version=4.0.0.0, PublicKeyToken=' + plainKey, 'nextPageToken: ' + plainKey
  ]) assert.equal(run(output), output)
})

test('Threads from before the inline rules keep their bytes, and a child follows its root', () => {
  const input = () => [notification({completed: listing}), agentMessage(vendorKey),
    {type: 'function_call_output', output: 'call it with api_key=' + plainKey}]
  const keeps = (extra, ctx) => {
    const body = {...extra, input: input()}
    assert.equal(onProvider(body, ctx), undefined)
    assert.deepEqual(body.input, input())
  }
  keeps({}, {...recent, session: between})
  // Codex names the root in prompt_cache_key and the session header of a child.
  const child = {session_id: between, thread_id: recent.session}
  keeps({prompt_cache_key: between, client_metadata: child}, {...recent, session: between})
  keeps({prompt_cache_key: recent.session}, {...recent, session: between})
  keeps({prompt_cache_key: between}, recent)
})
