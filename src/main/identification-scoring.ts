import { basename, extname } from 'node:path'
import type { MusicBrainzCandidate } from '../shared/ipc'

/**
 * 自动识别综合置信度评分（纯函数、无 I/O，供 auto-identification.ts 与单测使用）。
 *
 * 置信度 = 各证据分的加权重归一均值；计分的证据只用可核验的信号：
 * - 检索/指纹分数（provider）：MusicBrainz 搜索分或 AcoustID 匹配分（0-100）；无分视为不可用。
 * - 文件名（filename）：文件名（去扩展名/曲目号）与候选题名/艺术家的匹配度；
 *   无语义文件名（数字、track/audio 等占位）视为不可用。
 * - 既有标签（tags）：曲库行题名/艺术家与候选的匹配度；标签就是文件名原文时不独立，
 *   与文件名同源只计一次（不重复计票）。
 * - 时长（duration）：本地时长（fpcalc/ffprobe 优先，其次曲库时长）与候选时长之差。
 *
 * 不计分、只入审计（各带免责说明）：
 * - 候选一致（candidateAgreement）：同题名/艺术家的候选计数——同一次 AcoustID 命中
 *   可映射多个录音，分组候选不构成独立佐证；无可靠独立佐证时一律排除，不做扣分。
 * - 命中溯源（hitCount）：AcoustID 命中记录数——hit ≠ 独立提交，命中之间可能相关，
 *   仅作审计参考，不影响置信度。
 *
 * 桌面与 Web 可直接保存唯一有效候选。其余自动写入门槛见 decideAutoApply：低置信度、incomplete、缺字段、provider 分不足 90、
 * 信号不足（少于 2 项或无本地证据）、跨身份未显著领先、同身份录音难分高下、
 * 版本标记（live/remaster/remix 等）与本地不一致时一律不写入、回落待确认。
 */

/** 综合置信度门槛（0-100）。 */
export const AUTO_APPLY_MIN_CONFIDENCE = 95
/** provider 证据分硬下限（0-100）；只有识别服务一家之言且分数不足时不写入。 */
export const AUTO_APPLY_MIN_PROVIDER = 90
/** 跨身份（不同题名/艺术家）自动写入所需的领先幅度（综合分差）。 */
export const AUTO_APPLY_MARGIN = 8
/** 同身份不同录音之间「难分高下」的判定范围（综合分差 < 该值即视为贴身）。 */
export const SAME_IDENTITY_TIE_MARGIN = 1

/** 整数权重（避免浮点误差）；Σ = 100。 */
const WEIGHTS = { provider: 40, filename: 20, tags: 20, duration: 20 } as const
export type EvidenceKey = keyof typeof WEIGHTS

/** 本地证据信号（至少一项参与才能自动写入）。 */
const LOCAL_EVIDENCE_KEYS: ReadonlySet<EvidenceKey> = new Set(['filename', 'tags', 'duration'])

/** 评分所需的曲目信息（来自曲库行；本模块不做任何 I/O）。 */
export interface ScoringTrack {
  title: string
  artist: string | null
  path: string
  durationSec: number | null
}

/** 带 AcoustID 命中溯源的候选（musicbrainz.ts 生成；文本检索无溯源时缺省）。 */
export interface CandidateWithProvenance extends MusicBrainzCandidate {
  /** 含该录音的 AcoustID 命中记录数（可能相关，仅审计用，不计分）。 */
  hitCount?: number
}

/** 各证据分；null = 该证据不可用（不计入综合分，也不计入证据数）。 */
export interface EvidenceScore {
  provider: number | null
  filename: number | null
  tags: number | null
  duration: number | null
}

/** 候选一致的审计记录（不计分）；免责说明强制随行。 */
export interface CandidateAgreement {
  /** 与本候选同题名/艺术家的去重候选数。 */
  agreeing: number
  /** 去重候选总数。 */
  total: number
  caveat: string
}

export interface CandidateScore {
  candidateId: string
  title: string
  artist: string | null
  /** 综合置信度 0-100（保留两位小数）。 */
  confidence: number
  evidence: EvidenceScore
  /** 参与综合分的证据信号数。 */
  signalsUsed: number
  /** 其中本地证据（文件名/标签/时长）的信号数。 */
  localSignalsUsed: number
  /** AcoustID 命中溯源（含该录音的命中记录数）；无溯源为 null。仅审计用。 */
  hitCount: number | null
  /** 候选一致（仅审计，不计分）；单候选无从对照时为 null。 */
  candidateAgreement: CandidateAgreement | null
  /** 版本标记（live/remaster/remix 等）与本地不一致时为 true。 */
  versionConflict: boolean
  /** 证据被剔除/降级的说明（审计用；无则省略）。 */
  notes?: string[]
}

