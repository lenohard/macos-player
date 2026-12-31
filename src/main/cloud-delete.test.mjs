// Isolated Desktop tests. All provider requests use in-memory responses, even on failures.
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

registerHooks({
  resolve(specifier, context, next) {
    if (specifier === 'electron') {
      const stub = 'export const app={getPath:()=>process.env.CORNER_DATA_DIR},shell={},safeStorage={isEncryptionAvailable:()=>false}'
      return { url: 'data:text/javascript,' + encodeURIComponent(stub), shortCircuit: true }
    }
    if (specifier.startsWith('.') && !/\.[cm]?[jt]s$/.test(specifier) && context.parentURL?.endsWith('.ts')) {
      const candidate = new URL(specifier + '.ts', context.parentURL)
      if (existsSync(fileURLToPath(candidate))) return { url: candidate.href, shortCircuit: true }
    }
    return next(specifier, context)
  }
})
const { openLibraryDatabase } = await import('./library-db.ts')
const { LibraryService } = await import('./library.ts')
const { CloudDeletion, safeAudioPath } = await import('./cloud-delete.ts')
const { deleteBaiduFiles, parseBaiduJson } = await import('./baidu-delete.ts')
const { davEntries, davUrl, deleteDavFile } = await import('./webdav-files.ts')
globalThis.__dirname = fileURLToPath(new URL('.', import.meta.url))
const { startCliServer } = await import('./cli-server.ts')
const { survivingQueuePositions } = await import('../shared/queue-positions.ts')

const date = 'Fri, 13 Nov 2026 14:26:12 GMT'
const stamp = Date.parse(date)
const bigId = '1234567890123456789'
const name = '海 风 #1+&?%.mp3'
const path = '/专辑/' + name
const base = 'https://music.example/dav/root/'
const entry = { id: bigId, path, name, isDirectory: false, modifiedAt: stamp, size: 1234567, md5: 'a'.repeat(32) }
const sourceFile = { sourceId: 'baidu', remoteId: bigId, path, size: entry.size, modifiedAt: stamp, md5: entry.md5 }
const davFile = { ...sourceFile, sourceId: 'quark', remoteId: 'dav-v1-' + 'd'.repeat(64), md5: undefined }
const success = { status: 'deleted' }

function setup(t, handler = files => files.map(() => success)) {
  const root = mkdtempSync(join(tmpdir(), 'corner-cloud-delete-'))
  process.env.CORNER_DATA_DIR = root
  const db = openLibraryDatabase()
  const library = new LibraryService(db)
  const writes = [], progress = [], deleted = []
  let host = 'music.example'
  const provider = {
    deleteFiles: async files => { writes.push(files); return handler(files) },
    deleteHost: () => host
  }
  const manager = new CloudDeletion(library, { baidu: provider, quark: provider }, {
    progress: p => progress.push(p), deleted: files => deleted.push(...files)
  })
  t.after(() => { db.close(); rmSync(root, { recursive: true, force: true }) })
  const add = (file = entry, source = 'baidu') => library.upsertCloudTrack(source, file, 10).trackId
  return { root, db, library, manager, add, writes, progress, deleted, switchHost: value => { host = value } }
}

