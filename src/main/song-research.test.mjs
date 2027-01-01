import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

// Only synthetic metadata and simulated SSE/HTTP responses. No user library or network.
registerHooks({
  resolve(specifier, context, next) {
    if (specifier === 'electron') return { url: 'data:text/javascript,export const app = {}, shell = {}', shortCircuit: true }
    if (specifier.startsWith('.') && context.parentURL?.endsWith('.ts')) {
      const url = new URL(specifier + '.ts', context.parentURL)
      if (existsSync(fileURLToPath(url))) return { url: url.href, shortCircuit: true }
    }
    return next(specifier, context)
  }
})
const { openLibraryDatabase } = await import('./library-db.ts')
const { LibraryService } = await import('./library.ts')
const { SongInfoService } = await import('./song-info.ts')
const { referenceUrl, readResearch } = await import('../shared/song-research.ts')
const { searchCatalog, checkResearch, SearchEvidence } = await import('./song-research.ts')
const { MetadataMirror, fileHint } = await import('./metadata-mirror.ts')
const { loadRecordingGroups, lyricPeers } = await import('./recording-peers.ts')

const apple = 'https://music.apple.com/us/album/halo/102?i=103'
const words = 'https://genius.com/Example-halo-lyrics'
const identity = { title: 'Hālo', artist: 'Example', album: 'Studio', durationSec: 170.5 }
const track = { trackName: 'Halo', artistName: 'Example', collectionName: 'Studio', trackTimeMillis: 169000,
  primaryGenreName: 'Rock', trackViewUrl: apple + '&utm_source=bad', releaseDate: '2002-08-10T12:00:00Z' }
const signal = new AbortController().signal
const html = title => new Response('<head><title>' + title + '</title></head><body>omitted</body>',
  { headers: { 'content-type': 'text/html' } })
function fixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'corner-research-test-')))
  process.env.CORNER_DATA_DIR = root
  const db = openLibraryDatabase()
  t.after(() => { db.close(); rmSync(root, { recursive: true, force: true }) })
  return { db, root, library: new LibraryService(db) }
}

test('only allowlisted HTTPS public details survive storage and transfer', () => {
  for (const url of ['file:///etc/hosts', 'https://127.0.0.1/song/4', 'https://music.apple.com.invalid/us/song/1',
    'https://evil@genius.com/Fake-lyrics', 'https://genius.com:3030/Fake-lyrics', 'https://music.apple.com/',
    'https://en.wikipedia.org/wiki/Special%3ASearch', 'https://en.wikipedia.org/wiki/something.mp3',
    'https://en.wikipedia.org/wiki/%252FUsers%252Fperson', 'https://music.163.com/song?id=invalid',
    'https://genius.com/Fake-lyrics\n', 'javascript:alert(1)', null]) assert.equal(referenceUrl(url), null)
  assert.equal(referenceUrl(apple + '&secret=1#hash'), apple)
  assert.equal(referenceUrl('https://music.163.com/song?id=123&source=unknown'), 'https://music.163.com/song?id=123')
  const r = readResearch({ lyricSearch: 'linked', version: '/Users/somebody/music', lyrics: 'omitted',
    sources: [{ topic: 'recording', url: apple, title: 'Good', via: 'catalog' },
      { topic: 'recording', url: apple, title: 'Duplicate', via: 'page' },
      { topic: 'lyrics', url: 'http://localhost/', via: 'search' }, null] })
  assert.equal(r.sources.length, 1)
  assert.equal(r.lyricSearch, 'unconfirmed')
  assert.equal(r.version, undefined)
  assert.equal('lyrics' in r, false)
})

test('music catalog folds spelling but rejects other recordings and ambiguous releases', async t => {
  const seen = []
  let results = [track, { ...track, trackViewUrl: apple.replace('103', '104'), trackTimeMillis: 158000 }]
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    seen.push([url.href, init.redirect])
    return Response.json({ results })
  })
  const hit = await searchCatalog({ ...identity, title: 'ʻHālo', path: '/private', lyrics: 'never-send' }, signal)
  assert.equal(hit.url, apple)
  assert.equal(hit.release, '2002-08-10')
  assert.doesNotMatch(seen[0][0], /private|never-send|Studio|170/)
  assert.equal(seen[0][1], 'error')
  assert.equal(await searchCatalog({ ...identity, artist: '/Users/private/file' }, signal), undefined)
  assert.equal(seen.length, 1)
  assert.equal(await searchCatalog({ ...identity, durationSec: 240 }, signal), undefined)
  assert.equal(await searchCatalog({ ...identity, album: 'Live' }, signal), undefined)
  results = [track, { ...track, trackViewUrl: apple.replace('103', '105') }]
  assert.equal(await searchCatalog(identity, signal), undefined)
  results = [{ ...track, artistName: 'Other' }]
  assert.equal(await searchCatalog(identity, signal), undefined)
})

