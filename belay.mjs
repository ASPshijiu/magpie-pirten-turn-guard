import {X509Certificate} from 'node:crypto'
import {constants} from 'node:fs'
import {lstat, open} from 'node:fs/promises'
import {request} from 'node:https'
import os from 'node:os'
import path from 'node:path'
import {setTimeout as sleep} from 'node:timers/promises'
import {branchPrompt, findRollout, handoffError, promptFor, sessionId, sourceSnapshot} from './handoff.mjs'

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i

async function localFile(name) {
  const file = await open(name,constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const info = await file.stat()
    if (!info.isFile() || info.size > 65536 || info.uid !== process.getuid() || info.mode & 0o077) {
      throw new Error('belay-local-file')
    }
    return await file.readFile()
  } finally { await file.close() }
}

// 使用已配对的本机桌面客户端。只接受回环地址和记录中的服务端证书，
// 不自动配对，不经代理，不跟随重定向，不把凭据或会话内容写入日志。
export async function belayChannel(home = os.homedir()) {
  const app = path.join(home,'Library/Application Support/com.coldsmirk.belay')
  const servers = JSON.parse(await localFile(path.join(app,'servers.json')))
  const local = servers.filter(s=>s.kind === 'local')
  const port = local[0]?.address?.match(/^(?:https:\/\/)?(?:127\.0\.0\.1|localhost):(\d{1,5})\/?$/)?.[1]
  if (local.length !== 1 || !Number(port) || +port > 65535 || local[0].protocol?.major !== 1) throw new Error('belay-server')
  const ca = await localFile(path.join(home,'.belay/identity/server.crt'))
  const server = new X509Certificate(ca)
  if (server.fingerprint256.replaceAll(':','').toLowerCase() !== local[0].fingerprint?.toLowerCase()) {
    throw new Error('belay-certificate')
  }
  const cert = await localFile(path.join(app,'identity/client.crt'))
  const key = await localFile(path.join(app,'identity/client.key'))
  function api(route,method='GET',body) {
    const data = body && JSON.stringify(body)
    return new Promise((resolve,reject)=>{
      const fail = () => reject(new Error('belay-request'))
      const req = request({hostname:'127.0.0.1',port:+port,method,path:'/api/workspaces'+route,
        ca,cert,key,agent:false,rejectUnauthorized:true,signal:AbortSignal.timeout(15000),
        checkServerIdentity:(_,peer)=>peer.raw?.equals(server.raw)?undefined:new Error('belay-certificate'),
        headers:{accept:'application/json',...(data?{'content-type':'application/json','content-length':Buffer.byteLength(data)}:{})}
      },res=>{
        const chunks=[]
        let bytes=0
        res.on('error',fail)
        res.on('data',part=>{
          bytes+=part.length
          if (bytes>8*1024*1024) { res.destroy(); fail(); return }
          chunks.push(part)
        })
        res.on('end',()=>{
          if (method==='DELETE') return res.statusCode===204 ? resolve() : fail()
          if (res.statusCode < 200 || res.statusCode >= 300) return fail()
          try { resolve(JSON.parse(Buffer.concat(chunks))) } catch { fail() }
        })
      })
      req.on('error',fail)
      req.end(data)
    })
  }
  function route(ws,id) {
    if (!/^[\w-]+$/.test(ws) || (id !== undefined && !uuid.test(id))) throw new Error('belay-id')
    return '/'+ws+'/sessions'+(id===undefined?'':'/'+id)
  }
  return {
    workspaces:()=>api(''),
    sessions:async ws=>(await api(route(ws))).sessions,
    entries:async (ws,id)=>(await api(route(ws,id)+'/entries?before=2147483647')).entries,
    deleteSession:(ws,id)=>{
      if (!uuid.test(id)) throw new Error('belay-id')
      return api(route(ws,id),'DELETE')
    },
    create:(ws,data)=>api(route(ws),'POST',data),
    title:(ws,id,title)=>api(route(ws,id),'PATCH',{title}),
    send:async (ws,id,text)=>(await api(route(ws,id)+'/turns','POST',{text})).entry
  }
}

// Belay 的会话编号不同于 Magpie 记录的 Codex 线程编号。工作树可以在
// 工作区根目录以外，不能按项目名或路径前缀推断会话归属。
async function locate(client,id) {
  const found=[]
  for (const ws of await client.workspaces()) {
    if (ws.missing || !ws.sessions) continue
    for (const session of await client.sessions(ws.id)) {
      if (session.provider_session_id===id) found.push({ws:ws.id,session})
    }
  }
  if (found.length===1) return found[0]
}

function eligible(session,turn) {
  return session?.provider==='codex' && session.mode==='solo' && uuid.test(session.id) &&
    session.cwd===turn.cwd && session.settings?.model===turn.model && session.settings.approvals==='full' &&
    !session.goal && !session.launcher &&
    !session.failure_resume && !session.limit_resume && !session.queue?.length && !session.queued &&
    !session.questions?.length && !session.approvals?.length && !session.compacting_since
}

