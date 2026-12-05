import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import type { LibraryService, TrackRow } from './library'
import { decideAutoApply, scoreCandidates } from './identification-scoring'
import type { CandidateScore, ScoreDecision } from './identification-scoring'
import { trustedCoverUrl } from '../shared/cover-url'
import type {
  AutoIdentificationMutation,
  AutoIdentificationPending,
  AutoIdentificationState,
  AutoIdentificationTrack,
  MusicBrainzCandidate,
  Track,
  TrackDetail,
  TrackIdentification,
  TrackIdentificationResult
} from '../shared/ipc'

/**
 * 播放时自动指纹识别（Corner Web 与桌面各自独立的配置和记录）。
 *
 * 设计约束：
 * - 复用 identifyTrack(track,'fingerprint') 的全部限流/并发保护；本模块额外保证
 *   同一时刻只发起一次自动请求（避免与前端/手工识别抢占），忙时返回 429 供前端退避。
 * - 自动写入由综合置信度决定（identification-scoring.ts，门槛见 decideAutoApply）：
 *   计分证据 = 检索/指纹分数 + 文件名 + 既有标签 + 时长（同源只计一次）；要求
 *   provider 分 ≥ 90、≥2 项证据且含本地证据、置信度 ≥ 95、跨身份显著领先、
 *   同身份录音未贴身难分、版本标记（live/remaster 等）一致。候选一致与 AcoustID
 *   命中溯源只入审计（含免责说明），不计分：同一次命中可映射多个录音，hit ≠ 独立提交。
 *   低置信度/incomplete 一律不写入，回落待确认；incomplete 0 候选不落地、可重试；
 * - 零候选走 no-result 永久无匹配，不进待确认。
 * - 暂时性错误及 incomplete 零候选不写持久记录、不计为无匹配，允许随后重试。
 * - 无匹配（AcoustID 正常返回但 0 候选、结果完整）永久记录 no-result，之后不再自动重查
 *   （含历史冷却已过期的旧行）；旧版本回滚兼容见 NO_MATCH_SENTINEL_AT。
 * - 开关关闭：保留队列与持久记录，不写尚未完成的自动结果（以启用代数判定，
 *   过渡期 OFF→ON 后也不落地旧请求的结果）；正在进行的请求不落地。
 * - resolve 只接受 pending 中实际存的候选 recordingId（null = 忽略），且绝不覆盖
 *   更新的手工识别；曲目已识别/已删除时幂等清理。
 * - 独立轻量 SQLite 文件（<dataDir>/auto-identification.sqlite，同 node:sqlite 引擎）：
 *   不迁移主 library.sqlite，旧版本回滚后仍能正常打开主库。评分审计输出结构化
 *   console 日志（不含本机路径/文件名原文）。
 */

const PERSIST_TABLE = `
CREATE TABLE IF NOT EXISTS auto_identification_persist (
  track_id TEXT PRIMARY KEY,
  state TEXT NOT NULL CHECK (state IN ('active','no-result','ignored')),
  result_json TEXT,
  next_attempt_at INTEGER,
  updated_at INTEGER NOT NULL
)
`
const SETTINGS_TABLE = `
CREATE TABLE IF NOT EXISTS auto_identification_settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
)
`
/**
 * 无匹配行 next_attempt_at 写入的远期哨兵：新版本对 no-result 一律跳过（不看此列），
 * 仅为旧版本回滚后仍按「冷却未到期」跳过，避免回滚期间重查。
 */
const NO_MATCH_SENTINEL_AT = 4102444800000 // 2100-01-01T00:00:00Z
const TRACK_ID_PATTERN = /^[0-9a-f-]{36}$/i

export interface AutoIdentificationDeps {
  /** 单曲指纹识别；实现须复用 identifyTrack(track,'fingerprint',...)。 */
  identify: (track: TrackDetail) => Promise<TrackIdentificationResult>
  /** 数据目录（web-service 传 getDataDir()；测试传临时目录）。 */
  dataDir: string
  /** 测试注入：时间源。 */
  now?: () => number
  /** 桌面允许本地与已接入的网盘曲目；Web 保持仅本地曲目的默认限制。 */
  allowCloudTracks?: boolean
}