test('tool plans and failures are not evidence, and a background page never identifies a recording', async t => {
  const trace = new SearchEvidence()
  const event = { toolName: 'web_search', result: { details: { sources: [{ url: apple, title: 'Halo · Example' }] } } }
  trace.observe('tool_execution_start', event)
  trace.observe('tool_execution_end', { ...event, isError: true })
  trace.observe('tool_execution_end', { ...event, toolName: 'bash' })
  trace.observe('message_end', { ...event, type: 'web_search_call', status: 'completed', action: { sources: [{ url: apple }] } })
  assert.equal(trace.urls.size, 0)
  const seen = []
  t.mock.method(globalThis, 'fetch', async url => { seen.push(url); return html('Other recording by Other') })
  const raw = { title: 'Halo', searched: true, sources: [{ topic: 'recording', url: apple, via: 'search' },
    { topic: 'lyrics', url: 'https://localhost/private' }] }
  assert.equal(await checkResearch(raw, identity, undefined, trace, 'search', signal), undefined)
  assert.deepEqual(seen, [apple])
  trace.observe('tool_execution_end', event)
  trace.observe('response.output_item.done', { item: { type: 'web_search_call', status: 'completed',
    action: { sources: [{ url: words, title: 'Example · Halo lyrics' }] } } })
  assert.equal(await checkResearch({ sources: [{ topic: 'background', url: apple }] }, identity, undefined, trace, 'search', signal), undefined)
  raw.sources.push({ topic: 'lyrics', url: words })
  const found = await checkResearch(raw, identity, undefined, trace, 'search', signal)
  assert.deepEqual(found.sources.map(s => s.via), ['search', 'search'])
  assert.equal(found.lyricSearch, 'linked')
  assert.equal(seen.length, 1)
  assert.equal(await checkResearch(raw, { ...identity, album: 'Wrong' }, { ...identity, url: apple }, trace, 'search', signal), undefined)
})

test('opaque search checks page titles, filters mismatched singers, and skips hidden or instrumental lyrics', async t => {
  const seen = []
  const other = 'https://genius.com/Other-halo-lyrics'
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    seen.push([url, init.redirect])
    return html(url === words ? 'Example &amp; Halo lyrics' : 'Other · Halo lyrics')
  })
  const raw = { sources: [words, other].map(url => ({ topic: 'lyrics', url, title: 'Fabricated label' })) }
  const catalog = { ...identity, url: apple }
  for (const policy of ['hidden', 'instrumental']) {
    const data = await checkResearch(raw, identity, catalog, new SearchEvidence(), policy, signal)
    assert.equal(data.lyricSearch, policy)
    assert.equal(data.sources.length, 1)
  }
  assert.equal(seen.length, 0)
  const data = await checkResearch(raw, identity, catalog, new SearchEvidence(), 'search', signal)
  assert.equal(data.lyricSearch, 'linked')
  assert.equal(data.sources[1].title, 'Example Halo lyrics')
  assert.deepEqual(data.sources.map(x => x.url), [apple, words])
  assert.deepEqual(seen, [[words, 'error'], [other, 'error']])
})

