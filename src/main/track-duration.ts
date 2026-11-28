import type { LibraryService } from './library'
import { sameLocalTrackFile, validateLocalTrackFile } from './local-track-file'
import { probeAudioFormat, probeTags } from './track-identification'

/**
 * 本地曲目时长（duration_sec）后台探测与持久化（Corner Web 服务端）。
 *
 * 设计约束：
 * - 只读：复用 track-identification 的 ffprobe 白名单与 probeTags（8s 超时、禁网络协议），
 *   绝不修改音频文件；本模块不新增任何 exec 调用面。
 * - 权威写入：时长只由服务端探测结果写入（带 is_deleted/duration_sec IS NULL 守卫），
 *   不开放任何 HTTP 写入口，也不接受浏览器提供的时长。
 * - 有界并发：固定 2 个 worker 的队列；同一曲目在队列中/探测中只存在一份 Promise（去重）。
 * - 按需优先：ensureTrackDuration 把曲目插到队首（已在探测中则复用同一 Promise）。
 * - 失败可重试：探测无结果、文件在探测期间变化/不可用、守卫未命中都保持 NULL，
 *   不写任何消极标记，下一次扫描后的 backfill 或按需请求可重试。
 *   （按需路径有 60s 内存冷却：探测失败的曲目短时间内重复请求直接返回 null，
 *   避免浏览器 range GET 反复触发探测；backfill 不受冷却限制。）
 * - 跳过已知值：backfill 只查缺时长（NULL/非正值）的行；按需请求先读库。
 */

const PROBE_WORKERS = 2
/** 按需请求的失败后冷却：期间重复请求直接返回 null（内存态，重启即清除）。 */
const ON_DEMAND_FAILURE_COOLDOWN_MS = 60_000

export interface DurationBackfillStats {
  /** 本次实际尝试探测的曲目数（缺时长且格式受支持）。 */
  candidates: number
  /** 缺时长但扩展名不在白名单的曲目数（每次只做扩展名判断，不发起探测）。 */
  unsupported: number
  /** 本次拿到时长的曲目数（含并发下已被其它写入者填上的）。 */
  filled: number
  /** 探测未得到时长的曲目数（损坏/探测期间文件变化/暂不可用）；保持 NULL 可重试。 */
  unresolved: number
}

interface PendingProbe {
  promise: Promise<number | null>
  resolve: (value: number | null) => void
}

export class TrackDurationService {
  private readonly queue: string[] = []
  private readonly pending = new Map<string, PendingProbe>()
  private readonly cooldownUntil = new Map<string, number>()
  private activeWorkers = 0
  private backfillInFlight: Promise<DurationBackfillStats> | null = null

  constructor(private readonly library: LibraryService) {}

  /**
   * 单曲按需获取时长（ffprobe 原始秒数，含小数）：已有有效值（>0）直接返回；
   * 缺值则排入探测队列队首。非本地/已删除/不存在的曲目、探测失败均返回 null（不写库、可重试）；
   * 刚失败过的曲目在冷却期内直接返回 null。
   */
  ensureTrackDuration(trackId: string): Promise<number | null> {
    const row = this.library.getTrackRow(trackId)
    if (!row || row.source_id !== 'local') return Promise.resolve(null)
    if (row.duration_sec !== null && row.duration_sec > 0) return Promise.resolve(row.duration_sec)
    const until = this.cooldownUntil.get(trackId)
    if (until !== undefined) {
      if (Date.now() < until) return Promise.resolve(null)
      this.cooldownUntil.delete(trackId)
    }
    return this.enqueue(trackId, true)
  }

  /** 全量补缺（每次扫描成功后触发）：进行中复用同一 Promise；返回计数供日志。 */
  backfillMissingDurations(): Promise<DurationBackfillStats> {
    if (this.backfillInFlight) return this.backfillInFlight
    const task = this.runBackfill().finally(() => { this.backfillInFlight = null })
    this.backfillInFlight = task
    return task
  }

  private async runBackfill(): Promise<DurationBackfillStats> {
    const stats: DurationBackfillStats = { candidates: 0, unsupported: 0, filled: 0, unresolved: 0 }
    const waiting: Promise<void>[] = []
    for (const id of this.library.listLocalTrackIdsMissingDuration()) {
      const row = this.library.getTrackRow(id)
      if (!row) continue // 列举后被删除：守卫查询已过滤，这里兜底
      if (!probeAudioFormat(row.path)) {
        stats.unsupported += 1
        continue
      }
      stats.candidates += 1
      waiting.push(this.enqueue(id, false).then(duration => {
        if (duration === null) stats.unresolved += 1
        else stats.filled += 1
      }))
    }
    await Promise.all(waiting)
    return stats
  }

  private enqueue(trackId: string, priority: boolean): Promise<number | null> {
    const existing = this.pending.get(trackId)
    if (existing) {
      if (priority) this.prioritize(trackId)
      return existing.promise
    }
    let resolve!: (value: number | null) => void
    const promise = new Promise<number | null>(res => { resolve = res })
    this.pending.set(trackId, { promise, resolve })
    if (priority) this.queue.unshift(trackId)
    else this.queue.push(trackId)
    this.kick()
    return promise
  }

  /** 按需请求插队到队首；正在探测（已出队）的曲目无需调整。 */
  private prioritize(trackId: string): void {
    const index = this.queue.indexOf(trackId)
    if (index > 0) {
      this.queue.splice(index, 1)
      this.queue.unshift(trackId)
    }
  }

  private kick(): void {
    while (this.activeWorkers < PROBE_WORKERS && this.queue.length > 0) {
      const trackId = this.queue.shift()!
      this.activeWorkers += 1
      void this.probeAndStore(trackId)
        .then(duration => {
          const entry = this.pending.get(trackId)
          this.pending.delete(trackId)
          if (duration === null) this.cooldownUntil.set(trackId, Date.now() + ON_DEMAND_FAILURE_COOLDOWN_MS)
          else this.cooldownUntil.delete(trackId)
          entry?.resolve(duration)
        })
        .finally(() => {
          this.activeWorkers -= 1
          this.kick()
        })
    }
  }

  /** 单曲目探测：任何失败都返回 null（不写库），允许之后重试。 */
  private async probeAndStore(trackId: string): Promise<number | null> {
    try {
      // 出队后重读行：排队期间可能已被删除、或时长已被其它路径写入。
      const row = this.library.getTrackRow(trackId)
      if (!row || row.source_id !== 'local') return null
      if (row.duration_sec !== null && row.duration_sec > 0) return row.duration_sec
      const format = probeAudioFormat(row.path)
      if (!format) return null

      const before = await validateLocalTrackFile(row.path)
      const probe = await probeTags(before.path, format)
      if (probe.duration === null) return null

      // 探测期间文件被替换/移动/删除：结果可能不属于当前文件，丢弃并保持 NULL 待重试。
      let after
      try {
        after = await validateLocalTrackFile(row.path)
      } catch {
        return null
      }
      if (!sameLocalTrackFile(before, after)) return null

      // 守卫写入：仅本地活跃且仍缺时长的行；并发写入/中途删除安全。
      if (this.library.setLocalTrackDurationIfMissing(trackId, probe.duration)) return probe.duration
      // 守卫未命中：并发已填上有效值 → 以库内值为准；行已删除/来源变化 → null（不是无条件返回探测值）。
      const current = this.library.getTrackRow(trackId)
      return current && current.source_id === 'local' &&
        current.duration_sec !== null && current.duration_sec > 0
        ? current.duration_sec
        : null
    } catch {
      return null
    }
  }
}
