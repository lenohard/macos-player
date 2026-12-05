import { basename, join } from 'node:path'
import { lstat, readFile, realpath } from 'node:fs/promises'
import { Readable } from 'node:stream'
import type { ReadableStream } from 'node:stream/web'
import { DatabaseSync } from 'node:sqlite'
import type { TrackDetail, TrackIdentification, TrackIdentificationResult } from '../shared/ipc'
import type { BaiduService } from './baidu'
import type { LibraryService } from './library'
import { validateLocalTrackFile } from './local-track-file'
import { digestBytes, digestLocalAudio, MAX_SHARED_AUDIO_BYTES } from './identification-digest'
import { isDigest, parseCloudVersion, parseSharedIdentification, type CloudVersion,
  type SharedIdentificationStore } from './shared-identification-store'

export const SHARED_IDENTIFICATION_ROUTE = '/internal/shared-identification/v1'
const MAX_BACKFILL_TRACKS = 5
const MAX_BACKFILL_CANDIDATES = 30
const FLUSH_MS = 30_000

interface Proof { hash: string; cloud?: CloudVersion }
type Match = { status: 'hit'; identification: TrackIdentification } | { status: 'miss' | 'conflict' }
interface Publication extends Proof { identification: TrackIdentification; manual: boolean }

/** Web's authoritative registry plus narrow filename/size prefilter against its local index. */
export class SharedIdentificationWeb {
  constructor(private readonly store: SharedIdentificationStore, private readonly library: LibraryService) {}

  lookup(hash: string): Match { return this.store.lookup(hash) }
  publish(entry: Publication): boolean {
    return this.store.publish(entry.hash, entry.identification, entry.manual, entry.cloud)
  }

  async request(body: unknown): Promise<{ status: number; body: unknown }> {
    const reply = (body: unknown, status = 200) => ({ status, body })
    const bad = () => reply({ error: 'Invalid shared identification request' }, 400)
    if (!body || typeof body !== 'object' || Array.isArray(body)) return bad()
    const input = body as Record<string, unknown>
    if (input.op === 'lookup' && isDigest(input.hash)) {
      if (input.cloud !== undefined) {
        const cloud = parseCloudVersion(input.cloud)
        if (!cloud) return bad()
        if (this.store.cloudHash(cloud) !== input.hash) return reply({ status: 'miss' })
      }
      return reply(this.lookup(input.hash))
    }
    if (input.op === 'publish' && isDigest(input.hash) && typeof input.manual === 'boolean') {
      const identification = parseSharedIdentification(input.identification)
      const cloud = input.cloud === undefined ? undefined : parseCloudVersion(input.cloud)
      if (!identification || cloud === null) return bad()
      return reply({ accepted: this.publish({ hash: input.hash, identification, manual: input.manual, cloud }) })
    }
    if (input.op !== 'cloud') return bad()
    const cloud = parseCloudVersion(input.cloud)
    if (!cloud || cloud.size < 1 || cloud.size > MAX_SHARED_AUDIO_BYTES) return bad()
    if (isDigest(input.hash)) return reply({ eligible: true, accepted: this.store.link(cloud, input.hash) })
    if (input.hash !== undefined || typeof input.name !== 'string' || !input.name ||
        input.name.length > 512 || basename(input.name) !== input.name || input.name.includes('\0')) return bad()
    const cached = this.store.cloudHash(cloud)
    if (cached && input.verify !== true) return reply({ eligible: true, hash: cached })
    const candidates = await this.localCandidates(input.name, cloud.size)
    // Multiple same-name-and-size files require review, not an arbitrary automatic match.
    if (candidates.length !== 1) return reply({ eligible: false })
    const candidate = candidates[0]
    if (!cached && candidate.mbRecordingId) {
      // On-demand backfill: at most one Web file, only if it was already identified.
      const proof = await localProof(candidate, true, candidate.identifiedAt ?? 0)
      if (proof) this.publish({ ...proof, identification: identificationOf(candidate), manual: false })
    }
    return reply({ eligible: true })
  }