function testSearch(t) {
  const { db, library } = fixture(t)
  const path = '/cloud/Private/Halo.mp3'
  const id = library.upsertBaiduTrack({ id: '301', path, name: 'Halo.mp3', size: 4000, modifiedAt: 12 }, 1).trackId
  db.prepare('UPDATE tracks SET title=?, artist=?, album=?, duration_sec=? WHERE id=?')
    .run(identity.title, identity.artist, identity.album, identity.durationSec, id)
  const service = new SongInfoService(library, () => ({ piWebUrl: 'http://127.0.0.1:8964',
    defaultModel: 'magpie:codex/gpt-6-luna', songInfoPrompt: 'Extra request {query}' }))
  const prompts = []
  const calls = []
  const model = { ...identity, intro: 'An introduction', found: true, meaning: 'A theme', language: 'Example',
    lyrics: 'MODEL-TEXT', lyricsBilingual: [{ original: 'MODEL-TEXT', translated: 'Fiction' }],
    sources: [{ topic: 'lyrics', url: words, title: 'Do not trust this label' }] }
  const controls = { match: true, model }
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    const dest = String(url)
    calls.push(dest)
    if (dest.startsWith('https://itunes.apple.com/search?')) return Response.json({ results: controls.match ? [track] : [] })
    if (dest === words) return html('Example - Halo Lyrics')
    if (dest.endsWith('/api/agent/new')) {
      const params = JSON.parse(init.body)
      prompts.push(params)
      return Response.json({ success: true, sessionId: 'fake' })
    }
    if (dest.endsWith('/fake/events')) {
      await controls.beforeResult?.()
      const frame = (type, data) => 'event: ' + type + '\ndata: ' + JSON.stringify(data) + '\n\n'
      const msg = (body, stopReason) => frame('message_end', { message: { role: 'assistant',
        content: [{ type: 'text', text: body }], stopReason } })
      return new Response(msg('Checking first.', 'toolUse') + msg(JSON.stringify(model), 'stop') + frame('prompt_done', {}))
    }
    throw Error('Unexpected test request')
  })
  async function run() {
    const { requestId } = service.lookupTrack(id)
    for (let i = 0; i < 80; i++) {
      const task = service.getTask(requestId)
      if (task?.status !== 'running') return task
      await new Promise(r => setImmediate(r))
    }
    throw Error('Search did not settle')
  }
  return { id, path, db, library, service, calls, prompts, controls, run }
}

test('AI lookup saves structured evidence, never sends or generates lyrics and reads manual corrections on reopen', async t => {
  const { id, path, db, library, service, calls, prompts, run } = testSearch(t)
  const entry = { title: identity.title, artist: identity.artist }
  await library.editTrack(id, { ...entry, lyrics: 'MANUAL-ONE' })
  const task = await run()
  assert.equal(task.status, 'succeeded', task.message)
  const snapshot = service.getTaskResult(task.id)
  assert.equal(snapshot.research.meaning, 'A theme')
  assert.equal(snapshot.research.released, '2002-08-10')
  assert.equal(snapshot.research.genre, 'Rock')
  assert.equal(snapshot.research.lyricSearch, 'linked')
  assert.equal(snapshot.research.sources.length, 2)
  assert.deepEqual(library.getSongMeta(id).research, snapshot.research)
  assert.equal(snapshot.libraryLyrics.text, 'MANUAL-ONE')
  assert.equal(snapshot.libraryLyrics.state, 'manual')
  assert.equal(snapshot.lyrics, '')
  assert.deepEqual(snapshot.lyricsBilingual, [])
  assert.equal(prompts[0].modelId, 'codex/gpt-6-luna')
  assert.match(prompts[0].message, /web_search/)
  assert.match(prompts[0].message, /Extra request/)
  assert.match(prompts[0].message, /171 秒/)
  assert.doesNotMatch(JSON.stringify([prompts, calls]), /MANUAL-ONE|Private|\.mp3|soniox/i)
  const saved = () => db.prepare('SELECT result_json FROM song_info_tasks WHERE id=?').get(task.id).result_json
  const original = saved()
  assert.doesNotMatch(original, /libraryLyrics|MANUAL-ONE|MODEL-TEXT/)
  await library.editTrack(id, { ...entry, lyrics: 'MANUAL-TWO' })
  assert.equal(service.getTaskResult(task.id).libraryLyrics.text, 'MANUAL-TWO')
  assert.equal(service.get(path).libraryLyrics.text, 'MANUAL-TWO')
  await library.editTrack(id, { ...entry, lyrics: null })
  assert.equal(service.getTaskResult(task.id).libraryLyrics.state, 'hidden')
  assert.equal(original, saved())
  const hidden = await run()
  assert.equal(service.getTaskResult(hidden.id).research.lyricSearch, 'hidden')
  assert.match(prompts.at(-1).message, /用户已清空歌词/)
  assert.equal(calls.filter(url => url === words).length, 1)
  assert.equal(db.prepare('SELECT version FROM schema_meta').get().version, 9)
  db.prepare('UPDATE song_meta SET updated_at = updated_at + 1').run()
  assert.equal(library.getSongMeta(id).research, undefined, 'old client replaced the metadata')
  assert.equal(service.getTaskResult(task.id).research.meaning, 'A theme', 'historical snapshot is immutable')
})

