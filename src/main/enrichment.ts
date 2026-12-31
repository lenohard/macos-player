import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { existsSync } from 'node:fs'
import { readCachedCover } from './cover-cache'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import type { EnrichmentStatus } from '../shared/ipc'
import type { EnrichmentResult, EnrichmentTarget, LibraryService } from './library'
import { SonioxJobs, type SonioxConfig } from './soniox-jobs'
import { libraryCover } from './track-summary'

interface EnrichmentOptions {
  directory: string
  script: string
  music: string
  key: () => string
  config: SonioxConfig
}

function validatedResult(data: unknown): data is EnrichmentResult {
  if (!data || typeof data !== 'object') return false
  const r = data as EnrichmentResult
  return ['song', 'instrumental', 'unknown'].includes(r.kind) &&
    (r.audioIssue === undefined || ['preview', 'shortened', 'damaged', 'unplayable'].includes(r.audioIssue)) &&
    (!r.kindSource || ['audio', 'audio-web', 'audio-lyrics', 'audio-transcript'].includes(r.kindSource)) &&
    (!r.source || ['tags', 'fingerprint', 'catalog', 'luna'].includes(r.source)) &&
    Number.isInteger(r.sampleCount) && r.sampleCount >= 0 && r.sampleCount <= 1000 &&
    [r.title, r.artist, r.album, r.url, r.coverUrl, r.coverKey, r.unavailableCoverUrl, r.lyrics, r.searchAliases].every(v => v == null || typeof v === 'string')
}

/** One on-demand process. Only the main process can choose files or commit library changes. */
export class EnrichmentService {
  private child: ChildProcessWithoutNullStreams | null = null
  readonly lyrics: SonioxJobs
  private paused = false
  private automatic = false
  private scanQueued = false
  private progress: Omit<EnrichmentStatus, 'running' | 'counts'> = { processed: 0, total: 0, failed: 0 }

  constructor(private readonly library: LibraryService, private readonly options: EnrichmentOptions) {
    this.lyrics = new SonioxJobs(library, options)
  }

  private environment(): NodeJS.ProcessEnv {
    return {
      HOME: process.env.HOME, PATH: '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin',
      CORNER_ENRICH_DIR: this.options.directory, CORNER_MUSIC_DIR: this.options.music,
      LANG: 'en_US.UTF-8', HF_HUB_OFFLINE: '1', OMP_NUM_THREADS: '1', OPENBLAS_NUM_THREADS: '1',
      VECLIB_MAXIMUM_THREADS: '1'
    }
  }

  close(): void {
    this.pause()
    this.lyrics.close()
  }

  status(): EnrichmentStatus {
    return { ...this.progress, running: this.child !== null, transcription: this.lyrics.status(), counts: this.library.enrichmentCounts() }
  }

  /** One pass after a healthy scan, even when a scan overlaps the current pass. */
  afterScan(): void {
    if (this.paused) return
    if (this.child) this.scanQueued = true
    else this.start(false, true)
  }

  setAutomatic(enabled: boolean): void {
    this.paused = false
    if (!enabled) {
      this.scanQueued = false
      if (this.automatic) this.pause()
    } else this.afterScan()
  }

  pause(): void {
    this.scanQueued = false
    this.paused = true
    const child = this.child
    if (child) {
      this.child = null
      this.progress.message = '已暂停，完成的结果已保存'
      child.stdin.destroy()
      child.kill()
    }
  }

  start(retry: boolean, automatic = false): EnrichmentStatus {
    if (this.child) return this.status()
    this.paused = false
    this.automatic = automatic
    const work = this.library.enrichmentTargets(retry, automatic)
    if (automatic && !work.length) return this.status()
    this.progress = { processed: 0, total: work.length, failed: 0 }
    if (!work.length) {
      this.progress.message = '暂无需要整理的曲目'
      return this.status()
    }
    const { directory, script, music } = this.options
    const python = join(directory, 'venv', 'bin', 'python')
    if (!existsSync(python) || !existsSync(script)) {
      this.progress.message = '本机尚未安装曲库整理工具'
      return this.status()
    }
    const child = spawn(python, ['-E', '-s', '-B', '-u', script], {
      cwd: directory,
      env: { ...this.environment(), PROXY_PORT: process.env.PROXY_PORT }
    })
    this.child = child
    let key = ''
    try { key = this.options.key() } catch { /* Local audio and other catalogs can still run. */ }
    const pending = new Map<string, EnrichmentTarget>()
    let cursor = 0
    let finished = false
    const stop = (message: string): void => {
      if (this.child !== child) return
      this.child = null
      this.progress.message = message
      if (child.exitCode == null) child.kill()
    }
    const fail = (): void => stop('整理中断，已保留完成的结果。可以继续整理。')
    const sendBatch = (): void => {
      if (this.child !== child || pending.size) return
      if (cursor === work.length) {
        finished = true
        child.stdin.end()
        return
      }
      const batch = work.slice(cursor, cursor + 8)
      cursor += batch.length
      for (const target of batch) pending.set(target.id, target)
      child.stdin.write(JSON.stringify({ tracks: batch }) + '\n')
    }
    child.on('error', fail)
    child.stdin.on('error', fail)
    child.stderr.resume() // Decoder diagnostics can include local names. Keep them out of public logs.
    child.once('close', code => {
      if (!finished || code !== 0) return fail()
      stop(this.progress.failed ? '整理完成，部分文件已变动或无法读取，可重试' : '整理完成')
      if (this.scanQueued && !this.child) {
        this.scanQueued = false
        this.afterScan()
      }
    })
    const output = createInterface({ input: child.stdout, crlfDelay: Infinity })
    output.on('line', line => {
      if (this.child !== child) return
      if (line.length > 128 * 1024) return fail()
      let item: { id: string; result?: EnrichmentResult }
      try { item = JSON.parse(line) } catch { return fail() }
      const target = item && pending.get(item.id)
      if (!target) return fail()
      pending.delete(target.id)
      try {
        if (!validatedResult(item.result) || !this.library.applyEnrichment(target, {
          ...item.result, hasDraft: this.lyrics.hasDraft(target.id, target.size, target.modifiedAt)
        })) {
          this.progress.failed++
        } else if (item.result.kind === 'song') this.lyrics.afterCheck(target.id)
      } catch { this.progress.failed++ }
      this.progress.processed++
      sendBatch()
    })
    child.stdin.write(JSON.stringify({ key, retry, automatic }) + '\n')
    sendBatch()
    return this.status()
  }

  async thumbnail(id: string, version: string | null): Promise<Buffer | null> {
    const row = this.library.getTrackRow(id)
    if (!row || row.source_id !== 'local' || !row.cover_key || !/^[0-9a-f]{64}$/.test(row.cover_key) ||
        version !== row.cover_key.slice(0, 16) || !libraryCover(row)?.startsWith('./api/')) return null
    return readCachedCover(join(this.options.directory, 'covers', row.cover_key + '.jpg'))
  }
}
