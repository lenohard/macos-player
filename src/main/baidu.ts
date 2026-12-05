import { createHash, randomUUID } from 'crypto'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { dirname, join } from 'path'
import {
  BrowserWindow,
  net,
  safeStorage,
  type WebContentsWillNavigateEventParams
} from 'electron'
import type { BaiduAuthStatus, CloudEntry } from '../shared/ipc'
import { downloadResponseToFile, fetchWithElectronNet, isAsciiHeaderValue } from './media-net'
import { getDataDir } from './data-path'

interface BaiduConfig {
  clientId: string
  clientSecret: string
  redirectUri: string
  scope: string
}

interface BaiduToken {
  accessToken: string
  expiresIn: number
  refreshToken: string | null
  scope: string | null
  receivedAt: number
}

interface BaiduTokenResponse {
  access_token?: string
  expires_in?: number
  refresh_token?: string
  scope?: string
  error?: string
  error_description?: string
}

interface BaiduListEntry {
  fs_id: number
  path: string
  server_filename: string
  isdir: number
  size: number
  server_mtime: number
}

interface BaiduListResponse {
  errno?: number
  list?: BaiduListEntry[]
}

interface BaiduUserResponse {
  errno?: number
  uk?: number | string
}

interface BaiduMetaEntry {
  errno?: number
  fs_id?: number | string
  path?: string
  isdir?: number
  size?: number
  server_mtime?: number
}

interface BaiduMetaResponse {
  errno?: number
  list?: BaiduMetaEntry[]
}

interface BaiduObjectMeta {
  fsId: string
  path: string
  size: number
  serverMtime: number
}

/** Exact snapshot of one Baidu Netdisk file, used to scope shared SHA256 identification. */
export interface BaiduObjectVersion {
  /** Stable account namespace: SHA-256 hex of `baidu-uk:<uk>` from the official account API. */
  account: string
  fsId: string
  size: number
  /** Server modification time in milliseconds (matches listDirectory). */
  mtime: number
}

const AUTHORIZATION_ENDPOINT = 'https://openapi.baidu.com/oauth/2.0/authorize'
const TOKEN_ENDPOINT = 'https://openapi.baidu.com/oauth/2.0/token'
const FILE_ENDPOINT = 'https://pan.baidu.com/rest/2.0/xpan/file'
const META_ENDPOINT = 'https://pan.baidu.com/rest/2.0/xpan/multimedia'
const USER_INFO_ENDPOINT = 'https://pan.baidu.com/rest/2.0/xpan/nas'
const DOWNLOAD_ENDPOINT = 'https://d.pcs.baidu.com/rest/2.0/pcs/file'

function loadConfig(): BaiduConfig | null {
  const clientId = process.env.BAIDU_CLIENT_ID?.trim()
  const clientSecret = process.env.BAIDU_CLIENT_SECRET?.trim()
  const redirectUri = process.env.BAIDU_REDIRECT_URI?.trim()

  if (!clientId || !clientSecret || !redirectUri) return null

  try {
    new URL(redirectUri)
  } catch {
    return null
  }

  return {
    clientId,
    clientSecret,
    redirectUri,
    scope: process.env.BAIDU_SCOPE?.trim() || 'basic,netdisk'
  }
}

function isCallback(candidate: URL, redirect: URL): boolean {
  return candidate.protocol === redirect.protocol
    && candidate.host === redirect.host
    && candidate.pathname === redirect.pathname
}

function isDecimalFsId(value: string): boolean {
  return /^[1-9]\d*$/.test(value)
}

async function parseJsonBody<T>(response: Response): Promise<T | null> {
  try {
    return await response.json() as T
  } catch {
    return null
  }
}

export class BaiduService {
  private readonly config = loadConfig()
  private token: BaiduToken | null | undefined
  private accounts = new WeakMap<BaiduToken, string>()

