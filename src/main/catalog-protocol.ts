import { createHash } from 'node:crypto'
import { trustedCoverUrl } from '../shared/cover-url'
import { readResearch } from '../shared/song-research'
import { KIND_CLUES } from '../shared/ipc'
import type { MetadataTarget, WebMetadata } from './library'
import { MAX_TRANSCRIPT, validTiming } from './soniox-lyrics'

export const CATALOG_PREFIX = 'ts1:'
export const CATALOG_PATH = '/corner-catalog/'
export const CATALOG_BATCH = 96
export const CATALOG_KEY = /^[0-9a-f]{64}$/
export const CATALOG_LIMIT = 16 * 1024 * 1024

/** No machine-specific track IDs, names, paths or provider credentials on the wire. */
export function catalogKey(target: Pick<MetadataTarget, 'remoteId' | 'size' | 'modifiedAt'>): string | null {
  if (typeof target.remoteId !== 'string' || !/^[1-9]\d{0,24}$/.test(target.remoteId) ||
      !Number.isSafeInteger(target.size) || target.size <= 0 ||
      !Number.isSafeInteger(target.modifiedAt) || target.modifiedAt <= 0) return null
  return createHash('sha256').update(JSON.stringify(['corner-baidu-v1', target.remoteId, target.size, target.modifiedAt])).digest('hex')
}

export function catalogHost(input: unknown): string {
  if (typeof input === 'string') {
    const raw = input.trim().toLowerCase()
    const match = /^(?:https:\/\/)?([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.ts\.net)(?:\/(?:corner-catalog\/?)?)?$/.exec(raw)
    if (match) return match[1]
  }
  throw new TypeError('请填写完整的 Tailscale 主机名，例如 music.example.ts.net。')
}

export type CatalogData = Omit<WebMetadata, 'webId' | 'revision'>
export type CatalogEntry = [key: string, revision: number]

export function catalogIndexRevision(entries: CatalogEntry[]): string {
  return createHash('sha256').update(JSON.stringify(entries)).digest('hex')
}

/** A rescan touches tracks.updated_at even for unchanged audio. Version only the published fields. */
export function catalogRevision(data: CatalogData): number {
  return 1 + parseInt(createHash('sha256').update(JSON.stringify(data)).digest('hex').slice(0, 13), 16)
}

function safeString(value: unknown, max = 500): string | undefined {
  return typeof value === 'string' && value.length > 0 && value.length <= max &&
    !/[\x00-\x08\x0b\x0c\x0e-\x1f]|(?:\/Users\/|\/Volumes\/|file:\/\/|(?:access_token|refresh_token|bduss|api_key)=)/i.test(value) ? value : undefined
}

function publicCover(raw: unknown): string | undefined {
  const url = trustedCoverUrl(raw)
  return url && !/[?#]/.test(url) ? url : undefined
}

function sharedInfo(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== 'object' || !value) return
  const { intro, lines, updatedAt, research } = value as Record<string, unknown>
  if (!Number.isSafeInteger(updatedAt)) return
  const text = safeString(intro, 20000) ?? ''
  const clean: { original: string; translated: string }[] = []
  let length = 0
  if (Array.isArray(lines) && lines.length <= 20000) {
    for (const line of lines) {
      const original = safeString(line?.original, 4000) ?? ''
      const translated = safeString(line?.translated, 4000) ?? ''
      length += original.length + translated.length
      if (length > MAX_TRANSCRIPT) { clean.length = 0; break }
      if (original || translated) clean.push({ original, translated })
    }
  }
  const verified = readResearch(research)
  if (text || clean.length || verified) return { intro: text, lines: clean, updatedAt, ...(verified ? { research: verified } : {}) }
}

/** Use the same projection on export and import. Never forward an evidence object wholesale. */
export function catalogData(input: CatalogData): CatalogData | null {
  if (!input || !['song', 'instrumental', 'unknown'].includes(input.kind) ||
      !['tags', 'catalog', 'fingerprint', 'luna'].includes(input.source ?? '') ||
      !Number.isInteger(input.sampleCount) || input.sampleCount < 0 || input.sampleCount > 1000 ||
      (input.audioIssue != null && !['preview', 'shortened', 'damaged', 'unplayable'].includes(input.audioIssue))) return null
  const title = safeString(input.title)
  if (!title) return null
  const lyrics = safeString(input.lyrics, MAX_TRANSCRIPT)
  const e = input.evidence ?? {}
  const evidence: Record<string, unknown> = { measured: e.measured === true }
  if (Number.isSafeInteger(e.nameConfirmedAt) && Number(e.nameConfirmedAt) > 0 && input.source === 'catalog') {
    evidence.nameConfirmedAt = e.nameConfirmedAt
  }
  const timing = e.soniox
  if (validTiming(timing, lyrics ?? '')) {
    const { status, starts, language, confidence, recordedAt, corrected } = timing
    evidence.soniox = { status, starts, language, confidence, recordedAt, corrected }
  }
  evidence.sharedInfo = sharedInfo(e.sharedInfo)
  if (typeof e.classification === 'string' && Object.hasOwn(KIND_CLUES, e.classification)) evidence.classification = e.classification
  if (typeof e.issueReason === 'string' &&
      ['header', 'fixed', 'named', 'folder', 'waveform', 'decode', 'silent', 'cloud', 'catalog', 'embeddedTag'].includes(e.issueReason)) {
    evidence.issueReason = e.issueReason
  }
  for (const key of ['headerDuration', 'longerDuration', 'decodeErrors', 'firstErrorSec']) {
    const n = e[key]
    if (typeof n === 'number' && n >= 0 && n <= 86400) evidence[key] = n
  }
  return { title, artist: safeString(input.artist), album: safeString(input.album),
    durationSec: typeof input.durationSec === 'number' && input.durationSec > 0 && input.durationSec < 86400 ? input.durationSec : undefined,
    kind: input.kind, kindSource: 'web', sampleCount: input.sampleCount, source: input.source,
    audioIssue: input.audioIssue ?? undefined, searchAliases: safeString(input.searchAliases, 3200),
    coverKey: typeof input.coverKey === 'string' && CATALOG_KEY.test(input.coverKey) ? input.coverKey : undefined,
    coverUrl: publicCover(input.coverUrl), lyrics, evidence }
}
