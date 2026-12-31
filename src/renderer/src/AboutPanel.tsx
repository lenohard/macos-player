import { useState } from 'react'
import type { UpdateSnapshot } from '@shared/ipc'
import ActionNotice, { problemHint } from './ActionNotice'

function statusLabel(snapshot: UpdateSnapshot): string {
  switch (snapshot.status) {
    case 'idle':
      return snapshot.enabled ? '可检查更新' : '开发模式不检查更新'
    case 'checking':
      return '正在检查…'
    case 'available':
      return `发现新版本 ${snapshot.info?.version ?? ''}`
    case 'not-available':
      return '已是最新版本'
    case 'downloading':
      return `正在下载… ${Math.round(snapshot.progress ?? 0)}%`
    case 'downloaded':
      if (snapshot.debInstall) {
        const version = snapshot.info?.version ?? ''
        switch (snapshot.debInstall.step) {
          case 'ready': return `已下载 ${version}，等待系统安装`
          case 'opening': return '正在校验 DEB 并打开系统安装器…'
          case 'opened': return `等待系统完成 ${version} 的安装`
          case 'installed': return `已安装 ${version}，重启后生效`
        }
      }
      return `已下载 ${snapshot.info?.version ?? ''}，可重启安装`
    case 'error':
      return '更新不可用'
    default:
      return ''
  }
}