export type ScoreDecision =
  | { action: 'apply'; candidateId: string; reason: string }
  | { action: 'pending'; reason: string }
  | { action: 'no-result'; reason: string }
  | { action: 'deferred'; reason: string }

// ---------- 名称规整与匹配 ----------

/** 占位/无语义名称（与 track-identification 的标签清洗同口径）。 */
const GENERIC_NAME_RE = /^(?:unknown(?:[ _-]*(?:artist|title|track))?|various artists|未知(?:歌手|艺术家|曲目|标题)?|佚名|<unknown>|n\/a|[\d\s._-]+|(?:track|audio|song|untitled|音轨|曲目|未命名)[\s._-]*\d*)$/i
const TRACK_NO_RE = /^\d{1,3}\s*[-.–—)_]\s+/

/**
 * 只做宽度/大小写/标点规整；不做括号内容剔除——live/remaster 等版本差异必须保留
 * （否则现场版与录音室版会被误判为同一录音）。
 */
function normalizeName(value: string): string {
  return value.normalize('NFKC').toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim().replace(/\s+/g, ' ')
}

function isMeaningfulName(value: string): boolean {
  const trimmed = value.trim()
  return Boolean(trimmed) && !GENERIC_NAME_RE.test(trimmed)
}

/** 题名/艺术家匹配度（词元 F1，0-100）；任一侧无内容返回 null（证据不可用）。 */
function nameMatchScore(a: string | null, b: string | null): number | null {
  const na = a ? normalizeName(a) : ''
  const nb = b ? normalizeName(b) : ''
  if (!na || !nb) return null
  if (na === nb) return 100
  const ta = new Set(na.split(' '))
  const tb = new Set(nb.split(' '))
  let common = 0
  for (const token of ta) if (tb.has(token)) common += 1
  return Math.round((100 * 2 * common) / (ta.size + tb.size))
}

/** 题名 +（可选）艺术家的合并匹配度；文件名无艺术家段时只按题名计。 */
function pairScore(
  cTitle: string, cArtist: string | null, nTitle: string, nArtist: string | null
): number | null {
  const titleScore = nameMatchScore(cTitle, nTitle)
  if (titleScore === null) return null
  if (nArtist === null) return titleScore
  const artistScore = nameMatchScore(cArtist, nArtist)
  return artistScore === null ? titleScore : Math.round((titleScore + artistScore) / 2)
}

// ---------- 版本标记（live/remaster 等） ----------

const VERSION_MARKER_WORDS = new Set([
  'live', 'concert', 'acoustic', 'demo', 'remix', 'remixed', 'remaster', 'remastered',
  'instrumental', 'karaoke', 'cover', 'unplugged', 'mono', 'edit', 'edited', 'extended',
  'deluxe', 'anniversary', 'session', 'rehearsal', 'version', 'mix'
])
const VERSION_MARKER_SUBSTRINGS = ['现场', '翻唱', '伴奏', '不插电', '混音', '重制', '清唱', '演唱会', '卡拉ok']

/**
 * 版本标记只从括号/方括号段提取（现实里 live/remaster 等几乎都在括号里），
 * 在标点规整前保留括号语境：题名正文中的 live 等词（如 “Live and Let Die”）
 * 不算版本标记，避免误判。
 */
const VERSION_SEGMENT_RE = /\([^)]*\)|\[[^\]]*\]|【[^】]*】/g

/** 从文本提取版本标记（括号段内词元 + 中文子串）；用于版本一致性守卫，不做模糊推断。 */
function versionMarkers(text: string | null): Set<string> {
  const markers = new Set<string>()
  if (!text) return markers
  const normalized = text.normalize('NFKC').toLowerCase()
  for (const segment of normalized.match(VERSION_SEGMENT_RE) ?? []) {
    const inner = segment.replace(/[^\p{L}\p{N}]+/gu, ' ').trim()
    for (const token of inner.split(/\s+/)) {
      if (VERSION_MARKER_WORDS.has(token)) markers.add(token)
    }
    for (const marker of VERSION_MARKER_SUBSTRINGS) {
      if (inner.includes(marker)) markers.add(marker)
    }
  }
  return markers
}

