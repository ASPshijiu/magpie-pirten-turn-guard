import { execFile } from 'node:child_process'
import { constants } from 'node:fs'
import { lstat, open, readdir } from 'node:fs/promises'
import { request } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { branchPrompt, commandExitState, confirmedGoalTurn, findRollout, isModelRoute, promptFor, sessionId } from './handoff.mjs'

const execute = promisify(execFile)
const binary = '/Applications/codexhost.app/Contents/MacOS/codexhost'

// The external CLI discovers its own local Host. Never pass tokens, proxies or a
// calling thread's runtime identity, and never expose command output to the log.
export async function runHost(args) {
  const { stdout } = await execute(binary, [...args, '--format', 'json'], {
    env: { HOME: os.homedir(), PATH: '/usr/bin:/bin:/usr/sbin:/sbin', LANG: 'en_US.UTF-8' },
    cwd: os.homedir(), timeout: 30000, maxBuffer: 4 * 1024 * 1024, encoding: 'utf8'
  })
  return JSON.parse(stdout)
}

function matchesTurn(state, id, cwd, turn, status) {
  return state?.threadId === id && state.harnessId === 'codex' && state.cwd === cwd &&
    state.status === status && state.turn?.turnId === turn && state.turn.status === status &&
    Array.isArray(state.pendingQuestions)
}

function sameTurn(state, id, cwd, turn, status) {
  return matchesTurn(state, id, cwd, turn, status) && !state.pendingQuestions.length
}

// Only a later user turn can continue around an older non-blocking question.
// Keep the source visible and never infer an answer from a newer message.
async function earlierQuestions(state, options) {
  const titles = []
  for (const question of state.pendingQuestions) {
    const request = question?.request
    if (question?.kind !== 'requestUserInputAsync' || !question.turnId || question.turnId === state.turn.turnId ||
        request?.threadId !== state.threadId || request.turnId !== question.turnId ||
        options.questionTurns?.get(request.itemId) !== question.turnId ||
        typeof request.title !== 'string' || !request.title.trim() || request.title.length > 4000) return
    titles.push(request.title.replace(/pirten_ref:v[0-9]+:[A-Za-z0-9_-]+={0,2}/g, '[已移除历史引用]'))
  }
  try {
    const client = await options.connect()
    if (await client.getGoal(state.threadId) === null && await client.queueEmpty(state.threadId)) return titles
  } catch { /* Do not guess whether a goal or queued instruction is present. */ }
}

// Never print stderr, the command line, or the Host's free-form message. A
// failed response can still mean a thread started. Only release the original
// lock on an explicit rejection before creation, never during wait/send.
function hostError(stage, error) {
  let failure
  try { failure = JSON.parse(error.stderr).error } catch { /* process or transport error */ }
  const code = failure?.code || error?.code
  if (typeof code !== 'string' || !/^[A-Z][A-Z_]{1,47}$/.test(code)) return 'codexhost-unconfirmed'
  const invalidSelection = code === 'INVALID_ARGUMENT' &&
    /^(?:Official Model is unavailable|Official Thinking option is unavailable|--(?:model|thinking|harness|task-name) )/.test(failure?.message || '')
  const rejected = stage === 'start' && (invalidSelection ||
    ['HARNESS_NOT_FOUND', 'ROLE_NOT_FOUND', 'PARENT_THREAD_AMBIGUOUS', 'ENOENT', 'EACCES'].includes(code))
  return 'codexhost-' + stage + (rejected ? '-rejected-' : '-unconfirmed-') + code
}

async function branchReady(started, current, run) {
  const deadline = Date.now() + 300000
  while (Date.now() < deadline && await current()) {
    const state = await run(['thread', 'wait', started.threadId, '--timeout-ms', '15000',
      '--view', 'messages', '--from', '1', '--to', '1'])
    if (state.totalTurns !== 1 || state.turns?.length !== 1) return false
    const first = state.turns[0]
    const users = first.messages?.filter(m => m.role === 'user')
    if (first.turnId !== started.turnId || first.turnNumber !== 1 ||
        users?.length !== 1 || users[0].text !== branchPrompt) return false
    if (state.timedOut && sameTurn(state, started.threadId, started.cwd, started.turnId, 'running')) continue
    return !state.timedOut && first.status === 'completed' && Date.now() < deadline &&
      sameTurn(state, started.threadId, started.cwd, started.turnId, 'completed') && await current()
  }
  return false
}

