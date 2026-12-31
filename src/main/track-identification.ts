import { execFile } from 'node:child_process'
import { createReadStream, createWriteStream, existsSync } from 'node:fs'
import { lstat, mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { extname, isAbsolute, join } from 'node:path'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { ReadableStream } from 'node:stream/web'
import { aborted, promisify } from 'node:util'
import type { TrackDetail, TrackIdentificationMethod, TrackIdentificationResult } from '../shared/ipc'
import { probePayload } from './audio-payload'
import { FingerprintError, fingerprintTool, matchFingerprint } from './acoustid'
import type { DownloadTrackDeps } from './download'
import { validateLocalTrackFile } from './local-track-file'
import { lookupMatchingRecordings, lookupMusicBrainz } from './musicbrainz'

const exec = promisify(execFile)
const FFMPEG_FORMAT: ReadonlyMap<string, string> = new Map([
  ['.aac', 'aac'], ['.flac', 'flac'], ['.m4a', 'mov'], ['.mp3', 'mp3'],
  ['.ogg', 'ogg'], ['.opus', 'ogg'], ['.wav', 'wav'], ['.wma', 'asf']
])
const MAX_CLOUD_BYTES = 256 * 1024 * 1024
const CLOUD_TIMEOUT = 120_000
const FFPROBE_PATHS = ['/opt/homebrew/bin/ffprobe', '/usr/local/bin/ffprobe', '/usr/bin/ffprobe']
const activeFingerprint = new Map<string, Promise<TrackIdentificationResult>>()
const activeProbes = new Map<string, Promise<Probe>>()
let nextFingerprintAt = 0

type CloudProviders = Pick<DownloadTrackDeps, 'baidu' | 'webdav'>
export type Probe = { duration: number | null; title: string | null; artist: string | null }
const noTags: Probe = { duration: null, title: null, artist: null }

/** 本地音频格式白名单（文本识别/指纹识别/时长探测共用）：不支持的扩展名返回 undefined。 */
export function probeAudioFormat(path: string): string | undefined {
  return FFMPEG_FORMAT.get(extname(path).toLowerCase())
}

export function identifyMethod(value: unknown): TrackIdentificationMethod {
  if (value === undefined || value === null) return 'auto'
  if (value === 'auto' || value === 'text' || value === 'fingerprint') return value
  throw new FingerprintError('识别方式必须为 auto、text 或 fingerprint。', 400)
}

async function desktopLocalPath(path: string): Promise<string | null> {
  if (!isAbsolute(path)) return null
  try {
    const initial = await lstat(path)
    if (!initial.isFile()) return null
    const canonical = await realpath(path)
    const checked = await lstat(canonical)
    return checked.isFile() && checked.dev === initial.dev && checked.ino === initial.ino ? canonical : null
  } catch { return null }
}

function relevantTag(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const text = value.trim().slice(0, 500)
  if (!text || /^(?:unknown(?:[ _-]*(?:artist|title|track))?|various artists|未知(?:歌手|艺术家|曲目|标题)?|佚名|<unknown>|n\/a|[\d\s._-]+|(?:track|audio|song|untitled|音轨|曲目|未命名)[\s._-]*\d*)$/i.test(text)) return null
  return text
}

/** 只读 ffprobe 元数据探测：固定 8s 超时 + SIGKILL、禁网络协议、禁外部引用；失败返回 noTags。 */
export async function probeTags(path: string, format: string): Promise<Probe> {
  try {
    const payload = await probePayload(path, format)
    const { stdout } = await exec(FFPROBE_PATHS.find(existsSync) ?? 'ffprobe', [
      '-v', 'error', '-protocol_whitelist', 'file,subfile', '-f', payload.format,
      ...(payload.format === 'mov' ? ['-enable_drefs', '0'] : []),
      '-show_entries', 'format=duration:format_tags=title,artist:stream_tags=title,artist', '-of', 'json',
      payload.skip ? `subfile,,start,${payload.skip},,:${path}` : path
    ], { timeout: 8_000, maxBuffer: 128 * 1024, windowsHide: true, killSignal: 'SIGKILL' })
    const out = JSON.parse(stdout)
    const tagSets = [out.format?.tags, ...(Array.isArray(out.streams) ? out.streams.map((s: { tags?: unknown }) => s?.tags) : [])]
    const tag = (name: string): string | null => {
      for (const tags of tagSets) {
        if (!tags || typeof tags !== 'object') continue
        const key = Object.keys(tags).find(k => k.toLowerCase() === name)
        const value = key ? relevantTag(tags[key]) : null
        if (value) return value
      }
      return null
    }
    const duration = Number(out.format?.duration)
    // 原始秒数（含小数）：库内按 REAL 存；展示/检索侧的取整在各自调用点处理。
    return { duration: Number.isFinite(duration) && duration > 0 ? duration : null,
      title: tag('title'), artist: tag('artist') }
  } catch { return noTags }
}

function readTags(path: string, format: string): Promise<Probe> {
  const running = activeProbes.get(path)
  if (running) return running
  if (activeProbes.size >= 4) throw new FingerprintError('音频标签读取繁忙，请稍后重试。', 429)
  const task = probeTags(path, format).finally(() => activeProbes.delete(path))
  activeProbes.set(path, task)
  return task
}

async function withCloudFile<T>(
  track: TrackDetail, providers: CloudProviders, use: (path: string) => Promise<T>
): Promise<T> {
  const source = track.sourceId === 'baidu' ? providers.baidu : track.sourceId === 'quark' ? providers.webdav : undefined
  if (!source) throw new FingerprintError('当前网盘来源无法读取音频。')
  const directory = await mkdtemp(join(tmpdir(), 'corner-fingerprint-'))
  try {
    const path = join(directory, `audio${extname(track.path).toLowerCase()}`)
    const signal = AbortSignal.timeout(CLOUD_TIMEOUT)
    try {
      const pending = source.stream(track.path, new Request('http://localhost/', { signal }))
      // Baidu may first refresh credentials; bound waiting for response headers too.
      const response = await Promise.race([pending, aborted(signal, pending).then(() => { throw signal.reason })])
      const size = Number(response.headers.get('content-length'))
      if (!response.ok || !response.body || size > MAX_CLOUD_BYTES) {
        await response.body?.cancel().catch(() => undefined)
        throw new FingerprintError(size > MAX_CLOUD_BYTES ? '网盘音频超过 256 MiB，不会为识别下载。' : '网盘未返回可用音频。')
      }
      let total = 0
      const limit = new Transform({ transform(chunk: Buffer, _encoding, callback) {
        total += chunk.length
        if (total > MAX_CLOUD_BYTES) return callback(new FingerprintError('网盘音频超过 256 MiB，已停止下载。'))
        callback(null, chunk)
      } })
      await pipeline(Readable.fromWeb(response.body as unknown as ReadableStream<Uint8Array>), limit,
        createWriteStream(path, { mode: 0o600, flags: 'wx' }), { signal })
    } catch (error) {
      if (error instanceof FingerprintError) throw error
      throw new FingerprintError(signal.aborted ? '网盘音频读取超时，请稍后重试。' : '无法读取网盘音频，请检查网盘连接和登录状态。', signal.aborted ? 504 : 503)
    }
    return await use(path)
  } finally {
    await rm(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }).catch(() => {
      throw new FingerprintError('无法清理网盘音频临时文件，请检查系统临时目录。')
    })
  }
}

