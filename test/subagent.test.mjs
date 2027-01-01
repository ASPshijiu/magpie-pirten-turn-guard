import assert from 'node:assert/strict'
import { appendFile, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { childNotice, handoffTag, promptFor, readHandoff } from '../handoff.mjs'
import { childCandidate, continueSubagents, failedChildren, withdrawSubagents } from '../subagent.mjs'
import { followUsage } from '../usage.mjs'

const time = new Date(2026, 0, 1, 12)
const stamp = time.getTime().toString(16).padStart(12, '0')
const uuid = n => stamp.slice(0, 8) + '-' + stamp.slice(8) + '-7000-8000-00000000000' + n
const root = uuid(1), child = uuid(2), grandchild = uuid(3), sibling = uuid(4), next = uuid(5)
const model = 'gpt-6.3-astra', provider = 'pirten'
const row = {session: root, native_session: root, agent: 'codex', kind: 'collab_spawn', model, provider,
  ep: '/v1/responses', status: 400, upstream_status: 400, client_ip: '127.0.0.1',
  t: new Date(+time - 100).toISOString(), ms: 100}
const request = childCandidate(row, +time, provider)
const limit = 'pirten: 本会话累计调用已达 100 次上限，请新开会话继续'

const record = (type, payload, offset = 0) =>
  JSON.stringify({timestamp: new Date(+time + offset).toISOString(), type, payload}) + '\n'
const message = (role, text, offset) =>
  record('response_item', {type: 'message', role, content: [{type: 'input_text', text}]}, offset)
const event = (payload, offset) => record('event_msg', payload, offset)
const started = (turn, offset = -5000) => event({type: 'task_started', turn_id: turn}, offset)
const completed = (turn, error, offset = 0) =>
  event({type: 'task_complete', turn_id: turn, ...(error && {error: {message: limit}})}, offset)
const spawned = (id, offset = -4000) => event({type: 'item_completed', turn_id: 'root',
  item: {type: 'CollabAgentToolCall', tool: 'spawn_agent', receiver_thread_ids: [id]}}, offset)
const context = turn => record('turn_context', {turn_id: turn, model: request.model, cwd: 'C:/work'}, -4500)
const meta = (id, extra, born = -4000) => record('session_meta', {id, model_provider: 'magpie', cwd: 'C:/work',
  timestamp: new Date(+time + born).toISOString(), ...extra}, -6000)
const rootMeta = meta(root, {source: 'cli', originator: 'codex-tui', thread_source: 'user'})
const childMeta = (id, parent, depth, spawn = {}, born) => meta(id, {thread_source: 'subagent', session_id: root,
  source: {subagent: {thread_spawn: {parent_thread_id: parent, depth, agent_nickname: 'Ada', ...spawn}}}}, born)
const failedThread = (id, parent = root, depth = 1, born) => childMeta(id, parent, depth, {}, born) +
  started('work') + context('work') + message('user', '检查支付模块 ' + id.at(-1), -4400) +
  message('assistant', '已读完两个文件', -100) + completed('work', true)

async function setup(t, threads) {
  const parent = await realpath(os.tmpdir())
  const home = await mkdtemp(path.join(parent, 'magpie-pirten-child-'))
  t.after(() => rm(home, {recursive: true, force: true}))
  const dir = path.join(home, 'sessions', '2026', '01', '01')
  await mkdir(dir, {recursive: true})
  const file = id => path.join(dir, 'rollout-2026-01-01T12-00-00-' + id + '.jsonl')
  for (const [id, body] of Object.entries(threads)) await writeFile(file(id), body)
  return {home, file}
}

function harness(extra = {}) {
  const calls = [], entries = []
  const start = () => ({
    notify() {},
    async call(method, params) {
      calls.push({method, params})
      if (method === 'thread/goal/get') return {goal:extra.goal ?? null}
      if (method === 'thread/queue/list') return {data: entries, nextCursor: null}
      if (method === 'thread/queue/add') entries.push({id: 'q' + entries.length, ...params})
      if (method === 'thread/queue/delete') entries.splice(entries.findIndex(e => e.id === params.queuedSubmissionId), 1)
      return {}
    },
    async close() {}
  })
  const options = {codex: ['codex'], start, pause: async () => {}, now: () => +time + 2000,
    desktop: async () => {}, ...extra}
  return {calls, entries, options, added: () => calls.filter(call => call.method === 'thread/queue/add')}
}

const status = async (home, id) =>
  JSON.parse(await readFile(path.join(home, 'pirten-handoff', 'children', id + '.json'), 'utf8')).status

test('only a rejected subagent request of a selected supplier starts a subagent continuation', () => {
  assert.equal(request.child, true)
  assert.equal(request.id, root)
  for (const patch of [{kind: undefined}, {kind: 'compact'}, {agent: 'claude'}, {status: 429, upstream_status: 429},
    {upstream_status: undefined}, {err_type: 'agent_canceled'}, {provider: 'other'}, {native_session: child}]) {
    assert.equal(childCandidate({...row, ...patch}, +time, provider), undefined, JSON.stringify(patch))
  }
  assert.equal(childCandidate(row, +time + 61_000, provider), undefined)
  // The plugin's own background server names its requests after itself.
  assert.equal(childCandidate({...row, agent: 'pirten_guard'}, +time, provider), undefined)
  assert.equal(childCandidate({...row, agent: 'pirten_guard'}, +time, provider, undefined, true).child, true)
})

test('failed subagents are found at any depth, without forked history or rejected reviews', async t => {
  const own = {agent_path: '/root/probe'}
  const review = 'review ' + 'a'.repeat(40) + '，仓库「demo」'
  const {home} = await setup(t, {
    [root]: rootMeta + started('root') + spawned(child) + spawned(sibling) + spawned(next),
    [child]: childMeta(child, root, 1) + started('work') + context('work') + spawned(grandchild) +
      completed('work', false),
    [grandchild]: failedThread(grandchild, child, 2),
    [sibling]: childMeta(sibling, root, 1, own) + message('user', '父代理的整项任务', -4900) + started('work') +
      context('work') + record('response_item', {type: 'agent_message', author: '/root', recipient: '/root/probe',
        content: []}, -4300) + message('assistant', '读文件', -100) + completed('work', true),
    [next]: childMeta(next, root, 1) + started('work') + context('work') + message('user', review, -200) +
      completed('work', true)
  })
  const found = await failedChildren(home, request)
  assert.deepEqual(found.map(item => [item.child, item.depth]), [[sibling, 1], [grandchild, 2]])
  assert.deepEqual(found[0].task, [])
  assert.deepEqual(found[0].progress, ['读文件'])
  assert.deepEqual(found[1].task, ['检查支付模块 3'])
})

test('parallel failures share one visible message on the root, sent only once', async t => {
  const four = [child, grandchild, sibling, next]
  const {home, file} = await setup(t, {
    [root]: rootMeta + started('root') + message('user', '修复支付') + four.map(id => spawned(id)).join('') +
      spawned(uuid(7), 500) + completed('root', false, 900),
    ...Object.fromEntries(four.map(id => [id, failedThread(id)]))
  })
  const {calls, options, added} = harness()
  options.pause = async () => {
    if (added().length) await appendFile(file(root), message('user', added()[0].params.input[0].text, 2500))
  }
  assert.equal(await continueSubagents(home, request, options), 'subagent-resumed')
  assert.equal(added().length, 1)
  assert.equal(added()[0].params.threadId, root)
  const text = added()[0].params.input[0].text
  assert.match(text, childNotice)
  assert.doesNotMatch(text, handoffTag)
  for (const id of four) assert.ok(text.includes(path.join(home, 'pirten-handoff', 'children', id + '.brief.json')))
  assert.deepEqual(calls.map(call => call.method), ['initialize', 'thread/queue/list', 'thread/queue/add'])
  assert.equal(await continueSubagents(home, request, options), 'duplicate')
})

test('a re-tasked subagent gets no message; interrupting the parent does not stop the continuation', async t => {
  const cases = [
    ['parent-handled', '', started('again', 600)],
    ['queued', event({type: 'turn_aborted', turn_id: 'root'}, 800), '']]
  for (const [expected, onRoot, onChild] of cases) {
    const {home} = await setup(t, {
      [root]: rootMeta + started('root') + spawned(child) + (onRoot || completed('root', false, 900)),
      [child]: failedThread(child)
    })
    const {calls, options} = harness()
    if (onChild) {
      // Retried by the parent while the message was still waiting for its turn.
      const file = path.join(home, 'sessions', '2026', '01', '01', 'rollout-2026-01-01T12-00-00-' + child + '.jsonl')
      await appendFile(path.join(home, 'sessions', '2026', '01', '01',
        'rollout-2026-01-01T12-00-00-' + root + '.jsonl'), started('later', 950))
      options.pause = async () => {
        await appendFile(file, onChild)
        await appendFile(file.replace(child, root), completed('later', false, 1000))
      }
    }
    assert.equal(await continueSubagents(home, request, options), expected === 'queued' ? 'subagent-queued' : 'handled')
    assert.equal(await status(home, child), expected)
    assert.equal(calls.length > 0, expected === 'queued')
  }
})

test('the message waits for the parent turn; a pause cancels it and withdraws a queued one', async t => {
  const threads = {[root]: rootMeta + started('root') + spawned(child), [child]: failedThread(child)}
  const {home, file} = await setup(t, threads)
  const first = harness()
  let waits = 0
  first.options.pause = async () => { if (++waits === 3) await appendFile(file(root), completed('root', false, 900)) }
  assert.equal(await continueSubagents(home, request, first.options), 'subagent-queued')
  assert.ok(waits > 3)
  await withdrawSubagents(home, ['codex'], undefined, first.options.start)
  assert.deepEqual(first.entries, [])
  assert.equal(await status(home, child), 'cancelled')

  const paused = await setup(t, threads)
  const second = harness({allowed: async () => false})
  assert.equal(await continueSubagents(paused.home, request, second.options), 'cancelled')
  assert.deepEqual(second.calls, [])
})

test('a root that hit its own limit gets the message on its continuation, never on itself', async t => {
  const {home, file} = await setup(t, {
    [root]: rootMeta + started('root') + context('root') + message('user', '修复支付') + spawned(child) +
      completed('root', true, 900),
    [child]: failedThread(child)
  })
  const {options, added} = harness()
  let waits = 0
  options.pause = async () => {
    if (++waits === 3) {
      await mkdir(path.join(home, 'pirten-handoff', root + '.abc'), {recursive: true})
      await writeFile(path.join(home, 'pirten-handoff', root + '.abc', 'successor.json'), JSON.stringify({thread: next}))
      await writeFile(file(next), meta(next, {source: 'cli', originator: 'codex-tui'}) +
        message('user', promptFor(root, 'brief.json'), 1500))
    }
  }
  assert.equal(await continueSubagents(home, request, options), 'subagent-queued')
  assert.ok(waits >= 3)
  assert.deepEqual(added().map(call => call.params.threadId), [next])
  // The notice itself never becomes a requirement of the user's.
  await appendFile(file(root), started('later', 3000) + context('later') +
    message('user', added()[0].params.input[0].text, 3100) + completed('later', true, 3200))
  const result = await readHandoff(home, file(root),
    {id: root, model: request.model, startedAt: +time + 3100, ended: +time + 3200})
  assert.deepEqual(result.brief.user.map(item => item.text), ['修复支付'])
})

test('an app server failure is retried by a later attempt or after a restart', async t => {
  const {home} = await setup(t, {
    [root]: rootMeta + started('root') + spawned(child) + completed('root', false, 900),
    [child]: failedThread(child)
  })
  const broken = harness({start: () => ({notify() {}, async call() { throw new Error('app-server-timeout') }, async close() {}})})
  assert.equal(await continueSubagents(home, request, broken.options), 'app-server-failed')
  assert.equal(await status(home, child), 'pending')
  const working = harness()
  assert.equal(await continueSubagents(home, request, working.options), 'subagent-queued')
  assert.equal(working.added().length, 1)
})

test('only replacements that keep failing are limited', async t => {
  for (const [sentBefore, replies, expected] of [[1, 0, 'subagent-early-limit'], [3, 5, 'subagent-loop-guard'],
    [2, 5, 'subagent-queued']]) {
    const {home} = await setup(t, {
      [root]: rootMeta + started('root') + message('user', '修复支付', -9000) + spawned(child) +
        completed('root', false, 900),
      [child]: childMeta(child, root, 1, {}, -100) + started('work') + context('work') +
        record('token_usage_record', {}, -90).repeat(replies) + completed('work', true)
    })
    const children = path.join(home, 'pirten-handoff', 'children')
    await mkdir(children, {recursive: true})
    for (let n = 0; n < sentBefore; n++) {
      await writeFile(path.join(children, uuid(6 + n) + '.json'),
        JSON.stringify({child: uuid(6 + n), root, status: 'queued', notified: +time - 5000, clientId: 'c' + n}))
    }
    const {options} = harness()
    const result = await continueSubagents(home, request, options)
    assert.equal(expected === 'subagent-queued' ? result : await status(home, child), expected)
    assert.ok((await readdir(children)).includes(child + '.brief.json'))
  }
})

test('a root that failed for another reason still gets the message after a minute', async t => {
  const {home} = await setup(t, {
    [root]: rootMeta + started('root') + spawned(child) + completed('root', true, 900),
    [child]: failedThread(child)
  })
  let clock = +time + 2000
  const {options, added} = harness({now: () => clock})
  options.pause = async ms => { clock += ms }
  assert.equal(await continueSubagents(home, request, options), 'subagent-queued')
  assert.ok(clock >= +time + 60_000)
  assert.deepEqual(added().map(call => call.params.threadId), [root])
})

test('a parent that stays busy is tried again later instead of being given up', async t => {
  const {home, file} = await setup(t, {
    [root]: rootMeta + started('root') + spawned(child), [child]: failedThread(child)})
  let clock = +time + 2000
  const {options, added} = harness({now: () => clock})
  options.pause = async () => { clock += 10 * 60_000 }
  assert.equal(await continueSubagents(home, request, options), 'subagent-waiting')
  assert.equal(await status(home, child), 'pending')
  await appendFile(file(root), completed('root', false, 900))
  assert.equal(await continueSubagents(home, request, {...options, pause: async () => {}}), 'subagent-queued')
  assert.equal(added().length, 1)
})

test('a waiting subagent failure survives a host restart in the usage cursor', async t => {
  const {home} = await setup(t, {})
  const usage = path.join(home, 'usage.jsonl')
  await writeFile(usage, '')
  const boot = () => {
    const seen = []
    const read = followUsage(usage, item => seen.push(item), undefined, undefined, home, {durable: true})
    return {seen, read}
  }
  const first = boot()
  await first.read(+time, new Set([provider]))
  await appendFile(usage, JSON.stringify(row) + '\n')
  await first.read(+time, new Set([provider]))
  assert.deepEqual(first.seen, [request])
  // Much later, with no newer traffic, a new host still has it until it completes.
  const second = boot()
  await second.read(+time + 3600_000, new Set([provider]))
  assert.equal(second.seen.length, 1)
  assert.equal(second.seen[0].child, true)
  second.read.complete(second.seen[0])
  await second.read(+time + 3600_000, new Set([provider]))
  const third = boot()
  await third.read(+time + 3600_000, new Set([provider]))
  assert.deepEqual(third.seen, [])
})

test('a lost queue reply never repeats a notice the parent already has', async t => {
  const {home, file} = await setup(t, {
    [root]: rootMeta + started('root') + spawned(child) + completed('root', false, 900), [child]: failedThread(child)})
  const first = harness()
  const lossy = () => {
    const app = first.options.start()
    return {...app, async call(method, params) {
      const result = await app.call(method, params)
      if (method === 'thread/queue/add') {
        await appendFile(file(root), message('user', params.input[0].text, 1500))
        first.entries.length = 0
        throw new Error('app-server-timeout')
      }
      return result
    }}
  }
  assert.equal(await continueSubagents(home, request, {...first.options, start: lossy}), 'app-server-failed')
  assert.equal(await continueSubagents(home, request, first.options), 'handled')
  assert.equal(first.added().length, 1)
  assert.equal(await status(home, child), 'delivered')
})

test('a subagent re-tasked and rejected again gets one more message, not a third', async t => {
  const {home, file} = await setup(t, {
    [root]: rootMeta + started('root') + spawned(child) + completed('root', false, 900), [child]: failedThread(child)})
  const {options, added, entries} = harness()
  assert.equal(await continueSubagents(home, request, options), 'subagent-queued')
  entries.length = 0 // the parent ran the first notice
  for (const [turn, offset, expected] of [['again', 100_000, 'subagent-queued'], ['third', 200_000, 'duplicate']]) {
    await appendFile(file(child), started(turn, offset) + context(turn) + completed(turn, true, offset + 100))
    const at = new Date(+time + offset)
    const next = childCandidate({...row, t: at.toISOString(), ms: 100}, +at + 100, provider)
    assert.equal(await continueSubagents(home, next, {...options, now: () => +at + 2000}), expected)
  }
  assert.equal(added().length, 2)
})

test('Mac 桌面主会话有目标、已有排队消息或用户已继续时不补派子任务',async t=>{
  for(const reason of ['goal','queue','user']) {
    const r=childCandidate(row,+time,provider,60000,false,{target:'codexhost',desktop:true})
    const parent=meta(root,{source:'vscode',originator:'Codex Desktop',thread_source:'user',model_provider:'openai',cwd:'/work'})+
      started('root')+record('turn_context',{turn_id:'root',cwd:'/work',model:r.model,sandbox_policy:{type:'danger-full-access'},approval_policy:'never'})+
      spawned(child)+completed('root',false,800)+(reason==='user'?message('user','已自行处理',900):'')
    const {home}=await setup(t,{[root]:parent,[child]:failedThread(child)})
    const {options,added,entries}=harness({mac:{desktop:true},goal:reason==='goal'?{status:'active'}:null})
    if(reason==='queue') entries.push({id:'user',clientUserMessageId:'user'})
    assert.equal(await continueSubagents(home,r,options),'parent-changed',reason)
    assert.equal(added().length,0)
  }
})

test('Mac 子任务只从匹配的主会话通知，Belay 与 CodexHost 使用各自客户端且不重复发送', async t=>{
  for(const host of ['belay','codexhost','desktop']) {
    const agent=host==='belay'?'belay':'codex'
    const originator={belay:'belay',codexhost:'codexhost_identity_reader',desktop:'Codex Desktop'}[host]
    const mac={desktop:true,belay:true,children:true}
    const r=childCandidate({...row,agent,ep:'/backend-api/codex/responses'},+time,provider,60000,false,
      {target:host==='belay'?'belay':'codexhost',desktop:true})
    assert.ok(r)
    const parent=meta(root,{source:'vscode',originator,thread_source:'user',model_provider:'openai',cwd:'/work'})+
      started('root')+record('turn_context',{turn_id:'root',cwd:'/work',model:r.model,sandbox_policy:{type:'danger-full-access'},approval_policy:'never'})+
      spawned(child)+completed('root',false,800)
    const {home,file}=await setup(t,{[root]:parent,[child]:failedThread(child)})
    const calls=[]
    const run=async args=>{
      if(args[1]==='read')return {threadId:root,cwd:'/work',harnessId:'codex',status:'completed',turn:{turnId:'root',status:'completed'},pendingQuestions:[]}
      assert.equal(args[1],'send');calls.push(args.at(-1));return {threadId:root,turnId:'new',harnessId:'codex'}
    }
    const api={workspaces:async()=>[{id:'ws',sessions:1}],sessions:async()=>[{provider_session_id:root,id:'00000000-0000-4000-8000-000000000001',
      status:'idle',provider:'codex',mode:'solo',cwd:'/work',settings:{model:r.model,approvals:'full'},last_turn:{status:'completed'}}],
      entries:async()=>[{turn:1,body:{type:'user',provider_turn:'root'}},{turn:1,body:{type:'turn',status:'completed'}}],
      send:async(ws,id,text)=>{calls.push(text);return {session_id:id,id:'sent',body:{type:'user',text}}}}
    const {options,added}=harness({mac,run,belayConnect:async()=>api,connect:async()=>({queueEmpty:async()=>true,getGoal:async()=>null})})
    options.pause=async()=>{if(added().length)await appendFile(file(root),message('user',added()[0].params.input[0].text,2500))}
    assert.equal(await continueSubagents(home,r,options),'subagent-resumed',host)
    assert.equal(await continueSubagents(home,r,options),'duplicate')
    assert.equal(added().length,host==='desktop'?1:0)
    assert.equal(calls.length,host==='desktop'?0:1)
    assert.match(calls[0]||added()[0].params.input[0].text,childNotice)
  }
})