function sameMarkers(a: Set<string>, b: Set<string>): boolean {
  if (a.size !== b.size) return false
  for (const marker of a) if (!b.has(marker)) return false
  return true
}

// ---------- 文件名证据 ----------

interface FilenameEvidence {
  /** 去扩展名、去曲目号后的文件名原文（同源判定与版本标记用）。 */
  base: string
  /** 「歌名 - 歌手」双向拆分的解释；无分隔符时只有题名解释。 */
  interpretations: Array<{ title: string; artist: string | null }>
}

function filenameEvidence(path: string): FilenameEvidence | null {
  const base = basename(path, extname(path)).replace(TRACK_NO_RE, '').trim()
  if (!base || !isMeaningfulName(base)) return null
  const dash = base.match(/^(.+?)\s+[-–—－]\s+(.+)$/)
  const under = dash ? null : base.match(/^(.+?)_+(.+)$/)
  const a = (dash?.[1] ?? under?.[1])?.trim()
  const b = (dash?.[2] ?? under?.[2])?.trim()
  // 拆分段只查「含文字」（不套无语义名单——那套名单针对标签占位，'Song' 作
  // 文件名词段是正常题名）；整名无语义已在上面拦截。
  const hasText = (value: string | undefined): boolean => Boolean(value && /\p{L}/u.test(value))
  if (a && b && hasText(a) && hasText(b)) {
    // 分隔符方向不确知（歌名 - 歌手 / 歌手 - 歌名），两种解释属同一来源同一票，取较高者。
    return { base, interpretations: [{ title: a, artist: b }, { title: b, artist: a }] }
  }
  return { base, interpretations: [{ title: base, artist: null }] }
}

// ---------- 时长证据 ----------

function durationScore(localSec: number | null, candidateSec: number | null): number | null {
  if (localSec === null || candidateSec === null || !(localSec > 0) || !(candidateSec > 0)) return null
  const diff = Math.abs(localSec - candidateSec)
  if (diff <= 2) return 100
  if (diff <= 5) return 80
  if (diff <= 10) return 50
  if (diff <= 30) return 15
  return 0
}

/** 两路候选是否为同一曲目：仅用于跨来源合并，不改变本地置信度计分。 */
export interface CandidateSimilarityOptions {
  minTitleScore?: number
  minArtistScore?: number
  minCombinedScore?: number
  maxDurationDifferenceSec?: number
}

export interface CandidateSimilarity {
  match: boolean
  exactId: boolean
  titleScore: number
  artistScore: number | null
  combinedScore: number
  durationDifferenceSec: number | null
  versionConflict: boolean
}

/** 编辑相似度补充分词 F1：中文通常没有空格，轻微拼写差异也不应直接判成零分。 */
function editSimilarity(a: string, b: string): number {
  const left = normalizeName(a).replace(/\s/g, '').slice(0, 256)
  const right = normalizeName(b).replace(/\s/g, '').slice(0, 256)
  if (left === right) return 100
  if (!left || !right) return 0
  let previous = Array.from({ length: right.length + 1 }, (_, index) => index)
  for (let i = 1; i <= left.length; i++) {
    const current = [i]
    for (let j = 1; j <= right.length; j++) {
      current[j] = Math.min(
        current[j - 1] + 1,
        previous[j] + 1,
        previous[j - 1] + (left[i - 1] === right[j - 1] ? 0 : 1)
      )
    }
    previous = current
  }
  return Math.round((100 * (1 - previous[right.length] / Math.max(left.length, right.length))) * 100) / 100
}

function candidateNameSimilarity(a: string | null, b: string | null): number | null {
  const tokenScore = nameMatchScore(a, b)
  if (tokenScore === null) return null
  return Math.max(tokenScore, editSimilarity(a!, b!))
}

/**
 * 可解释的跨来源相似判定：NFKC/大小写/标点规整后，题名与艺术家取
 * 「分词 F1、归一化编辑相似度」的较高者，按 70%/30% 合并；另有
 * 题名 85、艺术家 80、综合 90、时长差 10 秒的默认下限。
 * 相同 MusicBrainz recording id 直接视为同一录音；否则版本标记必须一致。
 * 缺艺术家时不会仅凭题名猜测，缺时长时不否决但仍有名称三重门槛。
 */
