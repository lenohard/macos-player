import type { Track } from '@shared/ipc'
import { issueLabel } from './LibraryStatus'
import CoverImage from './CoverImage'
import { trackSourceLabel } from './sourceLabels'

const types = { song: '歌曲', instrumental: '纯音乐', unknown: '待判断' } as const

function tidy(text: string): string {
  return text.normalize('NFKD').toLowerCase().replace(/[\u0300-\u036f]/g, '').normalize('NFC')
}

export function matchesTrackQuery(track: Track, query: string): boolean {
  const words = tidy(query).split(/\s+/).filter(Boolean)
  const text = tidy([track.title, track.artist, track.album].join(' '))
  return words.every(word => Object.values<string>(types).includes(word)
    ? word === types[track.kind ?? 'unknown'] : text.includes(word))
}

export function songLabel(track: Track): string {
  return [track.title, track.artist, track.album, types[track.kind ?? 'unknown'], track.audioIssue && issueLabel[track.audioIssue], trackSourceLabel(track.sourceId)]
    .filter(Boolean).join('，')
}

export function LibrarySong({ track, duration, filePath }: { track: Track; duration?: string; filePath?: string }) {
  const credit = [track.artist, track.album].filter(Boolean).join(' · ')
  return (
    <span className="library-song">
      <CoverImage src={track.coverUrl} className="library-art" loading="lazy" />
      <span className="track-name-cell">
        <span className="track-title-line">
          <span className="track-name" title={track.title}>{track.title}</span>
          {track.kind === 'instrumental' && <span className="track-flag instrumental">纯音乐</span>}
          {track.audioIssue && <span className="track-flag excerpt">{issueLabel[track.audioIssue]}</span>}
        </span>
        {(credit || !filePath) && <span className="track-artist" title={credit || undefined}>
          {credit || trackSourceLabel(track.sourceId)}{duration && ' · ' + duration}
        </span>}
        {filePath && <bdi dir="ltr" className="track-artist" title={filePath}>{filePath}</bdi>}
      </span>
    </span>
  )
}
