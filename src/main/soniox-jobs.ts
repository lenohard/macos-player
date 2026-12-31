import { execFile } from 'node:child_process'
import { existsSync, readdirSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { LyricProgress, LyricRequest, LyricResponse, SonioxLyrics } from '../shared/ipc'
import type { LibraryService, TranscriptionTarget } from './library'
import { sameLocalTrackFile, validateLocalTrackFile, type LocalTrackFileSnapshot } from './local-track-file'
import { readPrivateFile, readSonioxCache } from './soniox-lyrics'

const ID = /^[a-f0-9-]{36}$/
const SHA = /^[a-f0-9]{64}$/
const MD5 = /^[a-f0-9]{32}$/
const KEY = /^[a-zA-Z0-9._:/+=-]{10,400}$/
interface Settings { key: string; since: number | null }
export interface SonioxConfig {
  read(): Settings | undefined
  write(settings: Settings): void
}
type Work = { track: TranscriptionTarget } | { resume: string }
type WorkerResult = { sha: string; md5: string } | { error: string }
type Intent = 'automatic' | 'manual' | 'recover'
type Imported = SonioxLyrics['status'] | 'skipped'
interface Options {
  directory: string
  script: string
  music: string
  config: SonioxConfig
  worker?: (work: Work, key: string) => Promise<WorkerResult>
}
function valid(config: Settings): boolean {
  return typeof config?.key === 'string' && KEY.test(config.key) &&
    (config.since === null || (Number.isSafeInteger(config.since) && config.since > 0 && config.since <= Date.now()))
}
function failure(code: string): string {
  switch (code) {
    case 'auth': return '请在 Corner Web 主机上检查 Soniox 密钥。'
    case 'billing': return 'Soniox 额度不足，已暂停提交。'
    case 'changed': return '本地文件已变动，请刷新曲库。'
    case 'duration': return '仅支持 2 秒至 5 小时的音频。'
    case 'decode': case 'duration_mismatch': return '音频解码或时长检查未通过，未上传。'
    case 'busy': return '该音频已有转录任务，请稍后刷新。'
    case 'worker': return '请在主机上检查转录工具。'
    case 'ambiguous': case 'reconcile': case 'pending': return '正在核对上次提交，已阻止重复上传。'
    case 'remote_failed': return 'Soniox 未能处理这份音频。'
    default: return '转录暂未完成。可稍后重试，已提交的任务会复用。'
  }
}

async function currentFile(t: TranscriptionTarget): Promise<LocalTrackFileSnapshot> {
  const file = await validateLocalTrackFile(t.path)
  if (file.size !== t.size || Math.trunc(file.mtimeMs) !== t.modifiedAt) throw new Error('changed')
  return file
}

/**
 * A single queue for new arrivals, manual requests and recovery. Only an explicit
 * opt-in on this Web installation creates a cutoff. Scans never move it backwards.
 * Remote submissions have a separate content-addressed receipt in the worker.
 */
export class SonioxJobs {
  private settings?: Settings
  private message?: string
  private active: string | null = null
  private closed = false
  private blocked = false
  private readonly queue = new Map<string, Intent>()
  private readonly errors = new Map<string, string>()
  private readonly pending: string
  constructor(private readonly library: LibraryService, private readonly options: Options) {
    this.pending = join(options.directory, 'soniox-v1', 'pending')
    try {
      const config = options.config.read()
      if (config && !valid(config)) throw new Error('settings')
      this.settings = config
    } catch { this.message = '无法读取本机 Soniox 设置。' }
  }

  get automatic(): boolean { return this.settings?.since != null }
  status(): LyricProgress {
    return { configured: !!this.settings, automatic: this.automatic, queued: this.queue.size,
      running: !!this.active, message: this.message }
  }
  busy(id: string): boolean { return !!id && (this.active === id || this.queue.has(id)) }
  error(id: string): string | undefined { return this.errors.get(id) }
  close(): void {
    this.closed = true
    this.queue.clear()
    // Do not kill the process after a billable POST. Its recovery marker survives a restart.
  }

  configure(key: string, since: number | null = this.settings?.since ?? null): void {
    const config = { key, since }
    if (!valid(config)) throw new Error('invalid')
    this.options.config.write(config)
    this.settings = config
    this.errors.clear()
    this.message = undefined
    this.blocked = false
    if (!since) {
      for (const [id, request] of this.queue) if (request === 'automatic') this.queue.delete(id)
    }
    this.scan()
  }
  setAutomatic(enabled: boolean): void {
    if (!this.settings) throw new Error('unconfigured')
    this.configure(this.settings.key, enabled ? this.settings.since ?? Date.now() : null)
  }
  scan(): void {
    if (!this.settings || this.closed || this.blocked) return
    try {
      if (existsSync(this.pending)) {
        for (const name of readdirSync(this.pending)) {
          if (!/^[a-f0-9-]{36}\.json$/.test(name)) continue
          const id = name.slice(0, -5)
          if (!this.busy(id)) this.queue.set(id, 'recover')
        }
      }
      if (this.settings.since != null) {
        for (const t of this.library.transcriptionTargets(this.settings.since)) {
          if (!this.busy(t.id)) this.queue.set(t.id, 'automatic')
        }
      }
      this.pump()
    } catch { this.message = '暂时无法检查待转录歌曲。' }
  }
  afterCheck(id: string): void {
    if (this.closed || this.blocked || !ID.test(id) || this.busy(id) || !this.automatic) return
    if (!this.library.transcriptionTargets(this.settings!.since!, id)[0]) return
    this.queue.set(id, 'automatic')
    this.pump()
  }
  hasDraft(id: string, size: number, mtime: number): boolean {
    return ID.test(id) && existsSync(join(this.options.directory, 'drafts', [id, size, mtime, 'json'].join('.')))
  }
  async request(id: string, provider: LyricRequest): Promise<LyricResponse | { error: string }> {
    if (!ID.test(id) || this.closed) return { error: '曲目不可用。' }
    if (provider === 'legacy') {
      const t = this.library.getTrackDetail(id)
      if (t?.sourceId === 'local' && this.hasDraft(t.id, t.size, t.modifiedAt)) {
        try {
          await currentFile(t)
          const name = [id, t.size, t.modifiedAt, 'json'].join('.')
          const file = await readPrivateFile(join(this.options.directory, 'drafts', name), 96 * 1024)
          const data = JSON.parse(file.toString('utf8'))
          if (data.size === t.size && data.mtime === t.modifiedAt && typeof data.text === 'string' &&
            data.text.trim() && data.text.length <= 16000) return { status: 'legacy', text: data.text }
        } catch { /* Treat stale and unsafe drafts as unavailable. */ }
      }
      return { error: '没有可用的旧草稿。' }
    }
    if (provider !== 'soniox' || !this.settings) return { error: '尚未配置 Soniox。' }
    if (this.active === id) return { status: 'running' }
    const t = this.library.transcriptionTargets(0, id)[0]
    if (!t) return { error: '仅支持已检查、缺歌词且音频正常的歌曲。' }
    this.blocked = false
    this.errors.delete(id)
    this.queue.set(id, 'manual')
    this.pump()
    return { status: this.active === id ? 'running' : 'queued' }
  }

  /** Import can only consume an existing, cleaned receipt. It can never submit audio. */
  async importCache(id: string, sha: string): Promise<Imported> {
    if (!ID.test(id) || !SHA.test(sha)) throw new Error('invalid')
    const t = this.library.transcriptionTargets(0, id)[0]
    if (!t) return 'skipped'
    if (!t.md5 || !MD5.test(t.md5)) throw new Error('unchecked')
    return this.apply(t, await currentFile(t), sha, t.md5)
  }

  private async apply(t: TranscriptionTarget, before: LocalTrackFileSnapshot, sha: string, md5: string): Promise<Imported> {
    if (t.md5 && md5 !== t.md5) throw new Error('changed')
    const result = await readSonioxCache(this.options.directory, sha, md5, t.size)
    if (!sameLocalTrackFile(before, await currentFile(t))) throw new Error('changed')
    if (this.closed || !this.library.applyTranscription(t, result)) return 'skipped'
    return result.info.status
  }
  private pump(): void {
    if (this.active || this.closed || !this.settings || this.blocked) return
    const next = this.queue.entries().next()
    if (next.done) return
    const [id, intent] = next.value
    this.queue.delete(id)
    this.active = id
    this.errors.delete(id)
    void this.process(id, intent, this.settings).catch((error: unknown) => {
      const code = error instanceof Error ? error.message : ''
      if (code === 'paused') return
      if (code === 'auth' || code === 'billing') {
        this.blocked = true
        this.queue.clear()
      }
      this.message = failure(code)
      this.errors.set(id, this.message)
    }).finally(() => {
      this.active = null
      this.pump()
    })
  }
  private async process(id: string, intent: Intent, settings: Settings): Promise<void> {
    const since = intent === 'automatic' ? settings.since : 0
    if (since === null) return
    let track = this.library.transcriptionTargets(since, id)[0]
    const recover = intent === 'recover'
    if (!track && !recover) return
    let before: LocalTrackFileSnapshot | undefined
    if (!recover) {
      before = await currentFile(track)
      if (this.closed || (intent === 'automatic' && this.settings?.since !== since)) return
      const check = this.library.transcriptionTargets(since, id)[0]
      if (!check || check.size !== track.size || check.modifiedAt !== track.modifiedAt ||
          check.md5 !== track.md5 || check.path !== track.path) return
    }
    const work: Work = recover ? { resume: id } : { track }
    const response = this.options.worker
      ? await this.options.worker(work, settings.key) : await this.execute(work, settings.key)
    if ('error' in response) throw new Error(response.error)
    if (this.closed) return
    if (recover) {
      track = this.library.transcriptionTargets(0, id)[0]
      if (track?.md5 && track.md5 === response.md5) before = await currentFile(track)
    }
    if (before) await this.apply(track, before, response.sha, response.md5)
    if (this.closed) return
    await rm(join(this.pending, id + '.json'), { force: true })
    if (!this.errors.size) this.message = undefined
  }

  private execute(work: Work, key: string): Promise<WorkerResult> {
    const { directory, script, music } = this.options
    return new Promise((resolve, reject) => {
      const child = execFile(join(directory, 'venv', 'bin', 'python'),
        ['-E', '-s', '-B', '-u', join(dirname(script), 'lyrics.py')], {
          cwd: directory, env: { HOME: process.env.HOME, LANG: 'en_US.UTF-8',
            PATH: '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin',
            CORNER_ENRICH_DIR: directory, CORNER_MUSIC_DIR: music,
            OMP_NUM_THREADS: '1', OPENBLAS_NUM_THREADS: '1', VECLIB_MAXIMUM_THREADS: '1' },
          encoding: 'utf8', timeout: 30 * 60_000, killSignal: 'SIGKILL', maxBuffer: 32 * 1024
        }, (error, stdout) => {
          if (!error) {
            try {
              const data = JSON.parse(stdout)
              if (typeof data.error === 'string' || (SHA.test(data.sha) && MD5.test(data.md5))) return resolve(data)
            } catch { /* A worker exception is not user-visible. */ }
          }
          reject(new Error('worker'))
        })
      child.stdin?.on('error', () => reject(new Error('worker')))
      child.stdin?.end(JSON.stringify({ ...work, key }) + '\n')
    })
  }
}
