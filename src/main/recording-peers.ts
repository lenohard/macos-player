import { createHash } from 'node:crypto'
import { lstat, open, realpath } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import type { FileHint } from './metadata-mirror'

export function contentKey(md5: string, size: number): string {
  return createHash('sha256').update(JSON.stringify(['bytes', md5, size])).digest('hex')
}

type Peer = { id: string; content: string }
export type RecordingGroups = Peer[][]
const md5 = /^[a-f0-9]{32}$/
const id = /^[a-f0-9-]{36}$/

// Optional, local-only artifacts of the lossless deduplication pass. The packet
// digest covers codec parameters and every packet of the single audio stream.
// Never use a path from the inventory, a perceptual match or the provider's listed MD5.
async function readAudit(path: string): Promise<string> {
  if (await realpath(path) !== resolve(path) || !(await lstat(path)).isFile()) throw Error('Indirect audit path')
  const file = await open(path, 'r')
  try {
    const stat = await file.stat()
    if (!stat.isFile() || stat.size > 12 * 1024 * 1024 || !process.getuid ||
        stat.uid !== process.getuid() || (stat.mode & 0o022)) throw Error('Invalid audit file')
    return await file.readFile('utf8')
  } finally { await file.close() }
}

export async function loadRecordingGroups(directory: string): Promise<RecordingGroups> {
  try {
    const [manifest, packets] = await Promise.all([
      readAudit(join(directory, 'drive', 'local.json')),
      readAudit(join(directory, 'organize', 'packets.jsonl'))
    ])
    const files = JSON.parse(manifest)
    if (!Array.isArray(files)) return []
    const inventory = new Map<string, { md5: string; size: number }>()
    for (const entry of files) {
      if (!id.test(entry?.id) || !md5.test(entry.md5) || !Number.isSafeInteger(entry.size) || entry.size <= 0) continue
      if (inventory.has(entry.id)) return []
      inventory.set(entry.id, { md5: entry.md5, size: entry.size })
    }
    const groups = new Map<string, Peer[]>()
    const scanned = new Set<string>()
    for (const line of packets.split('\n')) {
      if (!line.trim()) continue
      const p = JSON.parse(line)
      const file = inventory.get(p?.i)
      if (!file) continue
      if (scanned.has(p.i)) return []
      scanned.add(p.i)
      if (p.error || p.ok !== file.md5 || !/^[a-f0-9]{64}$/.test(p.hash) ||
          typeof p.codec !== 'string' || !p.codec || !Number.isFinite(p.packetTime) || p.packetTime <= 0 ||
          ![p.rate, p.channels, p.frames, p.bytes].every(x => Number.isSafeInteger(x) && x > 0) ||
          p.frames < 2 || p.bytes < 1024 || p.bytes > file.size) continue
      const key = JSON.stringify([p.hash, p.codec, p.rate, p.channels, p.bits, p.frames, p.bytes, p.packetTime])
      const peers = groups.get(key) ?? []
      peers.push({ id: p.i, content: contentKey(p.ok, file.size) })
      groups.set(key, peers)
    }
    return [...groups.values()].filter(peers => peers.length > 1)
  } catch { return [] } // Missing, partial or incompatible audits disable only this fallback.
}

/** Only a retired pair with one uniquely verified survivor may borrow lyrics.
 * Recordings of the same song on different releases keep their own artwork and tags. */
export function lyricPeers(groups: RecordingGroups, web: FileHint[], desktop: FileHint[]): Map<string, FileHint> {
  const result = new Map<string, FileHint>()
  if (!groups.length) return result
  const live = new Map(web.map(item => [item.id, item]))
  const counts = new Map<string, number>()
  for (const { content } of web) if (content) counts.set(content, (counts.get(content) ?? 0) + 1)
  const retired = new Map<string, { content: string; peer: FileHint }>()
  for (const group of groups) {
    const active = group.filter(item => live.has(item.id))
    if (active.length !== 1) continue
    const [recording] = active
    const peer = live.get(recording.id)!
    if (peer.content !== recording.content || counts.get(recording.content) !== 1) continue
    for (const item of group) {
      if (!live.has(item.id) && !counts.has(item.content)) retired.set(item.id, { content: item.content, peer })
    }
  }
  for (const item of desktop) {
    if (!item.content || item.equivalent || item.previous?.content !== item.content) continue
    const link = retired.get(item.previous.id)
    if (link?.content === item.content) result.set(item.id, link.peer)
  }
  return result
}
