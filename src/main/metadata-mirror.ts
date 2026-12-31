import { parseTiming } from './soniox-lyrics'
import { createHash } from 'node:crypto'
import { existsSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { readCachedCover, validImage } from './cover-cache'
import { mkdir, rename, rm, writeFile } from 'node:fs/promises'
import type { MetadataSyncStatus } from '../shared/ipc'
import type { LibraryService, MetadataTarget, WebMetadata } from './library'
import { validateLocalTrackFile } from './local-track-file'
import { trustedCoverUrl } from '../shared/cover-url'
import { MANUAL_COVER } from './track-summary'

/** Authenticated same-machine messages. No filesystem paths, tokens, cloud IDs or audio. */
export interface FileHint {
  id: string
  revision: number
  name: string
  folder: string
  content?: string
  listed?: string
  equivalent?: string
  previous?: { id: string; content: string }
}
interface Manifest { revision: string; files?: FileHint[] }
type Request = (input: unknown) => Promise<unknown>
export type ReadThumbnail = (id: string, version: string) => Promise<Buffer | null>

const ID = /^[a-f0-9-]{36}$/
const HASH = /^[a-f0-9]{64}$/
const BATCH = 48

function digest(label: string, key: string, size: number): string {
  return createHash('sha256').update(JSON.stringify([label, key, size])).digest('hex')
}

export function fileHint(t: MetadataTarget): FileHint {
  const name = basename(t.path).normalize('NFC')
  const folder = basename(dirname(t.path)).normalize('NFC') + '/' + name
  const content = t.md5 && /^[a-f0-9]{32}$/.test(t.md5) ? digest('bytes', t.md5, t.size) : undefined
  const listed = !content && t.listedMd5 && /^[a-f0-9]{32}$/.test(t.listedMd5)
    ? digest('bytes', t.listedMd5, t.size) : undefined
  const equivalent = content && t.equivalentContent && HASH.test(t.equivalentContent) ? t.equivalentContent : undefined
  const previous = t.mirrorId && t.mirroredContent && HASH.test(t.mirroredContent)
    ? { id: t.mirrorId, content: t.mirroredContent } : undefined
  return { id: t.id, revision: t.revision, name: digest('name', name, t.size),
    folder: digest('folder', folder, t.size), ...(content ? { content } : {}),
    ...(listed ? { listed } : {}), ...(equivalent ? { equivalent } : {}), ...(previous ? { previous } : {}) }
}

function groups(rows: FileHint[], field: 'name' | 'folder' | 'content'): Map<string, FileHint[]> {
  const map = new Map<string, FileHint[]>()
  for (const row of rows) {
    const key = row[field]
    if (!key) continue
    const list = map.get(key)
    if (list) list.push(row)
    else map.set(key, [row])
  }
  return map
}

/** Prefer equal bytes. A name match needs an unambiguous counterpart on both sides. */
export function matchFiles(web: FileHint[], desktop: FileHint[]): Map<string, FileHint> {
  const matches = new Map<string, FileHint>()
  const byId = new Map(web.map(file => [file.id, file]))
  const byContent = groups(web, 'content')
  const byName = groups(web, 'name')
  const byFolder = groups(web, 'folder')
  const desktopNames = groups(desktop, 'name')
  const desktopFolders = groups(desktop, 'folder')
  for (const item of desktop) {
    // A rename keeps the library ID. For the same cloud object version, reuse
    // a prior pairing only while the local bytes still match its saved proof.
    if (item.previous) {
      const prior = byId.get(item.previous.id)
      if (prior?.content === item.previous.content &&
          (!item.content || prior.content === item.content || prior.content === item.equivalent)) {
        matches.set(item.id, prior)
        continue
      }
      // A replaced file must not inherit the mapping just because its size
      // and display name happen to match. Require independent byte evidence.
      if (!byContent.has(item.content ?? item.listed ?? '') && !byContent.has(item.equivalent ?? '')) continue
    }
    const same = byContent.get(item.content ?? item.listed ?? '') ?? byContent.get(item.equivalent ?? '')
    const named = byName.get(item.name)
    const folder = byFolder.get(item.folder)
    let hit: FileHint | undefined
    if (same && same.length) {
      // The same bytes may have several copies with different curated labels.
      const exact = same.filter(f => f.folder === item.folder)
      const names = same.filter(f => f.name === item.name)
      hit = exact.length === 1 ? exact[0] : names.length === 1 ? names[0] : same.length === 1 ? same[0] : undefined
    } else {
      if (folder?.length === 1 && desktopFolders.get(item.folder)?.length === 1) hit = folder[0]
      else if (named?.length === 1 && desktopNames.get(item.name)?.length === 1) hit = named[0]
      if (hit && item.content && hit.content && item.content !== hit.content) hit = undefined
    }
    if (hit) matches.set(item.id, hit)
  }
  return matches
}

async function exportMetadata(library: LibraryService, id: string): Promise<WebMetadata | null> {
  const row = library.getTrackRow(id)
  if (!row || row.source_id !== 'local' || row.is_alias || row.missing_file || !row.checked_at || !row.web_revision) return null
  const file = await validateLocalTrackFile(row.path).catch(() => null)
  if (!file || file.size !== row.size || Math.trunc(file.mtimeMs) !== row.modified_at) return null
  const manualCover = Boolean(row.manual_song_fields & MANUAL_COVER)
  const saved = row.web_revision > Math.max(row.checked_at, row.updated_at ?? 0) ? library.getSongMeta(id) : null
  const useSavedText = row.manual_lyrics == null && !row.local_lyrics && saved?.found
  const lines = useSavedText ? saved.lyricsBilingual : []
  const text = useSavedText
    ? typeof saved.lyrics === 'string' ? saved.lyrics : lines.map(line => line.original).join('\n')
    : row.manual_lyrics ?? row.local_lyrics
  return {
    webId: row.id, revision: row.web_revision,
    title: row.title, artist: row.artist ?? undefined, album: row.album ?? undefined,
    durationSec: row.actual_duration ?? row.duration_sec ?? undefined,
    audioIssue: row.audio_issue ?? undefined,
    coverUrl: trustedCoverUrl(row.cover_url) ?? undefined,
    coverKey: !manualCover && row.cover_key || undefined,
    kind: row.track_kind, kindSource: 'web', sampleCount: row.sample_count ?? 0,
    source: row.enriched_source ?? (row.mb_recording_id || row.ai_identified_at ? 'catalog' : 'tags'),
    url: row.metadata_url ?? undefined, searchAliases: row.search_aliases ?? undefined,
    lyrics: text || undefined,
    evidence: { soniox: parseTiming(row.soniox_json, text),
      sharedInfo: saved?.found ? { intro: saved.intro, lines, updatedAt: saved.updatedAt } : undefined,
      headerDuration: row.header_duration ?? undefined, classification: row.classification ?? undefined,
      measured: Boolean(row.actual_duration), issueReason: row.issue_reason ?? undefined,
      longerWebId: row.audio_issue && row.alternate_id || undefined,
      longerDuration: row.longer_duration ?? undefined, decodeErrors: row.decode_errors ?? undefined,
      firstErrorSec: row.first_error_sec ?? undefined }
  }
}

export async function sharedMetadataRequest(library: LibraryService, input: Record<string, unknown>,
  thumbnail?: ReadThumbnail): Promise<{ status: number; body: unknown }> {
  const bad = { status: 400, body: { error: 'Invalid metadata request' } }
  if (input.op === 'manifest') {
    const revision = library.metadataRevision('web')
    return { status: 200, body: revision === input.revision ? { revision }
      : { revision, files: library.metadataTargets('web').map(fileHint) } }
  }
  if (input.op === 'metadata') {
    if (!Array.isArray(input.ids) || input.ids.length > BATCH ||
      !input.ids.every(id => typeof id === 'string' && ID.test(id))) return bad
    return { status: 200, body: await Promise.all(input.ids.map(id => exportMetadata(library, id))) }
  }
  if (input.op === 'thumbnail' && thumbnail && typeof input.id === 'string' && ID.test(input.id) &&
      typeof input.version === 'string' && /^[0-9a-f]{16}$/.test(input.version)) {
    const bytes = await thumbnail(input.id, input.version)
    return { status: 200, body: { jpeg: bytes?.toString('base64') ?? null } }
  }
  return bad
}

function validHint(item: FileHint): boolean {
  return !!item && typeof item.id === 'string' && ID.test(item.id) && Number.isSafeInteger(item.revision)
    && item.revision > 0 && HASH.test(item.name) && HASH.test(item.folder)
    && (item.content === undefined || HASH.test(item.content))
}

function validMetadata(item: WebMetadata, match: FileHint): boolean {
  return !!item && item.webId === match.id && item.revision === match.revision &&
    ['song', 'instrumental', 'unknown'].includes(item.kind) && item.kindSource === 'web' &&
    ['tags', 'catalog', 'fingerprint', 'luna'].includes(item.source ?? '') &&
    (item.audioIssue === undefined || ['preview', 'shortened', 'damaged', 'unplayable'].includes(item.audioIssue)) &&
    Number.isInteger(item.sampleCount) && item.sampleCount >= 0 && item.sampleCount <= 1000 &&
    [item.title, item.artist, item.album, item.lyrics, item.searchAliases, item.url, item.coverUrl]
      .every(value => value === undefined || typeof value === 'string') &&
    (!item.coverKey || HASH.test(item.coverKey)) && !item.contentMd5 && !item.unavailableCoverUrl &&
    !item.hasDraft && !item.retry
}

/** The desktop owns its database and a small, on-demand cover cache. */
export class MetadataMirror {
  private state: MetadataSyncStatus = { running: false, connected: false, total: 0, preferLocalPlayback: false,
    matched: 0, retained: 0, applied: 0, errors: 0, lastSyncAt: null }
  private desktopRevision = ''
  private webRevision = ''
  private closed = false
  private again = false
  private readonly images = new Map<string, Promise<Buffer | null>>()
  private readonly library: LibraryService
  private readonly request: Request
  private readonly cache: string
  private readonly localOptIn: string
  private readonly changed: () => void

  constructor(library: LibraryService, request: Request, directory: string, changed: () => void) {
    this.library = library
    this.request = request
    this.cache = join(directory, 'covers')
    this.localOptIn = join(directory, 'prefer-local-playback')
    this.state.preferLocalPlayback = existsSync(this.localOptIn)
    this.changed = changed
  }

  close(): void { this.closed = true }
  status(): MetadataSyncStatus { return { ...this.state } }

  setLocalPlayback(preferLocal: boolean): MetadataSyncStatus {
    if (typeof preferLocal !== 'boolean') throw new TypeError('无效的播放偏好。')
    if (this.state.preferLocalPlayback !== preferLocal) {
      if (preferLocal) writeFileSync(this.localOptIn, '1', { mode: 0o600, flag: 'wx' })
      else rmSync(this.localOptIn, { force: true })
      this.state.preferLocalPlayback = preferLocal
    }
    return this.status()
  }

  async sync(force = false): Promise<void> {
    if (this.closed) return
    if (this.state.running) { this.again ||= force; return }
    this.state.running = true
    let applied = 0
    try {
      const local = this.library.metadataRevision('desktop')
      const revision = force || local !== this.desktopRevision ? undefined : this.webRevision
      const data = await this.request({ op: 'manifest', revision }) as Manifest
      if (this.closed) return
      if (!data || typeof data.revision !== 'string') throw new Error('Invalid inventory')
      this.state.connected = true
      if (data.revision === revision && !data.files) return
      if (!Array.isArray(data.files) || !data.files.every(validHint)) throw new Error('Invalid inventory')
      const targets = this.library.metadataTargets('desktop')
      const matches = matchFiles(data.files, targets.map(fileHint))
      const pending = targets.filter(t => {
        const m = matches.get(t.id)
        return m && (t.mirrorId !== m.id || t.revision < m.revision)
      })
      // A local cleanup does not remove metadata from the corresponding cloud entry.
      const retained = targets.filter(t => t.mirrorId && !matches.has(t.id)).length
      Object.assign(this.state, { total: targets.length, matched: matches.size, retained, applied: 0, errors: 0 })
      for (let i = 0; i < pending.length && !this.closed; i += BATCH) {
        const page = pending.slice(i, i + BATCH)
        const ids = page.map(t => matches.get(t.id)!.id)
        const rows = await this.request({ op: 'metadata', ids }) as WebMetadata[]
        if (this.closed) return
        if (!Array.isArray(rows) || rows.length !== page.length) throw new Error('Incomplete page')
        for (const [index, target] of page.entries()) {
          const row = rows[index]
          if (!validMetadata(row, matches.get(target.id)!)) { this.state.errors++; continue }
          const content = matches.get(target.id)?.content
          const hint = fileHint(target)
          const sameAudio = !!content && [hint.content, hint.equivalent, hint.listed].includes(content)
          const unchangedPair = !!content && hint.previous?.id === row.webId && hint.previous.content === content
          const evidence = { ...row.evidence, mirroredContent: content, sameAudio, unchangedPair }
          if (this.library.applyCloudMetadata(target, { ...row, evidence }, row)) this.state.applied = ++applied
          else this.state.errors++
        }
      }
      if (!this.closed && !this.state.errors) {
        this.desktopRevision = this.library.metadataRevision('desktop')
        this.webRevision = data.revision
      }
      this.state.lastSyncAt = Date.now()
    } catch {
      this.state.connected = false
    } finally {
      this.state.running = false
      if (!this.closed && applied) this.changed()
      if (this.again && !this.closed) { this.again = false; void this.sync(true) }
    }
  }

  async thumbnail(id: string, version: string | null): Promise<Buffer | null> {
    const row = this.library.getTrackRow(id)
    if (!row || !row.cover_key || !HASH.test(row.cover_key) || row.manual_song_fields & MANUAL_COVER ||
        !version || version !== row.cover_key.slice(0, 16)) return null
    const key = row.cover_key
    const running = this.images.get(key)
    if (running) return running
    const task = this.fetchImage(key, row.mirror_id ?? null, version)
    this.images.set(key, task)
    try { return await task } finally { this.images.delete(key) }
  }

  private async fetchImage(key: string, id: string | null, version: string): Promise<Buffer | null> {
    const file = join(this.cache, key + '.jpg')
    const cached = await readCachedCover(file)
    if (cached) return cached
    if (this.closed || !id || !ID.test(id)) return null
    try {
      const response = await this.request({ op: 'thumbnail', id, version }) as { jpeg?: string }
      if (typeof response?.jpeg !== 'string' || response.jpeg.length > 1_100_000) return null
      const bytes = Buffer.from(response.jpeg, 'base64')
      if (!validImage(bytes)) return null
      const temp = file + '.' + process.pid + '.tmp'
      try {
        await mkdir(this.cache, { recursive: true, mode: 0o700 })
        await writeFile(temp, bytes, { mode: 0o600, flag: 'wx' })
        await rename(temp, file)
      } catch { await rm(temp, { force: true }).catch(() => {}) }
      return bytes
    } catch { return null }
  }
}
