import { createHash } from 'node:crypto'
import { constants, type Stats } from 'node:fs'
import { lstat, open, readdir, realpath } from 'node:fs/promises'
import { extname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { setImmediate as yieldToEventLoop } from 'node:timers/promises'
import { canPlayWma } from './wma-playback'
import type { LibraryService, ScannedLocalFile } from './library'
import type { LocalLibraryScanTrack } from '../shared/ipc'

const AUDIO_EXTENSIONS = new Set(['.aac', '.flac', '.m4a', '.mp3', '.ogg', '.opus', '.wav'])
const DIRECTORY_BATCH_SIZE = 50
const UPSERT_BATCH_SIZE = 200

export interface LocalLibraryScanIssue {
  path: string
  operation: 'scan' | 'upsert'
  message: string
}

export interface LocalLibraryScanResult {
  rootPath: string
  directoriesScanned: number
  audioFilesFound: number
  /**
   * 本批送入 upsert 的文件数（含未变化的重复发现、以及因删除中/不可恢复而跳过的墓碑行），
   * 不是变化数；新增与恢复看 addedTracks / restoredTracks。
   */
  tracksUpserted: number
  skippedSymlinks: number
  /** 本次新索引的曲目（未变化的重新发现不计入）。 */
  addedTracks: LocalLibraryScanTrack[]
  /** 本次从墓碑行恢复的曲目；语义上属于「更新」，单独列出。 */
  restoredTracks: LocalLibraryScanTrack[]
  issues: LocalLibraryScanIssue[]
}

/** 曲目明细只保留 id/标题/艺术家：网页响应里永远不带本机路径。 */
function toScanTrack(track: { id: string; title: string; artist: string | null }): LocalLibraryScanTrack {
  return { id: track.id, title: track.title, artist: track.artist }
}

export function isAudioFile(filePath: string): boolean {
  const ext = extname(filePath).toLowerCase()
  return AUDIO_EXTENSIONS.has(ext) || (canPlayWma && ext === '.wma')
}

function isInsideRoot(rootPath: string, candidatePath: string): boolean {
  const pathFromRoot = relative(rootPath, candidatePath)
  return pathFromRoot === '' || (
    pathFromRoot !== '..' &&
    !pathFromRoot.startsWith(`..${sep}`) &&
    !isAbsolute(pathFromRoot)
  )
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** A timestamp-only change is common after restoring a backup. Compare the
 * actual bytes outside the SQLite transaction, and reject a concurrent copy. */
async function checkRestoredFile(path: string, expected: Stats): Promise<string> {
  const verify = (stat: Stats): void => {
    if (!stat.isFile() || stat.dev !== expected.dev || stat.ino !== expected.ino ||
        stat.size !== expected.size || stat.mtimeMs !== expected.mtimeMs || stat.ctimeMs !== expected.ctimeMs) {
      throw new Error('核对文件时内容已改变，稍后重新扫描。')
    }
  }
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    verify(await file.stat())
    const hash = createHash('md5')
    let bytes = 0
    for await (const chunk of file.createReadStream({ autoClose: false, end: expected.size - 1 })) {
      hash.update(chunk)
      bytes += chunk.length
    }
    if (bytes !== expected.size) throw new Error('未能完整读取文件，稍后重新扫描。')
    verify(await file.stat())
    verify(await lstat(path))
    return hash.digest('hex')
  } finally {
    await file.close()
  }
}

/**
 * Indexes existing audio files only; it never copies audio and never removes,
 * clears, or soft-deletes library rows. Missing/unreadable roots throw before
 * any upsert. Errors below the root are reported and do not stop the scan.
 *
 * Call contract: pass the LibraryService backed by the local service's own
 * database, plus its mounted music root (normally /Volumes/Mote/music).
 * Writes use 200-track transactions; a failed batch rolls back and is reported
 * without retrying individual files or discarding earlier successful batches.
 */
export async function scanLocalLibrary(
  library: LibraryService,
  musicRoot: string
): Promise<LocalLibraryScanResult> {
  if (!musicRoot.trim()) throw new Error('本地音乐目录不能为空。')

  const seen = new Set<string>()
  const requestedRoot = resolve(musicRoot)
  let rootPath: string
  try {
    const rootStat = await lstat(requestedRoot)
    if (rootStat.isSymbolicLink()) throw new Error('根目录不能是符号链接。')
    if (!rootStat.isDirectory()) throw new Error('路径不是目录。')
    rootPath = await realpath(requestedRoot)
  } catch (error) {
    throw new Error(`本地音乐目录不可用（可能未挂载）：${requestedRoot}；${messageOf(error)}`)
  }

  const result: LocalLibraryScanResult = {
    rootPath,
    directoriesScanned: 0,
    audioFilesFound: 0,
    tracksUpserted: 0,
    skippedSymlinks: 0,
    addedTracks: [],
    restoredTracks: [],
    issues: []
  }
  const queue = [rootPath]
  const versions = library.localScanVersions()
  const pendingTracks: ScannedLocalFile[] = []
  let queueIndex = 0

  const flushTracks = (): void => {
    if (pendingTracks.length === 0) return
    const batch = pendingTracks.splice(0, pendingTracks.length)
    try {
      const { added, restored } = library.upsertLocalTracksBatch(batch)
      result.tracksUpserted += batch.length
      result.addedTracks.push(...added.map(toScanTrack))
      result.restoredTracks.push(...restored.map(toScanTrack))
    } catch (error) {
      for (const { path: filePath } of batch) {
        result.issues.push({
          path: filePath,
          operation: 'upsert',
          message: `本批 ${batch.length} 首已回滚：${messageOf(error)}`
        })
      }
    }
  }

  while (queueIndex < queue.length) {
    const directory = queue[queueIndex++]
    let entries
    try {
      const directoryStat = await lstat(directory)
      if (directoryStat.isSymbolicLink()) {
        result.skippedSymlinks += 1
        continue
      }
      if (!directoryStat.isDirectory()) continue

      const realDirectory = await realpath(directory)
      if (!isInsideRoot(rootPath, realDirectory)) {
        result.issues.push({ path: directory, operation: 'scan', message: '目录实际路径超出音乐根目录，已跳过。' })
        continue
      }
      entries = await readdir(realDirectory, { withFileTypes: true })
      result.directoriesScanned += 1
    } catch (error) {
      result.issues.push({ path: directory, operation: 'scan', message: messageOf(error) })
      continue
    }

    for (let start = 0; start < entries.length; start += DIRECTORY_BATCH_SIZE) {
      const batch = entries.slice(start, start + DIRECTORY_BATCH_SIZE)
      for (const entry of batch) {
        const entryPath = join(directory, entry.name)
        if (entry.isSymbolicLink()) {
          result.skippedSymlinks += 1
          continue
        }
        if (entry.isDirectory()) {
          queue.push(entryPath)
          continue
        }
        // AppleDouble sidecars are metadata, not playable audio files.
        if (!entry.isFile() || entry.name.startsWith('._') || !isAudioFile(entry.name)) continue

        try {
          // Re-check with lstat/realpath so links and paths escaping the root
          // are never passed to LibraryService, even on filesystems whose
          // directory entries do not provide reliable type information.
          const fileStat = await lstat(entryPath)
          if (fileStat.isSymbolicLink()) {
            result.skippedSymlinks += 1
            continue
          }
          if (!fileStat.isFile() || !isAudioFile(entryPath)) continue

          const realFile = await realpath(entryPath)
          if (!isInsideRoot(rootPath, realFile)) {
            result.issues.push({ path: entryPath, operation: 'scan', message: '文件实际路径超出音乐根目录，已跳过。' })
            continue
          }
          const file: ScannedLocalFile = { path: realFile, size: fileStat.size, modifiedAt: Math.trunc(fileStat.mtimeMs) }
          const previous = versions.get(realFile)
          if (previous && previous.size === file.size && previous.modifiedAt !== file.modifiedAt) {
            file.verifiedMd5 = await checkRestoredFile(realFile, fileStat)
          }
          result.audioFilesFound += 1
          seen.add(realFile)
          pendingTracks.push(file)
          if (pendingTracks.length === UPSERT_BATCH_SIZE) flushTracks()
        } catch (error) {
          result.issues.push({ path: entryPath, operation: 'scan', message: messageOf(error) })
        }
      }
      // Directory enumeration and SQLite upserts can otherwise monopolize the
      // main process. Yield after every batch, including the final small one.
      await yieldToEventLoop()
    }
  }

  flushTracks()
  if (!result.issues.length) library.updateLocalAvailability(seen)
  return result
}
