import { useState } from 'react'
import { isLibraryCover, trustedCoverUrl } from '@shared/cover-url'

interface CoverImageProps {
  src?: string | null
  className: string
  fallbackClassName?: string
  alt?: string
  loading?: 'lazy' | 'eager'
}

export default function CoverImage({ src, className, fallbackClassName, alt = '', loading }: CoverImageProps) {
  const [failedSrc, setFailedSrc] = useState<string | null>(null)
  const trustedSrc = isLibraryCover(src) ? src : trustedCoverUrl(src)
  if (!trustedSrc || failedSrc === trustedSrc) {
    return <span className={fallbackClassName ? `${className} ${fallbackClassName}` : className} aria-hidden="true">♪</span>
  }
  return <img className={className} src={trustedSrc} alt={alt} loading={loading} referrerPolicy="no-referrer"
    onError={() => setFailedSrc(trustedSrc)} />
}
