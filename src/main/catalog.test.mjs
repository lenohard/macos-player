import test from 'node:test'
import assert from 'node:assert/strict'
import { request } from 'node:http'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { gunzipSync } from 'node:zlib'

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'electron') {
      return { url: 'data:text/javascript,export const app={getPath:()=>process.env.CORNER_DATA_DIR},shell={}', shortCircuit: true }
    }
    if (specifier.startsWith('.') && !/\.[cm]?[jt]s$/.test(specifier) && context.parentURL?.endsWith('.ts')) {
      const candidate = new URL(specifier + '.ts', context.parentURL)
      if (existsSync(fileURLToPath(candidate))) return { url: candidate.href, shortCircuit: true }
    }
    return nextResolve(specifier, context)
  }
})
const { openLibraryDatabase } = await import('./library-db.ts')
const { LibraryService } = await import('./library.ts')
const { MetadataMirror } = await import('./metadata-mirror.ts')
const { CatalogLibrary } = await import('./catalog-library.ts')
const { catalogHost, catalogData, catalogKey, catalogRevision, catalogIndexRevision, CATALOG_PREFIX } = await import('./catalog-protocol.ts')
const { createCatalogServer } = await import('./catalog-service.ts')
const { CatalogClient } = await import('./catalog-client.ts')
const { verifyCatalogOwner } = await import('./catalog-owner.ts')

const host = 'music.example.ts.net'
const entry = { id: '12345678901234567', name: 'One.mp3', path: '/cloud/One.mp3', size: 60000, modifiedAt: 1000 }
const target = { ...entry, remoteId: entry.id }
const key = catalogKey(target)
const art = 'b'.repeat(64)
const jpeg = Buffer.from([255, 216, 255, 221])
const webId = '0b8ddd21-d785-44f3-8a5a-90728fbd3f44'
const basic = { kind: 'song', title: 'Example', artist: 'Artist', album: 'Album', kindSource: 'web', sampleCount: 3,
  source: 'catalog', coverKey: art, durationSec: 240, lyrics: 'alpha\nbeta', audioIssue: 'shortened',
  evidence: { measured: true, issueReason: 'header', headerDuration: 300,
    soniox: { starts: [0, 1000], recordedAt: 123, language: 'en', status: 'ready', confidence: 0.9 },
    sharedInfo: { intro: 'Info', lines: [], updatedAt: 23 } } }

function fixture(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'corner-catalog-')))
  process.env.CORNER_DATA_DIR = dir
  const db = openLibraryDatabase()
  t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }) })
  const library = new LibraryService(db)
  function add(item = entry) {
    const id = library.upsertBaiduTrack(item, 1).trackId
    return library.metadataTargets('desktop').find(x => x.id === id)
  }
  return { db, library, dir, add }
}

async function finish(mirror) {
  for (let n = 0; n < 1000 && mirror.status().running; n++) await delay(5)
  assert.equal(mirror.status().running, false)
}

test('Tailscale metadata address allows only HTTPS Serve on the fixed route, without secrets', () => {
  for (const v of [host, 'https://' + host + '/', 'https://' + host + '/corner-catalog/', host.toUpperCase()]) {
    assert.equal(catalogHost(v), host)
  }
  for (const v of ['http://' + host, host + ':8987', 'localhost', '127.0.0.1', 'https://me@' + host,
    host + '/music', host + '?token=x', host + '.invalid', 'foo.ts.net', 'https://' + host + '/hub/', null, {}]) {
    assert.throws(() => catalogHost(v))
  }
  assert.equal(catalogKey({ ...target, path: '/elsewhere.mp3' }), key)
  for (const change of [{ modifiedAt: 1001 }, { remoteId: '12345678901234568' }, { size: 59999 }]) {
    assert.notEqual(catalogKey({ ...target, ...change }), key)
  }
  for (const change of [{ remoteId: 123 }, { remoteId: 'unknown' }, { size: 0 }, { modifiedAt: -1 }]) {
    assert.equal(catalogKey({ ...target, ...change }), null)
  }
})

