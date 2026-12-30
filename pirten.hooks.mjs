import { statSync } from 'node:fs'
import { open } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { candidate, cleanupReadBrief, isLocalCodexUsage, selectedProviders } from './handoff.mjs'
import { recoverWaiting, transfer } from './launch.mjs'
import { finishHandoff } from './codexhost.mjs'

const defaultHome = process.env.CODEX_HOME || path.join(os.homedir(), '.codex')
const defaultUsage = path.join(os.homedir(), '.config', 'magpie', 'usage.jsonl')

function logError(error) {
  const code = error.code || error.message
  console.warn('[pirten-handoff]', /^[a-zA-Z_-]+$/.test(code) ? code : 'read-error')
}

// Start at EOF on the first live request. The usage file is appended at response time.
// No request or response is modified. The watcher stops when traffic goes idle.
export function followUsage(file, consume, onSuccess, target) {
  const initial = statSync(file, { throwIfNoEntry: false })
  let offset = initial?.size || 0
  let inode = initial?.ino
  let fragment = Buffer.alloc(0)
  return async function readNew(now, provider) {
    const handle = await open(file, 'r')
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
        const request = candidate(row, now, selected, target)
        if (request) consume(request)
        // A routed handoff can finish reading its brief on a different provider.
        if (row?.status === 200 && !row.kind && isLocalCodexUsage(row)) {
          onSuccess?.(row.session)
        }
      }
    } finally {
      await handle.close()
    }
  }
}