  private async localCandidates(name: string, size: number): Promise<TrackDetail[]> {
    const candidates: TrackDetail[] = []
    const paths = this.library.localPathsWithFileName(name, MAX_BACKFILL_CANDIDATES + 1)
    if (paths.length > MAX_BACKFILL_CANDIDATES) return []
    for (const path of paths) {
      if (candidates.length > 1) break
      try {
        if ((await validateLocalTrackFile(path)).size !== size) continue
        const detail = this.library.getTrackDetailByPath(path, 'local')
        if (detail) candidates.push(detail)
      } catch { /* offline or no longer part of the canonical library */ }
    }
    return candidates
  }
}

/** Desktop talks to the authenticated loopback Web listener, never to Share Hub. */
class LocalWebClient {
  constructor(private readonly endpointDir: string) {}

  async request(input: unknown): Promise<unknown> {
    const port = (await readFile(join(this.endpointDir, 'cli-port'), 'utf8')).trim()
    const n = Number(port)
    if (!/^\d{1,5}$/.test(port) || n < 1 || n > 65535) throw new Error('Invalid Corner Web port')
    const base = `http://127.0.0.1:${n}`
    const options = { signal: AbortSignal.timeout(1500), redirect: 'error' as const }
    const health = await fetch(`${base}/health`, options)
    if (!health.ok || (await health.json()).mode !== 'web') throw new Error('Not Corner Web')
    const token = (await readFile(join(this.endpointDir, 'cli-token'), 'utf8')).trim()
    if (!/^[0-9a-f]{32}$/.test(token)) throw new Error('Invalid Corner Web token')
    const response = await fetch(`${base}${SHARED_IDENTIFICATION_ROUTE}`, {
      ...options, method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify(input)
    })
    if (!response.ok) throw new Error('Corner Web shared identification unavailable')
    return response.json()
  }
}

function identificationOf(track: TrackDetail): TrackIdentification {
  return { recordingId: track.mbRecordingId!, releaseId: track.mbReleaseId, artistId: track.mbArtistId,
    title: track.title, artist: track.artist, album: track.album, coverUrl: track.coverUrl, score: track.mbScore }
}

async function localProof(track: TrackDetail, web: boolean, unchangedSince: number): Promise<Proof | null> {
  try {
    if (web) await validateLocalTrackFile(track.path)
    else if (await realpath(track.path) !== track.path) return null
    const before = await lstat(track.path)
    if (!before.isFile() || before.mtimeMs > unchangedSince || before.ctimeMs > unchangedSince) return null
    const hash = await digestLocalAudio(track.path)
    if (web) await validateLocalTrackFile(track.path)
    const after = await lstat(track.path)
    return hash && before.dev === after.dev && before.ino === after.ino && before.size === after.size &&
      before.ctimeMs === after.ctimeMs && before.mtimeMs === after.mtimeMs ? { hash } : null
  } catch { return null }
}

function sameTrackVersion(a: TrackDetail, b: TrackDetail): boolean {
  return a.path === b.path && a.remoteId === b.remoteId && a.modifiedAt === b.modifiedAt && a.size === b.size
}

function sameCloud(a: CloudVersion, b: CloudVersion): boolean {
  return a.account === b.account && a.fsId === b.fsId && a.size === b.size && a.mtime === b.mtime
}

export class SharedIdentification {
  private readonly client?: LocalWebClient
  private readonly outbox?: DatabaseSync
  private readonly timer?: ReturnType<typeof setInterval>
  private flushing = false
  private closing = false
  private cloudBusy = false
  private backfillAttempted = false
  private readonly expected = new Map<string, { track: TrackDetail; startedAt: number; proof: Proof | null }>()

  constructor(private readonly library: LibraryService, deps: {
    web: SharedIdentificationWeb
  } | { endpointDir: string; dataDir: string; baidu: BaiduService }) {
    if ('web' in deps) {
      this.web = deps.web
    } else {
      this.baidu = deps.baidu
      this.client = new LocalWebClient(deps.endpointDir)
      this.outbox = new DatabaseSync(join(deps.dataDir, 'shared-identification-outbox.sqlite'))
      this.outbox.exec(`CREATE TABLE IF NOT EXISTS outbox (id INTEGER PRIMARY KEY, payload TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS pending (track_id TEXT PRIMARY KEY, payload TEXT NOT NULL)`)
      this.timer = setInterval(() => void this.sync(), FLUSH_MS)
      this.timer.unref()
    }
  }
  private readonly web?: SharedIdentificationWeb
  private readonly baidu?: BaiduService

