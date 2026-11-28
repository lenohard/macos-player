import { useEffect, useRef, useState } from 'react'
import type {
  IPCApi,
  MusicBrainzCandidate,
  TrackDetail,
  TrackIdentificationMethod,
  TrackIdentificationResult
} from '@shared/ipc'
import ActionNotice, { problemHint } from './ActionNotice'
import AppDialog from './AppDialog'
import CoverImage from './CoverImage'

type IdentifyApi = Pick<IPCApi, 'musicBrainzLookup' | 'trackApplyIdentification'>

interface MusicBrainzIdentifyProps {
  detail: TrackDetail | null
  api?: IdentifyApi
  onApplied(detail: TrackDetail): void
}

function formatDuration(seconds: number | null): string {
  if (seconds == null || !Number.isFinite(seconds) || seconds < 0) return '未知'
  const minutes = Math.floor(seconds / 60)
  const remaining = Math.floor(seconds % 60)
  return `${minutes}:${remaining.toString().padStart(2, '0')}`
}

function durationHint(localSec: number | null, candidateSec: number | null): string {
  if (localSec === null || candidateSec === null) return '时长未知'
  const diff = Math.abs(localSec - candidateSec)
  if (diff <= 2) return '时长一致'
  return `时长差 ${diff} 秒`
}

/**
 * MusicBrainz 识别：候选检索不写库，用户点「使用此结果」后才写入
 * 标题/艺术家/专辑/封面/recording id 等字段。
 */
