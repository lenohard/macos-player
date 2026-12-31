import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import type { LibraryService } from './library'
import { compareCandidates, decideAutoApply, scoreCandidates } from './identification-scoring'
import type { CandidateScore, CandidateSimilarityOptions, ScoreDecision } from './identification-scoring'
import { hasIdentification, rowToTrack } from './track-summary'
import type {
  AutoIdentificationMutation,
  AutoIdentificationPending,
  AutoIdentificationState,
  AutoIdentificationTrack,
  MusicBrainzCandidate,
  TrackDetail,
  TrackIdentification,
  TrackIdentificationResult
} from '../shared/ipc'

/**
 * 播放时双通道自动识别（Corner Web 与桌面各自独立的配置和记录）。
 *
 * 设计约束：
 * - 同时复用 identifyTrack 的 fingerprint 与 text 通道及限流；声纹优先，单边命中可作备选。
 *   同一时刻只发起一次自动请求（避免与前端/手工识别抢占），忙时返回 429 供前端退避。
 * - 开启 applySingle 时，合并后唯一有效录音可直接写入。其余自动写入由综合置信度决定（identification-scoring.ts，门槛见 decideAutoApply）：
 *   计分证据 = 检索/指纹分数 + 文件名 + 既有标签 + 时长（同源只计一次）；要求
 *   provider 分 ≥ 90、≥2 项证据且含本地证据、置信度 ≥ 95、跨身份显著领先、
 *   同身份录音未贴身难分、版本标记（live/remaster 等）一致。候选一致与 AcoustID
 *   命中溯源只入审计（含免责说明），不计分：同一次命中可映射多个录音，hit ≠ 独立提交。
 *   合并后只有一条有效候选时直接采用；其他情况继续评分。incomplete 0 候选可重试。
 * - 仅两路均正常完成且零候选才记 no-result；重新播放可重查，不永久屏蔽旧记录。
 * - 超时/网络错误及 incomplete 零候选不写持久记录、不计为无匹配，允许随后重试。
 * - 开关关闭：保留队列与持久记录，不写尚未完成的自动结果（以启用代数判定，
 *   过渡期 OFF→ON 后也不落地旧请求的结果）；正在进行的请求不落地。
 * - resolve 只接受 pending 中实际存的候选 recordingId（null = 忽略），且绝不覆盖
 *   更新的手工识别；曲目已识别/已删除时幂等清理。
 * - 独立轻量 SQLite 文件（<dataDir>/auto-identification.sqlite，同 node:sqlite 引擎），
 *   不迁移主 library.sqlite。通道耗时、合并分歧与评分审计同时输出结构化 console 日志
 *   并保留最近 1000 条到 auto_identification_events（不含本机路径/文件名原文）。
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
const AUDIT_TABLE = `
CREATE TABLE IF NOT EXISTS auto_identification_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  track_id TEXT NOT NULL,
  event TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  created_at INTEGER NOT NULL
)
`
const TRACK_ID_PATTERN = /^[0-9a-f-]{36}$/i

export interface AutoIdentificationDeps {
  /** 单曲识别；自动模式对同一曲目同时请求 fingerprint 与 text。 */
  identify: (track: TrackDetail, method: 'fingerprint' | 'text') => Promise<TrackIdentificationResult>
  /** 数据目录（web-service 传 getDataDir()；测试传临时目录）。 */
  dataDir: string
  lookupShared?: (track: TrackDetail) => Promise<TrackIdentification | null>
  onSaved?: (track: TrackDetail, input: TrackIdentification, manual: boolean) => void
  /** 测试注入：时间源。 */
  now?: () => number
  /** 桌面允许本地与已接入的网盘曲目；Web 保持仅本地曲目的默认限制。 */
  allowCloudTracks?: boolean
  /** 桌面与 Web 均开启唯一有效候选自动采用，多候选继续评分。 */
  applySingle?: boolean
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

type AutoChannel = 'fingerprint' | 'text'
type Audit = (trackId: string, event: 'channel' | 'merge' | 'score', payload: Record<string, unknown>) => void
type FailureKind = 'timeout' | 'network' | 'busy' | 'error'
const CHANNEL_LABEL: Record<AutoChannel, string> = { fingerprint: '声纹', text: 'MusicBrainz 文字检索' }
const FAILURE_LABEL: Record<FailureKind, string> = { timeout: '超时', network: '网络错误', busy: '服务繁忙', error: '查询失败' }

