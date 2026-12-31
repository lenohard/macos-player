import { lstatSync, watch, type FSWatcher } from 'node:fs'
import { basename } from 'node:path'
import { isAudioFile } from './local-library-scan'

/** File events are hints. Only a normal scan may validate and index files.
 * Keep the hourly scan for offline volumes, missed events and unsupported watchers. */
export class LibraryWatch {
  private watcher: FSWatcher | null = null
  private identity = ''
  private timer: NodeJS.Timeout | undefined
  private closed = false

  constructor(private readonly root: string, private readonly scan: () => void, private readonly settleMs = 12_000) {}

  attach(): boolean {
    if (this.closed) return false
    try {
      const stat = lstatSync(this.root)
      if (!stat.isDirectory() || stat.isSymbolicLink()) { this.detach(); return false }
      const identity = [stat.dev, stat.ino].join('-')
      if (this.watcher && this.identity === identity) return true
      this.detach()
      const watcher = watch(this.root, { recursive: true, persistent: false }, (event, path) => {
        if (this.watcher !== watcher || this.closed) return
        if (path && (basename(path).startsWith('._') || basename(path) === '.DS_Store' || event === 'change' && !isAudioFile(path))) return
        this.schedule()
      })
      watcher.on('error', () => { if (this.watcher === watcher) this.detach() })
      watcher.on('close', () => { if (this.watcher === watcher) this.watcher = null })
      this.watcher = watcher
      this.identity = identity
      return true
    } catch {
      this.detach()
      return false
    }
  }

  private schedule(): void {
    clearTimeout(this.timer)
    this.timer = setTimeout(() => {
      this.timer = undefined
      if (!this.closed) this.scan()
    }, this.settleMs)
    this.timer.unref()
  }

  private detach(): void {
    clearTimeout(this.timer)
    this.watcher?.close()
    this.watcher = null
  }

  close(): void {
    this.closed = true
    this.detach()
  }
}