export default function MusicBrainzIdentify({ detail, api = window.api, onApplied }: MusicBrainzIdentifyProps) {
  const [open, setOpen] = useState(false)
  const [loading, setLoading] = useState(false)
  const [requestedMethod, setRequestedMethod] = useState<TrackIdentificationMethod>('fingerprint')
  const [error, setError] = useState<string | null>(null)
  const [result, setResult] = useState<TrackIdentificationResult | null>(null)
  const [applyingId, setApplyingId] = useState<string | null>(null)
  const [applied, setApplied] = useState<string | null>(null)
  const requestGenerationRef = useRef(0)
  const lookupInFlightRef = useRef(false)
  const applyInFlightRef = useRef(false)
  const detailId = detail?.id
  const defaultMethod: TrackIdentificationMethod = 'fingerprint'

  useEffect(() => {
    requestGenerationRef.current += 1
    lookupInFlightRef.current = false
    applyInFlightRef.current = false
    setOpen(false)
    setLoading(false)
    setError(null)
    setResult(null)
    setApplyingId(null)
    setApplied(null)
    return () => { requestGenerationRef.current += 1 }
  }, [detailId])

  async function runLookup(method: TrackIdentificationMethod = defaultMethod): Promise<void> {
    const trackId = detail?.id
    if (!trackId || applyInFlightRef.current) return
    const generation = ++requestGenerationRef.current
    lookupInFlightRef.current = true
    setRequestedMethod(method)
    setLoading(true)
    setError(null)
    setApplied(null)
    try {
      const found = await api.musicBrainzLookup(trackId, method)
      if (generation !== requestGenerationRef.current) return
      setResult(found)
    } catch (problem) {
      if (generation !== requestGenerationRef.current) return
      const message = problem instanceof Error ? problem.message.replace(/^Error invoking remote method '[^']+': (?:Error: )?/, '') : ''
      setError(message || problemHint(problem))
      setResult(null)
    } finally {
      if (generation === requestGenerationRef.current) {
        lookupInFlightRef.current = false
        setLoading(false)
      }
    }
  }

  async function applyCandidate(candidate: MusicBrainzCandidate): Promise<void> {
    const trackId = detail?.id
    if (!trackId || applyInFlightRef.current || lookupInFlightRef.current) return
    const generation = requestGenerationRef.current
    applyInFlightRef.current = true
    setApplyingId(candidate.id)
    setError(null)
    try {
      const updated = await api.trackApplyIdentification(trackId, {
        recordingId: candidate.id,
        releaseId: candidate.releaseId,
        artistId: candidate.artistId,
        album: candidate.album,
        coverUrl: candidate.coverUrl,
        score: candidate.score,
        title: candidate.title,
        artist: candidate.artist
      })
      if (generation !== requestGenerationRef.current) return
      onApplied(updated)
      setApplied(candidate.title || '未知曲名')
      setOpen(false)
    } catch (problem) {
      if (generation === requestGenerationRef.current) setError(problemHint(problem))
    } finally {
      if (generation === requestGenerationRef.current) {
        applyInFlightRef.current = false
        setApplyingId(null)
      }
    }
  }

  function openDialog(): void {
    setOpen(true)
    if (!result && !loading) void runLookup(defaultMethod)
  }

  if (!detail) return null

  return (
    <>
      <div className="mb-identify-header">
        <div>
          <h3>歌曲识别</h3>
          <p className="ai-field-note">
            {detail.identifiedAt
              ? `已识别于 ${new Date(detail.identifiedAt).toLocaleString()}`
              : '预览文字或音频识别候选，确认后保存专辑、封面与编号。'}
          </p>
        </div>
        <button type="button" className={detail.identifiedAt ? 'quiet-button' : 'primary-button'}
          onClick={openDialog} disabled={loading}>
          {detail.identifiedAt ? '重新识别' : '识别歌曲'}
        </button>
      </div>
      {detail.identifiedAt && (
        <dl className="detail-meta">
          <div className="detail-meta-row">
            <dt>专辑</dt>
            <dd>{detail.album ?? '未知'}</dd>
          </div>
          <div className="detail-meta-row">
            <dt>MB 编号</dt>
            <dd className="detail-mono">{detail.mbRecordingId ?? '无'}</dd>
          </div>
          <div className="detail-meta-row">
            <dt>封面</dt>
            <dd>{detail.coverUrl ? '已保存' : '无'}</dd>
          </div>
        </dl>
      )}
      {applied && !open && (
        <ActionNotice title="已保存识别结果" message={applied} tone="success" onDismiss={() => setApplied(null)} />
      )}
      {open && (
        <AppDialog title="歌曲识别" onClose={() => setOpen(false)} footer={
          <>
            <button type="button" className="quiet-button" onClick={() => void runLookup('text')}
              disabled={applyingId !== null}>MusicBrainz 文字搜索</button>
            <button type="button" className="primary-button" onClick={() => void runLookup('fingerprint')}
              disabled={applyingId !== null}>AcoustID 音频指纹</button>
          </>
        }>
          <div className="mb-identify">
            <p className="ai-field-note">
              候选仅供预览，确认后才写入音乐库，不改动音频文件标签。分数仅供排序参考。
            </p>
            <p className="ai-field-note">
              音频识别会临时读取或下载音频；AcoustID 只接收指纹和时长，不接收原始音频。它识别的是录音，同一录音可能对应多个专辑。
            </p>
            {error && (
              <ActionNotice title="歌曲识别失败" message={error}
                action={{ label: '重试', run: () => void runLookup(requestedMethod) }} onDismiss={() => setError(null)} />
            )}
            {loading && (
              <div className="mb-identify-loading" role="status">
                <span className="notice-spinner" aria-hidden="true" />
                <strong>{requestedMethod === 'fingerprint'
                  ? '正在读取音频并识别指纹…'
                  : requestedMethod === 'text' ? '正在用文字搜索…' : '正在识别歌曲…'}</strong>
              </div>
            )}
            {!loading && result?.matchedBy && (
              <p className="ai-field-note mb-identify-result-note">
                本次方式：{result.matchedBy === 'fingerprint' ? '音频指纹' : '文字搜索'}
              </p>
            )}
            {!loading && result?.notice && (
              <p className="ai-field-note mb-identify-result-note" role="status">{result.notice}</p>
            )}
            {!loading && result?.candidates.length === 0 && (
              <p className="song-info-empty">{result.matchedBy === 'fingerprint'
                ? '音频识别没有找到候选，可改用文字搜索。'
                : '没有找到候选结果，可换一种识别方式重试。'}</p>
            )}
            {!loading && result && result.candidates.length > 0 && (
              <ol className="mb-identify-list">
                {result.candidates.map(candidate => (
                  <li key={candidate.id}>
                    <CoverImage className="mb-candidate-cover" fallbackClassName="mb-candidate-cover-empty"
                      src={candidate.coverUrl} loading="lazy" />
                    <div className="mb-candidate-copy">
                      <strong>{candidate.title || '未知曲名'}</strong>
                      <span>{candidate.artist || '未知艺术家'}</span>
                      <span className="mb-candidate-meta">
                        {candidate.album || '未知专辑'} · {candidate.firstReleaseDate || '发行日期未知'}
                      </span>
                      <span className="mb-candidate-meta">
                        当前 {formatDuration(result.localDurationSec)} · 候选 {formatDuration(candidate.durationSec)}
                        {' · '}
                        {durationHint(result.localDurationSec, candidate.durationSec)}
                        {' · '}
                        匹配分 {candidate.score}
                      </span>
                    </div>
                    <button type="button" className="quiet-button"
                      disabled={applyingId !== null}
                      onClick={() => void applyCandidate(candidate)}>
                      {applyingId === candidate.id ? '保存中…' : '使用此结果'}
                    </button>
                  </li>
                ))}
              </ol>
            )}
          </div>
        </AppDialog>
      )}
    </>
  )
}
