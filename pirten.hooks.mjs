import { randomUUID } from 'node:crypto'
import { constants, readFileSync, statSync } from 'node:fs'
import { open, readdir, rename, unlink, writeFile } from 'node:fs/promises'
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import os from 'node:os'
import path from 'node:path'
import { candidate, cleanupReadBrief, isLocalCodexUsage, selectedProviders, sessionId } from './handoff.mjs'
import { findCodex, recoverFocus, recoverWaiting, transfer } from './launch.mjs'
import { finishHandoff } from './codexhost.mjs'
import { finishBelayDeletion } from './belay.mjs'
import { createBelaySync } from './belay-sync.mjs'
import { createMacDesktop } from './desktop.mjs'

import { isStopped, recordStop, rejectedContinuation } from './stop.mjs'

const idleHelper = fileURLToPath(new URL('./idle_review.py', import.meta.url))

const defaultHome = process.env.CODEX_HOME || path.join(os.homedir(), '.codex')
const defaultUsage = path.join(os.homedir(), '.config', 'magpie', 'usage.jsonl')

function logError(error) {
  const code = error.code || error.message
  console.warn('[pirten-handoff]', /^[a-zA-Z_-]+$/.test(code) ? code : 'read-error')
}

// Start at EOF on the first live request. The usage file is appended at response time.
// No request or response is modified. The watcher stops when traffic goes idle.
export function followUsage(file, consume, onSuccess, target, belay = false, onFailure, desktop = false) {
  if (typeof target === 'function') {
    onFailure = target
    target = undefined
  }
  const initial = statSync(file, { throwIfNoEntry: false })
  let offset = initial?.size || 0
  let inode = initial?.ino
  let fragment = Buffer.alloc(0)
  return async function readNew(now, provider) {
    let handle
    try { handle = await open(file, 'r') } catch (error) {
      if (error.code === 'ENOENT') return
      throw error
    }
    try {
      const { size, ino } = await handle.stat()
      if (ino !== inode || size < offset) {
        inode = ino
        offset = 0
        fragment = Buffer.alloc(0)
      }
      if (size === offset) return
      const chunk = Buffer.alloc(Math.min(size - offset, 1024 * 1024))
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, offset)
      offset += bytesRead
      const data = Buffer.concat([fragment, chunk.subarray(0, bytesRead)])
      const boundary = data.lastIndexOf(10) + 1
      fragment = Buffer.from(data.subarray(boundary))
      for (const line of data.subarray(0, boundary).toString('utf8').split('\n')) {
        if (!line.trim()) continue
        let row
        try { row = JSON.parse(line) } catch { continue }
        const selected = provider instanceof Set ? (provider.has(row?.provider) && row.provider) : provider
        const client = belay && row?.agent === 'belay' ? 'belay' : target
        if (row?.status >= 400) await onFailure?.(row)
        const request = candidate(row, now, selected, client, desktop)
        if (request) consume(request)
        // A routed handoff can finish reading its brief on a different provider.
        if (row?.status === 200 && !row.kind && isLocalCodexUsage(row,client,desktop)) {
          onSuccess?.(row.session,client)
        }
      }
    } finally {
      await handle.close()
    }
  }
}

// Separate lifetime: the limit watcher goes idle after 20 minutes, before
// the first 30-minute review would ever be due.
export function reviewScheduler(start, every = setInterval, cancel = clearInterval) {
  let timer, since, child, ready
  function tick() {
    try {
      if (!child) {
        const worker = start()
        if (!worker) return
        child = worker
        ready = true
        const forget = () => { if (worker === child) child = undefined }
        worker.on('error', error => { forget(); logError(error) })
        worker.on('close', forget)
        worker.stdin.on('error', forget)
        createInterface({input: worker.stdout}).on('line', line => {
          // The saved switch no longer matches: stop until a request brings new options.
          if (line === 'stopped' && worker === child) {
            cancel(timer)
            child = timer = since = undefined
          } else if (line === 'ready' && worker === child) ready = true
          else if (/^(?:[0-9a-f]{8}|worker) [a-zA-Z-]+$/.test(line)) console.info('[pirten-review]', line)
        })
      }
      if (ready && child.stdin.writable) {
        ready = false
        child.stdin.write(String(since) + '\n')
      }
    } catch (error) { logError(error) }
  }
  return options => {
    // An empty selection still tracks children, but can never dispatch a review.
    const next = options?.idleReview === true &&
      Number.isSafeInteger(options.reviewSince) && options.reviewSince > 0 ? options.reviewSince : undefined
    if (next === since) return
    if (timer) cancel(timer)
    child?.stdin.end()
    child = timer = undefined
    since = next
    if (!since) return
    timer = every(tick, 30000)
    timer?.unref?.()
    tick()
  }
}