export async function launchCodexHost(turn, brief, saved, options, run = runHost) {
  const { source, cwd } = brief
  if (!sessionId.test(source) || !isModelRoute(turn.model) || !path.isAbsolute(cwd) ||
      (turn.effort && !/^[a-z-]+$/.test(turn.effort))) return 'session-changed'
  let state
  try {
    state = await run(['thread', 'read', source])
  } catch {
    return 'codexhost-unavailable'
  }
  if (!matchesTurn(state, source, cwd, turn.turn_id, 'failed')) return 'session-changed'
  const pending = state.pendingQuestions.length > 0
  if (pending) {
    const titles = !brief.goalHandoff && await earlierQuestions(state, options)
    if (!titles) return 'codexhost-question-pending'
    brief.pendingQuestions = [...new Set([...(brief.pendingQuestions || []), ...titles])]
    await options.saveBrief()
  }
  const message = promptFor(source, saved, brief.goalHandoff, brief.pendingQuestions)
  // Magpie is an external local client. A failed native thread may no longer
  // belong to a live Runtime, so keep it as a reference, not a required parent.
  const args = ['delegate', 'start', '--harness', 'codex', '--cwd', cwd, '--model', turn.model,
    ...(turn.effort ? ['--thinking', turn.effort] : []),
    '--ref', 'codex://threads/' + source, '--request-id', 'pirten-' + source, '--watch', 'false',
    '--task-name', 'Pirten 接续 · ' + (path.basename(cwd) || 'Codex').slice(0, 70) + ' · ' + source.slice(-6),
    '--task', options.askBranch ? branchPrompt : message]
  if (!await options.current()) return 'session-changed'
  if (!options.claimTab()) return 'duplicate'
  // Retain the lock if the Host might have accepted a submission.
  let stage = 'start'
  try {
    const started = await run(args)
    if (started?.harnessId !== 'codex' || !sessionId.test(started.threadId) || started.threadId === source ||
        started.cwd !== cwd || (started.parentThreadId && started.parentThreadId !== 'client:local-cli') ||
        !started.turnId) return 'codexhost-unconfirmed'
    let readerTurn = started.turnId
    if (options.askBranch) {
      stage = 'wait'
      if (!await branchReady(started, options.current, run)) return 'codexhost-branch-stopped'
      if (pending) {
        const latest = await run(['thread', 'read', source])
        if (!matchesTurn(latest, source, cwd, turn.turn_id, 'failed') ||
            JSON.stringify(latest.pendingQuestions) !== JSON.stringify(state.pendingQuestions) ||
            !await earlierQuestions(latest, options) || !await options.current()) return 'codexhost-branch-stopped'
      }
      stage = 'send'
      const sent = await run(['thread', 'send', started.threadId, '--watch', 'false', '--message', message])
      if (sent?.threadId !== started.threadId || !sent.turnId || sent.turnId === started.turnId ||
          sent.harnessId !== 'codex') return 'codexhost-unconfirmed'
      readerTurn = sent.turnId
    }
    if (pending) return 'codexhost-started-with-questions'
    options.onHandoff?.(started.threadId, readerTurn)
    return 'codexhost-started'
  } catch (error) {
    return hostError(stage, error)
  }
}

