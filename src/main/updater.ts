import { app } from 'electron'
import electronUpdater from 'electron-updater'
import type { UpdateInfo } from 'electron-updater'
import { spawnSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { compare } from 'compare-versions'
import type { UpdateSnapshot } from '../shared/ipc'

class DebInstallError extends Error {
  constructor(
    message: string,
    readonly logPath: string | undefined,
    readonly manualInstallCommand: string,
    readonly pkexecCannotElevate: boolean
  ) {
    super(message)
  }
}

export class CornerDebUpdater extends electronUpdater.DebUpdater {
  protected override doInstall(): boolean {
    // Use the verified download's raw path, not the shell-escaped getter in LinuxUpdater.
    const installer = this.downloadedUpdateHelper?.file
    if (!installer) {
      this.dispatchError(new Error('No downloaded .deb to install'))
      return false
    }

    const dpkg = '/usr/bin/dpkg'
    const installArgs = [dpkg, '-i', installer]
    // A desktop process has no controlling terminal; only use the graphical polkit agent.
    const command = this.isRunningAsRoot() ? installArgs : ['/usr/bin/pkexec', '--disable-internal-agent', ...installArgs]
    const [executable, ...args] = command
    const result = spawnSync(executable, args, { encoding: 'utf8' })
    let logPath: string | undefined
    try {
      const directory = app.getPath('userData')
      mkdirSync(directory, { recursive: true })
      const file = join(directory, 'update-install.log')
      writeFileSync(file, `${JSON.stringify({
        time: new Date().toISOString(),
        command,
        exitCode: result.status,
        signal: result.signal,
        stdout: result.stdout ?? '',
        stderr: result.stderr ?? '',
        spawnError: result.error?.message
      }, null, 2)}\n`, { mode: 0o600 })
      logPath = file
    } catch (error) {
      console.warn('Could not write updater install log:', error)
    }

    if (result.error || result.status !== 0) {
      const name = executable === dpkg ? 'dpkg' : 'pkexec'
      const reason = result.error ? `failed to start or capture output: ${result.error.message}`
        : result.signal ? `was terminated by ${result.signal}`
        : `exited with code ${result.status}`
      const quotedInstaller = `'${installer.replace(/'/g, "'\\''")}'`
      this.dispatchError(new DebInstallError(
        `Command ${name} ${reason}`, logPath, `sudo apt install ${quotedInstaller}`,
        name === 'pkexec' && result.status === 127 && /pkexec must be setuid root/.test(result.stderr ?? '')
      ))
      return false
    }

    // Electron's Linux relaunch helper sets no_new_privs, which breaks pkexec in the relaunched app.
    // Let BaseUpdater quit and have the user reopen Corner from their desktop session.
    return true
  }
}

const upstreamUpdater = electronUpdater.autoUpdater
const autoUpdater = upstreamUpdater instanceof electronUpdater.DebUpdater ? new CornerDebUpdater() : upstreamUpdater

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

  if (error instanceof DebInstallError && error.pkexecCannotElevate) {
    action = '当前进程无法提权。请完全退出 Corner，从应用菜单重新打开后再试，或手动安装下载好的 .deb。'
  } else if (/^Command pkexec exited with code 126$/.test(message)) {
    action = '已取消管理员授权，未安装更新。可重新检查更新，或手动安装下载好的 .deb。'
  } else if (/^Command pkexec exited with code 127$/.test(message)) {
    action = '未能获得管理员授权或启动安装程序。请查看安装日志，或手动安装下载好的 .deb。'
  } else if (missingUpdateConfig) {
    action = '缺少自动更新配置。请使用 macOS dmg 或 zip 目标重新打包；仅 dir 目标不会生成 app-update.yml。'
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
    info: null,
    relaunchOnInstall: !(autoUpdater instanceof CornerDebUpdater)
  }

  private busy = false

  constructor(private readonly publish: (snapshot: UpdateSnapshot) => void) {
    autoUpdater.autoDownload = false
    // A normal quit must stay prompt-free so the user can close Corner for manual installation.
    autoUpdater.autoInstallOnAppQuit = !(autoUpdater instanceof CornerDebUpdater)

    autoUpdater.on('error', error => {
      this.busy = false
      this.patch({
        status: 'error', error: formatUpdateError(error), progress: null,
        logPath: error instanceof DebInstallError ? error.logPath : undefined,
        manualInstallCommand: error instanceof DebInstallError ? error.manualInstallCommand : undefined
      })
    })

    autoUpdater.on('checking-for-update', () => {
      this.patch({ status: 'checking', error: null, progress: null, logPath: undefined, manualInstallCommand: undefined })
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
    if (this.busy) return this.toSnapshot()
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

  quitAndInstall(): boolean {
    if (this.snapshot.status !== 'downloaded') return false
    autoUpdater.quitAndInstall(false, true)
    return true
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