const review = reviewScheduler(() => {
  // Desktop can still record children if its PATH does not include the CLI.
  const codex = findCodex() || []
  const python = path.join(process.env.SystemRoot || 'C:\\Windows', 'py.exe')
  return spawn(python, ['-3', '-I', '-B', idleHelper, ...codex],
    {windowsHide: true, shell: false, stdio: ['pipe', 'pipe', 'ignore']})
})

// The usage watcher can see an error up to a poll interval after it ended.
// Count that interval toward the configured delay, not on top of it.
export function handoffDelay(ended, seconds, now = Date.now()) {
  const delay = Math.max(1, Math.min(30, Number(seconds) || 1)) * 1000
  return Math.max(0, delay - Math.max(0, now - ended))
}

// A rejection written while the host was restarting is judged once on start.
export async function rescan(file, judgeRow, since, limit = 256 * 1024) {
  let handle
  try { handle = await open(file, 'r') } catch (error) {
    if (error.code === 'ENOENT') return
    throw error
  }
  try {
    const { size } = await handle.stat()
    const chunk = Buffer.alloc(Math.min(size, limit))
    await handle.read(chunk, 0, chunk.length, size - chunk.length)
    for (const line of chunk.toString('utf8').split('\n')) {
      let row
      try { row = JSON.parse(line) } catch { continue }
      if (row?.status >= 400 && Date.parse(row.t) + Number(row.ms) > since) await judgeRow(row)
    }
  } finally {
    await handle.close()
  }
}

