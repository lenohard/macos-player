import test from 'node:test'
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'

// 运行：node --experimental-transform-types --test src/main/playlist-metadata.test.mjs
//
// 隔离集成测试（不是线上验证）：真实 LibraryService + 真实临时 SQLite + 真实 cli-server
// + 真实 scripts/corner-cli.mjs 子进程。仅 electron 平台边界被 stub；所有数据/端点/资产目录
// 都在 mkdtemp 临时目录，不触碰真实 userData，不播放、不下载、不生成音频。

const REPO = resolve(fileURLToPath(new URL('.', import.meta.url)), '../..')
const CLI_SCRIPT = join(REPO, 'scripts/corner-cli.mjs')
const GOOD_COVER = 'https://coverartarchive.org/release/00000000-0000-0000-0000-000000000000/front-500'
const GOOD_COVER_2 = 'https://upload.wikimedia.org/wikipedia/en/a/a9/Example.jpg'

const stubRootSymbol = Symbol.for('corner.test.stubRoot')
const electronStub = `
const app = {
  getPath(name) {
    const base = globalThis[Symbol.for('corner.test.stubRoot')];
    return name === 'appData' ? base + '/appData' : base + '/userData';
  },
  getName: () => 'corner', getVersion: () => '0.0.0-test', setName() {}, setPath() {}, isPackaged: false
};
const shell = { openExternal: async () => {} };
const safeStorage = { isEncryptionAvailable: () => false };
export { app, shell, safeStorage };
export default { app, shell, safeStorage };
`
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'electron') {
      return { url: `data:text/javascript,${encodeURIComponent(electronStub)}`, shortCircuit: true }
    }
    if ((specifier.startsWith('./') || specifier.startsWith('../')) && !/\.[a-z]+$/i.test(specifier)) {
      try { return nextResolve(`${specifier}.ts`, context) } catch {}
    }
    return nextResolve(specifier, context)
  }
})
globalThis.__dirname = join(REPO, 'src/main')
const { openLibraryDatabase } = await import('./library-db.ts')
const { LibraryService } = await import('./library.ts')
const { startCliServer } = await import('./cli-server.ts')
const { stageLinuxCli } = await import('./desktop-cli.ts')

