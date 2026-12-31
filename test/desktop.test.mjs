import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdir,mkdtemp,readFile,writeFile,rm,realpath,appendFile} from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import {candidate,readHandoff,cleanupReadBrief,branchPrompt,promptFor,surfaceFile} from '../handoff.mjs'
import {launchDesktop,transfer} from '../launch.mjs'
import {archiveQueue,followUsage} from '../pirten.hooks.mjs'
import {createMacDesktop,openMacThread} from '../desktop.mjs'

const date=new Date(2026,11,25,15), start=date.getTime().toString(16).padStart(12,'0')
const id=start.slice(0,8)+'-'+start.slice(8)+'-7000-8000-000000000001',reader=id.slice(0,-1)+'2'
const model='pirten/example',err='pirten: 本会话累计调用已达 100 次上限，跨日不清零，重发也可能计次。请新开会话继续。'
const usage={t:date,ms:0,ep:'/backend-api/codex/responses',status:400,upstream_status:400,agent:'codex',session:id,provider:'pirten',req:model,err}
const request={...candidate(usage,+date,'pirten','codexhost'),desktop:true}
const line=(type,payload)=>JSON.stringify({timestamp:date,type,payload})+'\n'
const user=text=>line('response_item',{type:'message',role:'user',content:[{type:'input_text',text}]})
async function fixture(t,meta={}){
  const home=await mkdtemp(path.join(await realpath(os.tmpdir()),'mac-desktop-'))
  t.after(()=>rm(home,{recursive:true,force:true}))
  const dir=path.join(home,'sessions','2026','12','25'),file=path.join(dir,'rollout-test-'+id+'.jsonl')
  const dest=path.join(dir,'rollout-test-'+reader+'.jsonl'),saved=path.join(home,'pirten-handoff',id,'brief.json')
  await mkdir(dir,{recursive:true})
  const header=(key,originator,extra={})=>line('session_meta',{id:key,cwd:home,originator,source:'vscode',thread_source:'user',model_provider:'openai',...extra})
  const turn=turn_id=>line('event_msg',{type:'task_started',turn_id})+line('turn_context',{turn_id,cwd:home,model,effort:'max',approval_policy:'never',sandbox_policy:{type:'danger-full-access'}})
  const log=header(id,'Codex Desktop',meta)+turn('old')+user('继续当前任务')+line('event_msg',{type:'task_complete',turn_id:'old',error:{message:err}})
  await writeFile(file,log)
  const response=async()=>{
    const body=await readFile(saved,'utf8')
    await writeFile(dest,header(reader,'pirten_guard')+user('<environment_context>')+turn('branch')+user(branchPrompt)+turn('next')+
      user(promptFor(id,saved))+line('response_item',{type:'function_call_output',output:body})+line('token_usage_record',{thread_id:reader,turn_id:'next'}))
  }
  return {home,dir,file,log,dest,saved,response}
}

test('Mac 桌面端只接收已启用的桌面主会话，拒绝编辑器、其他客户端和没有接续记录的来源',async t=>{
  for(const [meta,want] of [[{},true],[{model_provider:'magpie',originator:'codex_work_desktop'},true],
    [{originator:'codex_vscode'},false],[{originator:'belay'},false],[{originator:'pirten_guard'},false],
    [{thread_source:'subagent'},false],[{model_provider:'other'},false],[{source:'cli'},false]]){
    const {home,file}=await fixture(t,meta)
    const result=await readHandoff(home,file,request)
    assert.equal(result?.surface,want?'desktop':undefined)
    assert.equal(await readHandoff(home,file,{...request,desktop:false}),undefined)
  }
})

test('Mac 监控只为已启用的桌面线程接受无前缀的模型名',async t=>{
  const {home,file,log}=await fixture(t)
  const row={...usage,req:'example'}
  assert.equal(candidate(row,+date,'pirten','codexhost'),undefined)
  const pathName=path.join(home,'usage.jsonl'),pending=[]
  const poll=followUsage(pathName,r=>pending.push(r),undefined,'codexhost',false,undefined,true)
  await writeFile(pathName,JSON.stringify(row)+'\n')
  await poll(+date,new Set(['pirten']))
  assert.equal(pending.length,1)
  for (const [origin,expected] of [['Codex Desktop','desktop'],['codexhost_identity_reader',undefined],['codex_vscode',undefined]]){
    await writeFile(file,log.replace(model,row.req).replace('Codex Desktop',origin))
    assert.equal((await readHandoff(home,file,{...pending[0],desktop:true}))?.surface,expected)
  }
})

test('桌面接续线程只有对应来源记录时可以继续，后台命令按实际启动轮次核对',async t=>{
  const {home,file,log}=await fixture(t,{originator:'pirten_guard'})
  const route=candidate({...usage,agent:'pirten_guard'},+date,'pirten','codexhost',true)
  const input={...route,desktop:true}
  assert.equal(await readHandoff(home,file,input),undefined)
  const marker=surfaceFile(home,id)
  await mkdir(path.dirname(marker),{recursive:true})
  await writeFile(marker,JSON.stringify({surface:'desktop',source:reader}))
  const commands=line('response_item',{type:'message',role:'developer',content:[{type:'input_text',text:'<command_sessions>running 17</command_sessions>'}]})
  const first=line('event_msg',{type:'task_started',turn_id:'earlier'})+commands
  await writeFile(file,log.replace(line('event_msg',{type:'task_started',turn_id:'old'}),first+line('event_msg',{type:'task_started',turn_id:'old'})+commands))
  const result=await readHandoff(home,file,input)
  assert.deepEqual(result.commandTurns,{'17':'earlier'})
  await appendFile(file,line('event_msg',{type:'item_completed',turn_id:'earlier',item:{type:'CommandExecution',process_id:'17',status:'completed',exit_code:0}}))
  assert.deepEqual((await readHandoff(home,file,input)).runningCommands,[])
})