// 只保存已经核实接手轮次、仍在等待命令退出的交接。两种操作不共用文件，
// 单独的 launch.lock 不能授权归档或删除，也不保存消息、命令或连接凭据。
export function archiveQueue(home, config = path.join(os.homedir(), '.config', 'magpie', 'plugins.json')) {
  const root = path.join(home,'pirten-handoff')
  const suffix = belay => belay ? '.belay-delete-wait.json' : '.archive-wait.json'
  const file = (source,belay) => path.join(root,source+suffix(belay))
  function revision() {
    const info = statSync(config,{throwIfNoEntry:false})
    return info && [info.ino,info.size,info.mtimeMs].join('/')
  }
  async function read(name) {
    const handle = await open(name,constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      const info = await handle.stat()
      if (!info.isFile() || info.size > 32768 || info.uid !== process.getuid() || info.mode & 0o077) throw new Error('archive-record')
      return JSON.parse(await handle.readFile('utf8'))
    } finally { await handle.close() }
  }
  async function proof(source,reader) {
    const receipt = await read(path.join(root,source,'launch.lock'))
    if (receipt.reader !== reader || !/^[0-9a-f]{64}$/.test(receipt.digest)) throw new Error('archive-receipt')
    return receipt.digest
  }
  function validFields(r) {
    return sessionId.test(r.source) && sessionId.test(r.reader) && r.reader !== r.source && !r.goal &&
      [r.sourceTurn,r.readerTurn,r.provider].every(value=>typeof value === 'string' && value.length) &&
      typeof r.cwd === 'string' && path.isAbsolute(r.cwd) && Number.isSafeInteger(r.sourceBytes) &&
      r.sourceBytes > 0 && Number.isFinite(r.sourceMtime) && /^[0-9a-f]{64}$/.test(r.sourceDigest) &&
      Array.isArray(r.runningCommands) && (r.runningCommands.length > 0 || !!r.desktop) &&
      (!r.desktop || (!r.belay && /^[0-9a-f]{64}$/.test(r.desktop.briefDigest) &&
        typeof r.desktop.sourceFile==='string' && path.isAbsolute(r.desktop.sourceFile))) &&
      (r.idleMinutes===undefined || (r.belay && [5,15,30,60].includes(r.idleMinutes))) &&
      (r.belayAgents===undefined || (r.belay && Array.isArray(r.belayAgents) &&
        r.belayAgents.every(id=>typeof id==='string' && sessionId.test(id) && id!==r.source))) &&
      (r.commandTurns===undefined || ((r.belay || r.desktop) && r.commandTurns && typeof r.commandTurns==='object' &&
        !Array.isArray(r.commandTurns) && Object.entries(r.commandTurns).every(([id,turn])=>
          r.runningCommands.includes(id) && typeof turn==='string' && /^[\w-]{1,100}$/.test(turn)))) &&
      r.runningCommands.every(id=>typeof id === 'string' && /^\d+$/.test(id))
  }
  async function belayProof(ticket,digest) {
    const {ws,sourceId,readerId,entryId,entryTurn,sourceFile,kind,briefDigest,endpoint,settings}=ticket.belay
    const {receiptReader,receiptDigest}=ticket.belay
    if (receiptReader!==undefined || receiptDigest!==undefined) {
      if (!sessionId.test(receiptReader) || [ticket.source,ticket.reader].includes(receiptReader) ||
          await proof(ticket.reader,receiptReader)!==receiptDigest) throw new Error('belay-successor-receipt')
    }
    if (!ws || !sourceId || !readerId || !entryId || !Number.isSafeInteger(entryTurn) || !path.isAbsolute(sourceFile) ||
        !settings?.model || settings.approvals!=='full' || briefDigest!==digest) throw new Error('belay-receipt')
    const {model,effort,approvals,extended_context,speed}=settings
    return {ws,sourceId,readerId,entryId,entryTurn,sourceFile,kind,briefDigest,endpoint,receiptReader,receiptDigest,
      settings:{model,effort,approvals,extended_context,speed}}
  }
  async function save(ticket) {
    const {source,sourceTurn,reader,readerTurn,provider,cwd,sourceBytes,sourceMtime,sourceDigest,runningCommands} = ticket
    const version = revision()
    if (!version || !validFields(ticket) || (ticket.belay ? ticket.archive || !ticket.verifiedReader : !ticket.archive)) {
      throw new Error('archive-ticket')
    }
    const digest = await proof(source,reader)
    const record = {source,sourceTurn,reader,readerTurn,provider,cwd,sourceBytes,sourceMtime,sourceDigest,runningCommands,version,digest}
    if (ticket.belay) record.belay = await belayProof(ticket,digest)
    if (ticket.desktop) {
      const {sourceFile,originator,modelProvider,model,kind,briefDigest}=ticket.desktop
      if (briefDigest!==digest) throw new Error('desktop-receipt')
      record.desktop={sourceFile,originator,modelProvider,model,kind,briefDigest}
    }
    if (ticket.idleMinutes) record.idleMinutes=ticket.idleMinutes
    if (ticket.commandTurns) record.commandTurns = ticket.commandTurns
    if (ticket.belayAgents) record.belayAgents = ticket.belayAgents
    await writeFile(file(source,ticket.belay),JSON.stringify(record),{flag:'wx',mode:0o600})
    return record
  }
  async function valid(record) {
    return record.version && record.version === revision() && validFields(record) &&
      (!record.belay || !!await belayProof(record,record.digest)) &&
      (!record.desktop || record.desktop.briefDigest===record.digest) &&
      record.digest === await proof(record.source,record.reader)
  }
  async function pending() {
    const jobs=[]
    for (const name of await readdir(root).catch(error=>{
      if (error.code === 'ENOENT') return []
      throw error
    })) {
      const belay=name.endsWith(suffix(true))
      if (!belay && !name.endsWith(suffix(false))) continue
      const source=name.slice(0,-suffix(belay).length)
      if (!sessionId.test(source)) continue
      try {
        const entry = await read(file(source,belay))
        if (!!entry.belay===belay && entry.source === source && await valid(entry)) { jobs.push(entry); continue }
      } catch (error) { if (error.code !== 'ENOENT') logError(error) }
      await unlink(file(source,belay)).catch(error=>{ if (error.code !== 'ENOENT') logError(error) })
    }
    return jobs
  }
  // 并发 unlink 在 Mac 上可能多次返回成功。只有能读到自己移走的
  // 那份等待项的实例才可提交，归档结果不明时也不再重放。
  async function claim(record) {
    try {
      const name = file(record.source,record.belay)
      const owned = name + '.' + randomUUID()
      await rename(name,owned)
      try {
        return JSON.stringify(await read(owned)) === JSON.stringify(record) && !!await valid(record)
      } finally { await unlink(owned) }
    } catch (error) {
      if (error.code !== 'ENOENT') logError(error)
      return false
    }
  }
  return {save,pending,claim,current:record=>record.version === revision()}
}

