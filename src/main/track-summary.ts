import { createHash } from 'node:crypto'
import { CATALOG_PREFIX } from './catalog-protocol'
import { trustedCoverUrl } from '../shared/cover-url'
import type { Track } from '../shared/ipc'
import type { TrackRow } from './library'

export const MANUAL_COVER = 8

export function hasIdentification(row: TrackRow): boolean {
  return Boolean(row.mb_recording_id || row.ai_identified_at != null ||
    row.enriched_source && row.enriched_source !== 'tags')
}

export function libraryCover(row: TrackRow): string | null {
  if (!(row.manual_song_fields & MANUAL_COVER) && row.cover_key && /^[a-f0-9]{64}$/.test(row.cover_key)) {
    const base = row.mirror_id || row.source_id === 'baidu' ? `app-media://${row.id}` : `./api/tracks/${row.id}`
    return `${base}/cover?v=${row.cover_key.slice(0, 16)}`
  }
  return trustedCoverUrl(row.cover_url)
}

export function trackPlaybackUrl(id: string): string {
  return `app-media://${id}/audio`
}

export function rowToTrack(row: TrackRow): Track {
  return {
    id: row.id,
    ...(row.source_id === 'local' ? {
      localDeleteVersion: createHash('sha256').update(JSON.stringify([
        row.id, row.path, row.size, row.modified_at, row.title, row.artist, row.track_kind,
        row.audio_issue, Boolean(row.is_alias), Boolean(row.missing_file)
      ])).digest('hex')
    } : {}),
    title: row.title,
    artist: row.artist,
    durationSec: row.actual_duration ?? row.duration_sec,
    ...(row.is_alias ? { audioIssue: 'duplicate' as const }
      : row.missing_file ? { audioIssue: 'missing' as const }
      : row.source_id === 'local' && row.size === 0 ? { audioIssue: 'empty' as const }
      : row.audio_issue ? { audioIssue: row.audio_issue } : {}),
    sourceId: row.source_id,
    ...(row.mirror_id ? { fromWeb: true } : {}),
    ...(row.mirror_id?.startsWith(CATALOG_PREFIX) ? { viaTailscale: true } : {}),
    playbackUrl: trackPlaybackUrl(row.id),
    identified: hasIdentification(row),
    album: row.album ?? null,
    kind: row.track_kind ?? 'unknown',
    coverUrl: libraryCover(row)
  }
}
