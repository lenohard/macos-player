import { open, type FileHandle } from 'node:fs/promises'

/** Some local files have an MP3 suffix and even ID3 tags on a FLAC or M4A payload.
 * Read only the two headers. Never let a media probe auto-open playlists or references. */
export async function inspectPayload(file: FileHandle): Promise<{ format: 'flac' | 'mov'; offset: number } | null> {
  const head = Buffer.alloc(12)
  if ((await file.read(head, 0, 12, 0)).bytesRead !== 12) return null
  let offset = 0
  if (head.toString('latin1', 0, 3) === 'ID3' && head.subarray(6, 10).every(x => x < 128)) {
    offset = 10 + head.subarray(6, 10).reduce((v, x) => v * 128 + x, 0)
    if (offset > 32 * 1024 * 1024 || (await file.read(head, 0, 12, offset)).bytesRead !== 12) return null
  }
  if (head.toString('latin1', 0, 4) === 'fLaC') return { format: 'flac', offset }
  if (head.toString('latin1', 4, 8) === 'ftyp') return { format: 'mov', offset }
  return null
}

export async function probePayload(path: string, format: string): Promise<{ format: string; skip: number }> {
  if (format !== 'mp3') return { format, skip: 0 }
  const file = await open(path, 'r')
  try {
    const data = await inspectPayload(file)
    return { format: data?.format ?? format, skip: data?.format === 'mov' ? data.offset : 0 }
  } finally { await file.close() }
}
