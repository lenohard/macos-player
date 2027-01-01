import { useRef, useState } from 'react'
import type { Track } from '@shared/ipc'
import AppDialog from '../AppDialog'
import ActionNotice from '../ActionNotice'
import { indexOnly, issueLabel } from '../LibraryStatus'

type Props = {
  tracks: Track[]
  favorites: ReadonlySet<string>
  remove(track: Track): Promise<void>
  onRemoved(tracks: Track[], failed: number): void
  onClose(): void
}

/** Snapshot the actual rows the user saw. Never expand a filter after confirmation. */
export default function LocalDeleteDialog({ tracks, favorites, remove, onRemoved, onClose }: Props) {
  const [remaining, setRemaining] = useState(tracks)
  const [progress, setProgress] = useState<number | null>(null)
  const [errors, setErrors] = useState<Map<string, string>>(new Map())
  const running = useRef(false)
  const busy = progress != null
  const count = remaining.length
  const files = remaining.filter(track => !indexOnly(track)).length
  const liked = remaining.filter(track => favorites.has(track.id)).length
  const label = !files ? '移除记录' : files === count ? '移至废纸篓' : '确认删除'
  async function confirm() {
    if (running.current) return
    running.current = true
    setProgress(0)
    const removed: Track[] = []
    const failed = new Map<string, string>()
    try {
      for (const track of remaining) {
        try {
          await remove(track)
          removed.push(track)
        } catch (error) {
          failed.set(track.id, error instanceof Error ? error.message : '请求失败，请刷新后核对。')
        }
        setProgress(removed.length + failed.size)
      }
      onRemoved(removed, failed.size)
      if (!failed.size) { onClose(); return }
      setRemaining(remaining.filter(t => failed.has(t.id)))
      setErrors(failed)
    } finally {
      setProgress(null)
      running.current = false
    }
  }
  return <AppDialog title={files ? '删除本地曲目' : '移除曲库记录'} busy={busy} compact onClose={onClose} footer={<>
    <button type="button" className="quiet-button" onClick={onClose} disabled={busy}>{errors.size ? '关闭' : '取消'}</button>
    <button type="button" className="quiet-button danger" onClick={() => void confirm()} disabled={busy}>
      {busy ? `正在处理 ${progress}/${count}` : errors.size ? `重试 ${count} 项` : label}
    </button>
  </>}>
    <div className="web-delete-confirm">
      {!!errors.size && <ActionNotice title={`${errors.size} 项未能处理，请核对下列记录`} />}
      {!!files && <p>将 <strong>{files} 个音频文件</strong>移至 Mac mini 的废纸篓，从本地曲库移除。可从废纸篓恢复。</p>}
      {files < count && <p>仅移除 <strong>{count - files} 条重复或失效路径</strong>，保留原音频文件。</p>}
      <ul className="web-delete-items">
        {remaining.map(track => <li key={track.id}>
          <b>{track.title}</b>
          <span>{[track.artist, track.album, track.audioIssue && issueLabel[track.audioIssue],
            favorites.has(track.id) && '已喜欢', files > 0 && files < count && (indexOnly(track) ? '仅移除记录' : '废纸篓')].filter(Boolean).join(' · ')}</span>
          {errors.has(track.id) && <strong>{errors.get(track.id)}</strong>}
        </li>)}
      </ul>
      <p>{liked > 0 && `其中 ${liked} 首已喜欢。`}百度网盘中的文件不会改动。</p>
    </div>
  </AppDialog>
}