// CodexHost's documented local client channel lets the owning app-server
// manage native goals and archive a loaded thread. Never move rollouts or run a
// competing server. Only accept a single live service for this Codex home.
export async function archiveChannel(home, directory = path.join(os.homedir(), '.codexhost', 'client-hosts')) {
  const dir = await lstat(directory)
  if (!dir.isDirectory() || dir.uid !== process.getuid() || dir.mode & 0o022) throw new Error('host-directory')
  const services = []
  for (const name of await readdir(directory)) {
    if (!/^host-\d+-[0-9a-f-]+\.json$/.test(name)) continue
    try {
      const file = await open(path.join(directory, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
      try {
        const info = await file.stat()
        if (!info.isFile() || info.size > 4096 || info.uid !== process.getuid() || info.mode & 0o077) continue
        const host = JSON.parse(await file.readFile('utf8'))
        if (host.version !== 1 || host.owner !== 'service' || host.nativeCodexHome !== home ||
            !Number.isSafeInteger(host.pid) || host.pid <= 0 || !Number.isInteger(host.port) ||
            host.port < 1 || host.port > 65535 || !/^[a-f0-9]{64}$/.test(host.token) ||
            name !== 'host-' + host.pid + '-' + host.epoch + '.json') continue
        process.kill(host.pid, 0)
        services.push(host)
      } finally {
        await file.close()
      }
    } catch { /* Ignore stale or invalid service descriptors. */ }
  }
  if (services.length !== 1) throw new Error('host-unavailable')
  const { port, token } = services[0]

  // Local HTTP only. No redirect following, proxy, command-line credentials,
  // retries or logging of the service descriptor, request or response.
  async function rpc(method, threadId, fields = {}) {
    if (!sessionId.test(threadId)) throw new Error('host-id')
    const body = JSON.stringify({ method, params: { threadId, ...fields } })
    return new Promise((resolve, reject) => {
      const fail = () => reject(new Error('host-rpc'))
      const req = request({ hostname: '127.0.0.1', port, method: 'POST', path: '/v1/rpc', agent: false,
        signal: AbortSignal.timeout(15000), headers: { authorization: 'Bearer ' + token,
          'content-type': 'application/json', 'content-length': Buffer.byteLength(body) } }, res => {
        let data = ''
        res.setEncoding('utf8')
        res.on('error', fail)
        res.on('data', chunk => {
          data += chunk
          if (data.length > 262144) { res.destroy(); fail() }
        })
        res.on('end', () => {
          try {
            const reply = JSON.parse(data)
            if (res.statusCode !== 200 || reply.error || !Object.hasOwn(reply, 'result')) return fail()
            resolve(reply.result)
          } catch { fail() }
        })
      })
      req.on('error', fail)
      req.end(body)
    })
  }
  async function goalRequest(threadId, fields) {
    const reply = await rpc('codexhost/thread/goal', threadId, fields)
    if (reply?.goal === null && fields.action === 'get') return null
    const goal = reply?.goal
    if (goal?.threadId !== threadId || typeof goal.objective !== 'string' || !goal.objective.trim() ||
        typeof goal.status !== 'string') throw new Error('host-goal')
    return { objective: goal.objective, status: goal.status }
  }
  return {
    getGoal: id => goalRequest(id, { action: 'get' }),
    createGoal: (id, objective) => goalRequest(id, { action: 'create', objective }),
    async queueEmpty(id) {
      const result = await rpc('thread/queue/list', id)
      return Array.isArray(result?.data) && result.data.length === 0
    },
    archive: id => rpc('thread/archive', id),
    confirmed: async id => (await rpc('codexhost/thread/archive/confirm', id))?.confirmed === true
  }
}

// Only a native goal turn (or a goal activated within the failed turn)
// can account for Codex changing an active goal to blocked on HTTP 400.
// The live Host supplies the objective. Never parse it out of a message.
export async function sourceGoal(home, id, evidence, enabled, connect = archiveChannel) {
  const goalTurn = evidence.triggered || evidence.updated
  if (!enabled) return goalTurn ? false : null
  try {
    const client = await connect(home)
    const goal = await client.getGoal(id)
    if (!goal || goal.status === 'complete') return goalTurn ? false : null
    if (evidence.objective && goal.objective !== evidence.objective) return false
    const interrupted = goal.status === 'blocked' && goalTurn && evidence.status === 'active'
    if (goal.status !== 'active' && !interrupted) return false
    if (!await client.queueEmpty(id)) return false
    return { objective: goal.objective, status: goal.status }
  } catch {
    // Older Hosts without the goal RPC can still handle ordinary sessions.
    return goalTurn || evidence.status ? false : null
  }
}

async function sourceSnapshot(home, ticket, active, archiving = false) {
  const {source,sourceBytes,sourceMtime} = ticket
  const file = await findRollout(home, source)
  let info = await lstat(file)
  if (!info.isFile()) return false
  if (archiving && ticket.runningCommands?.length) {
    if (ticket.goal) return false
    let state = await commandExitState(file,ticket,info)
    while (state === 'waiting' && active() && ticket.waitForCommands) {
      await ticket.waitForCommands()
      if (!active()) return false
      const next = await lstat(file)
      if (!next.isFile() || next.ino !== info.ino || next.dev !== info.dev || next.size < info.size) return false
      if (next.size === info.size && next.mtimeMs === info.mtimeMs) continue
      info = next
      state = await commandExitState(file,ticket,info)
    }
    if (state !== 'finished' || !active()) return false
  } else if (info.size !== sourceBytes || info.mtimeMs !== sourceMtime) return false
  return {file,info}
}

async function sourceUnchanged(snapshot, ticket, active, run, client) {
  if (!snapshot || !active()) return false
  const {source,cwd,sourceTurn} = ticket
  const {file,info} = snapshot
  if (!ticket.goal && ticket.runningCommands?.length && await client.getGoal(source) !== null) return false
  const original = await run(['thread', 'read', source])
  if (!sameTurn(original, source, cwd, sourceTurn, 'failed') || !await client.queueEmpty(source)) return false
  if (ticket.goal) {
    const current = await client.getGoal(source)
    if (current?.status !== ticket.goal.status || current.objective !== ticket.goal.objective) return false
  } else if (ticket.claimArchive && (!active() || !await ticket.claimArchive())) {
    return false
  }
  const latest = await lstat(file)
  return latest.isFile() && latest.ino === info.ino && latest.dev === info.dev &&
    latest.size === info.size && latest.mtimeMs === info.mtimeMs && active()
}

// Only the reader turn that acknowledged the complete brief may receive a
// goal. Let it finish before creating the goal, which starts a turn itself.
async function goalReady(ticket, active, run) {
  const {reader,readerTurn,cwd} = ticket
  const deadline = Date.now() + 90000
  while (active() && Date.now() < deadline) {
    const next = await run(['thread', 'wait', reader, '--timeout-ms', '15000'])
    if (next.timedOut && sameTurn(next,reader,cwd,readerTurn,'running')) continue
    return !next.timedOut && sameTurn(next,reader,cwd,readerTurn,'completed') && active()
  }
  return false
}

export async function finishHandoff(home, ticket, active, run = runHost, connect = archiveChannel) {
  if (!ticket.goal) return archiveOriginal(home,ticket,active,run,connect)
  const {source,reader,goal} = ticket
  const stopped = 'codexhost-goal-stopped'
  const unknown = 'codexhost-goal-unconfirmed'
  const restored = 'codexhost-goal-restored'
  let submitted = false
  try {
    if (!active() || !sessionId.test(source) || !sessionId.test(reader) || source === reader ||
        !ticket.sourceTurn || !ticket.readerTurn || !path.isAbsolute(ticket.cwd) ||
        !await goalReady(ticket,active,run)) return stopped
    const client = await connect(home)
    const snapshot = await sourceSnapshot(home,ticket,active)
    if (!await sourceUnchanged(snapshot,ticket,active,run,client) || !await client.queueEmpty(reader) ||
        await client.getGoal(reader) !== null) return stopped
    const next = await run(['thread','read',reader])
    if (!sameTurn(next,reader,ticket.cwd,ticket.readerTurn,'completed') || !active()) return stopped
    submitted = true
    const created = await client.createGoal(reader,goal.objective)
    if (created?.objective !== goal.objective) return unknown
    const current = await client.getGoal(reader)
    if (current?.objective !== goal.objective || !['active','complete'].includes(current.status)) return unknown
    if (!ticket.archive || !active()) return restored
    return await archiveOriginal(home,ticket,active,run,()=>client)
  } catch {
    return submitted ? unknown : stopped
  }
}

export async function archiveOriginal(home, ticket, active, run = runHost, connect = archiveChannel) {
  const { source, sourceTurn, reader, readerTurn, cwd } = ticket
  let submitted = false
  try {
    if (!active() || !sessionId.test(source) || !sessionId.test(reader) || source === reader ||
        !sourceTurn || !readerTurn || !path.isAbsolute(cwd)) return 'archive-skipped'
    // 只有已经核对过接手轮次并保存了收据的普通对话可以恢复等待。
    // 等待期间，接手对话本身可能又已完成下一次接续。
    if (!ticket.verifiedReader || ticket.goal || !ticket.claimArchive || !ticket.runningCommands?.length) {
      const expected = ticket.goal ? await confirmedGoalTurn(home, ticket, active) : readerTurn
      if (!expected || !active()) return 'archive-skipped'
      const next = await run(['thread', 'read', reader])
      if (!['running', 'completed'].includes(next.status) ||
          !sameTurn(next, reader, cwd, expected, next.status)) return 'archive-skipped'
    }
    // 后台命令可能持续很久，结束后再连接当前的 CodexHost。
    const snapshot = await sourceSnapshot(home,ticket,active,true)
    if (!snapshot || !active()) return 'archive-skipped'
    const client = await connect(home)
    if (!await sourceUnchanged(snapshot,ticket,active,run,client)) return 'archive-skipped'
    if (ticket.goal) {
      const current = await client.getGoal(reader)
      if (current?.objective !== ticket.goal.objective || !['active','complete'].includes(current.status) ||
          !active() || !ticket.archive) return 'archive-skipped'
    }
    submitted = true
    await client.archive(source)
    return await client.confirmed(source) ? 'codexhost-archived' : 'archive-unconfirmed'
  } catch {
    return submitted ? 'archive-unconfirmed' : 'archive-skipped'
  }
}