test('only exported, typed recording fields cross the boundary, including timing and artwork', () => {
  const data = catalogData({ ...basic, path: '/private/path', remoteId: entry.id, contentMd5: 'a'.repeat(32),
    url: 'file:///private/path', coverUrl: 'https://p1.music.126.net/x?access_token=hidden', hasDraft: true,
    evidence: { ...basic.evidence, clipReplacement: 999, mirroredContent: 'hidden', longerWebId: webId,
      soniox: { ...basic.evidence.soniox, token: 'hidden' }, sharedInfo: { ...basic.evidence.sharedInfo, more: 'hidden' } } })
  assert.deepEqual(data.evidence.soniox.starts, [0, 1000])
  assert.doesNotMatch(JSON.stringify(data), /token|hidden|private|longerWebId|clipReplacement|hasDraft|contentMd5|remoteId/)
  assert.equal(catalogData({ ...basic, lyrics: 'one' }).evidence.soniox, undefined)
  assert.equal(catalogData({ ...basic, artist: '/Volumes/drive/t' }).artist, undefined)
  assert.equal(catalogData({ ...basic, kind: 'invalid' }), null)
  assert.equal(catalogRevision(data), catalogRevision(catalogData(JSON.parse(JSON.stringify(data)))))
})

test('owner check binds the Serve identity to the active macOS router and both TCP sockets', async () => {
  const req = { headers: { 'tailscale-user-login': 'owner', host, 'x-corner-source-port': '11222' },
    socket: { remoteAddress: '127.0.0.1', localPort: 8987, remotePort: 22333 } }
  const status = { BackendState: 'Running', Self: { UserID: 3, DNSName: host + '.' }, User: { 3: { LoginName: 'owner' } } }
  const run = async (file, args) => {
    if (file.endsWith('/tailscale')) return JSON.stringify(status)
    if (file.endsWith('/launchctl')) return '111 0 com.user.path-router'
    if (file.endsWith('/ps')) return ' 0 222 /Library/SystemExtensions/ab-cd/io.tailscale.ipn.macsys.network-extension.systemextension/Contents/MacOS/io.tailscale.ipn.macsys.network-extension'
    if (file.endsWith('/nettop')) {
      const pid = args[args.indexOf('-p') + 1]
      return 'header\nname.' + pid + ',,\ntcp4 127.0.0.1:' + (pid === '222' ? '11222<->127.0.0.1:8990' : '22333<->127.0.0.1:8987') + ',Established,'
    }
    throw Error('Unexpected command')
  }
  assert.equal(await verifyCatalogOwner(req, run), true)
  for (const change of [{ 'tailscale-user-login': 'other' }, { host: 'another.example.ts.net' }, { 'x-corner-source-port': '12345' }]) {
    assert.equal(await verifyCatalogOwner({ ...req, headers: { ...req.headers, ...change } }, run), false)
  }
  status.Self.Tags = ['tag:server']
  assert.equal(await verifyCatalogOwner(req, run), false)
})

test('publisher reads only versioned matches under one root and skips relayed entries, stale versions and deletions', async t => {
  const { db, dir, library, add } = fixture(t)
  const pair = add()
  const web = { ...basic, webId, revision: 1 }
  assert.ok(library.applyCloudMetadata(pair, web, web))
  const covers = join(dir, 'covers')
  mkdirSync(covers)
  writeFileSync(join(covers, art + '.jpg'), jpeg)
  const publisher = new CatalogLibrary(join(dir, 'library.sqlite'), '/cloud', [covers])
  t.after(() => publisher.close())
  function extra(id, path, source = web) {
    const row = add({ ...entry, id, path })
    assert.ok(library.applyCloudMetadata(row, source, source))
    return row
  }
  extra('2', '/cloud-other/One.mp3')
  extra('3', '/cloud/Relay.mp3', { ...web, webId: CATALOG_PREFIX + key })
  const stale = extra('4', '/cloud/Stale.mp3')
  const deleted = extra('5', '/cloud/Deleted.mp3')
  db.prepare('UPDATE tracks SET is_deleted=1 WHERE id=?').run(deleted.id)
  db.prepare('UPDATE tracks SET modified_at=modified_at+1 WHERE id=?').run(stale.id)
  const index = publisher.current()
  assert.equal(index.entries.length, 1)
  assert.equal(index.entries[0][0], key)
  assert.equal(index.rows.get(key).lyrics, basic.lyrics)
  assert.deepEqual(await publisher.thumbnail(key, art.slice(0, 16)), jpeg)
  assert.equal(await publisher.thumbnail(key, '0'.repeat(16)), null)
  assert.equal(await publisher.thumbnail('a'.repeat(64), art.slice(0, 16)), null)
  db.exec('UPDATE tracks SET updated_at = updated_at + 300')
  assert.equal(publisher.current().revision, index.revision)
  await library.editTrack(pair.id, { title: 'Corrected', artist: basic.artist, lyrics: 'Edited' })
  const next = publisher.current()
  assert.notEqual(next.revision, index.revision)
  assert.equal(next.rows.get(key).title, 'Corrected')
  assert.equal(next.rows.get(key).lyrics, 'Edited')
  assert.equal(next.rows.get(key).evidence.soniox, undefined)
  assert.throws(() => publisher.database.exec('DELETE FROM tracks'))
})