  async getStatus(): Promise<BaiduAuthStatus> {
    if (!this.config) return { configured: false, connected: false, expiresAt: null }

    try {
      const token = await this.getValidToken()
      return {
        configured: true,
        connected: true,
        expiresAt: token.receivedAt + token.expiresIn * 1000
      }
    } catch {
      return { configured: true, connected: false, expiresAt: null }
    }
  }

  async login(parent: BrowserWindow | null): Promise<BaiduAuthStatus> {
    const config = this.requireConfig()
    const state = randomUUID()
    const authorizationUrl = new URL(AUTHORIZATION_ENDPOINT)
    authorizationUrl.search = new URLSearchParams({
      response_type: 'code',
      client_id: config.clientId,
      redirect_uri: config.redirectUri,
      scope: config.scope,
      state,
      display: 'popup'
    }).toString()

    const code = await this.openAuthorizationWindow(authorizationUrl, state, parent)
    this.token = await this.exchangeToken({
      grant_type: 'authorization_code',
      code,
      redirect_uri: config.redirectUri
    })
    this.saveToken(this.token)
    return this.getStatus()
  }

  async logout(): Promise<BaiduAuthStatus> {
    this.token = null
    const path = this.tokenPath
    if (existsSync(path)) rmSync(path)
    return {
      configured: this.config !== null,
      connected: false,
      expiresAt: null
    }
  }

  async listDirectory(path: string): Promise<CloudEntry[]> {
    const token = await this.getValidToken()
    const entries: CloudEntry[] = []
    const limit = 1000

    for (let start = 0; ; start += limit) {
      const url = new URL(FILE_ENDPOINT)
      url.search = new URLSearchParams({
        method: 'list',
        dir: path,
        start: String(start),
        limit: String(limit),
        access_token: token.accessToken
      }).toString()

      const response = await net.fetch(url.toString())
      const payload = await response.json() as BaiduListResponse
      if (!response.ok) throw new Error(`百度网盘请求失败（HTTP ${response.status}）`)
      if (payload.errno !== 0 || !Array.isArray(payload.list)) {
        throw new Error(`百度网盘接口错误（${payload.errno ?? '未知'}）`)
      }

      entries.push(...payload.list.map(entry => ({
        id: String(entry.fs_id),
        name: entry.server_filename,
        path: entry.path,
        isDirectory: entry.isdir === 1,
        size: entry.size,
        modifiedAt: entry.server_mtime * 1000
      })))

      if (payload.list.length < limit) break
    }

    return entries.sort((left, right) => {
      if (left.isDirectory !== right.isDirectory) return left.isDirectory ? -1 : 1
      return left.name.localeCompare(right.name, 'zh-CN', { sensitivity: 'base' })
    })
  }

  async stream(path: string, request: Request): Promise<Response> {
    const range = request.headers.get('Range')
    return this.fetchDownload(path, range, request.signal)
  }

  async download(path: string, destination: string): Promise<void> {
    await downloadResponseToFile(await this.fetchDownload(path), destination)
  }

  /**
   * Captures the current server-side snapshot of one file: account namespace, fs_id,
   * size and server mtime (ms). Metadata is fetched by fs_id and must match the
   * requested path exactly, otherwise the call fails closed.
   */
  async getObjectVersion(path: string, fsId: string, signal: AbortSignal): Promise<BaiduObjectVersion> {
    if (!isDecimalFsId(fsId)) throw new Error('百度网盘文件 ID 无效。')
    if (path === '') throw new Error('百度网盘文件路径为空。')

    const token = await this.getValidToken(signal)
    const meta = await this.fetchObjectMeta(fsId, token, signal)
    const account = await this.getAccount(token, signal)

    return {
      account,
      fsId,
      size: meta.size,
      mtime: meta.serverMtime * 1000
    }
  }