export function createGuard({ home, usage, platform, launch, finish = finishHandoff, connect }) {
  const target = platform === 'darwin' ? 'codexhost' : platform === 'win32' ? 'cli' : undefined
  let timer, until, delay, current, settings, read, inFlight
  const pending = new Map()
  const running = new Map()
  const checked = new Set()
  const cleaning = new Map()
  // Eligibility exists only in this active watcher. Never sweep old receipts,
  // replay an archive on startup, or use an earlier launch after re-enabling.
  const handoffs = new Map()

  async function received(receipt) {
    const ticket = handoffs.get(receipt.source)
    if (!ticket || ticket.reader !== receipt.reader || ticket.readerTurn !== receipt.readerTurn ||
        ticket.cwd !== receipt.cwd || ticket.sourceBytes !== receipt.sourceBytes) return
    const active = () => handoffs.get(ticket.source) === ticket && Date.now() < ticket.expires &&
      (ticket.goal ? settings.continueGoal : ticket.archive && settings.archiveOriginal) &&
      settings.enabled && settings.providers.has(ticket.provider)
    try {
      const status = active() ? await finish(home, ticket, active, undefined, connect) : 'handoff-stopped'
      console.info('[pirten-handoff]', ticket.source.slice(0, 8), status)
    } finally {
      if (handoffs.get(ticket.source) === ticket) handoffs.delete(ticket.source)
    }
  }

  function scheduleCleanup(reader) {
    if (checked.has(reader) || cleaning.has(reader)) return
    // The gateway can finish slightly before Codex flushes its usage record.
    const task = setTimeout(async () => {
      try {
        const result = await cleanupReadBrief(home, reader, target, received)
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
    const prior = running.get(request.id)
    if (prior && prior.ended >= request.ended) return
    if (prior) prior.cancelled = true
    clearTimeout(pending.get(request.id))
    const task = setTimeout(async () => {
      // Wait for the previous turn to release its launch.lock. A second 400
      // from a real follow-up must not be lost as a duplicate.
      if (prior) await prior.done.catch(() => {}) // logged by the original job
      if (pending.get(request.id) !== task) return
      pending.delete(request.id)
      if (!settings.enabled || !settings.providers.has(request.provider)) return
      const job = { ended: request.ended, cancelled: false, archive: settings.archiveOriginal, goal: settings.continueGoal }
      running.set(request.id, job)
      try {
        job.done = transfer(home, { ...request, tabMode: settings.tabMode, askBranch: settings.askBranch,
          continueGoal: job.goal,
          onHandoff: ticket => {
            const archive = job.archive && settings.archiveOriginal
            if (!job.cancelled && (ticket.goal ? job.goal && settings.continueGoal : archive)) {
              handoffs.set(request.id, { ...ticket, archive, expires: Date.now() + 1200000 })
            }
          },
          active: () => !job.cancelled && settings.enabled && settings.providers.has(request.provider) }, launch, connect)
        const status = await job.done
        console.info('[pirten-handoff]', request.id.slice(0, 8), status)
      } catch (error) {
        logError(error)
      } finally {
        if (running.get(request.id) === job) running.delete(request.id)
      }
    }, delay)
    pending.set(request.id, task)
  }

  function stop() {
    current = undefined
    read = undefined
    clearInterval(timer)
    timer = undefined
    for (const task of pending.values()) clearTimeout(task)
    pending.clear()
    for (const job of running.values()) job.cancelled = true
    for (const task of cleaning.values()) clearTimeout(task)
    cleaning.clear()
    handoffs.clear()
  }

  function onRequest(_body, ctx) {
    if (!target || ctx.protocol !== 'responses' || (ctx.agent && ctx.agent !== 'codex')) return
    // A new turn takes priority over a delayed transfer, even if the new turn
    // goes to a different model and hasn't appeared in the usage log yet.
    if (ctx.session && !ctx.kind) {
      clearTimeout(pending.get(ctx.session))
      pending.delete(ctx.session)
      handoffs.delete(ctx.session)
      const job = running.get(ctx.session)
      if (job) job.cancelled = true
    }
    const providers = selectedProviders(ctx.options)
    settings = {
      providers,
      enabled: ctx.options?.enabled !== false,
      tabMode: ctx.options?.tabMode === 'new' ? 'new' : 'same',
      askBranch: ctx.options?.askBranch === true,
      continueGoal: target === 'codexhost' && ctx.options?.continueGoal === true,
      archiveOriginal: target === 'codexhost' && ctx.options?.archiveOriginal === true
    }
    for (const [id,ticket] of handoffs) {
      if (!settings.archiveOriginal) ticket.archive = false
      if (ticket.goal ? !settings.continueGoal : !ticket.archive) handoffs.delete(id)
    }
    for (const job of running.values()) {
      if (!settings.archiveOriginal) job.archive = false
      if (job.goal && !settings.continueGoal) job.cancelled = true
    }
    if (!providers.size || !settings.enabled) {
      stop()
      return
    }
    delay = Math.max(2, Math.min(30, Number(ctx.options?.delaySeconds) || 3)) * 1000
    until = Date.now() + 1200000
    const key = JSON.stringify([...providers])
    if (timer && current === key) return
    stop()
    current = key

    try {
      const deliver = fn => value => { if (key === current) fn(value) }
      const tail = followUsage(usage, deliver(schedule), deliver(scheduleCleanup), target)
      read = () => tail(Date.now(), providers)
      if (target === 'cli') {
        void recoverWaiting(home, providers).then(results => {
          for (const [id, status] of results) console.info('[pirten-handoff]', id, status)
        }).catch(logError)
      } else {
        console.info('[pirten-handoff]', 'codexhost-ready', 'external-client', 'compact-guard', 'async-questions', 'late-command-check',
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
    if (!read || inFlight) return inFlight
    if (Date.now() > until && !pending.size && !running.size) return stop()
    for (const [id, ticket] of handoffs) if (Date.now() >= ticket.expires) handoffs.delete(id)
    inFlight = read().catch(error => {
      if (error.code !== 'ENOENT') logError(error)
    }).finally(() => { inFlight = undefined })
    return inFlight
  }

  return { onRequest, poll }
}

const guard = createGuard({ home: defaultHome, usage: defaultUsage, platform: process.platform })

export function onRequest(body, ctx) {
  guard.onRequest(body, ctx)
}