type PersistState = 'active' | 'no-result' | 'ignored'
interface PersistRow {
  track_id: string
  state: PersistState
  result_json: string | null
  next_attempt_at: number | null
  updated_at: number
}

export class AutoIdentificationError extends Error {
  readonly status: number
  constructor(message: string, status: number) {
    super(message)
    this.name = 'AutoIdentificationError'
    this.status = status
  }
}

function parsePersistedResult(json: string | null): TrackIdentificationResult | null {
  if (!json) return null
  try {
    const raw = JSON.parse(json) as TrackIdentificationResult
    if (!raw || typeof raw !== 'object' || !Array.isArray(raw.candidates)) return null
    return {
      localDurationSec: typeof raw.localDurationSec === 'number' ? raw.localDurationSec : null,
      candidates: raw.candidates.filter((item): item is MusicBrainzCandidate =>
        Boolean(item) && typeof item === 'object' && typeof (item as MusicBrainzCandidate).id === 'string'),
      matchedBy: raw.matchedBy === 'text' || raw.matchedBy === 'fingerprint' ? raw.matchedBy : undefined,
      incomplete: raw.incomplete === true ? true : undefined,
      notice: typeof raw.notice === 'string' ? raw.notice : undefined
    }
  } catch {
    return null
  }
}

function toTrack(row: TrackRow): Track {
  return {
    id: row.id,
    title: row.title,
    artist: row.artist,
    durationSec: row.duration_sec,
    sourceId: row.source_id,
    playbackUrl: `app-media://${row.id}/audio`,
    identified: Boolean(row.mb_recording_id || row.ai_identified_at != null),
    coverUrl: trustedCoverUrl(row.cover_url)
  }
}

export class AutoIdentificationService {
  private readonly now: () => number
  private readonly db: DatabaseSync
  private enabled: boolean
  /** 每次开关切换自增；识别请求落地前比对，过渡期（OFF→ON）不应用旧结果。 */
  private generation = 0
  /** 正在进行的自动识别请求（同一时刻至多一个）。 */
  private inFlight: Promise<void> | null = null

  private readonly library: LibraryService
  private readonly deps: AutoIdentificationDeps

  constructor(library: LibraryService, deps: AutoIdentificationDeps) {
    this.library = library
    this.deps = deps
    this.now = deps.now ?? Date.now
    this.db = new DatabaseSync(join(deps.dataDir, 'auto-identification.sqlite'))
    this.db.exec('PRAGMA journal_mode = WAL')
    this.db.exec(PERSIST_TABLE)
    this.db.exec(SETTINGS_TABLE)
    const setting = this.db.prepare(
      'SELECT value FROM auto_identification_settings WHERE key = ?'
    ).get('enabled') as { value: string } | undefined
    this.enabled = setting?.value === '1'
  }

  close(): void {
    this.db.close()
  }

  state(): AutoIdentificationState {
    // active 行（预期数量小）：行无效（曲目已删除/手工识别）时顺带删除。
    // no-result 行需返回到 noMatch：只展示仍存在且未识别的曲目（已删除/已手工
    // 识别的条目不展示，但保留行以免曲目恢复后重查）。ignored 历史不全表扫描。
    const pending: AutoIdentificationPending[] = []
    for (const row of this.activeRows()) {
      const track = this.library.getTrackRow(row.track_id)
      if (!track || track.mb_recording_id || track.ai_identified_at != null) {
        this.remove(row.track_id)
        continue
      }
      const result = parsePersistedResult(row.result_json)
      if (result) pending.push({ trackId: row.track_id, title: track.title, artist: track.artist, result })
    }
    const noMatch: AutoIdentificationTrack[] = []
    for (const row of this.noResultRows()) {
      const track = this.library.getTrackRow(row.track_id)
      if (!track || track.mb_recording_id || track.ai_identified_at != null) continue
      noMatch.push({ trackId: row.track_id, title: track.title, artist: track.artist })
    }
    return { enabled: this.enabled, pending, noMatch }
  }

  setEnabled(enabled: boolean): AutoIdentificationState {
    if (typeof enabled !== 'boolean') throw new AutoIdentificationError('开关参数必须是布尔值。', 400)
    this.db.prepare(`
      INSERT INTO auto_identification_settings (key, value) VALUES ('enabled', ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value
    `).run(enabled ? '1' : '0')
    if (this.enabled !== enabled) {
      this.enabled = enabled
      this.generation += 1
    }
    return this.state()
  }