export function compareCandidates(
  a: MusicBrainzCandidate, b: MusicBrainzCandidate, options: CandidateSimilarityOptions = {}
): CandidateSimilarity {
  const titleScore = candidateNameSimilarity(a.title, b.title) ?? 0
  const sameArtistId = Boolean(a.artistId && b.artistId && a.artistId.toLowerCase() === b.artistId.toLowerCase())
  const artistScore = sameArtistId ? 100 : candidateNameSimilarity(a.artist, b.artist)
  const combinedScore = artistScore === null ? 0 : Math.round((titleScore * 0.7 + artistScore * 0.3) * 100) / 100
  const durationDifferenceSec = a.durationSec !== null && b.durationSec !== null
    ? Math.abs(a.durationSec - b.durationSec) : null
  const versionConflict = !sameMarkers(versionMarkers(a.title), versionMarkers(b.title))
  const exactId = a.id.toLowerCase() === b.id.toLowerCase()
  const match = exactId || (!versionConflict && artistScore !== null &&
    titleScore >= (options.minTitleScore ?? 85) &&
    artistScore >= (options.minArtistScore ?? 80) &&
    combinedScore >= (options.minCombinedScore ?? 90) &&
    (durationDifferenceSec === null || durationDifferenceSec <= (options.maxDurationDifferenceSec ?? 10)))
  return { match, exactId, titleScore, artistScore, combinedScore, durationDifferenceSec, versionConflict }
}

// ---------- 综合评分 ----------

function identityOf(candidate: { title: string; artist: string | null }): string {
  return `${normalizeName(candidate.title)}|${normalizeName(candidate.artist ?? '')}`
}

/**
 * 为每个候选打综合置信度分（返回按置信度降序，同分保持输入顺序）。
 * 候选一致与命中溯源只入审计（candidateAgreement / hitCount，各带免责语义），不参与计分。
 */
export function scoreCandidates(
  track: ScoringTrack,
  result: { localDurationSec: number | null; candidates: CandidateWithProvenance[] }
): CandidateScore[] {
  const filename = filenameEvidence(track.path)
  const localDuration = result.localDurationSec ?? track.durationSec

  // 本地版本标记：文件名与既有标签的并集（标签为文件名原文时天然一致）。
  const localMarkers = new Set<string>()
  for (const marker of versionMarkers(filename?.base ?? null)) localMarkers.add(marker)
  for (const marker of versionMarkers(track.title)) localMarkers.add(marker)

  // 候选一致的参考计数：按 recording id 去重（同 id 多次命中只算一票；同一次
  // AcoustID 命中映射出的多个录音也不构成独立佐证）。
  const distinct = new Map<string, CandidateWithProvenance>()
  for (const candidate of result.candidates) {
    if (!distinct.has(candidate.id)) distinct.set(candidate.id, candidate)
  }
  const totalCandidates = distinct.size

  return result.candidates.map(candidate => {
    const notes: string[] = []

    const provider = candidate.score > 0 ? Math.min(100, candidate.score) : null

    const hitCount = typeof candidate.hitCount === 'number' && candidate.hitCount > 0
      ? candidate.hitCount : null

    let filenameScore: number | null = null
    if (filename) {
      for (const interpretation of filename.interpretations) {
        const score = pairScore(candidate.title, candidate.artist, interpretation.title, interpretation.artist)
        if (score !== null && (filenameScore === null || score > filenameScore)) filenameScore = score
      }
    }

    // 标签与文件名同源（本地曲目题名即文件名原文）时不独立，只计文件名一票。
    let tagsScore: number | null = null
    if (!isMeaningfulName(track.title) && !(track.artist && isMeaningfulName(track.artist))) {
      // 题名与艺术家都无语义：标签证据不可用。
    } else if (filename && normalizeName(track.title) === normalizeName(filename.base)) {
      notes.push('标签题名与文件名同源，标签不重复计票')
      if (track.artist && isMeaningfulName(track.artist)) {
        tagsScore = nameMatchScore(candidate.artist, track.artist)
      }
    } else {
      const titleScore = isMeaningfulName(track.title) ? nameMatchScore(candidate.title, track.title) : null
      const artistScore = track.artist && isMeaningfulName(track.artist)
        ? nameMatchScore(candidate.artist, track.artist) : null
      const parts = [titleScore, artistScore].filter((score): score is number => score !== null)
      tagsScore = parts.length ? Math.round(parts.reduce((sum, score) => sum + score, 0) / parts.length) : null
    }

    const duration = durationScore(localDuration, candidate.durationSec)

    const evidence: EvidenceScore = {
      provider, filename: filenameScore, tags: tagsScore, duration
    }
    let weighted = 0
    let totalWeight = 0
    let localSignalsUsed = 0
    for (const key of Object.keys(WEIGHTS) as EvidenceKey[]) {
      const score = evidence[key]
      if (score === null) continue
      weighted += WEIGHTS[key] * score
      totalWeight += WEIGHTS[key]
      if (LOCAL_EVIDENCE_KEYS.has(key)) localSignalsUsed += 1
    }
    const confidence = totalWeight ? Math.round((weighted / totalWeight) * 100) / 100 : 0

    // 版本一致守卫：候选与本地的版本标记必须一致（live/remaster/remix 等）。
    const candidateMarkers = versionMarkers(candidate.title)
    const versionConflict = !sameMarkers(candidateMarkers, localMarkers)

    let candidateAgreement: CandidateAgreement | null = null
    if (totalCandidates >= 2) {
      const identity = identityOf(candidate)
      let agreeing = 0
      for (const other of distinct.values()) if (identityOf(other) === identity) agreeing += 1
      candidateAgreement = {
        agreeing,
        total: totalCandidates,
        caveat: '候选一致不构成独立佐证：同一次 AcoustID 命中可映射多个录音，且命中记录之间可能相关；本项仅作审计参考，不计分。'
      }
    }

    return {
      candidateId: candidate.id,
      title: candidate.title,
      artist: candidate.artist,
      confidence,
      evidence,
      signalsUsed: Object.values(evidence).filter(score => score !== null).length,
      localSignalsUsed,
      hitCount,
      candidateAgreement,
      versionConflict,
      ...(notes.length ? { notes } : {})
    }
  }).sort((a, b) => b.confidence - a.confidence)
}