  close(): void {
    if (this.closing) return
    this.closing = true
    clearInterval(this.timer)
    this.outbox?.close()
  }

  /** An exact already-accepted result is not a new fingerprint candidate to be scored. */
  async lookup(track: TrackDetail): Promise<TrackIdentification | null> {
    if (this.closing) return null
    const startedAt = Date.now()
    let proof: Proof | null = null
    try {
      proof = await this.prove(track, startedAt)
      if (!proof || this.closing) return null
      const match = this.web ? this.web.lookup(proof.hash)
        : await this.client!.request({ op: 'lookup', ...proof }) as Match
      if (match?.status !== 'hit') return null
      if (proof.cloud ? !sameCloud(proof.cloud, await this.baidu!.getObjectVersion(track.path, proof.cloud.fsId, AbortSignal.timeout(5000)))
        : !(await this.sameLocalSince(track, startedAt))) return null
      return parseSharedIdentification(match.identification)
    } catch { return null }
    finally {
      if (this.expected.size >= 64) this.expected.delete(this.expected.keys().next().value!)
      this.expected.set(track.id, { track, startedAt, proof })
    }
  }

  async identify(track: TrackDetail, fallback: () => Promise<TrackIdentificationResult>): Promise<TrackIdentificationResult> {
    const match = await this.lookup(track)
    if (!match) return fallback()
    return { localDurationSec: track.durationSec, candidates: [{
      ...match, id: match.recordingId, title: match.title ?? track.title, score: match.score ?? 100,
      durationSec: null, firstReleaseDate: null
    }], notice: '已找到同一音频文件的共享识别结果。' }
  }

  /** Called only after a successful local save; sync failure must not undo it. */
  saved(track: TrackDetail, identification: TrackIdentification, manual: boolean): void {
    if (this.closing) return
    const expected = this.expected.get(track.id)
    this.expected.delete(track.id)
    const input = parseSharedIdentification(identification)
    if (!input) return
    if (expected && !sameTrackVersion(expected.track, track)) return
    if (track.sourceId === 'baidu' && !expected?.proof && this.outbox) {
      // Web may be offline before cloud verification. Keep the saved job separately
      // from verified publications; it still has to pass the full proof on reconnect.
      try {
        this.outbox.prepare(`INSERT INTO pending(track_id,payload) VALUES (?,?)
          ON CONFLICT(track_id) DO UPDATE SET payload=excluded.payload`).run(track.id, JSON.stringify({ track, input, manual, startedAt: expected?.startedAt }))
        void this.sync(false)
      } catch { /* local playback and save remain independent */ }
      return
    }
    void this.record(track, input, manual, expected).catch(() => undefined)
  }

  private async sameLocalSince(track: TrackDetail, startedAt: number): Promise<boolean> {
    const file = this.web ? await validateLocalTrackFile(track.path) : await lstat(track.path)
    return file.mtimeMs <= startedAt && file.ctimeMs <= startedAt
  }

  private async record(track: TrackDetail, identification: TrackIdentification, manual: boolean,
    expected?: { track: TrackDetail; startedAt: number; proof: Proof | null }): Promise<void> {
    if (expected && !sameTrackVersion(expected.track, track)) return
    const proof = expected?.proof ?? await this.prove(track, expected?.startedAt ?? track.identifiedAt ?? 0, true)
    if (!proof || this.closing) return
    if (proof.cloud) {
      if (!sameCloud(proof.cloud, await this.baidu!.getObjectVersion(track.path, proof.cloud.fsId, AbortSignal.timeout(5000)))) return
    } else if (!(await this.sameLocalSince(track, expected?.startedAt ?? track.identifiedAt ?? 0))) return
    const current = this.library.getTrackDetail(track.id)
    if (!current || current.path !== track.path || current.remoteId !== track.remoteId ||
        current.modifiedAt !== track.modifiedAt || current.size !== track.size ||
        current.identifiedAt !== track.identifiedAt || current.mbRecordingId !== identification.recordingId) return
    const input = parseSharedIdentification(identification)
    if (!input) return
    const payload = { ...proof, identification: input, manual }
    if (this.closing) return
    if (this.web) this.web.publish(payload)
    else {
      this.outbox!.prepare('INSERT INTO outbox(payload) VALUES (?)').run(JSON.stringify(payload))
      void this.sync(false)
    }
  }

