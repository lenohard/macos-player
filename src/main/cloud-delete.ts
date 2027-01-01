import { randomUUID } from 'node:crypto'
import { CLOUD_DELETE_LIMIT } from '../shared/ipc'
import type {
  CloudDeleteFile, CloudDeletePreview, CloudDeleteProgress, CloudDeleteRef, CloudDeleteResult, CloudEntry, CloudSourceId
} from '../shared/ipc'
import type { LibraryService } from './library'

export type DeleteOutcome = { status: 'deleted' } | { status: 'failed' | 'unknown'; message: string }
type Origin = 'desktop' | 'cli'
type DeleteProvider = { deleteFiles(files: CloudDeleteFile[]): Promise<DeleteOutcome[]> }
type Hooks = {
  progress: (progress: CloudDeleteProgress) => void
  deleted: (files: CloudDeleteFile[]) => void
}
const expired = '删除清单已失效，请重新选择文件并确认。'
const busy = '正在更新或删除网盘文件，请稍后再试。'
const changed = '文件已变更或不在曲库中，请刷新后重新选择。'
const unknown: DeleteOutcome = { status: 'unknown', message: '无法确认删除结果，请先刷新网盘目录。' }

export function safeAudioPath(path: string): boolean {
  return typeof path === 'string' && path.length <= 4096 && path.startsWith('/') &&
    !/[\x00-\x1f\x7f\\\u202a-\u202e\u2066-\u2069]/.test(path) &&
    path.slice(1).split('/').every(s => s && s !== '.' && s !== '..') &&
    /\/[^/]+\.(?:aac|flac|m4a|mp3|ogg|opus|wav|wma)$/i.test(path)
}

function validFile(file: CloudDeleteFile): boolean {
  return safeAudioPath(file.path) && Number.isSafeInteger(file.size) && file.size >= 0 &&
    Number.isSafeInteger(file.modifiedAt) && file.modifiedAt > 0 &&
    (file.sourceId === 'baidu' ? /^[1-9]\d{0,18}$/.test(file.remoteId)
      : file.sourceId === 'quark' && /^dav-v1-[a-f0-9]{64}$/.test(file.remoteId))
}

function sameFile(a: CloudDeleteFile, b: CloudDeleteFile): boolean {
  return a.sourceId === b.sourceId && a.path === b.path && a.remoteId === b.remoteId &&
    a.size === b.size && a.modifiedAt === b.modifiedAt && (!a.md5 || !b.md5 || a.md5 === b.md5)
}

/** Own all mutable delete state in the Desktop main process, never in Web or the catalog host. */
export class CloudDeletion {
  private readonly listings = new Map<CloudSourceId, Map<string, CloudDeleteFile>>()
  private readonly pending = new Map<string, { origin: Origin; preview: CloudDeletePreview }>()
  private writing = false
  private active?: { ticket: string; stop: boolean }
  private generation = 0

  constructor(
    private readonly library: Pick<LibraryService, 'cloudFile' | 'markCloudDeleted'>,
    private readonly providers: { baidu: DeleteProvider; quark: DeleteProvider & { deleteHost(): string } },
    private readonly hooks: Hooks
  ) {}

  // Directory scans also upsert files. A concurrent scan could resurrect the row just deleted.
  async exclusive<T>(work: () => Promise<T> | T, accountChange?: CloudSourceId): Promise<T> {
    if (this.writing) throw new Error(busy)
    this.writing = true
    if (accountChange) {
      this.generation++
      this.pending.clear()
      this.listings.delete(accountChange)
    }
    try { return await work() } finally {
      if (accountChange) this.generation++
      this.active = undefined
      this.writing = false
    }
  }

  /** An opaque reference, bound to the most recent browser listing, also covers unimported files. */
  async list(sourceId: CloudSourceId, read: () => Promise<CloudEntry[]>): Promise<CloudEntry[]> {
    const generation = this.generation
    const files = new Map<string, CloudDeleteFile>()
    this.listings.set(sourceId, files)
    const entries = await read()
    if (generation !== this.generation || this.listings.get(sourceId) !== files) throw new Error(changed)
    const prefix = randomUUID()
    return entries.map((entry, i) => {
      if (entry.isDirectory !== false || entry.name !== entry.path.split('/').pop()) return entry
      const file = { sourceId, trackId: null, path: entry.path, title: entry.name, artist: null, remoteId: entry.id,
        size: entry.size, modifiedAt: entry.modifiedAt, md5: entry.md5, etag: entry.etag }
      if (!validFile(file)) return entry
      const deleteKey = prefix + '-' + i
      files.set(deleteKey, file)
      return { ...entry, deleteKey }
    })
  }

  /** Playing a stale directory row would otherwise reinsert a deleted file. */
  checkOpen(sourceId: CloudSourceId, entry: CloudEntry): void {
    if (this.writing) throw new Error(busy)
    if (!entry.deleteKey) return
    const file = this.listings.get(sourceId)?.get(entry.deleteKey)
    if (!file || file.remoteId !== entry.id || file.path !== entry.path || file.size !== entry.size ||
      file.modifiedAt !== entry.modifiedAt) throw new Error(changed)
  }

