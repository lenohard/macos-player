import { open } from 'node:fs/promises'
import { extname } from 'node:path'
import { inspectPayload } from './audio-payload'
import { openWma } from './wma-playback'
import { streamCloudWma } from './cloud-wma'
import { Readable } from 'node:stream'
import type { BaiduService } from './baidu'
import type { LibraryService } from './library'
import type { WebDAVService } from './webdav'

const AUDIO_TYPES: Record<string, string> = {
  '.aac': 'audio/aac', '.flac': 'audio/flac', '.m4a': 'audio/mp4',
  '.mp3': 'audio/mpeg', '.ogg': 'audio/ogg', '.opus': 'audio/ogg', '.wav': 'audio/wav', '.wma': 'audio/flac'
}

export function audioContentType(path: string): string | undefined {
  return AUDIO_TYPES[extname(path).toLowerCase()]
}

async function streamFile(path: string, type: string, request: Request): Promise<Response> {
  request.signal.throwIfAborted()
  const wma = extname(path).toLowerCase() === '.wma'
  const file = await (wma ? openWma(path, request.signal) : open(path, 'r')).catch(() => null)
  if (!file) {
    request.signal.throwIfAborted()
    return new Response(null, { status: wma ? 415 : 404 })
  }
  let handedOff = false
  try {
    const info = await file.stat()
    if (!info.isFile()) return new Response(null, { status: 404 })
    const payload = type === 'audio/mpeg' ? await inspectPayload(file) : null
    const offset = payload?.offset ?? 0
    const size = info.size - offset
    if (payload) type = payload.format === 'flac' ? 'audio/flac' : 'audio/mp4'
    const headers = new Headers({ 'Accept-Ranges': 'bytes', 'Content-Type': type })
    const range = request.headers.get('range')
    let start = 0
    let end = size - 1
    if (range) {
      const match = /^bytes=(\d*)-(\d*)$/i.exec(range.trim())
      if (match && (match[1] || match[2])) {
        if (match[1]) {
          start = Number(match[1])
          if (match[2]) end = Math.min(end, Number(match[2]))
        } else start = Math.max(0, size - Number(match[2]))
      }
      if (!match || !(match[1] || match[2]) || start >= size || end < start) {
        headers.set('Content-Range', `bytes */${size}`)
        return new Response(null, { status: 416, headers })
      }
      headers.set('Content-Range', `bytes ${start}-${end}/${size}`)
    }
    headers.set('Content-Length', String(end - start + 1))
    const options = { status: range ? 206 : 200, headers }
    if (request.method === 'HEAD' || !size) return new Response(null, options)
    // A player may have switched tracks during open/stat/header reads. When
    // constructed with an already aborted signal, ReadStream destroys itself
    // before Readable.toWeb can attach the error listener.
    request.signal.throwIfAborted()
    const stream = file.createReadStream({ start: start + offset, end: end + offset, signal: request.signal })
    const body = Readable.toWeb(stream, {
      strategy: { highWaterMark: 64 * 1024, size: (chunk: Uint8Array) => chunk.byteLength }
    }) as unknown as ReadableStream<Uint8Array>
    handedOff = true
    return new Response(body, options)
  } finally {
    if (!handedOff) await file.close()
  }
}

export function streamLocalAudio(path: string, request: Request): Promise<Response> {
  return streamFile(path, audioContentType(path) ?? 'application/octet-stream', request)
}

export async function streamTrack(
  library: LibraryService,
  baidu: BaiduService,
  webdav: WebDAVService,
  trackId: string,
  request: Request,
  localCopy?: (id: string, request: Request) => Promise<Response | null>
): Promise<Response> {
  const source = library.resolveMedia(trackId)
  if (!source) return new Response(null, { status: 404 })
  if (source.kind === 'baidu') {
    if (localCopy) {
      const response = await localCopy(trackId, request).catch(() => null)
      if (response) return response
      // A canceled local seek should never trigger a redundant network request.
      request.signal.throwIfAborted()
    }
    if (extname(source.path).toLowerCase() === '.wma') return streamCloudWma(library, baidu, trackId, source.path, request)
    return baidu.stream(source.path, request)
  }
  if (source.kind === 'webdav') return webdav.stream(source.path, request)
  return streamLocalAudio(source.path, request)
}
