import { basename, join } from 'node:path'
import { lstat, readFile, realpath } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import type { TrackDetail, TrackIdentification, TrackIdentificationResult } from '../shared/ipc'
import type { LibraryService } from './library'
import { validateLocalTrackFile } from './local-track-file'
import { MetadataMirror, sharedMetadataRequest, type ReadThumbnail } from './metadata-mirror'
import { isDigest, parseSharedIdentification,
  type SharedIdentificationStore } from './shared-identification-store'

export const SHARED_IDENTIFICATION_ROUTE = '/internal/shared-identification/v2'
export const MATCHED_AUDIO_ROUTE = SHARED_IDENTIFICATION_ROUTE + '/audio'
const MAX_BACKFILL_TRACKS = 5
const MAX_BACKFILL_CANDIDATES = 30
const FLUSH_MS = 30_000

interface Proof { hash: string }
type Match = { status: 'hit'; identification: TrackIdentification } | { status: 'miss' | 'conflict' }
interface Publication extends Proof { identification: TrackIdentification; manual: boolean }

/** Web's authoritative registry plus narrow filename/size prefilter against its local index. */
export class SharedIdentificationWeb {
  constructor(private readonly store: SharedIdentificationStore, private readonly library: LibraryService,
    private readonly thumbnail?: ReadThumbnail) {}

  lookup(hash: string): Match { return this.store.lookup(hash) }
  publish(entry: Publication): boolean {
    return this.store.publish(entry.hash, entry.identification, entry.manual)
  }

  async request(body: unknown): Promise<{ status: number; body: unknown }> {
    const reply = (body: unknown, status = 200) => ({ status, body })
    const bad = () => reply({ error: 'Invalid shared identification request' }, 400)
    if (!body || typeof body !== 'object' || Array.isArray(body)) return bad()
    const input = body as Record<string, unknown>
    if (input.op === 'manifest' || input.op === 'metadata' || input.op === 'thumbnail') {
      return sharedMetadataRequest(this.library, input, this.thumbnail)
    }
    if (input.op === 'lookup' && isDigest(input.hash)) return reply(this.lookup(input.hash))
    if (input.op === 'publish' && isDigest(input.hash) && typeof input.manual === 'boolean') {
      const identification = parseSharedIdentification(input.identification)
      if (!identification) return bad()
      return reply({ accepted: this.publish({ hash: input.hash, identification, manual: input.manual }) })
    }
    if (input.op !== 'candidate') return bad()
    const { name, size } = input
    if (typeof size !== 'number' || !Number.isSafeInteger(size) || size <= 0 ||
        typeof name !== 'string' || !name || name.length > 512 || basename(name) !== name || name.includes('\0')) return bad()
    const candidates = await this.localCandidates(name, size)
    if (candidates.length !== 1) return reply({ eligible: false })
    const candidate = candidates[0]
    const hash = matchKey(name, size)
    const existing = this.lookup(hash)
    if (candidate.mbRecordingId && (existing.status === 'miss' ||
        (existing.status === 'hit' && existing.identification.recordingId !== candidate.mbRecordingId))) {
      const proof = await localProof(candidate, true, candidate.identifiedAt ?? 0)
      if (proof?.hash === hash) this.publish({ ...proof, identification: identificationOf(candidate), manual: false })
    }
    return reply({ eligible: true })
  }

