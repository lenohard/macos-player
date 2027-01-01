import { join } from 'node:path'
import { Worker } from 'node:worker_threads'
import type { BaiduService } from './baidu'
import type { LibraryService, TrackRow } from './library'

type Decoded = { type: 'audio/wav' | 'audio/mpeg'; audio: ArrayBuffer }
type Entry = { job: Promise<Decoded>; ready: boolean; timer?: NodeJS.Timeout }
const MAX_SOURCE = 32 * 1024 * 1024
const entries = new Map<string, Entry>()

// Raw URLs and credentials never reach the worker. Only the compressed audio
// crosses the thread boundary, and only seekable audio is returned.
function convert(bytes: ArrayBuffer, signal: AbortSignal): Promise<Decoded> {
  signal.throwIfAborted()
  const path = !process.versions.electron ? join(process.cwd(), 'scripts/wma-worker.cjs')
    : process.defaultApp ? join(__dirname, '../../scripts/wma-worker.cjs')
      : join(process.resourcesPath, 'wma/worker.cjs')
  const worker = new Worker(path, {
    workerData: bytes, transferList: [bytes], execArgv: [], env: {},
    resourceLimits: { maxOldGenerationSizeMb: 128 }
  })
  const timeout = AbortSignal.any([signal, AbortSignal.timeout(30_000)])
  const result = new Promise<Decoded>((resolve, reject) => {
    const fail = () => reject(new Error('无法解码 WMA 音频。'))
    worker.once('error', fail)
    worker.once('exit', fail)
    worker.once('message', (item: Decoded | null) => {
      if (!item || !(item.audio instanceof ArrayBuffer) || !item.audio.byteLength ||
          !['audio/wav', 'audio/mpeg'].includes(item.type)) fail()
      else resolve(item)
    })
    timeout.addEventListener('abort', fail, { once: true })
  })
  return result.finally(() => { void worker.terminate() })
}

async function load(baidu: BaiduService, file: TrackRow): Promise<Decoded> {
  const signal = AbortSignal.timeout(120_000)
  // Browser ranges refer to decoded bytes, not the ASF source bytes.
  const res = await baidu.stream(file.path, new Request('https://corner.invalid/', { signal }))
  const length = res.headers.get('Content-Length')
  if (!res.ok || !res.body || (length !== null && Number(length) !== file.size)) {
    await res.body?.cancel()
    throw new Error('无法读取完整音频。')
  }
  const reader = res.body.getReader()
  const input = new Uint8Array(file.size)
  let offset = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      signal.throwIfAborted()
      if (offset + value.byteLength > input.length) throw new Error('文件大小已变化。')
      input.set(value, offset)
      offset += value.length
    }
    if (offset !== input.length) throw new Error('音频数据不完整。')
  } finally {
    await reader.cancel().catch(() => {})
    reader.releaseLock()
  }
  return convert(input.buffer, signal)
}

function identity(file: TrackRow): string {
  return JSON.stringify([file.source_id, file.id, file.remote_id, file.path, file.size, file.modified_at, file.md5])
}

function forget(key: string, entry: Entry): void {
  clearTimeout(entry.timer)
  if (entries.get(key) === entry) entries.delete(key)
}

// One download per recording even if the media element probes and seeks at the
// same time. Keep at most two decodes, including those still in flight.
function cached(key: string, baidu: BaiduService, file: TrackRow): Entry | undefined {
  let entry = entries.get(key)
  if (!entry) {
    if (entries.size >= 2) {
      const idle = [...entries].find(([, e]) => e.ready)
      if (!idle) return
      forget(...idle)
    }
    const created: Entry = { job: load(baidu, file), ready: false }
    created.job.then(() => { created.ready = true }, () => forget(key, created))
    entry = created
  }
  forget(key, entry)
  entries.set(key, entry)
  entry.timer = setTimeout(() => forget(key, entry), 180_000)
  entry.timer.unref()
  return entry
}

export async function streamCloudWma(library: LibraryService, baidu: BaiduService, id: string,
  path: string, request: Request): Promise<Response> {
  request.signal.throwIfAborted()
  const file = library.getTrackRow(id)
  if (!file || file.source_id !== 'baidu' || !file.remote_id || file.path !== path) return new Response(null, { status: 404 })
  if (!Number.isSafeInteger(file.size) || file.size <= 0 || file.size > MAX_SOURCE) return new Response(null, { status: 413 })
  const key = identity(file)
  const entry = cached(key, baidu, file)
  if (!entry) return new Response(null, { status: 503 })
  const data = await entry.job.catch(() => null)
  request.signal.throwIfAborted()
  if (!data) return new Response(null, { status: 415 })
  const latest = library.getTrackRow(id)
  if (!latest || identity(latest) !== key) {
    forget(key, entry)
    return new Response(null, { status: 409 })
  }
  const size = data.audio.byteLength
  const range = request.headers.get('range')
  const headers = new Headers({ 'Accept-Ranges': 'bytes', 'Content-Type': data.type, 'Cache-Control': 'no-store' })
  let start = 0, end = size - 1
  if (range) {
    const match = /^bytes=(\d*)-(\d*)$/i.exec(range.trim())
    if (match?.[1]) {
      start = Number(match[1])
      if (match[2]) end = Math.min(Number(match[2]), end)
    } else if (match?.[2]) start = Math.max(0, size - Number(match[2]))
    if (!match || (!match[1] && !match[2]) || start > end || start >= size) {
      headers.set('Content-Range', `bytes */${size}`)
      return new Response(null, { status: 416, headers })
    }
    headers.set('Content-Range', `bytes ${start}-${end}/${size}`)
  }
  headers.set('Content-Length', String(end - start + 1))
  const body = request.method === 'HEAD' ? null : new ReadableStream<Uint8Array>({
    pull(controller) {
      request.signal.throwIfAborted()
      const count = Math.min(65536, end - start + 1)
      controller.enqueue(new Uint8Array(data.audio, start, count).slice())
      start += count
      if (start > end) controller.close()
    }
  })
  return new Response(body, { status: range ? 206 : 200, headers })
}
