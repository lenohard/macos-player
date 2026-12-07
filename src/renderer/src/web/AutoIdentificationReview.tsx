import type { AutoIdentificationPending } from '@shared/ipc'
import ActionNotice from '../ActionNotice'
import AppDialog from '../AppDialog'
import CoverImage from '../CoverImage'
import { formatDuration } from '../IdentificationCandidates'
import type { AutoIdentificationResolution } from './useAutoIdentification'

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
        未能确定 · {item.result.sources?.length
          ? item.result.sources.map(source => source === 'text' ? '文字搜索' : '音频指纹').join(' + ')
          : item.result.matchedBy === 'text' ? '文字搜索' : '音频指纹'} · 本地时长 {formatDuration(item.result.localDurationSec)}
      </p>
      {item.result.notice && <p className="web-auto-result-notice">{item.result.notice}</p>}
      {item.result.incomplete && !item.result.notice && (
        <p className="web-auto-result-notice">指纹匹配不完整，未能确定识别结果。</p>
      )}
      {item.result.candidates.length > 0 && (
        <details className="web-auto-candidates">
          <summary>查看候选（{item.result.candidates.length}）</summary>
          <ol className="mb-identify-list" aria-label={`${item.title} 的识别候选（仅供参考）`}>
            {item.result.candidates.map(candidate => (
              <li key={candidate.id}>
                <div className="mb-candidate-choice" style={{ cursor: 'default' }}>
                  <CoverImage className="mb-candidate-cover" fallbackClassName="mb-candidate-cover-empty"
                    src={candidate.coverUrl} loading="lazy" />
                  <div className="mb-candidate-copy">
                    <strong>{candidate.title || '未知曲名'}</strong>
                    <span>{candidate.artist || '未知艺术家'}</span>
                    <span className="mb-candidate-meta">
                      {candidate.album || '未知专辑'} · {candidate.firstReleaseDate || '发行日期未知'}
                    </span>
                    <span className="mb-candidate-meta">
                      候选 {formatDuration(candidate.durationSec)}
                      {candidate.score > 0 && ` · 匹配分 ${candidate.score}`}
                    </span>
                  </div>
                </div>
              </li>
            ))}
          </ol>
        </details>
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
    <AppDialog title="自动识别未能确定" onClose={onClose} footer={
      <>
        <button type="button" className="quiet-button" disabled={resolving !== null}
          onClick={() => void onRefresh()}>刷新</button>
        <button type="button" className="primary-button" onClick={onClose}>完成</button>
      </>
    }>
      <div className="web-auto-review" data-testid="auto-identification-dialog">
        <p className="web-auto-review-intro">这些曲目仍保留原有曲名和艺术家，不会自动覆盖。候选仅供参考，无需选择；可忽略无需保留的条目，或直接完成。</p>
        {error && <ActionNotice title="自动识别操作未完成" message={error} onDismiss={onDismissError}
          action={{ label: '重试读取', run: () => void onRefresh() }} />}
        {pending.length === 0 ? (
          <div className="web-auto-review-empty" role="status">
            <span aria-hidden="true">✓</span><strong>没有未能确定的曲目</strong>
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
