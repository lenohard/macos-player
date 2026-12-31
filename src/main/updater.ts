import { app, shell } from 'electron'
import { isDebInstalled, isDebPermissionError, restrictedDebSession, VerifiedDeb } from './deb-install'
import electronUpdater from 'electron-updater'
import type { UpdateInfo } from 'electron-updater'
import { compare } from 'compare-versions'
import type { UpdateSnapshot } from '../shared/ipc'

const { autoUpdater } = electronUpdater

function formatReleaseNotes(notes: UpdateInfo['releaseNotes']): string {
  if (!notes) return ''
  if (typeof notes === 'string') return notes
  if (!Array.isArray(notes)) return String(notes)
  return notes
    .map(note => {
      const title = note.version ? `## ${note.version}` : ''
      const body = note.note ?? ''
      return [title, body].filter(Boolean).join('\n')
    })
    .filter(entry => entry.length > 0)
    .join('\n\n')
}

function toUpdateInfo(info: UpdateInfo): NonNullable<UpdateSnapshot['info']> {
  const rawReleaseDate = info.releaseDate as unknown
  const releaseDate =
    rawReleaseDate instanceof Date
      ? rawReleaseDate.toISOString()
      : typeof rawReleaseDate === 'string'
        ? rawReleaseDate
        : ''
  return {
    version: info.version,
    releaseDate,
    releaseNotes: formatReleaseNotes(info.releaseNotes)
  }
}

function shouldIgnoreRemoteVersion(remoteVersion: string): boolean {
  const currentVersion = app.getVersion()
  if (!remoteVersion) return true
  try {
    return compare(remoteVersion, currentVersion, '<=')
  } catch {
    return true
  }
}

function errorCode(error: unknown): string {
  if (typeof error !== 'object' || error === null || !('code' in error)) return ''
  const code = (error as { code?: unknown }).code
  return typeof code === 'string' || typeof code === 'number' ? String(code) : ''
}

