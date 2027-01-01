import type { SongReference, SongResearch } from './ipc'

// Only public, human-readable music pages. Never open arbitrary model-provided URLs,
// search redirects, streaming endpoints, local hosts, or signed downloads.
const PAGES: Record<string, RegExp> = {
  'music.apple.com': /^\/(?:[a-z]{2}\/)?(?:album|song|artist)\/(?:[^/]+\/)?\d+\/?$/i,
  'musicbrainz.org': /^\/(?:recording|work|release|release-group|artist)\/[a-f\d-]{36}\/?$/i,
  'open.spotify.com': /^\/(?:intl-\w+\/)?(?:album|artist|track)\/[a-z\d]+\/?$/i,
  'www.deezer.com': /^\/(?:[a-z]{2}\/)?(?:album|artist|track)\/\d+\/?$/i,
  'www.discogs.com': /^\/(?:[a-z]{2}\/)?(?:release|master|artist)\/\d+/i,
  'www.shazam.com': /^\/(?:[a-z-]+\/)?(?:song|track)\/\d+/i,
  'www.allmusic.com': /^\/(?:album|song|artist|composition)\/[^/]+/i,
  'www.songfacts.com': /^\/facts\/[^/]+\/[^/]+/i,
  'genius.com': /^\/[^/]+-(?:lyrics|annotated)\/?$/i,
  'www.musixmatch.com': /^\/(?:[a-z-]+\/)?lyrics\/[^/]+\/[^/]+/i,
  'www.lyricstranslate.com': /^\/[a-z]{2}\/[^/]+\.html$/i,
  'lyricstranslate.com': /^\/[a-z]{2}\/[^/]+\.html$/i,
  'eddiekamaesongbook.org': /^\/songs\/[a-z0-9-]+\/?$/i,
  'huapala.org': /^\/[^/]+\/[^/]+\.html?$/i,
  'www.huapala.org': /^\/[^/]+\/[^/]+\.html?$/i,
  'www.kkbox.com': /^\/[a-z]+\/[a-z-]+\/(?:song|album)\/[^/]+/i,
  'y.qq.com': /^\/n\/(?:ryqq|yqq)\/(?:songDetail|albumDetail|song|album)\/[a-z\d.]+\/?$/i,
  'music.163.com': /^\/(?:song|album)\/?$/i
}

export function referenceUrl(raw: unknown): string | null {
  if (typeof raw !== 'string' || !/^https:\/\//i.test(raw) || raw.length > 1024 || /[\x00-\x20\x7f\\]/.test(raw)) return null
  try {
    const u = new URL(raw)
    if (u.protocol !== 'https:' || u.username || u.password || u.port) return null
    const wiki = /^[a-z-]{2,12}\.wikipedia\.org$/.test(u.hostname) && /^\/wiki\/[^:]+$/.test(u.pathname)
    if (!wiki && !(Object.hasOwn(PAGES, u.hostname) && PAGES[u.hostname].test(u.pathname))) return null
    const decoded = decodeURIComponent(u.pathname)
    if (/[\x00-\x1f\\]|[:?&#=]|\/\/|%[\da-f]{2}|\/(?:Users|Volumes|home|tmp)\/|\.(?:mp3|flac|m4a|m3u8?|mp4|lrc|zip|exe|dmg)(?:\/|$)/i.test(decoded)) return null
    const param = u.hostname === 'music.apple.com' ? 'i' : u.hostname === 'music.163.com' ? 'id' : null
    const id = param && u.searchParams.get(param)
    u.search = ''
    u.hash = ''
    if (param && id && /^\d{1,20}$/.test(id)) u.searchParams.set(param, id)
    if (u.hostname === 'music.163.com' && !u.search) return null
    return u.href
  } catch { return null }
}

export function researchText(raw: unknown, limit = 160): string | undefined {
  if (typeof raw !== 'string' || raw.length > limit ||
    /[\x00-\x08\x0b\x0c\x0e-\x1f]|(?:https?|file):\/\/|\/(?:Users|Volumes|home|tmp)\/|[a-z]:\\|(?:access_token|refresh_token|bduss|api_key)\s*[:=]|Bearer\s+\S+/i.test(raw)) return
  return raw.trim() || undefined
}

export function researchFields(input: Record<string, unknown>): Omit<SongResearch, 'sources' | 'lyricSearch'> {
  const fields = {
    released: researchText(input.released, 64), label: researchText(input.label),
    genre: researchText(input.genre), language: researchText(input.language, 80),
    composer: researchText(input.composer, 300), lyricist: researchText(input.lyricist, 300),
    arranger: researchText(input.arranger, 300), version: researchText(input.version, 1200),
    meaning: researchText(input.meaning, 1200)
  }
  return Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined))
}

/** Parse a persisted or synchronized result. Model output goes through verification in main first. */
export function readResearch(value: unknown): SongResearch | undefined {
  if (!value || typeof value !== 'object') return
  const input = value as Record<string, unknown>
  if (!Array.isArray(input.sources)) return
  const sources: SongReference[] = []
  for (const item of input.sources.slice(0, 8)) {
    const url = referenceUrl(item?.url)
    if (!url || sources.some(s => s.url === url) ||
        !['recording', 'background', 'lyrics', 'translation'].includes(item.topic) ||
        !['catalog', 'search', 'page'].includes(item.via)) continue
    if ((input.lyricSearch === 'instrumental' || input.lyricSearch === 'hidden') &&
        (item.topic === 'lyrics' || item.topic === 'translation')) continue
    sources.push({ title: researchText(item.title, 220) ?? new URL(url).hostname, url, topic: item.topic, via: item.via })
  }
  if (!sources.length) return
  const lyricSearch = input.lyricSearch === 'instrumental' || input.lyricSearch === 'hidden' ? input.lyricSearch
    : sources.some(item => item.topic === 'lyrics' || item.topic === 'translation') ? 'linked' : 'unconfirmed'
  return { ...researchFields(input), sources, lyricSearch }
}

export function isLyricSource(item: SongReference): boolean {
  return item.topic === 'lyrics' || item.topic === 'translation'
}

/** A current preference may hide references in an older result without modifying the snapshot. */
export function visibleResearch(research: SongResearch | undefined, manual?: string | null,
  kind?: string): SongResearch | undefined {
  if (!research || manual !== '' && kind !== 'instrumental') return research
  return { ...research, lyricSearch: manual === '' ? 'hidden' : 'instrumental',
    sources: research.sources.filter(item => !isLyricSource(item)) }
}