  private async prove(track: TrackDetail, unchangedSince: number, verify = false): Promise<Proof | null> {
    if (track.sourceId === 'local') return localProof(track, Boolean(this.web), unchangedSince)
    if (!this.baidu || track.sourceId !== 'baidu' || !track.remoteId || this.cloudBusy ||
        track.size < 1 || track.size > MAX_SHARED_AUDIO_BYTES || track.modifiedAt > unchangedSince) return null
    this.cloudBusy = true
    try {
      const signal = AbortSignal.timeout(30_000)
      const cloud = await this.baidu.getObjectVersion(track.path, track.remoteId, signal)
      if (cloud.size !== track.size || cloud.mtime !== track.modifiedAt) return null
      if (this.library.countBaiduFileCandidates(basename(track.path), track.size) !== 1) return null
      const reply = await this.client!.request({ op: 'cloud', cloud, name: basename(track.path), verify }) as { eligible?: boolean; hash?: unknown }
      if (!reply.eligible) return null
      if (isDigest(reply.hash)) return { hash: reply.hash, cloud }
      const response = await this.baidu.streamObject(track.path, cloud, signal)
      if (!response.body) return null
      const hash = await digestBytes(Readable.fromWeb(response.body as unknown as ReadableStream<Uint8Array>), cloud.size)
      if (!hash || !sameCloud(cloud, await this.baidu.getObjectVersion(track.path, track.remoteId, signal))) return null
      const linked = await this.client!.request({ op: 'cloud', cloud, hash }) as { accepted?: boolean }
      return linked.accepted ? { hash, cloud } : null
    } finally { this.cloudBusy = false }
  }

  /** Bounded desktop history and durable retry of verified publications. */
  async sync(backfill = true): Promise<void> {
    if (!this.outbox || this.flushing || this.closing) return
    this.flushing = true
    try {
      const rows = this.outbox.prepare('SELECT id,payload FROM outbox ORDER BY id LIMIT 32').all() as { id: number; payload: string }[]
      for (const row of rows) {
        const reply = await this.client!.request({ op: 'publish', ...JSON.parse(row.payload) }) as { accepted?: boolean }
        if (this.closing || typeof reply.accepted !== 'boolean') return
        this.outbox.prepare('DELETE FROM outbox WHERE id = ?').run(row.id)
      }
      if (this.closing) return
      const pending = this.outbox.prepare('SELECT track_id,payload FROM pending ORDER BY rowid LIMIT 1').get() as
        { track_id: string; payload: string } | undefined
      if (pending && !this.cloudBusy) {
        const { track, input, manual, startedAt } = JSON.parse(pending.payload) as {
          track: TrackDetail; input: TrackIdentification; manual: boolean; startedAt?: number
        }
        const current = this.library.getTrackDetail(track.id)
        if (current?.identifiedAt === track.identifiedAt && current?.mbRecordingId === input.recordingId) {
          await this.record(track, input, manual, startedAt === undefined ? undefined : { track, startedAt, proof: null })
        }
        if (this.closing) return
        this.outbox.prepare('DELETE FROM pending WHERE track_id = ? AND payload = ?').run(pending.track_id, pending.payload)
      }
      if (pending || !backfill || this.backfillAttempted || this.closing) return
      // Only one small batch per launch, and only after confirming the new Web API is present.
      await this.client!.request({ op: 'lookup', hash: '0'.repeat(64) })
      this.backfillAttempted = true
      for (const track of this.library.recentBaiduIdentifications(MAX_BACKFILL_TRACKS)) {
        if (this.closing) return
        try { await this.record(track, identificationOf(track), false) } catch { /* individual stale/offline track */ }
      }
    } catch { /* Web unreachable: retain the verified outbox for reconnect */ }
    finally { this.flushing = false }
  }
}
