import test from 'node:test'
import assert from 'node:assert/strict'
import { appendFile, mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { branchPrompt, candidate, cleanupReadBrief, promptFor } from '../handoff.mjs'
import { createGuard, followUsage } from '../pirten.hooks.mjs'
import { transfer } from '../launch.mjs'

const date = new Date(2026, 11, 29, 11)
const stamp = (+date).toString(16).padStart(12,'0')
const id = stamp.slice(0,8) + '-' + stamp.slice(8) + '-7000-8000-000000000001'
const child = id.slice(0,-1) + '2'
const ep = '/backend-api/codex/responses'
const model = 'pirten/gpt-6.3-astra'
const row = {session:id, native_session:id, agent:'codex', t:date.toISOString(), ms:0, ep, provider:'pirten',
  req:model, model:'gpt-6.3-astra', status:400, upstream_status:400, client_ip:'127.0.0.1'}
const request = {id, model, provider:'pirten', ended:+date, target:'codexhost'}
const limit = 'pirten: 当前会话已达 100 轮上限，请新开会话继续（前面已完成对话不受影响） (HTTP 400, invalid_request_error)'
const cap = '当前会话上下文已接近 250K 上限，请直接新开一个会话继续'
const compactError = 'pirten: 本站不支持上下文压缩，请直接新开一个会话继续（此前已完成的轮次会自动保留计入通过率）'
const compactRow = {...row,kind:'compact',err:compactError}
const compactRequest = {...request,kind:'compact'}
const event = (type, payload) => JSON.stringify({timestamp:date, type, payload}) + '\n'
const msg = text => event('response_item',{type:'message', role:'user', content:[{type:'input_text',text}]})
const stop = message => event('event_msg',{type:'task_complete',turn_id:'t1',error:{message}})
const compactStop = stop('Error running remote compact task: '+JSON.stringify({
  error:{code:'invalid_request_error',message:'compaction: summary request 400 Bad Request: '+compactError},status:400}))
const flag = (args, key) => args[args.indexOf(key)+1]

async function fixture(t) {
  const home = await mkdtemp(path.join(await realpath(os.tmpdir()), 'pirten-codexhost-'))
  t.after(() => rm(home,{recursive:true,force:true}))
  const cwd = path.join(home, '中文 项目; 保留')
  const dir = path.join(home,'sessions','2026','12','29')
  await mkdir(cwd)
  await mkdir(dir,{recursive:true})
  const file = path.join(dir,'rollout-demo-'+id+'.jsonl')
  const meta = {id, cwd, originator:'codexhost_identity_reader',source:'vscode',model_provider:'openai'}
  const turn = {turn_id:'t1',cwd,model,effort:'max',sandbox_policy:{type:'danger-full-access'},approval_policy:'never'}
  const log = event('session_meta',meta) + event('event_msg',{type:'task_started',turn_id:'t1'}) +
    event('turn_context',turn) + msg('# AGENTS.md instructions\n\n<INSTRUCTIONS>old rules') +
    msg('保留已有修改，不要推送') + event('response_item',{type:'custom_tool_call_output',output:'secret tool result'})
  const saved = path.join(home,'pirten-handoff',id,'brief.json')
  await writeFile(file, log + stop(limit))
  return {home,cwd,dir,file,meta,turn,log,saved}
}

test('Mac watches new Responses failures, excluding background work, other providers and old rows', async t => {
  const {home} = await fixture(t)
  const usage = path.join(home,'usage.jsonl')
  await writeFile(usage,JSON.stringify(row)+'\n')
  const found = []
  const read = followUsage(usage, hit => found.push(hit), undefined, 'codexhost')
  for (const change of [{kind:'composer_predictions'},{kind:'memory_consolidation'},{status:429},
    {ep:ep+'/compact'},{provider:'other'},{client_ip:'192.0.2.99'},{native_session:child},{}]) {
    await appendFile(usage,JSON.stringify({...row,...change})+'\n')
  }
  await read(+date,new Set(['pirten']))
  assert.deepEqual(found,[request])
  assert.equal(candidate(row,+date,'pirten'),undefined)
  assert.deepEqual(candidate({...row,ep:'/v1/responses'},+date,'pirten','codexhost'),request)
})

test('only an explicit unsupported compression refusal from the selected local Mac route is a compact candidate',async t=>{
  const {home}=await fixture(t)
  const usage=path.join(home,'usage.jsonl')
  await writeFile(usage,JSON.stringify(compactRow)+'\n')
  const found=[]
  const read=followUsage(usage,hit=>found.push(hit),undefined,'codexhost')
  for(const change of [{err:''},{err:'本站不支持上下文压缩'},{err:'普通请求错误，请直接新开一个会话继续'},
    {kind:'composer_predictions'},{kind:'memory_consolidation'},{status:200},{upstream_status:503},
    {provider:'other'},{client_ip:'10.1.1.1'},{native_session:child},{ep:ep+'/predict'},{}]){
    await appendFile(usage,JSON.stringify({...compactRow,...change})+'\n')
  }
  await read(+date,new Set(['pirten']))
  assert.deepEqual(found,[compactRequest])
  assert.equal(candidate({...compactRow,ep:'/v1/responses'},+date,'pirten','cli'),undefined)
  assert.equal(candidate(compactRow,+date+61000,'pirten','codexhost'),undefined)
})

test('a compact failure needs the matching terminal error and cannot start again after new activity',async t=>{
  const {home,file,log}=await fixture(t)
  const noLaunch=()=>assert.fail('unexpected launch')
  for(const suffix of [stop(limit),stop('Error running remote compact task: network timeout'),
    compactStop+event('event_msg',{type:'task_started',turn_id:'next'}),compactStop+msg('already continued')]){
    await writeFile(file,log+suffix)
    assert.equal(await transfer(home,compactRequest,noLaunch),'skipped')
  }
  await writeFile(file,log+compactStop)
  assert.equal(await transfer(home,request,noLaunch),'skipped')
  assert.equal(await transfer(home,{...compactRequest,ended:+date-11000},noLaunch),'skipped')
  assert.equal(await transfer(home,compactRequest,async (_turn,brief,_saved,opts)=>{
    assert.equal(brief.source,id)
    assert.ok(opts.claimTab())
    return 'codexhost-started'
  }),'codexhost-started')
  assert.equal(await transfer(home,compactRequest,noLaunch),'duplicate')
})

test('a previously handed-off conversation can hand off again on compact and carry its latest request',async t=>{
  const {home,dir,meta,turn,saved}=await fixture(t)
  assert.equal(await transfer(home,request,(_t,_b,_p,options)=>{options.claimTab();return 'launched'}),'launched')
  const receiver=path.join(dir,'rollout-demo-'+child+'.jsonl')
  const body=await readFile(saved,'utf8')
  await writeFile(receiver,event('session_meta',{...meta,id:child})+msg(branchPrompt)+msg(promptFor(id,saved))+
    event('response_item',{type:'custom_tool_call_output',output:body})+event('token_usage_record',{}))
  assert.equal(await cleanupReadBrief(home,child,'codexhost'),'removed')
  await appendFile(receiver,event('event_msg',{type:'task_started',turn_id:'t1'})+event('turn_context',turn)+
    msg('只写计划，等我审核')+compactStop)
  const result=await transfer(home,{...compactRequest,id:child},(_turn,brief,_file,opts)=>{
    assert.equal(brief.source,child)
    assert.equal(brief.parent,id)
    assert.deepEqual(brief.user.map(u=>u.text),['保留已有修改，不要推送','只写计划，等我审核'])
    assert.ok(opts.claimTab())
    return 'codexhost-started'
  })
  assert.equal(result,'codexhost-started')
})

test('host-specific checks reject CLI, unrelated editors, newer turns, restricted work and errors without a limit', async t => {
  const {home, file, log} = await fixture(t)
  const noLaunch = () => assert.fail('unexpected handoff')
  for (const text of [log.replace('codexhost_identity_reader','other')+stop(limit),
    log.replace('vscode','cli')+stop(limit), log.replace('openai','unknown')+stop(limit),
    log.replace('"source":"vscode"', '"source":"vscode","thread_source":"subagent"')+stop(limit),
    log.replace(model,'other/gpt-6.3-astra')+stop(limit),
    log.replace('danger-full-access','workspace-write')+stop(limit), log.replace('never','on-request')+stop(limit),
    log+stop('invalid request'),log+stop(limit)+event('event_msg',{type:'task_started',turn_id:'t2'}),
    log+stop(limit)+event('event_msg',{type:'turn_aborted'}),
    log.replace('保留已有修改，不要推送',branchPrompt)+stop(limit)]) {
    await writeFile(file,text)
    assert.equal(await transfer(home,request,noLaunch),'skipped')
  }
})

test('Mac recognizes either limit and saves only a local handoff with source restrictions', async t => {
  for (const message of [limit,cap]) {
    const {home,file,log,saved} = await fixture(t)
    await writeFile(file,log+stop(message))
    const invoke = () => transfer(home,request,async (turn,brief,filename,options) => {
      assert.equal(filename,saved)
      assert.equal(brief.user.length,1)
      assert.equal(brief.user[0].text,'保留已有修改，不要推送')
      assert.doesNotMatch(await readFile(saved,'utf8'),/old rules|secret tool result/)
      assert.equal((await stat(saved)).mode & 0o777,0o600)
      assert.equal(options.claimTab(),true)
      return 'codexhost-started'
    })
    assert.deepEqual((await Promise.all([invoke(),invoke()])).sort(),['codexhost-started','duplicate'])
    assert.equal(await invoke(),'duplicate')
  }
})

test('Mac cleanup needs a full matching brief and a subsequent model response', async t => {
  const {home,cwd,dir,meta,saved} = await fixture(t)
  assert.equal(await transfer(home,request,()=>'launched'),'launched')
  const receiver = path.join(dir,'rollout-demo-'+child+'.jsonl')
  const body = await readFile(saved,'utf8')
  await writeFile(receiver,event('session_meta',{...meta,id:child})+msg(branchPrompt)+msg(promptFor(id,saved))+
    event('response_item',{type:'custom_tool_call_output',output:body}))
  assert.equal(await cleanupReadBrief(home,child,'codexhost'),'waiting')
  await appendFile(receiver,event('token_usage_record',{}))
  assert.equal(await cleanupReadBrief(home,child,'codexhost'),'removed')
  await assert.rejects(stat(saved),{code:'ENOENT'})
  assert.equal(JSON.parse(body).cwd,cwd)
})

// A local stand-in for the only external side effect, creating/sending a real CodexHost turn.
async function hostFixture(t, changes = {}) {
  const data = await fixture(t)
  const {cwd,home} = data
  const calls = []
  const source = {threadId:id,harnessId:'codex',cwd,status:'failed',turn:{turnId:'t1',status:'failed'},pendingQuestions:[]}
  const started = {threadId:child,parentThreadId:'client:local-cli',harnessId:'codex',turnId:'t2',cwd,status:'running'}
  const result = {threadId:child,harnessId:'codex',cwd,status:'completed',turn:{turnId:'t2',status:'completed'},
    pendingQuestions:[],totalTurns:1,turns:[{turnNumber:1,turnId:'t2',status:'completed',messages:[
      {role:'user',text:branchPrompt},{role:'agent',text:'main'}]}]}
  const run = async args => {
    calls.push(args)
    switch (args.slice(0,2).join(' ')) {
      case 'thread read': return {...source,...changes.source}
      case 'delegate start':
        if (changes.uncertain) throw new Error('timeout')
        if (changes.startError) throw changes.startError
        return {...started,...changes.started}
      case 'thread wait':
        await changes.duringWait?.(data)
        return {...result,...changes.result}
      case 'thread send':
        if (changes.sendError) throw changes.sendError
        return {threadId:child,harnessId:'codex',turnId:'t3',status:'running'}
      default: assert.fail('unexpected host operation')
    }
  }
  const invoke = async (askBranch=false,onHandoff) => {
    const { launchCodexHost } = await import('../codexhost.mjs')
    return transfer(home,{...request,askBranch,onHandoff},(...args) => launchCodexHost(...args,run))
  }
  return {...data,calls,invoke}
}

test('an external launch references the failed thread without requiring it to have an active parent runtime', async t => {
  const {invoke,calls,cwd,saved} = await hostFixture(t)
  assert.equal(await invoke(),'codexhost-started')
  assert.deepEqual(calls.map(a=>a[1]),['read','start'])
  const start = calls[1]
  assert.equal(start.includes('--parent-thread'),false)
  assert.equal(flag(start,'--ref'),'codex://threads/'+id)
  assert.equal(flag(start,'--harness'),'codex')
  assert.equal(flag(start,'--cwd'),cwd)
  assert.equal(flag(start,'--model'),model)
  assert.equal(flag(start,'--thinking'),'max')
  assert.equal(flag(start,'--watch'),'false')
  assert.ok(flag(start,'--request-id').includes(id))
  assert.equal(flag(start,'--task'),promptFor(id,saved))
  assert.doesNotMatch(start.join(' '),/不要推送|secret tool result/)
  assert.equal(await invoke(),'duplicate')
})

async function accepted(t, branch = false) {
  const data = await hostFixture(t)
  const tickets = []
  assert.equal(await data.invoke(branch, ticket => tickets.push(ticket)),'codexhost-started')
  assert.equal(tickets.length,1)
  const ticket = tickets[0]
  const readerTurn = branch ? 't3' : 't2'
  assert.deepEqual([ticket.source,ticket.sourceTurn,ticket.reader,ticket.readerTurn],[id,'t1',child,readerTurn])
  const {dir,saved,meta} = data
  const receiver = path.join(dir,'rollout-demo-'+child+'.jsonl')
  const body = await readFile(saved,'utf8')
  const prefix = event('session_meta',{...meta,id:child}) + (branch ? msg(branchPrompt) : '') +
    event('turn_context',{turn_id:readerTurn}) + msg(promptFor(id,saved))
  const read = event('response_item',{type:'custom_tool_call_output',output:body})
  const usage = event('token_usage_record',{thread_id:child,turn_id:readerTurn})
  return {...data,ticket,readerTurn,receiver,prefix,read,usage}
}

test('only the actual handoff turn can authorize archive, after the full brief and next response',async t => {
  for(const branch of [true,false]){
    const {home,receiver,prefix,read,usage,ticket,saved} = await accepted(t,branch)
    const receipts = []
    const clean = () => cleanupReadBrief(home,child,'codexhost',async receipt => {
      await assert.rejects(stat(saved),{code:'ENOENT'})
      receipts.push(receipt)
    })
    await writeFile(receiver,prefix+usage)
    assert.equal(await clean(),'waiting')
    await appendFile(receiver,read)
    assert.equal(await clean(),'waiting')
    assert.deepEqual(receipts,[])
    await appendFile(receiver,usage)
    assert.equal(await clean(),'removed')
    assert.equal(await clean(),'absent')
    assert.deepEqual(receipts,[{source:id,reader:child,readerTurn:ticket.readerTurn,cwd:ticket.cwd,sourceBytes:ticket.sourceBytes}])
  }
})

test('unconfirmed sends, unrelated usage and later turns cannot authorize an archive',async t=>{
  for(const changes of [{uncertain:true},{result:{status:'failed'}},{sendError:new Error('unknown')}]){
    const {invoke} = await hostFixture(t,changes)
    const tickets=[]
    await invoke(true,x=>tickets.push(x))
    assert.deepEqual(tickets,[])
  }
  for(const receipt of [{turn_id:'old',thread_id:child},{turn_id:'t3',thread_id:id},{}]){
    const {home,receiver,prefix,read} = await accepted(t,true)
    await writeFile(receiver,prefix+read+event('token_usage_record',receipt))
    const results=[]
    await cleanupReadBrief(home,child,'codexhost',x=>results.push(x))
    assert.deepEqual(results,[])
  }
})

test('archive one failed original, verify it, and never retry a mutation with unknown outcome', async t=>{
  const {archiveOriginal} = await import('../codexhost.mjs')
  const {home,ticket,cwd} = await accepted(t,true)
  const source = {threadId:id,harnessId:'codex',cwd,status:'failed',turn:{turnId:'t1',status:'failed'},pendingQuestions:[]}
  const reader = {...source,threadId:child,status:'running',turn:{turnId:'t3',status:'running'}}
  for(const expected of ['codexhost-archived','archive-unconfirmed','timeout']){
    const calls=[]
    const run = async args => args[2]===child ? reader : source
    const channel = async () => ({
      queueEmpty:async thread=>{calls.push(['queue',thread]);return true},
      archive:async thread=>{calls.push(['archive',thread]);if(expected==='timeout')throw new Error('sensitive')},
      confirmed:async thread=>{calls.push(['confirmed',thread]);return expected==='codexhost-archived'}
    })
    assert.equal(await archiveOriginal(home,ticket,()=>true,run,channel),expected==='timeout'?'archive-unconfirmed':expected)
    assert.deepEqual(calls.filter(x=>x[0]==='archive'),[['archive',id]])
    if(expected!=='timeout') assert.deepEqual(calls.at(-1),['confirmed',id])
  }
})

for (const mode of ['enabled','off','late-enabled','disabled','resumed','different-reader','expired','restart']) {
  test('Mac watcher archives only a fresh confirmed handoff: '+mode,{timeout:5000},async t=>{
    const {home,dir,meta,saved} = await fixture(t)
    const usage = path.join(home,'usage.jsonl')
    await writeFile(usage,'')
    t.mock.timers.enable({apis:['Date','setTimeout','setInterval'],now:+date})
    const launched = Promise.withResolvers()
    const archiveCalls = []
    const setup = () => createGuard({home,usage,platform:'darwin',
      launch:async (_turn,_brief,_file,opts)=>{
        opts.claimTab()
        opts.onHandoff(mode==='different-reader'?id.slice(0,-1)+'4':child,'assigned')
        launched.resolve()
        return 'codexhost-started'
      },
      archive:async (_home,ticket,active)=>{
        archiveCalls.push([ticket.source,ticket.reader,active()])
        return 'codexhost-archived'
      }})
    let guard=setup()
    const request = (session,archiveOriginal) => guard.onRequest({}, {session,agent:'codex',protocol:'responses',
      options:{providers:['pirten'],archiveOriginal}})
    const tick=async ms=>{t.mock.timers.tick(ms);await guard.poll()}
    request(id,!['off','late-enabled'].includes(mode))
    await appendFile(usage,JSON.stringify(row)+'\n')
    await tick(1000)
    await tick(3000)
    await launched.promise
    if(mode==='restart'){
      guard.onRequest({},{protocol:'responses',options:{enabled:false}})
      guard=setup()
    }
    if(mode==='expired') await tick(21*60*1000)
    if(mode==='resumed')request(id,true)
    request(child,!['off','disabled'].includes(mode))
    const receiver = path.join(dir,'rollout-demo-'+child+'.jsonl')
    await writeFile(receiver,event('session_meta',{...meta,id:child})+
      event('turn_context',{turn_id:'assigned'})+msg(promptFor(id,saved))+
      event('response_item',{type:'custom_tool_call_output',output:await readFile(saved,'utf8')})+
      event('token_usage_record',{turn_id:'assigned',thread_id:child}))
    const ok=JSON.stringify({...row,session:child,native_session:child,status:200,upstream_status:200})+'\n'
    await appendFile(usage,ok+ok)
    await tick(1000)
    await tick(1500)
    for(let i=0;i<250;i++){
      if(!await stat(saved).catch(()=>null))break
      await new Promise(resolve=>setImmediate(resolve))
    }
    await assert.rejects(stat(saved),{code:'ENOENT'})
    await new Promise(resolve=>setImmediate(resolve))
    assert.deepEqual(archiveCalls,mode==='enabled'?[[id,child,true]]:[])
    guard.onRequest({},{protocol:'responses',options:{enabled:false}})
  })
}

test('new activity, queued input, failed reader, stale IDs, cancellation and unavailable Host leave the original alone',async t=>{
  const {archiveOriginal} = await import('../codexhost.mjs')
  const {home,ticket,cwd,file} = await accepted(t)
  const source = {threadId:id,harnessId:'codex',cwd,status:'failed',turn:{turnId:'t1',status:'failed'},pendingQuestions:[]}
  const reader = {...source,threadId:child,status:'completed',turn:{turnId:'t2',status:'completed'}}
  const calls=[]
  for(const change of [{reader:{status:'failed'}},{reader:{turn:{turnId:'other',status:'completed'}}},
    {reader:{cwd:'/'}},{source:{status:'running'}},{source:{pendingQuestions:[{}]}},
    {source:{turn:{turnId:'new',status:'failed'}}},{source:{harnessId:'other'}},
    {ticket:{reader:id}},{ticket:{sourceBytes:0}},{ticket:{sourceMtime:0}},
    {queued:true},{offline:true},{cancel:true},{append:true}]){
    let active=true
    const run = async args => args[2]===child ? {...reader,...change.reader} : {...source,...change.source}
    const channel = async () => {
      if(change.offline)throw new Error('private error')
      return {queueEmpty:async()=>{
        if(change.cancel)active=false
        if(change.append)await appendFile(file,msg('continued'))
        return !change.queued
      }, archive:async thread=>calls.push(thread)}
    }
    assert.equal(await archiveOriginal(home,{...ticket,...change.ticket},()=>active,run,channel),'archive-skipped')
    assert.deepEqual(calls,[])
  }
})

test('branch query finishes before the one non-interrupting follow-up to the new thread', async t => {
  const {invoke,calls,saved} = await hostFixture(t)
  assert.equal(await invoke(true),'codexhost-started')
  assert.deepEqual(calls.map(a=>a[1]),['read','start','wait','send'])
  assert.equal(flag(calls[1],'--task'),branchPrompt)
  assert.equal(calls[2][2],child)
  assert.equal(calls[3][2],child)
  assert.equal(flag(calls[3],'--message'),promptFor(id,saved))
  assert.equal(calls[3].some(v => ['--interrupt','--steer','--mailbox'].includes(v)),false)
})

test('a live, changed, mismatched or questioning source is never handed off', async t => {
  for (const source of [{status:'running'},{threadId:child},{cwd:'/'},{harnessId:'other'},
    {turn:{turnId:'new',status:'failed'}},{pendingQuestions:[{}]}]) {
    const {invoke,calls,saved} = await hostFixture(t,{source})
    assert.equal(await invoke(),'session-changed')
    assert.deepEqual(calls.map(a=>a[1]),['read'])
    await assert.rejects(stat(saved),{code:'ENOENT'})
  }
})

test('interruption, a new user turn, a pending question or a changed original cancels the second message', async t => {
  for (const changes of [{result:{totalTurns:2}},{result:{status:'interrupted'}},{result:{timedOut:true}},
    {result:{turns:[]}},{result:{pendingQuestions:[{}]}},{result:{threadId:id}},
    {result:{turn:{turnId:'new',status:'completed'}}},{started:{cwd:'/'}},
    {started:{parentThreadId:'other-thread'}},
    {duringWait:({file})=>appendFile(file,event('event_msg',{type:'task_started',turn_id:'new'}))}]) {
    const {invoke,calls} = await hostFixture(t,changes)
    assert.notEqual(await invoke(true),'codexhost-started')
    assert.equal(calls.some(a=>a[1]==='send'),false)
    assert.equal(await invoke(true) === 'codexhost-started',false)
    assert.equal(calls.filter(a=>a[1]==='start').length,1)
  }
})

test('unknown submission outcome keeps the one-shot lock and brief for manual recovery', async t => {
  const {invoke,calls,saved} = await hostFixture(t,{uncertain:true})
  assert.equal(await invoke(),'codexhost-unconfirmed')
  assert.equal(await invoke(),'duplicate')
  assert.ok((await stat(saved)).isFile())
  assert.equal(calls.filter(a=>a[1]==='start').length,1)
})

function cliError(code, message='sensitive host detail') {
  return Object.assign(new Error('contains private task text'),{code:1,stderr:JSON.stringify({error:{code,message}})})
}

test('a rejected creation reports the host stage and error without leaking details or locking the source forever', async t => {
  const changes = {startError:cliError('INVALID_ARGUMENT','Official Thinking option is unavailable for the selected Model')}
  const {invoke,saved} = await hostFixture(t,changes)
  assert.equal(await invoke(true),'codexhost-start-rejected-INVALID_ARGUMENT')
  await assert.rejects(stat(path.join(path.dirname(saved),'launch.lock')),{code:'ENOENT'})
  delete changes.startError
  assert.equal(await invoke(true),'codexhost-started')
})

test('a possible start, request ID conflict, or later send failure must keep the guard',async t => {
  for (const [changes,expected] of [
    [{startError:cliError('DELEGATION_FAILED')},'codexhost-start-unconfirmed-DELEGATION_FAILED'],
    [{startError:cliError('INVALID_ARGUMENT','Request ID is already associated with another Delegation configuration')},'codexhost-start-unconfirmed-INVALID_ARGUMENT'],
    [{sendError:cliError('THREAD_BUSY')},'codexhost-send-unconfirmed-THREAD_BUSY'],
    [{startError:cliError('bad untrusted text')},'codexhost-unconfirmed']
  ]) {
    const {invoke,saved} = await hostFixture(t,changes)
    assert.equal(await invoke(true),expected)
    assert.equal(await invoke(true),'duplicate')
    assert.ok((await stat(saved)).isFile())
  }
})

test('an external response without parentThreadId is accepted, an ambiguous runtime is actionable', async t => {
  const changes={startError:cliError('PARENT_THREAD_AMBIGUOUS','Parent Thread is not owned by exactly one active Host Runtime session')}
  const {invoke,calls} = await hostFixture(t,changes)
  assert.equal(await invoke(true),'codexhost-start-rejected-PARENT_THREAD_AMBIGUOUS')
  delete changes.startError
  changes.started={parentThreadId:undefined}
  assert.equal(await invoke(true),'codexhost-started')
  assert.equal(calls.filter(a=>a[1]==='send').length,1)
})