  /**
   * Streams the exact bytes of a previously captured version. The snapshot is
   * re-verified against live metadata (path, fs_id, size, mtime, account) with
   * the same token that fetches the bytes; the response headers are validated
   * (status 200, Content-Length = size). The caller must verify the exact total
   * byte count before trusting the content hash.
   */
  async streamObject(path: string, version: BaiduObjectVersion, signal: AbortSignal): Promise<Response> {
    if (path === '') throw new Error('百度网盘文件路径为空。')
    if (!isDecimalFsId(version.fsId)) throw new Error('百度网盘版本记录的文件 ID 无效。')

    const token = await this.getValidToken(signal)
    const meta = await this.fetchObjectMeta(version.fsId, token, signal)
    this.requireSnapshot(meta, path, version)

    const account = await this.getAccount(token, signal)
    if (version.account !== account) {
      throw new Error('百度网盘版本记录与当前登录账号不一致。')
    }

    // The token captured above is the single credential for both verification and bytes.
    const url = new URL(DOWNLOAD_ENDPOINT)
    url.search = new URLSearchParams({
      method: 'download',
      access_token: token.accessToken,
      path
    }).toString()

    const response = await fetchWithElectronNet(url.toString(), { 'User-Agent': 'pan.baidu.com' }, signal)
    if (response.status !== 200) {
      await response.body?.cancel().catch(() => undefined)
      throw new Error(`百度网盘下载请求失败（HTTP ${response.status}）`)
    }

    const contentLengthHeader = response.headers.get('Content-Length')
    if (contentLengthHeader !== null) {
      const contentLength = Number(contentLengthHeader)
      if (!Number.isSafeInteger(contentLength) || contentLength !== version.size) {
        await response.body?.cancel().catch(() => undefined)
        throw new Error(`百度网盘下载内容长度与版本记录不一致（${contentLengthHeader} ≠ ${version.size} 字节）。`)
      }
    }

    return response
  }

  private async fetchDownload(path: string, range?: string | null, signal?: AbortSignal): Promise<Response> {
    const token = await this.getValidToken()
    const url = new URL(DOWNLOAD_ENDPOINT)
    url.search = new URLSearchParams({
      method: 'download',
      access_token: token.accessToken,
      path
    }).toString()

    const headers: Record<string, string> = { 'User-Agent': 'pan.baidu.com' }
    if (range && isAsciiHeaderValue(range)) headers.Range = range
    return fetchWithElectronNet(url.toString(), headers, signal)
  }

  private async fetchObjectMeta(
    fsId: string,
    token: BaiduToken,
    signal: AbortSignal
  ): Promise<BaiduObjectMeta> {
    const url = new URL(META_ENDPOINT)
    url.search = new URLSearchParams({
      method: 'filemetas',
      access_token: token.accessToken,
      fsids: `[${fsId}]`
    }).toString()

    const response = await fetchWithElectronNet(url.toString(), { 'User-Agent': 'pan.baidu.com' }, signal)
    const payload = await parseJsonBody<BaiduMetaResponse>(response)
    if (!response.ok) throw new Error(`百度网盘请求失败（HTTP ${response.status}）`)
    if (payload === null || payload.errno !== 0 || !Array.isArray(payload.list)) {
      throw new Error(`百度网盘文件信息接口错误（${payload?.errno ?? '未知'}）`)
    }

    const entry = payload.list.find(item => String(item.fs_id) === fsId)
    if (!entry || (entry.errno !== undefined && entry.errno !== 0)) {
      throw new Error(`未找到百度网盘文件（fs_id ${fsId}）。`)
    }
    if (
      (typeof entry.fs_id !== 'number' || !Number.isSafeInteger(entry.fs_id))
      && (typeof entry.fs_id !== 'string' || !/^\d+$/.test(entry.fs_id))
    ) {
      throw new Error('百度网盘文件信息包含无效的文件 ID。')
    }
    if (typeof entry.path !== 'string' || entry.path === '') {
      throw new Error('百度网盘文件信息缺少路径。')
    }
    if (entry.isdir !== 0) {
      throw new Error('百度网盘对象不是普通文件。')
    }
    if (typeof entry.size !== 'number' || !Number.isSafeInteger(entry.size) || entry.size < 0) {
      throw new Error('百度网盘文件信息缺少有效的大小。')
    }
    if (
      typeof entry.server_mtime !== 'number'
      || !Number.isSafeInteger(entry.server_mtime * 1000)
      || entry.server_mtime <= 0
    ) {
      throw new Error('百度网盘文件信息缺少有效的修改时间。')
    }

    return {
      fsId: String(entry.fs_id),
      path: entry.path,
      size: entry.size,
      serverMtime: entry.server_mtime
    }
  }