/** GitHub 的更新说明是 HTML；保留基本段落/列表排版，但始终按纯文本渲染。 */
function displayReleaseNotes(notes: string): string {
  if (!/<(?:h[1-6]|ul|ol|li|p|br|pre|blockquote)\b/i.test(notes)) return notes
  const doc = new DOMParser().parseFromString(notes, 'text/html')
  doc.querySelectorAll('script,style').forEach(node => node.remove())
  doc.querySelectorAll('br').forEach(node => node.replaceWith('\n'))
  doc.querySelectorAll('li').forEach(node => {
    node.prepend('• ')
    node.append('\n')
  })
  doc.querySelectorAll('h1,h2,h3,h4,h5,h6,p,pre,blockquote,ul,ol')
    .forEach(node => node.append('\n'))
  return (doc.body.textContent ?? '')
    .replace(/[^\S\n]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

interface AboutPanelProps {
  snapshot: UpdateSnapshot
  busy: boolean
  onCheck(): void
  onDownload(): void
  onInstall(): void
}

export default function AboutPanel({
  snapshot,
  busy,
  onCheck,
  onDownload,
  onInstall
}: AboutPanelProps) {
  const [dismissedUpdate, setDismissedUpdate] = useState<UpdateSnapshot | null>(null)
  const [copied, setCopied] = useState('')
  const deb = snapshot.debInstall
  const installing = deb?.step === 'opening'
  const installed = deb?.step === 'installed'
  const [cliBusy, setCliBusy] = useState(false)
  const [cliInstalled, setCliInstalled] = useState(false)
  const [cliNotice, setCliNotice] = useState<
    { tone: 'error' | 'success'; title: string; message?: string } | null
  >(null)

  async function installCli(): Promise<void> {
    setCliBusy(true)
    setCliNotice(null)
    try {
      const installedPath = await window.api.cliInstall()
      setCliInstalled(true)
      setCliNotice({
        tone: 'success',
        title: '命令行已安装',
        message: installedPath ? `已安装到 ${installedPath}` : '可在终端直接使用 corner 命令。'
      })
    } catch (installError) {
      setCliNotice({ tone: 'error', title: '命令行安装失败', message: problemHint(installError) })
    } finally {
      setCliBusy(false)
    }
  }

  return (
    <div className="library-panel about-panel">
      <div className="about-heading">
        <div>
          <p className="panel-title">corner · v{snapshot.appVersion}</p>
          <p className="about-lead">本地与网盘音乐播放器。</p>
        </div>
        <span className="about-version">{window.api.platform === 'win32' ? 'Windows' : window.api.platform === 'linux' ? 'Linux' : 'macOS'}</span>
      </div>

      <div className="about-update">
        {snapshot.status === 'error' ? (
          dismissedUpdate !== snapshot && <ActionNotice title="暂时无法更新" message={snapshot.error ?? '请稍后重试。'}
            onDismiss={() => setDismissedUpdate(snapshot)} />
        ) : <p className="about-status" role="status">{statusLabel(snapshot)}</p>}
        {snapshot.status === 'downloading' && snapshot.progress != null && (
          <div className="about-progress" aria-hidden="true">
            <div className="about-progress-fill" style={{ width: `${Math.min(100, snapshot.progress)}%` }} />
          </div>
        )}
        {deb && !installed && (
          <p className="about-deb-hint" role={deb.message ? 'alert' : undefined}>
            {deb.message ?? (deb.step === 'opened'
              ? '在系统安装器中确认更新。若没有弹窗，请使用下方终端命令。'
              : '在系统安装器中确认管理员授权。安装时可继续使用 Corner。')}
          </p>
        )}
        <div className="about-actions">
          {snapshot.status === 'available' && (
            <button className="primary-button" onClick={onDownload} disabled={busy}>
              下载更新
            </button>
          )}
          {snapshot.status === 'downloaded' && (
            <button className="primary-button" onClick={onInstall} disabled={busy || installing}>
              {deb ? installed ? '重启 Corner' : installing ? '正在打开…' : deb.step === 'opened'
                ? '重新打开安装器' : '打开系统安装器' : '重启并安装'}
            </button>
          )}
          {!installed && <button className="quiet-button" onClick={onCheck} disabled={busy || installing || !snapshot.enabled}>
            检查更新
          </button>}
        </div>
        {deb && !installed && (
          <details className="about-terminal" open={!!deb.message}>
            <summary>使用终端安装</summary>
            <p className="about-deb-hint">在独立的终端中运行以下命令，使用已下载的安装包。密码只在系统提示时输入。</p>
            <code>{deb.command}</code>
            <button className="quiet-button" disabled={installing} onClick={async () => {
              try {
                await navigator.clipboard.writeText(deb.command)
                setCopied(deb.command)
              } catch { setCopied('failed') }
            }}>{copied === deb.command ? '已复制' : '复制安装命令'}</button>
            {copied === 'failed' && <span role="alert">请选中上方命令手动复制。</span>}
          </details>
        )}
        {snapshot.info?.releaseNotes && (
          <details key={snapshot.info.version} className="about-release" open={!deb}>
            <summary>版本说明 · {snapshot.info.version}</summary>
            <pre className="about-release-notes">{displayReleaseNotes(snapshot.info.releaseNotes)}</pre>
          </details>
        )}
      </div>

      <section className="about-cli" aria-labelledby="about-cli-title">
        <div className="about-cli-header">
          <div>
            <h2 id="about-cli-title">命令行控制</h2>
            <p className="about-cli-desc">安装后可在终端直接使用 <code>corner</code> 搜索和控制播放。</p>
          </div>
          <span className={`about-cli-status ${cliInstalled ? 'installed' : ''}`}>
            {cliInstalled ? '已安装' : '未安装'}
          </span>
        </div>
        <div className="about-cli-path">
          <span>安装位置</span>
          <code>~/.local/bin/corner</code>
        </div>
        {cliNotice && (
          <ActionNotice
            tone={cliNotice.tone}
            title={cliNotice.title}
            message={cliNotice.message}
            onDismiss={() => setCliNotice(null)}
          />
        )}
        <div className="about-cli-actions">
          <button className="primary-button" onClick={() => void installCli()} disabled={cliBusy}>
            {cliBusy ? '安装中…' : cliInstalled ? '重新安装' : '安装命令行'}
          </button>
          <span className="about-cli-hint">无需 sudo，安装到当前用户目录</span>
        </div>
      </section>
    </div>
  )
}
