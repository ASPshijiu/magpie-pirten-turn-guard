import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { readdir } from 'node:fs/promises'
import { createGunzip } from 'node:zlib'
import path from 'node:path'

export async function usageArchives(file) {
  const dir = path.join(path.dirname(file), 'usage-archive')
  try {
    return (await readdir(dir)).filter(name => /^usage-\d+\.jsonl(?:\.gz)?$/.test(name))
      .sort((a, b) => a.localeCompare(b, 'en', {numeric: true})).map(name => path.join(dir, name))
  } catch (error) {
    if (error.code === 'ENOENT') return []
    throw error
  }
}

export const digestOf = bytes => createHash('sha256').update(bytes).digest('hex')

// A rotated file can still contain unread rows. Match the cursor against
// decompressed bytes before parsing any of them, including CRLF and UTF-8.
export async function scanLog(file, visit, cursor) {
  const input = createReadStream(file)
  const stream = file.endsWith('.gz') ? input.pipe(createGunzip()) : input
  if (stream !== input) input.on('error', error => stream.destroy(error))
  let remaining = cursor?.offset || 0
  let tail = Buffer.alloc(0)
  try {
    for await (let chunk of stream) {
      if (remaining) {
        const count = Math.min(remaining, chunk.length)
        tail = Buffer.concat([tail, chunk.subarray(Math.max(0, count - 256), count)]).subarray(-256)
        remaining -= count
        if (remaining) continue
        if (digestOf(tail) !== cursor.digest) return false
        tail = Buffer.alloc(0)
        chunk = chunk.subarray(count)
      }
      const end = chunk.lastIndexOf(10) + 1
      if (!end) {
        tail = Buffer.concat([tail, chunk])
        continue
      }
      // Keep incomplete lines as bytes. A chunk may split a character.
      const lines = Buffer.concat([tail, chunk.subarray(0, end)]).toString('utf8').split('\n')
      tail = chunk.subarray(end)
      for (const line of lines) {
        if (!line.trim()) continue
        let row
        try { row = JSON.parse(line.replace(/^\0+/, '')) } catch { continue }
        if (row && typeof row === 'object') await visit(row)
      }
    }
    return remaining === 0
  } finally {
    stream.destroy()
    input.destroy()
  }
}
