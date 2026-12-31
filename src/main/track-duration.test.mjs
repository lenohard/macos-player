import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

// 真实 SQLite + 真实临时音频文件的时长探测单测：不触网、不依赖 Electron 运行时。
// library.ts / acoustid.ts 需要 Electron 的 app/shell，这里用 resolve hook 注入最小 stub；
// 同时给无扩展名的相对导入补 .ts（仓库源码由打包器解析）。
// 运行：node --experimental-transform-types --test src/main/track-duration.test.mjs

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'electron') {
      const stub = `
export const app = { getPath: () => process.env.CORNER_DATA_DIR, setName() {}, whenReady: async () => {} }
export const shell = new Proxy({}, { get: () => () => Promise.resolve('') })
`
      return { url: `data:text/javascript,${encodeURIComponent(stub)}`, shortCircuit: true }
    }
    if (specifier.startsWith('.') && !/\.[cm]?[jt]s$/.test(specifier) &&
        context.parentURL?.endsWith('.ts')) {
      const candidate = new URL(`${specifier}.ts`, context.parentURL)
      if (existsSync(fileURLToPath(candidate))) return { url: candidate.href, shortCircuit: true }
    }
    return nextResolve(specifier, context)
  }
})

const { openLibraryDatabase } = await import('./library-db.ts')
const { LibraryService } = await import('./library.ts')
const { scanLocalLibrary } = await import('./local-library-scan.ts')
const { TrackDurationService } = await import('./track-duration.ts')

const FFPROBE_AVAILABLE = ['/opt/homebrew/bin/ffprobe', '/usr/local/bin/ffprobe', '/usr/bin/ffprobe'].some(existsSync)

function createFixture() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'corner-duration-')))
  const root = join(base, 'music')
  mkdirSync(root, { recursive: true })
  process.env.CORNER_DATA_DIR = join(base, 'data')
  process.env.CORNER_MUSIC_DIR = root
  const db = openLibraryDatabase()
  return { base, root, db, library: new LibraryService(db) }
}

/** 最小合法 WAV（8kHz 单声道 16bit），seconds 支持小数以便验证 REAL 原样存储。 */
function addWavFile(root, name, seconds) {
  const rate = 8000
  const frames = Math.round(rate * seconds)
  const data = Buffer.alloc(frames * 2)
  const header = Buffer.alloc(44)
  header.write('RIFF', 0)
  header.writeUInt32LE(36 + data.length, 4)
  header.write('WAVEfmt ', 8)
  header.writeUInt32LE(16, 16)
  header.writeUInt16LE(1, 20) // PCM
  header.writeUInt16LE(1, 22) // mono
  header.writeUInt32LE(rate, 24)
  header.writeUInt32LE(rate * 2, 28)
  header.writeUInt16LE(2, 32)
  header.writeUInt16LE(16, 34)
  header.write('data', 36)
  header.writeUInt32LE(data.length, 40)
  const filePath = join(root, name)
  writeFileSync(filePath, Buffer.concat([header, data]))
  return filePath
}

function durationOf(db, id) {
  return db.prepare('SELECT duration_sec FROM tracks WHERE id = ?').get(id).duration_sec
}

test('真实 WAV：扫描后 backfill 写入 ffprobe 原始秒数（含小数），已知值不重探', async t => {
  if (!FFPROBE_AVAILABLE) return t.skip('ffprobe 不可用')
  const { base, root, db, library } = createFixture()
  t.after(() => { db.close(); rmSync(base, { recursive: true, force: true }) })

  addWavFile(root, 'tone.wav', 1.5)
  await scanLocalLibrary(library, root)
  const track = library.listAllTracks('local')[0]
  assert.equal(durationOf(db, track.id), null)

  const durations = new TrackDurationService(library)
  const stats = await durations.backfillMissingDurations()
  assert.deepEqual(stats, { candidates: 1, unsupported: 0, filled: 1, unresolved: 0 })
  const stored = durationOf(db, track.id)
  assert.equal(stored, 1.5, '应存 ffprobe 原始秒数（REAL 含小数），不取整')

  // 已知值：按需直接返回库内值，backfill 不再探测（candidates 为 0）。
  assert.equal(await durations.ensureTrackDuration(track.id), 1.5)
  const again = await durations.backfillMissingDurations()
  assert.deepEqual(again, { candidates: 0, unsupported: 0, filled: 0, unresolved: 0 })
})

test('损坏音频：探测无结果保持 NULL、不写消极标记，下一次 backfill 可重试', async t => {
  if (!FFPROBE_AVAILABLE) return t.skip('ffprobe 不可用')
  const { base, root, db, library } = createFixture()
  t.after(() => { db.close(); rmSync(base, { recursive: true, force: true }) })

  writeFileSync(join(root, 'broken.mp3'), 'not real audio')
  await scanLocalLibrary(library, root)
  const track = library.listAllTracks('local')[0]

  const durations = new TrackDurationService(library)
  const first = await durations.backfillMissingDurations()
  assert.equal(first.unresolved, 1)
  assert.equal(durationOf(db, track.id), null)
  // 未写消极标记：第二次 backfill 仍会尝试（unresolved 再次计 1）。
  const second = await durations.backfillMissingDurations()
  assert.equal(second.candidates, 1)
  assert.equal(second.unresolved, 1)
  // 按需请求同样失败返回 null，且不影响之后的重试。
  assert.equal(await durations.ensureTrackDuration(track.id), null)
  assert.equal(durationOf(db, track.id), null)
})