async function pair(t) {
  let data = catalogData(basic)
  let published = true
  const fixture = {
    current: () => {
      const entries = published ? [[key, catalogRevision(data)]] : []
      return { revision: catalogIndexRevision(entries), entries, rows: published ? new Map([[key, data]]) : new Map() }
    },
    thumbnail: async (id, version) => id === key && version === art.slice(0, 16) ? jpeg : null
  }
  let allowed = true
  const server = createCatalogServer(fixture, { host, basePath: '/corner-catalog', verify: async () => allowed })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => { server.closeAllConnections(); server.close() })
  const calls = []
  let online = true
  const send = async (url, options) => {
    if (!online) throw Error('offline')
    const path = new URL(url).pathname
    calls.push({ path, body: options.body })
    return new Promise((resolve, reject) => {
      const headers = { host, 'tailscale-user-login': 'owner', ...options.headers }
      const req = request({ path, hostname: '127.0.0.1', port: server.address().port, method: options.method, headers }, res => {
        const parts = []
        res.on('data', bytes => parts.push(bytes))
        res.once('end', () => {
          const body = Buffer.concat(parts)
          resolve(new Response(res.headers['content-encoding'] === 'gzip' ? gunzipSync(body) : body,
            { status: res.statusCode, headers: res.headers }))
        })
        res.once('error', reject)
      })
      req.on('error', reject)
      req.end(options.body)
    })
  }
  return { calls, send, fixture, allow(v) { allowed = v }, online(v) { online = v },
    change(v) { data = catalogData(v) },
    remove() { published = false } }
}

test('catalog HTTP handler exposes no control or audio routes and rejects unauthenticated and browser requests', async t => {
  const { send, allow } = await pair(t)
  const headers = { 'x-corner-catalog': '1', 'content-type': 'application/json' }
  const go = (path, extra = {}, body = '{}') => send('https://' + host + path, {
    method: 'POST', headers: { ...headers, ...extra }, body })
  const session = '/corner-catalog/v1/session'
  assert.equal((await go('/corner-catalog/v1/index')).status, 401)
  assert.equal((await go('/corner-catalog/v1/cover')).status, 401)
  assert.equal((await go('/corner-catalog/internal/shared-identification/v2')).status, 404)
  assert.equal((await go('/corner-catalog/v1/audio')).status, 404)
  assert.equal((await go('/v1/session')).status, 404)
  assert.equal((await go(session, { origin: 'https://' + host })).status, 403)
  assert.equal((await go(session, { cookie: 'browser=1' })).status, 403)
  assert.equal((await go(session, { host: 'different.example.ts.net' })).status, 403)
  assert.equal((await go(session, {}, JSON.stringify({ value: 'a'.repeat(18000) }))).status, 400)
  allow(false)
  assert.equal((await go(session)).status, 403)
  allow(true)
  const auth = await (await go(session)).json()
  assert.equal(auth.protocol, 1)
  const bearer = { authorization: 'Bearer ' + auth.token }
  assert.equal((await go('/corner-catalog/v1/index', { ...bearer, 'tailscale-user-login': 'other' })).status, 401)
  assert.equal((await go('/corner-catalog/v1/metadata', bearer, JSON.stringify({ keys: Array(97).fill(key) }))).status, 400)
  assert.equal((await go('/corner-catalog/v1/cover', bearer, '{"key":"../private"}')).status, 400)
  for (const path of ['/', '/corner-catalog']) {
    const response = await send('https://' + host + path, { method: 'GET' })
    assert.equal(response.status, 301)
    assert.equal(response.headers.get('location'), '/corner-catalog/')
  }
})

