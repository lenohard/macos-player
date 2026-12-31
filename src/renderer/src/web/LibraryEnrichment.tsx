import { useCallback, useEffect, useRef, useState } from 'react'
import type { EnrichmentStatus } from '@shared/ipc'
import ActionNotice from '../ActionNotice'
import type { CornerWebApi } from './api'

export function useLibraryEnrichment(api: CornerWebApi, visible: boolean, onChange: () => void) {
  const [status, setStatus] = useState<EnrichmentStatus>()
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const current = useRef<EnrichmentStatus>()
  const requestId = useRef(0)
  const changed = useRef(onChange)
  changed.current = onChange

  const refresh = useCallback(async (action?: 'start' | 'retry' | 'pause') => {
    const id = ++requestId.current
    if (action) setBusy(true)
    try {
      const next = await api.enrichment(action)
      if (requestId.current !== id) return
      const previous = current.current
      current.current = next
      setStatus(next)
      setError('')
      if (previous && !next.running && (previous.running || previous.counts.checked !== next.counts.checked || previous.counts.lyrics !== next.counts.lyrics)) {
        changed.current()
      }
    } catch (problem) {
      if (requestId.current === id) setError(problem instanceof Error ? problem.message : '无法读取整理进度')
    } finally {
      if (requestId.current === id) setBusy(false)
    }
  }, [api])

  useEffect(() => {
    void refresh()
    return () => { requestId.current++ }
  }, [api, visible, refresh])

  useEffect(() => {
    if ((!visible && !status?.running && !status?.transcription?.running) || busy) return
    const timer = window.setInterval(() => {
      if (!document.hidden) void refresh()
    }, visible ? (status?.running || status?.transcription?.running ? 3500 : 12000) : 15000)
    return () => window.clearInterval(timer)
  }, [status?.running, status?.transcription?.running, visible, refresh, busy])

  const c = status?.counts
  const total = c ? c.song + c.instrumental + c.unknown : 0
  const remaining = c ? Math.max(0, total - c.empty - c.missing - c.checked) : 0
  const running = Boolean(status?.running)
  const notice = error ? <ActionNotice title="无法更新曲库概览" message={error}
    action={{ label: '刷新', run: () => void refresh() }} /> : null
  return {
    running, status, notice, refresh,
    actions: status && <>
      {(running || status.message) && <div className="web-enrichment-progress" role="status">
        {running ? `正在整理 ${status.processed.toLocaleString()} / ${status.total.toLocaleString()} 首` : status.message}
        {!!status.failed && ` · ${status.failed} 首未完成`}
        {running && <progress aria-label="本轮进度" value={status.processed} max={status.total || 1} />}
      </div>}
      <div className="overview-actions">
        <button type="button" className="quiet-button" onClick={() => void refresh()} disabled={busy}>刷新</button>
        <button type="button" className="quiet-button" disabled={busy || (!running && !total)}
          onClick={() => void refresh(running ? 'pause' : remaining ? 'start' : 'retry')}>
          {busy ? '请稍候…' : running ? '暂停整理' : remaining ? `整理 ${remaining.toLocaleString()} 首` : '重查缺项'}
        </button>
      </div>
      <p className="music-note">识别会补充资料并保留手动编辑。重查只处理缺项和待判断的曲目。</p>
    </>
  }
}