  /**
   * 播放中触发一次自动识别。忙（已有自动请求在进行）返回 429；
   * 暂时性识别失败原样抛给调用方（cli-server 映射 FingerprintError 的
   * status，前端自行退避）；其余情况总是返回最新状态（+ 自动应用成功时的 track）。
   */
  async identifyPlaying(trackId: string): Promise<AutoIdentificationMutation> {
    if (typeof trackId !== 'string' || !TRACK_ID_PATTERN.test(trackId)) {
      throw new AutoIdentificationError('无效的曲目 id。', 400)
    }
    if (this.inFlight) throw new AutoIdentificationError('已有自动识别正在处理，请稍后重试。', 429)
    const track = this.library.getTrackDetail(trackId)
    if (!track || (!this.deps.allowCloudTracks && track.sourceId !== 'local')) {
      throw new AutoIdentificationError('曲目不存在或不是受支持的曲目。', 404)
    }
    const persisted = this.rowOf(trackId)
    // no-result 永久跳过：不看 next_attempt_at（旧冷却行/已到期行同样不再自动重查）。
    if (track.identified || track.mbRecordingId || persisted?.state === 'active' || persisted?.state === 'ignored' ||
        persisted?.state === 'no-result' || !this.enabled) {
      return { state: this.state() }
    }

    const generation = this.generation
    const run = (async (): Promise<void> => {
      const result = await this.deps.identify(track)
      // 落地前重查：开关在请求期间切换（含 OFF→ON）则不落地；曲目被手工识别/
      // 删除则清理旧记录。暂时性错误由 catch 交给调用方，不写任何持久状态。
      if (generation !== this.generation) return
      const current = this.library.getTrackDetail(trackId)
      if (!current || current.identified || current.mbRecordingId) {
        this.remove(trackId)
        return
      }
      this.absorbResult(current, result)
    })()
    this.inFlight = run
    try {
      await run
    } finally {
      if (this.inFlight === run) this.inFlight = null
    }
    const track2 = this.library.getTrackRow(trackId)
    return track2?.mb_recording_id
      ? { state: this.state(), track: toTrack(track2) }
      : { state: this.state() }
  }

  /**
   * 用户确认/忽略待确认条目。recordingId 必须来自该 pending 实际存储的候选；
   * null = 忽略此曲目。曲目已被手工识别 → 只清理待确认，不覆盖；曲目不存在 → 幂等成功。
   */
  resolve(trackId: string, recordingId: string | null): AutoIdentificationMutation {
    if (typeof trackId !== 'string' || !TRACK_ID_PATTERN.test(trackId) ||
        (recordingId !== null && typeof recordingId !== 'string')) {
      throw new AutoIdentificationError('trackId 必须是字符串，recordingId 必须是字符串或 null。', 400)
    }
    const row = this.rowOf(trackId)
    const track = this.library.getTrackDetail(trackId)
    if (!track) {
      if (row) this.remove(trackId)
      return { state: this.state() }
    }
    if (track.identified || track.mbRecordingId) {
      // 已被更新的手工识别解决：幂等返回现状（不动 ignored/no-result 记录）。
      if (row?.state === 'active') this.remove(trackId)
      return { state: this.state(), track: toTrack(this.library.getTrackRow(trackId)!) }
    }
    if (row?.state !== 'active') {
      // 从未进入待确认或已被处理（ignored/no-result）：幂等返回现状。
      return { state: this.state(), track: toTrack(this.library.getTrackRow(trackId)!) }
    }
    if (recordingId === null) {
      this.upsert(trackId, 'ignored', null, null)
      return { state: this.state(), track: toTrack(this.library.getTrackRow(trackId)!) }
    }
    // 只接受 pending 中实际存在的候选，防止提交任意未存候选。
    const candidate = parsePersistedResult(row.result_json)?.candidates.find(item => item.id === recordingId)
    if (!candidate) throw new AutoIdentificationError('识别候选不存在或已失效。', 400)
    const input: TrackIdentification = {
      recordingId: candidate.id,
      releaseId: candidate.releaseId,
      artistId: candidate.artistId,
      album: candidate.album,
      coverUrl: candidate.coverUrl,
      score: candidate.score,
      title: candidate.title,
      artist: candidate.artist
    }
    try {
      this.library.applyIdentification(trackId, input)
    } catch (error) {
      throw new AutoIdentificationError(error instanceof Error ? error.message : '未能保存所选识别结果。', 409)
    }
    this.remove(trackId)
    const updated = this.library.getTrackRow(trackId)
    return updated ? { state: this.state(), track: toTrack(updated) } : { state: this.state() }
  }

