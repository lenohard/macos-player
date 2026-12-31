import { useId } from 'react'
import type { TrackIdentificationResult } from '@shared/ipc'
import CoverImage from './CoverImage'

export function formatDuration(seconds: number | null): string {
  if (seconds == null || !Number.isFinite(seconds) || seconds < 0) return '未知'
  return `${Math.floor(seconds / 60)}:${Math.floor(seconds % 60).toString().padStart(2, '0')}`
}

function durationHint(localSec: number | null, candidateSec: number | null): string {
  if (localSec == null || candidateSec == null) return ''
  const diff = Math.round(candidateSec - localSec)
  return Math.abs(diff) <= 2 ? '时长相符' : (diff < 0 ? '短 ' : '长 ') + Math.abs(diff) + ' 秒'
}

export default function IdentificationCandidates({ result, selectedId, onSelect, disabled, label }: {
  result: TrackIdentificationResult
  selectedId: string | null
  onSelect(id: string): void
  disabled: boolean
  label: string
}) {
  const groupName = useId()
  return (
    <ol className="recording-choices" aria-label={label}>
      {result.candidates.map(candidate => {
        const hint = durationHint(result.localDurationSec, candidate.durationSec)
        const album = [candidate.album, candidate.firstReleaseDate?.slice(0, 4)].filter(Boolean).join(' · ')
        return <li key={candidate.id}>
          <label className="recording-choice" data-selected={selectedId === candidate.id}>
            <CoverImage className="recognition-art" src={candidate.coverUrl} loading="lazy" />
            <span className="recording-description">
              <strong>{candidate.title || '未知曲名'}</strong>
              <span>{candidate.artist || '未知艺术家'}</span>
              {album && <small>{album}</small>}
              <span className="recording-diff">
                {candidate.durationSec != null && <time>{formatDuration(candidate.durationSec)}</time>}
                {hint && <span data-match={hint === '时长相符'}>{hint}</span>}
                {candidate.score > 0 && <span>匹配分 {Math.round(candidate.score)}</span>}
              </span>
            </span>
            <input type="radio" name={groupName} checked={selectedId === candidate.id}
              aria-label={`选择 ${candidate.title || '未知曲名'}${candidate.artist ? ' · ' + candidate.artist : ''}`}
              disabled={disabled} onChange={() => onSelect(candidate.id)} />
          </label>
        </li>
      })}
    </ol>
  )
}
