import { posix } from 'node:path'
import type { BaiduService } from './baidu'
import type { LibraryService } from './library'
import type { BaiduImportResult, CloudEntry, SyncProgress } from '../shared/ipc'

const AUDIO_EXTENSIONS = new Set(['.aac', '.flac', '.m4a', '.mp3', '.ogg', '.opus', '.wav', '.wma'])

async function scan(
  baidu: BaiduService,
  library: LibraryService,
  rootPath: string,
  emit: (progress: SyncProgress) => void,
  playlistName?: string
): Promise<BaiduImportResult> {
  const root = rootPath.replace(/\/+$/, '') || '/'
  const existing = library.listLibraryRoots('baidu').find(item => item.root_path === root)
  if (!existing?.playlist_id && playlistName === undefined) throw new Error('该目录尚未导入，请先执行导入。')
  const queue = [root]
  const files: CloudEntry[] = []
  const ids = new Set<string>()
  const paths = new Set<string>([root])
  emit({ phase: 'scanning', currentPath: root, directoriesDone: 0, tracksUpserted: 0 })
  for (let n = 0; n < queue.length; n++) {
    const directory = queue[n]
    for (const entry of await baidu.listDirectory(directory)) {
      if (!entry.id || ids.has(entry.id) || paths.has(entry.path) || posix.dirname(entry.path) !== directory ||
          posix.basename(entry.path) !== entry.name || entry.name === '.' || entry.name === '..') {
        throw new Error('网盘目录有变化或包含重复记录，请等待整理完成后重试。此次没有修改曲库。')
      }
      paths.add(entry.path)
      ids.add(entry.id)
      if (entry.isDirectory) queue.push(entry.path)
      else if (AUDIO_EXTENSIONS.has(posix.extname(entry.name).toLowerCase())) files.push(entry)
    }
    if ((n + 1) % 5 === 0 || n + 1 === queue.length) {
      emit({ phase: 'scanning', currentPath: directory, directoriesDone: n + 1, tracksUpserted: files.length })
    }
  }
  // Do not mark old paths stale while the provider is still paging. An error
  // or cancellation leaves the complete previous import and its playlist intact.
  const name = existing?.playlist_id ? undefined : playlistName?.trim() || posix.basename(root) || '百度网盘'
  const result = library.applyBaiduListing(root, files, name)
  emit({
    phase: 'done', currentPath: root, directoriesDone: queue.length, tracksUpserted: files.length,
    message: `同步完成：新增 ${result.added} · 更新 ${result.updated} · 移除 ${result.removed}`
  })
  return result
}

export function syncBaiduDirectory(
  baidu: BaiduService, library: LibraryService, rootPath: string, playlistName: string,
  emit: (progress: SyncProgress) => void
): Promise<BaiduImportResult> {
  return scan(baidu, library, rootPath, emit, playlistName)
}

export function resyncBaiduDirectory(
  baidu: BaiduService, library: LibraryService, rootPath: string, emit: (progress: SyncProgress) => void
): Promise<BaiduImportResult> {
  return scan(baidu, library, rootPath, emit)
}