test('a verified local move resolves current lyrics without rewriting the attempt or guessing by title', t => {
  const { db, library, root } = fixture(t)
  const service = new SongInfoService(library, () => ({}))
  const from = join(root, 'before.mp3')
  const to = join(root, 'after.mp3')
  const { id } = library.upsertLocalTrack(from)
  const info = { source: 'local', title: 'Test', artist: 'Test', path: from, model: 'test' }
  const task = library.insertSongInfoTask({ ...info, trackId: id, prompt: 'test' })
  const original = JSON.stringify(library.upsertSongMeta({ ...info, found: true,
    intro: 'Initial introduction', lyrics: 'older', lyricsBilingual: [] }))
  library.finishSongInfoTask(task.id, 'succeeded', Date.now(), null, original)
  const result = () => service.getTaskResult(task.id)
  db.prepare('UPDATE tracks SET path=?, manual_lyrics=? WHERE id=?').run(to, 'newer', id)
  assert.equal(result().libraryLyrics, undefined, 'track ID alone does not prove a move')
  db.prepare('UPDATE song_meta SET path=?, updated_at=updated_at+1 WHERE path=?').run(to, from)
  assert.equal(result().libraryLyrics, undefined, 'task must have moved as well')
  db.prepare('UPDATE song_info_tasks SET path=? WHERE id=?').run(to, task.id)
  assert.equal(result().libraryLyrics.text, 'newer')
  assert.equal(result().path, from)
  db.prepare("UPDATE tracks SET manual_lyrics='' WHERE id=?").run(id)
  assert.equal(result().libraryLyrics.state, 'hidden')
  assert.equal(result().lyrics, '')
  assert.equal(library.getSongInfoTaskRow(task.id).result_json, original)
  db.prepare("UPDATE song_meta SET id='different' WHERE path=?").run(to)
  assert.equal(result().libraryLyrics, undefined, 'a different cache entry cannot inherit the binding')
  db.prepare('UPDATE song_meta SET id=? WHERE path=?').run(JSON.parse(original).id, to)
  library.upsertLocalTrack(from)
  assert.equal(result().libraryLyrics, undefined, 'the old path has been reused')
})

test('moved cloud paths cannot link an earlier result to current lyrics', async t => {
  const { db, id, service, run } = testSearch(t)
  const task = await run()
  const next = '/another/file.mp3'
  db.prepare('UPDATE tracks SET path=?, manual_lyrics=? WHERE id=?').run(next, 'changed', id)
  db.prepare('UPDATE song_meta SET path=?').run(next)
  db.prepare('UPDATE song_info_tasks SET path=? WHERE id=?').run(next, task.id)
  assert.equal(service.getTaskResult(task.id).libraryLyrics, undefined)
})

test('an instrumental skips lyrics, an unverified retry cannot replace a successful record', async t => {
  const { id, library, service, controls, calls, prompts, run } = testSearch(t)
  await library.editTrack(id, { title: identity.title, artist: identity.artist, kind: 'instrumental' })
  const good = await run()
  assert.equal(good.status, 'succeeded', good.message)
  assert.equal(service.getTaskResult(good.id).libraryLyrics.state, 'instrumental')
  assert.equal(service.getTaskResult(good.id).research.lyricSearch, 'instrumental')
  assert.match(prompts.at(-1).message, /纯音乐，跳过歌词检索/)
  assert(!calls.includes(words))
  const original = library.getSongMeta(id)
  controls.match = false
  controls.model.intro = 'Unverified'
  const bad = await run()
  assert.equal(bad.status, 'failed')
  assert.match(bad.message, /保留原资料/)
  assert.equal(service.getTaskResult(bad.id), null)
  assert.deepEqual(library.getSongMeta(id), original)
  controls.model.found = false
  assert.equal((await run()).status, 'not_found')
  assert.deepEqual(library.getSongMeta(id), original)
})

