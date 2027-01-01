import { parseTiming } from './soniox-lyrics'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { CatalogClient, CatalogError } from './catalog-client'
import { CATALOG_BATCH, CATALOG_PREFIX, catalogHost, catalogKey } from './catalog-protocol'
import { basename, dirname, join } from 'node:path'
import { readCachedCover, validImage } from './cover-cache'
import { mkdir, rename, rm, writeFile } from 'node:fs/promises'
import type { MetadataSyncStatus } from '../shared/ipc'
import type { LibraryService, MetadataTarget, WebMetadata } from './library'
import { validateLocalTrackFile } from './local-track-file'
import { trustedCoverUrl } from '../shared/cover-url'
import { visibleResearch } from '../shared/song-research'
import { MANUAL_COVER } from './track-summary'
import { contentKey, loadRecordingGroups, lyricPeers, type RecordingGroups } from './recording-peers'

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
  const content = t.md5 && /^[a-f0-9]{32}$/.test(t.md5) ? contentKey(t.md5, t.size) : undefined
  const listed = !content && t.listedMd5 && /^[a-f0-9]{32}$/.test(t.listedMd5)
    ? contentKey(t.listedMd5, t.size) : undefined
  const equivalent = content && t.equivalentContent && HASH.test(t.equivalentContent) ? t.equivalentContent : undefined
  const previous = t.mirrorId && !t.mirrorId.startsWith(CATALOG_PREFIX) && t.mirroredContent && HASH.test(t.mirroredContent)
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
      // APFS can enumerate a different Unicode spelling after a rescan. The
      // former Web row then disappears from the manifest. An unchanged cloud
      // version can follow its unique, byte-identical canonical row. A multipart
      // listing checksum by itself is not a digest of the complete file.
      if (!prior && !item.content && !byContent.has(item.listed ?? '')) {
        const canonical = byContent.get(item.previous.content)
        if (canonical?.length === 1 && canonical[0].name === item.name) {
          matches.set(item.id, canonical[0])
          continue
        }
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
    source: row.mb_recording_id || row.ai_identified_at ? 'catalog' : row.enriched_source ?? 'tags',
    url: row.metadata_url ?? undefined, searchAliases: row.search_aliases ?? undefined,
    lyrics: text || undefined,
    evidence: { soniox: parseTiming(row.soniox_json, text), nameConfirmedAt: row.name_confirmed_at ?? undefined,
      sharedInfo: saved?.found ? { intro: saved.intro, lines, updatedAt: saved.updatedAt,
        research: visibleResearch(saved.research, row.manual_lyrics, row.track_kind) } : undefined,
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

type Match = Pick<FileHint, 'id' | 'revision' | 'content'>

function validMetadata(item: WebMetadata | null, match: Match): item is WebMetadata {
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

function loadHost(path: string): string | null {
  if (!existsSync(path)) return null
  try { return catalogHost(readFileSync(path, 'utf8')) } catch { return null }
}

function remoteMatches(entries: Map<string, number>, targets: MetadataTarget[]): Map<string, Match> {
  const matches = new Map<string, Match>()
  for (const target of targets) {
    const key = catalogKey(target)
    const revision = key && entries.get(key)
    if (revision) matches.set(target.id, { id: CATALOG_PREFIX + key, revision })
  }
  return matches
}

/** The desktop owns its database and a small, on-demand cover cache. */
export class MetadataMirror {
  private state: MetadataSyncStatus = { catalogHost: null, publisherHost: null, running: false, connected: false, total: 0, preferLocalPlayback: false,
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
  private readonly hostFile: string
  private remote?: CatalogClient
  private switching = false
  private readonly changed: () => void
  private recordingGroups?: RecordingGroups

  constructor(library: LibraryService, request: Request, directory: string, changed: () => void,
    private readonly createClient = (host: string): CatalogClient => new CatalogClient(host),
    private readonly auditDirectory?: string) {
    this.library = library
    this.request = request
    this.cache = join(directory, 'covers')
    this.localOptIn = join(directory, 'prefer-local-playback')
    this.hostFile = join(directory, 'catalog-client')
    this.state.publisherHost = loadHost(join(directory, 'catalog-publisher'))
    this.state.catalogHost = this.state.publisherHost ? null : loadHost(this.hostFile)
    if (this.state.catalogHost) this.remote = this.createClient(this.state.catalogHost)
    this.state.preferLocalPlayback = !this.remote && existsSync(this.localOptIn)
    this.changed = changed
  }

  close(): void { this.closed = true; this.remote?.close() }
  status(): MetadataSyncStatus { return { ...this.state } }

  async setMetadataHost(value: string | null): Promise<MetadataSyncStatus> {
    const host = value === null ? null : catalogHost(value)
    if (host && this.state.publisherHost) throw new Error('本机正在共享资料，请在其他电脑连接。')
    if (this.switching || this.closed) throw new Error('正在切换资料来源，请稍后再试。')
    if (host === this.state.catalogHost) { void this.sync(true); return this.status() }
    this.switching = true
    const next = host ? this.createClient(host) : undefined
    const temp = this.hostFile + '.' + process.pid + '.tmp'
    try {
      // Validate the identity and index header first. A full index can take minutes on a slow relay.
      await next?.probe()
      if (this.closed) throw new Error('closed')
      if (next) {
        writeFileSync(temp, next.host, { flag: 'wx', mode: 0o600 })
        renameSync(temp, this.hostFile)
      } else rmSync(this.hostFile, { force: true })
      this.remote?.close()
      this.remote = next
      try { rmSync(this.hostFile + '.index', { force: true }) } catch { /* cache is also keyed by host */ }
      this.desktopRevision = this.webRevision = ''
      Object.assign(this.state, { catalogHost: host, connected: !!next, connectionError: undefined,
        total: 0, matched: 0, retained: 0, errors: 0, applied: 0, lastSyncAt: null,
        preferLocalPlayback: !next && existsSync(this.localOptIn) })
      void this.sync(true)
      return this.status()
    } catch (error) {
      next?.close()
      rmSync(temp, { force: true })
      throw error instanceof CatalogError ? error : new Error('无法保存资料来源，原设置已保留。')
    } finally { this.switching = false }
  }

  setLocalPlayback(preferLocal: boolean): MetadataSyncStatus {
    if (preferLocal && this.remote) throw new Error('跨电脑同步时音频从百度网盘播放。')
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
    const remote = this.remote
    const stale = (): boolean => this.closed || remote !== this.remote
    try {
      const local = this.library.metadataRevision('desktop')
      const revision = force || local !== this.desktopRevision ? undefined : this.webRevision
      let targets: MetadataTarget[]
      let matches: Map<string, Match>
      let peers = new Map<string, FileHint>()
      let received: string
      if (remote) {
        const data = await remote.index(revision, this.hostFile + '.index')
        if (stale()) return
        this.state.connected = true
        this.state.connectionError = undefined
        if (!data.entries) return
        targets = this.library.metadataTargets('desktop')
        matches = remoteMatches(data.entries, targets)
        received = data.revision
      } else {
        const data = await this.request({ op: 'manifest', revision }) as Manifest
        if (stale()) return
        if (!data || typeof data.revision !== 'string') throw new Error('Invalid inventory')
        this.state.connected = true
        this.state.connectionError = undefined
        if (data.revision === revision && !data.files) return
        if (!Array.isArray(data.files) || !data.files.every(validHint)) throw new Error('Invalid inventory')
        if (this.auditDirectory) this.recordingGroups ??= await loadRecordingGroups(this.auditDirectory)
        if (stale()) return
        targets = this.library.metadataTargets('desktop')
        const hints = targets.map(fileHint)
        matches = matchFiles(data.files, hints)
        if (this.recordingGroups?.length) peers = lyricPeers(this.recordingGroups, data.files, hints)
        received = data.revision
      }
      const pending = targets.filter(t => {
        const m = matches.get(t.id)
        if (m) return t.mirrorId !== m.id || (remote ? t.revision !== m.revision : t.revision < m.revision)
        const peer = peers.get(t.id)
        return peer && this.library.needsPeerLyrics(t, peer.id, peer.revision)
      })
      // A local cleanup does not remove metadata from the corresponding cloud entry.
      const retained = targets.filter(t => t.mirrorId && !matches.has(t.id)).length
      Object.assign(this.state, { total: targets.length, matched: matches.size, retained, applied: 0, errors: 0 })
      const batch = remote ? CATALOG_BATCH : BATCH
      for (let i = 0; i < pending.length && !stale(); i += batch) {
        const page = pending.slice(i, i + batch)
        const ids = page.map(t => (matches.get(t.id) ?? peers.get(t.id)!).id)
        const rows = remote ? await remote.metadata(ids.map(id => id.slice(CATALOG_PREFIX.length)))
          : await this.request({ op: 'metadata', ids }) as WebMetadata[]
        if (stale()) return
        if (!Array.isArray(rows) || rows.length !== page.length) throw new Error('Incomplete page')
        for (const [index, target] of page.entries()) {
          const row = rows[index]
          const match = matches.get(target.id)
          if (!validMetadata(row, match ?? peers.get(target.id)!)) { this.state.errors++; continue }
          if (!match) {
            if (this.library.applyPeerLyrics(target, row)) this.state.applied = ++applied
            continue
          }
          const content = match.content
          const hint = fileHint(target)
          const sameAudio = !!remote || !!content && [hint.content, hint.equivalent, hint.listed].includes(content)
          const unchangedPair = !!content && hint.previous?.id === row.webId && hint.previous.content === content
          const evidence = { ...row.evidence, mirroredContent: content, sameAudio, unchangedPair }
          if (this.library.applyCloudMetadata(target, { ...row, evidence }, row)) this.state.applied = ++applied
          else this.state.errors++
        }
      }
      if (!stale() && !this.state.errors) {
        this.desktopRevision = this.library.metadataRevision('desktop')
        this.webRevision = received
      }
      if (!stale()) this.state.lastSyncAt = Date.now()
    } catch (error) {
      if (!stale()) {
        this.state.connected = false
        this.state.connectionError = error instanceof CatalogError ? error.message : undefined
      }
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
    if (this.closed || !id) return null
    try {
      let bytes: Buffer | null
      if (id.startsWith(CATALOG_PREFIX)) {
        bytes = await this.remote?.thumbnail(id.slice(CATALOG_PREFIX.length), version) ?? null
      } else {
        if (!ID.test(id)) return null
        const response = await this.request({ op: 'thumbnail', id, version }) as { jpeg?: string }
        if (typeof response?.jpeg !== 'string' || response.jpeg.length > 1_100_000) return null
        bytes = Buffer.from(response.jpeg, 'base64')
      }
      if (!bytes || !validImage(bytes)) return null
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
