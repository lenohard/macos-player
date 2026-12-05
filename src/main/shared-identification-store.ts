import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { TrackIdentification } from '../shared/ipc'

/**
 * 跨设备共享识别结果的持久化登记表（Corner Web）。
 *
 * 只存两类内容：内容摘要 → 识别结果，以及云端对象 → 内容摘要的映射。
 * 账号侧只保留不透明密钥（sha256 十六进制），不存用户名、路径、URL 或 token；
 * 云端对象只用 fsId 标识，绝不落盘路径。
 */

/**
 * 云端对象的一个版本；account 为不透明哈希，fsId 为对应网盘的对象 ID。
 * mtime 统一为毫秒（Baidu `server_mtime * 1000`），正整数。
 */
export interface CloudVersion {
  account: string
  fsId: string
  size: number
  mtime: number
}

export type SharedIdentificationLookup =
  | { status: 'hit'; identification: TrackIdentification }
  | { status: 'miss' }
  | { status: 'conflict' }

const DIGEST_PATTERN = /^[0-9a-f]{64}$/i
const OBJECT_ID_PATTERN = /^[1-9]\d{0,39}$/
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/
const MAX_KEY_LENGTH = 256
const MAX_RECORDING_ID_LENGTH = 512
const MAX_TEXT_LENGTH = 1000
const MAX_URL_LENGTH = 2048
const CLOUD_KEYS = ['account', 'fsId', 'size', 'mtime'] as const
const IDENTIFICATION_KEYS = [
  'recordingId', 'releaseId', 'artistId', 'album', 'coverUrl', 'score', 'title', 'artist'
] as const

const SCHEMA = `
CREATE TABLE IF NOT EXISTS identifications (
  hash TEXT NOT NULL,
  manual INTEGER NOT NULL CHECK (manual IN (0, 1)),
  identity TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (hash, manual, identity)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS cloud_mappings (
  account TEXT NOT NULL,
  fs_id TEXT NOT NULL,
  size INTEGER NOT NULL,
  mtime INTEGER NOT NULL,
  hash TEXT NOT NULL,
  ambiguous INTEGER NOT NULL DEFAULT 0 CHECK (ambiguous IN (0, 1)),
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (account, fs_id)
) WITHOUT ROWID;
`

const INVALID = Symbol('invalid')

function plainRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null ? value as Record<string, unknown> : null
}

function hasExactKeys(record: Record<string, unknown>, keys: readonly string[]): boolean {
  const own = Object.keys(record)
  return own.length === keys.length && own.every(key => keys.includes(key))
}

/** 内容摘要：SHA-256 的小写或大写十六进制。存储时统一小写。 */
export function isDigest(value: unknown): value is string {
  return typeof value === 'string' && DIGEST_PATTERN.test(value)
}

function digestKey(value: unknown): string | null {
  return isDigest(value) ? value.toLowerCase() : null
}

/** 对象 ID 只接受十进制（Baidu fs_id），避免路径/URL/token 混入映射表。 */
function objectIdKey(value: unknown): string | null {
  if (typeof value !== 'string' || !OBJECT_ID_PATTERN.test(value)) return null
  return value
}

/** 严格解析云端版本；不认识的字段一律拒绝，避免把路径或凭据塞进登记表。 */
export function parseCloudVersion(value: unknown): CloudVersion | null {
  const record = plainRecord(value)
  if (!record || !hasExactKeys(record, CLOUD_KEYS)) return null
  const account = digestKey(record.account)
  const fsId = objectIdKey(record.fsId)
  const { size, mtime } = record
  if (!account || !fsId) return null
  if (typeof size !== 'number' || !Number.isSafeInteger(size) || size < 0) return null
  if (typeof mtime !== 'number' || !Number.isSafeInteger(mtime) || mtime <= 0) return null
  return { account, fsId, size, mtime }
}

function textValue(value: unknown, maxLength: number): string | null | typeof INVALID {
  if (value === null) return null
  if (typeof value !== 'string' || value.length === 0 || value.length > maxLength) return INVALID
  if (CONTROL_CHARS.test(value)) return INVALID
  const text = value.trim()
  return text.length > 0 ? text : INVALID
}

function recordingIdValue(value: unknown): string | null {
  const text = textValue(value, MAX_RECORDING_ID_LENGTH)
  return text === null || text === INVALID ? null : text
}