const first = '40000000-0000-4000-8000-000000000001'
const second = '40000000-0000-4000-8000-000000000002'
function createAudit(root) {
  for (const dir of ['drive', 'organize']) mkdirSync(join(root, dir), { recursive: true })
  const inventory = [{ id: first, size: 8000, md5: 'a'.repeat(32) }, { id: second, size: 8500, md5: 'b'.repeat(32) }]
  const packets = inventory.map(i => ({ i: i.id, ok: i.md5, hash: 'c'.repeat(64), codec: 'mp3',
    rate: 44100, channels: 2, frames: 255, bytes: 7600, bits: 0, packetTime: 170.5 }))
  writeFileSync(join(root, 'drive/local.json'), JSON.stringify(inventory), { mode: 0o600 })
  const audit = join(root, 'organize/packets.jsonl')
  const update = changes => writeFileSync(audit, [packets[0], { ...packets[1], ...changes }]
    .map(row => JSON.stringify(row)).join('\n'), { mode: 0o600 })
  update({})
  const old = fileHint({ ...inventory[0], path: '/a.mp3', revision: 20 })
  const peer = fileHint({ ...inventory[1], path: '/b.mp3', revision: 101 })
  const desktop = fileHint({ ...inventory[0], path: '/c.mp3', id: 'cloud', revision: 20,
    mirrorId: first, mirroredContent: old.content })
  return { old, peer, desktop, update, audit }
}

test('recovery requires full packet evidence, a retired verified pair and one unambiguous survivor', async t => {
  const { root } = fixture(t)
  assert.deepEqual(await loadRecordingGroups(root), [])
  const { old, peer, desktop, update, audit } = createAudit(root)
  const groups = await loadRecordingGroups(root)
  assert.equal(lyricPeers(groups, [peer], [desktop]).get('cloud'), peer)
  for (const list of [[peer, old], [peer, { ...peer, id: 'other' }], [{ ...peer, content: 'e'.repeat(64) }], []]) {
    assert.equal(lyricPeers(groups, list, [desktop]).size, 0)
  }
  for (const change of [{ content: undefined, listed: desktop.content }, { previous: undefined },
    { previous: { id: first, content: 'e'.repeat(64) } }, { equivalent: 'd'.repeat(64) }]) {
    assert.equal(lyricPeers(groups, [peer], [{ ...desktop, ...change }]).size, 0)
  }
  for (const change of [{ ok: '0'.repeat(32) }, { rate: 48000 }, { hash: 'e'.repeat(64) }, { frames: 254 },
    { channels: 1 }, { codec: 'aac' }, { error: 'partial' }, { bytes: 7601 }]) {
    update(change)
    assert.deepEqual(await loadRecordingGroups(root), [])
  }
  writeFileSync(audit, 'partial {')
  assert.deepEqual(await loadRecordingGroups(root), [])
})

test('retired duplicate borrows time-coded lyrics only, respects future manual changes and survives reselection', async t => {
  const { root, library, db } = fixture(t)
  const { old, peer } = createAudit(root)
  const item = { id: '300', name: 'a.mp3', path: '/edition/a.mp3', size: 8000, modifiedAt: 12 }
  const id = library.upsertBaiduTrack(item, 1).trackId
  const target = () => library.metadataTargets('desktop')[0]
  assert(library.recordCloudDigest(target(), 'a'.repeat(32)))
  const original = { webId: first, revision: 20, title: 'Old title', artist: 'Old artist', album: 'Old album',
    kind: 'song', kindSource: 'web', source: 'catalog', sampleCount: 3, durationSec: 170.5,
    evidence: { mirroredContent: old.content, sharedInfo: { intro: 'Old introduction', updatedAt: 10, lines: [] } } }
  assert(library.applyCloudMetadata(target(), original, original))
  const snapshot = library.getTrackDetail(id)
  const peerData = { ...original, webId: second, revision: peer.revision, title: 'Other title', album: 'Other edition',
    lyrics: 'Example A\nExample B', evidence: { soniox: { recordedAt: 12, starts: [0, 1000], language: 'en',
      status: 'review', confidence: 0.4 } } }
  let beforeApply, changes = 0, reads = 0
  const mirror = new MetadataMirror(library, async ({ op, ids }) => {
    if (op === 'manifest') return { files: [{ ...peer, revision: peerData.revision }], revision: String(peerData.revision) }
    assert.deepEqual(ids, [second])
    reads++
    await beforeApply?.()
    return [peerData]
  }, root, () => changes++, undefined, root)
  t.after(() => mirror.close())
  assert(!library.applyPeerLyrics({ ...target(), modifiedAt: 8 }, peerData))
  assert(!library.applyPeerLyrics(target(), { ...peerData, durationSec: 80 }))
  assert(!library.applyPeerLyrics(target(), { ...peerData, kind: 'instrumental' }))
  assert(!library.applyPeerLyrics(target(), { ...peerData, audioIssue: 'preview' }))
  await mirror.sync(true)
  const next = library.getTrackDetail(id)
  assert.equal(next.localLyrics, peerData.lyrics)
  assert.deepEqual(next.soniox, peerData.evidence.soniox)
  assert.match(next.lyricReviewVersion, /^[a-f0-9]{64}$/)
  const strip = ({ localLyrics, soniox, lyricReviewVersion, ...rest }) => rest
  assert.deepEqual(strip(next), strip(snapshot))
  assert.equal(library.getSongMeta(id).intro, 'Old introduction')
  assert.equal(target().mirrorId, first)
  assert.equal(target().equivalentContent, null)
  await mirror.sync(true)
  assert.equal(changes, 1)
  assert.equal(reads, 1)
  peerData.revision++
  peerData.lyrics = 'Edited A\nEdited B'
  await mirror.sync(true)
  assert.equal(library.getTrackDetail(id).localLyrics, peerData.lyrics)
  peerData.revision++
  peerData.lyrics = 'New A\nNew B'
  beforeApply = () => library.editTrack(id, { title: next.title, artist: next.artist, lyrics: null })
  await mirror.sync(true)
  assert.equal(library.getTrackDetail(id).manualLyrics, '')
  assert.equal(library.getTrackDetail(id).localLyrics, 'Edited A\nEdited B')
  assert.equal(mirror.status().applied, 0)
  assert.equal(db.prepare('SELECT count(*) AS n FROM tracks').get().n, 1)
})

