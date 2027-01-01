import { createHash, randomUUID } from 'crypto'
import { CATALOG_PREFIX } from './catalog-protocol'
import { MAX_TRANSCRIPT, parseTiming, validTiming, type Transcript } from './soniox-lyrics'
import { basename, extname } from 'path'
import { shell } from 'electron'
import { trustedCoverUrl } from '../shared/cover-url'
import { readResearch } from '../shared/song-research'
import { survivingQueuePositions } from '../shared/queue-positions'
import { KIND_CLUES } from '../shared/ipc'
import { MANUAL_COVER, hasIdentification, libraryCover, rowToTrack } from './track-summary'
export { rowToTrack, trackPlaybackUrl } from './track-summary'
import type { LibraryDatabase } from './library-db'
import {
  canRestoreLocalTrackFile,
  sameLocalTrackFile,
  validateLocalTrackFile,
  validateLocalTrackFileSync,
  verifyMissingLocalTrack
} from './local-track-file'
import type {
  AudioProblem,
  AudioReason,
  BaiduImportResult,
  CloudDeleteFile,
  CloudFileRow,
  CloudEntry,
  CloudSourceId,
  ExportedTrackRef,
  LibraryExportData,
  LibraryImportResult,
  PlaybackQueueState,
  PlaylistMetadataInput,
  PlaylistSummary,
  PlaylistUpdateInput,
  RepeatMode,
  SongInfoTask,
  SongInfoTaskStatus,
  SongResearch,
  SyncTrackDetail,
  Track,
  TrackDetail,
  TrackEditInput,
  TrackKind,
  TrackKindFilter,
  KindEvidence,
  EnrichmentStatus,
  MetadataSource,
  TrackIdentification,
  TracksPage
} from '../shared/ipc'

export interface TrackRow {
  id: string
  source_id: string
  remote_id: string | null
  path: string
  title: string
  artist: string | null
  duration_sec: number | null
  size: number
  modified_at: number
  md5: string | null
  is_deleted: number
  album: string | null
  cover_url: string | null
  mb_recording_id: string | null
  mb_release_id: string | null
  mb_artist_id: string | null
  mb_score: number | null
  mb_identified_at: number | null
  ai_identified_at: number | null
  manual_song_fields: number
  manual_lyrics: string | null
  track_kind: TrackKind
  detected_kind: TrackKind
  kind_source: KindEvidence | null
  sample_count: number
  cover_key: string | null
  mirror_id?: string | null
  mirror_revision?: number | null
  web_revision?: number | null
  shared_info?: string | null
  mirrored_values?: string | null
  updated_at?: number
  search_aliases?: string | null
  enriched_source: MetadataSource | null
  metadata_url: string | null
  checked_at: number | null
  local_lyrics: string | null
  soniox_json?: string | null
  name_confirmed_at?: number | null
  actual_duration: number | null
  audio_issue: AudioProblem | null
  issue_reason?: AudioReason | null
  longer_duration?: number | null
  longer_web_id?: string | null
  decode_errors?: number | null
  first_error_sec?: number | null
  missing_file: number | null
  is_alias: number | null
  alternate_id?: string | null
  classification?: TrackDetail['kindNote']
  header_duration?: number | null
}

export interface EnrichmentResult {
  title?: string
  artist?: string
  album?: string
  coverUrl?: string
  coverKey?: string
  unavailableCoverUrl?: string
  contentMd5?: string
  lyrics?: string
  durationSec?: number
  audioIssue?: AudioProblem
  searchAliases?: string
  hasDraft?: boolean
  kind: TrackKind
  kindSource?: Exclude<KindEvidence, 'manual'>
  sampleCount: number
  source?: MetadataSource
  url?: string
  retry?: boolean
  evidence?: Record<string, unknown>
}

export type EnrichmentTarget = Pick<TrackDetail, 'id' | 'path' | 'size' | 'modifiedAt' | 'durationSec' |
  'title' | 'artist' | 'album' | 'coverUrl' | 'mbRecordingId' | 'identifiedAt'>

export type TranscriptionTarget = Pick<TrackDetail, 'id' | 'path' | 'size' | 'modifiedAt' | 'md5' | 'durationSec'>

export interface MetadataTarget {
  id: string
  path: string
  size: number
  modifiedAt: number
  remoteId: string | null
  md5: string | null
  listedMd5?: string | null
  equivalentContent?: string | null
  mirrorId: string | null
  mirroredContent?: string | null
  revision: number
}

export interface WebMetadata extends EnrichmentResult {
  webId: string
  revision: number
}

/** tracks 表的完整列清单（带别名/前缀的查询单独写）。 */
const TRACK_COLUMNS = `id, source_id, remote_id, path, title, artist, duration_sec, size,
             modified_at, md5, is_deleted, album, cover_url, mb_recording_id, mb_release_id,
             mb_artist_id, mb_score, mb_identified_at, ai_identified_at, manual_song_fields,
             track_kind, detected_kind, kind_source, sample_count, cover_key, enriched_source, metadata_url, checked_at, actual_duration, audio_issue, missing_file, is_alias, mirror_id`

/** JOIN 场景下的同列清单（带表前缀）。 */
const TRACK_COLUMNS_T = `t.id, t.source_id, t.remote_id, t.path, t.title, t.artist, t.duration_sec,
             t.size, t.modified_at, t.md5, t.is_deleted, t.album, t.cover_url, t.mb_recording_id,
             t.mb_release_id, t.mb_artist_id, t.mb_score, t.mb_identified_at, t.ai_identified_at, t.manual_song_fields,
             t.track_kind, t.detected_kind, t.kind_source, t.sample_count, t.cover_key, t.enriched_source, t.metadata_url, t.checked_at, t.actual_duration, t.audio_issue, t.missing_file, t.is_alias, t.mirror_id`

export interface LibraryRootRow {
  id: string
  source_id: string
  root_path: string
  playlist_id: string | null
  last_sync_at: number | null
  last_sync_status: string | null
}

export interface CloudUpsertResult {
  trackId: string
  status: 'added' | 'updated' | 'unchanged'
  previousPath: string | null
}

export interface RemovedTrackInfo {
  id: string
  title: string
  artist: string | null
  path: string
}

/**
 * 一次本地 upsert 的结果：`added` 为新插入、`restored` 为墓碑行重新出现、
 * `unchanged` 为已知活跃行仅刷新存在时间、`skipped` 为正在删除或文件不可恢复。
 */
export type LocalTrackWriteStatus = 'added' | 'restored' | 'unchanged' | 'skipped'

export interface LocalTrackWriteResult {
  track: Track
  status: LocalTrackWriteStatus
}

/** 一批本地 upsert 中真正发生变化的曲目（未变化的重复发现不计入）。 */
export interface LocalTracksBatchResult {
  added: Track[]
  restored: Track[]
}

export interface ScannedLocalFile {
  path: string
  size: number
  modifiedAt: number
  verifiedMd5?: string
}

/** 曲目列表排序：默认按标题；`newest` 按入库时间倒序（网页「所有歌曲」）。 */
export type TrackListOrder = 'title' | 'newest' | 'random'

// Explicit user edits take precedence over automatic metadata, including clears.
const MANUAL_TITLE = 1
const MANUAL_ARTIST = 2
const MANUAL_ALBUM = 4
const MAX_MANUAL_LYRICS = 16_000
const MAX_PLAYLIST_NAME = 200
const MAX_PLAYLIST_DESCRIPTION = 2000

function normalizePlaylistName(value: unknown): string {
  const trimmed = typeof value === 'string' ? value.trim() : ''
  if (!trimmed) throw new Error('歌单名称不能为空。')
  if (trimmed.length > MAX_PLAYLIST_NAME) {
    throw new Error(`歌单名称不能超过 ${MAX_PLAYLIST_NAME} 个字符。`)
  }
  return trimmed
}

/** 封面只接受受信任站点的 HTTPS 地址；null/空串清除，非法值直接拒绝（不静默写入）。 */
function normalizePlaylistCover(value: unknown): string | null {
  if (value === undefined || value === null) return null
  if (typeof value !== 'string') throw new Error('封面地址格式无效。')
  if (!value.trim()) return null
  const trusted = trustedCoverUrl(value)
  if (!trusted) throw new Error('封面地址不受信任，仅支持受信任站点的 HTTPS 地址。')
  return trusted
}

function normalizePlaylistDescription(value: unknown): string | null {
  if (value === undefined || value === null) return null
  if (typeof value !== 'string') throw new Error('歌单描述格式无效。')
  const trimmed = value.trim()
  if (!trimmed) return null
  if (trimmed.length > MAX_PLAYLIST_DESCRIPTION) {
    throw new Error(`歌单描述不能超过 ${MAX_PLAYLIST_DESCRIPTION} 个字符。`)
  }
  return trimmed
}

export interface SongLyricsLine {
  original: string
  translated: string
}

export interface SongMeta {
  research?: SongResearch
  id: string
  path: string
  title: string
  artist?: string | null
  album?: string | null
  coverUrl?: string | null
  intro: string
  lyrics: string | SongLyricsLine[]
  lyricsBilingual: SongLyricsLine[]
  source: string
  model: string
  found: boolean
  reason?: string
  updatedAt: number
}

export interface SongMetaInput {
  research?: SongResearch
  path: string
  title: string
  artist?: string | null
  album?: string | null
  coverUrl?: string | null
  intro: string
  lyrics: string
  lyricsBilingual: SongLyricsLine[]
  source: string
  model: string
  found: boolean
  reason?: string
}

function reviewVersion(row: TrackRow, kind: 'names' | 'lyrics'): string | undefined {
  if (kind === 'names') {
    if (hasIdentification(row) || !row.artist?.trim() || !row.title.trim() || !row.size ||
        row.audio_issue === 'unplayable' || row.is_alias || row.missing_file) return
  } else if (row.manual_lyrics != null || !row.local_lyrics || !row.soniox_json) return
  return createHash('sha256').update(JSON.stringify([
    kind, row.id, row.source_id, row.path, row.remote_id, row.size, row.modified_at, row.md5,
    row.title, row.artist, ...(kind === 'lyrics' ? [row.local_lyrics, row.soniox_json] : [])
  ])).digest('hex')
}

export function rowToTrackDetail(row: TrackRow): TrackDetail {
  const soniox = parseTiming(row.soniox_json, row.manual_lyrics ?? row.local_lyrics)
  return {
    ...rowToTrack(row),
    path: row.path,
    size: row.size,
    ...(row.alternate_id ? { alternateTrackId: row.alternate_id } : {}),
    modifiedAt: row.modified_at,
    md5: row.md5,
    remoteId: row.remote_id,
    album: row.album ?? null,
    coverUrl: libraryCover(row),
    kindSource: row.kind_source ?? null,
    kindNote: row.classification ?? null,
    headerDurationSec: row.header_duration ?? null,
    audioReason: row.issue_reason ?? null,
    longerDurationSec: row.longer_duration ?? null,
    decodeErrors: row.decode_errors ?? null,
    firstErrorSec: row.first_error_sec ?? null,
    detectedKind: row.detected_kind ?? 'unknown',
    sampleCount: row.sample_count ?? 0,
    metadataUrl: row.mb_recording_id || row.ai_identified_at != null ? null : row.metadata_url ?? null,
    localLyrics: row.local_lyrics ?? null,
    ...(soniox ? { soniox } : {}),
    ...(soniox?.status === 'review' ? { lyricReviewVersion: reviewVersion(row, 'lyrics') } : {}),
    ...(!hasIdentification(row) ? { nameReviewVersion: reviewVersion(row, 'names') } : {}),
    mbRecordingId: row.mb_recording_id ?? null,
    mbReleaseId: row.mb_release_id ?? null,
    mbArtistId: row.mb_artist_id ?? null,
    mbScore: row.mb_score ?? null,
    identifiedAt: row.mb_identified_at ?? row.name_confirmed_at ?? row.ai_identified_at ?? (hasIdentification(row) ? row.checked_at : null),
    identificationSource: row.mb_recording_id ? 'musicbrainz' : row.name_confirmed_at ? 'confirmed'
      : row.ai_identified_at != null ? 'ai' : row.enriched_source ?? null,
    manualLyrics: row.manual_lyrics ?? null
  }
}

export interface PlayHistoryEntry {
  track: Track
  playedAt: number
}

interface SongMetaDbRow {
  id: string
  path: string
  title: string
  artist: string | null
  album: string | null
  cover_url: string | null
  intro: string
  lyrics: string
  lyrics_bilingual: string
  source: string
  model: string
  found: number
  reason: string | null
  updated_at: number
}

/** 任务摘要行：列表/详情读取用，不含 prompt/path/source/result_json 等大字段。 */
export interface SongInfoTaskSummaryRow {
  id: string
  track_id: string | null
  title: string
  artist: string | null
  model: string
  status: string
  started_at: number
  finished_at: number | null
  tool_call_count: number
  current_tool: string | null
  message: string | null
}

/** 完整任务行：仅重试记录读取用（含原始请求与结果快照）。 */
export interface SongInfoTaskRow extends SongInfoTaskSummaryRow {
  prompt: string
  path: string
  source: string
  result_json: string | null
}

export interface SongInfoTaskInput {
  trackId: string | null
  prompt: string
  path: string
  title: string
  artist: string | null
  source: string
  model: string
}

/** 摘要读取投影：不含 prompt/path/source/result_json，摘要不携带原始请求与结果。 */
const SONG_INFO_TASK_SUMMARY_COLUMNS =
  'id, track_id, title, artist, model, status, started_at, finished_at, tool_call_count, current_tool, message'
const SONG_INFO_TASK_COLUMNS = `${SONG_INFO_TASK_SUMMARY_COLUMNS}, prompt, path, source, result_json`

function songInfoTaskFromRow(row: SongInfoTaskSummaryRow): SongInfoTask {
  return {
    id: row.id,
    trackId: row.track_id,
    title: row.title,
    artist: row.artist,
    model: row.model,
    status: row.status as SongInfoTaskStatus,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    toolCallCount: row.tool_call_count,
    currentTool: row.current_tool,
    message: row.message
  }
}

function songMetaFromRow(row: SongMetaDbRow): SongMeta {
  let lyricsBilingual: SongLyricsLine[] = []
  try {
    const parsed: unknown = JSON.parse(row.lyrics_bilingual)
    if (Array.isArray(parsed)) {
      lyricsBilingual = parsed.filter((line): line is SongLyricsLine =>
        !!line && typeof line === 'object' &&
        typeof (line as SongLyricsLine).original === 'string' &&
        typeof (line as SongLyricsLine).translated === 'string'
      )
    }
  } catch {
    // 损坏的歌词双语数据不影响回查其它字段
  }
  return {
    id: row.id,
    path: row.path,
    title: row.title,
    artist: row.artist,
    album: row.album,
    coverUrl: trustedCoverUrl(row.cover_url),
    intro: row.intro,
    lyrics: lyricsBilingual.length > 0 ? lyricsBilingual : row.lyrics,
    lyricsBilingual,
    source: row.source,
    model: row.model,
    found: row.found === 1,
    ...(row.reason ? { reason: row.reason } : {}),
    updatedAt: row.updated_at
  }
}

/** 识别结果字段校验：默认 ≤500 字符（与手动编辑一致），封面地址放宽到 2000；空值返回 null。 */
function cleanIdentificationText(value: unknown, maxLength = 500): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (!trimmed || trimmed.length > maxLength || trimmed.includes('\0')) return null
  return trimmed
}

function metadataLink(raw: unknown): string | null {
  if (typeof raw !== 'string' || raw.length > 900) return null
  try {
    const url = new URL(raw)
    if (url.protocol !== 'https:' || url.port || url.username || url.password) return null
    return ['musicbrainz.org', 'music.apple.com', 'www.deezer.com', 'music.163.com', 'open.spotify.com',
      'www.shazam.com', 'music.amazon.com', 'y.qq.com', 'www.discogs.com', 'www.allmusic.com', 'music-tw.line.me',
      'www.qobuz.com', 'music.douban.com', 'www.kugou.com', 'classical.music.apple.com', 'music.bugs.co.kr',
      'www.joox.com', 's.awa.fm', 'www.kkbox.com', 'streetvoice.com']
      .includes(url.hostname) ? url.href : null
  } catch { return null }
}