function coverUrlValue(value: unknown): string | null | typeof INVALID {
  if (value === null) return null
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_URL_LENGTH) return INVALID
  if (CONTROL_CHARS.test(value) || !/^https?:\/\/\S+$/i.test(value)) return INVALID
  return value
}

function scoreValue(value: unknown): number | null | typeof INVALID {
  if (value === null) return null
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 100) return INVALID
  return value
}

/** 严格解析共享的识别结果；任何多余字段、越界值或非 http(s) 封面都会整体拒绝。 */
export function parseSharedIdentification(value: unknown): TrackIdentification | null {
  const record = plainRecord(value)
  if (!record || !hasExactKeys(record, IDENTIFICATION_KEYS)) return null
  const recordingId = recordingIdValue(record.recordingId)
  const releaseId = textValue(record.releaseId, MAX_KEY_LENGTH)
  const artistId = textValue(record.artistId, MAX_KEY_LENGTH)
  const album = textValue(record.album, MAX_TEXT_LENGTH)
  const coverUrl = coverUrlValue(record.coverUrl)
  const score = scoreValue(record.score)
  const title = textValue(record.title, MAX_TEXT_LENGTH)
  const artist = textValue(record.artist, MAX_TEXT_LENGTH)
  if (!recordingId || releaseId === INVALID || artistId === INVALID || album === INVALID ||
      coverUrl === INVALID || score === INVALID || title === INVALID || artist === INVALID) return null
  return { recordingId, releaseId, artistId, album, coverUrl, score, title, artist }
}

function canonicalIdentification(identification: TrackIdentification): string {
  return JSON.stringify({
    recordingId: identification.recordingId,
    releaseId: identification.releaseId,
    artistId: identification.artistId,
    album: identification.album,
    coverUrl: identification.coverUrl,
    score: identification.score,
    title: identification.title,
    artist: identification.artist
  })
}

function identityFromRow(text: string): TrackIdentification | null {
  try {
    return parseSharedIdentification(JSON.parse(text))
  } catch {
    return null
  }
}

interface IdentificationRow {
  manual: number
  identity: string
}

interface CloudMappingRow {
  hash: string
  size: number
  mtime: number
  ambiguous: number
}

/**
 * 持久化共享识别登记表。所有方法同步（node:sqlite）。
 *
 * 冲突语义：
 * - 同摘要下出现多个不同的自动识别 → 保持 conflict，不覆盖任何一条；
 *   人工识别写入时清除自动条目（人工显式覆盖自动的冲突）。
 * - 同摘要下出现多个不同的人工识别 → 保持 conflict，保留原条目、不覆盖；
 *   自动识别永远不能覆盖人工。
 * - publish 返回 true 当且仅当写入后该摘要的可读结果就是这个识别；
 *   输入非法、图冲突、识别冲突或正处于冲突中都返回 false。
 * - 同摘要的识别按内容寻址保存，云端映射变模糊时只让映射不可用，不删除其它轨道可用到的识别结果。
 */
export class SharedIdentificationStore {
  readonly #db: DatabaseSync
  #closed = false

  constructor(databasePath: string) {
    if (typeof databasePath !== 'string' || databasePath.length === 0) {
      throw new TypeError('SharedIdentificationStore 需要数据库路径')
    }
    if (databasePath !== ':memory:') {
      const directory = dirname(databasePath)
      if (directory && directory !== '.') mkdirSync(directory, { recursive: true })
    }
    const db = new DatabaseSync(databasePath)
    db.exec('PRAGMA journal_mode = WAL')
    db.exec('PRAGMA busy_timeout = 5000')
    db.exec(SCHEMA)
    this.#db = db
  }

