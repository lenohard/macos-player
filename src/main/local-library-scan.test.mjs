import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

// 真实 SQLite + 真实目录的扫描/排序单测：不触网、不依赖 Electron 运行时。
// library.ts 需要 Electron 的 app/shell，这里用 resolve hook 注入最小 stub；
// 同时给无扩展名的相对导入补 .ts（仓库源码由打包器解析）。
// 运行：node --experimental-transform-types --test src/main/local-library-scan.test.mjs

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

const SCAN_TRACK_KEYS = ['artist', 'id', 'title']

/** 独立临时库 + 临时音乐根：CORNER_* 环境变量在每次使用前设定（getDataDir 运行时读取）。 */
function createFixture() {
  // 扫描器写入 realpath，临时目录（/var → /private/var）也先规范化，便于按路径查行。
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'corner-scan-')))
  const root = join(base, 'music')
  mkdirSync(root, { recursive: true })
  process.env.CORNER_DATA_DIR = join(base, 'data')
  process.env.CORNER_MUSIC_DIR = root
  const db = openLibraryDatabase()
  return { base, root, db, library: new LibraryService(db) }
}

function addAudioFile(root, name) {
  const filePath = join(root, name)
  writeFileSync(filePath, 'not real audio')
  return filePath
}

function rowByPath(db, filePath) {
  return db.prepare(
    'SELECT id, path, size, modified_at, title, artist, album, cover_url, mb_recording_id, is_deleted, created_at, updated_at FROM tracks WHERE source_id = \'local\' AND path = ?'
  ).get(filePath)
}

test('扫描汇总只报告新增与恢复的曲目，不把未变化的重复发现算作更新', async t => {
  const { base, root, db, library } = createFixture()
  t.after(() => { db.close(); rmSync(base, { recursive: true, force: true }) })

  const alpha = addAudioFile(root, 'alpha.mp3')
  const beta = addAudioFile(root, 'beta.flac')

  utimesSync(alpha, 1640000000.1234, 1640000000.1234)
  const first = await scanLocalLibrary(library, root)
  assert.deepEqual(first.addedTracks.map(track => track.title).sort(), ['alpha', 'beta'])
  assert.deepEqual(first.restoredTracks, [])
  assert.equal(first.tracksUpserted, 2)
  assert.equal(first.audioFilesFound, 2)
  for (const track of first.addedTracks) {
    assert.deepEqual(Object.keys(track).sort(), SCAN_TRACK_KEYS, '扫描汇总不能泄露本机路径')
    assert.equal(track.artist, null)
  }

  assert.equal(rowByPath(db, alpha).size, 14)
  assert.equal(rowByPath(db, alpha).modified_at, Math.trunc(statSync(alpha).mtimeMs))
  // 模拟旧库与文件替换，重扫原地补齐大小。
  db.prepare('UPDATE tracks SET size = 0, modified_at = created_at WHERE path = ?').run(alpha)
  writeFileSync(beta, 'new')
  const before = rowByPath(db, alpha)
  const second = await scanLocalLibrary(library, root)
  assert.deepEqual(second.addedTracks, [])
  assert.deepEqual(second.restoredTracks, [])
  assert.equal(second.tracksUpserted, 2)
  const after = rowByPath(db, alpha)
  assert.equal(after.id, before.id)
  assert.equal(after.size, 14)
  assert.equal(after.modified_at, Math.trunc(statSync(alpha).mtimeMs))
  assert.equal(after.created_at, before.created_at)
  utimesSync(alpha, 1640000001.2345, 1640000001.2345)
  await scanLocalLibrary(library, root)
  assert.equal(rowByPath(db, alpha).modified_at, Math.trunc(statSync(alpha).mtimeMs))
  assert.equal(rowByPath(db, beta).size, 3)
  const changes = db.prepare('SELECT total_changes() AS count')
  const previous = changes.get().count
  await scanLocalLibrary(library, root)
  assert.equal(changes.get().count, previous)
  await assert.rejects(scanLocalLibrary(library, join(base, 'unmounted')), /不可用/)
  assert.equal(changes.get().count, previous)

  // 用户元数据与识别结果在重扫后保持不变。
  db.prepare(`
    UPDATE tracks SET title = '用户改的标题', artist = '用户改的艺术家', album = '专辑',
      cover_url = 'https://example.com/cover.jpg', mb_recording_id = 'recording-id'
    WHERE id = ?
  `).run(before.id)
  const third = await scanLocalLibrary(library, root)
  assert.deepEqual(third.addedTracks, [])
  assert.deepEqual(third.restoredTracks, [])
  const kept = rowByPath(db, alpha)
  assert.equal(kept.title, '用户改的标题')
  assert.equal(kept.artist, '用户改的艺术家')
  assert.equal(kept.album, '专辑')
  assert.equal(kept.cover_url, 'https://example.com/cover.jpg')
  assert.equal(kept.mb_recording_id, 'recording-id')

  // 真实的新文件：只报告这一首。
  const gamma = addAudioFile(root, 'gamma.ogg')
  const fourth = await scanLocalLibrary(library, root)
  assert.deepEqual(fourth.addedTracks.map(track => track.title), ['gamma'])
  assert.deepEqual(fourth.restoredTracks, [])
  assert.equal(rowByPath(db, gamma).is_deleted, 0)
  assert.equal(rowByPath(db, beta).is_deleted, 0)
})