/** fpcalc's bundled decoder lacks FFmpeg's subfile protocol. Only an M4A
 * wrapped in an extra ID3 tag needs a temporary, seekable copy. */
export async function withFingerprintPayload<T>(path: string, format: string,
  use: (file: string, inputFormat: string) => Promise<T>): Promise<T> {
  const payload = await probePayload(path, format)
  if (!payload.skip) return use(path, payload.format)
  const info = await lstat(path)
  if (!info.isFile() || info.size <= payload.skip || info.size > MAX_CLOUD_BYTES) {
    throw new FingerprintError('带有外层标签的音频无法安全提取，或已超过 256 MiB。', 422)
  }
  const dir = await mkdtemp(join(tmpdir(), 'corner-payload-'))
  try {
    const file = join(dir, 'payload.m4a')
    await pipeline(createReadStream(path, { start: payload.skip, end: info.size - 1 }),
      createWriteStream(file, { mode: 0o600, flags: 'wx' }), { signal: AbortSignal.timeout(30_000) })
    return await use(file, payload.format)
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 3 })
  }
}

function identifyFingerprint(track: TrackDetail, path: string | null, format: string | undefined, cloud: CloudProviders | undefined) {
  if (!format) throw new FingerprintError('当前音频格式不支持指纹识别。')
  if (!path && !cloud) throw new FingerprintError('本地音频文件不可用。')
  if (cloud && track.size > MAX_CLOUD_BYTES) throw new FingerprintError('网盘音频超过 256 MiB，不会为识别下载。')
  const tool = fingerprintTool()
  const running = activeFingerprint.get(track.id)
  if (running) return running
  if (activeFingerprint.size || Date.now() < nextFingerprintAt) throw new FingerprintError('已有音频识别正在处理，请稍后重试。', 429)
  const task = (async (): Promise<TrackIdentificationResult> => {
    const read = (file: string) => withFingerprintPayload(file, format, (source, fmt) => matchFingerprint(tool, source, fmt))
    const { duration, matches } = path ? await read(path) : await withCloudFile(track, cloud!, read)
    try {
      const { candidates, incomplete } = await lookupMatchingRecordings(matches)
      return { localDurationSec: duration, candidates, matchedBy: 'fingerprint',
        ...(incomplete ? { incomplete: true, notice: '部分 MusicBrainz 录音资料未能读取，可稍后重试。' }
          : !candidates.length ? { notice: 'AcoustID 没有找到可关联的 MusicBrainz 录音。' } : {}) }
    } catch (error) {
      const timedOut = error instanceof Error && /超时/.test(error.message)
      const busy = (error as { mbStatus?: unknown }).mbStatus === 503
      throw new FingerprintError(timedOut ? '已有音频指纹匹配，但 MusicBrainz 录音资料读取超时，请重试。'
        : busy ? '已有音频指纹匹配，但 MusicBrainz 服务繁忙，请稍后重试。'
          : '已有音频指纹匹配，但暂时无法读取 MusicBrainz 录音资料，请重试。', timedOut ? 504 : busy ? 429 : 503)
    }
  })().finally(() => {
    nextFingerprintAt = Date.now() + 500
    activeFingerprint.delete(track.id)
  })
  activeFingerprint.set(track.id, task)
  return task
}

/** Candidate-only lookup; automatic and fingerprint modes may read cloud audio. */
export async function identifyTrack(
  track: TrackDetail, method: TrackIdentificationMethod, desktop?: CloudProviders
): Promise<TrackIdentificationResult> {
  const local = track.sourceId === 'local'
  const path = local ? (desktop ? await desktopLocalPath(track.path) : (await validateLocalTrackFile(track.path)).path) : null
  const format = probeAudioFormat(path ?? track.path)
  if (method !== 'text') return identifyFingerprint(track, path, format, local ? undefined : desktop)

  const tags = path && format ? await readTags(path, format) : noTags
  // MusicBrainz 检索保持原有整秒语义：在此取整，probeTags 本身返回原始秒数。
  const duration = tags.duration === null ? null : Math.round(tags.duration)
  const result = await lookupMusicBrainz(tags.title ?? track.title, tags.artist ?? track.artist, duration)
  return { ...result, matchedBy: 'text' }
}