test('delete is opt-in, bound to its client and single use, with no local or free-form path targets', async t => {
  const { db, library, manager, add, writes } = setup(t)
  const trackId = add()
  db.prepare("INSERT INTO tracks (id,source_id,path,title,created_at,updated_at) VALUES ('local','local',?,'local',1,1)").run(path)
  assert.deepEqual(library.cloudFileRows([trackId, 'local']).map(row => row.path), [path])
  for (const refs of [null, [], [{ path }], [{ trackId: 'local' }], [{ trackId, path }], [{ entryKey: 'unknown' }],
    [{ trackId }, { trackId: 'missing' }], Array(501).fill({ trackId })]) {
    assert.throws(() => manager.preview(refs, 'desktop'))
  }
  for (const bad of ['/', '../a.mp3', '/a/../a.mp3', '/a/.', '//z.flac', '/q.mp3/', '/n.txt', '/t\n.mp3', '/\\root.mp3']) {
    assert.equal(safeAudioPath(bad), false, bad)
  }
  const a = manager.preview([{ trackId }], 'desktop')
  manager.cancel(a.ticket)
  await assert.rejects(manager.confirm(a.ticket, 'desktop'), /失效/)
  const b = manager.preview([{ trackId }], 'desktop')
  await assert.rejects(manager.confirm(b.ticket, 'cli'), /失效/)
  const c = manager.preview([{ trackId }], 'cli')
  await assert.rejects(manager.confirm(c.ticket, 'desktop'), /失效/)
  const now = Date.now
  try {
    Date.now = () => c.expiresAt
    await assert.rejects(manager.confirm(c.ticket, 'cli'), /失效/)
  } finally { Date.now = now }
  assert.equal(writes.length, 0)
  const p = manager.preview([{ trackId }, { trackId }], 'desktop')
  assert.equal(p.files.length, 1)
  p.files[0].path = '/changed.mp3'
  const result = await manager.confirm(p.ticket, 'desktop')
  assert.equal(result.deleted[0].path, path)
  await assert.rejects(manager.confirm(p.ticket, 'desktop'), /失效/)
  assert.throws(() => manager.preview([{ trackId }], 'desktop'))
  assert.equal(writes.length, 1)
  assert.equal(db.prepare("SELECT is_deleted FROM tracks WHERE id='local'").get().is_deleted, 0)
})

test('directory entries are temporary, audio-only, not usable from CLI, and de-duplicated against library rows', async t => {
  const { manager, add, library } = setup(t)
  const trackId = add()
  const newEntry = { ...entry, id: '42', path: '/z.flac', name: 'z.flac' }
  const listing = async () => [entry, newEntry, { ...entry, isDirectory: true }, { ...entry, name: 'a.txt', path: '/a.txt' },
    { ...entry, name: 'other.mp3' }, { ...entry, modifiedAt: 0 }]
  const old = await manager.list('baidu', listing)
  const rows = await manager.list('baidu', listing)
  assert.deepEqual(rows.map(e => !!e.deleteKey), [true, true, false, false, false, false])
  assert.throws(() => manager.preview([{ entryKey: old[0].deleteKey }], 'desktop'))
  const ref = { entryKey: rows[1].deleteKey }
  assert.throws(() => manager.preview([ref], 'cli'))
  const p = manager.preview([{ trackId }, { entryKey: rows[0].deleteKey }, ref], 'desktop')
  assert.deepEqual(p.files.map(f => f.trackId), [trackId, null])
  const result = await manager.confirm(p.ticket, 'desktop')
  assert.deepEqual(result.deleted.map(f => f.path), [path, '/z.flac'])
  assert.equal(library.listTracksPage('all', 0, 100).total, 0)
  assert.throws(() => manager.preview([ref], 'desktop'))
  assert.throws(() => manager.checkOpen('baidu', rows[1]), /刷新/)
})

test('only successes disappear from the database, queue, playlists and favorites, preserving other providers', async t => {
  const { manager, add, library, deleted, progress } = setup(t, files => files.map(file =>
    file.sourceId === 'baidu' ? success : { status: 'unknown', message: '无法确认' }))
  const a = add(), b = add({ ...entry, id: davFile.remoteId }, 'quark')
  const c = add({ ...entry, id: '10', name: 'piece.opus', path: '/piece.opus' })
  const id = library.createPlaylist('混合').id
  for (const key of [a, b, c]) { library.addTrackToPlaylist(id, key); library.addFavorite(key) }
  library.savePlaybackQueue({ tracks: [a, b, a, c, b].map(id => ({ id })), currentIndex: 4,
    shuffle: true, repeatMode: 'all', playOrder: [4, 1, 0, 3, 2] })
  const p = manager.preview([{ trackId: b }, { trackId: a }], 'desktop')
  assert.equal(p.webdavHost, 'music.example')
  const result = await manager.confirm(p.ticket, 'desktop')
  assert.deepEqual(result.deleted, deleted)
  assert.deepEqual(deleted.map(f => f.trackId), [a])
  assert.equal(result.failed[0].uncertain, true)
  assert.deepEqual(progress.map(item => item.completed), [0, 1, 2])
  assert.deepEqual(library.listPlaylistTracks(id).map(v => v.id), [b, c])
  assert.equal(library.listPlaylists().find(p => p.id === id).trackCount, 2)
  assert.equal(library.listFavoriteTracks().length, 2)
  assert.equal(library.listTracksPage('cloud', 0, 100).total, 2)
  const queue = library.loadPlaybackQueue()
  assert.deepEqual(queue.tracks.map(t => t.id), [b, c, b])
  assert.equal(queue.currentIndex, 2)
  assert.deepEqual(queue.playOrder, [2, 0, 1])
  assert.deepEqual(survivingQueuePositions([0, 4], 1, [4, 0, 1]), { currentIndex: 1, playOrder: [1, 0] })
  assert.deepEqual(survivingQueuePositions([], 1, [0]), { currentIndex: -1, playOrder: [] })
  assert.equal(add(), a)
  assert.equal(library.listPlaylists().find(p => p.id === id).trackCount, 3)
})

