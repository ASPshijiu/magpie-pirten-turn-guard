import { createReadStream, existsSync, readFileSync, rmSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import os from 'node:os'
import path from 'node:path'
import { cleanupReadBrief, findRollout, selectedProviders, threadSurface } from './handoff.mjs'
import { cursorFile, followUsage as readUsage, fresh, requestKey, staleAfter } from './usage.mjs'
export { rescan } from './usage.mjs'
import { archiveQueue, createGuard, handoffDelay } from './mac-guard.mjs'
export { archiveQueue, createGuard, handoffDelay }

// 兼容 Mac 原有的本地回放入口。
export function followUsage(file,consume,success,...args) {
  if (typeof args[0]!=='string') return readUsage(file,consume,success,...args)
  const [,belay,onFailure,desktop]=args
  return readUsage(file,consume,success,onFailure,undefined,{mac:{belay,desktop,strict:true}})
}
import { childThread, codexBinaries, findCodex, recoverDrafts, recoverFocus, recoverPending, transfer, watchRuns,
  withdrawPending } from './launch.mjs'
import { findDesktopCodex } from './successor.mjs'
import { clearNotice, notify, startStatus } from './runtime.mjs'
import { continueSubagents, withdrawSubagents } from './subagent.mjs'
import { isStopped, recordStop, supplierStop } from './stop.mjs'

const home = process.env.CODEX_HOME || path.join(os.homedir(), '.codex')
const usage = path.join(os.homedir(), '.config', 'magpie', 'usage.jsonl')
const config = path.join(path.dirname(usage), 'plugins.json')
const folder = fileURLToPath(new URL('.', import.meta.url))
const idleHelper = fileURLToPath(new URL('./idle_review.py', import.meta.url))

function logError(error) {
  const code = error.code || error.message
  console.warn('[pirten-handoff]', /^[a-zA-Z_-]+$/.test(code) ? code : 'read-error')
}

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

const python = path.join(process.env.SystemRoot || 'C:\\Windows', 'py.exe')
export async function observedClient(home, id) {
  const file = await findRollout(home, id)
  if (!file) return
  const stream = createReadStream(file)
  try {
    for await (const line of createInterface({input: stream, crlfDelay: Infinity})) {
      if (!line.trim()) continue
      const record = JSON.parse(line)
      const meta = record.payload
      if (record.type !== 'session_meta' || meta?.id !== id || meta.model_provider !== 'magpie' ||
          (meta.thread_source && meta.thread_source !== 'user')) return
      return threadSurface(home, meta, id)
    }
  } finally { stream.destroy() }
}

const observed = {}
let recentSession, nextCheck = 0
async function observe(id) {
  const at = Date.now()
  if (recentSession === id && at < nextCheck) return
  if (recentSession !== id) delete observed.delivery
  recentSession = id
  nextCheck = at + 30000
  let client = await observedClient(home, id)
  if (!client && recentSession === id) {
    // On the first request Codex may still be flushing session_meta.
    await new Promise(resolve => setTimeout(resolve, 1200))
    client = await observedClient(home, id)
  }
  if (id !== recentSession) return
  if (!client) nextCheck = 0
  observed.client = client
  refreshStatus?.()
}

export function reviewLauncher(launch, lookup = findCodex, bundled = findDesktopCodex, report = () => {}) {
  let searching, command, retryAt = 0
  return () => {
    command ||= lookup()
    if (command) return launch(command)
    if (!searching && Date.now() >= retryAt) {
      searching = bundled().then(found => {
        command = found
        report(Boolean(found))
        retryAt = Date.now() + 60000
      }).catch(logError).finally(() => { searching = undefined })
    }
    // Keep recording child activity if the bundled executable was unavailable.
    if (!searching) return launch([])
  }
}

const startReview = reviewLauncher(codex =>
  spawn(python, ['-3', '-I', '-B', idleHelper, ...codex],
    {windowsHide: true, shell: false, stdio: ['pipe', 'pipe', 'ignore']}), findCodex, findDesktopCodex,
  found => { observed.reviewAvailable = found; refreshStatus?.() })

const review = reviewScheduler(() => {
  if (!existsSync(python)) {
    observed.reviewAvailable = 'python-missing'
    return
  }
  if (observed.reviewAvailable === 'python-missing') delete observed.reviewAvailable
  return startReview()
})

let timer, settings, watcher
const pending = new Map()
const running = new Map()
const checked = new Set()
const cleaning = new Map()
const refreshStatus = process.platform === 'win32' && process.versions.bun
  ? startStatus(home, () => Boolean(timer), observed)
  : undefined

function scheduleCleanup(reader) {
  if (checked.has(reader) || cleaning.has(reader)) return
  // The gateway can finish slightly before Codex flushes its usage record.
  const task = setTimeout(async () => {
    try {
      const result = await cleanupReadBrief(home, reader)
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

// Still undecided: the request stays in the cursor and is tried again.
const unfinished = new Set(['app-server-failed', 'codex-missing', 'subagent-waiting', 'claimed', 'resume-unconfirmed'])

export function retryDelay(retry, reason) {
  // An unconfirmed delivery opens windows again, so it backs off much further.
  return reason === 'resume-unconfirmed'
    ? Math.min(10 * 60_000, 30_000 * 2 ** (retry - 1)) : Math.min(60_000, 5000 * retry)
}

export function installedPlugin(plugins, folder) {
  const name = 'github:jliushi/magpie-pirten-turn-guard'
  return plugins?.find(item => {
    if (typeof item?.spec !== 'string') return false
    const spec = item.spec.toLowerCase()
    return spec === name || (path.isAbsolute(spec) && path.resolve(spec) === path.resolve(folder.toLowerCase()))
  })
}

// A retired host gets no more requests, yet may still hold delayed work. The
// saved options say whether the user has since switched it off for a supplier.
export function savedSwitch(plugins, folder) {
  const plugin = installedPlugin(plugins, folder)
  if (plugin?.off || plugin?.disabled) return () => false
  const options = plugin?.options
  if (!options) return () => true
  const listed = Array.isArray(options.providers) || typeof options.provider === 'string'
  const providers = selectedProviders(options)
  return provider => options.enabled !== false && (!listed || providers.has(provider))
}

function savedOn(provider) {
  try {
    return savedSwitch(JSON.parse(readFileSync(config, 'utf8').replace(/^\uFEFF/, '')).plugins, folder)(provider)
  } catch {
    return true // Missing or being rewritten: keep what this host was told.
  }
}

// A subagent request stays until its message reaches the conversation.
const childUnfinished = new Set(['app-server-failed', 'codex-missing', 'subagent-waiting', 'subagent-queued',
  'subagent-interrupted'])
// Whether a request stays in the cursor for another attempt.
export function retries(request, status, now = Date.now()) {
  return request.child ? childUnfinished.has(status)
    : unfinished.has(status) && now - request.ended < 7 * 24 * 60 * 60_000 &&
      !(status === 'resume-unconfirmed' && (request.retry || 0) >= 3)
}

// Outcomes of a subagent continuation the user should hear about.
const childOutcomes = new Set(['subagent-queued', 'subagent-interrupted', 'app-server-profile', 'missing-directory',
  'history-unreadable', 'codex-missing', 'app-server-failed', 'subagent-early-limit', 'subagent-loop-guard'])

async function reportSubagents(request, status) {
  if (['subagent-resumed', 'handled', 'cancelled'].includes(status)) return clearNotice(home, request.id, undefined, 'child')
  if (!childOutcomes.has(status) || (status === 'app-server-failed' && !(request.retry >= 3))) return
  const thread = await childThread(home, request.id) || request.id
  await notify(home, request.id, status, {thread, surface: await observedClient(home, thread).catch(() => undefined),
    kind: 'child', event: request.ended})
}

function schedule(request) {
  if (!settings.enabled || !settings.providers.has(request.provider)) return
  // A different turn in the same source session can fail while this one is
  // still opening. The on-disk turn lock also deduplicates across hosts.
  const key = requestKey(request)
  const origin = watcher
  if (pending.has(key) || running.has(key)) return
  const delay = request.retry ? retryDelay(request.retry, request.reason) : handoffDelay(request.ended, settings.delaySeconds)
  const task = setTimeout(async () => {
    if (pending.get(key) !== task) return
    pending.delete(key)
    if (!settings.enabled || !settings.providers.has(request.provider)) {
      origin?.complete(request)
      return
    }
    if (!savedOn(request.provider)) {
      cancelQueued(savedOn)
      origin?.complete(request)
      return
    }
    const job = {controller: new AbortController(), provider: request.provider}
    running.set(key, job)
    let retry = false, reason
    // A retry long after the failure must not repeat what the user has done since.
    const attempt = Date.now() - request.ended > staleAfter && request.retry ? {...request, late: true} : request
    // A retired host hears no more requests: watch the saved switch itself.
    const watch = setInterval(() => { if (!savedOn(request.provider)) job.controller.abort() }, 1000)
    try {
      if (settings.stopOnRejection && await isStopped(home, settings.resumeAfterStop)) {
        console.info('[pirten-handoff]', request.id.slice(0, 8), 'stopped-after-rejection')
        return
      }
      const status = request.child
        ? await continueSubagents(home, request, {signal: job.controller.signal,
          // The window's own Codex first, the other one as a fallback.
          codex: surface => surface === 'desktop' ? [findDesktopCodex, findCodex] : [findCodex, findDesktopCodex],
          allowed: async () => settings.enabled && settings.providers.has(request.provider) &&
            !(settings.stopOnRejection && await isStopped(home, settings.resumeAfterStop))})
        : await transfer(home, { ...attempt, signal: job.controller.signal,
          resumeAfterStop: settings.resumeAfterStop, stopOnRejection: settings.stopOnRejection,
          active: () => !job.controller.signal.aborted && settings.enabled && settings.providers.has(request.provider) })
      retry = retries(request, status)
      reason = status
      if (request.child) await reportSubagents(request, status)
      if (request.id === recentSession) {
        if (['app-server-failed', 'resumed', 'desktop', 'desktop-not-opened', 'same-tab-not-ready'].includes(status)) {
          observed.delivery = status
          // A later outcome replaces an earlier "retrying" line.
        } else delete observed.delivery
      }
      refreshStatus?.()
      // A queued subagent message is checked every minute: log only changes.
      if (!request.child || status !== request.last) console.info('[pirten-handoff]', request.id.slice(0, 8), status)
      request = {...request, last: status}
    } catch (error) {
      logError(error)
      // A passing I/O error must not drop the failure from the cursor. Nothing
      // else records a subagent request, so that one is never given up.
      retry = Boolean(request.child) || (request.retry || 0) < 5
    } finally {
      clearInterval(watch)
      running.delete(key)
      if (retry && !job.controller.signal.aborted) schedule({...request, retry: (request.retry || 0) + 1, reason})
      else origin?.complete(request)
    }
  }, delay)
  pending.set(key, task)
}

async function judge(row) {
  if (!settings.enabled || !settings.stopOnRejection) return
  const rejection = supplierStop(row, settings.providers, settings.resumeAfterStop)
  if (!rejection) return
  // Stop in-flight input immediately, including when persisting the stop is slow.
  for (const task of pending.values()) clearTimeout(task)
  pending.clear()
  for (const job of running.values()) job.controller.abort()
  try {
    if (await isStopped(home, settings.resumeAfterStop)) return true
    await recordStop(home, rejection)
    cancelQueued()
    refreshStatus?.()
    console.warn('[pirten-handoff]', rejection.session.slice(0, 8), 'stopped-after-rejection', rejection.category)
  } catch (error) { logError(error) }
  return true
}

// Messages already queued on a root must not run after a pause or a switch-off.
// `keep` says which suppliers' queued messages may still run.
let swept = false
function cancelQueued(keep = () => false) {
  let found
  // The desktop app's Codex first: an older CLI on PATH may not edit the queue.
  const codex = async (index = 0) => {
    found ??= (async () => {
      const list = []
      for await (const binary of codexBinaries('desktop')) list.push(binary)
      return list
    })()
    return (await found)[index]
  }
  void (async () => {
    await withdrawPending(home, codex, keep)
    await withdrawSubagents(home, codex, keep)
  })().catch(logError)
}

function stop() {
  const wasRunning = Boolean(timer)
  watcher = undefined
  clearInterval(timer)
  timer = undefined
  if (wasRunning) refreshStatus?.()
  try { rmSync(cursorFile(home), {force:true}) } catch (error) { logError(error) }
  for (const task of pending.values()) clearTimeout(task)
  pending.clear()
  for (const job of running.values()) job.controller.abort()
  for (const task of cleaning.values()) clearTimeout(task)
  cleaning.clear()
}

export function onRequest(_body, ctx) {
  if (macGuard) return macGuard.onRequest(_body,ctx)
  if (process.platform !== 'win32' || ctx.protocol !== 'responses' ||
      (ctx.agent && ctx.agent !== 'codex' && ctx.agent !== 'pirten_guard')) return
  if (ctx.agent !== 'pirten_guard') {
    review(ctx.options)
    if (ctx.session && !ctx.kind) void observe(ctx.session).catch(logError)
  }
  configure(ctx.options)
}

function configure(options) {
  const providers = selectedProviders(options)
  settings = {
    providers,
    delaySeconds: options?.delaySeconds,
    enabled: options?.enabled !== false,
    stopOnRejection: options?.stopOnRejection !== false,
    resumeAfterStop: options?.resumeAfterStop
  }
  for (const job of running.values()) if (!providers.has(job.provider)) job.controller.abort()
  const off = !providers.size || !settings.enabled
  // Magpie restarts the host on a settings change, so this process may have
  // never watched. Sweep once at its first configuration as well.
  if (off ? !swept || timer : !swept) cancelQueued(off ? undefined : provider => providers.has(provider))
  swept = true
  if (off) {
    stop()
    return
  }
  if (timer) return
  // A response is appended on completion. Stopping this timer based on the
  // request's start time drops long-running turns with no intervening request.
  const read = followUsage(usage, schedule, scheduleCleanup, judge, home, {durable:true})
  watcher = read
  let busy = false, restored = false, following = false, ticks = 0
  // Background turns run for a long time, apart from the usage log.
  async function follow() {
    if (following) return
    following = true
    try {
      if (await watchRuns(home, settings.providers, {
        active: provider => watcher === read && savedOn(provider),
        stopped: async () => settings.stopOnRejection && await isStopped(home, settings.resumeAfterStop)
      })) refreshStatus?.()
    } catch (error) { logError(error) }
    finally { following = false }
  }
  async function tick() {
    if (busy || watcher !== read) return
    busy = true
    try {
      if (!restored) {
        await recoverDrafts(home)
        const requests = [...await recoverFocus(home, settings.providers),
          ...fresh(await recoverPending(home, settings.providers, settings.resumeAfterStop))]
        if (watcher !== read) return
        for (const request of requests) schedule(request)
        restored = true
      }
      await read(Date.now(), settings.providers, Number(settings.resumeAfterStop) || 0)
      if (ticks++ % 5 === 0) void follow()
    } catch (error) { logError(error) }
    finally { busy = false }
  }
  timer = setInterval(tick, 1000)
  timer.unref()
  refreshStatus?.()
  void tick()
}

// When Magpie reloads its Bun host there may be no next request. Use the
// installed plugin's own saved options, never defaults from another plugin.
export function installedOptions(plugins, folder) {
  const plugin = installedPlugin(plugins, folder)
  if (plugin && !plugin.off && !plugin.disabled) return plugin.options
}

if (refreshStatus) {
  try {
    const {plugins} = JSON.parse(readFileSync(config, 'utf8').replace(/^\uFEFF/, ''))
    const options = installedOptions(plugins, folder)
    if (options) configure(options)
  } catch (error) { logError(error) }
}

// 只让 Magpie 实际加载的本地安装目录自动启动，源码测试与已停用的 GitHub 版互不影响。
const macGuard = process.platform==='darwin' ? createGuard({home,usage,platform:'darwin',durable:true,queue:archiveQueue(home)}) : undefined
if (macGuard && process.versions.bun) {
  try {
    const folder=path.dirname(fileURLToPath(import.meta.url))
    const config=JSON.parse(readFileSync(path.join(path.dirname(usage),'plugins.json'),'utf8'))
    const installed=config.plugins?.find(item=>item.spec===folder && !item.off && !item.disabled)
    if (installed) macGuard.start(installed.options||{})
  } catch (error) { if (error.code!=='ENOENT') logError(error) }
}
