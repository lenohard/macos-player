import type { AutoIdentificationPending } from '@shared/ipc'
import ActionNotice from '../ActionNotice'
import AppDialog from '../AppDialog'
import CoverImage from '../CoverImage'
import type { AutoIdentificationResolution } from './useAutoIdentification'

function formatDuration(seconds: number | null): string {
  if (seconds == null || !Number.isFinite(seconds) || seconds < 0) return '未知'
  return `${Math.floor(seconds / 60)}:${Math.floor(seconds % 60).toString().padStart(2, '0')}`
}

function PendingIdentification({ item, resolving, onResolve }: {
  item: AutoIdentificationPending
  resolving: AutoIdentificationResolution | null
  onResolve(trackId: string, recordingId: string | null): Promise<void>
}) {
  const busy = resolving !== null
  const resolvingThis = resolving?.trackId === item.trackId
  return (
    <section className="web-auto-pending" data-testid="auto-identification-pending" data-track-id={item.trackId}>
      <header className="web-auto-pending-heading">
        <div><strong>{item.title}</strong><span>{item.artist || '未知艺术家'}</span></div>
        <button type="button" className="quiet-button" data-testid="auto-identification-ignore"
          data-track-id={item.trackId} aria-label={`忽略：${item.title}`} disabled={busy}
          onClick={() => void onResolve(item.trackId, null)}>
          {resolvingThis && resolving.recordingId === null ? '忽略中…' : '忽略此曲'}
        </button>
      </header>
      <p className="web-auto-method">
        {item.result.matchedBy === 'text' ? '文字搜索' : '音频指纹'} · 本地时长 {formatDuration(item.result.localDurationSec)}
      </p>
      {item.result.notice && <p className="web-auto-result-notice">{item.result.notice}</p>}
      {item.result.incomplete && !item.result.notice && (
        <p className="web-auto-result-notice">指纹匹配不完整，请仔细核对候选。</p>
      )}
      {item.result.candidates.length === 0 ? (
        <p className="web-auto-no-candidates">没有找到候选，可忽略此曲并在详情页改用文字搜索。</p>
      ) : (
        <ol className="mb-identify-list" aria-label={`${item.title} 的识别候选`}>
          {item.result.candidates.map(candidate => (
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
                  候选 {formatDuration(candidate.durationSec)} · 匹配分 {candidate.score}
                </span>
              </div>
              <button type="button" className="quiet-button" data-testid="auto-identification-candidate"
                data-recording-id={candidate.id} aria-label={`使用候选：${candidate.title || '未知曲名'}`}
                disabled={busy} onClick={() => void onResolve(item.trackId, candidate.id)}>
                {resolvingThis && resolving.recordingId === candidate.id ? '保存中…' : '使用此结果'}
              </button>
            </li>
          ))}
        </ol>
      )}
    </section>
  )
}

export default function AutoIdentificationReview({ pending, resolving, error, onResolve, onClose, onRefresh, onDismissError }: {
  pending: AutoIdentificationPending[]
  resolving: AutoIdentificationResolution | null
  error: string | null
  onResolve(trackId: string, recordingId: string | null): Promise<void>
  onClose(): void
  onRefresh(): Promise<void>
  onDismissError(): void
}) {
  return (
    <AppDialog title="自动识别待确认" onClose={onClose} footer={
      <>
        <button type="button" className="quiet-button" disabled={resolving !== null}
          onClick={() => void onRefresh()}>刷新</button>
        <button type="button" className="primary-button" onClick={onClose}>完成</button>
      </>
    }>
      <div className="web-auto-review" data-testid="auto-identification-dialog">
        <p className="web-auto-review-intro">核对候选后保存，或忽略不匹配的曲目。操作后可继续审核下一首，不会改动音频文件。</p>
        {error && <ActionNotice title="自动识别操作未完成" message={error} onDismiss={onDismissError}
          action={{ label: '重试读取', run: () => void onRefresh() }} />}
        {pending.length === 0 ? (
          <div className="web-auto-review-empty" role="status">
            <span aria-hidden="true">✓</span><strong>没有待确认的曲目</strong>
            <p>开启自动识别后，播放未识别的音乐时会在后台查找候选。</p>
          </div>
        ) : (
          <div className="web-auto-pending-list">
            {pending.map(item => <PendingIdentification key={item.trackId} item={item}
              resolving={resolving} onResolve={onResolve} />)}
          </div>
        )}
      </div>
    </AppDialog>
  )
}