test('re-check file identity, prevent interleaved sync, expire account-bound previews', async t => {
  const { manager, add, writes, switchHost } = setup(t)
  const trackId = add()
  const a = manager.preview([{ trackId }], 'desktop')
  add({ ...entry, size: 73 })
  assert.equal((await manager.confirm(a.ticket, 'desktop')).failed.length, 1)
  const b = manager.preview([{ trackId: add({ ...entry, id: davFile.remoteId }, 'quark') }], 'desktop')
  switchHost('different.example')
  await assert.rejects(manager.confirm(b.ticket, 'desktop'), /失效/)
  const c = manager.preview([{ trackId }], 'cli')
  await manager.exclusive(async () => {
    assert.throws(() => manager.preview([{ trackId }], 'desktop'), /稍后/)
    await assert.rejects(manager.exclusive(() => null), /稍后/)
  }, 'baidu')
  await assert.rejects(manager.confirm(c.ticket, 'cli'), /失效/)
  assert.equal(writes.length, 0)
})

test('provider batches are bounded and ambiguous responses cannot hide tracks', async t => {
  const { manager, add, writes, progress, library } = setup(t, files => files.length === 50 ? [] : files.map(() => success))
  const refs = Array.from({ length: 51 }, (_, i) => ({ trackId: add({ ...entry, id: String(i + 1), path: '/' + i + '.mp3' }) }))
  const p = manager.preview(refs, 'desktop')
  const result = await manager.confirm(p.ticket, 'desktop')
  assert.deepEqual(writes.map(b => b.length), [50, 1])
  assert.deepEqual(progress.map(item => item.completed), [0, 50, 51])
  assert.equal(result.failed.length, 50)
  assert.equal(library.listTracksPage('cloud', 0, 100).total, 50)
})

function baiduMeta(file, extra = {}) {
  return { fs_id: file.remoteId, path: file.path, isdir: 0, size: file.size, server_mtime: stamp / 1000, md5: entry.md5, ...extra }
}

test('Baidu fs_id stays exact, paths are encoded once, and out-of-order partial results are matched by path', async () => {
  const files = [sourceFile, { ...sourceFile, remoteId: '7', path: '/a.wav' }, { ...sourceFile, remoteId: '9', path: '/skip.wav' }]
  const raw = JSON.stringify({ errno: 0, list: [baiduMeta(files[0]), baiduMeta(files[1]), baiduMeta(files[2], { isdir: 1 })] })
    .replace('"' + bigId + '"', bigId)
  assert.equal(parseBaiduJson(raw).list[0].fs_id, bigId)
  assert.equal(parseBaiduJson('{"fs_id":17}').fs_id, '17')
  assert.throws(() => parseBaiduJson('{"fs_id":1234567890123456789000}'))
  const log = []
  const outcomes = await deleteBaiduFiles(files, 'mock', async (url, options) => {
    log.push([new URL(url), options])
    return log.length === 1 ? new Response(raw) : Response.json({ errno: 12,
      info: [{ path: '/a.wav', errno: -9 }, { path, errno: 0 }] })
  })
  assert.equal(log.length, 2)
  assert.equal(log[0][0].searchParams.get('fsids'), '[' + bigId + ',7,9]')
  assert.equal(log[0][0].searchParams.get('method'), 'filemetas')
  const [url, post] = log[1]
  assert.equal(url.searchParams.get('opera'), 'delete')
  assert.equal(url.searchParams.get('method'), 'filemanager')
  assert.equal(post.method, 'POST')
  assert.equal(post.redirect, 'error')
  const form = new URLSearchParams(post.body)
  assert.equal(form.get('async'), '0')
  assert.deepEqual(JSON.parse(form.get('filelist')), [path, '/a.wav'])
  assert.deepEqual(outcomes.map(r => r.status), ['deleted', 'failed', 'failed'])
})

