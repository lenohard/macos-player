import { lstatSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { readResearch, visibleResearch } from '../shared/song-research'
import { MANUAL_COVER } from './track-summary'
import { readCachedCover } from './cover-cache'
import { catalogData, catalogIndexRevision, catalogKey, catalogRevision, type CatalogData, type CatalogEntry } from './catalog-protocol'

type Row = CatalogData & {
  research?: string | null
  remoteId: string
  size: number
  modifiedAt: number
  evidenceJson: string | null
  manualText: string | null
  actualDuration: number | null
  intro: string | null
  lines: string | null
  infoUpdatedAt: number | null
}

// Only the publisher on the host uses this projection. No path or provider ID leaves it.
// Restrict it to the configured Baidu root and to version-bound Web matches (including
// retained ones). A remote client can never be republished as another source.
const selectTracks = (hasResearch: boolean): string => `SELECT t.remote_id AS remoteId, t.size, t.modified_at AS modifiedAt,
    ${hasResearch ? 'r.data' : 'NULL'} AS research,
    t.title, t.artist, t.album, t.cover_url AS coverUrl,
    CASE WHEN t.cover_url IS e.cached_cover_url AND (t.manual_song_fields & ${MANUAL_COVER}) = 0 THEN e.cover_key END AS coverKey,
    t.manual_lyrics AS manualText, COALESCE(t.manual_lyrics, e.local_lyrics, NULLIF(s.lyrics, '')) AS lyrics,
    COALESCE(e.actual_duration, t.duration_sec) AS durationSec, e.actual_duration AS actualDuration,
    COALESCE(e.manual_kind, e.detected_kind, 'unknown') AS kind, COALESCE(e.sample_count, 0) AS sampleCount,
    CASE WHEN t.mb_recording_id IS NOT NULL OR t.ai_identified_at IS NOT NULL THEN 'catalog'
      ELSE COALESCE(e.source, 'tags') END AS source, e.audio_issue AS audioIssue, e.evidence_json AS evidenceJson,
    CASE WHEN (t.manual_song_fields & 7) = 0 THEN e.search_aliases END AS searchAliases,
    s.intro, s.lyrics_bilingual AS lines, s.updated_at AS infoUpdatedAt
  FROM tracks t JOIN track_enrichment e ON e.track_id = t.id AND e.size = t.size AND e.modified_at = t.modified_at
  LEFT JOIN song_meta s ON s.path = t.path AND s.source = 'baidu' AND s.found = 1
  ${hasResearch ? 'LEFT JOIN song_research r ON r.song_id = s.id AND r.updated_at = s.updated_at' : ''}
  WHERE t.source_id = 'baidu' AND t.is_deleted = 0 AND t.size > 0 AND t.remote_id IS NOT NULL
    AND length(e.mirror_id) = 36 AND e.mirror_id NOT GLOB '*[^0-9a-f-]*'
    AND substr(t.path, 1, length(?)) = ? ORDER BY t.remote_id`

function decode(value: string | null): unknown {
  if (!value) return
  try { return JSON.parse(value) } catch { return }
}

export interface CatalogSnapshot {
  revision: string
  entries: CatalogEntry[]
  rows: Map<string, CatalogData>
}

function snapshot(database: DatabaseSync, prefix: string): CatalogSnapshot {
  const rows = new Map<string, CatalogData>()
  const entries: CatalogEntry[] = []
  const hasResearch = !!database.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='song_research'").get()
  for (const row of database.prepare(selectTracks(hasResearch)).iterate(prefix, prefix) as unknown as Iterable<Row>) {
    const key = catalogKey(row)
    if (!key) continue
    const saved = decode(row.evidenceJson) as Record<string, unknown> | null
    const lines = row.manualText == null ? decode(row.lines) : undefined
    const info = (row.infoUpdatedAt == null ? saved?.sharedInfo
      : { intro: row.intro, lines, updatedAt: row.infoUpdatedAt, research: decode(row.research ?? null) }) as Record<string, unknown> | undefined
    const sharedInfo = info && { ...info, lines: row.manualText == null ? info.lines : [],
      research: visibleResearch(readResearch(info.research), row.manualText, row.kind) }
    const lyrics = row.lyrics ?? (Array.isArray(lines) ? lines.map(line => line?.original).join('\n') : undefined)
    const item = catalogData({ ...row, lyrics, evidence: { ...saved, sharedInfo,
      measured: !!row.actualDuration, soniox: row.manualText == null ? saved?.soniox : saved?.manualTiming } })
    if (!item) continue
    if (rows.has(key)) throw new Error('Ambiguous recording')
    rows.set(key, item)
    entries.push([key, catalogRevision(item)])
  }
  const revision = catalogIndexRevision(entries)
  return { revision, entries, rows }
}

/** Explicitly read-only companion to the desktop LibraryService. No migrations, no Web database. */
export class CatalogLibrary {
  private readonly database: DatabaseSync
  private readonly prefix: string
  private cache?: { version: number; snapshot: CatalogSnapshot }

  constructor(file: string, root: string, private readonly covers: string[]) {
    if (!/^\/[^/]+(?:\/[^/]+)*$/.test(root) || root.split('/').some(x => x === '.' || x === '..') ||
        realpathSync(file) !== file || !lstatSync(file).isFile()) throw new Error('Invalid catalog configuration')
    this.prefix = root + '/'
    this.database = new DatabaseSync(file, { readOnly: true })
    this.database.exec('PRAGMA query_only=ON; PRAGMA busy_timeout=2000; PRAGMA trusted_schema=OFF')
    if (this.database.prepare('SELECT version FROM schema_meta').get()?.version !== 9) {
      this.database.close()
      throw new Error('Unsupported catalog schema')
    }
  }

  current(): CatalogSnapshot {
    const version = Number(this.database.prepare('PRAGMA data_version').get()!.data_version)
    if (this.cache?.version !== version) this.cache = { version, snapshot: snapshot(this.database, this.prefix) }
    return this.cache.snapshot
  }

  async thumbnail(key: string, version: string): Promise<Buffer | null> {
    const cover = this.current().rows.get(key)?.coverKey
    if (!cover || version !== cover.slice(0, 16)) return null
    for (const directory of this.covers) {
      const file = join(directory, cover + '.jpg')
      try {
        if (realpathSync(file) !== file) continue
        const image = await readCachedCover(file)
        if (image) return image
      } catch { /* Uncached thumbnails are optional. */ }
    }
    return null
  }

  close(): void { this.database.close() }
}