test('another desktop imports versioned Baidu objects, preserves manual fields, caches covers, reopens offline and disconnects', async t => {
  const net = await pair(t)
  const { dir, library, add } = fixture(t)
  const primary = add({ ...entry, path: '/elsewhere/Test.mp3', name: 'Test.mp3' })
  const other = add({ ...entry, id: '22' })
  const build = () => new MetadataMirror(library, async () => { throw Error('local Web offline') },
    dir, () => {}, h => new CatalogClient(h, net.send))
  let mirror = build()
  t.after(() => mirror.close())
  net.allow(false)
  await assert.rejects(mirror.setMetadataHost(host), /授权/)
  assert.equal(mirror.status().catalogHost, null)
  assert.equal(existsSync(join(dir, 'catalog-client')), false)
  net.allow(true)
  mirror.setLocalPlayback(true)
  await mirror.setMetadataHost(host)
  await finish(mirror)
  assert.throws(() => mirror.setLocalPlayback(true))
  assert.equal(mirror.status().preferLocalPlayback, false)
  assert.equal(mirror.status().matched, 1)
  assert.equal(mirror.status().applied, 1)
  assert.equal(mirror.status().total, 2)
  assert.equal(readFileSync(join(dir, 'catalog-client'), 'utf8'), host)
  const first = library.getTrackDetail(primary.id)
  assert.equal(first.viaTailscale, true)
  assert.equal(first.title, basic.title)
  assert.equal(first.localLyrics, basic.lyrics)
  assert.deepEqual(first.soniox.starts, [0, 1000])
  assert.equal(first.audioIssue, 'shortened')
  assert.equal(first.playbackUrl, 'app-media://' + primary.id + '/audio')
  assert.equal(library.getSongMeta(primary.id).intro, 'Info')
  assert.equal(library.getTrackDetail(other.id).fromWeb, undefined)
  assert.deepEqual(await mirror.thumbnail(primary.id, art.slice(0, 16)), jpeg)
  await mirror.sync()
  await mirror.sync(true)
  assert.equal(net.calls.filter(c => c.path.endsWith('/metadata')).length, 1)
  assert.doesNotMatch(JSON.stringify(net.calls), /Test\.mp3|12345678901234567|elsewhere|local-library/)
  mirror.close()
  net.online(false)
  mirror = build()
  await mirror.sync()
  assert.equal(mirror.status().connected, false)
  assert.equal(mirror.status().catalogHost, host)
  assert.deepEqual(await mirror.thumbnail(primary.id, art.slice(0, 16)), jpeg)
  assert.equal(library.getTrackDetail(primary.id).localLyrics, basic.lyrics)
  await assert.rejects(mirror.setMetadataHost('other.example.ts.net'), /连接失败/)
  assert.equal(mirror.status().catalogHost, host)
  await library.editTrack(primary.id, { title: 'Pinned', artist: 'Artist', lyrics: 'My text', kind: 'instrumental' })
  net.online(true)
  net.change({ ...basic, title: 'New', album: 'New album', lyrics: 'Changed', coverKey: undefined })
  await mirror.sync()
  const updated = library.getTrackDetail(primary.id)
  assert.equal(updated.album, 'New album')
  assert.equal(updated.title, 'Pinned')
  assert.equal(updated.manualLyrics, 'My text')
  assert.equal(updated.kind, 'instrumental')
  assert.equal(updated.coverUrl, null)
  assert.equal(mirror.status().applied, 1)
  net.remove()
  await mirror.sync()
  assert.equal(mirror.status().retained, 1)
  assert.equal(library.getTrackDetail(primary.id).album, 'New album')
  await mirror.setMetadataHost(null)
  await finish(mirror)
  assert.equal(mirror.status().catalogHost, null)
  assert.equal(mirror.status().preferLocalPlayback, true)
  assert.equal(existsSync(join(dir, 'catalog-client')), false)
})