test('Mac 只向指定的桌面应用传入已校验的线程链接，慢启动和分段文件都不重复打开',async t=>{
  const {home,dest}=await fixture(t)
  const codex=['/Applications/ChatGPT.app/Contents/Resources/codex']
  const calls=[]
  const open=thread=>openMacThread(thread,codex,async(...args)=>{calls.push(args)})
  await assert.rejects(open(reader+'&bad'),/desktop-invalid-target/)
  let polls=0
  const options={current:async()=>true,claim:()=>true,opened:()=>polls>0}
  const result=await launchDesktop(home,{source:id},reader,options,open,async()=>{
    if(++polls===22) await writeFile(dest.replace('.jsonl','_'+id+'.jsonl'),user(promptFor(id,'brief.json')))
  })
  assert.equal(result,'desktop')
  assert.equal(calls.length,1)
  assert.deepEqual(calls[0].slice(0,2),['/usr/bin/open',['-a','/Applications/ChatGPT.app','codex://threads/'+reader]])
  assert.equal(calls[0][2].shell,false)
})

test('Mac 桌面端核实来源、交接回执和接手轮次，等待写入锁释放后归档一次',async t=>{
  const {home,file,dest,saved,response}=await fixture(t)
  const opened=[],archived=[],queued=[]
  const source={id,source:'vscode',originator:'Codex Desktop',modelProvider:'openai',threadSource:'user',cwd:home,model,path:file,projectId:'project'}
  const child={...source,id:reader,originator:'pirten_guard',path:dest}
  const state={archived:false,readerStatus:'completed',pending:[]}
  const api=async(_cmd,_env,run)=>run({call:async(method,p)=>{
    const old=p.threadId===id
    switch(method){
      case 'thread/read':return {thread:old?source:child}
      case 'thread/goal/get':return {goal:null}
      case 'thread/queue/list':return {data:old?state.pending:queued,nextCursor:null}
      case 'thread/turns/list':return {data:old?[{id:'old',status:'failed',error:{message:err}}]:[{id:'next',status:state.readerStatus}]}
      case 'thread/start':
        assert.equal(p.modelProvider,'openai');assert.equal(p.projectId,'project');assert.equal(p.model,model)
        return {thread:child,model,modelProvider:'openai',approvalPolicy:'never',sandbox:{type:'dangerFullAccess'},cwd:home,reasoningEffort:'max'}
      case 'thread/inject_items':case 'thread/settings/update':case 'thread/name/set':return {}
      case 'thread/queue/add':queued.push(p);return {queuedSubmission:p}
      case 'thread/archive':archived.push(p.threadId);state.archived=true;return {}
      default:assert.fail(method)
    }
  }})
  const lookup=async()=>({id,cwd:home,rollout_path:file,source:'vscode',originator:source.originator,thread_source:'user',archived:+state.archived,is_pinned:0})
  const desktop=createMacDesktop(home,{codex:['test'],server:api,lookup,open:async thread=>{opened.push(thread);await response();queued.splice(0)},pause:async()=>{}})
  let ticket,proof
  const invoke=()=>transfer(home,{...request,askBranch:true,macDesktop:desktop,onHandoff:t=>{ticket=t}},()=>assert.fail('不应调用 CodexHost'))
  assert.equal(await invoke(),'desktop');assert.deepEqual(opened,[reader]);assert.equal(ticket.reader,reader)
  assert.equal(await invoke(),'duplicate')
  assert.equal(await cleanupReadBrief(home,reader,'desktop',r=>{proof=r}),'removed')
  assert.equal(proof.readerTurn,'next');assert.equal(proof.desktopDigest,ticket.desktop.briefDigest)
  const config=path.join(home,'config');await writeFile(config,'{}');const queue=archiveQueue(home,config)
  const locks=path.join(home,'thread-writer-locks'),lock=path.join(locks,id+'.lock')
  await mkdir(locks)
  Object.assign(ticket,{archive:true,readerTurn:proof.readerTurn})
  state.pending=[{}]
  assert.equal(await desktop.archive(ticket,()=>true),'desktop-archive-skipped')
  state.pending=[]
  state.readerStatus='interrupted'
  await writeFile(path.join(locks,reader+'.lock'),'')
  const before=await readFile(dest,'utf8')
  for(const event of [{type:'turn_aborted',turn_id:'next'},{type:'task_complete',turn_id:'next',error:{message:'failed'}}]){
    await writeFile(dest,before+line('event_msg',event))
    assert.equal(await desktop.archive(ticket,()=>true),'desktop-archive-skipped')
  }
  await writeFile(dest,before)
  await writeFile(lock,'')
  let waiting
  ticket.waitForCommands=async reason=>{
    assert.equal(reason,'desktop');assert.deepEqual(archived,[])
    await queue.save(ticket);[waiting]=await queue.pending();assert.ok(waiting?.desktop);await rm(lock)
  }
  ticket.claimArchive=()=>queue.claim(waiting)
  assert.equal(await desktop.archive(ticket,()=>true),'desktop-archived')
  assert.deepEqual(archived,[id]);assert.deepEqual(await queue.pending(),[])
})