const CLUE_SEARCH = new Map<string, string>(Object.entries(KIND_CLUES).map(([key, word]) => [word, key]))
// Only the closed list of internal keys is interpolated. Search values are bound below.
const CLUE_COUNTS = Object.keys(KIND_CLUES)
  .map(key => `COUNT(*) FILTER (WHERE t.kind_clue = '${key}') AS "${key}"`).join(', ')

const VISIBLE_COVER = `(t.cover_url IS NOT NULL OR (t.cover_key IS NOT NULL AND (t.manual_song_fields & ${MANUAL_COVER}) = 0))`
// Successful legacy song lookups used to be absent from the manifest. Only
// those rows need to be re-exported when upgrading a previously paired library.
const WEB_REVISION = `max(t.checked_at, t.updated_at) + EXISTS (
  SELECT 1 FROM song_meta info WHERE info.path = t.path AND info.source = t.source_id AND info.found = 1)`
const SAVED_LYRICS = `length(COALESCE(t.manual_lyrics, t.local_lyrics, NULLIF(s.lyrics, ''), NULLIF(s.lyrics_bilingual, '[]'))) > 0`

const AUTO_LYRICS = "t.manual_lyrics IS NULL AND t.local_lyrics IS NOT NULL AND json_extract(t.evidence_json,'$.soniox.status') IN ('ready','review')"
const REVIEW_LYRICS = "t.manual_lyrics IS NULL AND t.local_lyrics IS NOT NULL AND json_extract(t.evidence_json,'$.soniox.status')='review'"
const UNCLEAR_LYRICS = "t.manual_lyrics IS NULL AND t.local_lyrics IS NULL AND json_extract(t.evidence_json,'$.soniox.status')='unclear'"

function searchText(text: string): string {
  return text.normalize('NFKD').toLowerCase().replace(/[\u0300-\u036f]/g, '')
    .replace(/[’‘]/g, "'").replace(/[–—]/g, '-').normalize('NFC')
}

// A legacy ID3 reader may have treated GBK or UTF-8 bytes as Latin-1. A possible
// decoding alone is not evidence: require an entire name or parenthesized alias
// in the incoming result, and corroborate it with the other identity field.
function decodedNameMatches(current: string | null, candidate?: string): boolean {
  if (!current || !candidate || current === candidate || current.length > 500 || candidate.length > 500) return false
  const raw = current.trim().normalize('NFC')
  if (!/[\x80-\xff]{2}/.test(raw) || /[^\x20-\xff]/.test(raw)) return false
  const names = candidate.normalize('NFKC').split(/[()[\]【】]/).map(name => name.trim())
  const bytes = Buffer.from(raw, 'latin1')
  for (const encoding of ['utf-8', 'gb18030']) {
    try {
      const decoded = new TextDecoder(encoding, { fatal: true }).decode(bytes).normalize('NFKC')
      if (/\p{Script=Han}/u.test(decoded) && names.includes(decoded)) return true
    } catch { /* Invalid byte stream or unsupported encoding. */ }
  }
  return false
}