test('非白名单格式不探测（计入 unsupported），守卫写入不覆盖有效值/已删除行', async t => {
  const { base, root, db, library } = createFixture()
  t.after(() => { db.close(); rmSync(base, { recursive: true, force: true }) })

  // .ape 不在扫描器音频扩展名内，直接插行模拟历史/异常数据。
  db.prepare(`
    INSERT INTO tracks (id, source_id, remote_id, path, title, artist, duration_sec, size,
      modified_at, md5, is_deleted, last_seen_sync, created_at, updated_at)
    VALUES ('ape-id', 'local', NULL, ?, 'ape', NULL, NULL, 0, 0, NULL, 0, NULL, 1, 1)
  `).run(join(root, 'old.ape'))

  const durations = new TrackDurationService(library)
  const stats = await durations.backfillMissingDurations()
  assert.deepEqual(stats, { candidates: 0, unsupported: 1, filled: 0, unresolved: 0 })
  assert.equal(durationOf(db, 'ape-id'), null)

  // 守卫：已有有效值不覆盖。
  db.prepare("UPDATE tracks SET duration_sec = 9.5 WHERE id = 'ape-id'").run()
  assert.equal(library.setLocalTrackDurationIfMissing('ape-id', 3), false)
  assert.equal(durationOf(db, 'ape-id'), 9.5)
  assert.equal(await durations.ensureTrackDuration('ape-id'), 9.5)

  // 非正值视为缺失（与网页触发条件一致）：允许重新写入。
  db.prepare("UPDATE tracks SET duration_sec = 0 WHERE id = 'ape-id'").run()
  assert.equal(library.setLocalTrackDurationIfMissing('ape-id', 12.25), true)
  assert.equal(durationOf(db, 'ape-id'), 12.25)

  // 已删除行不写；按需返回 null。
  db.prepare("UPDATE tracks SET is_deleted = 1, duration_sec = NULL WHERE id = 'ape-id'").run()
  assert.equal(library.setLocalTrackDurationIfMissing('ape-id', 3), false)
  assert.equal(await durations.ensureTrackDuration('ape-id'), null)
  assert.equal(durationOf(db, 'ape-id'), null)

  // 非法时长值拒绝写入。
  assert.equal(library.setLocalTrackDurationIfMissing('ape-id', 0), false)
  assert.equal(library.setLocalTrackDurationIfMissing('ape-id', -1), false)
  assert.equal(library.setLocalTrackDurationIfMissing('ape-id', Number.NaN), false)
})

test('同曲目并发按需请求去重为同一 Promise', async t => {
  const { base, root, db, library } = createFixture()
  t.after(() => { db.close(); rmSync(base, { recursive: true, force: true }) })

  writeFileSync(join(root, 'broken.mp3'), 'not real audio')
  await scanLocalLibrary(library, root)
  const track = library.listAllTracks('local')[0]

  const durations = new TrackDurationService(library)
  const first = durations.ensureTrackDuration(track.id)
  const second = durations.ensureTrackDuration(track.id)
  assert.equal(first, second, '同一曲目在途请求必须复用同一 Promise')
  await first
})

test('getTrackDetailByPath：精确匹配唯一活跃行，多匹配/缺失/已删除均返回 null', async t => {
  const { base, root, db, library } = createFixture()
  t.after(() => { db.close(); rmSync(base, { recursive: true, force: true }) })

  writeFileSync(join(root, 'song.mp3'), 'x')
  await scanLocalLibrary(library, root)
  const local = library.getTrackDetail(library.listAllTracks('local')[0].id)
  assert.ok(local?.path)

  // 精确匹配 + 限定来源。
  assert.equal(library.getTrackDetailByPath(local.path)?.id, local.id)
  assert.equal(library.getTrackDetailByPath(local.path, 'local')?.id, local.id)
  assert.equal(library.getTrackDetailByPath(local.path, 'baidu'), null)

  // 多来源同路径（无 sourceId 时不猜，返回 null）。
  db.prepare(`
    INSERT INTO tracks (id, source_id, remote_id, path, title, artist, duration_sec, size,
      modified_at, md5, is_deleted, last_seen_sync, created_at, updated_at)
    VALUES ('cloud-id', 'baidu', 'rid-1', ?, 'song', NULL, NULL, 0, 0, NULL, 0, NULL, 1, 1)
  `).run(local.path)
  assert.equal(library.getTrackDetailByPath(local.path), null)
  assert.equal(library.getTrackDetailByPath(local.path, 'baidu')?.id, 'cloud-id')

  // 不存在的路径 / 空路径 / 已删除行。
  assert.equal(library.getTrackDetailByPath(join(root, 'missing.mp3')), null)
  assert.equal(library.getTrackDetailByPath(''), null)
  db.prepare("UPDATE tracks SET is_deleted = 1 WHERE id = 'cloud-id'").run()
  assert.equal(library.getTrackDetailByPath(local.path, 'baidu'), null)
  assert.equal(library.getTrackDetailByPath(local.path)?.id, local.id)
})