function sameSettings(a,b) {
  return a.endpoint===b.endpoint && ['model','effort','approvals','extended_context','speed'].every(k=>a.settings[k]===b.settings[k])
}

async function failedTurn(client,ws,session,turn,kind) {
  if (!eligible(session,turn) || session.status!=='error' || session.last_turn?.status!=='failed' ||
      !handoffError(session.last_turn.fault?.text,kind)) return false
  const entries=await client.entries(ws,session.id)
  const last=entries.at(-1)
  const user=entries.findLast(e=>e.body?.type==='user')
  return last?.body?.type==='turn' && last.body.status==='failed' && user?.turn===last.turn &&
    user?.body?.provider_turn===turn.turn_id
}

async function branchReady(client,ws,id,entry,current) {
  const deadline=Date.now()+90000
  while (Date.now()<deadline && await current()) {
    const child=(await client.sessions(ws)).find(x=>x.id===id)
    if (child?.status==='idle' && child.last_turn?.status==='completed') {
      const entries=await client.entries(ws,id)
      const last=entries.at(-1)
      return last?.body?.type==='turn' && last.body.status==='completed' && last.turn===entry.turn &&
        entries.findLast(x=>x.body?.type==='user')?.id===entry.id
    }
    if (!['working','idle'].includes(child?.status)) return false
    await sleep(1000)
  }
  return false
}

export async function launchBelay(turn,brief,saved,options) {
  let stage='read'
  try {
    const client=await (options.belayConnect || belayChannel)()
    const source=await locate(client,brief.source)
    if (!source) return 'belay-source-missing'
    const {ws,session}=source
    const safe=async original=>original?.provider_session_id===brief.source && original.id===session.id &&
      await failedTurn(client,ws,original,turn,options.kind) && sameSettings(original,session) && await options.current()
    if (!await safe(session)) return 'belay-source-changed'
    const name='pirten-'+brief.source.slice(-12)
    const title='Pirten 接续 · '+(path.basename(brief.cwd)||'Codex').slice(0,70)+' · '+brief.source.slice(-6)
    // 用户能在执行期间修改推理强度。以 Belay 当前选项为准，发消息前再核对。
    const {model,effort,approvals,extended_context,speed}=session.settings
    const settings={model,effort,approvals,extended_context,...(speed?{speed}:{})}
    if (session.endpoint && !uuid.test(session.endpoint)) return 'belay-source-changed'
    if (!options.claimTab()) return 'duplicate'
    stage='create'
    const created=await client.create(ws,{name,provider:'codex',mode:'solo',cwd:brief.cwd,settings,
      ...(session.endpoint?{endpoint:session.endpoint}:{})})
    if (!eligible(created,turn) || !sameSettings(created,session) || created.name!==name || created.id===session.id ||
        created.status!=='idle' || created.last_turn || !await options.current()) return 'belay-create-unconfirmed'
    // 设置标题会让 Belay 启动 Codex，通过返回的线程编号核实接收方。
    stage='prepare'
    const child=await client.title(ws,created.id,title)
    const reader=child?.provider_session_id
    if (child?.id!==created.id || !sessionId.test(reader) || reader===brief.source) return 'belay-prepare-unconfirmed'
    async function send(text,branch) {
      const list=await client.sessions(ws)
      const next=list.find(x=>x.id===created.id)
      if (!eligible(next,turn) || next.provider_session_id!==reader || next.status!=='idle' || !sameSettings(next,session) ||
          !await safe(list.find(x=>x.id===session.id))) return
      const entries=await client.entries(ws,next.id)
      if (branch ? entries.at(-1)?.turn!==branch.turn || entries.at(-1)?.body?.status!=='completed' : entries.length) return
      if (!await options.current()) return
      stage='send'
      const entry=await client.send(ws,next.id,text)
      if (!entry?.id || entry.session_id!==next.id || entry.body?.type!=='user' || entry.body.text!==text) {
        throw new Error('belay-receipt')
      }
      return entry
    }
    let branch
    if (options.askBranch) {
      branch=await send(branchPrompt)
      if (!branch || !await branchReady(client,ws,created.id,branch,options.current)) return 'belay-branch-stopped'
    }
    const sent=await send(promptFor(brief.source,saved,false,brief.pendingQuestions),branch)
    // 发送回执只有 Belay 消息编号。Codex 轮次要在读完摘要后通过这条消息核对。
    if (sent) options.onHandoff?.(reader,undefined,{ws,sourceId:session.id,readerId:created.id,
      entryId:sent.id,entryTurn:sent.turn,settings:session.settings,endpoint:session.endpoint})
    return sent?'belay-started':'belay-send-stopped'
  } catch {
    return stage==='read'?'belay-unavailable':'belay-'+stage+'-unconfirmed'
  }
}

