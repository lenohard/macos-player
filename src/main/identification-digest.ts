import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, open } from 'node:fs/promises'
import type { Stats } from 'node:fs'

export const MAX_SHARED_AUDIO_BYTES = 256 * 1024 * 1024

function same(a: Stats, b: Stats): boolean {
  return a.dev === b.dev && a.ino === b.ino && a.size === b.size &&
    a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs
}

export async function digestBytes(chunks: AsyncIterable<Uint8Array>, size: number): Promise<string | null> {
  if (!Number.isSafeInteger(size) || size <= 0 || size > MAX_SHARED_AUDIO_BYTES) return null
  const hash = createHash('sha256')
  let read = 0
  for await (const chunk of chunks) {
    read += chunk.byteLength
    if (read > size) return null
    hash.update(chunk)
  }
  return read === size ? hash.digest('hex') : null
}

/** Reject replaced/modified files, symlinks and partial reads. */
export async function digestLocalAudio(path: string): Promise<string | null> {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const before = await file.stat()
    if (!before.isFile() || !before.size || before.size > MAX_SHARED_AUDIO_BYTES) return null
    const digest = await digestBytes(file.createReadStream({ autoClose: false }), before.size)
    const after = await lstat(path)
    return after.isFile() && same(before, after) && same(before, await file.stat()) ? digest : null
  } finally {
    await file.close()
  }
}
