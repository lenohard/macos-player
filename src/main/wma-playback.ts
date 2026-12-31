import { spawn } from 'node:child_process'
import { constants, existsSync, rmSync } from 'node:fs'
import { mkdtemp, open, rm, stat, type FileHandle } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// Chromium and WebKit cannot play ASF/WMA directly. Decode on demand to a
// seekable lossless stream. The source is read-only and never passed by name
// to FFmpeg. Restrict it to a single pipe and the ASF demuxer.
const ffmpeg = ['/opt/homebrew/bin/ffmpeg', '/usr/local/bin/ffmpeg', '/usr/bin/ffmpeg'].find(existsSync)
export const canPlayWma = Boolean(ffmpeg)
const MAX_BYTES = 160 * 1024 * 1024
const LIMIT = 3
const directories = new Set<string>()
type Entry = { result: Promise<string>; ready: boolean; timer?: NodeJS.Timeout }
const cache = new Map<string, Entry>()

function discard(key: string, entry: Entry): void {
  if (cache.get(key) !== entry) return
  cache.delete(key)
  clearTimeout(entry.timer)
  void entry.result.then(async directory => {
    await rm(directory, { recursive: true, force: true })
    directories.delete(directory)
  }).catch(() => {})
}

function touch(key: string, entry: Entry): void {
  cache.delete(key)
  cache.set(key, entry)
  clearTimeout(entry.timer)
  entry.timer = setTimeout(() => discard(key, entry), 180_000)
  entry.timer.unref()
}

async function decode(source: FileHandle): Promise<string> {
  if (!ffmpeg) throw new Error('未安装 FFmpeg')
  const directory = await mkdtemp(join(tmpdir(), 'corner-wma-'))
  if (!directories.size && !exitHandlerInstalled) {
    exitHandlerInstalled = true
    process.once('exit', () => {
      for (const path of directories) {
        try { rmSync(path, { recursive: true, force: true }) } catch { /* OS temp directory */ }
      }
    })
  }
  directories.add(directory)
  try {
    const dest = join(directory, 'audio.flac')
    await new Promise<void>((resolve, reject) => {
      const child = spawn(ffmpeg, ['-nostdin', '-hide_banner', '-loglevel', 'error',
        '-protocol_whitelist', 'pipe', '-f', 'asf', '-threads', '1', '-i', 'pipe:0',
        '-map', '0:a:0', '-map_metadata', '-1', '-map_chapters', '-1', '-af', 'asetpts=N/SR/TB',
        '-c:a', 'flac', '-threads', '1', '-compression_level', '2', '-fs', String(MAX_BYTES),
        '-f', 'flac', '-n', dest
      ], { stdio: [source.fd, 'ignore', 'ignore'], timeout: 40_000, killSignal: 'SIGKILL',
        env: { PATH: '/usr/bin:/bin' } })
      child.once('error', reject)
      child.once('close', code => code === 0 ? resolve() : reject(new Error('WMA 解码失败')))
    })
    const info = await stat(dest)
    if (!info.isFile() || info.size <= 8192 || info.size >= MAX_BYTES) throw new Error('无效或过大的 WMA')
    return directory
  } catch (error) {
    await rm(directory, { recursive: true, force: true })
    directories.delete(directory)
    throw error
  }
}
let exitHandlerInstalled = false

/** Share conversion across concurrent byte ranges but give each request its own descriptor. */
export async function openWma(path: string, signal: AbortSignal): Promise<FileHandle | null> {
  if (!canPlayWma) return null
  const source = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    const info = await source.stat({ bigint: true })
    if (!info.isFile() || !info.size) return null
    const key = [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join('/')
    signal.throwIfAborted()
    let entry = cache.get(key)
    if (!entry) {
      if (cache.size >= LIMIT) {
        const oldest = [...cache].find(([, value]) => value.ready)
        if (!oldest) return null
        discard(...oldest)
      }
      entry = { result: decode(source), ready: false }
      cache.set(key, entry)
    }
    try {
      const directory = await entry.result
      entry.ready = true
      touch(key, entry)
      signal.throwIfAborted()
      return await open(join(directory, 'audio.flac'), constants.O_RDONLY | constants.O_NOFOLLOW)
    } catch (error) {
      if (!entry.ready || !signal.aborted) discard(key, entry)
      throw error
    }
  } finally { await source.close() }
}
