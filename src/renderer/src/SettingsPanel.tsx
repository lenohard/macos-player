import { useEffect, useState } from 'react'
import ActionNotice from './ActionNotice'
import AppDialog from './AppDialog'
import type { BaiduAuthStatus, MetadataSyncStatus, UpdateSnapshot, WebDAVStatus } from '@shared/ipc'
import AboutPanel from './AboutPanel'
import AiSettings from './AiSettings'
import BackupSettings from './BackupSettings'

type SettingsSection = 'connections' | 'identification' | 'backup' | 'ai' | 'about'

interface Props {
  section: SettingsSection
  onSectionChange: (section: SettingsSection) => void
  baiduStatus: BaiduAuthStatus | null
  baiduBusy: boolean
  onBaiduLogin: () => void
  onBaiduLogout: () => void
  autoIdentificationEnabled: boolean | null
  autoIdentificationBusy: boolean
  autoIdentificationError: string | null
  onAutoIdentificationChange: (enabled: boolean) => void
  onAutoIdentificationRetry: () => void
  webdavStatus: WebDAVStatus | null
  webdavBusy: boolean
  webdavForm: { url: string; username: string; password: string }
  onWebdavFormChange: (form: { url: string; username: string; password: string }) => void
  onWebdavSave: () => Promise<boolean>
  onWebdavDisconnect: () => void
  updateSnapshot: UpdateSnapshot
  updateBusy: boolean
  onUpdateCheck: () => void
  onUpdateDownload: () => void
  onUpdateInstall: () => void
}

function StatusBadge({ connected, pending = false }: { connected: boolean; pending?: boolean }) {
  return (
    <span className={`settings-status ${connected ? 'connected' : ''}`}>
      {pending ? '检查中' : connected ? '已连接' : '未连接'}
    </span>
  )
}

function MetadataSync() {
  const [status, setStatus] = useState<MetadataSyncStatus | null>(null)
  const [saving, setSaving] = useState(false)
  const [preferenceError, setPreferenceError] = useState(false)
  async function changePlayback(value: boolean): Promise<void> {
    setSaving(true)
    setPreferenceError(false)
    try { setStatus(await window.api.setLocalPlayback(value)) }
    catch { setPreferenceError(true) }
    finally { setSaving(false) }
  }
  const [request, setRequest] = useState(0)
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    let closed = false
    let timer: ReturnType<typeof setTimeout>
    const refresh = async (start: boolean): Promise<void> => {
      try {
        const current = await window.api.syncWebMetadata(start)
        if (closed) return
        setStatus(current)
        setFailed(false)
        timer = setTimeout(() => { void refresh(false) }, current.running ? 750 : 10000)
      } catch {
        if (!closed) setFailed(true)
      }
    }
    void refresh(request > 0)
    return () => { closed = true; clearTimeout(timer) }
  }, [request])
  const busy = !failed && (status?.running || !status)
  const connected = status?.connected && !failed
  const label = busy ? '同步中' : connected ? '已连接' : '暂未连接'
  return (
    <section className="settings-section" aria-labelledby="web-metadata-title">
      <div className="settings-section-header">
        <div>
          <h2 id="web-metadata-title">从 Corner Web 同步</h2>
          <p>按录音匹配百度网盘曲目，补充封面、音乐类型、歌词和时间轴。转录由 Web 主机处理，桌面端不会重复提交。</p>
        </div>
        <span className={`settings-status${connected ? ' connected' : ''}`} role="status">{label}</span>
      </div>
      <div className="metadata-summary">
        <div role="status">
          {busy ? `正在核对网盘曲目${status?.applied ? ' · 已更新 ' + status.applied.toLocaleString() + ' 首' : '…'}`
            : !connected || !status ? '等待本机 Corner Web 恢复连接，已同步的资料仍可使用。'
            : status.total === 0 ? '尚未导入百度网盘音乐。'
            : `已匹配 ${status.matched.toLocaleString()} / ${status.total.toLocaleString()} 首`}
          {connected && !busy && status && status.retained > 0 && <small>
            另有 {status.retained.toLocaleString()} 首仅保留上次同步的资料，仍从网盘播放。
          </small>}
          {connected && !busy && status?.lastSyncAt && <small>
            上次核对 {new Date(status.lastSyncAt).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })}
            {status.errors > 0 && ` · ${status.errors} 首待重试`}
          </small>}
        </div>
        <button type="button" className="quiet-button" disabled={busy} onClick={() => { setStatus(null); setFailed(false); setRequest(n => n + 1) }}>
          {busy ? '正在同步…' : '立即同步'}
        </button>
      </div>
      <p className="settings-hint">启动、导入或本地资料更新后自动同步。保留桌面端的手动编辑，网盘文件和歌单保持原样。</p>
      <label className="playback-preference">
        <input type="checkbox" disabled={!status || saving} checked={status?.preferLocalPlayback ?? false}
          onChange={event => void changePlayback(event.currentTarget.checked)} />
        优先播放本机已匹配的音频
      </label>
      <p className="settings-hint">桌面端默认从百度网盘播放。勾选后从下一首起优先用本机文件，文件或 Corner Web 不可用时回到网盘。</p>
      {preferenceError && <p className="settings-hint" role="alert">播放偏好未能保存，请重试。</p>}
    </section>
  )
}