function safeErrorDetail(error: unknown, message: string): string {
  const code = errorCode(error)
  const firstLine = message.split(/\r?\n/, 1)[0].trim()
  return `${code ? `[${code}] ` : ''}${firstLine}`
    .replace(/\b[a-z][a-z\d+.-]*:\/\/[^\s<>"']+/gi, '[URL 已隐藏]')
    .replace(/[^\s/:@]+:[^\s/@]+@[^\s/]+/g, '[凭据已隐藏]')
    .replace(/\b(authorization|proxy-authorization|cookie|set-cookie|access_?token|refresh_?token|api[_-]?key|token|secret|password|passwd|pwd)\s*[:=]\s*(?:(?:bearer|basic)\s+)?(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi, '$1=[凭据已隐藏]')
    .replace(/\b(?:gh[pousr]_[A-Z\d_]{20,}|github_pat_[A-Z\d_]{20,}|sk-[A-Z\d_-]{16,}|eyJ[A-Z\d_-]+\.[A-Z\d_-]+\.[A-Z\d_-]+)\b/gi, '[凭据已隐藏]')
    .slice(0, 300)
}

export function formatUpdateError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error)
  const searchable = `${errorCode(error)} ${message}`
  const detail = safeErrorDetail(error, message)
  const mentionsUpdateConfig = /(?:dev-)?app-update\.yml/i.test(searchable)
  const missingUpdateConfig = mentionsUpdateConfig && /\bENOENT\b|no such file/i.test(searchable)
  let action = '自动更新失败，请稍后重试。'

  if (isDebPermissionError(error)) {
    action = '系统未能授权安装。请用系统安装器打开已下载的 DEB，或在独立终端使用 apt 安装。'
  } else if (missingUpdateConfig) {
    action = '缺少自动更新配置。请使用正式安装包（macOS dmg 或 zip、Linux AppImage 或 deb、Windows 安装程序）。仅 dir 目标不会生成 app-update.yml。'
  } else if (/\b(?:401|403)\b|unauthorized|forbidden/i.test(searchable)) {
    action = '更新服务器拒绝访问（401/403）。请检查仓库访问权限，或稍后重试。'
  } else if (/ERR_(?:PROXY|TUNNEL|INTERNET|CONNECTION)|net::|network|fetch failed|ECONN|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|ESOCKETTIMEDOUT|ENETUNREACH|EHOSTUNREACH|timeout|timed out|超时|网络/i.test(searchable)) {
    action = '无法连接更新服务器。请检查网络或代理设置后重试。'
  } else if (/ERR_UPDATER_NO_PUBLISHED_VERSIONS|No published versions on GitHub/i.test(searchable)) {
    action = 'GitHub 尚无已发布的正式 Release。请将 Release 设为非草稿后再检查更新。'
  } else if (/\bERR_UPDATER_CHANNEL_FILE_NOT_FOUND\b/i.test(searchable) ||
      /^Cannot find [\w.-]+\.yml in the latest release artifacts/i.test(message)) {
    action = '最新 Release 缺少更新元数据。请确认 Release 包含 latest-mac.yml 和对应的 zip 文件。'
  } else if (/ERR_UPDATER_LATEST_VERSION_NOT_FOUND|Unable to find latest version on GitHub/i.test(searchable)) {
    action = '无法获取最新正式 Release。请确认仓库中存在非草稿的正式 Release，并稍后重试。'
  } else if (mentionsUpdateConfig && /\b(?:EACCES|EPERM)\b|permission denied|operation not permitted/i.test(searchable)) {
    action = '无法读取自动更新配置。请检查 app-update.yml 的文件权限。'
  } else if (mentionsUpdateConfig) {
    action = '自动更新配置无法读取或解析。请重新生成安装包；若问题持续，请检查 app-update.yml。'
  }

  return detail ? `${action} 错误详情：${detail}` : action
}

type UpdateState = Omit<UpdateSnapshot, 'appVersion' | 'enabled'>

export class AppUpdater {
  private snapshot: UpdateState = {
    status: 'idle',
    error: null,
    progress: null,
    info: null
  }

  private busy = false

  private deb?: VerifiedDeb
  private installWatch?: NodeJS.Timeout

  constructor(private readonly publish: (snapshot: UpdateSnapshot) => void,
    private readonly isDeb = process.platform === 'linux' && !!electronUpdater.DebUpdater &&
      autoUpdater instanceof electronUpdater.DebUpdater) {
    autoUpdater.autoDownload = false
    // A DEB always requires an explicit install click. Never retry an unsuccessful
    // system authorization in the background when the user closes the player.
    autoUpdater.autoInstallOnAppQuit = !this.isDeb

    autoUpdater.on('error', error => {
      this.busy = false
      if (this.deb && isDebPermissionError(error)) {
        this.offerInstaller('系统未能授权安装，可改用系统安装器或终端。')
        return
      }
      this.patch({ status: 'error', error: formatUpdateError(error), progress: null, debInstall: undefined })
    })

    autoUpdater.on('checking-for-update', () => {
      this.deb = undefined
      clearTimeout(this.installWatch)
      this.patch({ status: 'checking', error: null, progress: null, debInstall: undefined })
    })

    autoUpdater.on('update-not-available', () => {
      this.busy = false
      this.patch({ status: 'not-available', error: null, progress: null, info: null })
    })

    autoUpdater.on('update-available', info => {
      this.busy = false
      if (shouldIgnoreRemoteVersion(info.version)) {
        this.patch({ status: 'not-available', error: null, progress: null, info: null })
        return
      }
      this.patch({
        status: 'available',
        error: null,
        progress: null,
        info: toUpdateInfo(info)
      })
    })

    autoUpdater.on('download-progress', progress => {
      this.busy = true
      this.patch({
        status: 'downloading',
        error: null,
        progress: progress.percent
      })
    })

    autoUpdater.on('update-downloaded', info => {
      this.busy = false
      if (this.isDeb) {
        try {
          this.deb = VerifiedDeb.from(info)
        } catch {
          this.deb = undefined
          this.patch({ status: 'error', error: 'DEB 安装包与发布清单不匹配，请重新检查更新。', progress: null, debInstall: undefined })
          return
        }
        if (restrictedDebSession()) {
          this.offerInstaller(undefined, info)
          return
        }
      }
      this.patch({
        status: 'downloaded',
        error: null,
        progress: 100,
        info: toUpdateInfo(info)
      })
    })
  }

  getSnapshot(): UpdateSnapshot {
    return this.toSnapshot()
  }

  isEnabled(): boolean {
    return app.isPackaged
  }

  scheduleStartupCheck(): void {
    if (!this.isEnabled()) return
    setTimeout(() => {
      void this.checkForUpdates()
    }, 8_000)
  }

  async checkForUpdates(): Promise<UpdateSnapshot> {
    if (!this.isEnabled()) return this.toSnapshot()
    if (this.busy || this.snapshot.debInstall?.step === 'installed') return this.toSnapshot()
    this.busy = true
    try {
      await autoUpdater.checkForUpdates()
    } catch (error) {
      this.busy = false
      this.patch({
        status: 'error',
        error: formatUpdateError(error),
        progress: null
      })
    }
    return this.toSnapshot()
  }

  async downloadUpdate(): Promise<UpdateSnapshot> {
    if (!this.isEnabled() || this.snapshot.status !== 'available') return this.toSnapshot()
    this.busy = true
    this.patch({ status: 'downloading', error: null, progress: 0 })
    try {
      await autoUpdater.downloadUpdate()
    } catch (error) {
      this.busy = false
      this.patch({
        status: 'error',
        error: formatUpdateError(error),
        progress: null
      })
    }
    return this.toSnapshot()
  }

  private offerInstaller(message?: string, info?: UpdateInfo): void {
    if (!this.deb) return
    this.patch({ status: 'downloaded', error: null, progress: 100, info: info ? toUpdateInfo(info) : this.snapshot.info,
      debInstall: { step: 'ready', command: this.deb.command, message } })
    this.watchInstall(this.deb, Date.now() + 15 * 60_000)
  }

  private watchInstall(deb: VerifiedDeb, deadline: number): void {
    clearTimeout(this.installWatch)
    this.installWatch = setTimeout(async () => {
      const installed = await isDebInstalled(deb.version)
      if (this.deb !== deb || !this.snapshot.debInstall || this.snapshot.debInstall.step === 'installed') return
      if (installed) this.patch({ debInstall: { step: 'installed', command: '' } })
      else if (Date.now() < deadline) this.watchInstall(deb, deadline)
    }, 5000)
    this.installWatch.unref()
  }

  async quitAndInstall(): Promise<boolean> {
    if (this.busy || this.snapshot.status !== 'downloaded') return false
    const deb = this.deb
    if (!this.isDeb) {
      autoUpdater.quitAndInstall(false, true)
      return true
    }
    if (!deb) return false
    this.busy = true
    try {
      if (await isDebInstalled(deb.version)) {
        if (this.snapshot.debInstall?.step !== 'installed') {
          this.patch({ debInstall: { step: 'installed', command: '' } })
          return true
        }
        app.relaunch()
        app.quit()
        return true
      }
      if (!this.snapshot.debInstall && !restrictedDebSession()) {
        await deb.verify()
        autoUpdater.quitAndInstall(false, true)
        return true
      }
      this.patch({ debInstall: { step: 'opening', command: deb.command } })
      const file = await deb.forDesktop(app.getPath('downloads'))
      const error = await shell.openPath(file)
      if (this.deb === deb && this.snapshot.debInstall?.step !== 'installed') {
        this.patch({ debInstall: { step: error ? 'ready' : 'opened', command: deb.command,
          message: error ? '未找到可用的系统安装器。请复制命令到终端安装。' : undefined } })
        this.watchInstall(deb, Date.now() + 15 * 60_000)
      }
      return !error
    } catch {
      try {
        await deb.verify()
        this.offerInstaller('无法打开系统安装器。请在终端使用下方命令安装已校验的缓存包。')
      } catch {
        this.deb = undefined
        this.patch({ status: 'error', debInstall: undefined, progress: null,
          error: '安装包已丢失或校验失败，请重新检查并下载更新。' })
      }
      return false
    } finally { this.busy = false }
  }

  private toSnapshot(): UpdateSnapshot {
    return {
      ...this.snapshot,
      appVersion: app.getVersion(),
      enabled: this.isEnabled()
    }
  }

  private patch(partial: Partial<UpdateState>): void {
    this.snapshot = { ...this.snapshot, ...partial }
    this.publish(this.toSnapshot())
  }
}
