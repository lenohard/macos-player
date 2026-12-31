import { net, safeStorage } from 'electron'
import { join } from 'path'
import { readFileSync, writeFileSync, mkdirSync } from 'fs'
import type { CloudDeleteFile, CloudEntry, WebDAVConfig, WebDAVStatus } from '../shared/ipc'
import type { DeleteOutcome } from './cloud-delete'
import { davEntries, davUrl, deleteDavFile } from './webdav-files'
import { downloadResponseToFile } from './media-net'
import { getDataDir } from './data-path'

const configPath = () => join(getDataDir(), 'credentials', 'webdav.bin')
let config: WebDAVConfig | null = null
function load(): WebDAVConfig | null {
  if (config) return config
  try {
    const raw = readFileSync(configPath())
    const text = safeStorage.isEncryptionAvailable() ? safeStorage.decryptString(raw) : raw.toString('utf8')
    config = JSON.parse(text) as WebDAVConfig
    return config
  } catch { return null }
}
function baseUrl(): string {
  const value = load()?.url.trim() || ''
  return value.replace(/\/+$/, '')
}
function headers(): Headers {
  const c = load(); const h = new Headers()
  if (c?.username) h.set('Authorization', `Basic ${Buffer.from(`${c.username}:${c.password}`).toString('base64')}`)
  return h
}
export class WebDAVService {
  getStatus(): WebDAVStatus {
    const c = load(); return { configured: !!c?.url, connected: false, url: c?.url || '', username: c?.username || '' }
  }
  saveConfig(next: WebDAVConfig): WebDAVStatus {
    const url = next.url.trim()
    let parsed: URL
    try { parsed = new URL(url) } catch { throw new Error('WebDAV URL 无效。') }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new Error('WebDAV URL 必须使用 HTTP(S)。')
    davUrl(url, '/')
    const previous = load()
    const password = next.password || previous?.password || ''
    config = { url, username: next.username.trim(), password }
    const text = JSON.stringify(config); const raw = safeStorage.isEncryptionAvailable() ? safeStorage.encryptString(text) : Buffer.from(text)
    mkdirSync(join(getDataDir(), 'credentials'), { recursive: true }); writeFileSync(configPath(), raw)
    return this.getStatus()
  }
  disconnect(): WebDAVStatus {
    config = null
    try { writeFileSync(configPath(), Buffer.from('')) } catch { /* config may not exist yet */ }
    return this.getStatus()
  }
  async request(path: string, method: string, extra?: HeadersInit, signal?: AbortSignal): Promise<Response> {
    if (!load()?.url) throw new Error('请先配置 WebDAV。')
    const h = headers()
    if (method === 'PROPFIND') h.set('Depth', '1')
    Object.entries(extra || {}).forEach(([k,v]) => h.set(k, String(v)))
    const response = await net.fetch(davUrl(baseUrl(), path), { method, headers: h, signal })
    // 207 = multistatus (PROPFIND), 416 = range not satisfiable (media seek); both are valid responses.
    if (!response.ok && response.status !== 207 && response.status !== 416) {
      throw new Error(`WebDAV 请求失败 (${response.status})`)
    }
    return response
  }
  async testConnection(): Promise<WebDAVStatus> {
    await this.request('/', 'PROPFIND'); return { ...this.getStatus(), connected: true }
  }
  async listDirectory(path: string): Promise<CloudEntry[]> {
    const base = baseUrl()
    const username = load()?.username
    const response = await this.request(path || '/', 'PROPFIND')
    const parent = path.replace(/\/+$/, '') || '/'
    const children = davEntries(base, await response.text(), username).filter(item => item.path !== parent)
    if (children.some(item => (item.path.slice(0, item.path.lastIndexOf('/')) || '/') !== parent || !item.name)
      || new Set(children.map(item => item.path)).size !== children.length) {
      throw new Error('WebDAV 目录包含重复或越界的文件，请检查挂载路径。')
    }
    return children
  }
  deleteHost(): string {
    if (!baseUrl()) throw new Error('请先连接 WebDAV。')
    return new URL(davUrl(baseUrl(), '/')).host
  }
  async deleteFiles(files: CloudDeleteFile[]): Promise<DeleteOutcome[]> {
    const base = baseUrl()
    const auth = headers()
    const username = load()?.username
    return Promise.all(files.map(file => deleteDavFile(file, base, auth, (url, options) => net.fetch(url, options), username)))
  }
  async stream(path: string, request: Request): Promise<Response> {
    const range = request.headers.get('Range')
    return this.request(path, 'GET', range ? { Range: range } : undefined, request.signal)
  }
  async download(path: string, destination: string): Promise<void> {
    await downloadResponseToFile(await this.request(path, 'GET'), destination)
  }
}
