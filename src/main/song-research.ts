import type { SongReference, SongResearch } from '../shared/ipc'
import { referenceUrl, researchFields, researchText } from '../shared/song-research'
import { trustedCoverUrl } from '../shared/cover-url'

type Identity = { title: string; artist?: string | null; album?: string | null; durationSec?: number | null }
type CatalogMatch = Identity & { url: string; coverUrl?: string; release?: string; genre?: string }
type LyricPolicy = 'hidden' | 'instrumental' | 'search'

const fold = (s?: string | null): string => (s ?? '').normalize('NFKD').toLowerCase()
  .replace(/[\p{M}ʻʼ]/gu, '').replace(/[^\p{L}\p{N}]/gu, '')
const stripQuotes = (s: string): string => s.replace(/['’ʻʼ]/g, '')
const record = (x: unknown): Record<string, unknown> =>
  x && typeof x === 'object' && !Array.isArray(x) ? x as Record<string, unknown> : {}
const UA = 'Corner/1.0 (music metadata; https://github.com/lenohard/macos-player)'

async function readLimit(response: Response, limit: number, head = false): Promise<string> {
  if (!response.body) return ''
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let text = ''
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) return text + decoder.decode()
      if (!head && value.length > limit) return ''
      text += decoder.decode(value.subarray(0, limit), { stream: true })
      limit -= value.length
      if (head && (limit <= 0 || /<\/head>|<body\b/i.test(text))) return text.split(/<\/head>|<body\b/i)[0]
    }
  } finally { await reader.cancel().catch(() => {}) }
}

/** A real catalog search, independent of the text the model emits. Only use public
 * title/artist, and require enough information to tell recordings apart. */
export async function searchCatalog(query: Identity, signal: AbortSignal): Promise<CatalogMatch | undefined> {
  const title = researchText(query.title, 220)
  const artist = researchText(query.artist, 160)
  if (!title || !artist || !fold(title) || !fold(artist) || /[\\/@\r\n]/.test(title + artist)) return
  const url = new URL('https://itunes.apple.com/search')
  url.search = new URLSearchParams({ term: stripQuotes(title + ' ' + artist), entity: 'song', media: 'music',
    country: 'US', limit: '25' }).toString()
  try {
    const response = await fetch(url, { redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(5500)]),
      headers: { Accept: 'application/json', 'User-Agent': UA } })
    if (!response.ok) { await response.body?.cancel(); return }
    const data = JSON.parse(await readLimit(response, 512 * 1024))
    if (!Array.isArray(data.results)) return
    const matches: CatalogMatch[] = []
    for (const r of data.results.slice(0, 25)) {
      const name = researchText(r?.trackName, 220)
      const singer = researchText(r?.artistName)
      const album = researchText(r?.collectionName, 220)
      const link = referenceUrl(r?.trackViewUrl)
      if (!name || !singer || !album || !link || new URL(link).hostname !== 'music.apple.com' ||
          fold(name) !== fold(title) || fold(singer) !== fold(artist)) continue
      const page = new URL(link)
      if (!page.searchParams.has('i') && !page.pathname.includes('/song/') || matches.some(m => m.url === link)) continue
      const duration = Number(r.trackTimeMillis) / 1000
      if (!Number.isFinite(duration) || duration <= 0 ||
          (query.durationSec && Math.abs(duration - query.durationSec) > 4)) continue
      const cover = trustedCoverUrl(r.artworkUrl100)?.replace('/100x100bb.', '/600x600bb.')
      matches.push({ title: name, artist: singer, album, durationSec: duration, url: link, coverUrl: cover,
        genre: researchText(r.primaryGenreName, 80), release: /^\d{4}-\d\d-\d\dT/.test(r.releaseDate) ? r.releaseDate.slice(0, 10) : undefined })
    }
    const exact = matches.filter(item => fold(query.album) === fold(item.album))
    if (exact.length === 1) return exact[0]
    if (!query.album && matches.length === 1 && query.durationSec) return matches[0]
  } catch { /* The other search sources may still provide evidence. */ }
  return
}

