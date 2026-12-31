import { constants } from 'node:fs'
import { open, realpath } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { inflate } from 'node:zlib'
import type { SonioxLyrics } from '../shared/ipc'

const inflateAsync = promisify(inflate)
const LIMIT = 32 * 1024 * 1024
export const MAX_TRANSCRIPT = 180_000
const MODEL = 'stt-async-v6'
const plain = (text: string): string => text.replace(/[^\p{L}\p{N}]/gu, '')
const LANG = /^[a-z]{2,3}(?:-[a-z0-9]{2,8})?$/i
const timedEnd = /[。.!?？；！;…][”’」』"')]*$/u
const cjk = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u

export interface Transcript {
  info: SonioxLyrics
  text: string
}
interface Token {
  text: string
  start_ms?: number | null
  end_ms?: number | null
  language?: string | null
  confidence?: number | null
  is_audio_event?: boolean | null
  translation_status?: string | null
}

export function validTiming(info: unknown, text: string): info is SonioxLyrics {
  if (info === null || typeof info !== 'object') return false
  const v = info as SonioxLyrics
  if (!['ready', 'review', 'unclear'].includes(v.status) || !Array.isArray(v.starts) ||
    (v.corrected != null && typeof v.corrected !== 'boolean') || v.starts.length > 20_000 || !Number.isSafeInteger(v.recordedAt) || typeof v.language !== 'string' ||
    (v.language !== '' && !LANG.test(v.language)) ||
    (v.confidence !== null && !(Number.isFinite(v.confidence) && v.confidence >= 0 && v.confidence <= 1))) return false
  if (v.status === 'unclear') return !text && !v.starts.length
  return !!text && text.length <= MAX_TRANSCRIPT && !text.includes('\0') && v.starts.length === text.split('\n').length &&
    v.starts.every((ms, i) => Number.isSafeInteger(ms) && ms >= 0 && ms <= 18_000_000 && (!i || v.starts[i-1] < ms))
}

export function parseTiming(raw: string | null | undefined, text: string | null): SonioxLyrics | undefined {
  if (!raw) return
  try {
    const info: unknown = JSON.parse(raw)
    if (validTiming(info, text ?? '')) return info
  } catch { /* Metadata may come from a previous version. */ }
}

/** Break on phrase boundaries without inventing words or de-duplicating a chorus. */
export function fromTokens(tokens: Token[], durationMs: number, recordedAt: number): Transcript {
  if (!Number.isSafeInteger(durationMs) || durationMs <= 0 || durationMs > 18_000_000 ||
    !Array.isArray(tokens) || tokens.length > 300_000) throw new Error('invalid_result')
  const lines: string[] = [], starts: number[] = []
  const languages = new Map<string, number>()
  let phrase = '', start = -1, end = -1, sum = 0, count = 0, chars = 0, first = -1
  function flush(): void {
    const line = phrase.trim()
    if (plain(line) && start >= 0) {
      if (starts.length && start <= starts[starts.length - 1]) lines[lines.length - 1] += phrase
      else { lines.push(line); starts.push(start) }
    }
    phrase = ''
    start = -1
  }
  for (const token of tokens) {
    if (token.is_audio_event || token.translation_status === 'translation') continue
    if (typeof token.text !== 'string' || token.text.length > 2048) throw new Error('invalid_token')
    const word = token.text.replace(/[\u0000-\u001f\u007f]+/g, ' ')
    if (!word) continue
    const n = plain(word).length
    if (!n) {
      if (phrase || !word.trim()) phrase += word
      continue
    }
    const ms = token.start_ms, finish = token.end_ms
    if (typeof ms !== 'number' || typeof finish !== 'number' || !Number.isFinite(ms) ||
        !Number.isFinite(finish) || ms < -500 || ms > durationMs + 3000 ||
        finish < ms || finish > durationMs + 3000) throw new Error('invalid_time')
    const at = Math.max(0, Math.min(Math.round(ms), durationMs - 1))
    if (first === -1) first = at
    if (start >= 0) {
      const gap = at - end, span = at - start, asian = cjk.test(phrase) || cjk.test(word)
      const boundary = asian || /^\s/.test(word) || /\s$/.test(phrase)
      const length = phrase.length
      if (gap >= 2200 || (boundary && (
        length >= (asian ? 24 : 72) || span >= 9500 ||
        (span >= 1400 && timedEnd.test(phrase.trimEnd())) ||
        (gap >= 850 && (length >= (asian ? 5 : 10) || span >= 3200)) ||
        (span >= 3600 && gap > 460) ||
        (span >= 2000 && length >= (asian ? 6 : 15) && /[,，、:：]$/.test(phrase.trimEnd()))))) flush()
    }
    if (start < 0) start = at
    phrase += word
    end = Math.max(end, finish)
    chars += n
    if (token.language && LANG.test(token.language)) languages.set(token.language, (languages.get(token.language) ?? 0) + n)
    if (typeof token.confidence === 'number' && token.confidence >= 0 && token.confidence <= 1) {
      sum += token.confidence * n
      count += n
    }
  }
  flush()
  const language = [...languages].sort((a, b) => b[1] - a[1])[0]?.[0] ?? ''
  const confidence = count ? Math.round(1000 * sum / count) / 1000 : null
  const body = lines.join('\n')
  const tooLittle = chars < 12 || !lines.length || (lines.length < 2 && durationMs > 45000) ||
    (lines.length > 4 && new Set(lines).size === 1) || body.length > MAX_TRANSCRIPT || starts.length > 20_000
  // Token confidence describes the words we heard. It says nothing about
  // verses the recognizer missed. Flag thin coverage without discarding a
  // deliberate instrumental break or rewriting a repeated chorus.
  const lineCount = new Map<string, number>()
  for (const line of lines) {
    const key = plain(line).toLowerCase()
    lineCount.set(key, (lineCount.get(key) ?? 0) + 1)
  }
  const repeated = lineCount.size < 4 || lineCount.size * 4 < lines.length ||
    [...lineCount.values()].some(n => n > lines.length * .6)
  const longBreak = Math.max(90_000, durationMs * .35)
  const sparse = chars * 60_000 < durationMs * (cjk.test(body) ? 28 : 55) || end - first < durationMs * .32 ||
    first > longBreak || durationMs - end > longBreak || starts.some((at, i) => i > 0 && at - starts[i-1] > longBreak)
  const review = sparse || repeated || confidence === null || confidence < .85 || durationMs > 900_000 ||
    lines.some(l => l.length > 180)
  const info: SonioxLyrics = {
    status: tooLittle ? 'unclear' : review ? 'review' : 'ready',
    starts: tooLittle ? [] : starts, language, confidence, recordedAt
  }
  const text = tooLittle ? '' : body
  if (!validTiming(info, text)) throw new Error('invalid_result')
  return { info, text }
}

export async function readPrivateFile(path: string, max: number): Promise<Buffer> {
  if (await realpath(path) !== path) throw new Error('unsafe_storage')
  const fd = await open(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW)
  try {
    const stat = await fd.stat()
    if (!stat.isFile() || (stat.mode & 0o077) || (process.getuid && stat.uid !== process.getuid()) ||
      stat.size > max) throw new Error('unsafe_storage')
    return await fd.readFile()
  } finally { await fd.close() }
}

/** Imports may refer only to receipts produced on this host for exactly this recording. */
export async function readSonioxCache(directory: string, sha: string, md5: string, size: number): Promise<Transcript> {
  if (!/^[a-f0-9]{64}$/.test(sha) || !/^[a-f0-9]{32}$/.test(md5)) throw new Error('invalid_digest')
  const base = join(directory, 'soniox-v1', sha.slice(0, 2), sha + '.json')
  const job = JSON.parse((await readPrivateFile(base, 8192)).toString('utf8'))
  if (job.model !== MODEL || job.stage !== 'clean' || job.sha !== sha || job.md5 !== md5 ||
      job.size !== size || !Number.isFinite(job.completed) || job.failed) throw new Error('incomplete')
  const raw = await readPrivateFile(base + '.z', LIMIT)
  const result = JSON.parse((await inflateAsync(raw, { maxOutputLength: LIMIT })).toString('utf8'))
  if (!Array.isArray(result.tokens) || result.tokens.length !== job.n ||
      (result.id && result.id !== job.tx)) throw new Error('invalid_result')
  return fromTokens(result.tokens, job.ms, Math.round(job.completed * 1000))
}
