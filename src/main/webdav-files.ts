import { DOMParser } from '@xmldom/xmldom'
import { createHash } from 'node:crypto'
import type { CloudDeleteFile, CloudEntry } from '../shared/ipc'
import { safeAudioPath, type DeleteOutcome } from './cloud-delete'

/** Cloud paths are decoded exactly once, segment by segment. Never treat a filename as a URL. */
export function davUrl(base: string, path: string): string {
  const url = new URL(base)
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash ||
    !path.startsWith('/') || path.includes('\\') || path.split('/').some(s => s === '.' || s === '..')) {
    throw new Error('无效的 WebDAV 地址或路径。')
  }
  url.pathname = url.pathname.replace(/\/+$/, '') + path.split('/').map(encodeURIComponent).join('/')
  return url.href
}

function hrefPath(base: string, href: string): string | null {
  try {
    const root = new URL(davUrl(base, '/'))
    const item = new URL(href, root)
    if (root.origin !== item.origin || item.username || item.password || item.search || item.hash ||
      /%2f|%5c/i.test(item.pathname)) return null
    const prefix = decodeURIComponent(root.pathname)
    const path = decodeURIComponent(item.pathname)
    if (path === prefix.slice(0, -1)) return '/'
    if (!path.startsWith(prefix)) return null
    return '/' + path.slice(prefix.length)
  } catch { return null }
}

function children(node: Element, name: string): Element[] {
  return Array.from(node.childNodes).filter((n): n is Element => n.nodeType === 1)
    .filter(n => n.namespaceURI === 'DAV:' && n.localName === name)
}

/** Read successful DAV properties only. A failed or missing resource type cannot prove a file. */
export function davEntries(base: string, xml: string, username = ''): CloudEntry[] {
  function invalid(): never { throw new Error('无法解析 WebDAV 文件信息，请检查目录和访问权限。') }
  if (/<!DOCTYPE|<!ENTITY/i.test(xml)) invalid()
  const doc = new DOMParser({ errorHandler: invalid }).parseFromString(xml, 'application/xml')
  const root = doc.documentElement
  if (root?.namespaceURI !== 'DAV:' || root.localName !== 'multistatus') invalid()
  const entries: CloudEntry[] = []
  const responses = children(root, 'response')
  // Never feed an incomplete listing to a sync that would retire all unseen tracks.
  if (!responses.length) invalid()
  const endpoint = davUrl(base, '/')
  for (const response of responses) {
    const hrefs = children(response, 'href')
    if (hrefs.length !== 1 || !hrefs[0].textContent?.trim()) invalid()
    const raw = hrefPath(base, hrefs[0].textContent.trim())
    if (!raw) invalid()
    const props = children(response, 'propstat')
      .filter(group => /^HTTP\/\d(?:\.\d)? 200\b/i.test(children(group, 'status')[0]?.textContent?.trim() ?? ''))
      .flatMap(group => children(group, 'prop'))
    const property = (name: string) => {
      const nodes = props.flatMap(prop => children(prop, name))
      return nodes.length === 1 ? nodes[0] : undefined
    }
    const type = property('resourcetype')
    if (!type) invalid()
    const isDirectory = raw.endsWith('/') || children(type, 'collection').length > 0
    // Unknown resource types (redirect references, etc.) must not be treated as audio.
    if (!isDirectory && Array.from(type.childNodes).some(n => n.nodeType === 1 || n.textContent?.trim())) invalid()
    const path = raw.replace(/\/+$/, '') || '/'
    const length = property('getcontentlength')?.textContent?.trim() ?? ''
    const measured = /^\d+$/.test(length) && Number.isSafeInteger(Number(length))
    const size = measured ? Number(length) : 0
    const modifiedAt = Date.parse(property('getlastmodified')?.textContent?.trim() || '') || 0
    const etag = property('getetag')?.textContent?.trim()
    // WebDAV has no Baidu-style file ID. Bind the existing remote_id column to this
    // account, root URL, decoded path and version, without storing credentials.
    const id = 'dav-v1-' + createHash('sha256').update(JSON.stringify([endpoint, username, path, etag])).digest('hex')
    entries.push({ id, path, name: path.split('/').pop()!, isDirectory, size,
      modifiedAt: measured || isDirectory ? modifiedAt : 0, ...(etag ? { etag } : {}) })
  }
  return entries
}

type Send = (url: string, init: RequestInit) => Promise<Response>

export async function deleteDavFile(file: CloudDeleteFile, base: string, auth: Headers, send: Send, username = ''): Promise<DeleteOutcome> {
  const changed: DeleteOutcome = { status: 'failed', message: '文件已变化、是目录或无法核实，请刷新后重试。' }
  const unknown: DeleteOutcome = { status: 'unknown', message: 'WebDAV 未确认删除结果，请刷新目录核对。' }
  if (file.sourceId !== 'quark' || !safeAudioPath(file.path)) return changed
  let url: string
  const options: RequestInit = { redirect: 'error', credentials: 'omit', cache: 'no-store' }
  const condition = new Headers(auth)
  try {
    url = davUrl(base, file.path)
    const props = new Headers(auth)
    props.set('Depth', '0')
    const response = await send(url, { ...options, method: 'PROPFIND', headers: props, signal: AbortSignal.timeout(15_000) })
    if (response.status !== 207) return { status: 'failed', message: '无法核实 WebDAV 文件（HTTP ' + response.status + '）。' }
    const xml = await response.text()
    if (xml.length > 512_000) return changed
    const entries = davEntries(base, xml, username)
    const item = entries[0]
    if (entries.length !== 1 || item.isDirectory || item.id !== file.remoteId || item.path !== file.path || item.size !== file.size ||
        !item.modifiedAt || item.modifiedAt !== file.modifiedAt || (file.etag && item.etag !== file.etag)) return changed
    if (item.etag && /^"[\x21\x23-\x7e]*"$/.test(item.etag)) condition.set('If-Match', item.etag)
    else condition.set('If-Unmodified-Since', new Date(item.modifiedAt).toUTCString())
  } catch { return changed }

  try {
    const response = await send(url, { ...options, method: 'DELETE', headers: condition, signal: AbortSignal.timeout(25_000) })
    void response.body?.cancel().catch(() => {})
    if (response.status === 200 || response.status === 204) return { status: 'deleted' }
    if (response.status === 412 || response.status === 404) return changed
    if (response.status >= 400 && response.status < 500) {
      return { status: 'failed', message: 'WebDAV 拒绝删除（HTTP ' + response.status + '），请检查权限。' }
    }
    return unknown
  } catch { return unknown }
}