// 等待期间接手会话可能再次到达上限并已被删除。只沿已确认的交接收据
// 查找同一工作区内仍在执行的后继，不能用项目名或相似标题替代凭证。
async function nextReader(home,client,ticket,list) {
  const seen=new Set([ticket.source])
  let parent=ticket.reader
  while (!seen.has(parent)) {
    seen.add(parent)
    const dir=path.join(home,'pirten-handoff',parent)
    const {reader,digest}=JSON.parse(await localFile(path.join(dir,'launch.lock')))
    if (!sessionId.test(reader) || seen.has(reader) || !/^[0-9a-f]{64}$/.test(digest)) return
    const matches=list.filter(s=>s.provider_session_id===reader)
    if (matches.length>1) return
    const child=matches[0]
    if (child) {
      const entries=await client.entries(ticket.belay.ws,child.id)
      const prompt=promptFor(parent,path.join(dir,'brief.json'))
      if (!entries.some(e=>e.session_id===child.id && e.body?.type==='user' && e.body.provider_turn && e.body.text===prompt)) return
      return child
    }
    parent=reader
  }
}

// 首次确认时提示必须仍是接手的当前轮次。长命令退出后允许已经成功
// 完成交接的会话继续其他轮次，仍需核对原始消息。
async function readerAccepted(home,client,ticket) {
  const {source,reader,readerTurn,cwd,belay:proof}=ticket
  const {ws,readerId,entryId,entryTurn,settings}=proof
  const list=await client.sessions(ws)
  const matches=list.filter(s=>s.provider_session_id===reader)
  if (matches.length>1) return
  let child=matches[0]
  if (child) {
    if (child.id!==readerId) return
    const entries=await client.entries(ws,readerId)
    const sent=entries.find(e=>e.id===entryId)
    if (!sent || sent.session_id!==readerId || sent.turn!==entryTurn || sent.body?.type!=='user' ||
        sent.body.provider_turn!==readerTurn || sent.body.text!==promptFor(source,path.join(home,'pirten-handoff',source,'brief.json'))) return
    if (entries.at(-1)?.turn!==entryTurn || entries.findLast(e=>e.body?.type==='user')!==sent) {
      if (!ticket.verifiedReader || !entries.some(e=>e.turn===entryTurn && e.body?.type==='turn' && e.body.status==='completed')) return
    }
  } else if (ticket.verifiedReader && ticket.runningCommands?.length) {
    child=await nextReader(home,client,ticket,list)
  }
  if (!eligible(child,{cwd,model:settings.model}) || !sameSettings(child,proof) ||
      !(child.status==='working' || (child.status==='idle' && child.last_turn?.status==='completed'))) return
  return child
}

// 只有在收到真实交接回执后才登记等待。恢复时再次确认两边的身份与原失败轮次。
export async function finishBelayDeletion(home,ticket,active,connect=belayChannel) {
  const skipped='belay-delete-skipped',unknown='belay-delete-unconfirmed'
  let submitted=false
  try {
    const {source,reader,sourceTurn,readerTurn,cwd,belay:proof}=ticket
    const {ws,sourceId,readerId,entryId,entryTurn,settings,kind}=proof
    if (!active() || !sessionId.test(source) || !sessionId.test(reader) || source===reader ||
        !uuid.test(sourceId) || !uuid.test(readerId) || sourceId===readerId || !sourceTurn || !readerTurn ||
        !entryId || !Number.isSafeInteger(entryTurn) || entryTurn<0 || ticket.goal || ticket.archive) return skipped
    if (ticket.runningCommands?.length && !ticket.verifiedReader) {
      if (!await readerAccepted(home,await connect(),ticket) || !active()) return skipped
      ticket.verifiedReader=true
    }
    const snapshot=await sourceSnapshot(home,ticket,active,true)
    if (!snapshot || !active()) return skipped
    const client=await connect()
    const turn={cwd,model:settings.model,turn_id:sourceTurn}
    const child=await readerAccepted(home,client,ticket)
    if (!child || !active()) return skipped
    const original=(await client.sessions(ws)).find(s=>s.id===sourceId)
    if (!original) return 'belay-source-gone'
    if (original?.provider_session_id!==source || !sameSettings(original,proof) ||
        (original.background_tasks!==undefined && (!Array.isArray(original.background_tasks) || original.background_tasks.length)) ||
        !await failedTurn(client,ws,original,turn,kind)) return skipped
    // 等待期间可能恢复了另一段会话，或原轮次又追加了记录。
    const {file,info}=snapshot
    if (await findRollout(home,source,'belay')!==file) return skipped
    if (ticket.claimDelete && (!active() || !await ticket.claimDelete())) return skipped
    const latest=await lstat(file)
    if (!latest.isFile() || latest.ino!==info.ino || latest.dev!==info.dev || latest.size!==info.size ||
        latest.mtimeMs!==info.mtimeMs || !active()) return skipped
    submitted=true
    await client.deleteSession(ws,sourceId)
    const after=await client.sessions(ws)
    return !after.some(s=>s.id===sourceId) && after.some(s=>s.id===child.id && s.provider_session_id===child.provider_session_id)
      ? 'belay-deleted' : unknown
  } catch {
    return submitted ? unknown : skipped
  }
}