/**
 * applySingle 允许合并后只有一个有效候选时直接应用。其余情况须全部满足：
 * 结果完整 + 候选题名/艺术家齐全 + provider 分 ≥ 90 + ≥2 项证据且含本地证据
 * （文件名/标签/时长，防「只有识别服务一家之言」）+ 置信度达标 + 跨身份显著领先
 * + 同身份录音未贴身难分 + 版本标记与本地一致（live/remaster 等）。
 * 同身份（同题名/艺术家）的不同录音只比「难分高下」，有明显高下时取最高置信者，
 * 不因相似录音存在而受罚；跨身份才比较 AUTO_APPLY_MARGIN 领先幅度。
 * 除启用的单候选策略外，incomplete 有候选进待确认，
 * 无候选 deferred（不落地、可重试）。
 */
export function decideAutoApply(
  scores: CandidateScore[],
  options: { incomplete: boolean; applySingle?: boolean }
): ScoreDecision {
  if (!scores.length) {
    return options.incomplete
      ? { action: 'deferred', reason: 'incomplete-no-candidates' }
      : { action: 'no-result', reason: 'no-candidates' }
  }
  const top = scores[0]
  if (options.applySingle && scores.length === 1 && top.candidateId.trim() && top.title?.trim()) {
    return { action: 'apply', candidateId: top.candidateId, reason: 'single-candidate' }
  }
  if (options.incomplete) return { action: 'pending', reason: 'incomplete' }
  if (!top.title || !top.artist) return { action: 'pending', reason: 'missing-fields' }
  if (top.evidence.provider === null) return { action: 'pending', reason: 'no-provider-evidence' }
  if (top.evidence.provider < AUTO_APPLY_MIN_PROVIDER) return { action: 'pending', reason: 'provider-below-minimum' }
  if (top.versionConflict) return { action: 'pending', reason: 'version-mismatch' }
  if (top.signalsUsed < 2 || top.localSignalsUsed < 1) {
    return { action: 'pending', reason: 'insufficient-evidence' }
  }
  if (top.confidence < AUTO_APPLY_MIN_CONFIDENCE) return { action: 'pending', reason: 'low-confidence' }
  if (scores.length > 1) {
    const identity = identityOf(top)
    let tiedSameIdentity = false
    for (const other of scores.slice(1)) {
      const gap = top.confidence - other.confidence
      if (identityOf(other) === identity) {
        // 同身份不同录音：贴身（难分高下）时绝不猜哪个录音；有明显高下不受罚。
        if (gap < SAME_IDENTITY_TIE_MARGIN) tiedSameIdentity = true
      } else if (gap < AUTO_APPLY_MARGIN) {
        return { action: 'pending', reason: 'not-dominant' }
      }
    }
    if (tiedSameIdentity) return { action: 'pending', reason: 'ambiguous-recording' }
  }
  return { action: 'apply', candidateId: top.candidateId, reason: 'high-confidence' }
}
