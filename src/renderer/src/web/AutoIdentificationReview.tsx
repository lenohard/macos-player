import { useEffect, useState } from 'react'
import type { AutoIdentificationPending, AutoIdentificationTrack } from '@shared/ipc'
import ActionNotice from '../ActionNotice'
import AppDialog from '../AppDialog'
import MusicGlyph from '../MusicGlyph'
import IdentificationCandidates, { formatDuration } from '../IdentificationCandidates'
import type { AutoIdentificationResolution } from './useAutoIdentification'

type Resolve = (trackId: string, recordingId: string | null) => Promise<string | null>

export default function AutoIdentificationReview({ pending, resolving, error, onResolve, onClose, onRefresh, onDismissError }: {
  pending: AutoIdentificationPending[]
  resolving: AutoIdentificationResolution | null
  error: string | null
  onResolve: Resolve
  onClose(): void
  onRefresh(): Promise<void>
  onDismissError(): void
}) {
  const [index, setIndex] = useState(0)
  const [selection, select] = useState<{ track: string; id: string }>()
  const [failure, setFailure] = useState('')
  const cursor = Math.max(0, Math.min(index, pending.length - 1))
  const item = pending[cursor]
  const busy = !!resolving
  // Resolve identifies a recording by ID. Only its first available release can be applied.
  const candidates = item?.result.candidates.filter((candidate, i, all) =>
    all.findIndex(other => other.id === candidate.id) === i) ?? []
  const chosen = selection?.track === item?.trackId && candidates.find(row => row.id === selection?.id)
  useEffect(() => { setFailure(''); select(undefined) }, [item?.trackId])

  async function resolve(id: string | null) {
    if (!item || busy) return
    setFailure('')
    const message = await onResolve(item.trackId, id)
    if (message) setFailure(message)
    else select(undefined)
  }
  return (
    <AppDialog title="确认识别结果" onClose={onClose} footer={
      item ? <>
        <button type="button" className="quiet-button" data-testid="auto-identification-ignore"
          data-track-id={item.trackId} disabled={busy} onClick={() => void resolve(null)}>
          {resolving?.recordingId === null ? '忽略中…' : '忽略此曲'}
        </button>
        <button type="button" className="primary-button" data-testid="auto-identification-confirm"
          data-track-id={item.trackId} disabled={busy || !chosen} onClick={() => { if (chosen) void resolve(chosen.id) }}>
          {resolving?.recordingId ? '保存中…' : '采用所选版本'}
        </button>
      </> : <>
        <button type="button" className="quiet-button" disabled={busy} onClick={() => void onRefresh()}>刷新</button>
        <button type="button" className="primary-button" onClick={onClose}>完成</button>
      </>
    }>
      <div className="recognition-dialog" data-testid="auto-identification-dialog">
        {error && <ActionNotice title="无法更新识别记录" message={error} onDismiss={onDismissError}
          action={{ label: '刷新', run: () => void onRefresh() }} />}
        {item ? <section key={item.trackId} data-testid="auto-identification-pending" data-track-id={item.trackId}>
          {pending.length > 1 && <div className="recognition-pager">
            <button type="button" className="music-link" disabled={busy || !cursor}
              onClick={() => setIndex(cursor - 1)}>上一首</button>
            <span>{cursor + 1} / {pending.length} 首待确认</span>
            <button type="button" className="music-link" disabled={busy || cursor >= pending.length - 1}
              onClick={() => setIndex(cursor + 1)}>下一首</button>
          </div>}
          <div className="recognition-original">
            <div className="recognition-art"><MusicGlyph name="audio" size={22} /></div>
            <div><span>当前曲目</span><strong>{item.title}</strong><p>{item.artist || '未知艺术家'}</p></div>
            <time>{formatDuration(item.result.localDurationSec)}</time>
          </div>
          <p className="music-note">核对专辑和时长后选择版本。{item.result.notice || '关闭窗口会保留待确认记录。'}</p>
          <div className="recognition-count">
            <h3>候选录音 <span>{candidates.length}</span></h3>
            {chosen && <button type="button" className="music-link" data-testid="auto-identification-cancel"
              data-track-id={item.trackId} disabled={busy} onClick={() => select(undefined)}>取消选择</button>}
          </div>
          <IdentificationCandidates result={{ ...item.result, candidates }} selectedId={chosen ? chosen.id : null}
            onSelect={id => { setFailure(''); select({ track: item.trackId, id }) }}
            disabled={busy} label={item.title + ' 的识别候选'} />
          {failure && <div ref={node => node?.scrollIntoView({ block: 'nearest' })}>
            <ActionNotice title="无法保存选择" message={failure} onDismiss={() => setFailure('')} /></div>}
        </section> : <div className="recognition-none" role="status">
          <MusicGlyph name="check" size={24} /><strong>没有待确认的曲目</strong>
          <p className="music-note">自动识别遇到多个相近的版本时，会在这里等你选择。</p>
        </div>}
      </div>
    </AppDialog>
  )
}

export function UnmatchedTracks({ tracks, onOpen, onClose }: {
  tracks: AutoIdentificationTrack[]
  onOpen(id: string): Promise<void>
  onClose(): void
}) {
  const [limit, setLimit] = useState(50)
  const [failure, setFailure] = useState('')
  return <AppDialog title="未匹配的录音" onClose={onClose} footer={
    <button type="button" className="primary-button" onClick={onClose}>完成</button>
  }>
    <div className="recognition-dialog" data-testid="auto-identification-no-match-dialog">
      <p className="music-note">{!tracks.length ? '目前没有未匹配的曲目。'
        : '这 ' + tracks.length + ' 首曲目通过指纹和文字都没有找到匹配。打开曲目可手动补充资料。'}</p>
      {failure && <ActionNotice title="未能打开曲目" message={failure} onDismiss={() => setFailure('')} />}
      <ul className="unmatched-records">
        {tracks.slice(0, limit).map(track => <li key={track.trackId}>
          <button type="button" onClick={() => { void onOpen(track.trackId).then(onClose)
            .catch(() => setFailure('此曲目可能已经移出音乐库，请刷新后再试。')) }}>
            <span><strong>{track.title}</strong><small>{track.artist || '未知艺术家'}</small></span>
            <MusicGlyph name="next" />
          </button>
        </li>)}
      </ul>
      {tracks.length > limit && <button type="button" className="quiet-button" onClick={() => setLimit(limit + 50)}>显示更多</button>}
    </div>
  </AppDialog>
}