function tagRepairs(row: TrackRow, next: { title?: string; artist?: string; album?: string }): number {
  if (row.mb_recording_id || !next.title || !row.artist || !next.artist) return 0
  const title = decodedNameMatches(row.title, next.title)
  const artist = decodedNameMatches(row.artist, next.artist)
  if (!title && searchText(row.title) !== searchText(next.title) ||
      !artist && searchText(row.artist) !== searchText(next.artist)) return 0
  // For a title track the search can give a translated alias only on the song.
  const titleTrack = title && row.album === row.title && !!next.album &&
    next.title.normalize('NFKC').split(/[([【]/, 1)[0].trim() === next.album.trim()
  const album = titleTrack || decodedNameMatches(row.album, next.album)
  return (title ? MANUAL_TITLE : 0) | (artist ? MANUAL_ARTIST : 0) | (album ? MANUAL_ALBUM : 0)
}

function trackSearchText(title: string, artist: string | null, album: string | null, path: string, aliases: string | null): string {
  return searchText([title, artist, album, basename(path, extname(path)), aliases].join(' '))
}

export class LibraryService {
  private lastSyncToken = Date.now()
  private readonly pendingLocalDeletes = new Set<string>()

  constructor(private readonly db: LibraryDatabase) {
    this.db.exec(`CREATE TABLE IF NOT EXISTS baidu_song_moves (
      track_id TEXT NOT NULL, remote_id TEXT NOT NULL, song_id TEXT NOT NULL,
      old_path TEXT NOT NULL, current_path TEXT NOT NULL, size INTEGER NOT NULL, modified_at INTEGER NOT NULL,
      PRIMARY KEY(track_id, song_id, old_path))`)
    this.db.exec(`CREATE TABLE IF NOT EXISTS local_track_delete_intents (track_id TEXT PRIMARY KEY, path TEXT NOT NULL, created_at INTEGER NOT NULL)`)
    this.db.exec(`CREATE TEMP TABLE IF NOT EXISTS local_file_issues (
      track_id TEXT PRIMARY KEY, missing_file INTEGER NOT NULL, alternate_id TEXT, is_alias INTEGER NOT NULL)`)
    this.db.exec(`CREATE TEMP VIEW IF NOT EXISTS library_tracks AS
      SELECT t.*, COALESCE(e.manual_kind, e.detected_kind, 'unknown') AS track_kind,
        e.detected_kind, CASE WHEN e.manual_kind IS NOT NULL THEN 'manual' ELSE e.kind_source END AS kind_source,
        CASE WHEN COALESCE(e.manual_kind, e.detected_kind) = 'unknown' AND e.checked_at IS NOT NULL
              AND t.size > 0 AND i.missing_file IS NOT 1
             THEN json_extract(e.evidence_json, '$.classification') END AS kind_clue,
        e.sample_count, e.mirror_id, e.mirror_revision, e.mirrored_values,
        CASE WHEN t.cover_url IS e.cached_cover_url THEN e.cover_key END AS cover_key,
        e.source AS enriched_source, e.source_url AS metadata_url, e.checked_at,
        e.local_lyrics, e.has_draft, e.retry, e.manual_kind, e.actual_duration, e.audio_issue, e.evidence_json,
        i.missing_file, i.alternate_id, i.is_alias,
        CASE WHEN t.updated_at <= e.checked_at AND t.manual_song_fields & 7 = 0 THEN e.search_text END AS search_text,
        CASE WHEN t.manual_song_fields & 7 = 0 THEN e.search_aliases END AS search_aliases
      FROM tracks t LEFT JOIN track_enrichment e
        ON e.track_id = t.id AND e.size = t.size AND e.modified_at = t.modified_at
      LEFT JOIN local_file_issues i ON i.track_id = t.id`)
    this.db.function('corner_search', { deterministic: true }, (title, artist, album, path, aliases) =>
      trackSearchText(String(title), String(artist ?? ''), String(album ?? ''), String(path), String(aliases ?? '')))
  }

  /** Ephemeral, rebuilt only after a complete Web scan. Never deletes or merges records. */
  updateLocalAvailability(seen: ReadonlySet<string>): void {
    const rows = this.db.prepare(`SELECT id, path, size, duration_sec FROM tracks
      WHERE source_id = 'local' AND is_deleted = 0`).all() as unknown as
      Array<Pick<TrackRow, 'id' | 'path' | 'size' | 'duration_sec'>>
    const stem = (path: string): string => basename(path, extname(path)).normalize('NFC').toLowerCase()
    const available = new Map<string, typeof rows>()
    const issues: typeof rows = []
    for (const row of rows) {
      if (!seen.has(row.path) || !row.size) { issues.push(row); continue }
      const name = stem(row.path)
      const matches = available.get(name) ?? []
      matches.push(row)
      available.set(name, matches)
    }
    runInTransaction(this.db, () => {
      this.db.exec('DELETE FROM local_file_issues')
      const record = this.db.prepare('INSERT INTO local_file_issues VALUES (?, ?, ?, ?)')
      for (const row of issues) {
        // In a flat collection a zero-byte placeholder needs a distinct name.
        // Only ignore the suffix on an actual empty row, and never infer a replacement on ambiguity.
        const key = row.size ? stem(row.path) : stem(row.path).replace(/\s*（空文件）$/, '')
        const matches = available.get(key)?.filter(m =>
          !row.duration_sec || !m.duration_sec || Math.abs(row.duration_sec - m.duration_sec) < 3)
        // APFS can resolve both NFC and NFD, yet enumerate a single spelling.
        // Never treat normalization alone as evidence that two paths are the same file.
        const alias = row.size && matches?.find(candidate => {
          if (row.path.normalize('NFC') !== candidate.path.normalize('NFC') || row.size !== candidate.size) return false
          try {
            const a = validateLocalTrackFileSync(row.path)
            const b = validateLocalTrackFileSync(candidate.path)
            return a.dev === b.dev && a.ino === b.ino
          } catch { return false }
        })
        const alternate = alias ? alias.id : matches?.length === 1 ? matches[0].id : null
        record.run(row.id, seen.has(row.path) || alias ? 0 : 1, alternate, alias ? 1 : 0)
      }
    })
  }

  localPathsWithFileName(name: string, limit: number): string[] {
    return (this.db.prepare(`SELECT path FROM tracks WHERE source_id = 'local' AND is_deleted = 0
      AND substr(path, -(length(?) + 1)) = '/' || ? LIMIT ?`).all(name, name, limit) as { path: string }[])
      .map(row => row.path)
  }

  countBaiduFileCandidates(name: string, size: number): number {
    const rows = this.db.prepare(`SELECT id FROM tracks WHERE source_id = 'baidu' AND is_deleted = 0
      AND size = ? AND substr(path, -(length(?) + 1)) = '/' || ? LIMIT 2`).all(size, name, name)
    return rows.length
  }

  recentBaiduIdentifications(limit: number): TrackDetail[] {
    return (this.db.prepare(`SELECT ${TRACK_COLUMNS}, manual_lyrics, local_lyrics FROM library_tracks WHERE source_id = 'baidu'
      AND is_deleted = 0 AND mb_recording_id IS NOT NULL ORDER BY mb_identified_at DESC, id LIMIT ?`).all(limit) as unknown as TrackRow[])
      .map(rowToTrackDetail)
  }

  createSyncToken(): number {
    this.lastSyncToken = Math.max(Date.now(), this.lastSyncToken + 1)
    return this.lastSyncToken
  }

  getTrackRow(id: string): TrackRow | null {
    const row = this.db.prepare(`
      SELECT ${TRACK_COLUMNS}, manual_lyrics, local_lyrics,
             COALESCE(alternate_id, CASE WHEN source_id = 'local' THEN (
               SELECT other.id FROM library_tracks other
               WHERE other.id = json_extract(t.evidence_json, '$.longerId') AND other.id != t.id
               AND other.source_id = 'local' AND other.is_deleted = 0 AND other.size > 0
               AND other.audio_issue IS NULL AND other.is_alias IS NOT 1 AND other.missing_file IS NOT 1
               AND other.md5 = json_extract(t.evidence_json, '$.longerMd5')
             ) END) AS alternate_id, updated_at,
             mirror_revision, mirrored_values, search_aliases,
             json_extract(evidence_json, '$.nameConfirmedAt') AS name_confirmed_at,
             CASE WHEN source_id='local' THEN ${WEB_REVISION} END AS web_revision,
             CASE WHEN mirror_id IS NOT NULL THEN json_extract(evidence_json, '$.sharedInfo') END AS shared_info,
             CASE WHEN manual_lyrics IS NULL THEN json_extract(evidence_json, '$.soniox')
                  ELSE json_extract(evidence_json, '$.manualTiming') END AS soniox_json,
             json_extract(evidence_json, '$.classification') AS classification,
             json_extract(evidence_json, '$.headerDuration') AS header_duration,
             json_extract(evidence_json, '$.issueReason') AS issue_reason,
             json_extract(evidence_json, '$.longerDuration') AS longer_duration,
             json_extract(evidence_json, '$.longerWebId') AS longer_web_id,
             json_extract(evidence_json, '$.decodeErrors') AS decode_errors,
             json_extract(evidence_json, '$.firstErrorSec') AS first_error_sec
      FROM library_tracks t
      WHERE id = ? AND is_deleted = 0
    `).get(id) as TrackRow | undefined
    return row ?? null
  }

  getTrackDetail(id: string): TrackDetail | null {
    const row = this.getTrackRow(id)
    if (row?.source_id === 'baidu' && row.longer_web_id && row.mirror_id) {
      const other = this.db.prepare(`SELECT id FROM library_tracks WHERE source_id = 'baidu'
        AND mirror_id = ? AND id != ? AND is_deleted = 0 AND audio_issue IS NULL ORDER BY id LIMIT 1`)
        .get(row.longer_web_id, id) as { id: string } | undefined
      if (other) row.alternate_id = other.id
    }
    return row ? rowToTrackDetail(row) : null
  }

  /**
   * 按路径精确匹配唯一活跃曲目（可选限定来源）：供 CLI 自由文本提示等场景定位曲目。
   * 完全相等、不模糊猜、不 upsert；无匹配或存在多个活跃匹配（跨来源同路径）均返回 null。
   */
  getTrackDetailByPath(path: string, sourceId?: string): TrackDetail | null {
    if (typeof path !== 'string' || !path) return null
    const params: string[] = [path]
    let where = 'path = ? AND is_deleted = 0'
    if (sourceId !== undefined) {
      if (!sourceId) return null
      where += ' AND source_id = ?'
      params.push(sourceId)
    }
    const rows = this.db.prepare(`
      SELECT ${TRACK_COLUMNS}, manual_lyrics, local_lyrics
      FROM library_tracks
      WHERE ${where}
      LIMIT 2
    `).all(...params) as unknown as TrackRow[]
    return rows.length === 1 ? rowToTrackDetail(rows[0]) : null
  }

  /** 缺时长（NULL 或非正值）的本地活跃曲目 id（供扫描后后台补缺；云来源不含在内）。 */
  listLocalTrackIdsMissingDuration(): string[] {
    const rows = this.db.prepare(`
      SELECT id FROM tracks
      WHERE source_id = 'local' AND is_deleted = 0 AND (duration_sec IS NULL OR duration_sec <= 0)
      ORDER BY created_at ASC, id ASC
    `).all() as Array<{ id: string }>
    return rows.map(row => row.id)
  }

  /**
   * 仅在仍缺时长（NULL 或非正值，与网页触发条件一致）时写入本地活跃行的 duration_sec
   * （ffprobe 原始秒数，REAL 含小数）：后台探测与并发写入安全，
   * 不覆盖已知有效值、不写已删除行、不触碰其它字段（含 updated_at）。返回是否实际写入。
   */
  setLocalTrackDurationIfMissing(trackId: string, durationSec: number): boolean {
    if (!Number.isFinite(durationSec) || durationSec <= 0) return false
    const info = this.db.prepare(`
      UPDATE tracks SET duration_sec = ?
      WHERE id = ? AND source_id = 'local' AND is_deleted = 0
        AND (duration_sec IS NULL OR duration_sec <= 0)
    `).run(durationSec, trackId)
    return Number(info.changes) > 0
  }

  resolveMedia(id: string): { kind: 'local' | 'baidu' | 'webdav'; path: string } | null {
    const row = this.getTrackRow(id)
    if (!row) return null
    if (row.source_id === 'local') return { kind: 'local', path: row.path }
    if (row.source_id === 'baidu') return { kind: 'baidu', path: row.path }
    if (row.source_id === 'quark') return { kind: 'webdav', path: row.path }
    return null
  }

  listTracksPage(
    sourceId: string,
    offset: number,
    limit: number,
    search = '',
    identified: 'all' | 'identified' | 'unidentified' = 'all',
    order: TrackListOrder = 'title',
    kind: TrackKindFilter = 'all'
  ): TracksPage {
    const trimmed = search.trim()
    const params: Array<string | number> = []
    let where = 'is_deleted = 0'
    if (sourceId === 'cloud') {
      where += " AND source_id IN ('baidu','quark') AND remote_id IS NOT NULL"
    } else if (sourceId !== 'all') {
      where = 'source_id = ? AND is_deleted = 0'
      params.push(sourceId)
    }
    const tokens = searchText(trimmed).split(/\s+/).filter(Boolean).slice(0, 12)
    where += tokens.includes('重复路径') ? ' AND is_alias = 1' : ' AND is_alias IS NOT 1'
    for (const token of tokens) {
      if (token === '重复路径') continue
      if (token === '空文件') { where += " AND source_id = 'local' AND size = 0 AND missing_file IS NOT 1"; continue }
      if (token === '失效路径') { where += ' AND missing_file = 1'; continue }
      if (token === '问题音频') { where += " AND (audio_issue IS NOT NULL OR missing_file = 1 OR (source_id = 'local' AND size = 0))"; continue }
      if (['音频片段', '不完整', '疑似试听', '试听版', '解码异常'].includes(token)) where += ' AND missing_file IS NOT 1'
      if (token === '音频片段' || token === '不完整') { where += " AND audio_issue = 'shortened'"; continue }
      if (token === '疑似试听' || token === '试听版') { where += " AND audio_issue = 'preview'"; continue }
      if (token === '解码异常') { where += " AND audio_issue = 'damaged'"; continue }
      if (token === '无法播放') { where += " AND (audio_issue = 'unplayable' OR missing_file = 1 OR (source_id = 'local' AND size = 0))"; continue }
      if (token === '缺歌手') { where += " AND COALESCE(trim(artist),'') = ''"; continue }
      if (token === '缺专辑') { where += " AND COALESCE(trim(album),'') = ''"; continue }
      if (token === '缺封面') { where += ' AND NOT ' + VISIBLE_COVER; continue }
      if (['歌词草稿', '有歌词', '缺歌词', '转录歌词', '歌词待校对', '歌词未听清'].includes(token)) {
        const missing = 'NOT COALESCE((' + SAVED_LYRICS + '), 0)'
        const conditions: Record<string, string> = {
          '有歌词': SAVED_LYRICS,
          '缺歌词': "t.track_kind = 'song' AND " + missing,
          '歌词草稿': 't.has_draft = 1 AND ' + missing,
          '转录歌词': AUTO_LYRICS,
          '歌词待校对': REVIEW_LYRICS,
          '歌词未听清': UNCLEAR_LYRICS
        }
        where += ` AND id IN (SELECT t.id FROM library_tracks t LEFT JOIN song_meta s
          ON t.path = s.path AND s.source = t.source_id AND s.found = 1
          WHERE ${conditions[token]})`
        continue
      }
      const clue = CLUE_SEARCH.get(token)
      if (clue) {
        where += ' AND kind_clue = ?'
        params.push(clue)
        continue
      }
      if (token === '纯音乐' || token === '待判断' || token === '歌曲') {
        where += ' AND track_kind = ?'
        params.push(token === '纯音乐' ? 'instrumental' : token === '歌曲' ? 'song' : 'unknown')
        continue
      }
      where += ' AND instr(COALESCE(search_text, corner_search(title, artist, album, path, search_aliases)), ?) > 0'
      params.push(token)
    }
    const recognized = "(mb_recording_id IS NOT NULL OR ai_identified_at IS NOT NULL OR COALESCE(enriched_source, 'tags') != 'tags')"
    if (identified === 'identified') where += ' AND ' + recognized
    else if (identified === 'unidentified') where += ' AND NOT ' + recognized
    if (kind !== 'all') {
      where += ' AND track_kind = ?'
      params.push(kind)
    }
    if (order === 'random') where += " AND audio_issue IS NOT 'unplayable' AND missing_file IS NOT 1 AND NOT (source_id = 'local' AND size = 0) AND substr(title, 1, 2) != '._'"

    const totalRow = this.db.prepare(
      `SELECT COUNT(*) AS count FROM library_tracks t WHERE ${where}`
    ).get(...params) as { count: number }

    // created_at 为入库时间：恢复的墓碑行保留原值，所以不会因为文件被恢复而跳到最前。
    // 同一毫秒批量入库的行按 path、再按 id 排序，避免翻页时抖动。
    const orderBy = order === 'random' ? 'RANDOM()' : order === 'newest'
      ? 'created_at DESC, path COLLATE NOCASE ASC, id ASC'
      : 'title COLLATE NOCASE ASC, id ASC'
    params.push(limit, offset)
    const rows = this.db.prepare(`
      SELECT ${TRACK_COLUMNS}
      FROM library_tracks t
      WHERE ${where}
      ORDER BY ${orderBy}
      LIMIT ? OFFSET ?
    `).all(...params) as unknown as TrackRow[]

    return {
      tracks: rows.map(rowToTrack),
      total: Number(totalRow.count),
      offset,
      limit
    }
  }

  listAllTracks(sourceId: string): Track[] {
    const params: string[] = []
    let where = 'is_deleted = 0'
    if (sourceId !== 'all') {
      where = 'source_id = ? AND is_deleted = 0'
      params.push(sourceId)
    }
    const rows = this.db.prepare(`
      SELECT ${TRACK_COLUMNS}
      FROM library_tracks
      WHERE ${where}
      ORDER BY title COLLATE NOCASE ASC
    `).all(...params) as unknown as TrackRow[]
    return rows.map(rowToTrack)
  }

  /** Previous versions are hints only. The transaction rechecks the actual row. */
  localScanVersions(): Map<string, { size: number; modifiedAt: number }> {
    const rows = this.db.prepare(`SELECT path, size, modified_at AS modifiedAt FROM tracks
      WHERE source_id = 'local' AND size > 0 AND length(md5) = 32`).all() as unknown as ScannedLocalFile[]
    return new Map(rows.map(row => [row.path, row]))
  }

  upsertLocalTracksBatch(files: ScannedLocalFile[]): LocalTracksBatchResult {
    const result: LocalTracksBatchResult = { added: [], restored: [] }
    runInTransaction(this.db, () => {
      for (const file of files) {
        const { track, status } = this.writeLocalTrack(file.path, file)
        if (status === 'added') result.added.push(track)
        else if (status === 'restored') result.restored.push(track)
      }
    })
    return result
  }

  upsertLocalTrack(filePath: string): Track {
    return this.writeLocalTrack(filePath).track
  }

  private writeLocalTrack(filePath: string, file?: ScannedLocalFile): LocalTrackWriteResult {
    const now = Date.now()
    const title = basename(filePath, extname(filePath))
    const existing = this.db.prepare(`
      SELECT ${TRACK_COLUMNS}
      FROM library_tracks WHERE source_id = 'local' AND path = ? LIMIT 1
    `).get(filePath) as TrackRow | undefined

    if (existing) {
      // User-edited title/artist belong to
      // the library row, not the filename, and must survive every later scan.
      // A completed delete leaves a persistent tombstone: stale scan batches
      // cannot revive it unless the real file has actually been restored.
      const deleting = this.db.prepare('SELECT 1 FROM local_track_delete_intents WHERE track_id = ?').get(existing.id)
      const canUpsert = !deleting && !this.pendingLocalDeletes.has(filePath) &&
        (existing.is_deleted === 0 || canRestoreLocalTrackFile(filePath))
      if (!canUpsert) return { track: rowToTrack(existing), status: 'skipped' }
      // Web 扫描复用已校验的文件大小和修改时间，跳过未变化行。桌面导入沿用原有刷新逻辑。
      if (file && file.size === existing.size && file.modifiedAt === existing.modified_at && existing.is_deleted === 0) {
        return { track: rowToTrack(existing), status: 'unchanged' }
      }
      // Restoring the exact same bytes may give a file a new timestamp. Move both
      // sides of the version join together, keeping annotations and paid lyrics.
      if (file?.verifiedMd5 && file.size === existing.size && file.verifiedMd5 === existing.md5 &&
          file.modifiedAt !== existing.modified_at) {
        this.db.prepare(`UPDATE track_enrichment SET modified_at = ?, has_draft = 0
          WHERE track_id = ? AND size = ? AND modified_at = ?`)
          .run(file.modifiedAt, existing.id, existing.size, existing.modified_at)
        this.db.prepare('UPDATE tracks SET updated_at = ?, is_deleted = 0, modified_at = ? WHERE id = ?')
          .run(now, file.modifiedAt, existing.id)
        return { track: rowToTrack(this.getTrackRow(existing.id)!), status: existing.is_deleted ? 'restored' : 'unchanged' }
      }
      // A replacement at the same path must not inherit automatic fields from the
      // old audio. Restore the pre-analysis values and keep independent user edits.
      if (file && (file.size !== existing.size || file.modifiedAt !== existing.modified_at)) {
        // A purchased recording may replace a deleted preview under its original
        // name. Keep the row's creation date, and date the new file separately.
        // Carry the clip length across incomplete copies until analysis finishes.
        const clip = this.db.prepare(`
          SELECT manual_kind, CASE
            WHEN audio_issue IN ('preview','shortened') THEN COALESCE(actual_duration, ?)
            WHEN checked_at IS NULL OR audio_issue IS NOT NULL THEN json_extract(evidence_json, '$.clipReplacement.seconds')
          END AS seconds FROM track_enrichment WHERE track_id = ? AND size = ? AND modified_at = ?
        `).get(existing.duration_sec, existing.id, existing.size, existing.modified_at) as
          { manual_kind: TrackKind | null; seconds: number | null } | undefined
        this.invalidateFileAnalysis(existing.id)
        // Duration also belongs to the previous bytes, even for two full-length versions.
        this.db.prepare('UPDATE tracks SET duration_sec = NULL WHERE id = ?').run(existing.id)
        if (clip?.seconds && clip.seconds > 0) {
          this.db.prepare(`INSERT INTO track_enrichment
            (track_id, size, modified_at, manual_kind, evidence_json) VALUES (?, ?, ?, ?, ?)`)
            .run(existing.id, file.size, file.modifiedAt, clip.manual_kind,
              JSON.stringify({ clipReplacement: { at: now, seconds: clip.seconds } }))
        }
      }
      this.db.prepare(`
        UPDATE tracks SET updated_at = ?, is_deleted = 0, size = ?, modified_at = ?, md5 = NULL WHERE id = ?
      `).run(now, file?.size ?? existing.size, file?.modifiedAt ?? existing.modified_at, existing.id)
      return {
        track: rowToTrack(this.getTrackRow(existing.id) ?? existing),
        status: existing.is_deleted === 0 ? 'unchanged' : 'restored'
      }
    }

    const id = randomUUID()
    this.db.prepare(`
      INSERT INTO tracks (
        id, source_id, remote_id, path, title, artist, duration_sec, size,
        modified_at, md5, is_deleted, last_seen_sync, created_at, updated_at
      ) VALUES (?, 'local', NULL, ?, ?, NULL, NULL, ?, ?, NULL, 0, NULL, ?, ?)
    `).run(id, filePath, title, file?.size ?? 0, file?.modifiedAt ?? now, now, now)
    const row = this.getTrackRow(id)
    if (!row) throw new Error('无法保存本地曲目。')
    return { track: rowToTrack(row), status: 'added' }
  }

  /**
   * 保存 MusicBrainz 识别结果：标题/艺术家（缺省时保留原值）、专辑、封面地址、
   * recording/release/artist id 与搜索分数，并打上识别时间。
   * 只改音乐库记录，不写音频文件标签。
   */
  applyIdentification(id: string, input: TrackIdentification): TrackDetail {
    const row = this.getTrackRow(id)
    if (!row) throw new Error('曲目不存在或已被删除。')
    if (row.source_id === 'local' && this.pendingLocalDeletes.has(row.path)) {
      throw new Error('该曲目正在移入废纸篓，不能同时保存识别结果。')
    }
    const recordingId = (input.recordingId ?? '').trim()
    if (!recordingId) throw new Error('缺少 MusicBrainz 录音 id。')

    const isManual = (mask: number): boolean => Boolean(row.manual_song_fields & mask)
    const title = isManual(MANUAL_TITLE) ? row.title : cleanIdentificationText(input.title) ?? row.title
    const artist = isManual(MANUAL_ARTIST) ? row.artist : cleanIdentificationText(input.artist) ?? row.artist
    const album = isManual(MANUAL_ALBUM) ? row.album : cleanIdentificationText(input.album) ?? row.album
    const coverUrl = isManual(MANUAL_COVER) ? row.cover_url : trustedCoverUrl(input.coverUrl) ?? row.cover_url
    const releaseId = cleanIdentificationText(input.releaseId)
    const artistId = cleanIdentificationText(input.artistId)
    const score = Number.isFinite(input.score) ? Math.round(Number(input.score)) : null

    const result = this.db.prepare(`
      UPDATE tracks
      SET title = ?, artist = ?, album = ?, cover_url = ?,
          mb_recording_id = ?, mb_release_id = ?, mb_artist_id = ?, mb_score = ?,
          mb_identified_at = ?, updated_at = ?
      WHERE id = ? AND is_deleted = 0
    `).run(title, artist, album, coverUrl, recordingId, releaseId, artistId, score,
      Date.now(), Date.now(), id)
    if (Number(result.changes) !== 1) throw new Error('曲目不存在或已被删除。')
    const updated = this.getTrackDetail(id)
    if (!updated) throw new Error('无法读取更新后的曲目。')
    return updated
  }

  async editTrack(id: string, input: TrackEditInput, validateWebFile = false): Promise<TrackDetail> {
    function field(value: unknown, label: string, max: number): string | null {
      if (value !== null && typeof value !== 'string') throw new Error(`${label}必须是字符串或空值。`)
      const text = value?.trim() || null
      if (text && (text.length > max || text.includes('\0'))) {
        throw new Error(`${label}不能超过 ${max} 个字符，也不能包含空字符。`)
      }
      return text
    }
    if (!input || typeof input !== 'object' || !('title' in input) || !('artist' in input)) {
      throw new Error('必须提供标题和艺术家。')
    }
    const title = field(input.title, '标题', 500)
    if (!title) throw new Error('标题不能为空。')
    const artist = field(input.artist, '艺术家', 500)
    const album = input.album === undefined ? undefined : field(input.album, '专辑', 500)
    const coverInput = input.coverUrl === undefined ? undefined : field(input.coverUrl, '封面地址', 2000)
    const coverUrl = trustedCoverUrl(coverInput)
    if (coverInput && !coverUrl) throw new Error('封面地址须为受支持站点的 HTTPS 图片链接。')
    let lyrics = input.lyrics === undefined ? undefined : field(input.lyrics, '歌词', MAX_MANUAL_LYRICS) ?? ''
    if (input.kind !== undefined && input.kind !== null && !['song', 'instrumental', 'unknown'].includes(input.kind)) {
      throw new Error('音乐类型无效。')
    }
    const before = this.getTrackRow(id)
    if (!before || (validateWebFile && before.source_id !== 'local')) throw new Error('曲目不存在或已被删除。')
    const checkedFile = validateWebFile ? await validateLocalTrackFile(before.path, false) : null
    const row = this.getTrackRow(id)
    if (!row) throw new Error('曲目不存在或已被删除。')
    if (this.pendingLocalDeletes.has(row.path)) throw new Error('该曲目正在移入废纸篓，不能同时编辑。')
    const confirming = input.confirmLyricReview !== undefined
    const confirmNames = input.confirmNames !== undefined
    if ((confirming || confirmNames) && checkedFile &&
        (before.path !== row.path || checkedFile.size !== row.size || Math.trunc(checkedFile.mtimeMs) !== row.modified_at)) {
      throw new Error('音频文件已更换，请重新打开歌曲核对。')
    }
    if (confirmNames && (input.confirmNames !== reviewVersion(row, 'names') || title !== row.title ||
        artist !== row.artist || confirming || lyrics !== undefined || album !== undefined ||
        coverInput !== undefined || input.kind !== undefined)) {
      throw new Error('曲名或歌手已更新，请重新打开歌曲核对。')
    }
    if (confirming) {
      if (input.confirmLyricReview !== reviewVersion(row, 'lyrics') || !row.local_lyrics ||
          parseTiming(row.soniox_json, row.local_lyrics)?.status !== 'review') {
        throw new Error('音频或歌词已更新，请重新打开歌曲核对。')
      }
      if (lyrics === '') throw new Error('不能确认空白歌词。')
      // Promote the exact stored text. Avoid resending or truncating a long transcript.
      lyrics ??= row.local_lyrics
    }
    const nextCover = coverInput === undefined ? row.cover_url : coverUrl
    const nextAlbum = album === undefined ? row.album : album
    const edited = (confirmNames || title !== before.title ? MANUAL_TITLE : 0) |
      (confirmNames || artist !== before.artist ? MANUAL_ARTIST : 0) |
      (album !== undefined && album !== before.album ? MANUAL_ALBUM : 0) |
      (coverInput !== undefined && (nextCover !== before.cover_url || !!before.cover_key) ? MANUAL_COVER : 0)
    runInTransaction(this.db, () => {
      if (confirmNames || confirming) {
        const current = this.getTrackRow(id)
        if (!current || (input.confirmNames ?? input.confirmLyricReview) !== reviewVersion(current, confirmNames ? 'names' : 'lyrics')) {
          throw new Error('资料有更新，请重新打开歌曲核对。')
        }
      }
      if (confirmNames) {
        // This is a user-confirmed library entry. It has no external provider ID.
        this.removeStaleEvidence(row)
        this.db.prepare(`INSERT INTO track_enrichment(track_id, size, modified_at, source, evidence_json)
          VALUES(?, ?, ?, 'catalog', json_object('nameConfirmedAt', ?)) ON CONFLICT(track_id) DO UPDATE SET
            source='catalog', evidence_json=json_set(evidence_json, '$.nameConfirmedAt', json_extract(excluded.evidence_json, '$.nameConfirmedAt'))`)
          .run(id, row.size, row.modified_at, Date.now())
      }
      this.db.prepare(`
        UPDATE tracks SET title = ?, artist = ?, album = ?, cover_url = ?, manual_lyrics = ?,
            manual_song_fields = manual_song_fields | ?, updated_at = ?
        WHERE id = ? AND is_deleted = 0
      `).run(title === before.title ? row.title : title, artist === before.artist ? row.artist : artist,
        album === before.album ? row.album : nextAlbum,
        coverInput !== undefined && nextCover === before.cover_url ? row.cover_url : nextCover,
        lyrics === undefined ? row.manual_lyrics : lyrics, edited, Date.now(), id)
      if (lyrics !== undefined) {
        const keepTiming = input.keepLyricTiming === true || (confirming && input.lyrics === undefined)
        const timing = keepTiming && lyrics ? parseTiming(row.soniox_json, lyrics) : undefined
        if (confirming && keepTiming && !timing) throw new Error('行数与原时间轴不一致，请检查后再保存。')
        if (timing && timing.status !== 'unclear') {
          const corrected = { ...timing, status: 'ready', corrected: true, confidence: null }
          this.db.prepare(`UPDATE track_enrichment SET evidence_json = json_set(evidence_json, '$.manualTiming', json(?))
            WHERE track_id=? AND size=? AND modified_at=?`).run(JSON.stringify(corrected), id, row.size, row.modified_at)
        } else {
          this.db.prepare("UPDATE track_enrichment SET evidence_json=json_remove(evidence_json,'$.manualTiming') WHERE track_id=?").run(id)
        }
      }
      if (input.kind !== undefined) {
        this.removeStaleEvidence(row)
        this.db.prepare(`INSERT INTO track_enrichment (track_id, size, modified_at, manual_kind)
          VALUES (?, ?, ?, ?) ON CONFLICT(track_id) DO UPDATE SET manual_kind = excluded.manual_kind`)
          .run(id, row.size, row.modified_at, input.kind)
      }
    })
    return this.getTrackDetail(id)!
  }

  private removeStaleEvidence(row: TrackRow): void {
    this.db.prepare('DELETE FROM track_enrichment WHERE track_id = ? AND (size != ? OR modified_at != ?)')
      .run(row.id, row.size, row.modified_at)
  }

  rememberLyricDraft(id: string, size: number, modifiedAt: number): void {
    const row = this.getTrackRow(id)
    if (!row || row.source_id !== 'local' || row.size !== size || row.modified_at !== modifiedAt) return
    runInTransaction(this.db, () => {
      this.removeStaleEvidence(row)
      this.db.prepare(`INSERT INTO track_enrichment (track_id, size, modified_at, has_draft)
        VALUES (?, ?, ?, 1) ON CONFLICT(track_id) DO UPDATE SET has_draft = 1`).run(id, size, modifiedAt)
    })
  }

  /** Only checked songs with no saved lyrics are candidates. A manual clear is an override. */
  transcriptionTargets(after: number, id?: string): TranscriptionTarget[] {
    return this.db.prepare(`SELECT t.id, t.path, t.size, t.modified_at AS modifiedAt, t.md5,
      COALESCE(t.actual_duration, t.duration_sec) AS durationSec FROM library_tracks t
      LEFT JOIN song_meta s ON t.path=s.path AND s.source='local' AND s.found=1
      WHERE t.source_id='local' AND t.is_deleted=0 AND t.size>0 AND t.track_kind='song'
      AND t.checked_at IS NOT NULL AND t.manual_lyrics IS NULL AND t.audio_issue IS NULL
      AND t.is_alias IS NOT 1 AND t.missing_file IS NOT 1 AND NOT COALESCE((${SAVED_LYRICS}),0)
      AND json_extract(t.evidence_json,'$.soniox') IS NULL
      AND (t.created_at >= ? OR (
        json_extract(t.evidence_json, '$.clipReplacement.at') >= ?
        AND json_extract(t.evidence_json, '$.decoded') = 1
        AND COALESCE(t.actual_duration, t.duration_sec) > json_extract(t.evidence_json, '$.clipReplacement.seconds') + 3
      )) ${id === undefined ? '' : 'AND t.id = ?'}
      ORDER BY t.created_at, t.id`).all(after, after, ...(id === undefined ? [] : [id])) as unknown as TranscriptionTarget[]
  }

  /** Recheck the precise file version, overrides and competing lyrics in the commit transaction. */
  applyTranscription(target: TranscriptionTarget, result: Transcript): boolean {
    if (!validTiming(result.info, result.text)) return false
    return runInTransaction(this.db, () => {
      const current = this.transcriptionTargets(0, target.id)[0]
      if (!current || current.path !== target.path || current.md5 !== target.md5 ||
        current.size !== target.size || current.modifiedAt !== target.modifiedAt) return false
      const updated = this.db.prepare(`UPDATE track_enrichment SET
          local_lyrics = ?, evidence_json = json_set(COALESCE(evidence_json, '{}'), '$.soniox', json(?))
        WHERE track_id=? AND size=? AND modified_at=?`).run(result.text || null,
          JSON.stringify(result.info), current.id, current.size, current.modifiedAt)
      if (updated.changes !== 1) return false
      // Trigger the normal Web → Desktop metadata refresh without changing the identification date.
      this.db.prepare('UPDATE tracks SET updated_at = MAX(updated_at + 1, ?) WHERE id=?').run(Date.now(), current.id)
      return true
    })
  }

  enrichmentCounts(scope: 'local' | 'all' = 'local'): EnrichmentStatus['counts'] {
    return this.db.prepare(`SELECT
      COUNT(*) FILTER (WHERE t.track_kind = 'song') AS song,
      COUNT(*) FILTER (WHERE t.track_kind = 'instrumental') AS instrumental,
      COUNT(*) FILTER (WHERE t.track_kind = 'unknown') AS unknown,
      ${CLUE_COUNTS},
      COUNT(*) FILTER (WHERE t.checked_at IS NOT NULL AND t.missing_file IS NOT 1 AND t.size > 0) AS checked,
      COUNT(*) FILTER (WHERE t.source_id = 'local' AND t.size = 0 AND t.missing_file IS NOT 1) AS empty,
      COUNT(*) FILTER (WHERE t.missing_file = 1) AS missing,
      (SELECT COUNT(*) FROM local_file_issues i JOIN tracks a ON a.id = i.track_id WHERE i.is_alias = 1 AND a.is_deleted = 0) AS aliases,
      COUNT(*) FILTER (WHERE t.audio_issue IS NOT NULL OR (t.source_id = 'local' AND t.size = 0) OR t.missing_file = 1) AS problems,
      COUNT(*) FILTER (WHERE t.audio_issue = 'shortened' AND t.missing_file IS NOT 1) AS shortened,
      COUNT(*) FILTER (WHERE t.audio_issue = 'preview' AND t.missing_file IS NOT 1) AS preview,
      COUNT(*) FILTER (WHERE t.audio_issue = 'damaged' AND t.missing_file IS NOT 1) AS damaged,
      COUNT(*) FILTER (WHERE t.audio_issue = 'unplayable' OR (t.source_id = 'local' AND t.size = 0) OR t.missing_file = 1) AS unplayable,
      COUNT(*) FILTER (WHERE length(trim(t.artist)) > 0) AS artist,
      COUNT(*) FILTER (WHERE length(trim(t.album)) > 0) AS album,
      COUNT(*) FILTER (WHERE ${VISIBLE_COVER}) AS cover,
      COUNT(*) FILTER (WHERE ${SAVED_LYRICS}) AS lyrics,
      COUNT(*) FILTER (WHERE t.track_kind = 'song' AND NOT COALESCE((${SAVED_LYRICS}), 0)) AS missingLyrics,
      COUNT(*) FILTER (WHERE ${AUTO_LYRICS}) AS soniox,
      COUNT(*) FILTER (WHERE ${REVIEW_LYRICS}) AS reviewLyrics,
      COUNT(*) FILTER (WHERE ${UNCLEAR_LYRICS}) AS unclearLyrics,
      COUNT(*) FILTER (WHERE t.has_draft = 1 AND NOT COALESCE((${SAVED_LYRICS}), 0)) AS drafts
      FROM library_tracks t LEFT JOIN song_meta s ON t.path = s.path AND s.source = t.source_id AND s.found = 1
      WHERE t.is_deleted = 0 ${scope === 'local' ? "AND t.source_id = 'local'" : ''} AND t.is_alias IS NOT 1`).get() as unknown as EnrichmentStatus['counts']
  }

  enrichmentTargets(retry: boolean, newOnly = false): EnrichmentTarget[] {
    return this.db.prepare(`SELECT id, path, size, modified_at AS modifiedAt, duration_sec AS durationSec,
      title, artist, album, cover_url AS coverUrl, mb_recording_id AS mbRecordingId,
      COALESCE(mb_identified_at, ai_identified_at) AS identifiedAt
      FROM library_tracks WHERE source_id = 'local' AND is_deleted = 0 AND size > 0 AND missing_file IS NOT 1 AND is_alias IS NOT 1
      AND (checked_at IS NULL OR (? = 0 AND retry = 1) OR (? = 1 AND (track_kind = 'unknown'
        OR artist IS NULL OR album IS NULL OR (cover_url IS NULL AND cover_key IS NULL))))
      AND NOT EXISTS (SELECT 1 FROM local_track_delete_intents WHERE track_id = library_tracks.id)
      ORDER BY checked_at IS NOT NULL, created_at DESC, id ASC`).all(newOnly ? 1 : 0, retry ? 1 : 0) as unknown as EnrichmentTarget[]
  }

  /** Only the app owning this database reads these paths. They are not part of the wire protocol. */
  metadataTargets(side: 'web' | 'desktop'): MetadataTarget[] {
    const condition = side === 'web'
      ? "source_id = 'local' AND is_alias IS NOT 1 AND missing_file IS NOT 1 AND checked_at IS NOT NULL"
      : "source_id = 'baidu' AND remote_id IS NOT NULL"
    const revision = side === 'web' ? WEB_REVISION : 'coalesce(mirror_revision, 0)'
    return this.db.prepare(`SELECT id, path, size, modified_at AS modifiedAt, remote_id AS remoteId,
      md5, listed_md5 AS listedMd5, equivalent_content AS equivalentContent,
      mirror_id AS mirrorId, CASE WHEN mirror_id IS NOT NULL THEN json_extract(evidence_json, '$.mirroredContent') END AS mirroredContent,
      ${revision} AS revision FROM library_tracks t
      WHERE is_deleted = 0 AND size > 0 AND ${condition} ORDER BY id`).all() as unknown as MetadataTarget[]
  }

  metadataRevision(side: 'web' | 'desktop'): string {
    const row = this.db.prepare(`SELECT COUNT(*) AS n, MAX(updated_at) AS changed, MAX(checked_at) AS analyzed
      FROM library_tracks WHERE source_id = ? AND is_deleted = 0 AND size > 0
      AND missing_file IS NOT 1 AND is_alias IS NOT 1`).get(side === 'web' ? 'local' : 'baidu') as
      { n: number; changed: number | null; analyzed: number | null }
    return [row.n, row.changed ?? 0, row.analyzed ?? 0].join('-')
  }

  /** Attach a checksum only to the specific cloud object version that was inspected. */
  recordCloudDigest(target: MetadataTarget, digest: string, equivalentContent?: string): boolean {
    if (!/^[0-9a-f]{32}$/.test(digest) || (equivalentContent && !/^[0-9a-f]{64}$/.test(equivalentContent))) return false
    // Optional link to an independently verified identical audio stream with different tags.
    return this.db.prepare(`UPDATE tracks SET md5 = ?, equivalent_content = ?, updated_at = ?
      WHERE id = ? AND source_id = 'baidu' AND is_deleted = 0 AND remote_id = ?
      AND path = ? AND size = ? AND modified_at = ?`).run(digest, equivalentContent ?? null, Date.now(), target.id, target.remoteId,
      target.path, target.size, target.modifiedAt).changes === 1
  }

  /** A retired Web pair may borrow lyrics only. Check again after the network
   * read, including manual clears, known lyrics and a concurrent Baidu rescan. */
  needsPeerLyrics(t: MetadataTarget, id: string, revision: number): boolean {
    const row = this.db.prepare(`SELECT 1 FROM library_tracks
      WHERE id = ? AND source_id = 'baidu' AND is_deleted = 0 AND remote_id = ?
        AND path = ? AND size = ? AND modified_at = ? AND md5 = ? AND equivalent_content IS NULL
        AND mirror_id = ? AND json_extract(evidence_json, '$.mirroredContent') = ?
        AND manual_song_fields = 0 AND manual_lyrics IS NULL AND manual_kind IS NULL
        AND track_kind != 'instrumental' AND audio_issue IS NULL
        AND (local_lyrics IS NULL OR (json_extract(evidence_json, '$.lyricPeer.id') = ?
          AND json_extract(evidence_json, '$.lyricPeer.revision') < ?))`)
      .get(t.id, t.remoteId, t.path, t.size, t.modifiedAt, t.md5, t.mirrorId, t.mirroredContent ?? null, id, revision)
    if (!row) return false
    const saved = this.getSongMeta(t.id)
    return !saved?.found || !saved.lyrics.length && !saved.lyricsBilingual.length
  }

  applyPeerLyrics(t: MetadataTarget, peer: WebMetadata): boolean {
    const text = cleanIdentificationText(peer.lyrics, MAX_TRANSCRIPT)
    if (!text || peer.kind !== 'song' || peer.audioIssue) return false
    const timing = peer.evidence?.soniox
    if (timing != null && !validTiming(timing, text)) return false
    return runInTransaction(this.db, () => {
      if (!this.needsPeerLyrics(t, peer.webId, peer.revision)) return false
      const row = this.getTrackRow(t.id)
      const duration = row?.actual_duration ?? row?.duration_sec
      if (!row || duration && peer.durationSec && Math.abs(duration - peer.durationSec) > 1) return false
      return this.db.prepare(`UPDATE track_enrichment SET local_lyrics = ?,
        evidence_json = json_set(evidence_json, '$.lyricPeer', json(?), '$.soniox', json(?))
        WHERE track_id = ? AND size = ? AND modified_at = ?`)
        .run(text, JSON.stringify({ id: peer.webId, revision: peer.revision }), JSON.stringify(timing ?? null),
          t.id, t.size, t.modifiedAt).changes === 1
    })
  }

  applyCloudMetadata(target: MetadataTarget, input: EnrichmentResult, mirror?: WebMetadata): boolean {
    const row = this.getTrackRow(target.id)
    if (!row || row.source_id !== 'baidu' || !row.remote_id || row.remote_id !== target.remoteId ||
        row.path !== target.path || row.size <= 0 || row.size !== target.size || row.modified_at !== target.modifiedAt ||
        row.md5 !== target.md5 || (mirror && row.mirror_id === mirror.webId &&
        (mirror.webId.startsWith(CATALOG_PREFIX) ? row.mirror_revision === mirror.revision
          : (row.mirror_revision ?? 0) >= mirror.revision))) return false
    const targetSnapshot = { ...rowToTrackDetail(row), identifiedAt: row.mb_identified_at ?? row.ai_identified_at }
    return this.writeEnrichment(row, targetSnapshot, input, mirror)
  }

  /** The worker has no database handle. Revalidate the snapshot before accepting any result. */
  applyEnrichment(target: EnrichmentTarget, input: EnrichmentResult): boolean {
    const row = this.getTrackRow(target.id)
    if (!row || row.source_id !== 'local' || row.size <= 0 || row.size !== target.size ||
        row.modified_at !== target.modifiedAt || row.path !== target.path || this.pendingLocalDeletes.has(row.path) ||
        this.db.prepare('SELECT 1 FROM local_track_delete_intents WHERE track_id = ?').get(target.id)) return false
    const file = validateLocalTrackFileSync(row.path)
    if (file.size !== row.size || Math.trunc(file.mtimeMs) !== row.modified_at) return false
    return this.writeEnrichment(row, target, input)
  }

  private writeEnrichment(row: TrackRow, target: EnrichmentTarget, input: EnrichmentResult, mirror?: WebMetadata): boolean {
    const priorId = row.mb_recording_id || row.ai_identified_at != null
    // Ordinarily only values owned by the preceding sync can be replaced.
    // Older searches could mark an entire track identified after only filling
    // its cover. Allow proven encoding repairs on the same recording, per field.
    // A verified Baidu rename can change the catalog key because it includes
    // mtime. writeCloudTrack discards the previous analysis on replacements.
    const sameSource = mirror && (row.mirror_id === mirror.webId ||
      (row.mirror_id && row.mirror_id.startsWith(CATALOG_PREFIX) !== mirror.webId.startsWith(CATALOG_PREFIX)) ||
      (row.mirror_id?.startsWith(CATALOG_PREFIX) && mirror.webId.startsWith(CATALOG_PREFIX) &&
        input.evidence?.sameAudio === true))
    const prior = (sameSource && !priorId && row.mirrored_values
      ? JSON.parse(row.mirrored_values) : {}) as Partial<Record<number, string | null>>
    const owned: Record<number, string | null> = {}
    const locked = (flag: number): boolean => Boolean(row.manual_song_fields & flag)
    const repairs = mirror && (sameSource || input.evidence?.sameAudio === true)
      ? tagRepairs(row, input) & ~row.manual_song_fields : 0
    const sameIdentity = target.title === row.title && target.artist === row.artist && target.album === row.album &&
      target.mbRecordingId === row.mb_recording_id && target.identifiedAt === (row.mb_identified_at ?? row.ai_identified_at)
    const differs = (before: string | null, after?: string): boolean =>
      Boolean(before && after && searchText(before).trim() !== searchText(after).trim())
    const conflict = row.source_id === 'baidu' && priorId &&
      (!(repairs & MANUAL_TITLE) && differs(row.title, input.title) ||
       !(repairs & MANUAL_ARTIST) && differs(row.artist, input.artist))
    const fill = (current: string | null, mask: number, next?: string): string | null => {
      if (!sameIdentity || conflict || locked(mask) || current && prior[mask] !== current && !(repairs & mask)) return current
      const value = cleanIdentificationText(next, mask === MANUAL_COVER ? 2000 : 500)
        ?? (mirror && prior[mask] === current ? null : current)
      if (mirror) owned[mask] = value
      return value
    }
    const replaceTitle = sameIdentity && !conflict && !locked(MANUAL_TITLE) &&
      (repairs & MANUAL_TITLE || !priorId &&
        (row.title === basename(row.path, extname(row.path)) || prior[MANUAL_TITLE] === row.title))
    const title = replaceTitle ? cleanIdentificationText(input.title) ?? row.title : row.title
    if (mirror && replaceTitle) owned[MANUAL_TITLE] = title
    const artist = fill(row.artist, MANUAL_ARTIST, input.artist)
    const album = fill(row.album, MANUAL_ALBUM, input.album)
    // Retain the original in original_json. Only a confirmed 404/410 can retire an
    // unchanged automatic link, never a manual URL, cached picture or transient failure.
    const unavailable = row.cover_url && !row.cover_key && sameIdentity && !locked(MANUAL_COVER) &&
      row.cover_url === target.coverUrl && row.cover_url === input.unavailableCoverUrl
    const compatibleArt = !conflict && (!mirror || !differs(album, input.album))
    const cover = compatibleArt ? fill(unavailable ? null : row.cover_url, MANUAL_COVER, trustedCoverUrl(input.coverUrl) ?? undefined) : row.cover_url
    const key = typeof input.coverKey === 'string' && /^[a-f0-9]{64}$/.test(input.coverKey) &&
      sameIdentity && compatibleArt && !locked(MANUAL_COVER) && (!cover || trustedCoverUrl(input.coverUrl) === cover) ? input.coverKey : null
    const duration = typeof input.durationSec === 'number' && Number.isFinite(input.durationSec) &&
      input.durationSec > 0 && input.durationSec < 86400 ? input.durationSec : null
    const measured = input.audioIssue || input.evidence?.measured === true ? duration : null
    const aliases = sameIdentity && !conflict ? cleanIdentificationText(input.searchAliases, 3200) : null
    const saved = mirror && this.getSongMetaByPath(row.path)
    const hasOwnLyrics = saved?.found && saved.source === 'baidu' && saved.lyrics.length > 0
    // Artist aliases and alternate spellings can differ on a previously paired
    // recording. Require equal bytes or a stable pairing with matching duration.
    const sameRecording = input.evidence?.sameAudio === true || (input.evidence?.unchangedPair === true &&
      !!duration && !!row.duration_sec && Math.abs(row.duration_sec - duration) < 1)
    const omitLyrics = hasOwnLyrics || (conflict && !sameRecording)
    const evidence = { ...input.evidence }
    // A locally confirmed pair survives analysis and mirror refresh. Do not
    // attach a remote confirmation to different, locally edited names.
    if (row.name_confirmed_at && (row.manual_song_fields & 3) === 3) evidence.nameConfirmedAt = row.name_confirmed_at
    else if (!mirror || !Number.isSafeInteger(evidence.nameConfirmedAt) || Number(evidence.nameConfirmedAt) <= 0 ||
      title !== input.title || artist !== input.artist) delete evidence.nameConfirmedAt
    // Only the local scanner may authorize a replacement for automatic billing.
    delete evidence.clipReplacement
    if (omitLyrics) delete evidence.soniox
    if (conflict && !sameRecording) delete evidence.sharedInfo
    const known = !mirror && row.enriched_source && row.enriched_source !== 'tags'
    const source = evidence.nameConfirmedAt ? 'catalog'
      : !sameIdentity || known ? row.enriched_source : input.source ?? row.enriched_source
    const link = !sameIdentity || known ? row.metadata_url : metadataLink(input.url)
    const original = JSON.stringify({ title: row.title, artist: row.artist, album: row.album, coverUrl: row.cover_url, durationSec: row.duration_sec })
    const now = Date.now()
    return runInTransaction(this.db, () => {
      this.removeStaleEvidence(row)
      this.db.prepare(`UPDATE tracks SET title = ?, artist = ?, album = ?, cover_url = ?,
        duration_sec = COALESCE(duration_sec, ?), md5 = COALESCE(?, md5), updated_at = ? WHERE id = ?`)
        .run(title, artist, album, cover, duration,
          /^[0-9a-f]{32}$/.test(input.contentMd5 ?? '') ? input.contentMd5! : null, now, row.id)
      this.db.prepare(`INSERT INTO track_enrichment
        (track_id, size, modified_at, checked_at, source, source_url, cover_key, local_lyrics, detected_kind,
         kind_source, sample_count, retry, original_json, evidence_json, actual_duration, audio_issue, search_aliases, search_text,
         has_draft, cached_cover_url, mirror_id, mirror_revision, mirrored_values)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(track_id) DO UPDATE SET
          checked_at = excluded.checked_at, source = excluded.source, source_url = excluded.source_url,
          mirror_id = excluded.mirror_id, mirror_revision = excluded.mirror_revision,
          mirrored_values = excluded.mirrored_values,
          audio_issue = CASE WHEN excluded.mirror_id IS NOT NULL OR excluded.audio_issue IS NOT NULL
            OR json_extract(excluded.evidence_json, '$.decoded') = 1 THEN excluded.audio_issue ELSE audio_issue END,
          actual_duration = CASE WHEN excluded.mirror_id IS NOT NULL THEN excluded.actual_duration
            ELSE COALESCE(excluded.actual_duration, actual_duration) END,
          search_aliases = CASE WHEN excluded.mirror_id IS NOT NULL THEN excluded.search_aliases
            ELSE COALESCE(excluded.search_aliases, search_aliases) END,
          search_text = excluded.search_text, has_draft = MAX(has_draft, excluded.has_draft),
          cached_cover_url = CASE WHEN excluded.cover_key IS NOT NULL OR excluded.mirror_id IS NOT NULL
            THEN excluded.cached_cover_url ELSE cached_cover_url END,
          cover_key = CASE WHEN excluded.mirror_id IS NOT NULL THEN excluded.cover_key
            ELSE COALESCE(excluded.cover_key, cover_key) END,
          local_lyrics = CASE WHEN excluded.mirror_id IS NOT NULL THEN excluded.local_lyrics
            ELSE COALESCE(excluded.local_lyrics, local_lyrics) END,
          detected_kind = CASE WHEN excluded.detected_kind = 'unknown' AND excluded.mirror_id IS NULL
            THEN detected_kind ELSE excluded.detected_kind END,
          kind_source = CASE WHEN excluded.detected_kind = 'unknown' THEN COALESCE(kind_source, excluded.kind_source) ELSE excluded.kind_source END,
          sample_count = MAX(sample_count, excluded.sample_count), retry = excluded.retry,
          original_json = COALESCE(original_json, excluded.original_json),
          evidence_json = json_set(CASE WHEN excluded.mirror_id IS NULL AND excluded.local_lyrics IS NULL
            AND json_extract(evidence_json, '$.soniox') IS NOT NULL
            THEN json_set(excluded.evidence_json, '$.soniox', json_extract(evidence_json, '$.soniox'))
            ELSE excluded.evidence_json END, '$.manualTiming', json_extract(evidence_json, '$.manualTiming'),
              '$.clipReplacement', json_extract(evidence_json, '$.clipReplacement'))`)
        .run(row.id, row.size, row.modified_at, now, source ?? null, link, key,
          omitLyrics ? null : cleanIdentificationText(input.lyrics, mirror ? MAX_TRANSCRIPT : MAX_MANUAL_LYRICS), input.kind, input.kindSource ?? null,
          Math.max(0, Math.min(1000, Math.trunc(input.sampleCount || 0))), input.retry ? 1 : 0,
          original, JSON.stringify(evidence), measured, input.audioIssue ?? null, aliases,
          trackSearchText(title, artist, album, row.path, aliases), input.hasDraft ? 1 : 0, key ? cover : null,
          mirror?.webId ?? null, mirror?.revision ?? null, mirror ? JSON.stringify(owned) : null)
      return true
    })
  }

  /** AI recognizes the track without inventing a MusicBrainz recording ID. */
  applyAiIdentification(id: string, result: { title: string; artist: string; album: string; coverUrl: string | null }): void {
    const row = this.getTrackRow(id)
    if (!row || this.pendingLocalDeletes.has(row.path)) return
    const isManual = (mask: number): boolean => Boolean(row.manual_song_fields & mask)
    // Keep previously curated fields and confirmed MusicBrainz metadata. AI can
    // fill missing fields independently; absent search values never clear them.
    const repairs = tagRepairs(row, result)
    const title = !isManual(MANUAL_TITLE) && !row.mb_recording_id &&
      (row.title === basename(row.path, extname(row.path)) || repairs & MANUAL_TITLE)
      ? cleanIdentificationText(result.title) ?? row.title : row.title
    const artist = !isManual(MANUAL_ARTIST) && (!row.artist || repairs & MANUAL_ARTIST)
      ? cleanIdentificationText(result.artist) ?? row.artist : row.artist
    const album = !isManual(MANUAL_ALBUM) && (!row.album || repairs & MANUAL_ALBUM)
      ? cleanIdentificationText(result.album) ?? row.album : row.album
    const cover = !isManual(MANUAL_COVER) && !row.cover_url ? trustedCoverUrl(result.coverUrl) : row.cover_url
    const now = Date.now()
    this.db.prepare(`
      UPDATE tracks SET title = ?, artist = ?, album = ?, cover_url = ?, ai_identified_at = ?, updated_at = ?
      WHERE id = ? AND is_deleted = 0
        AND NOT EXISTS (SELECT 1 FROM local_track_delete_intents WHERE track_id = tracks.id)
    `).run(title, artist, album, cover, now, now, id)
  }

  /** Keep the existing recognition links working in the system browser without
   * granting generated references access to every URL on a music provider. */
  existingMetadataLink(value: string): string | null {
    const url = metadataLink(value)
    if (!url) return null
    return this.db.prepare('SELECT 1 FROM track_enrichment WHERE source_url = ? LIMIT 1').get(url) ? url : null
  }

  /** Show filenames and sizes on the current management page, including in mixed playlists. */
  cloudFileRows(trackIds: string[]): CloudFileRow[] {
    if (!Array.isArray(trackIds) || !trackIds.length || trackIds.length > 100 ||
      trackIds.some(id => typeof id !== 'string' || id.length > 100)) return []
    return this.db.prepare(`SELECT id AS trackId, path, size FROM tracks
      WHERE source_id IN ('baidu', 'quark') AND is_deleted = 0 AND remote_id IS NOT NULL
        AND id IN (${trackIds.map(() => '?').join(',')})`).all(...trackIds) as unknown as CloudFileRow[]
  }

  /** Resolve only live cloud rows. Keep local paths, tokens and lyrics out of delete previews. */
  cloudFile(ref: { trackId: string } | { sourceId: CloudSourceId; path: string }): CloudDeleteFile | null {
    const byId = 'trackId' in ref
    const row = this.db.prepare(`SELECT id AS trackId, source_id AS sourceId, remote_id AS remoteId,
        path, title, artist, size, modified_at AS modifiedAt, listed_md5 AS md5
      FROM tracks WHERE source_id IN ('baidu', 'quark') AND remote_id IS NOT NULL AND is_deleted = 0
      AND ${byId ? 'id = ?' : 'source_id = ? AND path = ?'}`)
      .get(...(byId ? [ref.trackId] : [ref.sourceId, ref.path])) as (CloudDeleteFile & { md5: string | null }) | undefined
    return row ? { ...row, md5: row.md5 ?? undefined } : null
  }

  /** Only tombstone the exact version acknowledged by the provider. Keep relationships for restores. */
  markCloudDeleted(files: CloudDeleteFile[]): Set<string> {
    const changed = new Set<string>()
    const mark = this.db.prepare(`UPDATE tracks SET is_deleted = 1, updated_at = ?
      WHERE is_deleted = 0 AND source_id IN ('baidu', 'quark') AND source_id = ?
        AND remote_id = ? AND path = ? AND size = ? AND modified_at = ? AND id = ?
        AND (? IS NULL OR listed_md5 IS NULL OR listed_md5 = ?)`)
    runInTransaction(this.db, () => {
      const now = Date.now()
      for (const file of files) {
        if (!file.trackId) continue
        const result = mark.run(now, file.sourceId, file.remoteId, file.path, file.size, file.modifiedAt,
          file.trackId, file.md5 ?? null, file.md5 ?? null)
        if (!result.changes) changed.add(file.trackId)
      }
    })
    return changed
  }

  private removeLocalIndex(row: TrackRow): TrackDetail {
    return runInTransaction(this.db, () => {
      if (row.is_alias) {
        const other = row.alternate_id && this.getTrackRow(row.alternate_id)
        if (!other || other.id === row.id || other.source_id !== 'local' || other.is_alias || other.missing_file ||
            this.pendingLocalDeletes.has(other.path) || row.path.normalize('NFC') !== other.path.normalize('NFC')) {
          throw new Error('找不到保留的原件，请重新扫描音乐库。')
        }
        const a = validateLocalTrackFileSync(row.path)
        const b = validateLocalTrackFileSync(other.path)
        if (a.dev !== b.dev || a.ino !== b.ino || a.size !== row.size || b.size !== other.size) {
          throw new Error('两条路径已不再指向同一份音频，请重新扫描音乐库。')
        }
        // Keep personal lists on the surviving spelling. Never trash a shared file.
        this.db.prepare('INSERT OR IGNORE INTO favorites SELECT ?, added_at FROM favorites WHERE track_id = ?').run(other.id, row.id)
        this.db.prepare(`INSERT OR IGNORE INTO playlist_tracks (playlist_id, track_id, position, added_at)
          SELECT playlist_id, ?, position, added_at FROM playlist_tracks WHERE track_id = ?`).run(other.id, row.id)
        this.db.prepare('UPDATE queue_tracks SET track_id = ? WHERE track_id = ?').run(other.id, row.id)
      } else {
        verifyMissingLocalTrack(row.path)
      }
      const changed = this.db.prepare(`UPDATE tracks SET is_deleted = 1, updated_at = ?
        WHERE id = ? AND source_id = 'local' AND is_deleted = 0 AND path = ? AND size = ? AND modified_at = ?`)
        .run(Date.now(), row.id, row.path, row.size, row.modified_at)
      if (!changed.changes) throw new Error('曲目已变化，请刷新后重试。')
      this.db.prepare('DELETE FROM local_file_issues WHERE track_id = ?').run(row.id)
      return rowToTrackDetail(row)
    })
  }

  async deleteLocalTrack(id: string, version: string): Promise<TrackDetail> {
    const row = this.getTrackRow(id)
    if (!row || row.source_id !== 'local') throw new Error('本地曲目不存在或已被删除。')
    if (!version || version !== rowToTrack(row).localDeleteVersion) throw new Error('曲目已变化，请刷新后重新确认。')
    if (row.is_alias || row.missing_file) return this.removeLocalIndex(row)
    if (this.pendingLocalDeletes.has(row.path)) {
      throw new Error('该曲目正在移入废纸篓，请稍后重试。')
    }

    // Set before the first await so scanner upserts cannot refresh this row
    // while the filesystem operation is in flight.
    this.pendingLocalDeletes.add(row.path)
    try {
      const before = await validateLocalTrackFile(row.path, false)
      // Close the async validation window: do not trash a replaced or modified
      // file based on stale metadata from the first check.
      const current = validateLocalTrackFileSync(row.path, false)
      const latest = this.getTrackRow(id)
      if (!sameLocalTrackFile(before, current) || !latest || rowToTrack(latest).localDeleteVersion !== version ||
          current.size !== row.size || Math.trunc(current.mtimeMs) !== row.modified_at) {
        throw new Error('本地音频文件在操作期间已变化，请刷新后重试。')
      }
      if (this.db.prepare(`SELECT 1 FROM local_file_issues i JOIN tracks a ON i.track_id = a.id
          WHERE i.alternate_id = ? AND i.is_alias = 1 AND a.is_deleted = 0`).get(id)) {
        throw new Error('此文件还有重复路径，请先从「重复路径」列表移除多余记录。')
      }

      // Intent and tombstone are committed together; an interrupted operation
      // leaves an intent that blocks automatic resurrection until inspected.
      runInTransaction(this.db, () => {
        this.db.prepare('INSERT INTO local_track_delete_intents (track_id, path, created_at) VALUES (?, ?, ?)').run(id, row.path, Date.now())
        const marked = this.db.prepare(`
          UPDATE tracks SET is_deleted = 1, updated_at = ?
          WHERE id = ? AND source_id = 'local' AND is_deleted = 0
        `).run(Date.now(), id)
        if (Number(marked.changes) !== 1) throw new Error('本地曲目不存在或已被删除。')
      })

      try {
        await shell.trashItem(current.path)
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        let unchanged = false
        try { unchanged = sameLocalTrackFile(current, validateLocalTrackFileSync(row.path, false)) } catch { /* outcome uncertain */ }
        if (!unchanged) {
          throw new Error(`移入废纸篓的结果不确定，曲库记录暂时隐藏，请检查文件和废纸篓：${message}`)
        }
        runInTransaction(this.db, () => {
          this.db.prepare('UPDATE tracks SET is_deleted = 0, updated_at = ? WHERE id = ?').run(Date.now(), id)
          this.db.prepare('DELETE FROM local_track_delete_intents WHERE track_id = ?').run(id)
        })
        throw new Error(`移入废纸篓失败，曲库索引未删除：${message}`)
      }
      this.db.prepare('DELETE FROM local_track_delete_intents WHERE track_id = ?').run(id)

      // Associations (playlists, favorites, history, queue) deliberately stay
      // intact; normal track queries hide the soft-deleted row.
      return rowToTrackDetail(row)
    } finally {
      this.pendingLocalDeletes.delete(row.path)
    }
  }

  private invalidateFileAnalysis(id: string): void {
    // This also runs for restored tombstones. Only discard fields that belonged
    // to the previous analysis, leaving separate identifications and edits intact.
    const row = this.db.prepare(`SELECT ${TRACK_COLUMNS} FROM library_tracks WHERE id = ?`).get(id) as TrackRow | undefined
    if (row && !row.mb_recording_id && !row.ai_identified_at && row.checked_at) {
      const original = this.db.prepare('SELECT original_json FROM track_enrichment WHERE track_id = ?')
        .get(id) as { original_json?: string }
      if (original?.original_json) {
        const old = JSON.parse(original.original_json)
        const manual = (mask: number): boolean => Boolean(row.manual_song_fields & mask)
        this.db.prepare('UPDATE tracks SET title = ?, artist = ?, album = ?, cover_url = ?, duration_sec = ? WHERE id = ?')
          .run(manual(MANUAL_TITLE) ? row.title : old.title,
            manual(MANUAL_ARTIST) ? row.artist : old.artist, manual(MANUAL_ALBUM) ? row.album : old.album,
            manual(MANUAL_COVER) ? row.cover_url : old.coverUrl, old.durationSec, id)
      }
    }
    this.db.prepare('DELETE FROM track_enrichment WHERE track_id = ?').run(id)
  }

  /** Only an observed move of the same Baidu object may rebind a historical search. */
  verifiedBaiduMove(track: TrackDetail, songId: string, previous: string): boolean {
    return track.sourceId === 'baidu' && !!track.remoteId && !!this.db.prepare(`SELECT 1 FROM baidu_song_moves
      WHERE track_id = ? AND remote_id = ? AND song_id = ? AND old_path = ? AND current_path = ?
        AND size = ? AND modified_at = ?`).get(track.id, track.remoteId, songId, previous, track.path, track.size, track.modifiedAt)
  }

  private moveBaiduInfo(id: string, from: string, to: string, verified?: CloudEntry): void {
    const meta = this.db.prepare("SELECT id FROM song_meta WHERE source='baidu' AND path=?").get(from)
    if (!meta) return
    this.db.prepare("UPDATE song_meta SET path=? WHERE source='baidu' AND path=?").run(to, from)
    this.db.prepare("UPDATE song_info_tasks SET path=? WHERE source='baidu' AND track_id=? AND path=?")
      .run(to, id, from)
    if (!verified) return
    this.db.prepare(`UPDATE baidu_song_moves SET current_path=?, modified_at=?
      WHERE track_id=? AND remote_id=? AND song_id=? AND size=?`)
      .run(to, verified.modifiedAt, id, verified.id, meta.id, verified.size)
    if (from.startsWith('/')) this.db.prepare('INSERT OR REPLACE INTO baidu_song_moves VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(id, verified.id, meta.id, from, to, verified.size, verified.modifiedAt)
  }

  /** Free a reused path without giving the new file the previous recording's ID, likes or edits. */
  private reserveBaiduPath(entry: CloudEntry): void {
    const occupied = this.db.prepare(`SELECT id FROM tracks WHERE source_id='baidu' AND path=?
      AND remote_id IS NOT NULL AND remote_id<>?`).get(entry.path, entry.id) as { id: string } | undefined
    if (!occupied) return
    // Private tombstone, outside every absolute import root. A later listing
    // can still recover this identity by fs_id (including an A/B path swap).
    const retired = 'corner-retired:' + occupied.id
    this.moveBaiduInfo(occupied.id, entry.path, retired)
    this.db.prepare('UPDATE tracks SET path=?, is_deleted=1, updated_at=? WHERE id=?')
      .run(retired, Date.now(), occupied.id)
  }

  upsertCloudTrack(sourceId: 'baidu' | 'quark', entry: CloudEntry, syncToken: number): CloudUpsertResult {
    if (sourceId === 'baidu') return this.upsertBaiduTrack(entry, syncToken)
    return this.writeCloudTrack(sourceId, entry, syncToken)
  }

  private writeCloudTrack(sourceId: 'baidu' | 'quark', entry: CloudEntry, syncToken: number): CloudUpsertResult {
    const now = Date.now()
    const remoteId = entry.id
    const digest = sourceId === 'baidu' && typeof entry.md5 === 'string' && /^[a-f0-9]{32}$/i.test(entry.md5)
      ? entry.md5.toLowerCase() : null
    const title = basename(entry.name, extname(entry.name))

    const byRemote = this.db.prepare(`
      SELECT id, path, title, size, modified_at, is_deleted, mb_recording_id, ai_identified_at, manual_song_fields, checked_at, md5, listed_md5
      FROM library_tracks
      WHERE source_id = ? AND remote_id = ? LIMIT 1
    `).get(sourceId, remoteId) as
      (Pick<TrackRow, 'id' | 'path' | 'title' | 'size' | 'modified_at' | 'is_deleted' | 'mb_recording_id' |
        'ai_identified_at' | 'manual_song_fields' | 'checked_at' | 'md5'> & { listed_md5: string | null }) | undefined

    if (byRemote) {
      const pathChanged = byRemote.path !== entry.path
      const conflict = !!(digest && byRemote.listed_md5 && digest !== byRemote.listed_md5)
      // A Baidu move can advance the timestamp without changing a single audio byte.
      const same = byRemote.size === entry.size && !conflict && (byRemote.modified_at === entry.modifiedAt ||
        (pathChanged && !!digest && (digest === byRemote.listed_md5 || digest === byRemote.md5)))
      if (!same) {
        this.invalidateFileAnalysis(byRemote.id)
        if (sourceId === 'baidu') this.db.prepare('DELETE FROM baidu_song_moves WHERE track_id=?').run(byRemote.id)
      } else if (pathChanged && sourceId === 'baidu') {
        this.db.prepare(`UPDATE track_enrichment SET modified_at=?, search_text=NULL
          WHERE track_id=? AND size=? AND modified_at=?`).run(entry.modifiedAt, byRemote.id, entry.size, byRemote.modified_at)
      }
      if (sourceId === 'baidu' && pathChanged) {
        // Preserve the saved result for an ID+size rename even on older clients
        // without a listing digest. Only a verified version may overlay current lyrics.
        const compatible = !conflict && byRemote.size === entry.size
        this.moveBaiduInfo(byRemote.id, byRemote.path, compatible ? entry.path : 'corner-previous:' + randomUUID(),
          same ? entry : undefined)
      }
      const nextTitle = (same && byRemote.checked_at || byRemote.mb_recording_id || byRemote.ai_identified_at != null || (byRemote.manual_song_fields & MANUAL_TITLE)) ? byRemote.title : title
      const changed = pathChanged || conflict ||
        byRemote.title !== nextTitle ||
        byRemote.size !== entry.size ||
        byRemote.modified_at !== entry.modifiedAt
      this.db.prepare(`
        UPDATE tracks SET
          path = ?, title = ?, size = ?, modified_at = ?, md5 = ?, listed_md5 = ?,
          equivalent_content = CASE WHEN ? THEN equivalent_content ELSE NULL END,
          is_deleted = 0, last_seen_sync = ?, updated_at = ?
        WHERE id = ?
      `).run(entry.path, nextTitle, entry.size, entry.modifiedAt, same ? byRemote.md5 : null, digest, same ? 1 : 0, syncToken, now, byRemote.id)
      if (byRemote.is_deleted === 1) {
        return { trackId: byRemote.id, status: 'added', previousPath: null }
      }
      return {
        trackId: byRemote.id,
        status: changed ? 'updated' : 'unchanged',
        previousPath: pathChanged ? byRemote.path : null
      }
    }

    const byPath = this.db.prepare(`
      SELECT id, remote_id, title, size, modified_at, is_deleted, mb_recording_id, ai_identified_at, manual_song_fields
      FROM tracks WHERE source_id = ? AND path = ? LIMIT 1
    `).get(sourceId, entry.path) as
      { id: string; remote_id: string | null; title: string; size: number; modified_at: number; is_deleted: number; mb_recording_id: string | null; ai_identified_at: number | null; manual_song_fields: number } | undefined

    if (byPath) {
      this.invalidateFileAnalysis(byPath.id)
      const nextTitle = (byPath.mb_recording_id || byPath.ai_identified_at != null || (byPath.manual_song_fields & MANUAL_TITLE)) ? byPath.title : title
      const changed = byPath.remote_id !== remoteId ||
        byPath.title !== nextTitle ||
        byPath.size !== entry.size ||
        byPath.modified_at !== entry.modifiedAt
      this.db.prepare(`
        UPDATE tracks SET
          remote_id = ?, title = ?, size = ?, modified_at = ?, md5 = NULL, listed_md5 = ?, equivalent_content = NULL,
          is_deleted = 0, last_seen_sync = ?, updated_at = ?
        WHERE id = ?
      `).run(remoteId, nextTitle, entry.size, entry.modifiedAt, digest, syncToken, now, byPath.id)
      if (byPath.is_deleted === 1) {
        return { trackId: byPath.id, status: 'added', previousPath: null }
      }
      return { trackId: byPath.id, status: changed ? 'updated' : 'unchanged', previousPath: null }
    }

    const id = randomUUID()
    this.db.prepare(`
      INSERT INTO tracks (
        id, source_id, remote_id, path, title, artist, duration_sec, size,
        modified_at, listed_md5, is_deleted, last_seen_sync, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, NULL, NULL, ?, ?, ?, 0, ?, ?, ?)
    `).run(id, sourceId, remoteId, entry.path, title, entry.size, entry.modifiedAt, digest, syncToken, now, now)
    return { trackId: id, status: 'added', previousPath: null }
  }

  upsertBaiduTrack(entry: CloudEntry, syncToken: number): CloudUpsertResult {
    const write = () => {
      this.reserveBaiduPath(entry)
      return this.writeCloudTrack('baidu', entry, syncToken)
    }
    return this.db.isTransaction ? write() : runInTransaction(this.db, write)
  }

  /** Commit a complete listing at once. Failed pagination cannot orphan an existing playlist. */
  applyBaiduListing(rootPath: string, entries: CloudEntry[], playlistName?: string): BaiduImportResult {
    return runInTransaction(this.db, () => {
      const token = this.createSyncToken()
      const playlistId = playlistName ? this.createPlaylist(playlistName).id : this.ensurePlaylistForRoot('baidu', rootPath)
      const root = rootPathFilter(rootPath)
      const previous = this.db.prepare(`SELECT id, path, title, artist FROM tracks
        WHERE source_id='baidu' AND is_deleted=0 AND ${root.sql}`).all(...root.params) as unknown as SyncTrackDetail[]
      const prior = new Map(previous.map(t => [t.id, t]))
      const active = new Set<string>()
      const addedTracks: SyncTrackDetail[] = [], updatedTracks: SyncTrackDetail[] = []
      this.markBaiduRootStale(rootPath, token)
      for (const entry of entries) {
        const outcome = this.upsertBaiduTrack(entry, token)
        const id = outcome.trackId
        if (active.has(id)) throw new Error('网盘目录在读取期间有变化，请重新同步。')
        active.add(id)
        if (outcome.status === 'unchanged') continue
        const row = this.getTrackRow(id)!
        const detail = { id, title: row.title, artist: row.artist, path: row.path }
        const old = prior.get(id)
        if (!old && outcome.status === 'added') addedTracks.push(detail)
        else updatedTracks.push({ ...detail, previousPath: old && old.path !== row.path ? old.path : outcome.previousPath ?? undefined })
      }
      this.finalizeBaiduRootSync(rootPath, token)
      const removedTracks = previous.filter(t => !active.has(t.id))
      this.replacePlaylistTracks(playlistId, [...active])
      this.upsertLibraryRoot('baidu', rootPath, playlistId)
      return { rootPath, playlistId, scanned: entries.length, added: addedTracks.length,
        updated: updatedTracks.length, removed: removedTracks.length, addedTracks, updatedTracks, removedTracks }
    })
  }

  markCloudRootStale(sourceId: 'baidu' | 'quark', rootPath: string, syncToken: number): void {
    const root = rootPathFilter(rootPath)
    this.db.prepare(`
      UPDATE tracks SET last_seen_sync = NULL
      WHERE source_id = ? AND ${root.sql}
    `).run(sourceId, ...root.params)
    void syncToken
  }

  markBaiduRootStale(rootPath: string, syncToken: number): void {
    this.markCloudRootStale('baidu', rootPath, syncToken)
  }

  finalizeCloudRootSync(sourceId: 'baidu' | 'quark', rootPath: string, syncToken: number): RemovedTrackInfo[] {
    const root = rootPathFilter(rootPath)
    const removed = this.db.prepare(`
      SELECT id, title, artist, path
      FROM tracks
      WHERE source_id = ?
        AND is_deleted = 0
        AND ${root.sql}
        AND (last_seen_sync IS NULL OR last_seen_sync != ?)
    `).all(sourceId, ...root.params, syncToken) as unknown as RemovedTrackInfo[]

    this.db.prepare(`
      UPDATE tracks SET is_deleted = 1, updated_at = ?
      WHERE source_id = ?
        AND ${root.sql}
        AND (last_seen_sync IS NULL OR last_seen_sync != ?)
    `).run(Date.now(), sourceId, ...root.params, syncToken)
    return removed
  }

  finalizeBaiduRootSync(rootPath: string, syncToken: number): RemovedTrackInfo[] {
    return this.finalizeCloudRootSync('baidu', rootPath, syncToken)
  }

  upsertLibraryRoot(sourceId: string, rootPath: string, playlistId: string): void {
    const normalized = normalizeRootPrefix(rootPath)
    const existing = this.db.prepare(`
      SELECT id FROM library_roots WHERE source_id = ? AND root_path = ? LIMIT 1
    `).get(sourceId, normalized) as { id: string } | undefined

    const now = Date.now()
    if (existing) {
      this.db.prepare(`
        UPDATE library_roots SET playlist_id = ?, last_sync_at = ?, last_sync_status = 'ok'
        WHERE id = ?
      `).run(playlistId, now, existing.id)
      return
    }

    this.db.prepare(`
      INSERT INTO library_roots (id, source_id, root_path, playlist_id, last_sync_at, last_sync_status)
      VALUES (?, ?, ?, ?, ?, 'ok')
    `).run(randomUUID(), sourceId, normalized, playlistId, now)
  }

  /**
   * 确保某音乐库目录有可用的关联歌单。若 library_roots.playlist_id 指向的
   * 歌单已被删除（悬空引用），则重建歌单并修复 library_roots 关联，避免
   * 后续 replacePlaylistTracks 触发 playlist_tracks→playlists 外键失败。
   */
  ensurePlaylistForRoot(sourceId: 'baidu' | 'quark', rootPath: string): string {
    const normalized = normalizeRootPrefix(rootPath)
    const linked = this.db.prepare(`
      SELECT p.id FROM library_roots lr
      JOIN playlists p ON p.id = lr.playlist_id
      WHERE lr.source_id = ? AND lr.root_path = ?
    `).get(sourceId, normalized) as { id: string } | undefined
    if (linked?.id) return linked.id

    const fallbackName = normalized === '/' ? '音乐库' : basename(normalized) || '音乐库'
    const playlist = this.createPlaylist(fallbackName)
    const existing = this.db.prepare(`
      SELECT id FROM library_roots WHERE source_id = ? AND root_path = ? LIMIT 1
    `).get(sourceId, normalized) as { id: string } | undefined
    if (existing) {
      this.db.prepare('UPDATE library_roots SET playlist_id = ? WHERE id = ?').run(playlist.id, existing.id)
    } else {
      this.upsertLibraryRoot(sourceId, normalized, playlist.id)
    }
    return playlist.id
  }

  listLibraryRoots(sourceId: string): LibraryRootRow[] {
    return this.db.prepare(`
      SELECT id, source_id, root_path, playlist_id, last_sync_at, last_sync_status
      FROM library_roots
      WHERE source_id = ?
      ORDER BY (last_sync_at IS NULL), last_sync_at DESC
    `).all(sourceId) as unknown as LibraryRootRow[]
  }

  trackIdsUnderBaiduRoot(rootPath: string): string[] {
    const root = rootPathFilter(rootPath)
    const rows = this.db.prepare(`
      SELECT id FROM tracks
      WHERE source_id = 'baidu' AND is_deleted = 0 AND ${root.sql}
      ORDER BY title COLLATE NOCASE ASC
    `).all(...root.params) as Array<{ id: string }>
    return rows.map(row => row.id)
  }

  savePlaybackQueue(state: PlaybackQueueState): void {
    const currentIndex = Number.isInteger(state.currentIndex) && state.currentIndex >= -1
      ? Math.min(state.currentIndex, state.tracks.length - 1)
      : -1
    const repeatMode: RepeatMode = state.repeatMode === 'all' || state.repeatMode === 'one'
      ? state.repeatMode
      : 'off'
    const playOrder = state.playOrder.filter(index => Number.isInteger(index) && index >= 0 && index < state.tracks.length)

    runInTransaction(this.db, () => {
      this.db.prepare('DELETE FROM queue_tracks').run()
      const insert = this.db.prepare('INSERT INTO queue_tracks (position, track_id) VALUES (?, ?)')
      state.tracks.forEach((track, position) => insert.run(position, track.id))
      this.db.prepare(`
        INSERT INTO queue_state (id, current_index, shuffle, repeat_mode, play_order)
        VALUES (1, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          current_index = excluded.current_index,
          shuffle = excluded.shuffle,
          repeat_mode = excluded.repeat_mode,
          play_order = excluded.play_order
      `).run(currentIndex, state.shuffle ? 1 : 0, repeatMode, JSON.stringify(playOrder))
    })
  }

  loadPlaybackQueue(): PlaybackQueueState | null {
    const stateRow = this.db.prepare(`
      SELECT current_index, shuffle, repeat_mode, play_order
      FROM queue_state
      WHERE id = 1
    `).get() as {
      current_index: number
      shuffle: number
      repeat_mode: string
      play_order: string
    } | undefined
    if (!stateRow) return null

    const rows = this.db.prepare(`
      SELECT qt.position, ${TRACK_COLUMNS_T}
      FROM queue_tracks qt
      JOIN library_tracks t ON t.id = qt.track_id
      WHERE t.is_deleted = 0
      ORDER BY qt.position ASC
    `).all() as unknown as Array<TrackRow & { position: number }>
    const tracks = rows.map(rowToTrack)
    let savedOrder: unknown = []
    try {
      savedOrder = JSON.parse(stateRow.play_order)
    } catch {
      savedOrder = []
    }
    const { currentIndex, playOrder } = survivingQueuePositions(rows.map(row => row.position), stateRow.current_index, savedOrder)
    return {
      tracks,
      currentIndex,
      shuffle: stateRow.shuffle === 1,
      repeatMode: stateRow.repeat_mode === 'all' || stateRow.repeat_mode === 'one'
        ? stateRow.repeat_mode
        : 'off',
      playOrder
    }
  }

  listPlaylists(): PlaylistSummary[] {
    const rows = this.db.prepare(`
      SELECT p.id, p.name, p.cover_url AS coverUrl, p.description AS description, p.updated_at AS updatedAt,
             (SELECT COUNT(*) FROM playlist_tracks pt JOIN tracks t ON t.id = pt.track_id
                WHERE pt.playlist_id = p.id AND t.is_deleted = 0) AS trackCount
      FROM playlists p
      ORDER BY p.updated_at DESC
    `).all() as Array<{
      id: string; name: string; coverUrl: string | null; description: string | null
      updatedAt: number; trackCount: number
    }>

    return rows.map(row => ({
      id: row.id,
      name: row.name,
      trackCount: row.trackCount,
      updatedAt: row.updatedAt,
      coverUrl: row.coverUrl ?? null,
      description: row.description ?? null
    }))
  }

  createPlaylist(name: string, metadata: PlaylistMetadataInput = {}): PlaylistSummary {
    const trimmed = normalizePlaylistName(name)
    const coverUrl = normalizePlaylistCover(metadata.coverUrl)
    const description = normalizePlaylistDescription(metadata.description)
    const now = Date.now()
    const id = randomUUID()
    this.db.prepare(`
      INSERT INTO playlists (id, name, cover_url, description, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(id, trimmed, coverUrl, description, now, now)
    return { id, name: trimmed, trackCount: 0, updatedAt: now, coverUrl, description }
  }

  /** 部分更新：省略的字段保持不变，null/空串清除封面或描述；整体校验后一次写入。 */
  updatePlaylist(id: string, input: PlaylistUpdateInput): PlaylistSummary {
    const assignments: string[] = []
    const values: Array<string | number | null> = []
    if (input.name !== undefined) {
      assignments.push('name = ?')
      values.push(normalizePlaylistName(input.name))
    }
    if (input.coverUrl !== undefined) {
      assignments.push('cover_url = ?')
      values.push(normalizePlaylistCover(input.coverUrl))
    }
    if (input.description !== undefined) {
      assignments.push('description = ?')
      values.push(normalizePlaylistDescription(input.description))
    }
    if (assignments.length === 0) throw new Error('没有可更新的歌单字段。')
    assignments.push('updated_at = ?')
    values.push(Date.now(), id)
    const result = this.db.prepare(
      `UPDATE playlists SET ${assignments.join(', ')} WHERE id = ?`
    ).run(...values)
    if (Number(result.changes) === 0) throw new Error('歌单不存在。')
    const summary = this.listPlaylists().find(playlist => playlist.id === id)
    if (!summary) throw new Error('歌单不存在。')
    return summary
  }

  renamePlaylist(id: string, name: string): PlaylistSummary {
    return this.updatePlaylist(id, { name })
  }

  deletePlaylist(id: string): void {
    const libRoot = this.db.prepare(`
      SELECT root_path FROM library_roots WHERE playlist_id = ? LIMIT 1
    `).get(id) as { root_path: string } | undefined
    if (libRoot) throw new Error(`「${libRoot.root_path}」是音乐库的关联歌单，不能删除。`)
    runInTransaction(this.db, () => {
      this.db.prepare('DELETE FROM playlist_tracks WHERE playlist_id = ?').run(id)
      this.db.prepare('DELETE FROM playlists WHERE id = ?').run(id)
    })
  }

  listPlaylistTracks(playlistId: string): Track[] {
    const rows = this.db.prepare(`
      SELECT ${TRACK_COLUMNS_T}
      FROM playlist_tracks pt
      JOIN library_tracks t ON t.id = pt.track_id
      WHERE pt.playlist_id = ? AND t.is_deleted = 0
      ORDER BY pt.position ASC
    `).all(playlistId) as unknown as TrackRow[]
    return rows.map(rowToTrack)
  }

  addTrackToPlaylist(playlistId: string, trackId: string): void {
    if (!this.getTrackRow(trackId)) throw new Error('曲目不存在或已被删除。')
    const exists = this.db.prepare(`
      SELECT 1 FROM playlist_tracks WHERE playlist_id = ? AND track_id = ? LIMIT 1
    `).get(playlistId, trackId)
    if (exists) return

    const maxRow = this.db.prepare(`
      SELECT COALESCE(MAX(position), -1) AS maxPos FROM playlist_tracks WHERE playlist_id = ?
    `).get(playlistId) as { maxPos: number }
    const now = Date.now()
    this.db.prepare(`
      INSERT INTO playlist_tracks (playlist_id, track_id, position, added_at)
      VALUES (?, ?, ?, ?)
    `).run(playlistId, trackId, maxRow.maxPos + 1, now)
    this.db.prepare('UPDATE playlists SET updated_at = ? WHERE id = ?').run(now, playlistId)
  }

  addTracksToPlaylist(playlistId: string, trackIds: string[]): void {
    runInTransaction(this.db, () => {
      for (const trackId of trackIds) {
        this.addTrackToPlaylist(playlistId, trackId)
      }
    })
  }

  replacePlaylistTracks(playlistId: string, trackIds: string[]): void {
    const uniqueTrackIds = [...new Set(trackIds)]
    const insert = this.db.prepare(`
      INSERT INTO playlist_tracks (playlist_id, track_id, position, added_at)
      VALUES (?, ?, ?, ?)
    `)
    const now = Date.now()

    runInTransaction(this.db, () => {
      this.db.prepare('DELETE FROM playlist_tracks WHERE playlist_id = ?').run(playlistId)
      uniqueTrackIds.forEach((trackId, position) => {
        if (this.getTrackRow(trackId)) insert.run(playlistId, trackId, position, now)
      })
      this.db.prepare('UPDATE playlists SET updated_at = ? WHERE id = ?').run(now, playlistId)
    })
  }

  removeTrackFromPlaylist(playlistId: string, trackId: string): void {
    const now = Date.now()
    this.db.prepare(`
      DELETE FROM playlist_tracks WHERE playlist_id = ? AND track_id = ?
    `).run(playlistId, trackId)
    this.db.prepare('UPDATE playlists SET updated_at = ? WHERE id = ?').run(now, playlistId)
  }

  listFavoriteTracks(): Track[] {
    const rows = this.db.prepare(`
      SELECT ${TRACK_COLUMNS_T}
      FROM favorites f
      JOIN library_tracks t ON t.id = f.track_id
      WHERE t.is_deleted = 0
      ORDER BY f.added_at DESC
    `).all() as unknown as TrackRow[]
    return rows.map(rowToTrack)
  }

  addFavorite(trackId: string): void {
    if (!this.getTrackRow(trackId)) throw new Error('曲目不存在或已被删除。')
    this.db.prepare(`
      INSERT INTO favorites (track_id, added_at) VALUES (?, ?)
      ON CONFLICT(track_id) DO NOTHING
    `).run(trackId, Date.now())
  }

  removeFavorite(trackId: string): void {
    this.db.prepare('DELETE FROM favorites WHERE track_id = ?').run(trackId)
  }

  isFavorite(trackId: string): boolean {
    const row = this.db.prepare(
      'SELECT 1 FROM favorites WHERE track_id = ? LIMIT 1'
    ).get(trackId)
    return row !== undefined
  }

  recordPlay(trackId: string): void {
    if (!this.getTrackRow(trackId)) return
    this.db.prepare('INSERT INTO play_history (track_id, played_at) VALUES (?, ?)').run(
      trackId,
      Date.now()
    )
  }

  listPlayHistory(limit: number): PlayHistoryEntry[] {
    const capped = Math.max(1, Math.min(Math.trunc(limit) || 20, 500))
    const rows = this.db.prepare(`
      SELECT ${TRACK_COLUMNS_T}, h.played_at
      FROM play_history h
      JOIN library_tracks t ON t.id = h.track_id
      WHERE t.is_deleted = 0
      ORDER BY h.played_at DESC
      LIMIT ?
    `).all(capped) as unknown as Array<TrackRow & { played_at: number }>
    return rows.map(row => ({ track: rowToTrack(row), playedAt: row.played_at }))
  }

  /** 导出歌单与收藏（跳过音乐库自动关联歌单，避免换机重导入后重复）。 */
  exportUserData(): LibraryExportData {
    const linkedIds = new Set(
      (this.db.prepare(
        'SELECT DISTINCT playlist_id FROM library_roots WHERE playlist_id IS NOT NULL'
      ).all() as Array<{ playlist_id: string }>).map(row => row.playlist_id)
    )
    const playlistTracks = this.db.prepare(`
      SELECT t.source_id, t.path, t.title, t.artist
      FROM playlist_tracks pt
      JOIN library_tracks t ON t.id = pt.track_id
      WHERE pt.playlist_id = ? AND t.is_deleted = 0
      ORDER BY pt.position ASC
    `)
    const toRef = (row: Record<string, unknown>): ExportedTrackRef => ({
      sourceId: row.source_id as string,
      path: row.path as string,
      title: row.title as string,
      artist: (row.artist as string | null) ?? null
    })
    const playlists = this.listPlaylists()
      .filter(playlist => !linkedIds.has(playlist.id))
      .map(playlist => ({
        name: playlist.name,
        coverUrl: playlist.coverUrl ?? null,
        description: playlist.description ?? null,
        tracks: (playlistTracks.all(playlist.id) as Array<Record<string, unknown>>).map(toRef)
      }))
    const favorites = (this.db.prepare(`
      SELECT t.source_id, t.path, t.title, t.artist
      FROM favorites f
      JOIN library_tracks t ON t.id = f.track_id
      WHERE t.is_deleted = 0
      ORDER BY f.added_at DESC
    `).all() as Array<Record<string, unknown>>).map(toRef)
    return { app: 'corner', version: 1, exportedAt: Date.now(), playlists, favorites }
  }

  /** 导入备份：按 (sourceId, path) 匹配本机曲目；同名歌单合并追加，收藏去重。 */
  importUserData(data: LibraryExportData): LibraryImportResult {
    if (!data || !Array.isArray(data.playlists) || !Array.isArray(data.favorites)) {
      throw new Error('无效的备份文件。')
    }
    const findTrackId = (ref: ExportedTrackRef): string | null => {
      if (!ref || typeof ref.sourceId !== 'string' || typeof ref.path !== 'string') return null
      const row = this.db.prepare(`
        SELECT id FROM tracks WHERE source_id = ? AND path = ? AND is_deleted = 0 LIMIT 1
      `).get(ref.sourceId, ref.path) as { id: string } | undefined
      return row?.id ?? null
    }

    const result: LibraryImportResult = {
      playlistsCreated: 0,
      playlistsMatched: 0,
      tracksAdded: 0,
      tracksMissing: 0,
      favoritesAdded: 0,
      favoritesExisting: 0
    }

    runInTransaction(this.db, () => {
      for (const playlist of data.playlists) {
        const name = typeof playlist?.name === 'string' ? playlist.name.trim() : ''
        if (!name || !Array.isArray(playlist.tracks)) continue
        const existing = this.db.prepare(
          'SELECT id FROM playlists WHERE name = ? LIMIT 1'
        ).get(name) as { id: string } | undefined
        // 备份里带了封面/描述才写回，旧备份不带这两个字段时不动现有歌单。
        const metadata: PlaylistMetadataInput = {}
        if (playlist.coverUrl !== undefined) metadata.coverUrl = playlist.coverUrl
        if (playlist.description !== undefined) metadata.description = playlist.description
        const playlistId = existing
          ? (result.playlistsMatched += 1, existing.id)
          : (result.playlistsCreated += 1, this.createPlaylist(name, metadata).id)
        if (existing && Object.keys(metadata).length > 0) {
          this.updatePlaylist(playlistId, metadata)
        }
        for (const ref of playlist.tracks) {
          const trackId = findTrackId(ref)
          if (!trackId) {
            result.tracksMissing += 1
            continue
          }
          const inPlaylist = this.db.prepare(
            'SELECT 1 FROM playlist_tracks WHERE playlist_id = ? AND track_id = ? LIMIT 1'
          ).get(playlistId, trackId)
          if (!inPlaylist) {
            this.addTrackToPlaylist(playlistId, trackId)
            result.tracksAdded += 1
          }
        }
      }
      for (const ref of data.favorites) {
        const trackId = findTrackId(ref)
        if (!trackId) {
          result.tracksMissing += 1
          continue
        }
        if (this.isFavorite(trackId)) {
          result.favoritesExisting += 1
        } else {
          this.addFavorite(trackId)
          result.favoritesAdded += 1
        }
      }
    })
    return result
  }

  saveSongInfo(input: SongMetaInput, track: TrackDetail | null, recognition: {
    title: string; artist: string; album: string; coverUrl: string | null
  }): SongMeta {
    return runInTransaction(this.db, () => {
      const meta = this.upsertSongMeta(input)
      if (meta.found && track) {
        const current = this.getTrackRow(track.id)
        if (current?.path === track.path && current.source_id === track.sourceId) {
          this.applyAiIdentification(track.id, recognition)
        }
      }
      return meta
    })
  }

  upsertSongMeta(input: SongMetaInput): SongMeta {
    const path = input.path.trim() || input.title.trim()
    const title = input.title.trim() || path
    if (!path || !title) throw new Error('歌曲路径或标题不能为空。')
    const now = Date.now()
    if (!input.found) {
      // 新检索未找到时保留此前的成功缓存：不覆盖、不删除，仅返回本次结果（不落库），响应语义不变。
      const existing = this.getSongMetaByPath(path)
      if (existing && existing.found) {
        return {
          id: existing.id,
          path,
          title,
          intro: input.intro,
          lyrics: input.lyricsBilingual.length > 0 ? input.lyricsBilingual : input.lyrics,
          lyricsBilingual: input.lyricsBilingual,
          source: input.source,
          model: input.model,
          found: false,
          reason: input.reason,
          updatedAt: now
        }
      }
    }
    const id = randomUUID()
    const lyricsBilingual = JSON.stringify(input.lyricsBilingual)
    this.db.prepare(`
      INSERT INTO song_meta (
        id, path, title, artist, album, cover_url, intro, lyrics, lyrics_bilingual, source, model, found, reason, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(path) DO UPDATE SET
        title = excluded.title,
        artist = excluded.artist,
        album = excluded.album,
        cover_url = excluded.cover_url,
        intro = excluded.intro,
        lyrics = CASE WHEN excluded.lyrics='' AND excluded.lyrics_bilingual='[]'
          THEN song_meta.lyrics ELSE excluded.lyrics END,
        lyrics_bilingual = CASE WHEN excluded.lyrics='' AND excluded.lyrics_bilingual='[]'
          THEN song_meta.lyrics_bilingual ELSE excluded.lyrics_bilingual END,
        source = excluded.source,
        model = excluded.model,
        found = excluded.found,
        reason = excluded.reason,
        updated_at = excluded.updated_at
    `).run(
      id,
      path,
      title,
      cleanIdentificationText(input.artist),
      cleanIdentificationText(input.album),
      trustedCoverUrl(input.coverUrl),
      input.intro,
      input.lyrics,
      lyricsBilingual,
      input.source,
      input.model,
      input.found ? 1 : 0,
      input.reason ?? null,
      now
    )
    const row = this.db.prepare(`
      SELECT id, path, title, artist, album, cover_url, intro, lyrics, lyrics_bilingual, source, model, found, reason, updated_at
      FROM song_meta WHERE path = ? LIMIT 1
    `).get(path) as SongMetaDbRow | undefined
    if (!row) throw new Error('无法保存歌曲信息。')
    const research = readResearch(input.research)
    if (research) {
      // Optional v9 extension. Older applications can still write song_meta,
      // so only read a companion row with the exact same update timestamp.
      this.db.exec(`CREATE TABLE IF NOT EXISTS song_research (
        song_id TEXT PRIMARY KEY REFERENCES song_meta(id) ON DELETE CASCADE,
        updated_at INTEGER NOT NULL, data TEXT NOT NULL)`)
      this.db.prepare(`INSERT OR REPLACE INTO song_research(song_id, updated_at, data) VALUES (?, ?, ?)`)
        .run(row.id, row.updated_at, JSON.stringify(research))
    } else if (this.hasResearchTable()) {
      this.db.prepare('DELETE FROM song_research WHERE song_id = ?').run(row.id)
    }
    return { ...songMetaFromRow(row), ...(research ? { research } : {}) }
  }

  private hasResearchTable(): boolean {
    return !!this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='song_research'").get()
  }

  private savedSong(row?: SongMetaDbRow): SongMeta | null {
    if (!row) return null
    const meta = songMetaFromRow(row)
    if (!this.hasResearchTable()) return meta
    const extra = this.db.prepare('SELECT data FROM song_research WHERE song_id = ? AND updated_at = ?')
      .get(row.id, row.updated_at) as { data: string } | undefined
    if (extra) {
      try { meta.research = readResearch(JSON.parse(extra.data)) } catch { /* Legacy fields remain readable. */ }
    }
    return meta
  }

  getSongMeta(identifier: string): SongMeta | null {
    const value = identifier.trim()
    if (!value) return null
    const track = this.getTrackRow(value)
    if (track) {
      const meta = this.getSongMetaByPath(track.path)
      const own = meta?.source && meta.source !== track.source_id ? null : meta
      if (own?.found || !track.shared_info || track.source_id !== 'baidu') return own
      try {
        const info = JSON.parse(track.shared_info)
        if (typeof info?.intro !== 'string' || !Number.isSafeInteger(info.updatedAt)) return own
        const lines: SongLyricsLine[] = Array.isArray(info.lines) ? info.lines.filter((line: SongLyricsLine) =>
          typeof line?.original === 'string' && typeof line?.translated === 'string') : []
        return {
          id: track.id, path: track.path, title: track.title, artist: track.artist, album: track.album,
          coverUrl: trustedCoverUrl(track.cover_url), intro: info.intro, research: readResearch(info.research),
          lyrics: lines.length ? lines : '', lyricsBilingual: lines,
          source: track.source_id, model: 'Corner Web', found: true, updatedAt: info.updatedAt
        }
      } catch { return own }
    }
    const row = this.db.prepare(`
      SELECT id, path, title, artist, album, cover_url, intro, lyrics, lyrics_bilingual, source, model, found, reason, updated_at
      FROM song_meta
      WHERE id = ? OR path = ? OR title = ?
      ORDER BY updated_at DESC
      LIMIT 1
    `).get(value, value, value) as SongMetaDbRow | undefined
    return this.savedSong(row)
  }

  private getSongMetaByPath(path: string): SongMeta | null {
    const row = this.db.prepare(`
      SELECT id, path, title, artist, album, cover_url, intro, lyrics, lyrics_bilingual, source, model, found, reason, updated_at
      FROM song_meta WHERE path = ? LIMIT 1
    `).get(path) as SongMetaDbRow | undefined
    return this.savedSong(row)
  }

  // ---- 歌曲检索任务（song_info_tasks）持久化 ----

  insertSongInfoTask(input: SongInfoTaskInput): SongInfoTask {
    const id = randomUUID()
    const now = Date.now()
    this.db.prepare(`
      INSERT INTO song_info_tasks (
        id, track_id, prompt, path, title, artist, source, model, status, started_at,
        finished_at, tool_call_count, current_tool, message, result_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'running', ?, NULL, 0, NULL, NULL, NULL)
    `).run(
      id,
      input.trackId,
      input.prompt,
      input.path,
      input.title,
      input.artist,
      input.source,
      input.model,
      now
    )
    const task = this.getSongInfoTask(id)
    if (!task) throw new Error('无法创建检索任务。')
    return task
  }

  getSongInfoTask(id: string): SongInfoTask | null {
    const row = this.db.prepare(`
      SELECT ${SONG_INFO_TASK_SUMMARY_COLUMNS} FROM song_info_tasks WHERE id = ? LIMIT 1
    `).get(id) as SongInfoTaskSummaryRow | undefined
    return row ? songInfoTaskFromRow(row) : null
  }

  getSongInfoTaskRow(id: string): SongInfoTaskRow | null {
    const row = this.db.prepare(`
      SELECT ${SONG_INFO_TASK_COLUMNS} FROM song_info_tasks WHERE id = ? LIMIT 1
    `).get(id) as SongInfoTaskRow | undefined
    return row ?? null
  }

  /** 全部运行中 + 最近 100 条已结束（按结束时间倒序；rowid 作稳定 tie-breaker）。 */
  listSongInfoTasks(): SongInfoTask[] {
    const running = this.db.prepare(`
      SELECT ${SONG_INFO_TASK_SUMMARY_COLUMNS} FROM song_info_tasks
      WHERE status = 'running' ORDER BY started_at DESC, rowid DESC
    `).all() as unknown as SongInfoTaskSummaryRow[]
    const finished = this.db.prepare(`
      SELECT ${SONG_INFO_TASK_SUMMARY_COLUMNS} FROM song_info_tasks
      WHERE status != 'running' ORDER BY finished_at DESC, rowid DESC LIMIT 100
    `).all() as unknown as SongInfoTaskSummaryRow[]
    return [...running, ...finished].map(songInfoTaskFromRow)
  }

  findRunningSongInfoTaskByTrack(trackId: string): SongInfoTask | null {
    const row = this.db.prepare(`
      SELECT ${SONG_INFO_TASK_SUMMARY_COLUMNS} FROM song_info_tasks
      WHERE track_id = ? AND status = 'running' ORDER BY started_at DESC, rowid DESC LIMIT 1
    `).get(trackId) as SongInfoTaskSummaryRow | undefined
    return row ? songInfoTaskFromRow(row) : null
  }

  updateSongInfoTaskProgress(id: string, toolCallCount: number, currentTool: string | null): void {
    this.db.prepare(`
      UPDATE song_info_tasks SET tool_call_count = ?, current_tool = ?
      WHERE id = ? AND status = 'running'
    `).run(toolCallCount, currentTool, id)
  }

  /** 仅 running → 终态；返回是否实际转换（并发安全）。 */
  finishSongInfoTask(
    id: string,
    status: SongInfoTaskStatus,
    finishedAt: number,
    message: string | null,
    resultJson: string | null
  ): boolean {
    const info = this.db.prepare(`
      UPDATE song_info_tasks
      SET status = ?, finished_at = ?, message = ?, result_json = ?, current_tool = NULL
      WHERE id = ? AND status = 'running'
    `).run(status, finishedAt, message, resultJson, id)
    return info.changes > 0
  }

  setSongInfoTaskMessage(id: string, message: string): void {
    this.db.prepare('UPDATE song_info_tasks SET message = ? WHERE id = ?').run(message, id)
  }

  /** 删除已结束任务（running 不删）；不影响 song_meta 缓存。 */
  deleteSongInfoTask(id: string): boolean {
    const info = this.db.prepare(`
      DELETE FROM song_info_tasks WHERE id = ? AND status != 'running'
    `).run(id)
    return info.changes > 0
  }

  /** 上一进程遗留的 running 任务不可能继续，标记为 interrupted。 */
  interruptRunningSongInfoTasks(now: number, message: string): number {
    const info = this.db.prepare(`
      UPDATE song_info_tasks
      SET status = 'interrupted', finished_at = ?, message = ?, current_tool = NULL
      WHERE status = 'running'
    `).run(now, message)
    return Number(info.changes)
  }

  /** 任务结果快照（原始检索结果）；无快照或损坏返回 null。 */
  getSongInfoTaskResult(id: string): SongMeta | null {
    const row = this.db.prepare('SELECT result_json FROM song_info_tasks WHERE id = ? LIMIT 1').get(id) as
      | { result_json: string | null }
      | undefined
    if (!row?.result_json) return null
    try {
      const parsed = JSON.parse(row.result_json) as SongMeta
      if (parsed?.research) parsed.research = readResearch(parsed.research)
      return parsed && typeof parsed === 'object' && typeof parsed.title === 'string' ? parsed : null
    } catch {
      return null
    }
  }
}

function runInTransaction<T>(db: LibraryDatabase, fn: () => T): T {
  db.exec('SAVEPOINT corner_write')
  try {
    const result = fn()
    db.exec('RELEASE corner_write')
    return result
  } catch (error) {
    db.exec('ROLLBACK TO corner_write; RELEASE corner_write')
    throw error
  }
}

function normalizeRootPrefix(rootPath: string): string {
  if (rootPath === '/') return '/'
  return rootPath.replace(/\/+$/, '') || '/'
}

function escapeLike(value: string): string {
  return value.replace(/[%_\\]/g, char => `\\${char}`)
}

function rootPathFilter(rootPath: string): { sql: string; params: string[] } {
  const root = normalizeRootPrefix(rootPath)
  if (root === '/') return { sql: "path LIKE '/%'", params: [] }
  return {
    sql: "(path = ? OR path LIKE ? ESCAPE '\\')",
    params: [root, `${escapeLike(root)}/%`]
  }
}