function numericSetting(name: string, fallback: number, min: number, max: number): number {
  const value = Number(process.env[name])
  return process.env[name] && Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : fallback
}

// 可用环境变量调优；纯函数 compareCandidates 也接受同名字段便于回归测试。
const SIMILARITY_OPTIONS: CandidateSimilarityOptions = {
  minTitleScore: numericSetting('CORNER_IDENTIFICATION_TITLE_MIN', 85, 0, 100),
  minArtistScore: numericSetting('CORNER_IDENTIFICATION_ARTIST_MIN', 80, 0, 100),
  minCombinedScore: numericSetting('CORNER_IDENTIFICATION_COMBINED_MIN', 90, 0, 100),
  maxDurationDifferenceSec: numericSetting('CORNER_IDENTIFICATION_DURATION_TOLERANCE_SEC', 10, 0, 120)
}

function failureDetails(error: unknown): { kind: FailureKind; message: string; status?: number } {
  const value = (error && typeof error === 'object' ? error : {}) as { kind?: unknown; status?: unknown; mbStatus?: unknown; message?: unknown; name?: unknown }
  const status = typeof value.status === 'number' ? value.status : typeof value.mbStatus === 'number' ? value.mbStatus : undefined
  const message = typeof value.message === 'string' ? value.message : String(error)
  const explicit = ['timeout', 'network', 'busy', 'error'].includes(String(value.kind)) ? value.kind as FailureKind : null
  const kind = explicit ?? (status === 504 || value.name === 'TimeoutError' || value.name === 'AbortError' || /超时|timed?\s*out/i.test(message) ? 'timeout'
    : status === 429 || value.mbStatus === 503 ? 'busy' : status !== undefined && status < 500 ? 'error' : 'network')
  return { kind, message, status }
}

async function queryChannel(
  deps: AutoIdentificationDeps, track: TrackDetail, channel: AutoChannel, audit: Audit
): Promise<TrackIdentificationResult> {
  const started = performance.now()
  try {
    const result = await deps.identify(track, channel)
    audit(track.id, 'channel', {
      channel, durationMs: Math.round(performance.now() - started),
      outcome: result.incomplete ? 'incomplete' : result.candidates.length ? 'matched' : 'no-match',
      candidateCount: result.candidates.length
    })
    return result
  } catch (error) {
    const failure = failureDetails(error)
    audit(track.id, 'channel', {
      channel, durationMs: Math.round(performance.now() - started),
      outcome: failure.kind, message: failure.message
    })
    throw error
  }
}

function joinNotices(...notices: Array<string | undefined>): string | undefined {
  const text = notices.filter((item): item is string => Boolean(item)).join(' ')
  return text || undefined
}