  async localCandidates(name: string, size: number): Promise<TrackDetail[]> {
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

  private async connect(): Promise<{ base: string; token: string }> {
    const port = (await readFile(join(this.endpointDir, 'cli-port'), 'utf8')).trim()
    const n = Number(port)
    if (!/^\d{1,5}$/.test(port) || n < 1 || n > 65535) throw new Error('Invalid Corner Web port')
    const base = `http://127.0.0.1:${n}`
    const options = { signal: AbortSignal.timeout(1500), redirect: 'error' as const }
    const health = await fetch(`${base}/health`, options)
    if (!health.ok || (await health.json()).mode !== 'web') throw new Error('Not Corner Web')
    const token = (await readFile(join(this.endpointDir, 'cli-token'), 'utf8')).trim()
    if (!/^[0-9a-f]{32}$/.test(token)) throw new Error('Invalid Corner Web token')
    return { base, token }
  }

  async request(input: unknown): Promise<unknown> {
    const { base, token } = await this.connect()
    const response = await fetch(`${base}${SHARED_IDENTIFICATION_ROUTE}`, {
      redirect: 'error', signal: AbortSignal.timeout(8000), method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify(input)
    })
    if (!response.ok) throw new Error('Corner Web shared identification unavailable')
    return response.json()
  }

  async audio(id: string, revision: number, request: Request): Promise<Response | null> {
    if (!/^[a-f0-9-]{36}$/.test(id) || !Number.isSafeInteger(revision) || revision <= 0 ||
        !['GET', 'HEAD'].includes(request.method)) return null
    const { base, token } = await this.connect()
    const range = request.headers.get('range')
    const deadline = new AbortController()
    // Only time out waiting for headers. A slow listener can keep the stream open.
    const timer = setTimeout(() => deadline.abort(), 2500)
    try {
      const response = await fetch(`${base}${MATCHED_AUDIO_ROUTE}?id=${id}&v=${revision}`, {
        method: request.method, redirect: 'error',
        headers: { authorization: `Bearer ${token}`, ...(range ? { range } : {}) },
        signal: AbortSignal.any([request.signal, deadline.signal])
      })
      if ([200, 206, 416].includes(response.status) && response.headers.get('Content-Type')?.startsWith('audio/')) {
        // A fresh Response keeps the private loopback URL out of the renderer.
        return new Response(response.body, { status: response.status, headers: response.headers })
      }
      await response.body?.cancel()
      return null
    } finally { clearTimeout(timer) }
  }
}

function identificationOf(track: TrackDetail): TrackIdentification {
  return { recordingId: track.mbRecordingId!, releaseId: track.mbReleaseId, artistId: track.mbArtistId,
    title: track.title, artist: track.artist, album: track.album,
    coverUrl: track.coverUrl?.startsWith('https://') ? track.coverUrl : null, score: track.mbScore }
}

async function localProof(track: TrackDetail, web: boolean, unchangedSince: number): Promise<Proof | null> {
  try {
    if (web) await validateLocalTrackFile(track.path)
    else if (await realpath(track.path) !== track.path) return null
    const before = await lstat(track.path)
    if (!before.isFile() || before.mtimeMs > unchangedSince || before.ctimeMs > unchangedSince) return null
    return before.size > 0 ? { hash: matchKey(basename(track.path), before.size) } : null
  } catch { return null }
}

function sameTrackVersion(a: TrackDetail, b: TrackDetail): boolean {
  return a.path === b.path && a.remoteId === b.remoteId && a.modifiedAt === b.modifiedAt && a.size === b.size
}

// Encode the metadata tuple as a fixed-width registry key. No audio bytes are read.
function matchKey(name: string, size: number): string {
  return createHash('sha256').update(JSON.stringify(['name-size-v2', name, size])).digest('hex')
}

export class SharedIdentification {
  readonly metadata?: MetadataMirror
  private readonly client?: LocalWebClient
  private readonly outbox?: DatabaseSync
  private readonly timer?: ReturnType<typeof setInterval>
  private flushing = false
  private closing = false
  private backfillAttempted = false
  private readonly expected = new Map<string, { track: TrackDetail; startedAt: number; proof: Proof | null }>()

  constructor(private readonly library: LibraryService, deps: {
    web: SharedIdentificationWeb
  } | { endpointDir: string; dataDir: string; onMetadataChanged?: () => void }) {
    if ('web' in deps) {
      this.web = deps.web
    } else {
      this.client = new LocalWebClient(deps.endpointDir)
      this.outbox = new DatabaseSync(join(deps.dataDir, 'name-size-identification-outbox.sqlite'))
      this.outbox.exec(`CREATE TABLE IF NOT EXISTS outbox (id INTEGER PRIMARY KEY, payload TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS pending (track_id TEXT PRIMARY KEY, payload TEXT NOT NULL)`)
      if (deps.onMetadataChanged) {
        this.metadata = new MetadataMirror(library, input => this.client!.request(input),
          deps.dataDir, deps.onMetadataChanged, undefined, join(deps.endpointDir, 'enrichment'))
      }
      this.timer = setInterval(() => {
        void this.sync()
        void this.metadata?.sync()
      }, FLUSH_MS)
      this.timer.unref()
    }
  }
  private readonly web?: SharedIdentificationWeb

  async localAudio(id: string, request: Request): Promise<Response | null> {
    if (this.closing || !this.client || !this.metadata?.status().preferLocalPlayback) return null
    const row = this.library.getTrackRow(id)
    if (!row || row.source_id !== 'baidu' || !row.mirror_id || !row.mirror_revision) return null
    return this.client.audio(row.mirror_id, row.mirror_revision, request)
  }

  close(): void {
    if (this.closing) return
    this.closing = true
    clearInterval(this.timer)
    this.metadata?.close()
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
      if (track.sourceId === 'local' && !(await this.sameLocalSince(track, startedAt))) return null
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
    }], notice: '已找到名称和大小匹配的共享识别结果。' }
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
    const proof = expected?.proof ?? await this.prove(track, expected?.startedAt ?? track.identifiedAt ?? 0)
    if (!proof || this.closing) return
    if (track.sourceId === 'local' && !(await this.sameLocalSince(track, expected?.startedAt ?? track.identifiedAt ?? 0))) return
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

  private async prove(track: TrackDetail, unchangedSince: number): Promise<Proof | null> {
    const name = basename(track.path)
    if (track.sourceId === 'local') {
      const proof = await localProof(track, Boolean(this.web), unchangedSince)
      if (proof && this.web) {
        const size = (await validateLocalTrackFile(track.path)).size
        const candidates = await this.web.localCandidates(name, size)
        if (proof.hash !== matchKey(name, size) || candidates.length !== 1 || candidates[0].id !== track.id) return null
      }
      return proof
    }
    if (!this.client || track.sourceId !== 'baidu' || track.size <= 0 || track.modifiedAt > unchangedSince ||
        this.library.countBaiduFileCandidates(name, track.size) !== 1) return null
    const reply = await this.client.request({ op: 'candidate', name, size: track.size }) as { eligible?: boolean }
    return reply.eligible ? { hash: matchKey(name, track.size) } : null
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
      if (pending) {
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
