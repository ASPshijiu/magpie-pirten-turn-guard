import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { briefPrompt, dialogue, handoffFolder, surfaceFile } from '../handoff.mjs'
import { handoffIndex, historyPanel, pathsFor } from '../history.mjs'

const uuid = n => '019b77b6-6200-7000-8000-' + String(n).padStart(12, '0')
const source = uuid(1), target = uuid(2), key = 'a'.repeat(24)
const message = (role, text, phase) => ({type:'response_item', payload:{type:'message', role, phase,
  content:[{type:role === 'assistant' ? 'output_text' : 'input_text', text}]}})
const save = (file, data) => writeFile(file, JSON.stringify(data))

test('ordinary Mac handoffs support custom wording without replacing goal or pending-question prompts', () => {
  const brief = {source, cwd:'/work', gitBranch:'main', customPrompt:'接着做 {model} · {branch} · {brief}',
    variables:{model:'pirten/unit'}}
  assert.match(briefPrompt(brief, '/brief.json'), /接着做 pirten\/unit · main · \/brief.json/)
  assert.match(briefPrompt({...brief,goalHandoff:true}, '/brief.json'), /本轮只读取/)
  assert.match(briefPrompt({...brief,pendingQuestions:['a']}, '/brief.json'), /未答的问题/)
})
async function setup(t) {
  const home = await mkdtemp(path.join(os.tmpdir(), 'pirten-history-'))
  t.after(() => rm(home, {recursive:true,force:true}))
  const folder = handoffFolder(home, source, key)
  await mkdir(folder, {recursive:true})
  return {home,folder}
}

test('after brief cleanup, old receipts and new delivery channels remain discoverable', async t => {
  const {home,folder} = await setup(t)
  await save(path.join(folder,'launch.lock'), {reader:target,digest:'0'.repeat(64)})
  const dir = handoffFolder(home, target, key)
  await mkdir(dir)
  await save(path.join(dir,'successor.json'), {thread:uuid(3),submitted:true})
  const link = surfaceFile(home, uuid(3))
  await mkdir(path.dirname(link))
  await save(link, {source:target,key,surface:'cli'})
  await save(path.join(dir,'handoff.json'), {ended:Date.now(),via:'stdio',surface:'cli',private:'hidden'})
  const rows = await handoffIndex(home)
  assert.equal(rows.length,2)
  assert.deepEqual(rows.map(row=>[row.source,row.thread,row.via,row.confirmed]),
    [[target,uuid(3),'stdio',true], [source,target,undefined,true]])
  assert.ok(!JSON.stringify(rows).includes('hidden'))
  await save(path.join(dir,'successor.json'), {thread:uuid(3),cancelled:true})
  assert.equal((await handoffIndex(home)).length,1)
  await save(path.join(dir,'successor.json'), {thread:uuid(3),submitted:true})
  await save(link, {source:uuid(8),key})
  assert.equal((await handoffIndex(home)).length,1)
})

test('read-only archived dialogue excludes system prompts, reasoning, tool output and injected context', async t => {
  const {home} = await setup(t)
  const archive = path.join(home,'archived_sessions')
  await mkdir(archive)
  const file = path.join(archive,'rollout-test-' + source + '.jsonl')
  const meta = {type:'session_meta',payload:{id:source,model_provider:'magpie',source:'cli',originator:'codex-tui'}}
  const records = [meta, message('developer','private'), message('system','private'),
    message('user','<environment_context>private'),message('user','中文 <script>html</script>'),
    {type:'response_item',payload:{type:'function_call_output',output:'private'}},
    {type:'response_item',payload:{type:'reasoning',content:[{type:'input_text',text:'private'}]}},
    message('assistant','private','analysis'),message('assistant','进度','commentary'),message('assistant','完成','final_answer')]
  const text = records.map(item => JSON.stringify(item)+'\n').join('')
  await writeFile(file,text)
  const view = await dialogue(home,source)
  assert.equal(view.status,'ok')
  assert.deepEqual(view.messages.map(item=>item.text), ['中文 <script>html</script>','进度','完成'])
  assert.equal(await readFile(file,'utf8'),text)
  assert.equal((await dialogue(home,target)).status,'missing')
  await assert.rejects(dialogue(home,'../private'),/invalid-thread/)
})

test('viewer is opt-in, loopback only, scoped to an indexed thread, expires and stops on opt-out', async () => {
  let service, closed = false, now = 1, allowed = true
  const calls = []
  const panel = historyPanel('unused', {
    serve(options) {
      service = options
      return {port:32123,stop(){closed=true}}
    },
    index:async()=>[{source,thread:target,at:1}],
    read:async (_, id) => {calls.push(id);return {messages:[],status:'ok'}},
    now:()=>now, allowed:()=>allowed
  })
  assert.equal((await panel.read(false)).port,undefined)
  assert.equal(service,undefined)
  const {rows:[entry]} = await panel.read(true)
  assert.equal(service.hostname,'127.0.0.1')
  const host = '127.0.0.1:32123', origin = 'http://' + host
  const request = (token, headers={}) => service.fetch(new Request(origin+'/dialogue',{method:'POST',
    headers:{host,origin,'x-pirten-view':token,...headers}}))
  assert.equal((await request(source)).status,404)
  assert.equal((await request(entry.original,{origin:'https://example.invalid'})).status,404)
  assert.equal((await request(entry.original,{host:'example.invalid'})).status,404)
  assert.deepEqual(calls,[])
  const response = await request(entry.original)
  assert.equal(response.headers.get('cache-control'),'no-store')
  assert.equal((await response.json()).parts[0].thread,source)
  const chain = await request(entry.chain)
  assert.deepEqual((await chain.json()).parts.map(part => part.thread), [source, target])
  assert.equal((await request(entry.original)).status,404)
  now += 91_000
  assert.equal((await request(entry.continuation)).status,404)
  const next = await panel.read(true)
  allowed = false
  assert.equal((await request(next.rows[0].continuation)).status,404)
  assert.deepEqual(calls,[source,source,target])
  await panel.read(false)
  assert.equal(closed,true)
})

test('read-only history follows the current chain in order, stopping at a fork or cycle', () => {
  const rows = [[1,2],[2,3],[3,4],[4,5],[4,6]].map(([a,b]) => ({source:uuid(a),thread:uuid(b)}))
  const path = pathsFor(rows)
  assert.deepEqual(path(rows[1]), [1,2,3,4].map(uuid))
  assert.deepEqual(path(rows[3]), [1,2,3,4,5].map(uuid))
  assert.deepEqual(path(rows[4]), [1,2,3,4,6].map(uuid))
  const cyclic = [...rows.slice(0,2), {source:uuid(3),thread:uuid(1)}]
  assert.equal(pathsFor(cyclic)(cyclic[1]).length,3)
})