test('publisher cannot accidentally connect to itself and a changing Baidu version cannot inherit the response', async t => {
  const net = await pair(t)
  const { dir, library, add } = fixture(t)
  const track = add()
  const build = () => new MetadataMirror(library, async () => { throw Error('offline') },
    dir, () => {}, h => new CatalogClient(h, async (url, args) => {
      if (url.endsWith('/metadata')) add({ ...entry, modifiedAt: 1001 })
      return net.send(url, args)
    }))
  const mirror = build()
  t.after(() => mirror.close())
  await mirror.setMetadataHost(host)
  await finish(mirror)
  assert.equal(mirror.status().applied, 0)
  assert.equal(mirror.status().errors, 1)
  assert.equal(library.getTrackDetail(track.id).localLyrics, null)
  await mirror.sync()
  assert.equal(mirror.status().matched, 0)
  writeFileSync(join(dir, 'catalog-publisher'), host)
  const publisher = build()
  t.after(() => publisher.close())
  assert.equal(publisher.status().catalogHost, null)
  await assert.rejects(publisher.setMetadataHost(host), /共享资料/)
})

test('client retries an expired in-memory session and refuses malformed inventory and untrusted responses', async t => {
  let attempt = 0
  const client = new CatalogClient(host, async (url, options) => {
    assert.equal(options.redirect, 'error')
    assert.equal(options.credentials, 'omit')
    if (url.endsWith('session')) return Response.json({ protocol: 1, token: String(++attempt).repeat(64) })
    if (attempt === 1) return new Response(null, { status: 401 })
    assert.equal(options.headers.authorization, 'Bearer ' + '2'.repeat(64))
    if (url.endsWith('cover')) return new Response(jpeg, { headers: { 'content-type': 'audio/mpeg' } })
    return Response.json({ revision: key, entries: [[key, 2], [key, 3]] })
  })
  t.after(() => client.close())
  await assert.rejects(client.index(), /无效/)
  assert.equal(attempt, 2)
  assert.equal(await client.thumbnail(key, art.slice(0, 16)), null)
})

test('restart and manual recheck reuse only a host-confirmed, intact index; no token or song data on disk', async t => {
  const net = await pair(t)
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'corner-index-')))
  t.after(() => rmSync(dir, { force: true, recursive: true }))
  const file = join(dir, 'catalog-client.index')
  const first = new CatalogClient(host, net.send)
  await first.probe()
  assert.equal(existsSync(file), false)
  assert.deepEqual(JSON.parse(net.calls.at(-1).body), { probe: true })
  const one = await first.index(undefined, file)
  assert.equal(one.entries.size, 1)
  const stored = JSON.parse(readFileSync(file, 'utf8'))
  assert.deepEqual(Object.keys(stored), ['host', 'revision', 'entries'])
  assert.equal(stored.host, host)
  first.close()
  const resumed = new CatalogClient(host, net.send)
  const two = await resumed.index(undefined, file)
  assert.deepEqual(JSON.parse(net.calls.at(-1).body), { revision: one.revision })
  assert.deepEqual(two.entries, one.entries)
  await resumed.index(undefined, file)
  assert.deepEqual(JSON.parse(net.calls.at(-1).body), { revision: one.revision })
  resumed.close()
  for (const invalid of [{ ...stored, host: 'different.example.ts.net' }, { ...stored, entries: [] }]) {
    writeFileSync(file, JSON.stringify(invalid))
    const repair = new CatalogClient(host, net.send)
    assert.deepEqual((await repair.index(undefined, file)).entries, one.entries)
    assert.deepEqual(JSON.parse(net.calls.at(-1).body), {})
    repair.close()
  }
})

test('switching away during a slow transfer discards its late response', async t => {
  const net = await pair(t)
  const { dir, library, add } = fixture(t)
  const primary = add()
  let unblock, fetching
  const pending = new Promise(resolve => { unblock = resolve })
  const started = new Promise(resolve => { fetching = resolve })
  const mirror = new MetadataMirror(library, async () => { throw Error('no local Web') }, dir, () => {},
    h => new CatalogClient(h, async (url, args) => {
      if (url.endsWith('metadata')) { fetching(); await pending }
      return net.send(url, args)
    }))
  t.after(() => mirror.close())
  await mirror.setMetadataHost(host)
  await started
  await mirror.setMetadataHost(null)
  unblock()
  await finish(mirror)
  assert.equal(mirror.status().catalogHost, null)
  assert.equal(library.getTrackDetail(primary.id).localLyrics, null)
  assert.equal(existsSync(join(dir, 'catalog-client.index')), false)
})

