import { useId } from 'react'
import type { TrackIdentificationResult } from '@shared/ipc'
import CoverImage from './CoverImage'

function formatDuration(seconds: number | null): string {
  if (seconds == null || !Number.isFinite(seconds) || seconds < 0) return '未知'
  return `${Math.floor(seconds / 60)}:${Math.floor(seconds % 60).toString().padStart(2, '0')}`
}

function durationHint(localSec: number | null, candidateSec: number | null): string {
  if (localSec === null || candidateSec === null) return '时长未知'
  const diff = Math.abs(localSec - candidateSec)
  return diff <= 2 ? '时长一致' : `时长差 ${diff} 秒`
}

export { formatDuration }

export default function IdentificationCandidates({ result, selectedId, onSelect, disabled, label }: {
  result: TrackIdentificationResult
  selectedId: string | null
  onSelect(id: string): void
  disabled: boolean
  label: string
}) {
  const groupName = useId()
  return (
    <ol className="mb-identify-list" aria-label={label}>
      {result.candidates.map(candidate => (
        <li key={candidate.id}>
          <label className="mb-candidate-choice">
            <CoverImage className="mb-candidate-cover" fallbackClassName="mb-candidate-cover-empty"
              src={candidate.coverUrl} loading="lazy" />
            <span className="mb-candidate-copy">
              <strong>{candidate.title || '未知曲名'}</strong>
              <span>{candidate.artist || '未知艺术家'}</span>
              <span className="mb-candidate-meta">
                {candidate.album || '未知专辑'} · {candidate.firstReleaseDate || '发行日期未知'}
              </span>
              <span className="mb-candidate-meta">
                当前 {formatDuration(result.localDurationSec)} · 候选 {formatDuration(candidate.durationSec)}
                {' · '}{durationHint(result.localDurationSec, candidate.durationSec)}
                {candidate.score > 0 && ` · 匹配分 ${candidate.score}`}
              </span>
            </span>
            <input type="radio" name={groupName} checked={selectedId === candidate.id}
              aria-label={`选择：${candidate.title || '未知曲名'}${candidate.artist ? ` · ${candidate.artist}` : ''}`}
              disabled={disabled} onChange={() => onSelect(candidate.id)} />
          </label>
        </li>
      ))}
    </ol>
  )
}
