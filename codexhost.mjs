import { execFile } from 'node:child_process'
import { constants } from 'node:fs'
import { lstat, open, readdir } from 'node:fs/promises'
import { request } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { branchPrompt, findRollout, isModelRoute, promptFor, sessionId } from './handoff.mjs'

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

function sameTurn(state, id, cwd, turn, status) {
  return state?.threadId === id && state.harnessId === 'codex' && state.cwd === cwd &&
    state.status === status && state.turn?.turnId === turn && state.turn.status === status &&
    state.pendingQuestions?.length === 0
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
  const message = promptFor(source, saved)
  // Magpie is an external local client. A failed native thread may no longer
  // belong to a live Runtime, so keep it as a reference, not a required parent.
  const args = ['delegate', 'start', '--harness', 'codex', '--cwd', cwd, '--model', turn.model,
    ...(turn.effort ? ['--thinking', turn.effort] : []),
    '--ref', 'codex://threads/' + source, '--request-id', 'pirten-' + source, '--watch', 'false',
    '--task-name', 'Pirten 接续 · ' + (path.basename(cwd) || 'Codex').slice(0, 70) + ' · ' + source.slice(-6),
    '--task', options.askBranch ? branchPrompt : message]
  let state
  try {
    state = await run(['thread', 'read', source])
  } catch {
    return 'codexhost-unavailable'
  }
  if (!sameTurn(state, source, cwd, turn.turn_id, 'failed') || !await options.current()) return 'session-changed'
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
      stage = 'send'
      const sent = await run(['thread', 'send', started.threadId, '--watch', 'false', '--message', message])
      if (sent?.threadId !== started.threadId || !sent.turnId || sent.turnId === started.turnId ||
          sent.harnessId !== 'codex') return 'codexhost-unconfirmed'
      readerTurn = sent.turnId
    }
    options.onHandoff?.(started.threadId, readerTurn)
    return 'codexhost-started'
  } catch (error) {
    return hostError(stage, error)
  }
}

// CodexHost's documented local client channel lets the owning app-server
// archive a loaded thread. Never move rollouts, release writer locks or run a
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
  async function rpc(method, threadId) {
    if (!sessionId.test(threadId)) throw new Error('host-id')
    const body = JSON.stringify({ method, params: { threadId } })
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
  return {
    async queueEmpty(id) {
      const result = await rpc('thread/queue/list', id)
      return Array.isArray(result?.data) && result.data.length === 0
    },
    archive: id => rpc('thread/archive', id),
    confirmed: async id => (await rpc('codexhost/thread/archive/confirm', id))?.confirmed === true
  }
}

export async function archiveOriginal(home, ticket, active, run = runHost, connect = archiveChannel) {
  const { source, sourceTurn, reader, readerTurn, cwd, sourceBytes, sourceMtime } = ticket
  let submitted = false
  try {
    if (!active() || !sessionId.test(source) || !sessionId.test(reader) || source === reader ||
        !sourceTurn || !readerTurn || !path.isAbsolute(cwd)) return 'archive-skipped'
    const client = await connect(home)
    const next = await run(['thread', 'read', reader])
    if (!['running', 'completed'].includes(next.status) ||
        !sameTurn(next, reader, cwd, readerTurn, next.status)) return 'archive-skipped'
    const original = await run(['thread', 'read', source])
    if (!sameTurn(original, source, cwd, sourceTurn, 'failed') ||
        !await client.queueEmpty(source)) return 'archive-skipped'
    const info = await lstat(await findRollout(home, source))
    if (!info.isFile() || info.size !== sourceBytes || info.mtimeMs !== sourceMtime ||
        !active()) return 'archive-skipped'
    submitted = true
    await client.archive(source)
    return await client.confirmed(source) ? 'codexhost-archived' : 'archive-unconfirmed'
  } catch {
    return submitted ? 'archive-unconfirmed' : 'archive-skipped'
  }
}
