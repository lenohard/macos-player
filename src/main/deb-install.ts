import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { constants, readFileSync } from 'node:fs'
import { copyFile, lstat, mkdtemp, open, rmdir, unlink } from 'node:fs/promises'
import { basename, join, isAbsolute } from 'node:path'
import { promisify } from 'node:util'
import type { UpdateInfo } from 'electron-updater'

const exec = promisify(execFile)

// pkexec can be present and setuid, yet still fail before displaying an authorization
// prompt. The process flag is inherited across relaunches. Never relax that flag.
export function needsDebInstaller(status: string): boolean {
  return !/^NoNewPrivs:\s*0\s*$/m.test(status)
}

export function restrictedDebSession(): boolean {
  try { return needsDebInstaller(readFileSync('/proc/self/status', 'utf8')) } catch { return true }
}

export function isDebPermissionError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error)
  return /\b(?:pkexec|gksudo|kdesudo|beesu|sudo)\b.*\b(?:exited with code (?:126|127)|must be setuid root|not authorized)\b/i.test(message)
}

export async function isDebInstalled(version: string): Promise<boolean> {
  try {
    const { stdout } = await exec('/usr/bin/dpkg-query',
      ['-W', '-f=${Status} ${Version}', 'corner'], { timeout: 4000, maxBuffer: 4096 })
    return stdout.trim() === 'install ok installed ' + version
  } catch { return false }
}

export class VerifiedDeb {
  private copy?: string
  private constructor(
    readonly version: string,
    readonly file: string,
    private readonly size: number,
    private readonly sha512: string
  ) {}

  static from(info: UpdateInfo & { downloadedFile: string }): VerifiedDeb {
    const { version, downloadedFile: path } = info
    const filename = 'corner-' + version + '-linux-amd64.deb'
    const match = info.files.filter(f => f.url === filename)
    const entry = match[0]
    if (!/^\d+\.\d+\.\d+$/.test(version) || !path || !isAbsolute(path) ||
      basename(path) !== filename || /[\u0000-\u001f\u007f]/.test(path) || match.length !== 1 ||
      !entry?.size || !Number.isSafeInteger(entry.size) || entry.size < 1 ||
      !/^[a-zA-Z0-9+/]{86}==$/.test(entry.sha512)) {
      throw new Error('DEB 安装包与发布清单不匹配，请重新检查更新。')
    }
    return new VerifiedDeb(version, path, entry.size, entry.sha512)
  }

  get command(): string {
    // Display only. Corner never runs a command supplied by the renderer.
    return "sudo apt install '" + this.file.replaceAll("'", "'\\''") + "'"
  }

  async verify(file = this.file): Promise<void> {
    const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      const stat = await handle.stat()
      if (!stat.isFile() || stat.size !== this.size) throw new Error('安装包大小不匹配。')
      const digest = createHash('sha512')
      for await (const part of handle.createReadStream({ autoClose: false })) digest.update(part)
      const current = await lstat(file)
      if (stat.ino !== current.ino || stat.dev !== current.dev || stat.ctimeMs !== current.ctimeMs ||
          digest.digest('base64') !== this.sha512) throw new Error('安装包校验失败。')
    } finally { await handle.close() }
  }

  /** Some desktop installers cannot open a hidden updater cache. Keep the cache
   * intact, and never overwrite an existing file in the user's Downloads folder. */
  async forDesktop(downloads: string): Promise<string> {
    await this.verify()
    if (this.copy) {
      try { await this.verify(this.copy); return this.copy } catch { this.copy = undefined }
    }
    const dir = await mkdtemp(join(downloads, 'Corner-'))
    const dest = join(dir, basename(this.file))
    let copied = false
    try {
      await copyFile(this.file, dest, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE)
      copied = true
      await this.verify(dest)
      this.copy = dest
      return dest
    } catch (error) {
      if (copied) await unlink(dest).catch(() => {})
      await rmdir(dir).catch(() => {})
      throw error
    }
  }
}
