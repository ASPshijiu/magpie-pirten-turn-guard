import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { onProvider } from '../privacy.middleware.mjs'

// A thread from before model output stopped being rewritten by default.
const context = {
  protocol:'responses', agent:'codex', provider:{id:'pirten'}, session:'01a00000-0000-7000-8000-000000000001',
  options:{enabled:false, protectTools:true, providers:['pirten', 'p2']}
}
// Build the mock field in memory. Never paste the original command or its sample into a fixture.
const field = ['Author', 'ization'].join('')
const scheme = ['Be', 'arer'].join('')
const sample = ['offline', 'test', 'value'].join('-')
const marker = '{{' + 'AUTH_HEADER_abcd2345' + '}}'
const other = '{{' + 'LOCAL_SAMPLE_67abcdef' + '}}'
const command = value => [
  'const sample = {before:1, ' + field + ": '" + scheme + ' ' + value + "', after:2}",
  "assert.ok(!output.includes('" + sample + "'))"
].join('\n')

test('a repeated literal in a command is protected even if only the header was masked upstream', () => {
  for (const value of [sample, marker]) {
    const input = other + '\n' + command(value) + '\n' + other
    const call = {type:'custom_tool_call', call_id:'a', name:'exec', input}
    const body = {input:[call]}
    assert.ok(onProvider(body, context))
    assert.equal(call.input, [other, ...(value === marker ? [marker] : []), other].join(' '))
    assert.equal(call.call_id, 'a')
    assert.equal(call.name, 'exec')
    assert.equal(onProvider(body, context), undefined)
  }
})

test('serialized function arguments and JSON custom calls retain structure, siblings, numbers and markers', () => {
  for (const [type, key] of [['function_call','arguments'], ['custom_tool_call','input']]) {
    const source = JSON.stringify({nested:[{cmd:command(marker), cwd:'here'}], timeout:123, token:sample})
      .replace('123', '1234567890123456789')
    const item = {type, [key]:source, call_id:'b'}
    const body = {input:[item]}
    assert.ok(onProvider(body, {...context, provider:{id:'p2'}}))
    assert.ok(!item[key].includes(sample))
    assert.ok(item[key].includes('1234567890123456789'))
    assert.deepEqual(JSON.parse(item[key]).nested, [{cmd:marker, cwd:'here'}])
    assert.equal(item.call_id, 'b')
    assert.equal(onProvider(body, context), undefined)
  }
})

test('call protection respects provider, protocol and independent switch and leaves unrelated input alone', () => {
  const call = {type:'custom_tool_call', input:command(sample)}
  for (const patch of [{agent:'other'}, {protocol:'chat'}, {provider:{id:'other'}},
    {options:{...context.options, enabled:true, protectTools:false}}]) {
    const copy = structuredClone(call)
    assert.equal(onProvider({input:[copy]}, {...context,...patch}), undefined)
    assert.deepEqual(copy, call)
  }
  const input = [
    {type:'message', role:'user', content:command(sample)},
    {type:'reasoning', encrypted_content:command(sample)},
    {type:'function_call', arguments:'{ "cmd": "return user.' + field + ' === true" }'},
    {type:'custom_tool_call', input:'type Flags = { ' + field + ': boolean; }'}
  ]
  const before = structuredClone(input)
  assert.equal(onProvider({input}, context), undefined)
  assert.deepEqual(input, before)
})

test('a tool log prefix and trailer do not break pretty-printed JSON during masking', () => {
  const record = {before:1, nested:{[field]:scheme + ' ' + sample, after:2}, enabled:true}
  const text = 'Final output:\r\n' + JSON.stringify(record, null, 2).replaceAll('\n','\r\n') + '\r\ndone'
  const item = {type:'function_call_output',output:text}
  const body = {input:[item]}
  assert.ok(onProvider(body, context))
  assert.ok(item.output.startsWith('Final output:\r\n') && item.output.endsWith('\r\ndone'))
  assert.deepEqual(JSON.parse(item.output.split('\r\n').slice(1,-1).join('\r\n')),
    {before:1,nested:{after:2},enabled:true})
  assert.equal(onProvider(body, context), undefined)
})

test('test source does not embed the constructed credential sample', async () => {
  for (const name of ['tool-calls.test.mjs','reference.test.mjs','history-replay.local.mjs']) {
    const source = await readFile(new URL(name, import.meta.url), 'utf8')
    assert.ok(!source.includes(sample) && !source.includes(scheme + ' '), name)
  }
})

test('assistant history masks text only and leaves user, developer and reasoning data intact', () => {
  const value = command(sample).split('\n')[0]
  const preserved = [{role:'developer',content:value}, {role:'user',content:value},
    {type:'reasoning',encrypted_content:value}]
  const input = [...structuredClone(preserved), {role:'assistant',content:value},
    {role:'assistant',content:[{type:'output_text',text:value},{type:'input_image',image_url:'data:image/png;base64,AAA='}]}]
  assert.ok(onProvider({input}, context))
  assert.deepEqual(input.slice(0,3), preserved)
  assert.equal(input[3].content,'[已隐藏敏感值]')
  assert.equal(input[4].content[0].text,'[已隐藏敏感值]')
  assert.equal(input[4].content[1].image_url,'data:image/png;base64,AAA=')
  assert.equal(onProvider({input}, context),undefined)
})

test('incomplete serialized commands do not leak fragments or lose native markers', () => {
  const item = {type:'function_call',arguments:'{"cmd":' + JSON.stringify(command(marker))}
  assert.ok(onProvider({input:[item]}, context))
  assert.deepEqual(JSON.parse(item.arguments), {redacted:marker})
  assert.equal(onProvider({input:[item]}, context),undefined)
})

test('long numbers and decimals survive without JSON.rawJSON, which the Magpie engine lacks', () => {
  const rawJSON = JSON.rawJSON
  delete JSON.rawJSON
  try {
    const output = '{"id":1234567890123456789,"amount":10.50,"list":[-0.10,2e3],"note":"7 of 9","' + field + '":"' + sample + '"}'
    const body = {input:[{type:'function_call_output', output}]}
    assert.ok(onProvider(body, context))
    assert.equal(body.input[0].output, '{"id":1234567890123456789,"amount":10.50,"list":[-0.10,2e3],"note":"7 of 9"}')
  } finally {
    JSON.rawJSON = rawJSON
  }
})

test('opted-in call and reply rewriting also masks inline keys in new sessions', () => {
  const key = ['sk', 'Qm9x7Kp2Lr8Vt4Nw6Zb3'].join('-')
  const current = {...context, session:'01b00000-0000-7000-8000-000000000001'}
  const asked = {...current, options:{...context.options, rewriteToolCalls:true, rewriteReplies:true}}
  const input = () => [{type:'function_call', call_id:'a', arguments:JSON.stringify({cmd:'login --key ' + key})},
    {type:'custom_tool_call', input:'echo ' + key}, {role:'assistant', content:'use ' + key}]
  const kept = {input:input()}
  assert.equal(onProvider(kept, current), undefined)
  const body = {input:input()}
  assert.ok(onProvider(body, asked))
  assert.ok(!JSON.stringify(body).includes(key))
  assert.equal(typeof JSON.parse(body.input[0].arguments).cmd, 'string')
  assert.equal(onProvider(body, asked), undefined)
})