export default function SettingsPanel(props: Props) {
  const [confirmDisconnect, setConfirmDisconnect] = useState(false)
  const [webdavFailed, setWebdavFailed] = useState(false)
  const [webdavErrorDismissed, setWebdavErrorDismissed] = useState(false)
  const submitWebdav = (event: React.FormEvent): void => {
    event.preventDefault()
    setWebdavErrorDismissed(false)
    setWebdavFailed(false)
    void props.onWebdavSave().then(connected => setWebdavFailed(!connected))
  }

  return (
    <div className="settings-layout">
      <nav className="settings-nav" aria-label="设置分类">
        <button type="button" aria-current={props.section === 'connections' ? 'page' : undefined}
          className={props.section === 'connections' ? 'active' : ''}
          onClick={() => props.onSectionChange('connections')}
        >
          连接
        </button>
        <button type="button" aria-current={props.section === 'identification' ? 'page' : undefined}
          className={props.section === 'identification' ? 'active' : ''}
          onClick={() => props.onSectionChange('identification')}
        >
          歌曲识别
        </button>
        <button type="button" aria-current={props.section === 'backup' ? 'page' : undefined}
          className={props.section === 'backup' ? 'active' : ''}
          onClick={() => props.onSectionChange('backup')}
        >
          备份
        </button>
        <button type="button" aria-current={props.section === 'ai' ? 'page' : undefined}
          className={props.section === 'ai' ? 'active' : ''}
          onClick={() => props.onSectionChange('ai')}
        >
          大模型
        </button>
        <button type="button" aria-current={props.section === 'about' ? 'page' : undefined}
          className={props.section === 'about' ? 'active' : ''}
          onClick={() => props.onSectionChange('about')}
        >
          关于
        </button>
      </nav>

      <div className="settings-content">
        {props.section === 'connections' ? (
          <div className="settings-sections">
            <>
            <section className="settings-section" aria-labelledby="baidu-settings-title">
              <div className="settings-section-header">
                <div>
                  <h2 id="baidu-settings-title">百度网盘</h2>
                  <p>登录后可浏览并导入网盘音乐。</p>
                </div>
                <StatusBadge connected={props.baiduStatus?.connected ?? false} pending={!props.baiduStatus} />
              </div>
              <div className="settings-actions">
                {props.baiduStatus?.connected ? (
                  <button className="quiet-button" onClick={props.onBaiduLogout} disabled={props.baiduBusy}>
                    {props.baiduBusy ? '正在退出…' : '退出登录'}
                  </button>
                ) : (
                  <button
                    className="primary-button"
                    onClick={props.onBaiduLogin}
                    disabled={props.baiduBusy || props.baiduStatus?.configured === false}
                  >
                    {props.baiduBusy ? '正在登录…' : '登录百度网盘'}
                  </button>
                )}
                {props.baiduStatus?.configured === false && <p className="settings-hint">需要先配置百度 OAuth 凭据。</p>}
              </div>
            </section>

            <section className="settings-section" aria-labelledby="webdav-settings-title">
              <div className="settings-section-header">
                <div>
                  <h2 id="webdav-settings-title">WebDAV</h2>
                  <p>保存后会立即测试连接；编辑时密码留空将保留原密码。</p>
                </div>
                <StatusBadge connected={props.webdavStatus?.connected ?? false} pending={!props.webdavStatus} />
              </div>
              <form className="settings-form" onSubmit={submitWebdav}>
                <label>
                  服务器地址
                  <input
                    type="url"
                    value={props.webdavForm.url}
                    onChange={event => props.onWebdavFormChange({ ...props.webdavForm, url: event.target.value })}
                    placeholder="https://dav.example.com"
                    autoComplete="url"
                    required
                  />
                </label>
                <div className="settings-form-row">
                  <label>
                    用户名
                    <input
                      type="text"
                      value={props.webdavForm.username}
                      onChange={event => props.onWebdavFormChange({ ...props.webdavForm, username: event.target.value })}
                      autoComplete="username"
                    />
                  </label>
                  <label>
                    密码
                    <input
                      type="password"
                      value={props.webdavForm.password}
                      onChange={event => props.onWebdavFormChange({ ...props.webdavForm, password: event.target.value })}
                      placeholder={props.webdavStatus?.configured ? '留空以保留当前密码' : ''}
                      autoComplete="current-password"
                    />
                  </label>
                </div>
                <div className="settings-actions">
                  <button
                    className="primary-button"
                    type="submit"
                    disabled={props.webdavBusy || !props.webdavForm.url.trim()}
                  >
                    {props.webdavBusy ? '正在连接…' : props.webdavStatus?.configured ? '保存并重新连接' : '保存并连接'}
                  </button>
                  {props.webdavStatus?.configured && (
                    <button className="quiet-button danger" type="button" onClick={() => setConfirmDisconnect(true)} disabled={props.webdavBusy}>
                      断开并清除配置
                    </button>
                  )}
                </div>
                {webdavFailed && !webdavErrorDismissed && (
                  <ActionNotice title="无法验证 WebDAV 连接" message="请核对服务器地址、登录凭据和网络，然后重新连接。"
                    onDismiss={() => setWebdavErrorDismissed(true)} />
                )}
              </form>
            </section>
            </>
          </div>
        ) : props.section === 'identification' ? (
          <div className="settings-sections">
            <MetadataSync />
            <section className="settings-section" aria-labelledby="auto-identification-settings-title">
              <div className="settings-section-header">
                <div>
                  <h2 id="auto-identification-settings-title">播放时自动识别</h2>
                  <p>使用 AcoustID 音频指纹补全当前歌曲的曲名、歌手、专辑和封面。</p>
                </div>
                <span className={`settings-status${props.autoIdentificationEnabled ? ' connected' : ''}`} role="status">
                  {props.autoIdentificationEnabled === null ? '读取中' : props.autoIdentificationBusy ? '保存中' : props.autoIdentificationEnabled ? '已开启' : '已关闭'}
                </span>
              </div>
              <label className="settings-switch">
                <input
                  className="settings-switch-control"
                  type="checkbox"
                  role="switch"
                  checked={props.autoIdentificationEnabled ?? false}
                  disabled={props.autoIdentificationEnabled === null || props.autoIdentificationBusy}
                  onChange={event => props.onAutoIdentificationChange(event.target.checked)}
                />
                <span>
                  <strong>自动识别正在播放的歌曲</strong>
                  <small>已识别的录音会跳过。未匹配的曲目可在后续播放时重试。</small>
                </span>
              </label>
              <p className="settings-hint">
                唯一候选会自动保存。有多个版本时会核对名称和时长，无法确定的录音会进入「曲目资料」里的待确认列表。手动修改的字段和音频文件保持原样。
              </p>
              <p className="settings-hint">可在识别弹窗中配置 AcoustID Key。已保存的 Key 不会显示。</p>
              {props.autoIdentificationError && (
                <ActionNotice title="自动识别设置不可用" message={props.autoIdentificationError}
                  action={{ label: '重新读取', run: props.onAutoIdentificationRetry }}
                  onDismiss={() => props.onAutoIdentificationRetry()} />
              )}
            </section>
          </div>
        ) : props.section === 'backup' ? (
          <BackupSettings />
        ) : props.section === 'ai' ? (
          <AiSettings />
        ) : (
          <AboutPanel
            snapshot={props.updateSnapshot}
            busy={props.updateBusy}
            onCheck={props.onUpdateCheck}
            onDownload={props.onUpdateDownload}
            onInstall={props.onUpdateInstall}
          />
        )}
      </div>
      {confirmDisconnect && (
        <AppDialog compact title="断开 WebDAV？" onClose={() => setConfirmDisconnect(false)} footer={
          <>
            <button type="button" className="quiet-button" autoFocus onClick={() => setConfirmDisconnect(false)}>保留连接</button>
            <button type="button" className="quiet-button danger" onClick={() => {
              setConfirmDisconnect(false)
              setWebdavFailed(false)
              props.onWebdavDisconnect()
            }}>断开连接</button>
          </>
        }>
          <p>本机保存的连接配置将被清除，网盘上的文件不会被删除。</p>
        </AppDialog>
      )}
    </div>
  )
}
