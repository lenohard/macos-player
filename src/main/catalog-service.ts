import { randomBytes } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { gzip } from 'node:zlib'
import { promisify } from 'node:util'
import type { CatalogLibrary } from './catalog-library'
import { CATALOG_BATCH, CATALOG_KEY, CATALOG_LIMIT, catalogHost } from './catalog-protocol'
import { verifyCatalogOwner } from './catalog-owner'

const compress = promisify(gzip)
const SESSION_MS = 15 * 60_000

export function createCatalogServer(library: Pick<CatalogLibrary, 'current' | 'thumbnail'>, options: {
  host: string; basePath?: string; verify?: typeof verifyCatalogOwner
}): Server {
  const host = catalogHost(options.host)
  const base = options.basePath ?? ''
  if (base !== '' && !/^\/[a-z0-9-]+$/.test(base)) throw new Error('Invalid BASE_PATH')
  const sessions = new Map<string, { login: string; expires: number }>()
  let checking = 0
  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    res.setHeader('Cache-Control', 'private, no-store')
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'")
    res.setHeader('Referrer-Policy', 'no-referrer')
    const reject = (status: number): void => { res.writeHead(status).end() }
    const route = req.url ?? ''
    const read = req.method === 'GET' || req.method === 'HEAD'
    if (read && base && (route === '/' || route === base)) {
      res.writeHead(301, { Location: base + '/' }).end()
      return
    }
    if (!route.startsWith(base + '/')) return reject(404)
    const path = route.slice(base.length)
    if (read && path === '/') {
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' })
      res.end('Corner · 只读曲目资料\n在桌面版「设置 → 歌曲识别 → 曲目资料同步」中选择 Tailscale，粘贴此页地址。')
      return
    }
    if (req.method !== 'POST' || !['/v1/session', '/v1/index', '/v1/metadata', '/v1/cover'].includes(path)) return reject(404)
    const h = req.headers
    const login = h['tailscale-user-login']
    if (req.socket.remoteAddress !== '127.0.0.1' || h.host !== host || !login || typeof login !== 'string' ||
        h.origin != null || h.cookie != null || h['sec-fetch-site'] != null || h['x-corner-catalog'] !== '1' ||
        h['content-type'] !== 'application/json') return reject(403)
    const length = Number(h['content-length'])
    if (!Number.isSafeInteger(length) || length < 2 || length > 16384 || h['content-encoding']) return reject(400)
    const buffers: Buffer[] = []
    let size = 0
    for await (const part of req) {
      size += part.length
      if (size > length) return reject(413)
      buffers.push(part)
    }
    let body: Record<string, unknown>
    try { body = JSON.parse(Buffer.concat(buffers).toString('utf8')) } catch { return reject(400) }
    if (!body || typeof body !== 'object' || Array.isArray(body)) return reject(400)
    const respond = async (value: unknown): Promise<void> => {
      let bytes: Uint8Array = Buffer.from(JSON.stringify(value))
      if (bytes.length > CATALOG_LIMIT) return reject(413)
      res.setHeader('Content-Type', 'application/json')
      if (bytes.length > 1024 && /\bgzip\b/.test(h['accept-encoding'] ?? '')) {
        bytes = await compress(bytes, { level: 4 })
        res.setHeader('Content-Encoding', 'gzip')
      }
      res.setHeader('Content-Length', bytes.length)
      res.end(bytes)
    }
    if (path === '/v1/session') {
      if (checking >= 4) return reject(429)
      checking++
      try { if (!await (options.verify ?? verifyCatalogOwner)(req)) return reject(403) }
      finally { checking-- }
      for (const [id, item] of sessions) if (item.expires <= Date.now()) sessions.delete(id)
      if (sessions.size >= 64) sessions.delete(sessions.keys().next().value!)
      const token = randomBytes(32).toString('hex')
      sessions.set(token, { login, expires: Date.now() + SESSION_MS })
      return respond({ token, protocol: 1 })
    }
    const token = h.authorization?.match(/^Bearer ([a-f0-9]{64})$/)?.[1]
    const session = token && sessions.get(token)
    if (!session || session.login !== login || session.expires <= Date.now()) return reject(401)
    if (path === '/v1/index') {
      const { revision, entries } = library.current()
      if (body.probe === true) return respond({ revision, total: entries.length })
      return respond(body.revision === revision ? { revision } : { revision, entries })
    }
    if (path === '/v1/metadata') {
      const keys = body.keys
      if (!Array.isArray(keys) || keys.length < 1 || keys.length > CATALOG_BATCH ||
          !keys.every(key => typeof key === 'string' && CATALOG_KEY.test(key))) return reject(400)
      const { rows } = library.current()
      return respond(keys.map(key => rows.get(key) ?? null))
    }
    if (typeof body.key !== 'string' || !CATALOG_KEY.test(body.key) ||
        typeof body.version !== 'string' || !/^[0-9a-f]{16}$/.test(body.version)) return reject(400)
    const image = await library.thumbnail(body.key, body.version)
    if (!image) return reject(404)
    res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Content-Length': image.length }).end(image)
  }

  return createServer({ requestTimeout: 15000, headersTimeout: 10000, maxHeaderSize: 16384 }, (req, res) => {
    void handle(req, res).catch(() => {
      if (res.headersSent) res.destroy()
      else res.writeHead(503).end()
    })
  })
}