test('AppImage command survives unmount, follows updates and refuses a foreign symlink', { skip: process.platform === 'win32' }, t => {
  const dir = mkdtempSync(join(tmpdir(), 'corner-cli-mount-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const mounted = join(dir, 'mounted')
  const command = join(dir, 'persistent', 'corner-cli.mjs')
  mkdirSync(mounted)
  const script = join(mounted, 'corner-cli.mjs')
  writeFileSync(script, 'v1')
  assert.equal(stageLinuxCli(script, command), command)
  assert.ok(statSync(command).mode & 0o100)
  const first = statSync(command).ino
  stageLinuxCli(script, command)
  assert.equal(statSync(command).ino, first)
  rmSync(mounted, { recursive: true })
  assert.equal(readFileSync(command, 'utf8'), 'v1')
  mkdirSync(mounted)
  writeFileSync(script, 'v2')
  stageLinuxCli(script, command)
  assert.equal(readFileSync(command, 'utf8'), 'v2')
  rmSync(command)
  symlinkSync(script, command)
  assert.throws(() => stageLinuxCli(script, command), /占用/)
  assert.equal(readFileSync(script, 'utf8'), 'v2')
})

// v7（加 cover_url/description 之前的）完整 schema，用于迁移回归；不依赖 git 历史。
const V7_SCHEMA = `
CREATE TABLE schema_meta (version INTEGER NOT NULL);
CREATE TABLE sources (id TEXT PRIMARY KEY, type TEXT NOT NULL, name TEXT NOT NULL);
CREATE TABLE tracks (
  id TEXT PRIMARY KEY, source_id TEXT NOT NULL REFERENCES sources(id), remote_id TEXT, path TEXT NOT NULL,
  title TEXT NOT NULL, artist TEXT, duration_sec REAL, size INTEGER NOT NULL DEFAULT 0,
  modified_at INTEGER NOT NULL DEFAULT 0, md5 TEXT, is_deleted INTEGER NOT NULL DEFAULT 0,
  last_seen_sync INTEGER, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, album TEXT,
  cover_url TEXT, mb_recording_id TEXT, mb_release_id TEXT, mb_artist_id TEXT, mb_score INTEGER,
  mb_identified_at INTEGER, ai_identified_at INTEGER, manual_song_fields INTEGER NOT NULL DEFAULT 0,
  manual_lyrics TEXT, UNIQUE(source_id, path)
);
CREATE UNIQUE INDEX idx_tracks_source_remote ON tracks(source_id, remote_id) WHERE remote_id IS NOT NULL;
CREATE INDEX idx_tracks_source_active ON tracks(source_id, is_deleted, title);
CREATE TABLE library_roots (
  id TEXT PRIMARY KEY, source_id TEXT NOT NULL REFERENCES sources(id), root_path TEXT NOT NULL,
  playlist_id TEXT, last_sync_at INTEGER, last_sync_status TEXT, UNIQUE(source_id, root_path)
);
CREATE TABLE playlists (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
CREATE TABLE playlist_tracks (
  playlist_id TEXT NOT NULL REFERENCES playlists(id) ON DELETE CASCADE,
  track_id TEXT NOT NULL REFERENCES tracks(id), position INTEGER NOT NULL, added_at INTEGER NOT NULL,
  PRIMARY KEY (playlist_id, track_id)
);
CREATE INDEX idx_playlist_tracks_order ON playlist_tracks(playlist_id, position);
CREATE TABLE queue_tracks (position INTEGER PRIMARY KEY, track_id TEXT NOT NULL REFERENCES tracks(id));
CREATE TABLE queue_state (
  id INTEGER PRIMARY KEY CHECK (id = 1), current_index INTEGER NOT NULL DEFAULT -1,
  shuffle INTEGER NOT NULL DEFAULT 0, repeat_mode TEXT NOT NULL DEFAULT 'off', play_order TEXT NOT NULL DEFAULT '[]'
);
CREATE TABLE favorites (track_id TEXT PRIMARY KEY REFERENCES tracks(id) ON DELETE CASCADE, added_at INTEGER NOT NULL);
CREATE TABLE play_history (track_id TEXT NOT NULL REFERENCES tracks(id) ON DELETE CASCADE, played_at INTEGER NOT NULL);
CREATE INDEX idx_play_history_played ON play_history(played_at DESC);
CREATE TABLE song_meta (
  id TEXT PRIMARY KEY, path TEXT NOT NULL UNIQUE, title TEXT NOT NULL, intro TEXT NOT NULL DEFAULT '',
  lyrics TEXT NOT NULL DEFAULT '', lyrics_bilingual TEXT NOT NULL DEFAULT '[]', source TEXT NOT NULL DEFAULT '',
  model TEXT NOT NULL DEFAULT '', found INTEGER NOT NULL DEFAULT 0, reason TEXT, updated_at INTEGER NOT NULL,
  artist TEXT, album TEXT, cover_url TEXT
);
CREATE INDEX idx_song_meta_title ON song_meta(title COLLATE NOCASE);
CREATE TABLE song_info_tasks (
  id TEXT PRIMARY KEY, track_id TEXT, prompt TEXT NOT NULL, path TEXT NOT NULL, title TEXT NOT NULL,
  artist TEXT, source TEXT NOT NULL DEFAULT '', model TEXT NOT NULL, status TEXT NOT NULL,
  started_at INTEGER NOT NULL, finished_at INTEGER, tool_call_count INTEGER NOT NULL DEFAULT 0,
  current_tool TEXT, message TEXT, result_json TEXT
);
CREATE INDEX idx_song_info_tasks_running ON song_info_tasks(track_id, started_at DESC) WHERE status = 'running';
CREATE INDEX idx_song_info_tasks_finished ON song_info_tasks(finished_at DESC) WHERE status != 'running';
INSERT INTO schema_meta (version) VALUES (7);
INSERT INTO sources (id, type, name) VALUES ('local', 'local', '本地音乐'), ('baidu', 'baidu', '百度网盘'), ('quark', 'quark', '夸克网盘');
`

function tempRoot() {
  const dir = mkdtempSync(join(tmpdir(), 'corner-playlist-'))
  globalThis[stubRootSymbol] = dir
  mkdirSync(join(dir, 'appData'), { recursive: true })
  return dir
}

function openDb(dataDir) {
  process.env.CORNER_DATA_DIR = dataDir
  return openLibraryDatabase()
}

async function waitForFile(path, timeoutMs = 5000) {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    if (existsSync(path)) {
      const value = readFileSync(path, 'utf8').trim()
      if (value) return value
    }
    await new Promise(r => setTimeout(r, 25))
  }
  throw new Error(`timeout waiting for ${path}`)
}

/** 启动真实 cli-server；mode 由是否传 desktop ctx 决定（与 src/main/web-service.ts 一致）。 */
async function startServer({ endpointDir, dataDir, mode, resyncLibrary = async () => { throw new Error('unused') } }) {
  const db = openDb(dataDir)
  const library = new LibraryService(db)
  const ctx = { library, endpointDir, songInfo: {} }
  if (mode === 'desktop') {
    ctx.desktop = { sendCommand: async () => true, resyncLibrary, onLibraryChanged: () => {} }
  }
  const stopFn = startCliServer(ctx)
  const port = Number(await waitForFile(join(endpointDir, 'cli-port')))
  const token = (await waitForFile(join(endpointDir, 'cli-token'))).trim()
  let stopped = false
  return {
    mode, endpointDir, dataDir, port, token, library, db,
    stop() {
      if (stopped) return
      stopped = true
      stopFn()
      try { db.close() } catch {}
    }
  }
}

async function api(server, method, path, body) {
  const headers = { Authorization: `Bearer ${server.token}` }
  if (body !== undefined) headers['Content-Type'] = 'application/json'
  const res = await fetch(`http://127.0.0.1:${server.port}${path}`, {
    method, headers, body: body !== undefined ? JSON.stringify(body) : undefined
  })
  const text = await res.text()
  let json = null
  try { json = JSON.parse(text) } catch {}
  return { status: res.status, body: json, text }
}

/** 必须异步：本进程内的真实 HTTP server 需要在子进程运行期间响应 /health 与请求。 */
function runCli(args, { endpointDir, dataDir, home }) {
  return new Promise(resolvePromise => {
    const child = spawn(process.execPath, [CLI_SCRIPT, ...args], {
      env: { ...process.env, CORNER_ENDPOINT_DIR: endpointDir, CORNER_DATA_DIR: dataDir, HOME: home },
      stdio: ['ignore', 'pipe', 'pipe']
    })
    let stdout = '', stderr = '', done = false
    const finish = (status, extra = '') => {
      if (done) return
      done = true
      clearTimeout(timer)
      let json = null
      if (status === 0) try { json = JSON.parse(stdout) } catch {}
      resolvePromise({ status, stdout, stderr: stderr + extra, json })
    }
    child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8')
    child.stdout.on('data', d => { stdout += d })
    child.stderr.on('data', d => { stderr += d })
    child.on('error', err => finish(1, String(err)))
    child.on('close', code => finish(code ?? 1))
    const timer = setTimeout(() => { child.kill('SIGKILL'); finish(1, '\n[test] CLI timeout') }, 20000)
  })
}

function jsonCli(res, label) {
  assert.equal(res.status, 0, `${label} 应成功: stdout=${res.stdout} stderr=${res.stderr}`)
  assert.ok(res.json, `${label} --json 应输出可解析 JSON: ${res.stdout}`)
  return res.json
}

test('桌面 CLI 顺序更新网盘目录，汇报部分失败并跳过歧义路径', async t => {
  const home = tempRoot()
  const opts = { home, endpointDir: join(home, 'desktop-cli'), dataDir: join(home, 'library') }
  mkdirSync(opts.dataDir)
  const calls = []
  const server = await startServer({ ...opts, mode: 'desktop', async resyncLibrary(rootPath) {
    calls.push(rootPath)
    if (rootPath === '/失败') throw new Error('同步失败')
    return { rootPath, playlistId: 'demo', scanned: 5, added: 2, updated: 1, removed: 0 }
  } })
  t.after(() => { server.stop(); rmSync(home, { recursive: true, force: true }) })
  const all = ['library', 'update', '--all', '--json']
  assert.deepEqual(jsonCli(await runCli(all, opts), '空库'), { ok: true, results: [] })
  const add = (source, path) => server.library.upsertLibraryRoot(source, path, server.library.createPlaylist(path).id)
  add('baidu', '/我的 音乐')
  add('quark', '/WebDAV')
  const { ok, results } = jsonCli(await runCli(all, opts), '多网盘')
  assert.equal(ok, true)
  assert.deepEqual(calls.splice(0), ['/我的 音乐', '/WebDAV'])
  assert.deepEqual(results.map(r => [r.sourceId, r.scanned, r.added, r.updated, r.removed]),
    [['baidu', 5, 2, 1, 0], ['quark', 5, 2, 1, 0]])
  add('baidu', '/失败')
  add('quark', '/我的 音乐')
  const partial = await runCli(all, opts)
  assert.equal(partial.status, 1)
  const summary = JSON.parse(partial.stdout)
  assert.equal(summary.ok, false)
  assert.equal(summary.results.filter(r => !r.ok).length, 3)
  assert.deepEqual(calls.splice(0), ['/失败', '/WebDAV'])
  for (const args of [['--web', ...all], [...all, '/WebDAV'], ['library', 'update', '--al']]) {
    assert.equal((await runCli(args, opts)).status, 1)
  }
  assert.deepEqual(calls, [])
  jsonCli(await runCli(['library', 'update', '/WebDAV', '--json'], opts), '单库')
  assert.deepEqual(calls, ['/WebDAV'])
})

function rawDb(dataDir) {
  return new DatabaseSync(join(dataDir, 'library.sqlite'))
}
function playlistRows(dataDir) {
  const db = rawDb(dataDir)
  try { return db.prepare('SELECT * FROM playlists ORDER BY created_at ASC').all() } finally { db.close() }
}
function playlistRowById(dataDir, id) {
  const db = rawDb(dataDir)
  try { return db.prepare('SELECT * FROM playlists WHERE id = ?').get(id) } finally { db.close() }
}
function playlistCount(dataDir) {
  const db = rawDb(dataDir)
  try { return db.prepare('SELECT COUNT(*) AS n FROM playlists').get().n } finally { db.close() }
}

test('v7 旧库迁移到 v8：保留旧歌单与曲目关联，新列 NULL，旧歌单可写新字段', async () => {
  const root = tempRoot()
  try {
    const dataDir = join(root, 'legacy-db')
    mkdirSync(dataDir, { recursive: true })
    const fixture = new DatabaseSync(join(dataDir, 'library.sqlite'))
    fixture.exec(V7_SCHEMA)
    fixture.prepare('INSERT INTO playlists (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)').run('legacy-pl-1', '旧歌单', 1000, 2000)
    fixture.prepare('INSERT INTO tracks (id, source_id, path, title, artist, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run('legacy-tr-1', 'local', '/tmp/legacy/old.mp3', '旧曲目', '旧歌手', 1000, 1000)
    fixture.prepare('INSERT INTO playlist_tracks (playlist_id, track_id, position, added_at) VALUES (?, ?, ?, ?)')
      .run('legacy-pl-1', 'legacy-tr-1', 0, 3000)
    fixture.close()

    const db = openDb(dataDir)
    assert.equal(db.prepare('SELECT version FROM schema_meta LIMIT 1').get().version, 9)
    assert.deepEqual(
      db.prepare('PRAGMA table_info(playlists)').all().map(c => c.name),
      ['id', 'name', 'created_at', 'updated_at', 'cover_url', 'description']
    )
    const lib = new LibraryService(db)
    const legacy = lib.listPlaylists().find(p => p.id === 'legacy-pl-1')
    assert.ok(legacy, '迁移后旧歌单应保留')
    assert.equal(legacy.name, '旧歌单')
    assert.equal(legacy.coverUrl, null)
    assert.equal(legacy.description, null)
    assert.deepEqual(lib.listPlaylistTracks('legacy-pl-1').map(t => t.title), ['旧曲目'])

    const updated = lib.updatePlaylist('legacy-pl-1', { description: '迁移后描述', coverUrl: GOOD_COVER })
    assert.equal(updated.description, '迁移后描述')
    assert.equal(updated.coverUrl, GOOD_COVER)
    db.close()
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('Web 曲目详情读取旧库记录的实际大小，拒绝越界链接，离线时保留记录', async t => {
  const root = realpathSync(tempRoot())
  const music = join(root, 'music')
  mkdirSync(music)
  const previousRoot = process.env.CORNER_MUSIC_DIR
  process.env.CORNER_MUSIC_DIR = music
  const server = await startServer({ endpointDir: join(root, 'ep'), dataDir: join(root, 'data'), mode: 'web' })
  t.after(() => {
    server.stop()
    if (previousRoot === undefined) delete process.env.CORNER_MUSIC_DIR
    else process.env.CORNER_MUSIC_DIR = previousRoot
    rmSync(root, { recursive: true, force: true })
  })
  const file = join(music, 'song.mp3')
  writeFileSync(file, 'fixture')
  utimesSync(file, 1640000000.1234, 1640000000.1234)
  const { id } = server.library.upsertLocalTrack(file)
  const detail = async () => (await api(server, 'GET', `/tracks/${id}`)).body
  assert.equal((await detail()).size, 7)
  assert.equal((await detail()).modifiedAt, Math.trunc(statSync(file).mtimeMs))
  server.db.prepare('UPDATE tracks SET size = 7 WHERE id = ?').run(id)
  assert.equal((await detail()).modifiedAt, Math.trunc(statSync(file).mtimeMs))
  server.db.prepare('UPDATE tracks SET size = 0 WHERE id = ?').run(id)
  assert.equal(server.library.getTrackDetail(id).size, 0)
  rmSync(file)
  writeFileSync(join(root, 'outside.mp3'), 'outside')
  symlinkSync(join(root, 'outside.mp3'), file)
  assert.equal((await detail()).size, 0)
  rmSync(music, { recursive: true })
  assert.equal((await detail()).id, id)
})

test('Web REST：创建/读取/更新描述与封面；省略保持、空值清除；非法输入 400 且无部分写入', async () => {
  const root = tempRoot()
  const webDir = join(root, 'web-data'); mkdirSync(webDir, { recursive: true })
  const webEp = join(root, 'web-ep')
  const server = await startServer({ endpointDir: webEp, dataDir: webDir, mode: 'web' })
  try {
    assert.equal((await api(server, 'GET', '/health')).body.mode, 'web')
    const created = await api(server, 'POST', '/playlists', { name: '  周末歌单  ', description: '  适合周末  ', coverUrl: GOOD_COVER })
    assert.equal(created.status, 201, JSON.stringify(created.body))
    assert.equal(created.body.name, '周末歌单')
    assert.equal(created.body.description, '适合周末')
    assert.equal(created.body.coverUrl, GOOD_COVER)
    const id = created.body.id

    for (const res of [await api(server, 'GET', '/playlists'), await api(server, 'GET', `/playlists/${id}`)]) {
      assert.equal(res.status, 200)
      const item = Array.isArray(res.body) ? res.body.find(p => p.id === id) : res.body
      assert.ok(item)
      assert.equal(item.description, '适合周末')
      assert.equal(item.coverUrl, GOOD_COVER)
    }

    // PATCH 省略字段保持
    const patch1 = await api(server, 'PATCH', `/playlists/${id}`, { description: '新的描述' })
    assert.equal(patch1.status, 200)
    assert.equal(patch1.body.description, '新的描述')
    assert.equal(patch1.body.coverUrl, GOOD_COVER)
    assert.equal(patch1.body.name, '周末歌单')
    const patch2 = await api(server, 'PATCH', `/playlists/${id}`, { coverUrl: GOOD_COVER_2 })
    assert.equal(patch2.status, 200)
    assert.equal(patch2.body.coverUrl, GOOD_COVER_2)
    assert.equal(patch2.body.description, '新的描述')

    // ""/null 清除，互不影响
    const clearCover = await api(server, 'PATCH', `/playlists/${id}`, { coverUrl: '' })
    assert.equal(clearCover.status, 200)
    assert.equal(clearCover.body.coverUrl, null)
    assert.equal(clearCover.body.description, '新的描述')
    const clearDesc = await api(server, 'PATCH', `/playlists/${id}`, { description: null })
    assert.equal(clearDesc.status, 200)
    assert.equal(clearDesc.body.description, null)

    const reset = await api(server, 'PATCH', `/playlists/${id}`, { description: '稳定描述', coverUrl: GOOD_COVER })
    assert.equal(reset.status, 200)

    // name 200 字允许；201 字拒绝
    const name200 = '名'.repeat(200)
    assert.equal((await api(server, 'PATCH', `/playlists/${id}`, { name: name200 })).status, 200)
    assert.equal((await api(server, 'PATCH', `/playlists/${id}`, { name: '名'.repeat(201) })).status, 400)

    const countBefore = playlistCount(webDir)
    const rowBefore = playlistRowById(webDir, id)
    const tooLongDesc = '字'.repeat(2001)
    const badInputs = [
      ['非白名单 https 主机', { coverUrl: 'https://evil.example.com/cover.jpg' }],
      ['http 协议', { coverUrl: 'http://coverartarchive.org/release/x/front-500' }],
      ['javascript 协议', { coverUrl: 'javascript:alert(1)' }],
      ['data 协议', { coverUrl: 'data:image/png;base64,AAAA' }],
      ['白名单主机带端口', { coverUrl: 'https://coverartarchive.org:8443/x.jpg' }],
      ['白名单主机带 userinfo', { coverUrl: 'https://user:pass@coverartarchive.org/x.jpg' }],
      ['封面超长', { coverUrl: `https://coverartarchive.org/${'a'.repeat(2000)}` }],
      ['coverUrl 非 string', { coverUrl: 123 }],
      ['coverUrl object', { coverUrl: { url: GOOD_COVER } }],
      ['description 非 string', { description: { text: 'x' } }],
      ['name 非 string', { name: 123 }],
      ['描述超长', { description: tooLongDesc }],
      ['name 空白', { name: '   ' }],
      ['无任何可识别字段', { unknownField: 1 }],
      ['合法 description + 非法 coverUrl（不得部分写入）', { description: '不应写入', coverUrl: 'https://evil.example.com/x.jpg' }],
      ['合法 description + name 超长（不得部分写入）', { description: '不应写入', name: '名'.repeat(201) }]
    ]
    for (const [label, body] of badInputs) {
      const res = await api(server, 'PATCH', `/playlists/${id}`, body)
      assert.equal(res.status, 400, `${label}: 期望 400，实际 ${res.status} ${res.text}`)
      assert.ok(res.body?.error, `${label}: 应返回 {error}`)
      const after = playlistRowById(webDir, id)
      assert.deepEqual({ ...after }, { ...rowBefore }, `${label}: 失败 PATCH 不得写入任何字段`)
    }
    for (const [label, body] of [
      ['创建带非法封面', { name: '非法封面', coverUrl: 'https://evil.example.com/x.jpg' }],
      ['创建带超长描述', { name: '非法描述', description: tooLongDesc }],
      ['创建 name 超长', { name: '名'.repeat(201) }],
      ['创建 coverUrl 非 string', { name: '类型错', coverUrl: 123 }]
    ]) {
      const res = await api(server, 'POST', '/playlists', body)
      assert.equal(res.status, 400, `${label}: ${res.status} ${res.text}`)
      assert.equal(playlistCount(webDir), countBefore, `${label}: 失败创建不得写入歌单`)
    }

    assert.equal((await api(server, 'PATCH', '/playlists/does-not-exist', { description: 'x' })).status, 404)
    assert.equal((await fetch(`http://127.0.0.1:${server.port}/playlists`)).status, 401)

    // PUT 与 PATCH 同义
    const put = await api(server, 'PUT', `/playlists/${id}`, { name: '周末歌单2' })
    assert.equal(put.status, 200)
    assert.equal(put.body.name, '周末歌单2')
    assert.equal(put.body.description, '稳定描述')
    assert.equal(put.body.coverUrl, GOOD_COVER)

    // 关闭重开后持久化
    server.stop()
    const db2 = openDb(webDir)
    const reopened = new LibraryService(db2).listPlaylists().find(p => p.id === id)
    assert.equal(reopened.description, '稳定描述')
    assert.equal(reopened.coverUrl, GOOD_COVER)
    db2.close()
  } finally {
    server.stop()
    rmSync(root, { recursive: true, force: true })
  }
})

test('Web 与 Agent 共用同一 Web SQLite：Web REST 与 corner --web 交叉读写；桌面库隔离且不 fallback', async () => {
  const root = tempRoot()
  const webDir = join(root, 'web-server-library'); mkdirSync(webDir, { recursive: true })
  const webEp = join(root, 'web-endpoint')
  const desktopDir = join(root, 'desktop-userData'); mkdirSync(desktopDir, { recursive: true })
  const desktopEp = join(root, 'desktop-endpoint')

  const web = await startServer({ endpointDir: webEp, dataDir: webDir, mode: 'web' })
  let webId
  try {
    // CLI --web 创建（封面+描述） → Web REST 读到同一行
    const created = jsonCli(await runCli([
      '--web', 'playlist', 'create', 'Agent 创建的歌单', '--cover-url', GOOD_COVER, '--description', '来自 Agent CLI', '--json'
    ], { endpointDir: webEp, dataDir: webDir, home: root }), 'corner --web playlist create')
    webId = created.id
    assert.equal(created.name, 'Agent 创建的歌单')
    assert.equal(created.coverUrl, GOOD_COVER)
    assert.equal(created.description, '来自 Agent CLI')

    const seenByWeb = (await api(web, 'GET', '/playlists')).body.find(p => p.id === webId)
    assert.ok(seenByWeb, 'Web 列表应看到 CLI --web 创建的歌单')
    assert.equal(seenByWeb.coverUrl, GOOD_COVER)
    assert.equal(seenByWeb.description, '来自 Agent CLI')

    // Web REST 编辑 → CLI --web 读回
    const webEdit = await api(web, 'PATCH', `/playlists/${webId}`, { description: 'Web 页面改的描述', coverUrl: GOOD_COVER_2 })
    assert.equal(webEdit.status, 200)
    const seenByCli = jsonCli(await runCli(['--web', 'playlists', '--json'], { endpointDir: webEp, dataDir: webDir, home: root }), 'corner --web playlists')
      .find(p => p.id === webId)
    assert.equal(seenByCli.description, 'Web 页面改的描述')
    assert.equal(seenByCli.coverUrl, GOOD_COVER_2)

    // CLI --web edit 参数：省略保持 / 清除 / 重设
    const edited = jsonCli(await runCli([
      '--web', 'playlist', 'edit', webId, '--name', 'Agent 改名', '--description', 'Agent 改的描述', '--json'
    ], { endpointDir: webEp, dataDir: webDir, home: root }), 'corner --web playlist edit')
    assert.equal(edited.name, 'Agent 改名')
    assert.equal(edited.description, 'Agent 改的描述')
    assert.equal(edited.coverUrl, GOOD_COVER_2, '省略封面应保持')
    const cleared = jsonCli(await runCli([
      '--web', 'playlist', 'edit', webId, '--clear-cover', '--json'
    ], { endpointDir: webEp, dataDir: webDir, home: root }), 'corner --web playlist edit --clear-cover')
    assert.equal(cleared.coverUrl, null)
    assert.equal(cleared.description, 'Agent 改的描述')
    const resetCover = jsonCli(await runCli([
      '--web', 'playlist', 'edit', webId, '--cover-url', GOOD_COVER, '--json'
    ], { endpointDir: webEp, dataDir: webDir, home: root }), 'corner --web playlist edit --cover-url')
    assert.equal(resetCover.coverUrl, GOOD_COVER)
    const clearedDesc = jsonCli(await runCli([
      '--web', 'playlist', 'edit', webId, '--clear-description', '--json'
    ], { endpointDir: webEp, dataDir: webDir, home: root }), 'corner --web playlist edit --clear-description')
    assert.equal(clearedDesc.description, null)
    assert.equal(clearedDesc.coverUrl, GOOD_COVER)

    // CLI 严格解析：错误均 exit≠0、stderr 报错、不写库
    const countBeforeErrors = playlistCount(webDir)
    const errorCases = [
      ['非法封面', ['--web', 'playlist', 'edit', webId, '--cover-url', 'https://evil.example.com/x.jpg']],
      ['edit 无编辑项', ['--web', 'playlist', 'edit', webId]],
      ['create 末尾缺值', ['--web', 'playlist', 'create', '缺值1', '--description']],
      ['create 缺值后紧跟另一 flag', ['--web', 'playlist', 'create', '缺值2', '--description', '--cover-url', GOOD_COVER]],
      ['create 未知 flag', ['--web', 'playlist', 'create', '未知', '--bogus', 'x']],
      ['create 无名称', ['--web', 'playlist', 'create', '--description', 'x']],
      ['edit 额外位置参数', ['--web', 'playlist', 'edit', webId, 'extra', '--description', 'x']],
      ['edit 末尾缺值', ['--web', 'playlist', 'edit', webId, '--name']]
    ]
    for (const [label, args] of errorCases) {
      const res = await runCli(args, { endpointDir: webEp, dataDir: webDir, home: root })
      assert.notEqual(res.status, 0, `${label}: 应非 0 退出 (stdout=${res.stdout} stderr=${res.stderr})`)
      assert.ok(res.stderr.trim().length > 0, `${label}: 应在 stderr 给出错误`)
      assert.equal(playlistCount(webDir), countBeforeErrors, `${label}: 不应创建/删除歌单`)
      const row = playlistRowById(webDir, webId)
      assert.equal(row.name, 'Agent 改名', `${label}: 不应修改名称`)
      assert.equal(row.description, null, `${label}: 不应修改描述`)
      assert.equal(row.cover_url, GOOD_COVER, `${label}: 不应修改封面`)
    }

    // 默认 desktop CLI 误指向 web 端点 → 拒绝、不 fallback、不写库
    const desktopOnWeb = await runCli(['playlist', 'create', '不应创建'], { endpointDir: webEp, dataDir: desktopDir, home: root })
    assert.notEqual(desktopOnWeb.status, 0, 'desktop CLI 对 web 端点应拒绝')
    assert.equal(playlistCount(webDir), 1, '拒绝后 web 库不得多出歌单')
    assert.equal(existsSync(join(desktopDir, 'library.sqlite')), false, '拒绝后不得创建桌面库')
  } finally {
    web.stop()
  }

  const desktop = await startServer({ endpointDir: desktopEp, dataDir: desktopDir, mode: 'desktop' })
  try {
    assert.equal((await api(desktop, 'GET', '/health')).body.mode, 'desktop')
    const created = jsonCli(await runCli([
      'playlist', 'create', '桌面歌单', '--cover-url', GOOD_COVER_2, '--description', '桌面描述', '--json'
    ], { endpointDir: desktopEp, dataDir: desktopDir, home: root }), 'corner playlist create (desktop)')
    assert.equal(created.name, '桌面歌单')
    assert.equal(created.coverUrl, GOOD_COVER_2)
    assert.equal(created.description, '桌面描述')

    const desktopRows = playlistRows(desktopDir)
    assert.equal(desktopRows.length, 1)
    assert.equal(desktopRows.some(r => r.id === webId), false, '桌面库不得混入 Web 歌单')
    assert.equal(playlistRows(webDir).some(r => r.name === '桌面歌单'), false, 'Web 库不得混入桌面歌单')

    // --web CLI 误指向 desktop 端点 → 拒绝、不 fallback、不写桌面库
    const webOnDesktop = await runCli(['--web', 'playlist', 'create', '不应创建'], { endpointDir: desktopEp, dataDir: webDir, home: root })
    assert.notEqual(webOnDesktop.status, 0, '--web CLI 对 desktop 端点应拒绝')
    assert.equal(playlistCount(desktopDir), 1, '拒绝后桌面库不得多出歌单')
    assert.equal(playlistCount(webDir), 1, 'web 库仍应只有 1 个歌单')
  } finally {
    desktop.stop()
    rmSync(root, { recursive: true, force: true })
  }
})

test('备份导出/导入保留歌单描述与封面', () => {
  const root = tempRoot()
  try {
    const dirA = join(root, 'a'); mkdirSync(dirA, { recursive: true })
    const dirB = join(root, 'b'); mkdirSync(dirB, { recursive: true })
    const dbA = openDb(dirA)
    const libA = new LibraryService(dbA)
    libA.createPlaylist('备份歌单', { description: '备份描述', coverUrl: GOOD_COVER })
    const exported = JSON.parse(JSON.stringify(libA.exportUserData()))
    dbA.close()
    const item = exported.playlists.find(p => p.name === '备份歌单')
    assert.ok(item, '导出应包含歌单')
    assert.equal(item.description, '备份描述')
    assert.equal(item.coverUrl, GOOD_COVER)

    const dbB = openDb(dirB)
    const libB = new LibraryService(dbB)
    libB.importUserData(exported)
    const imported = libB.listPlaylists().find(p => p.name === '备份歌单')
    assert.ok(imported, '导入后应存在同名歌单')
    assert.equal(imported.description, '备份描述')
    assert.equal(imported.coverUrl, GOOD_COVER)
    dbB.close()
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