test('Baidu refuses stale versions, folders or ambiguous metadata and never retries an ambiguous POST', async () => {
  for (const diff of [{ path: '/other.mp3' }, { fs_id: '8' }, { size: 0 }, { server_mtime: 7 },
    { isdir: 1 }, { isdir: undefined }, { md5: 'b'.repeat(32) }]) {
    const calls = []
    const [outcome] = await deleteBaiduFiles([sourceFile], 'mock', async (url, opts) => {
      calls.push(opts)
      return Response.json({ errno: 0, list: [baiduMeta(sourceFile, diff)] })
    })
    assert.equal(calls.length, 1)
    assert.equal(outcome.status, 'failed')
  }
  for (const post of [null, { errno: 0 }, { errno: 0, taskid: 17, info: [{ path, errno: 0 }] },
    { errno: 0, info: [{ path, errno: 0 }, { path, errno: 0 }] }, { errno: 12, info: [{ path: '/other.mp3', errno: 0 }] }]) {
    let writes = 0
    const result = await deleteBaiduFiles([sourceFile], 'mock', async (url, opts) => {
      if (opts.method !== 'POST') return Response.json({ errno: 0, list: [baiduMeta(sourceFile)] })
      ++writes
      if (!post) throw new Error('timeout')
      return Response.json(post)
    })
    assert.equal(writes, 1)
    assert.equal(result[0].status, 'unknown')
  }
})

const encoded = '/dav/root/%E4%B8%93%E8%BE%91/%E6%B5%B7%20%E9%A3%8E%20%231%2B%26%3F%25.mp3'
function davXml({ href = encoded, type = '', size = entry.size, etag = '&quot;version1&quot;', status = 200 } = {}) {
  return '<d:multistatus xmlns:d="DAV:"><d:response><d:href>' + href + '</d:href>' +
    '<d:propstat><d:prop><d:resourcetype>' + type + '</d:resourcetype>' +
    '<d:getlastmodified>' + date + '</d:getlastmodified><d:getcontentlength>' + size + '</d:getcontentlength>' +
    '<d:getetag>' + etag + '</d:getetag></d:prop><d:status>HTTP/1.1 ' + status + ' OK</d:status></d:propstat>' +
    '<d:propstat><d:prop><d:getetag/></d:prop><d:status>HTTP/1.1 404 Not Found</d:status></d:propstat>' +
    '</d:response></d:multistatus>'
}

const indexedDav = { ...davFile, remoteId: davEntries(base, davXml())[0].id }
async function davRun(xml, status = 204, file = indexedDav) {
  const log = []
  const result = await deleteDavFile(file, base, new Headers({ Authorization: 'Basic mock' }), async (url, opts) => {
    log.push([url, opts])
    if (opts.method === 'PROPFIND') return new Response(xml, { status: 207 })
    if (!status) throw new Error('timeout')
    return new Response(null, { status })
  })
  return { log, result }
}