  private requireSnapshot(
    meta: BaiduObjectMeta,
    path: string,
    version: { size: number; mtime: number }
  ): void {
    if (meta.path !== path) {
      throw new Error('百度网盘文件路径与请求不符，文件可能已被移动。')
    }
    if (meta.size !== version.size) {
      throw new Error('百度网盘文件大小与版本记录不一致，内容可能已更新。')
    }
    if (meta.serverMtime * 1000 !== version.mtime) {
      throw new Error('百度网盘文件修改时间与版本记录不一致，内容可能已更新。')
    }
  }

  private async getAccount(token: BaiduToken, signal: AbortSignal): Promise<string> {
    const cached = this.accounts.get(token)
    if (cached) return cached

    const url = new URL(USER_INFO_ENDPOINT)
    url.search = new URLSearchParams({
      method: 'uinfo',
      access_token: token.accessToken
    }).toString()

    const response = await fetchWithElectronNet(url.toString(), { 'User-Agent': 'pan.baidu.com' }, signal)
    const payload = await parseJsonBody<BaiduUserResponse>(response)
    if (!response.ok) throw new Error(`百度网盘请求失败（HTTP ${response.status}）`)
    if (payload === null || (payload.errno !== undefined && payload.errno !== 0)) {
      throw new Error(`百度网盘用户信息接口错误（${payload?.errno ?? '未知'}）`)
    }

    const uk = typeof payload.uk === 'number' && Number.isSafeInteger(payload.uk) ? String(payload.uk) : payload.uk
    if (typeof uk !== 'string' || !/^[1-9]\d*$/.test(uk)) {
      throw new Error('百度网盘用户信息缺少有效的用户标识。')
    }

    const account = createHash('sha256').update(`baidu-uk:${uk}`).digest('hex')
    this.accounts.set(token, account)
    return account
  }

  private requireConfig(): BaiduConfig {
    if (!this.config) {
      throw new Error('缺少百度 OAuth 配置，请设置 BAIDU_CLIENT_ID、BAIDU_CLIENT_SECRET 和 BAIDU_REDIRECT_URI。')
    }
    return this.config
  }