test('墓碑行只有在文件真的回来时才恢复：单独列出、保留原始入库时间和用户元数据', async t => {
  const { base, root, db, library } = createFixture()
  t.after(() => { db.close(); rmSync(base, { recursive: true, force: true }) })

  const kept = addAudioFile(root, 'kept.mp3')
  const revived = addAudioFile(root, 'revived.mp3')
  await scanLocalLibrary(library, root)

  const revivedRow = rowByPath(db, revived)
  const originalCreatedAt = 1700000000000
  db.prepare(`
    UPDATE tracks SET is_deleted = 1, created_at = ?, title = '用户标题', artist = '用户艺术家'
    WHERE id = ?
  `).run(originalCreatedAt, revivedRow.id)

  const scan = await scanLocalLibrary(library, root)
  assert.deepEqual(scan.addedTracks, [], '恢复不是新增')
  assert.deepEqual(scan.restoredTracks, [
    { id: revivedRow.id, title: '用户标题', artist: '用户艺术家' }
  ], '恢复的曲目单独列出，并沿用用户编辑后的标题')

  const restored = rowByPath(db, revived)
  assert.equal(restored.is_deleted, 0)
  assert.equal(restored.created_at, originalCreatedAt, '恢复保留原始入库时间')
  assert.equal(restored.title, '用户标题')
  assert.equal(restored.artist, '用户艺术家')
  assert.equal(rowByPath(db, kept).is_deleted, 0)

  // 进行中的删除（delete intent）优先：即使文件还在，扫描也不能复活墓碑行。
  db.prepare('UPDATE tracks SET is_deleted = 1 WHERE id = ?').run(revivedRow.id)
  db.prepare('INSERT INTO local_track_delete_intents (track_id, path, created_at) VALUES (?, ?, ?)')
    .run(revivedRow.id, revived, Date.now())
  const scanning = await scanLocalLibrary(library, root)
  assert.deepEqual(scanning.restoredTracks, [])
  assert.deepEqual(scanning.addedTracks, [])
  assert.equal(rowByPath(db, revived).is_deleted, 1)
})

