import { constants } from 'node:fs'
import { open } from 'node:fs/promises'

export function validImage(bytes: Buffer): boolean {
  return bytes.length > 3 && bytes.length <= 800000 && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255
}

/** Web and Desktop only serve bounded, re-encoded JPEG files from their own caches. */
export async function readCachedCover(path: string): Promise<Buffer | null> {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(() => null)
  if (!file) return null
  try {
    const stat = await file.stat()
    if (!stat.isFile() || stat.size > 800000 || stat.size < 4) return null
    const image = Buffer.alloc(stat.size)
    const { bytesRead } = await file.read(image, 0, image.length, 0)
    return bytesRead === image.length && validImage(image) ? image : null
  } catch { return null } finally { await file.close() }
}
