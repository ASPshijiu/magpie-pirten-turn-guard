import test from 'node:test'
import assert from 'node:assert/strict'
import { PassThrough } from 'node:stream'
import { EventEmitter } from 'node:events'
import { readFile } from 'node:fs/promises'
import { runInNewContext } from 'node:vm'
import { reviewScheduler } from '../pirten.hooks.mjs'
import { onProvider } from '../privacy.middleware.mjs'

// A thread from before model output stopped being rewritten by default.
const ctx = {agent:'codex', protocol:'responses', provider:{id:'pirten'}, session:'01a00000-0000-7000-8000-000000000001',
  options:{enabled:true, providers:['pirten'], protectTools:true}}
const parent = '01a22222-aaaa-7000-8000-000000000001'
const child = parent.slice(0,-1) + '2'
const secret = ['offline','value'].join('-')
const marker = '{{' + 'LOCAL_SAMPLE_abcd2345' + '}}'
const content = ['检查代码', 'api_key=' + secret, 'token=' + marker, 'pirten_ref:' + 'v1:deadbeef'].join('\n')

test('settings save activation, repository override and the empty-directory default independently', async () => {
  const elements = new Map()
  const element = name => {
    if (!elements.has(name)) elements.set(name, {
      dataset: {},
      addEventListener(key, fn) { this[key] = fn },
      querySelector() { return {} },
      querySelectorAll() { return [] },
      replaceChildren() {}
    })
    return elements.get(name)
  }
  let options = {providers:[], enabled:false, protectTools:true, delaySeconds:3}
  const bridge = {ready:Promise.resolve(), read:async () => [], options:{
    get:async () => options, set:async next => { options = next }
  }}
  const script = await readFile(new URL('../page/settings.js', import.meta.url), 'utf8')
  await runInNewContext(script, {document:{querySelector:element},magpie:bridge})
  assert.equal(element('#runtime-state').textContent, '已关闭')
  const save = async () => {
    element('fieldset').change()
    await new Promise(resolve => setImmediate(resolve))
  }
  assert.equal(element('#idleReview').checked, false)
  element('#idleReview').checked = true
  element('#reviewRepo').value = '"D:\\project space"'
  await save()
  const since = options.reviewSince
  assert.ok(since > 0 && options.idleReview)
  assert.equal(options.reviewRepo,'D:\\project space')
  assert.equal(options.enabled,false)
  assert.equal(options.protectTools,true)
  element('#reviewRepo').value = ''
  await save()
  assert.equal(options.reviewRepo,'')
  assert.equal(options.reviewSince,since)
  element('#idleReview').checked = false
  await save()
  assert.equal(options.reviewSince,0)
})

test('tool calls and results, replies and delegated messages obey all eight switch combinations', () => {
  const value = 'api_key=' + secret
  const masked = 'api_key=[已隐藏敏感值]'
  const notice = text => '<subagent_notification>' + JSON.stringify({status:{completed:text}}) + '</subagent_notification>'
  const history = (tool, reply, delegated) => ({input:[
    {type:'function_call', arguments:JSON.stringify({cmd:tool})},
    {type:'custom_tool_call', input:tool},
    {type:'function_call_output', output:tool},
    {type:'custom_tool_call_output', output:[{type:'input_text', text:tool}]},
    {role:'assistant', content:[{type:'output_text', text:reply}]},
    {role:'user', content:notice(delegated)},
    {role:'user', content:value}
  ]})
  for (let bits = 0; bits < 8; bits++) {
    const options = {...ctx.options, enabled:false, protectTools:!!(bits & 1),
      protectReplies:!!(bits & 2), protectSubagents:!!(bits & 4)}
    const body = history(value, value, value)
    assert.equal(onProvider(body, {...ctx, options}), bits ? body : undefined)
    assert.deepEqual(body, history(bits & 1 ? masked : value, bits & 2 ? masked : value, bits & 4 ? masked : value))
    const task = {input:[{role:'user', content:value}]}
    onProvider(task, {...ctx, options, kind:'collab_spawn'})
    assert.equal(task.input[0].content, bits & 4 ? masked : value)
  }
  const legacy = history(value, value, value)
  assert.equal(onProvider(legacy, {...ctx, options:{...ctx.options, protectTools:false}}), undefined)
  assert.deepEqual(legacy, history(value, value, value))
})

test('delegated prompts and nested result messages are masked without rewriting ordinary user text', () => {
  const wrap = json => '<subagent_notification>\n' + JSON.stringify(json) + '\n</subagent_notification>'
  const notice = {agent_path:child, status:{completed:content}}
  const body = {input:[{role:'user',content}, {role:'user',content:[{type:'input_text',text:wrap(notice)}]}]}
  assert.ok(onProvider(body,ctx))
  assert.equal(body.input[0].content,content)
  const text = body.input[1].content[0].text
  assert.ok(!text.includes(secret) && !text.includes('pirten_ref:'))
  const result = JSON.parse(text.split('\n')[1])
  assert.equal(result.agent_path, child)
  assert.ok(result.status.completed.includes('检查代码') && result.status.completed.includes(marker))
  assert.equal(onProvider(body,ctx), undefined)

  for (const kind of ['collab_spawn',undefined]) {
    const client_metadata = kind ? {} : {'x-codex-turn-metadata':JSON.stringify({thread_id:child,session_id:parent})}
    const body = {client_metadata,input:[{role:'user',content}, {role:'developer',content},
      {type:'reasoning',encrypted_content:content}]}
    assert.equal(onProvider(body,{...ctx,kind,provider:{id:'other'}}),undefined)
    assert.ok(onProvider(body,{...ctx,kind}))
    assert.ok(!body.input[0].content.includes(secret))
    assert.ok(body.input[0].content.includes(marker))
    assert.equal(body.input[1].content,content)
    assert.equal(body.input[2].encrypted_content,content)
  }
})

test('tracking stays scheduled with an empty provider selection while idle review is enabled', () => {
  const pipe = new PassThrough()
  const worker = Object.assign(new EventEmitter(), {stdin:pipe, stdout:new PassThrough()})
  const scheduler = reviewScheduler(() => worker, () => 1, () => {})
  scheduler({providers:[], idleReview:true, reviewSince:456})
  assert.equal(String(pipe.read()), '456\n')
  scheduler({providers:[], idleReview:false})
  assert.equal(pipe.writable, false)
})

test('an idle worker stays scheduled after 20 minutes, restarts after exit, stops on disable and never overlaps', () => {
  let tick, stopped = 0
  const workers = [], writes = []
  const scheduler = reviewScheduler(() => {
    const worker = Object.assign(new EventEmitter(), {stdin:new PassThrough(),stdout:new PassThrough()})
    worker.stdin.on('data', line => writes.push(String(line)))
    workers.push(worker)
    return worker
  }, (fn, ms) => { tick = fn; assert.equal(ms,30000); return 42 }, id => { assert.equal(id,42); stopped++ })
  const options = {...ctx.options, idleReview:true, reviewSince:123}
  scheduler(ctx.options)
  assert.equal(workers.length,0)
  scheduler(options)
  tick()
  assert.equal(writes.length,1)
  for (let i=0; i<61; i++) {
    workers[0].stdout.write('ready\n')
    tick()
  }
  assert.equal(writes.length,62)
  workers[0].emit('close')
  tick()
  assert.equal(workers.length,2)
  scheduler({...options,idleReview:false})
  assert.equal(workers[1].stdin.writable,false)
  assert.equal(stopped,1)
})