test('网页「所有歌曲」按入库时间倒序，次序确定；默认排序仍是标题', async t => {
  const { base, root, db, library } = createFixture()
  t.after(() => { db.close(); rmSync(base, { recursive: true, force: true }) })

  const charlie = addAudioFile(root, 'charlie.mp3')
  const alpha = addAudioFile(root, 'alpha.flac')
  const bravo = addAudioFile(root, 'bravo.mp3')
  await scanLocalLibrary(library, root)

  db.prepare('UPDATE tracks SET created_at = ? WHERE id = ?').run(1000, rowByPath(db, alpha).id)
  // bravo 与 charlie 同一毫秒入库：按 path 升序作为确定性次序键。
  db.prepare('UPDATE tracks SET created_at = ? WHERE id = ?').run(3000, rowByPath(db, bravo).id)
  db.prepare('UPDATE tracks SET created_at = ? WHERE id = ?').run(3000, rowByPath(db, charlie).id)

  const newest = library.listTracksPage('local', 0, 50, '', 'all', 'newest')
  assert.equal(newest.total, 3)
  assert.deepEqual(newest.tracks.map(track => track.title), ['bravo', 'charlie', 'alpha'])

  const firstPage = library.listTracksPage('local', 0, 2, '', 'all', 'newest')
  const secondPage = library.listTracksPage('local', 2, 2, '', 'all', 'newest')
  assert.deepEqual(firstPage.tracks.map(track => track.title), ['bravo', 'charlie'])
  assert.deepEqual(secondPage.tracks.map(track => track.title), ['alpha'], '翻页不漏不重')

  // 桌面端（默认 title 排序）行为不变。
  const byTitle = library.listTracksPage('local', 0, 50)
  assert.deepEqual(byTitle.tracks.map(track => track.title), ['alpha', 'bravo', 'charlie'])

  // 搜索与识别状态筛选不受排序参数影响。
  const searched = library.listTracksPage('local', 0, 50, 'br', 'all', 'newest')
  assert.deepEqual(searched.tracks.map(track => track.title), ['bravo'])
  assert.equal(searched.total, 1)
})
test('Web keeps missing and empty records distinct and links a unique alternate without replacing originals', async t => {
  const { base, root, db, library } = createFixture()
  t.after(() => { db.close(); rmSync(base, { recursive: true, force: true }) })
  mkdirSync(join(root, 'elsewhere'))
  const old = addAudioFile(root, 'Test.mp3')
  const empty = join(root, 'Test.m4a')
  writeFileSync(empty, '')
  const valid = addAudioFile(join(root, 'elsewhere'), 'Test.mp3')
  await scanLocalLibrary(library, root)
  const id = rowByPath(db, old).id
  const alternate = rowByPath(db, valid).id
  assert.equal(library.getTrackDetail(rowByPath(db, empty).id).alternateTrackId, undefined)
  rmSync(old)
  await scanLocalLibrary(library, root)
  assert.equal(library.getTrackDetail(id).audioIssue, 'missing')
  assert.equal(library.getTrackDetail(id).alternateTrackId, alternate)
  assert.equal(library.getTrackDetail(rowByPath(db, empty).id).alternateTrackId, alternate)
  assert.equal(library.enrichmentCounts().empty, 1)
  assert.equal(library.enrichmentCounts().missing, 1)
  assert.equal(library.listTracksPage('local', 0, 20, '失效路径').tracks[0].id, id)
  assert.equal(library.listTracksPage('local', 0, 20, '空文件').total, 1)
  assert.equal(library.listTracksPage('local', 0, 20, '', 'all', 'random').total, 1)
  assert.deepEqual(library.enrichmentTargets(false).map(r => r.id), [alternate])
  assert.equal(rowByPath(db, old).is_deleted, 0)
  await assert.rejects(scanLocalLibrary(library, join(base, 'absent')))
  assert.equal(library.enrichmentCounts().missing, 1)
  addAudioFile(root, 'Test.mp3')
  await scanLocalLibrary(library, root)
  assert.equal(library.getTrackDetail(id).audioIssue, undefined)
  assert.equal(library.enrichmentCounts().missing, 0)
  const stub = join(root, 'Named（空文件）.mp3')
  const good = addAudioFile(root, 'Named.mp3')
  writeFileSync(stub, '')
  await scanLocalLibrary(library, root)
  assert.equal(library.getTrackDetail(rowByPath(db, stub).id).alternateTrackId, rowByPath(db, good).id)
})

test('file change hints coalesce, tolerate an offline root and stop with the Web service', async t => {
  const { LibraryWatch } = await import('./library-watch.ts')
  const { base, root, db } = createFixture()
  let scans = 0
  const path = join(root, 'Mounted')
  const watcher = new LibraryWatch(path, () => { scans++ }, 120)
  t.after(() => { watcher.close(); db.close(); rmSync(base, { recursive: true, force: true }) })
  assert.equal(watcher.attach(), false)
  mkdirSync(path)
  if (!watcher.attach()) { t.skip('recursive file events are unavailable on this host'); return }
  assert.equal(watcher.attach(), true)
  // Allow the platform watcher to finish subscribing, as in the initial full scan.
  await new Promise(resolve => setTimeout(resolve, 300))
  const dir = join(path, 'Disc 2')
  mkdirSync(dir)
  for (let i = 0; i < 5; i++) addAudioFile(dir, i + '.mp3')
  for (let i = 0; i < 80 && !scans; i++) await new Promise(resolve => setTimeout(resolve, 50))
  assert.equal(scans, 1)
  addAudioFile(dir, 'close.flac')
  watcher.close()
  assert.equal(watcher.attach(), false)
  await new Promise(resolve => setTimeout(resolve, 250))
  assert.equal(scans, 1)
})