function mergeAutomaticResults(
  trackId: string,
  fingerprintOutcome: PromiseSettledResult<TrackIdentificationResult>,
  textOutcome: PromiseSettledResult<TrackIdentificationResult>, audit: Audit
): TrackIdentificationResult {
  if (fingerprintOutcome.status === 'fulfilled' && textOutcome.status === 'fulfilled') {
    const fingerprint = fingerprintOutcome.value
    const text = textOutcome.value
    const incomplete = Boolean(fingerprint.incomplete || text.incomplete) || undefined
    if (fingerprint.candidates.length && text.candidates.length) {
      let agreement: { fingerprint: MusicBrainzCandidate; text: MusicBrainzCandidate; similarity: ReturnType<typeof compareCandidates> } | null = null
      for (const fp of fingerprint.candidates) {
        for (const mb of text.candidates) {
          const similarity = compareCandidates(fp, mb, SIMILARITY_OPTIONS)
          if (!similarity.match) continue
          if (!agreement || (similarity.exactId && !agreement.similarity.exactId) ||
              (similarity.exactId === agreement.similarity.exactId && similarity.combinedScore > agreement.similarity.combinedScore)) {
            agreement = { fingerprint: fp, text: mb, similarity }
          }
        }
      }
      if (agreement) {
        audit(trackId, 'merge', { outcome: 'agree', similarity: agreement.similarity,
          fingerprint: agreement.fingerprint.id, text: agreement.text.id })
        return {
          ...fingerprint,
          candidates: [agreement.fingerprint, ...fingerprint.candidates.filter(item => item.id !== agreement!.fingerprint.id)],
          matchedBy: 'fingerprint', sources: ['fingerprint', 'text'], incomplete,
          notice: joinNotices(fingerprint.notice, '声纹与 MusicBrainz 文字检索结果一致。')
        }
      }
      const similarity = compareCandidates(fingerprint.candidates[0], text.candidates[0], SIMILARITY_OPTIONS)
      audit(trackId, 'merge', { outcome: 'conflict', similarity,
        fingerprint: fingerprint.candidates[0], text: text.candidates[0] })
      return {
        ...fingerprint, sources: ['fingerprint'], incomplete,
        notice: joinNotices(fingerprint.notice,
          `两路结果不一致，已按声纹优先。声纹：${fingerprint.candidates[0].title} / ${fingerprint.candidates[0].artist ?? '未知艺术家'}；` +
          `文字：${text.candidates[0].title} / ${text.candidates[0].artist ?? '未知艺术家'}。`)
      }
    }
    const channel: AutoChannel = fingerprint.candidates.length ? 'fingerprint' : 'text'
    const selected = fingerprint.candidates.length ? fingerprint : text
    if (selected.candidates.length) {
      return { ...selected, matchedBy: selected.matchedBy ?? channel, sources: [channel], incomplete,
        notice: joinNotices(selected.notice, `仅${CHANNEL_LABEL[channel]}找到候选，另一路无匹配。`) }
    }
    return {
      localDurationSec: fingerprint.localDurationSec ?? text.localDurationSec,
      candidates: [], sources: ['fingerprint', 'text'], incomplete,
      notice: joinNotices(fingerprint.notice, text.notice,
        incomplete ? '两路结果不完整，本次不记为无匹配，可重试。' : '声纹与 MusicBrainz 文字检索均未找到候选。')
    }
  }

  const outcomes = [
    { channel: 'fingerprint' as const, outcome: fingerprintOutcome },
    { channel: 'text' as const, outcome: textOutcome }
  ]
  const successful = outcomes.find((item): item is { channel: AutoChannel; outcome: PromiseFulfilledResult<TrackIdentificationResult> } =>
    item.outcome.status === 'fulfilled')
  const failures = outcomes.filter((item): item is { channel: AutoChannel; outcome: PromiseRejectedResult } =>
    item.outcome.status === 'rejected').map(item => ({ channel: item.channel, ...failureDetails(item.outcome.reason) }))
  if (successful?.outcome.value.candidates.length) {
    const result = successful.outcome.value
    return { ...result, matchedBy: result.matchedBy ?? successful.channel, sources: [successful.channel],
      notice: joinNotices(result.notice,
        `${failures.map(item => `${CHANNEL_LABEL[item.channel]}${FAILURE_LABEL[item.kind]}`).join('；')}；已采用${CHANNEL_LABEL[successful.channel]}候选。`) }
  }
  const summary = failures.map(item => `${CHANNEL_LABEL[item.channel]}${FAILURE_LABEL[item.kind]}：${item.message}`).join('；')
  const status = failures.some(item => item.kind === 'timeout') ? 504
    : failures.length === 2 && failures.every(item => item.kind === 'busy') ? 429
      : failures.some(item => item.kind === 'network') ? 503 : failures[0]?.status ?? 502
  throw new AutoIdentificationError(`${summary}${successful ? `；${CHANNEL_LABEL[successful.channel]}无候选，暂不能判定为无匹配` : ''}。请稍后重试。`, status)
}

