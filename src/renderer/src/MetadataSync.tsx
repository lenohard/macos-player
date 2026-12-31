import { useEffect, useState } from 'react'
import type { MetadataSyncStatus } from '@shared/ipc'

function reason(error: unknown): string {
  return error instanceof Error
    ? error.message.replace(/^Error invoking remote method '[^']*': /, '').replace(/^(?:Type)?Error: /, '')
    : '未能保存设置，请重试。'
}

export default function MetadataSync() {
  const [status, setStatus] = useState<MetadataSyncStatus | null>(null)
  const [refresh, setRefresh] = useState(0)
  const [pending, setPending] = useState<'connect' | 'sync' | 'playback' | null>(null)
  const [error, setError] = useState('')
  const [failed, setFailed] = useState(false)
  const [editing, setEditing] = useState(false)
  const [address, setAddress] = useState('')
  const [copied, setCopied] = useState(false)

  useEffect(() => {
    if (pending) return
    let closed = false
    let timer: ReturnType<typeof setTimeout>
    const poll = async (): Promise<void> => {
      try {
        const current = await window.api.syncWebMetadata()
        if (closed) return
        setStatus(current)
        setFailed(false)
        timer = setTimeout(() => { void poll() }, current.running ? 600 : 10000)
      } catch {
        if (closed) return
        setFailed(true)
        timer = setTimeout(() => { void poll() }, 5000)
      }
    }
    void poll()
    return () => { closed = true; clearTimeout(timer) }
  }, [pending, refresh])

  async function change(action: NonNullable<typeof pending>, run: () => Promise<MetadataSyncStatus>): Promise<void> {
    setPending(action)
    setError('')
    try {
      const current = await run()
      setStatus(current)
      setFailed(false)
      if (action === 'connect') setEditing(false)
    } catch (err) { setError(reason(err)) }
    finally { setPending(null); setRefresh(n => n + 1) }
  }

  async function copyAddress(host: string): Promise<void> {
    try {
      await navigator.clipboard.writeText(host)
      setError('')
      setCopied(true)
    } catch { setError('复制失败，请选中并复制主机名。') }
  }
  useEffect(() => {
    if (!copied) return
    const timer = setTimeout(() => setCopied(false), 2000)
    return () => clearTimeout(timer)
  }, [copied])

  const remote = status?.catalogHost
  const host = status?.publisherHost
  const busy = !failed && (status?.running || !status || pending === 'sync')
  const connected = status?.connected && !failed
  const label = pending === 'connect' ? '验证中' : busy ? '同步中' : connected ? '已连接' : '未连接'
  const summary = failed ? '读取同步状态失败，请重试。'
    : busy ? status?.applied ? '已更新 ' + status.applied.toLocaleString() + ' 首' : '正在核对网盘曲目…'
    : !connected || !status ? status?.connectionError ?? (remote ? '主机暂时离线，稍后自动重试。'
      : host ? '本机 Corner Web 暂未连接，其他电脑仍可获取上次同步的资料。' : '本机未连接 Corner Web，可连接另一台电脑。')
    : status.total === 0 ? '请先登录百度网盘并导入音乐目录。'
    : '已匹配 ' + status.matched.toLocaleString() + ' / ' + status.total.toLocaleString() + ' 首'
  return (
    <section className="settings-section metadata-sync" aria-labelledby="web-metadata-title">
      <div className="settings-section-header">
        <div>
          <h2 id="web-metadata-title">曲目资料同步</h2>
          <p>同步歌名、歌手、专辑、分类和歌词时间轴，按需缓存封面。保留本机手动编辑。</p>
        </div>
        <span className={`settings-status${connected && !busy ? ' connected' : ''}`} role="status">{label}</span>
      </div>
      {editing ? (
        <form className="settings-form metadata-connect" onSubmit={event => {
          event.preventDefault()
          void change('connect', () => window.api.setMetadataHost(address.trim()))
        }} onKeyDown={event => {
          if (event.key === 'Escape' && !pending) { event.preventDefault(); event.stopPropagation(); setEditing(false); setError('') }
        }}>
          <label htmlFor="metadata-address">Tailscale 主机地址</label>
          <div className="settings-actions">
            <input id="metadata-address" autoFocus autoComplete="off" spellCheck={false} required maxLength={220}
              placeholder="music.example.ts.net" aria-describedby="metadata-address-help" disabled={!!pending}
              value={address} onChange={event => { setAddress(event.target.value); setError('') }} />
            <button className="primary-button" type="submit" disabled={!!pending || !address.trim()}>
              {pending === 'connect' ? '验证中…' : '连接并同步'}
            </button>
            <button className="quiet-button" type="button" disabled={!!pending}
              onClick={() => { setEditing(false); setError('') }}>取消</button>
          </div>
          <p id="metadata-address-help">两台电脑登录同一个 Tailscale 个人账号。粘贴主机名或资料页地址，验证成功后自动同步。</p>
        </form>
      ) : (
        <div className="metadata-source">
          <div>
            <strong>{remote ? 'Tailscale' : '本机 Corner Web'}</strong>
            {(remote || host) && <span>{remote || host}</span>}
          </div>
          {host ? <button type="button" className="quiet-button" onClick={() => void copyAddress(host)}>
            {copied ? '已复制' : '复制主机地址'}
          </button> : (
            <div className="settings-actions">
              <button type="button" className="quiet-button" disabled={!!pending || !status}
                onClick={() => { setAddress(remote ?? ''); setError(''); setEditing(true) }}>
                {remote ? '更换主机' : '连接 Tailscale'}
              </button>
              {remote && <button type="button" className="quiet-button" disabled={!!pending}
                onClick={() => void change('connect', () => window.api.setMetadataHost(null))}>切回本机</button>}
            </div>
          )}
        </div>
      )}
      {host && <p className="metadata-publisher">在其他电脑的此页面点「连接 Tailscale」，粘贴主机地址即可。</p>}
      {error && <p className="metadata-error" role="alert">{error}</p>}
      <div className="metadata-summary">
        <div role="status">
          {summary}
          {!busy && connected && !!status?.retained && <small>
            另有 {status.retained.toLocaleString()} 首保留了上次匹配的资料。
          </small>}
          {!busy && connected && status?.lastSyncAt && <small>
            上次同步 {new Date(status.lastSyncAt).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })}
            {status.errors > 0 && ` · ${status.errors} 首待重试`}
          </small>}
          {!busy && !connected && remote && <small>已同步的资料仍可使用，恢复连接后会自动更新。</small>}
        </div>
        <button type="button" className="quiet-button" disabled={busy || !!pending || editing}
          onClick={() => void change('sync', () => window.api.syncWebMetadata(true))}>
          {busy ? '同步中…' : '立即同步'}
        </button>
      </div>
      {remote ? <p className="metadata-note">按百度文件 ID、大小和修改时间匹配。自动检查资料更新，音频从百度网盘播放。</p>
        : <>
          <label className="playback-preference">
            <input type="checkbox" disabled={!status || !!pending} checked={status?.preferLocalPlayback ?? false}
              onChange={event => {
                const value = event.currentTarget.checked
                void change('playback', () => window.api.setLocalPlayback(value))
              }} />
            优先播放本机已匹配的音频
          </label>
          <p className="settings-hint">默认从百度网盘播放。开启后从下一首起优先用本机文件，不可用时回到网盘。</p>
        </>}
    </section>
  )
}
