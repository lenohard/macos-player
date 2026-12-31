import { randomUUID } from 'node:crypto'
import { lstatSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import {
  CATALOG_KEY, CATALOG_LIMIT, CATALOG_PATH, CATALOG_PREFIX,
  catalogData, catalogHost, catalogIndexRevision, catalogRevision, type CatalogData, type CatalogEntry
} from './catalog-protocol'
import type { WebMetadata } from './library'
import { validImage } from './cover-cache'

export interface CatalogIndex { revision: string; entries?: Map<string, number> }

const unavailable = '连接失败，请检查 Tailscale 和主机是否在线。'
const denied = '主机未授权。请在两台电脑上登录同一 Tailscale 个人账号。'
const invalid = '主机返回的曲目资料无效，请检查地址和客户端版本。'

export class CatalogError extends Error {}

async function bounded(response: Response, limit: number): Promise<Buffer> {
  const reader = response.body?.getReader()
  if (!reader) throw new CatalogError(invalid)
  const parts: Uint8Array[] = []
  let length = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      length += value.length
      if (length > limit) throw new CatalogError(invalid)
      parts.push(value)
    }
    return Buffer.concat(parts)
  } finally { await reader.cancel().catch(() => {}) }
}

function checkedIndex(value: unknown): CatalogIndex {
  const data = value as { revision: string; entries: CatalogEntry[] }
  if (!data || typeof data.revision !== 'string' || !CATALOG_KEY.test(data.revision) ||
      !Array.isArray(data.entries) || data.entries.length > 150000) throw new CatalogError(invalid)
  const entries = new Map<string, number>()
  for (const pair of data.entries) {
    if (!Array.isArray(pair) || pair.length !== 2 || typeof pair[0] !== 'string' || !CATALOG_KEY.test(pair[0]) ||
        !Number.isSafeInteger(pair[1]) || pair[1] <= 0 || entries.has(pair[0])) throw new CatalogError(invalid)
    entries.set(pair[0], pair[1])
  }
  if (catalogIndexRevision(data.entries) !== data.revision) throw new CatalogError(invalid)
  return { revision: data.revision, entries }
}

function readIndex(file: string, host: string): CatalogIndex | undefined {
  try {
    const stat = lstatSync(file)
    if (!stat.isFile() || stat.size > CATALOG_LIMIT) return
    const value = JSON.parse(readFileSync(file, 'utf8'))
    if (value?.host === host) return checkedIndex(value)
  } catch { /* First sync, interrupted cache update, or invalid cache. */ }
}

/** An owner-verified session lives only in main-process memory. Never send paths, audio or local credentials. */
export class CatalogClient {
  readonly host: string
  private readonly base: string
  private readonly shutdown = new AbortController()
  private cached?: CatalogIndex
  private token?: string
  private connecting?: Promise<string>

  constructor(host: string, private readonly send: typeof fetch = fetch) {
    this.host = catalogHost(host)
    this.base = 'https://' + this.host + CATALOG_PATH + 'v1/'
  }

  close(): void {
    this.shutdown.abort()
    this.token = undefined
  }

  private async post(route: string, body: object, token?: string): Promise<Response> {
    try {
      return await this.send(this.base + route, {
        method: 'POST', redirect: 'error', credentials: 'omit', cache: 'no-store',
        headers: { 'content-type': 'application/json', 'x-corner-catalog': '1', 'accept-encoding': 'gzip',
          ...(token ? { authorization: 'Bearer ' + token } : {}) },
        body: JSON.stringify(body),
        signal: AbortSignal.any([this.shutdown.signal, AbortSignal.timeout(route === 'index' && !('probe' in body) ? 240000 : route === 'metadata' ? 120000 : 30000)])
      })
    } catch { throw new CatalogError(unavailable) }
  }

  private async json(response: Response, limit = CATALOG_LIMIT): Promise<unknown> {
    if (!response.ok || response.headers.get('content-type')?.split(';')[0] !== 'application/json') {
      await response.body?.cancel()
      throw new CatalogError([401, 403].includes(response.status) ? denied : response.ok ? invalid : unavailable)
    }
    try { return JSON.parse((await bounded(response, limit)).toString('utf8')) }
    catch { throw new CatalogError(invalid) }
  }

  async connect(): Promise<string> {
    if (this.token) return this.token
    if (!this.connecting) {
      this.connecting = (async () => {
        const value = await this.json(await this.post('session', {}), 1024) as { token: string; protocol: number }
        if (this.shutdown.signal.aborted || value?.protocol !== 1 || typeof value.token !== 'string' ||
            !CATALOG_KEY.test(value.token)) throw new CatalogError(invalid)
        this.token = value.token
        return value.token
      })().finally(() => { this.connecting = undefined })
    }
    return this.connecting
  }

  private async request(route: string, body: object): Promise<Response> {
    const token = await this.connect()
    const response = await this.post(route, body, token)
    if (response.status !== 401) return response
    await response.body?.cancel()
    if (this.token === token) this.token = undefined
    return this.post(route, body, await this.connect())
  }

  async probe(): Promise<void> {
    const data = await this.json(await this.request('index', { probe: true }), 1024) as { revision: string; total: number }
    if (typeof data?.revision !== 'string' || !CATALOG_KEY.test(data.revision) ||
        !Number.isSafeInteger(data.total) || data.total < 0 || data.total > 150000) throw new CatalogError(invalid)
  }

  async index(revision?: string, file?: string): Promise<CatalogIndex> {
    // Resume interrupted imports after a restart without re-downloading the index. It
    // contains only versioned keys, and is usable only after live owner authentication.
    if (!this.cached && file) this.cached = readIndex(file, this.host)
    const known = revision || this.cached?.revision
    const data = await this.json(await this.request('index', { revision: known })) as { revision: string; entries?: unknown[] }
    if (known && data?.revision === known && data.entries === undefined) {
      if (revision === known) return { revision }
      return this.cached!
    }
    this.cached = checkedIndex(data)
    if (file && !this.shutdown.signal.aborted) {
      const temp = file + '.' + randomUUID()
      try {
        writeFileSync(temp, JSON.stringify({ host: this.host, revision: data.revision, entries: data.entries }),
          { flag: 'wx', mode: 0o600 })
        renameSync(temp, file)
      } catch { try { rmSync(temp, { force: true }) } catch { /* optional cache */ } }
    }
    return this.cached
  }

  async metadata(keys: string[]): Promise<Array<WebMetadata | null>> {
    if (!keys.length || !keys.every(k => CATALOG_KEY.test(k))) throw new CatalogError(invalid)
    const response = await this.request('metadata', { keys })
    if (response.status === 413 && keys.length > 1) {
      await response.body?.cancel()
      const middle = Math.floor(keys.length / 2)
      return [...await this.metadata(keys.slice(0, middle)), ...await this.metadata(keys.slice(middle))]
    }
    const values = await this.json(response)
    if (!Array.isArray(values) || values.length !== keys.length) throw new CatalogError(invalid)
    return values.map((value: CatalogData, index) => {
      const data = catalogData(value)
      return data && { ...data, webId: CATALOG_PREFIX + keys[index], revision: catalogRevision(data) }
    })
  }

  async thumbnail(key: string, version: string): Promise<Buffer | null> {
    if (!CATALOG_KEY.test(key) || !/^[a-f0-9]{16}$/.test(version)) return null
    const response = await this.request('cover', { key, version })
    if (response.status !== 200 || response.headers.get('content-type') !== 'image/jpeg') {
      await response.body?.cancel()
      return null
    }
    const bytes = await bounded(response, 800000)
    return validImage(bytes) ? bytes : null
  }
}