  private resolve(ref: CloudDeleteRef, origin: Origin): CloudDeleteFile {
    if (!ref || typeof ref !== 'object' || Object.keys(ref).length !== 1) throw new Error(changed)
    if ('trackId' in ref && typeof ref.trackId === 'string' && ref.trackId.length <= 100) {
      const file = this.library.cloudFile(ref)
      if (file?.sourceId === 'quark' && file.remoteId === file.path) {
        throw new Error('请先更新 WebDAV 音乐库，核对网盘和文件版本后再删除。')
      }
      if (!file || !validFile(file)) throw new Error('只能删除已确认的网盘音频，请刷新曲库后重试。')
      return file
    }
    if (origin === 'desktop' && 'entryKey' in ref && typeof ref.entryKey === 'string') {
      const file = this.listings.get('baidu')?.get(ref.entryKey) ?? this.listings.get('quark')?.get(ref.entryKey)
      if (file) {
        const indexed = this.library.cloudFile({ sourceId: file.sourceId, path: file.path })
        if (indexed && !sameFile(indexed, file)) throw new Error(changed)
        return indexed ? { ...indexed, md5: indexed.md5 ?? file.md5, etag: file.etag } : file
      }
    }
    throw new Error(changed)
  }

  preview(refs: CloudDeleteRef[], origin: Origin): CloudDeletePreview {
    if (this.writing) throw new Error(busy)
    if (!Array.isArray(refs) || !refs.length || refs.length > CLOUD_DELETE_LIMIT) {
      throw new Error('请一次选择 1 至 ' + CLOUD_DELETE_LIMIT + ' 个网盘音频文件。')
    }
    const unique = new Map<string, CloudDeleteFile>()
    for (const ref of refs) {
      const file = this.resolve(ref, origin)
      const key = file.sourceId + file.path
      const previous = unique.get(key)
      if (previous && !sameFile(file, previous)) throw new Error(changed)
      unique.set(key, { ...file, md5: file.md5 ?? previous?.md5, etag: file.etag ?? previous?.etag })
    }
    const files = [...unique.values()]
    const webdavHost = files.some(f => f.sourceId === 'quark') ? this.providers.quark.deleteHost() : undefined
    const now = Date.now()
    for (const [key, item] of this.pending) {
      if (item.preview.expiresAt <= now || (origin === 'desktop' && item.origin === origin)) this.pending.delete(key)
    }
    if (this.pending.size >= 16) this.pending.delete(this.pending.keys().next().value!)
    const preview = { ticket: randomUUID(), expiresAt: now + 300_000, files, webdavHost }
    this.pending.set(preview.ticket, { origin, preview })
    return structuredClone(preview)
  }

  cancel(ticket: string): void {
    if (this.pending.get(ticket)?.origin === 'desktop') this.pending.delete(ticket)
    if (this.active?.ticket === ticket) this.active.stop = true
  }

  async confirm(ticket: string, origin: Origin): Promise<CloudDeleteResult> {
    const entry = this.pending.get(ticket)
    if (!entry || entry.origin !== origin) throw new Error(expired)
    this.pending.delete(ticket)
    const { files, expiresAt, webdavHost } = entry.preview
    if (expiresAt <= Date.now()) throw new Error(expired)
    return this.exclusive(async () => {
      if (webdavHost && webdavHost !== this.providers.quark.deleteHost()) throw new Error(expired)
      // Another client may have previewed the same paths. Don't let it replay a
      // write after a timeout, deletion or restore using an older ticket.
      const paths = new Set(files.map(file => file.sourceId + file.path))
      for (const [key, item] of this.pending) {
        if (item.preview.files.some(file => paths.has(file.sourceId + file.path))) this.pending.delete(key)
      }
      if (origin === 'desktop') this.active = { ticket, stop: false }
      const result: CloudDeleteResult = { deleted: [], failed: [], skipped: [] }
      for (const sourceId of ['baidu', 'quark'] as const) {
        const selection = files.filter(f => f.sourceId === sourceId)
        const batchSize = sourceId === 'baidu' ? 50 : 4
        for (let i = 0; i < selection.length; i += batchSize) {
          // Let an already dispatched request finish. Cancelling it cannot undo a
          // remote deletion and would leave the outcome of the whole batch unknown.
          const candidates = selection.slice(i, i + batchSize)
          if (this.active?.stop) { result.skipped.push(...candidates); continue }
          const completed = result.deleted.length + result.failed.length
          this.hooks.progress({ ticket, completed, total: files.length, canStop: completed + candidates.length < files.length })
          const batch = candidates.filter(file => {
            const live = this.library.cloudFile(file.trackId ? { trackId: file.trackId } : { sourceId, path: file.path })
            if (live ? live.trackId === file.trackId && sameFile(file, live) : !file.trackId) return true
            result.failed.push({ file, message: changed })
            return false
          })
          const results = batch.length ? await this.providers[sourceId].deleteFiles(batch).catch(() => []) : []
          const confirmed: CloudDeleteFile[] = []
          batch.forEach((file, index) => {
            const outcome = results.length === batch.length ? results[index] : unknown
            if (outcome.status === 'deleted') confirmed.push(file)
            else result.failed.push({ file, message: outcome.message, uncertain: outcome.status === 'unknown' })
          })
          if (confirmed.length) {
            this.generation++
            const keys = new Set(confirmed.map(f => f.remoteId))
            for (const [key, file] of this.listings.get(sourceId) ?? []) {
              if (keys.has(file.remoteId)) this.listings.get(sourceId)?.delete(key)
            }
            try {
              const conflicts = this.library.markCloudDeleted(confirmed)
              for (const file of confirmed) {
                if (file.trackId && conflicts.has(file.trackId)) result.failed.push({ file,
                  message: '网盘已删除，曲库记录已经变化。请刷新音乐库核对。' })
                else result.deleted.push(file)
              }
            } catch {
              for (const file of confirmed) result.failed.push({ file, uncertain: true,
                message: '网盘已删除，曲库更新失败。请刷新音乐库。' })
            }
          }
        }
      }
      this.hooks.progress({ ticket, completed: result.deleted.length + result.failed.length, total: files.length, canStop: false })
      if (result.deleted.length) this.hooks.deleted(result.deleted)
      return result
    })
  }
}
