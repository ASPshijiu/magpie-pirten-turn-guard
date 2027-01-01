// Magpie's sandbox accepts styles from the page folder, but cannot fetch local
// files. Publish a fixed set of non-executable fields without opening a port.
import { rename, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { readStop } from './stop.mjs'

const page = fileURLToPath(new URL('./page/', import.meta.url))

export async function publish({watching, stop, client, delivery, reviewAvailable, manual, at = Date.now()}, folder = page) {
  const data = Buffer.from(JSON.stringify({at, watching, stop, client, delivery, reviewAvailable, manual})).toString('base64')
  const tmp = path.join(folder, 'runtime.' + process.pid + '.' + Date.now() + '.tmp')
  await writeFile(tmp, ':root{--pirten-runtime:' + data + '}\n', {mode: 0o600, flag: 'wx'})
  try {
    await rename(tmp, path.join(folder, 'runtime.css'))
  } catch (error) {
    await rm(tmp, {force: true})
    throw error
  }
}

export function startStatus(home, watching, observed) {
  let pending, writing, failed
  async function refresh() {
    pending = true
    if (writing) return
    writing = true
    try {
      while (pending) {
        pending = false
        const stop = await readStop(home).catch(() => null)
        await publish({watching: watching(), stop, ...observed})
        failed = false
      }
    } catch {
      if (!failed) console.warn('[pirten-handoff] status-unavailable')
      failed = true
    } finally { writing = false }
  }
  void refresh()
  setInterval(refresh, 20000).unref()
  return refresh
}