test('replacing an object during a lookup invalidates the result before it touches the cache', async t => {
  const { library, id, path, controls, run } = testSearch(t)
  controls.beforeResult = () => library.upsertBaiduTrack({ id: '301', path, name: 'Halo.mp3', size: 8100, modifiedAt: 15 }, 2)
  const result = await run()
  assert.equal(result.status, 'failed')
  assert.match(result.message, /文件已更换/)
  assert.equal(library.getSongMeta(id), null)
  assert.equal(library.getTrackDetail(id).size, 8100)
})

test('old music provider links remain available only when present in the library', t => {
  const { library } = fixture(t)
  const id = library.upsertBaiduTrack({ id: '2', name: 'A.mp3', path: '/a.mp3', size: 5000, modifiedAt: 1 }, 1).trackId
  const source = 'https://music.amazon.com/tracks/B000000001'
  const row = { title: 'Test', source: 'catalog', kind: 'song', sampleCount: 0, url: source }
  assert.equal(referenceUrl(source), null)
  assert.equal(library.existingMetadataLink(source), null)
  assert(library.applyCloudMetadata(library.metadataTargets('desktop')[0], row))
  assert.equal(library.getTrackDetail(id).metadataUrl, source)
  assert.equal(library.existingMetadataLink(source), source)
  assert.equal(library.existingMetadataLink(source + '?next=other'), null)
  assert.equal(library.existingMetadataLink('file:///Users/private'), null)
})

test('a verified Baidu rename keeps a search and its history until the old path is reused', async t => {
  const { library, id, service, run } = testSearch(t)
  const task = await run()
  const old = library.getTrackDetail(id)
  const result = () => service.getTaskResult(task.id)
  const snapshot = library.getSongInfoTaskRow(task.id).result_json
  const digest = 'd'.repeat(32)
  const file = { id: '301', name: 'Halo.mp3', path: '/auto/Halo.mp3', size: old.size,
    modifiedAt: old.modifiedAt + 1000, md5: digest }
  assert(library.recordCloudDigest(library.metadataTargets('desktop')[0], digest))
  await library.editTrack(id, { title: old.title, artist: old.artist, lyrics: 'a local edit' })
  assert.equal(library.upsertBaiduTrack(file, 2).trackId, id)
  assert.equal(library.getSongMeta(id).path, file.path)
  assert.equal(library.getSongMeta(id).id, result().id)
  assert.equal(result().path, old.path)
  assert.equal(result().libraryLyrics.text, 'a local edit')
  assert.equal(library.getSongInfoTaskRow(task.id).result_json, snapshot)
  library.upsertBaiduTrack({ ...file, id: '302', path: old.path }, 3)
  assert.equal(result().libraryLyrics, undefined)
})
