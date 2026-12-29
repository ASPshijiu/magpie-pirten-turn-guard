import test from 'node:test'
import assert from 'node:assert/strict'
import { appendFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import * as hooks from '../pirten.hooks.mjs'

test('Mac hook watches from EOF, cancels a resumed source, and launches on the next explicit limit', {timeout:8000}, async t => {
  const home = await mkdtemp(path.join(await realpath(os.tmpdir()),'pirten-watch-'))
  t.after(() => rm(home,{recursive:true,force:true}))
  const now = new Date(2026,11,29,12).getTime()
  t.mock.timers.enable({apis:['Date','setTimeout','setInterval'],now})
  const stamp = now.toString(16).padStart(12,'0')
  const id = stamp.slice(0,8)+'-'+stamp.slice(8)+'-7000-8000-000000000003'
  const folder = path.join(home,'sessions','2026','12','29')
  const usage = path.join(home,'usage.jsonl')
  const file = path.join(folder,'rollout-test-'+id+'.jsonl')
  const model = 'pirten/gpt-6.3-astra'
  const row = {session:id,native_session:id,agent:'codex',provider:'pirten',model:'gpt-6.3-astra',req:model,
    ep:'/backend-api/codex/responses',status:400,upstream_status:400,client_ip:'::1',ms:0}
  const rejection = () => JSON.stringify({...row,t:new Date()})+'\n'
  const record = (type,payload) => JSON.stringify({timestamp:new Date(),type,payload})+'\n'
  const end = turn_id => record('event_msg',{type:'task_started',turn_id}) +
    record('turn_context',{turn_id,cwd:home,model,approval_policy:'never',sandbox_policy:{type:'danger-full-access'}}) +
    record('event_msg',{type:'task_complete',turn_id,error:{message:'当前会话已达 100 轮上限，请新开会话继续'}})
  await mkdir(folder,{recursive:true})
  await writeFile(usage,rejection())
  await writeFile(file,record('session_meta',{id,cwd:home,originator:'codexhost_identity_reader',source:'vscode',model_provider:'openai'})+
    record('response_item',{type:'message',role:'user',content:[{type:'input_text',text:'继续本地工作'}]})+end('first'))
  const launches = []
  const done = Promise.withResolvers()
  const launch = async (turn,brief,saved,opts) => {
    launches.push({turn:turn.turn_id,askBranch:opts.askBranch,text:JSON.parse(await readFile(saved,'utf8')).user[0].text})
    opts.claimTab()
    done.resolve()
    return 'codexhost-started'
  }
  const ctx = {agent:'codex',session:id,protocol:'responses',options:{providers:['pirten'],delaySeconds:3,askBranch:true}}
  const guard = hooks.createGuard({home,usage,platform:'darwin',launch})
  const tick = async ms => {
    t.mock.timers.tick(ms)
    await guard.poll()
  }
  guard.onRequest({},ctx)
  await tick(1000)
  await tick(3000)
  assert.deepEqual(launches,[])
  await appendFile(usage,rejection())
  await tick(1000)
  guard.onRequest({},ctx)
  await tick(3000)
  assert.deepEqual(launches,[])
  await appendFile(file,end('last'))
  await appendFile(usage,rejection())
  await tick(1000)
  await tick(3000)
  await done.promise
  assert.deepEqual(launches,[{turn:'last',askBranch:true,text:'继续本地工作'}])
  guard.onRequest({},{...ctx,options:{enabled:false}})
})