function parsePersistedResult(json: string | null): TrackIdentificationResult | null {
  if (!json) return null
  try {
    const raw = JSON.parse(json) as TrackIdentificationResult
    if (!raw || typeof raw !== 'object' || !Array.isArray(raw.candidates)) return null
    const sources = raw.sources?.filter((item): item is 'text' | 'fingerprint' => item === 'text' || item === 'fingerprint')
    return {
      localDurationSec: typeof raw.localDurationSec === 'number' ? raw.localDurationSec : null,
      candidates: raw.candidates.filter((item): item is MusicBrainzCandidate =>
        Boolean(item) && typeof item === 'object' && typeof (item as MusicBrainzCandidate).id === 'string'),
      matchedBy: raw.matchedBy === 'text' || raw.matchedBy === 'fingerprint' ? raw.matchedBy : undefined,
      ...(sources?.length ? { sources } : {}),
      incomplete: raw.incomplete === true ? true : undefined,
      notice: typeof raw.notice === 'string' ? raw.notice : undefined
    }
  } catch {
    return null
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
  private closed = false

  /** 控制台 + 有界 SQLite 审计；桌面从 Finder 启动、stdout 丢弃时仍可复查。 */
  private readonly audit: Audit = (trackId, event, payload) => {
    console.log(`[Auto identification] ${JSON.stringify({ event, trackId, ...payload })}`)
    if (this.closed) return
    try {
      this.db.prepare(`INSERT INTO auto_identification_events
        (track_id, event, payload_json, created_at) VALUES (?, ?, ?, ?)`)
        .run(trackId, event, JSON.stringify(payload), this.now())
      this.db.exec(`DELETE FROM auto_identification_events
        WHERE id <= (SELECT COALESCE(MAX(id), 0) - 1000 FROM auto_identification_events)`)
    } catch (error) {
      console.error('[Auto identification] audit write failed:', error)
    }
  }

  constructor(library: LibraryService, deps: AutoIdentificationDeps) {
    this.library = library
    this.deps = deps
    this.now = deps.now ?? Date.now
    this.db = new DatabaseSync(join(deps.dataDir, 'auto-identification.sqlite'))
    this.db.exec('PRAGMA journal_mode = WAL')
    this.db.exec(PERSIST_TABLE)
    this.db.exec(SETTINGS_TABLE)
    this.db.exec(AUDIT_TABLE)
    const setting = this.db.prepare(
      'SELECT value FROM auto_identification_settings WHERE key = ?'
    ).get('enabled') as { value: string } | undefined
    this.enabled = setting?.value === '1'
    if (this.enabled) this.applySavedSingles()
  }

  private applySavedSingles(): void {
    if (!this.deps.applySingle) return
    for (const row of this.activeRows()) {
      const result = parsePersistedResult(row.result_json)
      if (result?.candidates.length !== 1) continue
      const track = this.library.getTrackDetail(row.track_id)
      if (!track || track.identified || track.sourceId !== 'local' || track.modifiedAt > row.updated_at) continue
      this.absorbResult(track, result)
    }
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.db.close()
  }

  state(): AutoIdentificationState {
    // active 行（预期数量小）：行无效（曲目已删除/手工识别）时顺带删除。
    // no-result 行需返回到 noMatch：只展示仍存在且未识别的曲目（已删除/已手工
    // 识别的条目不展示，但保留行以免曲目恢复后重查）。ignored 历史不全表扫描。
    const pending: AutoIdentificationPending[] = []
    for (const row of this.activeRows()) {
      const track = this.library.getTrackRow(row.track_id)
      if (!track || hasIdentification(track)) {
        this.remove(row.track_id)
        continue
      }
      const result = parsePersistedResult(row.result_json)
      if (result) pending.push({ trackId: row.track_id, title: track.title, artist: track.artist, result })
    }
    const noMatch: AutoIdentificationTrack[] = []
    for (const row of this.noResultRows()) {
      const track = this.library.getTrackRow(row.track_id)
      if (!track || hasIdentification(track)) continue
      noMatch.push({ trackId: row.track_id, title: track.title, artist: track.artist })
    }
    return { enabled: this.enabled, pending, noMatch }
  }

  get isEnabled(): boolean { return this.enabled }

  setEnabled(enabled: boolean): AutoIdentificationState {
    if (typeof enabled !== 'boolean') throw new AutoIdentificationError('开关参数必须是布尔值。', 400)
    this.db.prepare(`
      INSERT INTO auto_identification_settings (key, value) VALUES ('enabled', ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value
    `).run(enabled ? '1' : '0')
    if (this.enabled !== enabled) {
      this.enabled = enabled
      this.generation += 1
      if (enabled) this.applySavedSingles()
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
    // active/ignored 保持用户已确认的状态；no-result 允许重新播放时复查。
    if (track.identified || track.mbRecordingId || persisted?.state === 'active' || persisted?.state === 'ignored' ||
        !this.enabled) {
      return { state: this.state() }
    }

    // 上次无匹配不能掩盖这次超时/网络错误：重试开始即撤下旧标记。
    if (persisted?.state === 'no-result') this.remove(trackId)
    const generation = this.generation
    const run = (async (): Promise<void> => {
      // 桌面与 Web 互通：已共享的已验证识别直接采用，免去重复查询；
      // 否则两路同时发起，通道内部仍遵守 AcoustID 与 MusicBrainz 各自的限流。
      const shared = this.deps.lookupShared ? await this.deps.lookupShared(track) : null
      let result: TrackIdentificationResult | null = null
      if (!shared) {
        const [fingerprint, text] = await Promise.allSettled([
          queryChannel(this.deps, track, 'fingerprint', this.audit),
          queryChannel(this.deps, track, 'text', this.audit)
        ])
        result = mergeAutomaticResults(trackId, fingerprint, text, this.audit)
      }
      // 落地前重查：开关在请求期间切换（含 OFF→ON）则不落地；曲目被手工识别/
      // 删除则清理旧记录。暂时性错误由 catch 交给调用方，不写任何持久状态。
      if (generation !== this.generation) return
      const current = this.library.getTrackDetail(trackId)
      if (!current || current.identified || current.mbRecordingId) {
        this.remove(trackId)
        return
      }
      if (current.path !== track.path || current.remoteId !== track.remoteId ||
          current.size !== track.size || current.modifiedAt !== track.modifiedAt) return
      if (shared) {
        this.library.applyIdentification(trackId, shared)
        this.remove(trackId)
      } else if (result) this.absorbResult(current, result)
    })()
    this.inFlight = run
    try {
      await run
    } finally {
      if (this.inFlight === run) this.inFlight = null
    }
    const track2 = this.library.getTrackRow(trackId)
    return track2?.mb_recording_id
      ? { state: this.state(), track: rowToTrack(track2) }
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
      return { state: this.state(), track: rowToTrack(this.library.getTrackRow(trackId)!) }
    }
    if (row?.state !== 'active') {
      // 从未进入待确认或已被处理（ignored/no-result）：幂等返回现状。
      return { state: this.state(), track: rowToTrack(this.library.getTrackRow(trackId)!) }
    }
    if (recordingId === null) {
      this.upsert(trackId, 'ignored', null, null)
      return { state: this.state(), track: rowToTrack(this.library.getTrackRow(trackId)!) }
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
      const saved = this.library.applyIdentification(trackId, input)
      try { this.deps.onSaved?.(saved, input, true) } catch { /* sharing cannot undo a successful save */ }
    } catch (error) {
      throw new AutoIdentificationError(error instanceof Error ? error.message : '未能保存所选识别结果。', 409)
    }
    this.remove(trackId)
    const updated = this.library.getTrackRow(trackId)
    return updated ? { state: this.state(), track: rowToTrack(updated) } : { state: this.state() }
  }

  // ---- 评分审计（结构化日志 + 有界审计表，不含路径/文件名） ----

  private logAudit(trackId: string, decision: ScoreDecision, scores: CandidateScore[]): void {
    this.audit(trackId, 'score', { decision: decision.action, reason: decision.reason, scores })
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
   * 唯一有效候选或高置信完整候选 → 自动写入；多候选未显著领先等 →
   * 待确认；incomplete 0 候选 → 不落地可重试；双通道零候选 → no-result，可在重播时复查。
   */
  private absorbResult(track: TrackDetail, result: TrackIdentificationResult): void {
    const trackId = track.id
    const scores = scoreCandidates(track, result)
    const decision = decideAutoApply(scores, {
      incomplete: Boolean(result.incomplete), applySingle: this.deps.applySingle
    })
    this.logAudit(trackId, decision, scores)
    if (decision.action === 'deferred') return
    if (decision.action === 'no-result') {
      // 已有待确认结果时，空结果覆盖会丢数据；保持原记录。
      if (this.rowOf(trackId)?.state !== 'active') {
        this.upsert(trackId, 'no-result', null, null)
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
      const saved = this.library.applyIdentification(trackId, input)
      try { this.deps.onSaved?.(saved, input, false) } catch { /* sharing cannot undo a successful save */ }
    } catch {
      // 应用失败（曲目正在删除/编辑等）：转待确认，不丢候选。
      this.upsert(trackId, 'active', result, null)
      return
    }
    this.remove(trackId)
  }
}