  close(): void {
    if (this.#closed) return
    this.#closed = true
    this.#db.close()
  }

  lookup(hashInput: string): SharedIdentificationLookup {
    const db = this.#database()
    const hash = digestKey(hashInput)
    if (!hash) return { status: 'miss' }
    const rows = db.prepare('SELECT manual, identity FROM identifications WHERE hash = ?').all(hash) as unknown as IdentificationRow[]
    if (rows.length === 0) return { status: 'miss' }
    const manualRows = rows.filter(row => row.manual === 1)
    const applicable = manualRows.length > 0 ? manualRows : rows
    const identities = new Set<string>()
    for (const row of applicable) {
      const identification = identityFromRow(row.identity)
      if (!identification) return { status: 'conflict' }
      identities.add(canonicalIdentification(identification))
    }
    if (identities.size !== 1) return { status: 'conflict' }
    const identification = identityFromRow(identities.values().next().value as string)
    return identification ? { status: 'hit', identification } : { status: 'conflict' }
  }

  /**
   * 原子地写入识别结果及其云端映射。
   * `manual` 为人工确认（优先级高于自动识别）；`cloud` 可选，仅用于同时更新对象映射。
   * 返回 true 当且仅当写入后该摘要的可读结果就是这个识别；
   * 图冲突（版本过期或同版本不同摘要）与识别冲突都返回 false。
   * 映射被接受但识别冲突时，冲突证据与映射在同一事务里提交；
   * 映射被拒绝时整笔回滚，连识别结果也不落库。
   */
  publish(hashInput: string, identificationInput: TrackIdentification, manualInput: boolean, cloudInput?: CloudVersion): boolean {
    const db = this.#database()
    const hash = digestKey(hashInput)
    const identification = parseSharedIdentification(identificationInput)
    if (!hash || !identification || typeof manualInput !== 'boolean') return false
    let cloud: CloudVersion | null = null
    if (cloudInput !== undefined) {
      cloud = parseCloudVersion(cloudInput)
      if (!cloud) return false
    }
    const canonical = canonicalIdentification(identification)
    return this.#transaction(() => {
      const now = Date.now()
      if (cloud) {
        const mapping = this.#applyCloudMapping(db, cloud, hash, now)
        // 同版本不同摘要：只保留“映射已模糊”这一事实，不采纳这次识别结果
        if (mapping === 'ambiguous') return { persist: true, accepted: false }
        if (mapping === 'rejected') return { persist: false, accepted: false }
      }
      const accepted = manualInput
        ? this.#applyManual(db, hash, canonical, now)
        : this.#applyAutomatic(db, hash, canonical, now)
      return { persist: true, accepted }
    })
  }

  /** 只读取与给定对象版本完全一致的映射；缺失、版本不符（含更旧版本）或已模糊都返回 null。 */
  cloudHash(cloudInput: CloudVersion): string | null {
    const db = this.#database()
    const cloud = parseCloudVersion(cloudInput)
    if (!cloud) return null
    const row = this.#cloudRow(db, cloud)
    if (!row || row.ambiguous === 1 || row.size !== cloud.size || row.mtime !== cloud.mtime) return null
    return digestKey(row.hash)
  }

  /** 仅登记云端对象 → 摘要的映射（可先于识别结果写入）；返回是否被采纳。 */
  link(cloudInput: CloudVersion, hashInput: string): boolean {
    const db = this.#database()
    const cloud = parseCloudVersion(cloudInput)
    const hash = digestKey(hashInput)
    if (!cloud || !hash) return false
    return this.#transaction(() => {
      const mapping = this.#applyCloudMapping(db, cloud, hash, Date.now())
      return { persist: mapping !== 'rejected', accepted: mapping === 'accepted' }
    })
  }

  #database(): DatabaseSync {
    if (this.#closed) throw new Error('SharedIdentificationStore 已关闭')
    return this.#db
  }

  /** 工作函数返回 persist=false 时整笔回滚；accepted 是方法对外返回值。 */
  #transaction(work: () => { persist: boolean; accepted: boolean }): boolean {
    const db = this.#db
    db.exec('BEGIN IMMEDIATE')
    try {
      const { persist, accepted } = work()
      db.exec(persist ? 'COMMIT' : 'ROLLBACK')
      return accepted
    } catch (error) {
      try { db.exec('ROLLBACK') } catch { /* 事务已结束 */ }
      throw error
    }
  }

  #cloudRow(db: DatabaseSync, cloud: CloudVersion): CloudMappingRow | undefined {
    return db.prepare('SELECT hash, size, mtime, ambiguous FROM cloud_mappings WHERE account = ? AND fs_id = ?')
      .get(cloud.account, cloud.fsId) as unknown as CloudMappingRow | undefined
  }

  /**
   * 云端映射规则：只有严格更新的 mtime（毫秒）才能替换映射；
   * 同版本不同摘要标记为模糊，更旧的版本一律拒绝且不改动已有映射。
   * 模糊行不再返回任何摘要（绝不通过缓存复用两个摘要中的任一个），
   * 必须等对象出现更新版本才重新建立映射。
   */
  #applyCloudMapping(db: DatabaseSync, cloud: CloudVersion, hash: string, now: number): 'accepted' | 'ambiguous' | 'rejected' {
    const row = this.#cloudRow(db, cloud)
    if (!row) {
      db.prepare('INSERT INTO cloud_mappings (account, fs_id, size, mtime, hash, ambiguous, updated_at) VALUES (?, ?, ?, ?, ?, 0, ?)')
        .run(cloud.account, cloud.fsId, cloud.size, cloud.mtime, hash, now)
      return 'accepted'
    }
    const storedHash = digestKey(row.hash)
    if (row.ambiguous === 1 || !storedHash) {
      if (cloud.mtime > row.mtime) {
        db.prepare('UPDATE cloud_mappings SET size = ?, mtime = ?, hash = ?, ambiguous = 0, updated_at = ? WHERE account = ? AND fs_id = ?')
          .run(cloud.size, cloud.mtime, hash, now, cloud.account, cloud.fsId)
        return 'accepted'
      }
      return 'rejected'
    }
    if (row.size === cloud.size && row.mtime === cloud.mtime) {
      if (storedHash === hash) return 'accepted'
      db.prepare('UPDATE cloud_mappings SET ambiguous = 1, updated_at = ? WHERE account = ? AND fs_id = ?')
        .run(now, cloud.account, cloud.fsId)
      return 'ambiguous'
    }
    // 更旧的版本是过期观测：拒绝且不改图，避免把映射回退或让调用方误以为已映射。
    if (cloud.mtime < row.mtime) return 'rejected'
    if (cloud.mtime > row.mtime) {
      db.prepare('UPDATE cloud_mappings SET size = ?, mtime = ?, hash = ?, ambiguous = 0, updated_at = ? WHERE account = ? AND fs_id = ?')
        .run(cloud.size, cloud.mtime, hash, now, cloud.account, cloud.fsId)
      return 'accepted'
    }
    // 同一时间戳但大小不同：元数据自相矛盾。摘要相同也不采纳，交给更新版本重建映射。
    db.prepare('UPDATE cloud_mappings SET ambiguous = 1, updated_at = ? WHERE account = ? AND fs_id = ?')
      .run(now, cloud.account, cloud.fsId)
    return 'ambiguous'
  }

  #applyManual(db: DatabaseSync, hash: string, canonical: string, now: number): boolean {
    const rows = db.prepare('SELECT manual, identity FROM identifications WHERE hash = ? AND manual = 1').all(hash) as unknown as IdentificationRow[]
    if (!rows.some(row => row.identity === canonical)) {
      db.prepare('INSERT INTO identifications (hash, manual, identity, updated_at) VALUES (?, 1, ?, ?)').run(hash, canonical, now)
    }
    // 人工识别显式覆盖自动识别的冲突：清掉自动条目，人工条目一条不删。
    db.prepare('DELETE FROM identifications WHERE hash = ? AND manual = 0').run(hash)
    const after = db.prepare('SELECT identity FROM identifications WHERE hash = ? AND manual = 1').all(hash) as unknown as Array<{ identity: string }>
    return after.length === 1 && after[0].identity === canonical
  }

  #applyAutomatic(db: DatabaseSync, hash: string, canonical: string, now: number): boolean {
    const manualRows = db.prepare('SELECT manual, identity FROM identifications WHERE hash = ? AND manual = 1').all(hash) as unknown as IdentificationRow[]
    if (manualRows.length > 0) {
      return manualRows.length === 1 && manualRows[0].identity === canonical
    }
    const rows = db.prepare('SELECT manual, identity FROM identifications WHERE hash = ? AND manual = 0').all(hash) as unknown as IdentificationRow[]
    if (!rows.some(row => row.identity === canonical)) {
      db.prepare('INSERT INTO identifications (hash, manual, identity, updated_at) VALUES (?, 0, ?, ?)').run(hash, canonical, now)
    }
    const after = db.prepare('SELECT identity FROM identifications WHERE hash = ? AND manual = 0').all(hash) as unknown as Array<{ identity: string }>
    return after.length === 1 && after[0].identity === canonical
  }
}