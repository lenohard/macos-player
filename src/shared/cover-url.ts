// Covers are loaded directly by the renderer, never fetched by the main process.
const COVER_ORIGINS = [
  'coverartarchive.org', 'archive.org', '*.archive.org', '*.mzstatic.com', 'upload.wikimedia.org'
]

export const COVER_IMAGE_CSP = COVER_ORIGINS.map(host => `https://${host}`).join(' ')

export function trustedCoverUrl(value: unknown): string | null {
  if (typeof value !== 'string' || !value.trim() || value.length > 2000 || /[\u0000-\u0020\u007f\\]/.test(value.trim())) {
    return null
  }
  try {
    const url = new URL(value.trim())
    if (url.protocol !== 'https:' || url.username || url.password || url.port ||
        !COVER_ORIGINS.some(host => host.startsWith('*.') ? url.hostname.endsWith(host.slice(1)) : url.hostname === host)) {
      return null
    }
    return url.href.length <= 2000 ? url.href : null
  } catch {
    return null
  }
}