// 等待期间即使没有新请求，也要以本机插件当前的显式授权为准。
function liveBelayOptions() {
  const spec=path.join(os.homedir(),'.local/share/magpie-pirten-codexhost')
  const file=path.join(os.homedir(),'.config/magpie/plugins.json')
  try {
    const plugin=JSON.parse(readFileSync(file,'utf8')).plugins.find(p=>p.spec===spec)
    const options=plugin?.options
    if (!plugin?.off && options?.enabled!==false && options?.belay===true) return options
  } catch (error) {
    logError(error)
  }
}

function belayDeleteEnabled(provider) {
  const options=liveBelayOptions()
  return options?.deleteBelayOriginal===true && selectedProviders(options).has(provider)
}

export function createGuard({ home, usage, platform, launch, finish = finishHandoff, connect, queue, belayConnect, macDesktop,
  verifyDelete = belayDeleteEnabled, startSync = createBelaySync,
  verifyIdle = minutes => liveBelayOptions()?.belayIdleMinutes===minutes }) {
  const target = platform === 'darwin' ? 'codexhost' : platform === 'win32' ? 'cli' : undefined
  let timer, until, current, settings, read, inFlight, recovering
  let seenBelay=false
  let sync,nextSync=0
  const pending = new Map()
  const running = new Map()
  const checked = new Set()
  const cleaning = new Map()
  // 恢复期间原对话一旦有新请求，尚未读出的等待项也必须撤销。
  let resuming
  const handoffs = new Map()

  async function received(receipt, pendingRecord) {
    const ticket = handoffs.get(receipt.source)
    if (!ticket || ticket.checking || ticket.reader !== receipt.reader ||
        ticket.cwd !== receipt.cwd || ticket.sourceBytes !== receipt.sourceBytes) return
    if (ticket.belay) {
      if (!receipt.belayDigest || receipt.belayDigest !== ticket.belay.briefDigest || !receipt.readerTurn) return
      ticket.readerTurn = receipt.readerTurn
      if (ticket.idleMinutes) ticket.allowIdleClose=()=>active() &&
        settings.idleMinutes===ticket.idleMinutes && verifyIdle(ticket.idleMinutes)
    } else if (ticket.desktop) {
      if (!receipt.readerTurn || !receipt.desktopDigest || receipt.desktopDigest!==ticket.desktop.briefDigest) return
      ticket.readerTurn=receipt.readerTurn
    } else if (receipt.belayDigest || receipt.desktopDigest || ticket.readerTurn !== receipt.readerTurn) return
    ticket.checking = true
    const active = () => handoffs.get(ticket.source) === ticket && Date.now() < ticket.expires &&
      settings.enabled && (!ticket.desktop || settings.desktop) && settings.providers.has(ticket.provider) && (!pendingRecord || queue.current(pendingRecord)) &&
      (ticket.belay ? settings.deleteBelayOriginal && verifyDelete(ticket.provider) :
        ticket.goal ? settings.continueGoal : ticket.archive && settings.archiveOriginal)
    if (!ticket.goal && (ticket.archive || ticket.belay)) {
      // 20 分钟只限制取得收据的时间，收到后可以在本地等待命令退出。
      let waitingHost=false
      ticket.waitForCommands = async stage => {
        if (ticket.expires !== Infinity) {
          ticket.expires = Infinity
          if (queue && !pendingRecord) pendingRecord = await queue.save(ticket).catch(error=>{
            logError(error)
            throw error
          })
          console.info('[pirten-handoff]',ticket.source.slice(0,8),ticket.belay ? 'belay-delete-waiting' :
            stage==='desktop' ? 'desktop-waiting-writer' : 'archive-waiting-commands')
        }
        if (stage==='host' && !waitingHost) {
          waitingHost=true
          console.info('[pirten-handoff]',ticket.source.slice(0,8),'belay-delete-waiting-host')
        }
        return new Promise(resolve => setTimeout(resolve,5000).unref?.())
      }
      const claim = async () => {
        if (!pendingRecord) return true
        const record = pendingRecord
        pendingRecord = undefined
        return queue.claim(record)
      }
      if (ticket.belay) ticket.claimDelete = claim
      else ticket.claimArchive = claim
    }
    try {
      const status = ticket.belay ? await finishBelayDeletion(home,ticket,active,belayConnect) :
        ticket.desktop ? await (macDesktop || createMacDesktop(home)).archive(ticket,active) :
        active() ? await finish(home, ticket, active, undefined, connect) : 'handoff-stopped'
      if (status==='belay-deleted') sync?.removed(ticket)
      console.info('[pirten-handoff]', ticket.source.slice(0, 8), status)
    } finally {
      if (pendingRecord) await queue.claim(pendingRecord)
      if (handoffs.get(ticket.source) === ticket) handoffs.delete(ticket.source)
    }
  }

  async function restore(interrupted) {
    for (const record of await queue.pending()) {
      if (interrupted !== resuming) return
      const permitted = record.belay ? settings.deleteBelayOriginal && verifyDelete(record.provider) : settings.archiveOriginal
      if (interrupted.has(record.source) || !permitted || !settings.providers.has(record.provider)) {
        await queue.claim(record)
        continue
      }
      if (handoffs.has(record.source) || running.has(record.source) || pending.has(record.source)) continue
      handoffs.set(record.source,{...record,verifiedReader:true,archive:!record.belay,expires:Date.now()+1200000})
      console.info('[pirten-handoff]',record.source.slice(0,8),record.belay ? 'belay-delete-resumed' : 'archive-resumed')
      void received(record.belay ? {...record,belayDigest:record.digest} :
        record.desktop ? {...record,desktopDigest:record.digest} : record,record).catch(logError)
    }
  }

  function scheduleCleanup(reader,client) {
    if (checked.has(reader) || cleaning.has(reader)) return
    // The gateway can finish slightly before Codex flushes its usage record.
    const task = setTimeout(async () => {
      try {
        // 不让长时间运行的构建或模拟器占住接手对话的文件流。
        if (client==='codexhost' && settings.desktop && statSync(path.join(home,'pirten-handoff','successors',reader+'.json'),{throwIfNoEntry:false})?.isFile()) client='desktop'
        const result = await cleanupReadBrief(home, reader, client, receipt => {
          void received(receipt).catch(logError)
        })
        if (result !== 'waiting') {
          if (checked.size >= 256) checked.delete(checked.values().next().value)
          checked.add(reader)
        }
      } catch (error) {
        if (error.code !== 'ENOENT') logError(error)
      } finally {
        cleaning.delete(reader)
      }
    }, 1500)
    cleaning.set(reader, task)
  }

  function schedule(request) {
    if (!settings.enabled || !settings.providers.has(request.provider)) return
    const belay = request.target === 'belay'
    const deleteRequested = belay && settings.deleteBelayOriginal
    const minutes=deleteRequested && settings.idleMinutes
    const prior = running.get(request.id)
    if (prior && prior.ended >= request.ended) return
    if (prior) prior.cancelled = true
    clearTimeout(pending.get(request.id)?.timer)
    const job = { ended: request.ended, belay, cancelled: false }
    job.timer = setTimeout(async () => {
      // Wait for the previous turn to release its launch.lock. A second 400
      // from a real follow-up must not be lost as a duplicate.
      if (prior?.done) await prior.done.catch(() => {}) // logged by the original job
      if (pending.get(request.id) !== job) return
      pending.delete(request.id)
      if (!settings.enabled || !settings.providers.has(request.provider)) return
      job.archive = !belay && settings.archiveOriginal
      job.goal = !belay && settings.continueGoal
      job.deleteBelayOriginal = deleteRequested && settings.deleteBelayOriginal
      running.set(request.id, job)
      try {
        if (settings.stopOnRejection && await isStopped(home, settings.resumeAfterStop)) {
          console.info('[pirten-handoff]', request.id.slice(0, 8), 'stopped-after-rejection')
          return
        }
        job.done = transfer(home, { ...request, belayConnect, desktop:settings.desktop,macDesktop,queue:settings.queue, askBranch: settings.askBranch,
          continueGoal: job.goal, deleteBelayOriginal: job.deleteBelayOriginal,
          onHandoff: ticket => {
            const archive = job.archive && settings.archiveOriginal
            const wanted = belay ? ticket.belay && job.deleteBelayOriginal && settings.deleteBelayOriginal :
              ticket.goal ? job.goal && settings.continueGoal : archive
            if (!job.cancelled && wanted) {
              handoffs.set(request.id, { ...ticket, archive, expires: Date.now() + 1200000,
                ...(minutes && minutes===settings.idleMinutes ? {idleMinutes:minutes} : {}) })
            }
          },
          active: agents => !job.cancelled && (!job.checkParent || !!agents?.length) &&
            settings.enabled && settings.providers.has(request.provider) }, launch, connect)
        const status = await job.done
        console.info('[pirten-handoff]', request.id.slice(0, 8), status)
      } catch (error) {
        logError(error)
      } finally {
        if (running.get(request.id) === job) running.delete(request.id)
      }
    }, handoffDelay(request.ended, settings.delaySeconds))
    pending.set(request.id, job)
  }

  async function judge(row) {
    if (!settings.stopOnRejection) return
    try {
      if (await isStopped(home, settings.resumeAfterStop)) return
      const rejection = await rejectedContinuation(home, row, settings.providers)
      if (!rejection) return
      await recordStop(home, rejection)
      // Waiting continuations stop too; a running helper sees it before its next key.
      for (const job of pending.values()) clearTimeout(job.timer)
      pending.clear()
      for (const job of running.values()) job.cancelled = true
      console.warn('[pirten-handoff]', rejection.session.slice(0, 8), 'stopped-after-rejection', rejection.category)
    } catch (error) { logError(error) }
  }

  function stop() {
    recovering=undefined
    sync=undefined
    nextSync=0
    resuming = undefined
    current = undefined
    read = undefined
    clearInterval(timer)
    timer = undefined
    for (const job of pending.values()) clearTimeout(job.timer)
    pending.clear()
    for (const job of running.values()) job.cancelled = true
    for (const task of cleaning.values()) clearTimeout(task)
    cleaning.clear()
    handoffs.clear()
  }

  function onRequest(_body, ctx) {
    const belay = target === 'codexhost' && ctx.options?.belay === true
    if (!target || ctx.protocol !== 'responses') return
    const prepared = target==='codexhost' && ctx.options?.desktop===true && ctx.agent==='pirten_guard'
    if (ctx.agent && ctx.agent !== 'codex' && !prepared && !(ctx.agent === 'belay' && target === 'codexhost' && (belay || timer))) return
    if (target === 'cli') review(ctx.options)
    if (!belay) seenBelay=false
    if (belay && !seenBelay && ctx.agent === 'belay' && sessionId.test(ctx.session) && ctx.options?.enabled !== false) {
      seenBelay=true
      console.info('[pirten-handoff]', 'belay-request-seen')
    }
    // Belay 的子任务沿用主会话编号，入口请求未必带有 kind。仅当日志能证明
    // 本轮启动过子任务时才继续核实原失败轮次。用户新消息仍会使记录或客户端检查失败。
    if (ctx.session && !ctx.kind) {
      resuming?.add(ctx.session)
      recovering?.add(ctx.session)
      const checkParent = belay && ctx.agent==='belay'
      const waiting = pending.get(ctx.session)
      if (checkParent && waiting?.belay) waiting.checkParent = true
      else if (waiting) {
        clearTimeout(waiting.timer)
        pending.delete(ctx.session)
      }
      if (!checkParent || !handoffs.get(ctx.session)?.belayAgents?.length) handoffs.delete(ctx.session)
      const job = running.get(ctx.session)
      if (checkParent && job?.belay) job.checkParent = true
      else if (job) job.cancelled = true
    }
    const providers = selectedProviders(ctx.options)
    settings = {
      providers,
      enabled: ctx.options?.enabled !== false,
      desktop: target==='codexhost' && ctx.options?.desktop===true,
      delaySeconds: ctx.options?.delaySeconds,
      queue: ctx.options?.queueHandoff !== false,
      stopOnRejection: target === 'cli' && ctx.options?.stopOnRejection !== false,
      resumeAfterStop: ctx.options?.resumeAfterStop,
      askBranch: ctx.options?.askBranch === true,
      deleteBelayOriginal: belay && ctx.options?.deleteBelayOriginal === true,
      idleMinutes: [5,15,30,60].includes(ctx.options?.belayIdleMinutes) ? ctx.options.belayIdleMinutes : 0,
      continueGoal: target === 'codexhost' && ctx.options?.continueGoal === true,
      archiveOriginal: target === 'codexhost' && ctx.options?.archiveOriginal === true
    }
    for (const [id,ticket] of handoffs) {
      if (ticket.belay) {
        if (!settings.deleteBelayOriginal) handoffs.delete(id)
        continue
      }
      if (!settings.archiveOriginal) ticket.archive = false
      if (ticket.goal ? !settings.continueGoal : !ticket.archive) handoffs.delete(id)
    }
    for (const job of running.values()) {
      if (!settings.deleteBelayOriginal) job.deleteBelayOriginal = false
      if (!settings.archiveOriginal) job.archive = false
      if (job.goal && !settings.continueGoal) job.cancelled = true
    }
    if (!providers.size || !settings.enabled) {
      stop()
      return
    }
    until = Date.now() + 1200000
    const archiveClosed=belay && ctx.options.archiveClosedBelay===true
    const key = target === 'cli' ? target : JSON.stringify([belay,archiveClosed,settings.desktop,...providers])
    if (timer && current === key) return
    stop()
    current = key

    try {
      if (archiveClosed) {
        sync=startSync(home,()=>current===key && liveBelayOptions()?.archiveClosedBelay===true)
        void sync.poll().catch(logError)
        console.info('[pirten-handoff]','belay-codex-sync-on')
      }
      const deliver = fn => (...args) => { if (key === current) fn(...args) }
      const tail = followUsage(usage, deliver(schedule), deliver(scheduleCleanup), target, belay, judge, settings.desktop)
      read = () => tail(Date.now(), settings.providers)
      if (target === 'cli') {
        const active = new Set(ctx.kind ? [] : [ctx.session])
        recovering = active
        const since = Math.max(Date.now() - 600_000, Number(settings.resumeAfterStop) || 0)
        void rescan(usage, judge, since).catch(logError).then(() => recoverFocus(home, providers)).then(requests => {
          if (recovering !== active) return
          for (const request of requests) {
            if (!active.has(request.id) && !pending.has(request.id) && !running.has(request.id)) schedule(request)
          }
        }).catch(logError).finally(() => {
          if (recovering === active) recovering = undefined
        }).then(async () => {
          if (settings.stopOnRejection && await isStopped(home, settings.resumeAfterStop)) return
          for (const [id, status] of await recoverWaiting(home, providers)) console.info('[pirten-handoff]', id, status)
        }).catch(logError)
      } else {
        if (queue) {
          const interrupted = resuming = new Set(ctx.kind ? [] : [ctx.session])
          void restore(interrupted).catch(logError).finally(()=>{
            if (resuming === interrupted) resuming = undefined
          })
        }
        console.info('[pirten-handoff]', 'codexhost-ready', 'external-client', 'compact-guard', 'async-questions', 'deferred-archive',
          belay ? 'belay-on' : 'belay-off', settings.desktop ? 'desktop-on' : 'desktop-off',
          settings.deleteBelayOriginal ? 'belay-delete-on' : 'belay-delete-off',
          settings.continueGoal ? 'goal-on' : 'goal-off',
          settings.archiveOriginal ? 'archive-on' : 'archive-off')
      }
      timer = setInterval(poll, 1000)
      timer.unref?.()
    } catch (error) {
      stop()
      logError(error)
    }
  }

  function poll() {
    if (sync && Date.now()>=nextSync) {
      nextSync=Date.now()+5000
      void sync.poll().catch(logError)
    }
    if (!read || inFlight) return inFlight
    for (const [id, ticket] of handoffs) if (Date.now() >= ticket.expires) handoffs.delete(id)
    if (Date.now() > until && !pending.size && !running.size) {
      if (target !== 'cli') {
        if (!handoffs.size && !sync) stop()
        return
      }
    }
    inFlight = read().then(() => {
      if (target === 'cli' && Date.now() > until && !pending.size && !running.size) stop()
    }).catch(error => {
      if (error.code !== 'ENOENT') logError(error)
    }).finally(() => { inFlight = undefined })
    return inFlight
  }

  return { onRequest, poll }
}

const guard = createGuard({ home: defaultHome, usage: defaultUsage, platform: process.platform,
  queue: process.platform === 'darwin' ? archiveQueue(defaultHome) : undefined })

export function onRequest(body, ctx) {
  guard.onRequest(body, ctx)
}