test('DAV paths, namespaces, encoded characters and deletion preconditions', async () => {
  assert.equal(davUrl(base, path), 'https://music.example' + encoded)
  assert.equal(davUrl(base, '/a%23.mp3'), base + 'a%2523.mp3')
  assert.throws(() => davUrl(base, '/../outside.mp3'))
  const xml = davXml()
  const expected = [{ id: indexedDav.remoteId, path, name, isDirectory: false, size: entry.size, modifiedAt: stamp, etag: '"version1"' }]
  assert.deepEqual(davEntries(base, xml), expected)
  assert.deepEqual(davEntries(base, xml.replaceAll('d:', '').replace('xmlns:d=', 'xmlns=')), expected)
  const { result, log } = await davRun(xml)
  assert.equal(result.status, 'deleted')
  assert.deepEqual(log.map(item => item[1].method), ['PROPFIND', 'DELETE'])
  assert.equal(log[0][1].headers.get('Depth'), '0')
  assert.equal(log[1][0], 'https://music.example' + encoded)
  assert.equal(log[1][1].headers.get('If-Match'), '"version1"')
  assert.equal(log[1][1].redirect, 'error')
  const weakXml = davXml({ etag: 'W/&quot;weak&quot;' })
  const weak = await davRun(weakXml, 200, { ...davFile, remoteId: davEntries(base, weakXml)[0].id })
  assert.equal(weak.result.status, 'deleted')
  assert.equal(weak.log[1][1].headers.get('If-Unmodified-Since'), date)
  assert.equal(weak.log[1][1].headers.has('If-Match'), false)
})

test('DAV refuses folders named *.mp3, stale versions, malformed XML and foreign URLs before DELETE', async () => {
  for (const xml of [davXml({ type: '<d:collection/>' }), davXml({ type: '<d:redirectref/>' }), davXml({ size: 0 }),
    davXml({ href: 'https://other.example' + encoded }), davXml({ href: encoded + '/' }), davXml({ status: 403 }),
    davXml({ href: '/dav/root/music%2Fother.mp3' }), davXml({ href: '/outside/song.mp3' }),
    davXml().replace('<d:resourcetype></d:resourcetype>', ''), '<!DOCTYPE x>' + davXml(), '<html/>', '<invalid',
    davXml().replace(date, 'Thu, 12 Nov 2026 14:26:12 GMT')]) {
    const { log, result } = await davRun(xml)
    assert.equal(result.status, 'failed')
    assert.equal(log.length, 1)
  }
  const changed = await davRun(davXml(), 204, { ...indexedDav, etag: '"version2"' })
  assert.equal(changed.log.length, 1)
  for (const status of [0, 202, 207, 302, 404, 412, 403, 500]) {
    const { log, result } = await davRun(davXml(), status)
    assert.equal(log.length, 2)
    assert.equal(result.status, status >= 400 && status < 500 ? 'failed' : 'unknown')
  }
})

test('real CLI and loopback server require authorization, preview IDs, and one explicit confirmation', async t => {
  const { manager, root, library, add, writes } = setup(t, files => files.map((_, i) =>
    i === 0 ? success : { status: 'failed', message: '文件已变更' }))
  const ids = [add(), add({ ...entry, id: '5', name: 'other.mp3', path: '/other.mp3' })]
  const run = (...args) => promisify(execFile)(process.execPath,
    [fileURLToPath(new URL('../../scripts/corner-cli.mjs', import.meta.url)), ...args], {
      env: { ...process.env, HOME: root, CORNER_ENDPOINT_DIR: root, CORNER_DATA_DIR: root }, timeout: 10000
    })
  const stop = startCliServer({ library, endpointDir: root, songInfo: {}, desktop: { cloudDeletion: manager } })
  try {
    for (let i = 0; i < 100 && !existsSync(join(root, 'cli-port')); i++) await delay(20)
    const port = readFileSync(join(root, 'cli-port'), 'utf8').trim()
    const token = readFileSync(join(root, 'cli-token'), 'utf8').trim()
    const post = (body, auth) => fetch('http://127.0.0.1:' + port + '/cloud/delete/preview', {
      method: 'POST', headers: { Authorization: 'Bearer ' + auth }, body: JSON.stringify(body)
    })
    assert.equal((await post({ trackIds: ids }, 'invalid')).status, 401)
    assert.equal((await post({ path }, token)).status, 400)
    assert.equal((await post({ trackIds: ids, ticket: 'x' }, token)).status, 400)
    await assert.rejects(run('--web', 'cloud', 'delete', ...ids), /桌面版/)
    await assert.rejects(run('cloud', 'delete', ...ids, '--yes'), /Usage/)
    await assert.rejects(run('cloud', 'delete', path), /Usage/)
    const dry = await run('cloud', 'delete', ...ids)
    assert.match(dry.stdout, /尚未执行/)
    assert.ok(dry.stdout.includes(path))
    const p = JSON.parse((await run('cloud', 'delete', ...ids, '--json')).stdout)
    assert.deepEqual(p.files.map(f => f.trackId), ids)
    assert.equal(writes.length, 0)
    await assert.rejects(run('cloud', 'delete', '--confirm', p.ticket, '--json'), error => {
      assert.equal(error.code, 1)
      const result = JSON.parse(error.stdout)
      assert.equal(result.deleted.length, 1)
      assert.equal(result.failed.length, 1)
      return true
    })
    await assert.rejects(run('cloud', 'delete', '--confirm', p.ticket), /失效/)
    assert.equal(writes.length, 1)
    assert.equal(library.listTracksPage('cloud', 0, 100).total, 1)
  } finally { stop() }
})