test('a v9 publisher sees verified research after a lookup, strips private fields and ignores stale versions', t => {
  const { db, dir, library, add } = fixture(t)
  const pair = add()
  const web = { ...basic, webId, revision: 5 }
  assert.ok(library.applyCloudMetadata(pair, web, web))
  assert.equal(db.prepare("SELECT 1 FROM sqlite_master WHERE name='song_research'").get(), undefined)
  const publisher = new CatalogLibrary(join(dir, 'library.sqlite'), '/cloud', [])
  t.after(() => publisher.close())
  const old = publisher.current()
  assert.equal(old.rows.get(key).evidence.sharedInfo.research, undefined)
  const research = { language: 'Test', label: '/Users/private/token', meaning: 'About the song', lyricSearch: 'linked',
    sources: [
      { url: 'https://music.apple.com/us/song/studio/123?utm_source=hidden', topic: 'recording', title: 'Public', via: 'page' },
      { url: 'http://127.0.0.1/internal', title: 'Secret', topic: 'lyrics', via: 'search' },
      { url: 'https://genius.com/Artist-study-lyrics', title: 'Study', topic: 'lyrics', via: 'page' }
    ] }
  library.upsertSongMeta({ path: pair.path, title: 'Example', source: 'baidu', model: 'test', intro: 'Research',
    lyrics: '', lyricsBilingual: [], found: true, research })
  const next = publisher.current()
  assert.notEqual(next.revision, old.revision)
  const row = next.rows.get(key)
  assert.equal(row.evidence.sharedInfo.research.meaning, 'About the song')
  assert.equal(row.evidence.sharedInfo.research.sources.length, 2)
  assert.doesNotMatch(JSON.stringify(row), /Users|hidden|Secret|127\.0\.0\.1/)
  const remote = fixture(t)
  const dest = remote.add()
  const mirrored = { ...catalogData(row), webId: CATALOG_PREFIX + key, revision: catalogRevision(row) }
  assert(remote.library.applyCloudMetadata(dest, mirrored, mirrored))
  assert.deepEqual(remote.library.getSongMeta(dest.id).research, row.evidence.sharedInfo.research)
  assert.equal(remote.library.getTrackDetail(dest.id).localLyrics, basic.lyrics)
  db.prepare('UPDATE song_meta SET updated_at=updated_at+1 WHERE path=?').run(pair.path)
  assert.equal(publisher.current().rows.get(key).evidence.sharedInfo.research, undefined)
})

test('manual hiding on the publisher withholds older text, translated lines and lyrics links', async t => {
  const { dir, library, add } = fixture(t)
  const pair = add()
  const web = { ...basic, webId, revision: 17 }
  assert(library.applyCloudMetadata(pair, web, web))
  library.upsertSongMeta({ path: pair.path, title: 'Example', source: 'baidu', model: 'old', intro: 'Visible intro',
    lyrics: 'old words', lyricsBilingual: [{ original: 'old words', translated: 'old translation' }], found: true,
    research: { lyricSearch: 'linked', sources: [
      { url: 'https://music.apple.com/us/song/example/123', topic: 'recording', title: 'Example', via: 'page' },
      { url: 'https://genius.com/Artist-private-lyrics', title: 'Private', topic: 'lyrics', via: 'page' }
    ] } })
  await library.editTrack(pair.id, { title: 'Example', artist: 'Artist', lyrics: null })
  const publisher = new CatalogLibrary(join(dir, 'library.sqlite'), '/cloud', [])
  t.after(() => publisher.close())
  const row = publisher.current().rows.get(key)
  assert.equal(row.lyrics, undefined)
  assert.equal(row.evidence.sharedInfo.intro, 'Visible intro')
  assert.equal(row.evidence.sharedInfo.research.lyricSearch, 'hidden')
  assert.doesNotMatch(JSON.stringify(row), /old words|old translation|genius\.com|Private|alpha|beta/)
})