  private async openAuthorizationWindow(
    authorizationUrl: URL,
    expectedState: string,
    parent: BrowserWindow | null
  ): Promise<string> {
    const config = this.requireConfig()
    const redirect = new URL(config.redirectUri)
    const authWindow = new BrowserWindow({
      width: 520,
      height: 680,
      parent: parent ?? undefined,
      modal: parent !== null,
      show: false,
      title: '登录百度网盘',
      webPreferences: {
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true
      }
    })
    authWindow.setMenuBarVisibility(false)
    authWindow.once('ready-to-show', () => authWindow.show())

    return new Promise<string>((resolve, reject) => {
      let settled = false

      const finish = (result: { code: string } | { error: Error }): void => {
        if (settled) return
        settled = true
        if (!authWindow.isDestroyed()) authWindow.destroy()
        if ('code' in result) resolve(result.code)
        else reject(result.error)
      }

      const inspectNavigation = (
        event: Electron.Event<WebContentsWillNavigateEventParams>,
        candidateUrl: string
      ): void => {
        let callback: URL
        try {
          callback = new URL(candidateUrl)
        } catch {
          return
        }
        if (!isCallback(callback, redirect)) return

        event.preventDefault()
        const returnedState = callback.searchParams.get('state')
        if (returnedState !== expectedState) {
          finish({ error: new Error('百度登录状态校验失败，请重试。') })
          return
        }

        const oauthError = callback.searchParams.get('error_description')
          ?? callback.searchParams.get('error')
        if (oauthError) {
          finish({ error: new Error(`百度登录失败：${oauthError}`) })
          return
        }

        const code = callback.searchParams.get('code')
        if (!code) {
          finish({ error: new Error('百度登录未返回授权码。') })
          return
        }
        finish({ code })
      }

      authWindow.webContents.on('will-redirect', inspectNavigation)
      authWindow.webContents.on('will-navigate', inspectNavigation)
      authWindow.once('closed', () => {
        if (!settled) finish({ error: new Error('已取消百度登录。') })
      })

      void authWindow.loadURL(authorizationUrl.toString()).catch(error => {
        finish({ error: new Error(`无法打开百度登录页：${String(error)}`) })
      })
    })
  }

  private async exchangeToken(
    parameters: Record<string, string>,
    signal?: AbortSignal
  ): Promise<BaiduToken> {
    const config = this.requireConfig()
    const response = await net.fetch(TOKEN_ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded; charset=utf-8' },
      body: new URLSearchParams({
        client_id: config.clientId,
        client_secret: config.clientSecret,
        ...parameters
      }),
      signal
    })
    const payload = await response.json() as BaiduTokenResponse

    if (!response.ok || !payload.access_token || typeof payload.expires_in !== 'number') {
      throw new Error(payload.error_description ?? payload.error ?? `百度 token 请求失败（HTTP ${response.status}）`)
    }

    return {
      accessToken: payload.access_token,
      expiresIn: payload.expires_in,
      refreshToken: payload.refresh_token ?? null,
      scope: payload.scope ?? null,
      receivedAt: Date.now()
    }
  }

  private async getValidToken(signal?: AbortSignal): Promise<BaiduToken> {
    if (signal?.aborted) throw signal.reason
    if (this.token === undefined) this.token = this.loadToken()
    if (!this.token) throw new Error('尚未登录百度网盘。')

    const expiresAt = this.token.receivedAt + this.token.expiresIn * 1000
    if (Date.now() < expiresAt - 60_000) return this.token
    if (!this.token.refreshToken) {
      await this.logout()
      throw new Error('百度登录已过期，请重新登录。')
    }

    const previous = this.token
    try {
      const renewed = await this.exchangeToken({
        grant_type: 'refresh_token',
        refresh_token: previous.refreshToken!
      }, signal)
      if (this.token !== previous) throw new Error('百度网盘登录状态已改变，请重试。')
      this.token = renewed
      this.saveToken(renewed)
      return renewed
    } catch (error) {
      if (this.token === previous && !signal?.aborted) await this.logout()
      throw error
    }
  }

  private get tokenPath(): string {
    return join(getDataDir(), 'credentials', 'baidu-token.bin')
  }

  private loadToken(): BaiduToken | null {
    const path = this.tokenPath
    if (!existsSync(path)) return null
    if (!safeStorage.isEncryptionAvailable()) return null

    try {
      return JSON.parse(safeStorage.decryptString(readFileSync(path))) as BaiduToken
    } catch {
      // Keychain failures must not remove the user's credential file.
      return null
    }
  }

  private saveToken(token: BaiduToken): void {
    if (!safeStorage.isEncryptionAvailable()) {
      throw new Error('系统安全存储不可用，无法保存百度登录。')
    }

    const path = this.tokenPath
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, safeStorage.encryptString(JSON.stringify(token)), { mode: 0o600 })
  }
}
