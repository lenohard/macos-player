import { useState } from 'react'
import type { AutoIdentificationPending } from '@shared/ipc'
import ActionNotice from '../ActionNotice'
import AppDialog from '../AppDialog'
import IdentificationCandidates, { formatDuration } from '../IdentificationCandidates'
import type { AutoIdentificationResolution } from './useAutoIdentification'

type Resolve = (trackId: string, recordingId: string | null) => Promise<string | null>

function revealError(node: HTMLDivElement | null) {
  node?.scrollIntoView({ block: 'nearest' })
}

function PendingIdentification({ item, resolving, onResolve }: {
  item: AutoIdentificationPending
  resolving: AutoIdentificationResolution | null
  onResolve: Resolve
}) {
  // 不预选：必须由用户显式选择并确认后才写库。
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const busy = resolving !== null
  const resolvingThis = resolving?.trackId === item.trackId
  const saving = resolvingThis && resolving.recordingId !== null
  const [failure, setFailure] = useState<string | null>(null)
  // resolve 只接收录音编号，按存储顺序匹配第一项。展示相同的可选集合。
  const candidates = item.result.candidates.filter((candidate, index, all) =>
    all.findIndex(other => other.id === candidate.id) === index)
  const selected = candidates.find(candidate => candidate.id === selectedId)

  function select(id: string | null) {
    setFailure(null)
    setSelectedId(id)
  }

  async function resolve(recordingId: string | null) {
    setFailure(null)
    setFailure(await onResolve(item.trackId, recordingId))
  }

  return (
    <section className="web-auto-pending" data-testid="auto-identification-pending" data-track-id={item.trackId}>
      <header className="web-auto-pending-heading">
        <div><strong>{item.title}</strong><span>{item.artist || '未知艺术家'}</span></div>
        <button type="button" className="quiet-button" data-testid="auto-identification-ignore"
          data-track-id={item.trackId} aria-label={`忽略：${item.title}`} disabled={busy}
          onClick={() => void resolve(null)}>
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
      {candidates.length > 0 && (
        <details className="web-auto-candidates">
          <summary>查看候选（{candidates.length}）</summary>
          {candidates.length < item.result.candidates.length && (
            <p className="ai-field-note">同一录音编号有多条结果，仅显示可保存的第一项。</p>
          )}
          <IdentificationCandidates result={{ ...item.result, candidates }} selectedId={selectedId} onSelect={select}
            disabled={busy} label={`${item.title} 的识别候选`} />
          <p className="ai-field-note">选择一个候选并确认后才会写入音乐库，不改动音频文件；不选择则保持原样。</p>
          <div className="mb-identify-methods web-auto-confirm">
            <button type="button" className="primary-button" data-testid="auto-identification-confirm"
              data-track-id={item.trackId} disabled={busy || !selected}
              onClick={() => { if (selected) void resolve(selected.id) }}>
              {saving ? '保存中…' : '确认使用所选结果'}
            </button>
            <button type="button" className="quiet-button" data-testid="auto-identification-cancel"
              data-track-id={item.trackId} disabled={busy || !selected}
              onClick={() => select(null)}>取消选择</button>
          </div>
        </details>
      )}
      {failure && (
        <div ref={revealError} className="web-auto-confirm">
          <ActionNotice title="自动识别操作未完成" message={failure} onDismiss={() => setFailure(null)} />
        </div>
      )}
    </section>
  )
}

export default function AutoIdentificationReview({ pending, resolving, error, onResolve, onClose, onRefresh, onDismissError }: {
  pending: AutoIdentificationPending[]
  resolving: AutoIdentificationResolution | null
  error: string | null
  onResolve: Resolve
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
        <p className="web-auto-review-intro">这些曲目仍保留原有曲名和艺术家，不会自动覆盖。展开「查看候选」、选择一个候选并点「确认使用所选结果」后才会写入音乐库；不选择就保持原样。可忽略无需保留的条目，或直接完成。</p>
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