test('DAV rejects a different login, root URL, a replaced ETag and legacy path-only index rows', async t => {
  const { manager, add } = setup(t)
  const trackId = add({ ...entry, id: path }, 'quark')
  assert.throws(() => manager.preview([{ trackId }], 'desktop'), /更新 WebDAV/)
  assert.throws(() => davEntries(base, '<multistatus xmlns="DAV:"/>'))
  assert.throws(() => davEntries(base, davXml({ status: 403 })))
  const malformed = davEntries(base, davXml({ size: 'unknown' }))[0]
  assert.equal(malformed.modifiedAt, 0)
  for (const id of [davEntries(base, davXml(), 'another-user')[0].id,
    davEntries('https://other.example/dav/root', davXml())[0].id,
    davEntries(base, davXml({ etag: '&quot;another-version&quot;' }))[0].id]) {
    const { log, result } = await davRun(davXml(), 204, { ...indexedDav, remoteId: id })
    assert.equal(result.status, 'failed')
    assert.equal(log.length, 1)
  }
})

test('other previews of the same path expire after an uncertain write', async t => {
  const { manager, add, writes } = setup(t, () => [{ status: 'unknown', message: '超时' }])
  const refs = [{ trackId: add() }]
  const one = manager.preview(refs, 'cli')
  const two = manager.preview(refs, 'desktop')
  assert.equal((await manager.confirm(two.ticket, 'desktop')).failed[0].uncertain, true)
  await assert.rejects(manager.confirm(one.ticket, 'cli'), /失效/)
  assert.equal(writes.length, 1)
})

test('stopping a batch waits for the current response and sends no further writes', async t => {
  const gate = Promise.withResolvers()
  const { manager, writes, deleted, progress, library, add } = setup(t, async files => {
    await gate.promise
    return files.map(() => success)
  })
  const refs = Array.from({ length: 54 }, (_, i) => ({ trackId: add({ ...entry, id: String(i + 1), path: '/' + i + '.mp3' }) }))
  const p = manager.preview(refs, 'desktop')
  const pending = manager.confirm(p.ticket, 'desktop')
  assert.equal(progress[0].canStop, true)
  manager.cancel(p.ticket)
  gate.resolve()
  const result = await pending
  assert.equal(writes.length, 1)
  assert.equal(deleted.length, 50)
  assert.equal(result.failed.length, 0)
  assert.equal(result.skipped.length, 4)
  assert.equal(library.listTracksPage('cloud', 0, 100).total, 4)
})

test('a replacement indexed during a request stays visible, including its playlist and queue references', async t => {
  const { manager, library, add, deleted } = setup(t, () => {
    add({ ...entry, size: entry.size + 20 })
    return [success]
  })
  const trackId = add()
  const id = library.createPlaylist('version guard').id
  library.addTrackToPlaylist(id, trackId)
  library.savePlaybackQueue({ tracks: [{ id: trackId }], currentIndex: 0, playOrder: [0], shuffle: false, repeatMode: 'off' })
  const result = await manager.confirm(manager.preview([{ trackId }], 'desktop').ticket, 'desktop')
  assert.match(result.failed[0].message, /记录已经变化/)
  assert.equal(deleted.length, 0)
  assert.equal(library.cloudFileRows([trackId])[0].size, entry.size + 20)
  assert.equal(library.listPlaylistTracks(id).length, 1)
  assert.equal(library.loadPlaybackQueue().tracks.length, 1)
})