/** Record only successful tool *results*, never tool plans, model JSON or assertions. */
export class SearchEvidence {
  readonly urls = new Map<string, string>()
  private collect(raw: unknown, title?: unknown): void {
    if (typeof raw !== 'string' || this.urls.size >= 100) return
    for (const url of raw.slice(0, 64000).match(/https:\/\/[^\s<>"\x60\]]+/gi) ?? []) {
      const clean = url.replace(/[.,;，。]+$/, '')
      const value = referenceUrl(clean.endsWith(')') && !clean.includes('(') ? clean.slice(0, -1) : clean)
      if (value) this.urls.set(value, researchText(title, 220) ?? this.urls.get(value) ?? '')
    }
  }

  observe(type: string, event: Record<string, unknown>): void {
    if (type === 'tool_execution_end' && (event.toolName ?? event.name) === 'web_search' && !event.isError) {
      const result = record(event.result)
      if (result.isError || record(result.details).error) return
      if (Array.isArray(result.content)) for (const block of result.content) this.collect(record(block).text)
      for (const value of [result.sources, record(result.details).sources]) {
        if (Array.isArray(value)) for (const source of value) this.collect(record(source).url, record(source).title)
      }
    }
    if (type !== 'response.output_item.done' && type !== 'web_search_call') return
    const item = type === 'response.output_item.done' ? record(event.item) : event
    if (item.type === 'web_search_call' && item.status === 'completed') {
      const sources = record(item.action).sources
      if (Array.isArray(sources)) for (const source of sources) this.collect(record(source).url, record(source).title)
    }
  }
}

function unescapeTitle(s: string): string {
  return s.replace(/&#(?:x([0-9a-f]+)|(\d+));/gi, (_, hex: string, dec: string) => {
    const cp = hex ? parseInt(hex, 16) : Number(dec)
    return cp > 0 && cp < 0x110000 ? String.fromCodePoint(cp) : ''
  }).replace(/&(amp|apos|quot|nbsp|rsquo|lsquo);/gi, ' ').replace(/\s+/g, ' ').trim()
}

const workArchives = new Set(['www.huapala.org', 'huapala.org', 'eddiekamaesongbook.org'])
const lyricHosts = new Set([...workArchives, 'genius.com', 'www.musixmatch.com', 'lyricstranslate.com',
  'www.lyricstranslate.com', 'www.shazam.com', 'www.kkbox.com', 'music.163.com', 'y.qq.com'])
const songPages = /\/(?:song|track|recording|songDetail)(?:\/|$)/i

function relatedPage(url: string, label: string, identity: Identity, topic: SongReference['topic']): boolean {
  const page = new URL(url)
  const name = fold(label)
  const title = fold(identity.title)
  const artist = fold(identity.artist)
  const album = fold(identity.album)
  if (!name || /notfound|accessdenied|justamoment|pageunavailable/.test(name)) return false
  const titleHit = !!title && name.includes(title)
  const artistHit = !!artist && name.includes(artist)
  if (topic === 'background') return titleHit || artistHit || album.length >= 3 && name.includes(album)
  if (topic === 'recording') {
    const specific = songPages.test(page.pathname) || page.hostname === 'music.apple.com' && page.searchParams.has('i')
    return specific && titleHit && artistHit && title !== artist
  }
  // Work archives index songs independently of performers. A provider page
  // about a particular rendition must also identify the requested artist.
  return titleHit && (workArchives.has(page.hostname) || artistHit)
}

/** Hosted search can be opaque to pi-web. Independently check public HTML
 * titles, without following redirects or requesting media or lyric exports. */
async function pageTitle(url: string, identity: Identity, topic: SongReference['topic'],
  signal: AbortSignal): Promise<string | undefined> {
  try {
    const response = await fetch(url, { redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(5300)]),
      headers: { 'User-Agent': UA, Accept: 'text/html' } })
    if (!response.ok || !/^text\/html\b/i.test(response.headers.get('content-type') ?? '')) {
      await response.body?.cancel()
      return
    }
    const head = await readLimit(response, 96000, true)
    const label = unescapeTitle(head.match(/<title(?:\s[^>]*)?>([^<>]{1,700})<\/title\s*>/i)?.[1] ?? '')
    if (relatedPage(url, label, identity, topic)) return researchText(label, 220)
  } catch { return }
}

export async function checkResearch(raw: unknown, identity: Identity, match: CatalogMatch | undefined,
  trace: SearchEvidence, policy: LyricPolicy, signal: AbortSignal): Promise<SongResearch | undefined> {
  const model = record(raw)
  const sources: SongReference[] = []
  const catalog = match && fold(match.title) === fold(identity.title) && fold(match.artist) === fold(identity.artist)
    && (!identity.album || fold(match.album) === fold(identity.album)) ? match : undefined
  if (match && !catalog) return // Never attach a different release to an exact directory match.
  if (catalog) sources.push({ title: 'Apple Music · ' + catalog.album, topic: 'recording', via: 'catalog', url: catalog.url })
  const pending = new Map<string, SongReference['topic']>()
  for (const value of (Array.isArray(model.sources) ? model.sources.slice(0, 16) : [])) {
    const url = referenceUrl(value?.url)
    if (!url || url === catalog?.url || pending.has(url)) continue
    const topic = value.topic === 'lyrics' || value.topic === 'translation' || value.topic === 'recording'
      ? value.topic : 'background'
    if ((topic === 'lyrics' || topic === 'translation') &&
        (policy !== 'search' || !lyricHosts.has(new URL(url).hostname))) continue
    pending.set(url, topic)
    if (pending.size === 6) break
  }
  const verified = await Promise.all([...pending].map(async ([url, topic]): Promise<SongReference | null> => {
    const label = trace.urls.get(url)
    if (label && relatedPage(url, label, identity, topic)) return { url, title: label, topic, via: 'search' }
    const title = await pageTitle(url, identity, topic, signal)
    if (!title) return null
    return { url, title, topic, via: trace.urls.has(url) ? 'search' : 'page' }
  }))
  for (const item of verified) if (item) sources.push(item)
  if (!sources.some(item => item.topic === 'recording')) return
  const fields = researchFields(model)
  return { ...fields, released: fields.released ?? catalog?.release, genre: fields.genre ?? catalog?.genre, sources,
    lyricSearch: policy !== 'search' ? policy :
      sources.some(item => item.topic === 'lyrics' || item.topic === 'translation') ? 'linked' : 'unconfirmed' }
}