  // ---- 评分审计（结构化日志，不落库、不含路径/文件名） ----

  private logAudit(trackId: string, decision: ScoreDecision, scores: CandidateScore[]): void {
    console.log(`[Auto identification] ${JSON.stringify({
      trackId, decision: decision.action, reason: decision.reason, scores
    })}`)
  }

  // ---- 内部 ----

  private activeRows(): PersistRow[] {
    return this.db.prepare(
      `SELECT track_id, state, result_json, next_attempt_at, updated_at
       FROM auto_identification_persist WHERE state = 'active' ORDER BY updated_at DESC`
    ).all() as unknown as PersistRow[]
  }

  private noResultRows(): PersistRow[] {
    return this.db.prepare(
      `SELECT track_id, state, result_json, next_attempt_at, updated_at
       FROM auto_identification_persist WHERE state = 'no-result' ORDER BY updated_at DESC`
    ).all() as unknown as PersistRow[]
  }

  private rowOf(trackId: string): PersistRow | undefined {
    return this.db.prepare(
      `SELECT track_id, state, result_json, next_attempt_at, updated_at
       FROM auto_identification_persist WHERE track_id = ?`
    ).get(trackId) as PersistRow | undefined
  }

  private upsert(trackId: string, state: PersistState, result: TrackIdentificationResult | null, nextAttemptAt: number | null): void {
    this.db.prepare(`
      INSERT INTO auto_identification_persist (track_id, state, result_json, next_attempt_at, updated_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(track_id) DO UPDATE SET
        state = excluded.state,
        result_json = excluded.result_json,
        next_attempt_at = excluded.next_attempt_at,
        updated_at = excluded.updated_at
    `).run(trackId, state, result ? JSON.stringify(result) : null, nextAttemptAt, this.now())
  }

  private remove(trackId: string): void {
    this.db.prepare('DELETE FROM auto_identification_persist WHERE track_id = ?').run(trackId)
  }

  /**
   * 识别结果落地：按综合置信度决策（identification-scoring.ts）并记审计：
   * 高置信完整候选 → 自动写入；低置信/incomplete/多候选未显著领先/版本不一致 →
   * 待确认；incomplete 0 候选 → 不落地可重试；零候选 → no-result 永久无匹配。
   */
  private absorbResult(track: TrackDetail, result: TrackIdentificationResult): void {
    const trackId = track.id
    const scores = scoreCandidates(track, result)
    const decision = decideAutoApply(scores, { incomplete: Boolean(result.incomplete) })
    this.logAudit(trackId, decision, scores)
    if (decision.action === 'deferred') return
    if (decision.action === 'no-result') {
      // 已有待确认结果时，空结果覆盖会丢数据；保持原记录。
      if (this.rowOf(trackId)?.state !== 'active') {
        this.upsert(trackId, 'no-result', null, NO_MATCH_SENTINEL_AT)
      }
      return
    }
    if (decision.action === 'pending') {
      this.upsert(trackId, 'active', result, null)
      return
    }
    const chosen = result.candidates.find(item => item.id === decision.candidateId)
    if (!chosen) {
      this.upsert(trackId, 'active', result, null)
      return
    }
    const input: TrackIdentification = {
      recordingId: chosen.id,
      releaseId: chosen.releaseId,
      artistId: chosen.artistId,
      album: chosen.album,
      coverUrl: chosen.coverUrl,
      score: chosen.score,
      title: chosen.title,
      artist: chosen.artist
    }
    try {
      this.library.applyIdentification(trackId, input)
    } catch {
      // 应用失败（曲目正在删除/编辑等）：转待确认，不丢候选。
      this.upsert(trackId, 'active', result, null)
      return
    }
    this.remove(trackId)
  }
}
