import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { linkSync } from 'node:fs'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { registerHooks } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

// Run with node --experimental-transform-types --test; no Electron or network required.
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'electron') {
      const stub = `
export const app = { getPath: () => process.env.CORNER_DATA_DIR, setName() {}, whenReady: async () => {} }
export const shell = { trashItem: path => globalThis.mockTrash(path) }
`
      return { url: `data:text/javascript,${encodeURIComponent(stub)}`, shortCircuit: true }
    }
    if (specifier.startsWith('.') && !/\.[cm]?[jt]s$/.test(specifier) && context.parentURL?.endsWith('.ts')) {
      const candidate = new URL(`${specifier}.ts`, context.parentURL)
      if (existsSync(fileURLToPath(candidate))) return { url: candidate.href, shortCircuit: true }
    }
    return nextResolve(specifier, context)
  }
})

const { openLibraryDatabase } = await import('./library-db.ts')
const { LibraryService } = await import('./library.ts')
const { scanLocalLibrary } = await import('./local-library-scan.ts')
const cover = 'https://coverartarchive.org/release/example/front'

function fixture(t) {
  const base = mkdtempSync(join(tmpdir(), 'corner-song-meta-'))
  process.env.CORNER_DATA_DIR = join(base, 'data')
  const db = openLibraryDatabase()
  t.after(() => { db.close(); rmSync(base, { recursive: true, force: true }) })
  const library = new LibraryService(db)
  function track(id, path, source = 'local') {
    db.prepare(`INSERT INTO tracks (id, source_id, path, title, created_at, updated_at)
      VALUES (?, ?, ?, ?, 1, 1)`).run(id, source, path, path.split('/').pop().replace(/\.mp3$/, ''))
  }
  return { db, library, track }
}

function metadata(path, overrides = {}) {
  return { path, title: 'Shared title', artist: 'Artist', album: 'Album', coverUrl: cover,
    intro: 'Introduction', lyrics: 'Lyrics', lyricsBilingual: [], source: 'local', model: 'test', found: true, ...overrides }
}

test('AI identification, manual overrides and identified pagination on current schema', async t => {
  const { db, library, track } = fixture(t)
  assert.equal(db.prepare('SELECT version FROM schema_meta').get().version, 9)
  track('one', '/music/one.mp3')
  track('two', '/music/two.mp3')
  library.applyAiIdentification('one', { title: 'Recognized', artist: 'AI artist', album: 'AI album', coverUrl: cover })
  let detail = library.getTrackDetail('one')
  assert.equal(detail.title, 'Recognized')
  assert.equal(detail.artist, 'AI artist')
  assert.equal(detail.album, 'AI album')
  assert.equal(detail.coverUrl, cover)
  assert.equal(detail.identificationSource, 'ai')
  assert.ok(detail.identifiedAt > 0)
  assert.equal(detail.mbRecordingId, null)
  assert.equal(library.listTracksPage('local', 0, 10, '', 'identified').total, 1)
  assert.equal(library.listTracksPage('local', 0, 10, '', 'unidentified').total, 1)
  assert.equal(library.listTracksPage('local', 0, 10, 'Recognized', 'identified').tracks[0].id, 'one')
  assert.equal(library.listTracksPage('local', 1, 1, '', 'identified').tracks.length, 0)

  await library.editTrack('one', { title: 'Manual title', artist: null, album: null, coverUrl: null, lyrics: 'Manual lyrics' })
  await library.editTrack('one', { title: 'Manual title', artist: null })
  assert.equal(library.getTrackDetail('one').manualLyrics, 'Manual lyrics')
  await library.editTrack('one', { title: 'Manual title', artist: null, lyrics: null })
  library.applyAiIdentification('one', { title: 'New AI title', artist: 'New artist', album: 'New album', coverUrl: cover })
  detail = library.getTrackDetail('one')
  assert.equal(detail.title, 'Manual title')
  assert.equal(detail.artist, null)
  assert.equal(detail.album, null)
  assert.equal(detail.coverUrl, null)
  assert.equal(detail.manualLyrics, '')
  assert.equal(detail.mbRecordingId, null)
})

test('track-bound cache is exact, structured, and survives a not-found lookup', t => {
  const { library, track } = fixture(t)
  track('one', '/music/one.mp3')
  track('two', '/music/two.mp3')
  track('other-source', '/music/one.mp3', 'baidu')
  // The other track's ID deliberately equals the cached title: title fallback
  // would return the wrong result if track-bound resolution were not exact.
  const saved = library.upsertSongMeta(metadata('/music/one.mp3', { title: 'two' }))
  assert.equal(saved.artist, 'Artist')
  assert.equal(saved.album, 'Album')
  assert.equal(saved.coverUrl, cover)
  assert.deepEqual(library.getSongMeta('one'), saved)
  assert.equal(library.getSongMeta('two'), null, 'do not fall back to title for a known track')
  assert.equal(library.getSongMeta('other-source'), null, 'do not return another source’s cache')
  const miss = library.upsertSongMeta(metadata('/music/one.mp3', { found: false, reason: 'not found', intro: '', lyrics: '' }))
  assert.equal(miss.found, false)
  assert.deepEqual(library.getSongMeta('one'), saved)
})

test('invalid edits fail without changing the track; unsupported AI cover is ignored', async t => {
  const { library, track } = fixture(t)
  track('one', '/music/one.mp3')
  library.applyAiIdentification('one', { title: 'Recognized', artist: '', album: '', coverUrl: 'http://evil.example/image' })
  const before = library.getTrackDetail('one')
  assert.equal(before.coverUrl, null)
  await assert.rejects(library.editTrack('one', { title: '', artist: null }))
  await assert.rejects(library.editTrack('one', { title: 'Title', artist: null, coverUrl: 'https://evil.example/image' }))
  await assert.rejects(library.editTrack('one', { title: 'Title\0bad', artist: null }))
  await assert.rejects(library.editTrack('missing', { title: 'Title', artist: null }))
  assert.deepEqual(library.getTrackDetail('one'), before)
})

test('populated V6 migrates through V9 with only matching successful track-bound tasks', t => {
  const base = mkdtempSync(join(tmpdir(), 'corner-song-meta-v6-'))
  process.env.CORNER_DATA_DIR = join(base, 'data')
  let db = openLibraryDatabase()
  t.after(() => { db.close(); rmSync(base, { recursive: true, force: true }) })
  // Reconstruct V6 using the normal schema, removing V7 through V9 additions.
  db.exec(`
    DROP TABLE track_enrichment;
    ALTER TABLE tracks DROP COLUMN listed_md5;
    ALTER TABLE tracks DROP COLUMN equivalent_content;
    ALTER TABLE playlists DROP COLUMN cover_url;
    ALTER TABLE playlists DROP COLUMN description;
    ALTER TABLE tracks DROP COLUMN ai_identified_at;
    ALTER TABLE tracks DROP COLUMN manual_song_fields;
    ALTER TABLE tracks DROP COLUMN manual_lyrics;
    ALTER TABLE song_meta DROP COLUMN artist;
    ALTER TABLE song_meta DROP COLUMN album;
    ALTER TABLE song_meta DROP COLUMN cover_url;
    UPDATE schema_meta SET version = 6;
    INSERT INTO tracks (id, source_id, path, title, created_at, updated_at) VALUES
      ('matched', 'local', '/matched.mp3', 'matched', 1, 1),
      ('wrong-path', 'local', '/correct.mp3', 'correct', 1, 1),
      ('wrong-source', 'local', '/source.mp3', 'source', 1, 1),
      ('failed', 'local', '/failed.mp3', 'failed', 1, 1);
    INSERT INTO song_info_tasks (id, track_id, prompt, path, title, source, model, status, started_at, finished_at) VALUES
      ('a', 'matched', '', '/matched.mp3', 'matched', 'local', 'test', 'succeeded', 1, 10),
      ('b', 'matched', '', '/matched.mp3', 'matched', 'local', 'test', 'succeeded', 1, 20),
      ('c', 'wrong-path', '', '/old.mp3', 'correct', 'local', 'test', 'succeeded', 1, 30),
      ('d', 'wrong-source', '', '/source.mp3', 'source', 'baidu', 'test', 'succeeded', 1, 40),
      ('e', 'failed', '', '/failed.mp3', 'failed', 'local', 'test', 'failed', 1, 50);
    INSERT INTO song_meta (id, path, title, intro, lyrics, source, model, found, updated_at)
      VALUES ('cached', '/matched.mp3', 'old title', 'old intro', 'old lyrics', 'local', 'test', 1, 1);
  `)
  db.close()
  db = openLibraryDatabase()
  const library = new LibraryService(db)
  assert.equal(db.prepare('SELECT version FROM schema_meta').get().version, 9)
  const playlistColumns = db.prepare('PRAGMA table_info(playlists)').all().map(column => column.name)
  assert.ok(playlistColumns.includes('cover_url'))
  assert.ok(playlistColumns.includes('description'))
  assert.equal(library.getTrackDetail('matched').identifiedAt, 20)
  assert.equal(library.getTrackDetail('matched').identificationSource, 'ai')
  assert.equal(library.getTrackDetail('matched').mbRecordingId, null)
  for (const id of ['wrong-path', 'wrong-source', 'failed']) {
    assert.equal(library.getTrackDetail(id).identifiedAt, null)
  }
  const saved = library.getSongMeta('matched')
  assert.equal(saved.title, 'old title')
  assert.equal(saved.lyrics, 'old lyrics')
  assert.equal(saved.artist, null)
  assert.equal(saved.album, null)
  assert.equal(saved.coverUrl, null)
  assert.equal(library.getTrackDetail('matched').manualLyrics, null)
})

test('saveSongInfo atomically saves cache and recognition while preserving manual edits', async t => {
  const { db, library, track } = fixture(t)
  track('one', '/music/one.mp3')
  const recognition = { title: 'AI title', artist: 'AI artist', album: 'AI album', coverUrl: cover }
  const saved = library.saveSongInfo(metadata('/music/one.mp3'), library.getTrackDetail('one'), recognition)
  assert.deepEqual(library.getSongMeta('one'), saved)
  assert.equal(library.getTrackDetail('one').title, 'AI title')
  assert.equal(library.getTrackDetail('one').identificationSource, 'ai')
  await library.editTrack('one', { title: 'Manual', artist: null, album: null, coverUrl: null, lyrics: null })
  const manual = library.getTrackDetail('one')
  library.saveSongInfo(metadata('/music/one.mp3', { intro: 'updated' }), manual, recognition)
  const after = library.getTrackDetail('one')
  assert.equal(after.title, 'Manual')
  assert.equal(after.artist, null)
  assert.equal(after.album, null)
  assert.equal(after.coverUrl, null)
  assert.equal(after.manualLyrics, '')
  assert.equal(library.getSongMeta('one').intro, 'updated')
  const miss = library.saveSongInfo(metadata('/music/one.mp3', { found: false, intro: 'not found' }), after, recognition)
  assert.equal(miss.found, false)
  assert.equal(library.getSongMeta('one').intro, 'updated')
  assert.deepEqual(library.getTrackDetail('one'), after)

  // Force the second write to fail: the first (cache) write must roll back too.
  db.exec("CREATE TRIGGER reject_recognition BEFORE UPDATE ON tracks BEGIN SELECT RAISE(ABORT, 'test rollback'); END")
  assert.throws(() => library.saveSongInfo(metadata('/music/one.mp3', { intro: 'must roll back' }), after, recognition), /test rollback/)
  assert.equal(library.getSongMeta('one').intro, 'updated')
  assert.deepEqual(library.getTrackDetail('one'), after)
})

function localFixture(t) {
  const { library, db } = fixture(t)
  const previous = process.env.CORNER_MUSIC_DIR
  const music = join(realpathSync(process.env.CORNER_DATA_DIR), 'music')
  mkdirSync(music)
  process.env.CORNER_MUSIC_DIR = music
  t.after(() => {
    if (previous) process.env.CORNER_MUSIC_DIR = previous
    else delete process.env.CORNER_MUSIC_DIR
  })
  function add(name, content = 'local metadata test') {
    const path = join(music, name + '.mp3')
    writeFileSync(path, content)
    const stat = statSync(path)
    const file = { path, size: stat.size, modifiedAt: Math.trunc(stat.mtimeMs) }
    library.upsertLocalTracksBatch([file])
    return library.getTrackDetailByPath(path)
  }
  return { library, db, add, music }
}

const enrichment = { title: 'Dawn', artist: 'Zoë', album: '島嶼', durationSec: 233,
  source: 'catalog', url: 'https://music.apple.com/us/song/12345', sampleCount: 18,
  searchAliases: '岛屿', coverKey: '7'.repeat(64), kind: 'instrumental', kindSource: 'audio' }

test('enrichment is file-bound, searchable by fields, filename, kind and recognition, preserving library membership', t => {
  const { db, library, add } = localFixture(t)
  const first = add('Original 100%')
  add('Second')
  add('Empty', '')
  const targets = library.enrichmentTargets(false)
  assert.equal(targets.length, 2)
  const target = targets.find(x => x.id === first.id)
  assert.equal(library.applyEnrichment(target, enrichment), true)
  const detail = library.getTrackDetail(first.id)
  assert.equal(detail.kind, 'instrumental')
  assert.equal(detail.identified, true)
  assert.equal(detail.sampleCount, 18)
  assert.equal(detail.metadataUrl, enrichment.url)
  assert.equal(detail.coverUrl, './api/tracks/' + first.id + '/cover?v=7777777777777777')
  assert.equal(library.listTracksPage('local', 0, 10, 'zoe 岛屿 ＤＡＷＮ', 'identified', 'newest', 'instrumental').total, 1)
  assert.equal(library.listTracksPage('local', 0, 10, '100%').tracks[0].title, 'Dawn')
  assert.equal(library.listTracksPage('local', 0, 10, '%').total, 1)
  assert.equal(library.listTracksPage('local', 0, 10, '纯音乐 岛屿').total, 1)
  assert.equal(library.listTracksPage('local', 0, 10, '歌曲').total, 0)
  assert.equal(library.listTracksPage('local', 0, 10, '缺歌手 缺专辑 缺封面').total, 2)
  assert.equal(library.listTracksPage('local', 0, 10, '空文件').total, 1)
  assert.equal(library.listTracksPage('local', 0, 10, '待判断').total, 2)
  assert.equal(library.listTracksPage('local', 0, 10, '', 'unidentified', 'random', 'unknown').total, 1)
  assert.equal(library.listTracksPage('local', 0, 10, '', 'all', 'random', 'song').total, 0)
  assert.equal(library.enrichmentTargets(false).length, 1)
  assert.deepEqual({ ...library.enrichmentCounts() }, { song: 0, instrumental: 1, unknown: 2, empty: 1, missing: 0, aliases: 0,
    problems: 1, preview: 0, damaged: 0, unplayable: 1, shortened: 0, checked: 1, artist: 1, album: 1, cover: 1, lyrics: 0, drafts: 0,
    missingLyrics: 0, soniox: 0, reviewLyrics: 0, unclearLyrics: 0,
    speech: 0, nature: 0, conflict: 0, short: 0, unreadable: 0 })
  assert.equal(JSON.parse(db.prepare('SELECT original_json FROM track_enrichment').get().original_json).title, 'Original 100%')
  assert.equal(readFileSync(first.path, 'utf8'), 'local metadata test')
})

test('unresolved reasons filter checked files only and follow manual reclassification', async t => {
  const { library, add } = localFixture(t)
  const reasons = { speech: '说话声为主', nature: '自然声为主', conflict: '分类有分歧', short: '样本过短', unreadable: '无法分析' }
  const ids = {}
  for (const reason of Object.keys(reasons)) {
    const track = add('Fixture ' + reason)
    ids[reason] = track.id
    const target = library.enrichmentTargets(false).find(r => r.id === track.id)
    assert.equal(library.applyEnrichment(target, {
      ...enrichment, kind: 'unknown', evidence: { classification: reason }
    }), true)
  }
  add('Unprocessed')
  add('Empty recording', '')
  const counts = library.enrichmentCounts()
  assert.equal(counts.unknown, 7)
  for (const [reason, word] of Object.entries(reasons)) {
    assert.equal(counts[reason], 1)
    const page = library.listTracksPage('local', 0, 10, word + ' zoe', 'all', 'title', 'unknown')
    assert.deepEqual(page.tracks.map(t => t.id), [ids[reason]])
    assert.equal(library.listTracksPage('all', 0, 10, word, 'all', 'title', 'song').total, 0)
  }
  assert.equal(library.transcriptionTargets(0).length, 0)
  await library.editTrack(ids.speech, { title: 'Dawn', artist: 'Zoë', kind: 'song' })
  assert.equal(library.enrichmentCounts().speech, 0)
  assert.equal(library.listTracksPage('local', 0, 10, reasons.speech).total, 0)
  assert.equal(library.transcriptionTargets(0).length, 1)
  await library.editTrack(ids.speech, { title: 'Dawn', artist: 'Zoë', kind: null })
  assert.equal(library.enrichmentCounts().speech, 1)
  assert.equal(library.transcriptionTargets(0).length, 0)
  add('Fixture speech', 'new version with a different byte length')
  assert.equal(library.enrichmentCounts().speech, 0)
  assert.equal(library.listTracksPage('local', 0, 10, reasons.speech).total, 0)
})

test('a local lyric draft is discoverable separately from saved lyrics without affecting metadata checks', async t => {
  const { library, add } = localFixture(t)
  const track = add('Before')
  const target = library.enrichmentTargets(false)[0]
  const search = query => library.listTracksPage('local', 0, 10, query).total
  library.rememberLyricDraft(track.id, target.size, target.modifiedAt + 10)
  assert.equal(search('歌词草稿'), 0)
  library.rememberLyricDraft(track.id, target.size, target.modifiedAt)
  assert.equal(search('歌词草稿'), 1)
  assert.equal(library.enrichmentCounts().drafts, 1)
  assert.equal(library.enrichmentTargets(false).length, 1)
  library.applyEnrichment(target, { ...enrichment, kind: 'song' })
  assert.equal(search('有歌词'), 0)
  assert.equal(search('歌曲 歌词草稿'), 1)
  const current = library.getTrackDetail(track.id)
  await library.editTrack(track.id, { title: 'Evening', artist: current.artist, lyrics: 'User text' })
  assert.equal(search('歌词草稿'), 0)
  assert.equal(search('有歌词 Evening'), 1)
  assert.equal(search('dawn'), 0)
  assert.equal(library.enrichmentCounts().lyrics, 1)
  assert.equal(library.enrichmentCounts().drafts, 0)
})

test('manual kind can be pinned, overridden as unknown and reset to detection without clearing user fields', async t => {
  const { library, add } = localFixture(t)
  const first = add('Local')
  const target = library.enrichmentTargets(false)[0]
  await library.editTrack(first.id, { title: 'Mine', artist: 'Personal', kind: 'song', lyrics: 'Manual', coverUrl: cover })
  assert.equal(library.applyEnrichment(target, { ...enrichment, lyrics: 'Local' }), true)
  const d = library.getTrackDetail(first.id)
  assert.equal(d.title, 'Mine')
  assert.equal(d.artist, 'Personal')
  assert.equal(d.coverUrl, cover)
  assert.equal(d.kind, 'song')
  assert.equal(d.detectedKind, 'instrumental')
  assert.equal(d.kindSource, 'manual')
  assert.equal(d.identified, false)
  assert.equal(d.manualLyrics, 'Manual')
  assert.equal(d.localLyrics, 'Local')
  const patch = { title: d.title, artist: d.artist }
  assert.equal((await library.editTrack(d.id, { ...patch, kind: 'unknown' })).kind, 'unknown')
  const restored = await library.editTrack(d.id, { ...patch, kind: null })
  assert.equal(restored.kind, 'instrumental')
  assert.equal(restored.kindSource, 'audio')
  await assert.rejects(library.editTrack(d.id, { ...patch, kind: 'invalid' }), /音乐类型/)
  assert.equal(library.getTrackDetail(d.id).kind, 'instrumental')
})

test('reject changed files and deletion intents, suppress stale evidence and unauthorized metadata links', t => {
  const { library, db, add } = localFixture(t)
  const first = add('Stale')
  const target = library.enrichmentTargets(false)[0]
  db.prepare('INSERT INTO local_track_delete_intents (track_id, path, created_at) VALUES (?, ?, 1)').run(first.id, first.path)
  assert.equal(library.applyEnrichment(target, enrichment), false)
  db.exec('DELETE FROM local_track_delete_intents')
  assert.equal(library.applyEnrichment(target, { ...enrichment, url: 'https://music.apple.com.attacker.invalid/',
    coverKey: '../../outside', coverUrl: 'http://localhost/secret', audioIssue: 'shortened', durationSec: 32.1,
    evidence: { headerDuration: 320 } }), true)
  const detail = library.getTrackDetail(first.id)
  assert.equal(detail.metadataUrl, null)
  assert.equal(detail.coverUrl, null)
  assert.equal(detail.durationSec, 32.1)
  assert.equal(detail.headerDurationSec, 320)
  assert.equal(detail.audioIssue, 'shortened')
  writeFileSync(first.path, 'new')
  assert.equal(library.applyEnrichment(target, enrichment), false)
  add('Stale', 'replacement')
  assert.equal(library.getTrackDetail(first.id).kind, 'unknown')
  assert.equal(library.getTrackDetail(first.id).identified, false)
  assert.equal(library.enrichmentTargets(false).length, 1)
})

test('local MP3 extension with ID3 and FLAC payload streams the proper bytes and ranges', async t => {
  const { add } = localFixture(t)
  const { streamLocalAudio } = await import('./track-stream.ts')
  const { probePayload } = await import('./audio-payload.ts')
  const header = Buffer.from([73, 68, 51, 4, 0, 0, 0, 0, 8, 82])
  const fake = Buffer.concat([header, Buffer.alloc(1106), Buffer.from('fLaC-payload')])
  const track = add('test-header', fake)
  assert.equal((await probePayload(track.path, 'mp3')).format, 'flac')
  const response = await streamLocalAudio(track.path, new Request('http://local/', { headers: { Range: 'bytes=0-3' } }))
  assert.equal(response.status, 206)
  assert.equal(response.headers.get('Content-Range'), 'bytes 0-3/12')
  assert.equal(response.headers.get('Content-Type'), 'audio/flac')
  assert.equal(await response.text(), 'fLaC')
  assert.equal(readFileSync(track.path).length, fake.length)
})

test('fingerprinting rebases wrapped M4A offsets and cleans up even when lookup fails', async t => {
  const { add } = localFixture(t)
  const { withFingerprintPayload } = await import('./track-identification.ts')
  const mp4 = Buffer.from([0, 0, 0, 28, 102, 116, 121, 112, 109, 52, 97, 32])
  const original = Buffer.concat([Buffer.from([73, 68, 51, 4, 0, 0, 0, 0, 0, 1, 0]), mp4])
  const track = add('wrapped', original)
  let temporary
  await assert.rejects(withFingerprintPayload(track.path, 'mp3', async (path, format) => {
    temporary = path
    assert.equal(format, 'mov')
    assert.deepEqual(readFileSync(path), mp4)
    throw new Error('catalog offline')
  }), /catalog offline/)
  assert.ok(temporary && !existsSync(temporary))
  assert.deepEqual(readFileSync(track.path), original)
})

test('switching tracks during local file open rejects without an unhandled stream error', async t => {
  const { add } = localFixture(t)
  const { streamLocalAudio } = await import('./track-stream.ts')
  const track = add('skip-ahead', Buffer.alloc(65536))
  const controller = new AbortController()
  const request = new Request('http://local/', { signal: controller.signal })
  const opening = streamLocalAudio(track.path, request)
  controller.abort()
  await assert.rejects(opening, { name: 'AbortError' })
  await assert.rejects(streamLocalAudio(track.path, request), { name: 'AbortError' })
  const response = await streamLocalAudio(track.path, new Request('http://local/'))
  assert.equal((await response.arrayBuffer()).byteLength, 65536)
})

test('a cached thumbnail follows its original URL and yields to a newer release image', t => {
  const { library, add } = localFixture(t)
  const row = add('Cover')
  const target = library.enrichmentTargets(false)[0]
  library.applyEnrichment(target, { ...enrichment, coverUrl: cover })
  assert.ok(library.getTrackDetail(row.id).coverUrl.startsWith('./api/tracks/'))
  const next = 'https://coverartarchive.org/release/example2/front'
  library.applyIdentification(row.id, { recordingId: 'test-2', title: 'Revision', coverUrl: next })
  assert.equal(library.getTrackDetail(row.id).coverUrl, next)
  const retry = { ...target, ...library.getTrackDetail(row.id) }
  library.applyEnrichment(retry, { ...enrichment, coverUrl: next })
  assert.ok(library.getTrackDetail(row.id).coverUrl.startsWith('./api/tracks/'))
})

test('a confirmed unavailable automatic cover can yield to existing art while preserving the former URL', async t => {
  const { library, db, add } = localFixture(t)
  const track = add('Broken link')
  library.applyIdentification(track.id, { recordingId: 'test', title: 'Recording', coverUrl: cover })
  const target = library.enrichmentTargets(false)[0]
  library.applyEnrichment(target, { ...enrichment, unavailableCoverUrl: cover })
  assert.match(library.getTrackDetail(track.id).coverUrl, /\/cover\?v=/)
  assert.equal(JSON.parse(db.prepare('SELECT original_json FROM track_enrichment').get().original_json).coverUrl, cover)
  const other = add('User choice')
  await library.editTrack(other.id, { title: other.title, artist: other.artist, coverUrl: cover })
  const manual = library.enrichmentTargets(false).find(x => x.id === other.id)
  library.applyEnrichment(manual, { ...enrichment, unavailableCoverUrl: cover })
  assert.equal(library.getTrackDetail(other.id).coverUrl, cover)
})

test('an in-flight album edit prevents an unrelated cached old album cover from appearing', async t => {
  const { library, add } = localFixture(t)
  const track = add('Album change')
  const target = library.enrichmentTargets(false)[0]
  await library.editTrack(track.id, { title: track.title, artist: track.artist, album: 'New release' })
  library.applyEnrichment(target, enrichment)
  const detail = library.getTrackDetail(track.id)
  assert.equal(detail.album, 'New release')
  assert.equal(detail.coverUrl, null)
  assert.equal(detail.kind, 'instrumental')
})

const { MetadataMirror, sharedMetadataRequest, fileHint, matchFiles } = await import('./metadata-mirror.ts')

test('the file manifest is opaque, normalizes Unicode, and skips collisions and conflicting digests', () => {
  const hint = (id, path, md5 = null, size = 1234) => fileHint({ id, path, md5, size, revision: 1 })
  const web = hint('w', '/private/a/café.mp3', 'a'.repeat(32))
  const other = hint('o', '/private/b/café.mp3', 'b'.repeat(32))
  const duplicate = hint('d', '/private/c/café.mp3', 'a'.repeat(32))
  const cloud = hint('c', '/remote/a/cafe\u0301.mp3')
  const moved = hint('m', '/remote/moved/café.mp3')
  const exact = hint('e', '/remote/z/new.mp3', 'a'.repeat(32))
  assert.doesNotMatch(JSON.stringify(web), /private|café|aaaaaaa{20}|mp3/)
  assert.equal(matchFiles([web, other], [cloud]).get('c').id, 'w')
  assert.equal(matchFiles([web, other], [moved]).size, 0)
  assert.equal(matchFiles([web, other], [exact]).get('e').id, 'w')
  assert.equal(matchFiles([web, duplicate], [exact]).size, 0)
  assert.equal(matchFiles([web], [hint('x', '/a/café.mp3', 'b'.repeat(32))]).size, 0)
  assert.equal(matchFiles([web], [hint('x', '/a/café.mp3', null, 1200)]).size, 0)
  assert.equal(matchFiles([web], [hint('x', '/x/a/café.mp3'), hint('y', '/y/a/café.mp3')]).size, 0)
})

test('a saved pairing follows the very same local recording across renames, not an unrelated namesake', () => {
  const local = { id: 'local', path: '/music/Before.mp3', md5: 'a'.repeat(32), size: 4200, revision: 1 }
  const desktop = { id: 'target', path: '/cloud/Before.mp3', size: 4200, revision: 1, mirrorId: local.id,
    mirroredContent: fileHint(local).content }
  const namesake = fileHint({ ...local, id: 'someone-else', md5: 'b'.repeat(32) })
  const moved = fileHint({ ...local, path: '/music/Title - Artist.mp3' })
  assert.equal(matchFiles([moved, namesake], [fileHint(desktop)]).get('target')?.id, local.id)
  assert.equal(matchFiles([namesake], [fileHint(desktop)]).size, 0)
  assert.equal(matchFiles([fileHint({ ...local, md5: 'b'.repeat(32) })], [fileHint(desktop)]).size, 0)
  assert.equal(matchFiles([moved, namesake], [fileHint({ ...desktop, md5: 'b'.repeat(32) })]).get('target')?.id, namesake.id)
})

test('a retired Unicode alias can only rebind to a unique Web row with the saved bytes', () => {
  const row = { id: 'new', path: '/web/café.mp3', md5: 'a'.repeat(32), size: 8000000, revision: 1 }
  const canonical = fileHint(row)
  const old = { id: 'target', path: '/cloud/cafe\u0301.mp3', size: row.size, revision: 1,
    mirrorId: 'retired', mirroredContent: canonical.content, listedMd5: 'b'.repeat(32) }
  const cloud = fileHint(old)
  assert.equal(matchFiles([canonical], [cloud]).get(old.id)?.id, row.id)
  assert.equal(matchFiles([canonical, { ...canonical, id: 'copy' }], [cloud]).size, 0)
  assert.equal(matchFiles([canonical], [fileHint({ ...old, md5: 'c'.repeat(32) })]).size, 0)
  assert.equal(matchFiles([fileHint({ ...row, md5: 'c'.repeat(32) })], [cloud]).size, 0)
  assert.equal(matchFiles([fileHint({ ...row, path: '/web/else.mp3' })], [cloud]).size, 0)
})

test('Desktop syncs only verified Web files, updates owned metadata, keeps edits, and caches art offline', async t => {
  const web = localFixture(t)
  const track = web.add('Unsorted')
  const desktop = fixture(t)
  const cloud = desktop.library
  const target = web.library.enrichmentTargets(false)[0]
  web.library.applyEnrichment(target, { ...enrichment, contentMd5: 'a'.repeat(32), hasDraft: true, lyrics: 'First',
    audioIssue: 'preview', durationSec: 30, evidence: { issueReason: 'fixed', longerDuration: 245 } })
  const entry = { id: 'drive-32', name: 'Changed.mp3', path: '/drive/Changed.mp3', size: track.size, modifiedAt: 1 }
  const id = cloud.upsertBaiduTrack(entry, 1).trackId
  const object = cloud.metadataTargets('desktop')[0]
  assert.equal(cloud.recordCloudDigest({ ...object, modifiedAt: 2 }, 'a'.repeat(32)), false)
  assert.equal(cloud.recordCloudDigest(object, 'a'.repeat(32)), true)
  assert.equal(cloud.applyCloudMetadata(object, enrichment), false)
  let offline = false, changes = 0, batches = 0, images = 0
  const request = async input => {
    if (offline) throw new Error('offline')
    assert.doesNotMatch(JSON.stringify(input), /drive|mp3|Changed/)
    if (input.op === 'metadata') batches++
    const { body, status } = await sharedMetadataRequest(web.library, input, async (webId, version) => {
      images++
      assert.equal(webId, track.id)
      assert.equal(version, '7'.repeat(16))
      return Buffer.from([255, 216, 255, 221])
    })
    assert.equal(status, 200)
    assert.doesNotMatch(JSON.stringify(body), /\/music\/|\.mp3|manual_lyrics|hasDraft|md5/)
    return body
  }
  const mirror = new MetadataMirror(cloud, request, process.env.CORNER_DATA_DIR, () => { changes++ })
  t.after(() => mirror.close())
  await mirror.sync()
  assert.equal(mirror.status().matched, 1)
  assert.equal(mirror.status().preferLocalPlayback, false)
  assert.equal(cloud.metadataTargets('desktop')[0].mirroredContent, fileHint(web.library.metadataTargets('web')[0]).content)
  assert.equal(mirror.setLocalPlayback(true).preferLocalPlayback, true)
  const reopened = new MetadataMirror(cloud, request, process.env.CORNER_DATA_DIR, () => {})
  assert.equal(reopened.status().preferLocalPlayback, true)
  reopened.close()
  assert.throws(() => mirror.setLocalPlayback('yes'))
  assert.equal(mirror.setLocalPlayback(false).preferLocalPlayback, false)
  assert.equal(mirror.status().applied, 1)
  assert.equal(mirror.status().errors, 0)
  assert.equal(changes, 1)
  let d = cloud.getTrackDetail(id)
  assert.equal(d.audioIssue, 'preview')
  assert.equal(d.audioReason, 'fixed')
  assert.equal(d.longerDurationSec, 245)
  assert.equal(cloud.listTracksPage('all', 0, 10, '问题音频').total, 1)
  assert.equal(d.title, 'Dawn')
  assert.equal(d.artist, 'Zoë')
  assert.equal(d.localLyrics, 'First')
  assert.equal(d.kindSource, 'web')
  assert.equal(d.fromWeb, true)
  assert.equal(d.coverUrl, 'app-media://' + id + '/cover?v=7777777777777777')
  assert.equal(cloud.listTracksPage('baidu', 0, 12, '岛屿 纯音乐 有歌词').total, 1)
  assert.equal(cloud.listTracksPage('baidu', 0, 12, '歌词草稿').total, 0)
  assert.equal(await mirror.thumbnail(id, '9'.repeat(16)), null)
  const [a, b] = await Promise.all([mirror.thumbnail(id, '7'.repeat(16)), mirror.thumbnail(id, '7'.repeat(16))])
  assert.deepEqual(a, Buffer.from([255, 216, 255, 221]))
  assert.deepEqual(b, a)
  assert.equal(images, 1)
  await mirror.sync()
  await mirror.sync(true)
  assert.equal(batches, 1)
  offline = true
  await mirror.sync()
  assert.equal(mirror.status().connected, false)
  assert.deepEqual(await mirror.thumbnail(id, '7'.repeat(16)), a)
  assert.equal(cloud.getTrackDetail(id).album, enrichment.album)
  offline = false
  await cloud.editTrack(id, { title: 'Custom', artist: d.artist, kind: 'song' })
  await web.library.editTrack(track.id, { title: 'Evening', artist: 'Another', album: 'Sunset', coverUrl: null, lyrics: '' })
  web.db.prepare('UPDATE tracks SET updated_at = updated_at + 100 WHERE id = ?').run(track.id)
  await mirror.sync()
  d = cloud.getTrackDetail(id)
  assert.equal(changes, 2)
  assert.equal(d.title, 'Custom')
  assert.equal(d.artist, 'Another')
  assert.equal(d.album, 'Sunset')
  assert.equal(d.coverUrl, null)
  assert.equal(d.localLyrics, null)
  assert.equal(d.kind, 'song')
  assert.equal(d.kindSource, 'manual')
  assert.equal(d.detectedKind, 'instrumental')
  assert.equal(cloud.upsertBaiduTrack(entry, 3).status, 'unchanged')
  assert.equal(cloud.getTrackDetail(id).artist, 'Another')
  web.db.prepare('UPDATE tracks SET is_deleted = 1 WHERE id = ?').run(track.id)
  await mirror.sync(true)
  assert.equal(mirror.status().matched, 0)
  assert.equal(mirror.status().retained, 1)
  assert.equal(cloud.getTrackDetail(id).artist, 'Another')
  assert.equal(cloud.getTrackDetail(id).title, 'Custom')
  cloud.upsertBaiduTrack({ ...entry, size: entry.size + 1 }, 4)
  assert.equal(cloud.getTrackDetail(id).artist, null)
  assert.equal(cloud.getTrackDetail(id).md5, null)
  assert.equal(cloud.getTrackDetail(id).kind, 'unknown')
  assert.equal(cloud.getTrackDetail(id).title, 'Custom')
  assert.equal(cloud.getTrackDetail(id).fromWeb, undefined)
  assert.equal(cloud.recordCloudDigest(object, 'a'.repeat(32)), false)
})

test('Web declined a stale file and unbounded requests, conflicting Desktop credits never get unrelated album art', async t => {
  const web = localFixture(t)
  const track = web.add('Unsorted')
  web.library.applyEnrichment(web.library.enrichmentTargets(false)[0], enrichment)
  const desktop = fixture(t)
  const id = desktop.library.upsertBaiduTrack({ id: 'drive', name: 'Unsorted.mp3',
    path: '/drive/Unsorted.mp3', size: track.size, modifiedAt: 2 }, 1).trackId
  desktop.library.applyAiIdentification(id, { title: 'Another', artist: 'Elsewhere', album: '', coverUrl: null })
  const request = async data => (await sharedMetadataRequest(web.library, data)).body
  const mirror = new MetadataMirror(desktop.library, request, process.env.CORNER_DATA_DIR, () => {})
  await mirror.sync()
  const detail = desktop.library.getTrackDetail(id)
  assert.equal(detail.artist, 'Elsewhere')
  assert.equal(detail.album, null)
  assert.equal(detail.coverUrl, null)
  assert.equal(detail.kind, 'instrumental')
  assert.equal((await sharedMetadataRequest(web.library, { op: 'metadata', ids: Array(49).fill(track.id) })).status, 400)
  assert.equal((await sharedMetadataRequest(web.library, { op: 'metadata', ids: ['../audio'] })).status, 400)
  writeFileSync(track.path, 'replacement audio')
  assert.deepEqual(await request({ op: 'metadata', ids: [track.id] }), [null])
  mirror.close()
})


test('a replacement at a local path resets analyzed fields and retains independent manual edits', async t => {
  const { library, add } = localFixture(t)
  const old = add('Named')
  library.applyEnrichment(library.enrichmentTargets(false)[0], { ...enrichment, contentMd5: 'a'.repeat(32) })
  await library.editTrack(old.id, { title: 'Dawn', artist: 'Edited', lyrics: 'Manual' })
  const next = add('Named', 'other data')
  assert.equal(next.id, old.id)
  assert.equal(next.title, 'Named')
  assert.equal(next.artist, 'Edited')
  assert.equal(next.album, null)
  assert.equal(next.coverUrl, null)
  assert.equal(next.durationSec, null)
  assert.equal(next.manualLyrics, 'Manual')
  assert.equal(next.md5, null)
  assert.equal(next.kind, 'unknown')
  assert.equal(library.enrichmentTargets(false, true).length, 1)
})

test('automatic scans process new files only, and manual retry can revisit incomplete results', t => {
  const { library, add } = localFixture(t)
  add('Cached')
  const first = library.enrichmentTargets(false, true)[0]
  library.applyEnrichment(first, { ...enrichment, retry: true, album: undefined })
  const second = add('Later')
  assert.deepEqual(library.enrichmentTargets(false, true).map(t => t.id), [second.id])
  assert.equal(library.enrichmentTargets(false).length, 2)
  library.applyEnrichment(library.enrichmentTargets(false, true)[0], enrichment)
  assert.equal(library.enrichmentTargets(false, true).length, 0)
  assert.equal(library.enrichmentTargets(true).length, 1)
})


test('audio issues are searchable separately from identity, with safe links to longer versions and random exclusion', t => {
  const { library, add } = localFixture(t)
  const byName = Object.fromEntries(['full', 'preview', 'damaged', 'shortened', 'unplayable'].map(name => [name, add(name)]))
  add('silent', '')
  const targets = new Map(library.enrichmentTargets(false).map(item => [item.id, item]))
  const digest = 'f'.repeat(32)
  for (const [name, value] of Object.entries(byName)) {
    const result = { ...enrichment,
      ...(name === 'full' ? { contentMd5: digest } : { audioIssue: name, durationSec: 30,
        evidence: { issueReason: 'waveform', longerId: byName.full.id, longerMd5: name === 'preview' ? digest : '0'.repeat(32),
          longerDuration: 241 } }) }
    assert(library.applyEnrichment(targets.get(value.id), result))
  }
  const query = (q, order = 'newest') => library.listTracksPage('all', 0, 20, q, 'all', order)
  assert.equal(query('问题音频').total, 5)
  assert.equal(query('问题音频 纯音乐').total, 4)
  assert.equal(query('问题音频', 'random').total, 3)
  assert.equal(query('无法播放').total, 2)
  assert.equal(query('无法播放', 'random').total, 0)
  assert.equal(query('试听版').tracks[0].id, byName.preview.id)
  assert.equal(query('疑似试听').total, 1)
  assert.equal(query('音频片段').total, 1)
  assert.equal(query('解码异常').total, 1)
  assert.equal(library.getTrackDetail(byName.shortened.id).alternateTrackId, undefined)
  assert.equal(library.getTrackDetail(byName.preview.id).alternateTrackId, byName.full.id)
  assert.equal(library.enrichmentCounts().problems, 5)
  assert.equal(library.enrichmentCounts().unplayable, 2)
  assert(library.applyEnrichment(targets.get(byName.preview.id), { ...enrichment, durationSec: 241,
    evidence: { decoded: true, measured: true } }))
  assert.equal(query('疑似试听').total, 0)
  assert.equal(library.getTrackDetail(byName.preview.id).durationSec, 241)
})

test('Baidu list digests are positive hints only, verified content and packet links are version-bound', t => {
  const { library } = fixture(t)
  const entry = { id: '8383', name: 'Example.mp3', path: '/auto/Example.mp3', size: 1000, modifiedAt: 2000, md5: 'b'.repeat(32) }
  const id = library.upsertBaiduTrack(entry, 1).trackId
  const target = () => library.metadataTargets('desktop')[0]
  const same = fileHint({ id: 'local', path: '/music/Example.mp3', size: 1000, md5: 'a'.repeat(32), revision: 2 })
  const other = fileHint({ id: 'tagged', path: '/music/Tagged.mp3', size: 1100, md5: 'd'.repeat(32), revision: 2 })
  assert.equal(target().md5, null)
  assert.equal(target().listedMd5, entry.md5)
  assert.equal(matchFiles([same], [fileHint(target())]).get(id).id, same.id)
  assert(library.recordCloudDigest(target(), 'c'.repeat(32)))
  assert.equal(matchFiles([same], [fileHint(target())]).size, 0)
  assert(library.recordCloudDigest(target(), 'c'.repeat(32), other.content))
  assert.equal(matchFiles([same, other], [fileHint(target())]).get(id).id, other.id)
  library.upsertBaiduTrack(entry, 2)
  assert.equal(target().equivalentContent, other.content)
  library.upsertBaiduTrack({ ...entry, modifiedAt: 3000 }, 3)
  assert.equal(target().equivalentContent, null)
  assert.equal(target().md5, null)
})

test('Desktop reuses matched local audio and only contacts Baidu on an unavailable copy', async () => {
  const { streamTrack } = await import('./track-stream.ts')
  const library = { resolveMedia: () => ({ kind: 'baidu', path: '/library/tune.mp3' }) }
  let calls = 0
  const baidu = { async stream(path) { assert.equal(path, '/library/tune.mp3'); calls++; return new Response('cloud') } }
  const request = new Request('http://localhost/', { headers: { range: 'bytes=0-3' } })
  const read = handler => streamTrack(library, baidu, {}, 'track', request, handler)
  const source = await read(async (id, req) => {
    assert.equal(req.headers.get('range'), 'bytes=0-3')
    assert.equal(id, 'track')
    return new Response('here', { status: 206 })
  })
  assert.equal(source.status, 206)
  assert.equal(await source.text(), 'here')
  assert.equal(calls, 0)
  assert.equal(await (await read(async () => null)).text(), 'cloud')
  assert.equal(await (await read(async () => { throw new Error('offline') })).text(), 'cloud')
  assert.equal(calls, 2)
  const canceled = new Request('http://localhost/', { signal: AbortSignal.abort() })
  await assert.rejects(streamTrack(library, baidu, {}, 'track', canceled, async () => null), { name: 'AbortError' })
  assert.equal(calls, 2)
})

test('WMA only uses a local decoder and supports simultaneous HEAD, ranges, seeks and replacement', async t => {
  const { streamLocalAudio } = await import('./track-stream.ts')
  const { isAudioFile } = await import('./local-library-scan.ts')
  const { probeAudioFormat } = await import('./track-identification.ts')
  const ffmpeg = ['/opt/homebrew/bin/ffmpeg', '/usr/local/bin/ffmpeg', '/usr/bin/ffmpeg'].find(existsSync)
  assert.equal(isAudioFile('test.WMA'), !!ffmpeg)
  assert.equal(probeAudioFormat('test.WMA'), 'asf')
  if (!ffmpeg) return t.skip('FFmpeg not installed')
  const dir = mkdtempSync(join(tmpdir(), 'corner-wma-test-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'local.WMA')
  execFileSync(ffmpeg, ['-nostdin', '-loglevel', 'error', '-f', 'lavfi', '-i', 'anullsrc=r=44100:cl=stereo',
    '-t', '2', '-c:a', 'wmav2', '-f', 'asf', '-n', file])
  const source = readFileSync(file)
  const load = (range, method = 'GET') => streamLocalAudio(file,
    new Request('http://local/', { method, headers: range ? { Range: range } : {} }))
  const [head, first, end] = await Promise.all([load('', 'HEAD'), load('bytes=0-3'), load('bytes=-20')])
  assert.equal(head.status, 200)
  assert.equal(head.headers.get('Content-Type'), 'audio/flac')
  const length = Number(head.headers.get('Content-Length'))
  assert.ok(length > 8192)
  assert.equal(first.status, 206)
  assert.equal(await first.text(), 'fLaC')
  assert.equal(end.headers.get('Content-Range'), 'bytes ' + (length - 20) + '-' + (length - 1) + '/' + length)
  assert.equal((await end.arrayBuffer()).byteLength, 20)
  assert.equal((await load('bytes=' + length + '-')).status, 416)
  const playing = await load('bytes=2-')
  await playing.body.cancel()
  assert.equal(await (await load('bytes=0-3')).text(), 'fLaC')
  assert.deepEqual(readFileSync(file), source)
  writeFileSync(file, 'not ASF')
  assert.equal((await load('')).status, 415)
})

const { SonioxJobs } = await import('./soniox-jobs.ts')
const { fromTokens, parseTiming, readSonioxCache } = await import('./soniox-lyrics.ts')
const { deflateSync } = await import('node:zlib')

function syntheticTokens(count = 4) {
  return Array.from({ length: count }, (_, i) => ({
    text: ' Section ' + (i + 1) + '.', start_ms: 3000 * i, end_ms: 3000 * i + 500,
    confidence: .96, language: 'en'
  }))
}
const checkSong = { ...enrichment, coverKey: undefined, kind: 'song', contentMd5: 'd'.repeat(32) }
const cacheSha = '7'.repeat(64)
function cacheFor(directory, t, tokens = syntheticTokens()) {
  const base = join(directory, 'soniox-v1', cacheSha.slice(0, 2))
  mkdirSync(base, { recursive: true, mode: 0o700 })
  const filename = join(base, cacheSha + '.json')
  writeFileSync(filename, JSON.stringify({ stage: 'clean', model: 'stt-async-v6', n: tokens.length, ms: 13_000,
    completed: Date.now() / 1000, size: t.size, sha: cacheSha, md5: checkSong.contentMd5, tx: 'one' }), { mode: 0o600 })
  writeFileSync(filename + '.z', deflateSync(JSON.stringify({ tokens, id: 'one' })), { mode: 0o600 })
  return { sha: cacheSha, md5: checkSong.contentMd5 }
}
const makeSong = (f, name, fields = {}) => {
  const row = f.add(name)
  const t = f.library.enrichmentTargets(false).find(file => file.id === row.id)
  assert(f.library.applyEnrichment(t, { ...checkSong, ...fields }))
  return row
}
const waitIdle = async queue => {
  for (let i = 0; i < 100 && queue.status().running; i++) await new Promise(r => setTimeout(r, 5))
  assert.equal(queue.status().running, false)
}

test('Soniox keeps repeated phrases and ignores translated and event tokens, quarantining sparse output', () => {
  const tokens = syntheticTokens()
  const value = fromTokens([{ text: 'noise', is_audio_event: true }, ...tokens,
    { text: 'ignored', translation_status: 'translation' }, { ...tokens[0], start_ms: 12000, end_ms: 12800 }], 13000, 3)
  assert.deepEqual(value.info.starts, [0, 3000, 6000, 9000, 12000])
  assert.deepEqual(value.text.split('\n'), [...tokens, tokens[0]].map(t => t.text.trim()))
  assert.equal(value.info.status, 'ready')
  assert.equal(fromTokens(syntheticTokens(), 180_000, 3).info.status, 'review')
  assert.equal(fromTokens(tokens.map(t => ({ ...t, confidence: 0.4 })), 12_000, 3).info.status, 'review')
  assert.equal(fromTokens([], 13000, 3).text, '')
  assert.equal(fromTokens(syntheticTokens(1), 13000, 3).info.status, 'unclear')
  assert.throws(() => fromTokens(tokens, 1500, 3), /invalid_time/)
  assert.equal(parseTiming(JSON.stringify({ ...value.info, starts: [0, 1, 1, 3, 4] }), value.text), undefined)
})

test('Automatic enrollment skips older, unclassified, instrumental, problematic and previously saved recordings', async t => {
  const f = localFixture(t)
  const older = makeSong(f, 'prior')
  f.db.prepare('UPDATE tracks SET created_at=1 WHERE id=?').run(older.id)
  makeSong(f, 'unknown', { kind: 'unknown' })
  makeSong(f, 'instrumental', { kind: 'instrumental' })
  makeSong(f, 'sample', { audioIssue: 'preview' })
  makeSong(f, 'local', { lyrics: 'already saved' })
  const oldMeta = makeSong(f, 'oldMeta')
  f.library.upsertSongMeta(metadata(oldMeta.path))
  f.library.upsertSongMeta(metadata(oldMeta.path, { lyrics: '', intro: 'New introduction.' }))
  assert.equal(f.library.getSongMeta(oldMeta.id).lyrics, 'Lyrics')
  const cleared = makeSong(f, 'cleared')
  await f.library.editTrack(cleared.id, { title: 'Cleared', artist: 'Artist', lyrics: null })
  const fresh = makeSong(f, 'fresh', { hasDraft: true })
  const directory = dirnameFor(f)
  let config
  const calls = []
  const opts = { directory, music: f.music, script: '', config: { read: () => config, write: c => {config=c} },
    worker: async work => { calls.push(work.track.id); return cacheFor(directory, work.track) } }
  const jobs = new SonioxJobs(f.library, opts)
  jobs.scan()
  assert.deepEqual(calls, [])
  assert.throws(() => jobs.setAutomatic(true))
  jobs.configure('test-provider-key', 2)
  jobs.scan()
  jobs.afterCheck(fresh.id)
  jobs.afterCheck(older.id)
  assert.equal((await jobs.request(fresh.id, 'soniox')).status, 'running')
  await waitIdle(jobs)
  assert.deepEqual(calls, [fresh.id])
  assert.equal(f.library.getTrackDetail(fresh.id).soniox.status, 'ready')
  assert.equal(f.library.listTracksPage('local',0,20,'转录歌词').total, 1)
  assert.equal(f.library.enrichmentCounts().drafts, 0)
  assert.equal(await jobs.importCache(fresh.id, cacheSha), 'skipped')
  await assert.rejects(() => jobs.importCache(undefined, cacheSha), /invalid/)
  const reopened = new SonioxJobs(f.library, opts)
  reopened.scan()
  assert.equal(reopened.automatic, true)
  assert.equal(reopened.busy(older.id), false)
  assert.doesNotMatch(JSON.stringify(jobs.status()), /test-provider-key/)
  reopened.setAutomatic(false)
  const later = makeSong(f, 'later')
  reopened.afterCheck(later.id)
  assert.equal(reopened.busy(later.id), false)
  assert.deepEqual(calls, [fresh.id])
})
test('a full song at a deleted preview path enters the automatic queue once, even after a restart', async t => {
  const f = localFixture(t)
  const original = makeSong(f, 'purchase', { durationSec: 32, audioIssue: 'preview' })
  f.db.prepare('UPDATE tracks SET created_at=1, is_deleted=1 WHERE id=?').run(original.id)
  const since = Date.now()
  const copy = f.add('purchase', '')
  assert.equal(copy.id, original.id)
  const placed = f.add('purchase', 'the longer recording')
  assert.equal(placed.id, original.id)
  assert.equal(placed.durationSec, null)
  assert.deepEqual(f.library.transcriptionTargets(since), [])
  assert.equal(f.db.prepare('SELECT created_at FROM tracks WHERE id=?').get(original.id).created_at, 1)
  const version = f.library.enrichmentTargets(false, true).find(r => r.id === placed.id)
  assert(f.library.applyEnrichment(version, { ...checkSong, durationSec: 220, evidence: { decoded: true } }))
  const arrival = f.db.prepare("SELECT json_extract(evidence_json,'$.clipReplacement.at') as ts FROM track_enrichment WHERE track_id=?").get(original.id).ts
  assert(arrival >= since)
  assert.deepEqual(f.library.transcriptionTargets(arrival + 1), [], 'turning on later never backfills a replacement')
  assert.deepEqual(f.library.transcriptionTargets(since).map(r => r.id), [placed.id])
  const calls = []
  const directory = dirnameFor(f)
  const options = { directory, music: f.music, config: { read: () => ({ key: 'test-provider-key', since }) },
    worker: async ({ track }) => { calls.push(track.id); return cacheFor(directory, track) } }
  const jobs = new SonioxJobs(f.library, options)
  jobs.scan()
  jobs.afterCheck(original.id)
  await waitIdle(jobs)
  assert.equal(f.library.getTrackDetail(placed.id).soniox.status, 'ready')
  const reopened = new SonioxJobs(f.library, options)
  reopened.scan()
  await waitIdle(reopened)
  assert.deepEqual(calls, [original.id])
})

test('a restored file keeps its timed transcript only when the bytes still match', async t => {
  const f = localFixture(t)
  const md5 = createHash('md5').update('local metadata test').digest('hex')
  const original = makeSong(f, 'Archived', { contentMd5: md5 })
  const target = f.library.transcriptionTargets(0, original.id)[0]
  const transcript = fromTokens(syntheticTokens(), 13_000, 3)
  assert(f.library.applyTranscription(target, transcript))
  const before = f.library.getTrackDetail(original.id)
  for (const deleted of [0, 1]) {
    f.db.prepare('UPDATE tracks SET is_deleted=? WHERE id=?').run(deleted, original.id)
    utimesSync(original.path, 1640000000, 1640000000 + deleted)
    const scan = await scanLocalLibrary(f.library, f.music)
    assert.deepEqual(scan.issues, [])
    assert.equal(scan.restoredTracks.length, deleted)
    const next = f.library.getTrackDetail(original.id)
    assert.equal(next.modifiedAt, (1640000000 + deleted) * 1000)
    assert.equal(next.md5, md5)
    assert.equal(next.album, before.album)
    assert.equal(next.localLyrics, transcript.text)
    assert.deepEqual(next.soniox, before.soniox)
    assert.deepEqual(f.library.transcriptionTargets(0), [])
    assert.deepEqual(f.library.enrichmentTargets(false, true), [])
  }
  // A different file of equal length must not inherit lyrics, timing, or duration.
  writeFileSync(original.path, 'x'.repeat(original.size))
  utimesSync(original.path, 1640000002, 1640000002)
  assert.deepEqual((await scanLocalLibrary(f.library, f.music)).issues, [])
  const other = f.library.getTrackDetail(original.id)
  assert.equal(other.size, original.size)
  assert.equal(other.md5, null)
  assert.equal(other.soniox, undefined)
  assert(!other.localLyrics)
  assert.equal(other.durationSec, null)
  assert.equal(f.library.enrichmentTargets(false, true).length, 1)
})

test('same-path clip replacement requires a longer decoded song and respects exclusions', async t => {
  const f = localFixture(t)
  const items = ['full', 'retag', 'same', 'manual', 'instrumental', 'unknown', 'damaged', 'saved', 'unchecked', 'cleared', 'other']
  for (const name of items) {
    const before = makeSong(f, name, { durationSec: 30,
      audioIssue: name === 'other' ? undefined : name === 'full' ? 'shortened' : 'preview' })
    if (name === 'manual') await f.library.editTrack(before.id, { title: name, artist: 'Test', kind: 'instrumental' })
    if (name === 'cleared') await f.library.editTrack(before.id, { title: name, artist: 'Test', lyrics: null })
    f.db.prepare('UPDATE tracks SET created_at=1 WHERE id=?').run(before.id)
    if (name === 'same') {
      f.db.prepare('UPDATE tracks SET is_deleted=1 WHERE id=?').run(before.id)
      f.library.upsertLocalTracksBatch([{ path: before.path, size: before.size, modifiedAt: before.modifiedAt }])
      continue
    }
    f.add(name, 'new version of ' + name + ' with different bytes')
    const target = f.library.enrichmentTargets(false).find(r => r.id === before.id)
    assert(f.library.applyEnrichment(target, { ...checkSong, durationSec: name === 'retag' ? 30.1 : 190,
      evidence: { decoded: name !== 'unchecked', clipReplacement: { at: Date.now(), seconds: 1 } },
      kind: ['instrumental','unknown'].includes(name) ? name : 'song',
      audioIssue: name === 'damaged' ? 'damaged' : undefined,
      lyrics: name === 'saved' ? 'already present' : undefined }))
    if (name === 'manual') assert.equal(f.library.getTrackDetail(before.id).kind, 'instrumental')
  }
  assert.deepEqual(f.library.transcriptionTargets(2).map(r => r.path), [join(f.music, 'full.mp3')])
})

function dirnameFor(f) { return realpathSync(join(f.music, '..')) }

test('Only private receipts for the expected bytes can be attached, and old drafts remain separate', async t => {
  const f = localFixture(t)
  const row = makeSong(f, 'not clear')
  const directory = dirnameFor(f)
  cacheFor(directory, row, [])
  const jobs = new SonioxJobs(f.library, { directory, music: f.music, config: {read: () => undefined} })
  await assert.rejects(() => readSonioxCache(directory, cacheSha, 'c'.repeat(32), row.size), /incomplete/)
  await assert.rejects(() => jobs.importCache(row.id,'../' + cacheSha), /invalid/)
  assert.equal(await jobs.importCache(row.id,cacheSha), 'unclear')
  assert.equal(f.library.getTrackDetail(row.id).localLyrics, null)
  assert.equal(f.library.listTracksPage('local',0,20,'歌词未听清').total, 1)
  assert.equal(f.library.listTracksPage('local',0,20,'缺歌词').total, 1)
  assert.equal(f.library.transcriptionTargets(0).length, 0)
  mkdirSync(join(directory,'drafts'), { mode: 0o700 })
  const name = [row.id,row.size,row.modifiedAt,'json'].join('.')
  writeFileSync(join(directory,'drafts',name),JSON.stringify({size:row.size,mtime:row.modifiedAt,text:'Legacy'}),
    {mode:0o600})
  assert.deepEqual(await jobs.request(row.id, 'legacy'), { status:'legacy',text:'Legacy' })
  assert.equal(f.library.enrichmentCounts().lyrics,0)
})

test('Manual edits during transcription and replaced files win over late callbacks', async t => {
  const f = localFixture(t)
  const row = makeSong(f, 'user')
  const other = makeSong(f,'replaced')
  const directory=dirnameFor(f)
  const jobs=new SonioxJobs(f.library, {directory, music:f.music, config:{read:()=>({key:'test-secret-key',since:null})},
    worker:async ({track})=>{
      if(track.id===row.id) await f.library.editTrack(row.id,{title:'Edited',artist:'Artist',lyrics:'My own text'})
      else writeFileSync(other.path,'different file')
      return cacheFor(directory,track)
    }})
  await jobs.request(row.id,'soniox')
  await jobs.request(other.id,'soniox')
  await waitIdle(jobs)
  assert.equal(f.library.getTrackDetail(row.id).manualLyrics,'My own text')
  assert.equal(f.library.getTrackDetail(row.id).localLyrics,null)
  assert.equal(f.library.getTrackDetail(other.id).localLyrics,null)
  assert(jobs.error(other.id))
})

test('Web keeps timestamps on refresh and mirrors them only to the paired desktop recording', async t => {
  const web=localFixture(t)
  const original=makeSong(web,'timeline')
  const desktop=fixture(t).library
  const entry={id:'netdisk',name:'Track.mp3',path:'/cloud/Track.mp3',size:original.size,modifiedAt:1}
  const id=desktop.upsertBaiduTrack(entry,1).trackId
  desktop.recordCloudDigest(desktop.metadataTargets('desktop')[0],checkSong.contentMd5)
  const mirror=new MetadataMirror(desktop, async input=>(await sharedMetadataRequest(web.library,input)).body,
    process.env.CORNER_DATA_DIR,()=>{})
  t.after(()=>mirror.close())
  await mirror.sync()
  const t1=web.library.transcriptionTargets(0,original.id)[0]
  const result=fromTokens(syntheticTokens(),120_000,100)
  assert(web.library.applyTranscription(t1,result))
  assert(!web.library.applyTranscription(t1,result))
  assert.equal(web.library.enrichmentCounts().reviewLyrics,1)
  await mirror.sync()
  assert.equal(mirror.status().preferLocalPlayback,false)
  assert.equal(desktop.getTrackDetail(id).localLyrics,result.text)
  assert.deepEqual(desktop.getTrackDetail(id).soniox,result.info)
  assert.equal(desktop.listTracksPage('baidu',0,10,'歌词待校对').total,1)
  assert(web.library.applyEnrichment(web.library.getTrackDetail(original.id),checkSong))
  assert.deepEqual(web.library.getTrackDetail(original.id).soniox,result.info)
  await web.library.editTrack(original.id,{title:'Dawn',artist:'Artist',lyrics:'Correction'})
  await mirror.sync()
  assert.equal(desktop.getTrackDetail(id).localLyrics,'Correction')
  assert.equal(desktop.getTrackDetail(id).soniox,undefined)
})


test('A requested line-for-line correction keeps timing, replacing or clearing text hides it', async t => {
  const web=localFixture(t)
  const original=makeSong(web,'edit')
  const target=web.library.transcriptionTargets(0,original.id)[0]
  const result=fromTokens(syntheticTokens(),120_000,100)
  assert(web.library.applyTranscription(target,result))
  const update = lyrics => web.library.editTrack(original.id, { title:'Dawn',artist:'Zoë',lyrics,keepLyricTiming:true })
  const saved=await update(result.text.replace('Section 1','One'))
  assert.equal(saved.soniox.corrected,true)
  assert.equal(saved.soniox.status,'ready')
  assert.equal(saved.soniox.confidence,null)
  assert.deepEqual(saved.soniox.starts,result.info.starts)
  assert(web.library.applyEnrichment(saved,checkSong))
  assert.deepEqual(web.library.getTrackDetail(original.id).soniox,saved.soniox)
  assert.equal((await update('single line')).soniox,undefined)
  assert.equal((await update('')).soniox,undefined)
  assert.equal(web.library.transcriptionTargets(0).length,0)
})

test('A paired desktop keeps old text and translations, including Web-only saved results', async t => {
  const web = localFixture(t)
  const original = makeSong(web, 'web-notes')
  const desktop = fixture(t).library
  const id = desktop.upsertBaiduTrack({ id: 'netdisk', name: 'Track.mp3', path: '/cloud/Track.mp3',
    size: original.size, modifiedAt: 1 }, 1).trackId
  desktop.recordCloudDigest(desktop.metadataTargets('desktop')[0], checkSong.contentMd5)
  const mirror = new MetadataMirror(desktop, async input => (await sharedMetadataRequest(web.library, input)).body,
    process.env.CORNER_DATA_DIR, () => {})
  t.after(() => mirror.close())
  await mirror.sync()
  const lines = [{ original: 'Test line', translated: '测试内容' }]
  web.library.upsertSongMeta(metadata(original.path, { lyricsBilingual: lines }))
  await mirror.sync(true)
  assert.equal(mirror.status().applied, 1)
  assert.deepEqual(desktop.getSongMeta(id).lyricsBilingual, lines)
  assert.equal(desktop.getSongMeta(id).intro, 'Introduction')
  assert.equal(desktop.getTrackDetail(id).localLyrics, 'Test line')
  assert.equal(desktop.getSongMeta(id).path, '/cloud/Track.mp3')
  desktop.upsertSongMeta(metadata('/cloud/Track.mp3', { source: 'baidu', lyrics: 'Kept original' }))
  await web.library.editTrack(original.id, { title: 'Edited', artist: 'Artist', lyrics: 'New text' })
  await mirror.sync()
  assert.equal(desktop.getSongMeta(id).lyrics, 'Kept original')
  assert.equal(desktop.getTrackDetail(id).localLyrics, null)
  assert.equal(desktop.enrichmentCounts('all').lyrics, 1)
})


test('confidence alone cannot certify sparse, interrupted or repetitive lyrics', () => {
  const tokens = syntheticTokens(20)
  const gap = tokens.map((v, i) => i < 10 ? v : { ...v, start_ms: v.start_ms + 130000, end_ms: v.end_ms + 130000 })
  assert.equal(fromTokens(gap, 202000, 1).info.status, 'review')
  const thin = tokens.map((v, i) => ({ ...v, text: ' ' + i, start_ms: i * 8000, end_ms: i * 8000 + 1000 }))
  assert.equal(fromTokens(thin, 160000, 1).info.status, 'review')
  const repeat = tokens.map((v,i) => i > 4 ? { ...v, text: ' Section 1!' } : v)
  const result = fromTokens(repeat, 60000, 1)
  assert.equal(result.info.status, 'review')
  assert.equal(result.info.starts.length, 20)
  assert.equal(fromTokens(tokens, 60000, 1).info.status, 'ready')
})

test('Web removal is bound to the displayed file and rolls back a failed trash operation', async t => {
  const { library, add } = localFixture(t)
  const original = add('Checked')
  const empty = add('Empty', '')
  const paths = []
  globalThis.mockTrash = async path => { paths.push(path); throw new Error('read only') }
  t.after(() => { delete globalThis.mockTrash })
  const del = item => library.deleteLocalTrack(item.id, item.localDeleteVersion)
  await assert.rejects(library.deleteLocalTrack(original.id, ''), /刷新/)
  await assert.rejects(del(empty), /未删除/)
  assert.equal(library.getTrackDetail(empty.id).audioIssue, 'empty')
  assert.deepEqual(paths, [empty.path])
  writeFileSync(original.path, 'a replacement')
  await assert.rejects(del(original), /变化/)
  globalThis.mockTrash = async path => { paths.push(path); rmSync(path) }
  await del(empty)
  assert.deepEqual(paths, [empty.path, empty.path])
  assert(!library.getTrackDetail(empty.id))
  assert.equal(library.enrichmentCounts().empty, 0)
  assert(existsSync(original.path))
})

test('Web missing paths and Unicode aliases never trash a shared or restored file', async t => {
  const { library, db, add } = localFixture(t)
  const file = add('Songs')
  const hidden = add('Absent')
  const keeper = add('Cafe\u0301')
  const aliasPath = keeper.path.normalize('NFC')
  if (!existsSync(aliasPath)) linkSync(keeper.path, aliasPath)
  library.upsertLocalTracksBatch([{ path: aliasPath, size: keeper.size, modifiedAt: keeper.modifiedAt }])
  const alias = library.getTrackDetailByPath(aliasPath)
  rmSync(file.path)
  rmSync(hidden.path)
  library.updateLocalAvailability(new Set([keeper.path]))
  const del = id => library.deleteLocalTrack(id, library.getTrackDetail(id).localDeleteVersion)
  await assert.rejects(library.deleteLocalTrack(alias.id, alias.localDeleteVersion), /刷新/)
  assert.equal(library.getTrackDetail(alias.id).audioIssue, 'duplicate')
  assert.equal(library.enrichmentCounts().aliases, 1)
  await assert.rejects(del(keeper.id), /重复路径/)
  db.prepare('INSERT INTO favorites VALUES (?, 100)').run(alias.id)
  await del(alias.id)
  assert.equal(library.enrichmentCounts().aliases, 0)
  assert.ok(db.prepare('SELECT * FROM favorites WHERE track_id = ?').get(keeper.id))
  assert(existsSync(keeper.path))
  assert(library.getTrackDetail(keeper.id))
  assert(!library.getTrackDetail(alias.id))
  writeFileSync(file.path, 'is back')
  await assert.rejects(del(file.id), /已恢复/)
  assert(existsSync(file.path))
  assert.equal(library.getTrackDetail(hidden.id).audioIssue, 'missing')
  await del(hidden.id)
  assert(!library.getTrackDetail(hidden.id))
  assert.equal(library.enrichmentCounts().missing, 1)
})

test('pending transcript accepts the displayed version once and preserves timing and original evidence', async t => {
  const web = localFixture(t)
  const { library } = web
  const { id } = makeSong(web, 'approve')
  const transcript = fromTokens(syntheticTokens(), 120_000, 100)
  assert(library.applyTranscription(library.transcriptionTargets(0, id)[0], transcript))
  const { title, artist, lyricReviewVersion } = library.getTrackDetail(id)
  const confirm = (input = {}) => library.editTrack(id, { title, artist, confirmLyricReview: lyricReviewVersion, ...input }, true)
  await assert.rejects(confirm({ confirmLyricReview: 'stale' }), /核对/)
  await assert.rejects(confirm({ lyrics: '', keepLyricTiming: true }), /空白/)
  await assert.rejects(confirm({ lyrics: 'single line', keepLyricTiming: true }), /行数/)
  assert.equal(library.enrichmentCounts().reviewLyrics, 1)
  const next = await confirm()
  assert.equal(next.lyricReviewVersion, undefined)
  assert.equal(next.manualLyrics, transcript.text)
  assert.equal(next.localLyrics, transcript.text)
  assert.deepEqual(next.soniox.starts, transcript.info.starts)
  assert.equal(next.soniox.status, 'ready')
  assert(next.soniox.corrected)
  assert.equal(library.enrichmentCounts().reviewLyrics, 0)
  await assert.rejects(confirm(), /核对/)
  assert.equal(library.transcriptionTargets(0).length, 0)
})

test('user-confirmed names leave no invented recording ID and survive background work', async t => {
  const { library, add } = localFixture(t)
  const { id } = add('copy')
  assert(library.applyEnrichment(library.enrichmentTargets(false)[0], { ...enrichment, source: 'tags', url: undefined }))
  const row = library.getTrackDetail(id)
  const input = { title: row.title, artist: row.artist, confirmNames: row.nameReviewVersion }
  assert(input.confirmNames)
  await assert.rejects(library.editTrack(id, { ...input, artist: 'different' }, true), /核对/)
  const next = await library.editTrack(id, input, true)
  assert.equal(next.identificationSource, 'confirmed')
  assert(next.identified)
  assert.equal(next.mbRecordingId, null)
  assert.equal(next.nameReviewVersion, undefined)
  assert.equal(library.listTracksPage('local', 0, 10, '', 'unidentified').total, 0)
  assert(library.applyEnrichment(next, { ...enrichment, source: 'tags', title: 'incorrect', artist: 'x' }))
  const after = library.getTrackDetail(id)
  assert.equal(after.title, row.title)
  assert.equal(after.artist, row.artist)
  assert.equal(after.identificationSource, 'confirmed')
  assert(after.identified)
})

test('AI only repairs legacy encoded fields with a corroborated title and artist, respecting edits', async t => {
  const { library, db, track } = fixture(t)
  track('legacy', '/music/legacy.mp3', 'baidu')
  const result = { title: 'Bleeding Wolves (狼)', album: 'Bleeding Wolves', artist: 'Matthew Lien', coverUrl: cover }
  const reset = () => db.exec("UPDATE tracks SET title='ÀÇ', album='ÀÇ', artist='Matthew Lien', ai_identified_at=123 WHERE id='legacy'")
  reset()
  library.applyAiIdentification('legacy', { ...result, artist: 'Unrelated' })
  assert.equal(library.getTrackDetail('legacy').title, 'ÀÇ')
  library.applyAiIdentification('legacy', result)
  assert.equal(library.getTrackDetail('legacy').title, result.title)
  assert.equal(library.getTrackDetail('legacy').album, result.album)
  await library.editTrack('legacy', { title: 'ÀÇ', artist: result.artist, album: 'ÀÇ' })
  library.applyAiIdentification('legacy', result)
  assert.equal(library.getTrackDetail('legacy').title, 'ÀÇ')
  assert.equal(library.getTrackDetail('legacy').album, 'ÀÇ')
})

test('Baidu commits one complete tree, including WMA, without confusing moved and replaced tracks', async t => {
  const { library, db } = fixture(t)
  const { syncBaiduDirectory, resyncBaiduDirectory } = await import('./baidu-sync.ts')
  const file = (id, name) => ({ id, name, path: '/auto/' + name, isDirectory: false, size: 8000,
    modifiedAt: 1100, md5: id.padStart(32, 'a') })
  const a = file('1', 'A.WMA'), b = file('2', 'B.mp3')
  let current = [a, b, file('3', 'C.jpg')]
  const cloud = { listDirectory: async () => current }
  const first = await syncBaiduDirectory(cloud, library, '/auto/', 'Collection', () => {})
  assert.equal(first.added, 2)
  const [ta, tb] = first.addedTracks
  db.prepare('INSERT INTO favorites VALUES (?,100)').run(ta.id)
  await library.editTrack(ta.id, { title: 'Edited A', artist: 'Performer', lyrics: 'note' })
  library.recordCloudDigest(library.metadataTargets('desktop').find(x => x.id === ta.id), a.md5)
  const refresh = () => resyncBaiduDirectory(cloud, library, '/auto', () => {})
  current = [{ ...a, path: b.path, name: b.name, modifiedAt: 1200 }, { ...b, path: a.path, name: a.name, modifiedAt: 1300 }]
  const swapped = await refresh()
  assert.equal(swapped.playlistId, first.playlistId)
  assert.deepEqual([swapped.updated, swapped.added, swapped.removed], [2, 0, 0])
  assert.equal(library.getTrackDetail(ta.id).path, b.path)
  assert.equal(library.getTrackDetail(ta.id).md5, a.md5)
  assert.equal(library.getTrackDetail(tb.id).path, a.path)
  assert.equal(library.getTrackDetail(ta.id).manualLyrics, 'note')
  assert.equal(library.getTrackDetail(tb.id).manualLyrics, null)
  assert.equal(library.getTrackDetail(ta.id).title, 'Edited A')
  current = [file('8', b.name)]
  const replaced = await refresh()
  assert.equal(replaced.added, 1)
  assert.equal(replaced.removed, 2)
  const newId = replaced.addedTracks[0].id
  assert.notEqual(newId, ta.id)
  assert(!library.getTrackDetail(ta.id))
  assert.equal(library.getTrackDetail(newId).manualLyrics, null)
  assert(!db.prepare('SELECT * FROM favorites WHERE track_id=?').get(newId))
  current = [file('9', 'one.mp3'), file('9', 'two.mp3')]
  await assert.rejects(refresh(), /重复/)
  assert.equal(library.listPlaylistTracks(first.playlistId)[0].id, newId)
  assert.throws(() => library.applyBaiduListing('/auto', current), /变化/)
  assert.equal(library.listPlaylistTracks(first.playlistId)[0].id, newId)
  assert.equal(library.listTracksPage('baidu', 0, 10).total, 1)
  const provider = { listDirectory: async dir => {
    if (dir === '/auto') return [a, { ...file('99', 'inner'), isDirectory: true }]
    throw Error('offline')
  } }
  await assert.rejects(resyncBaiduDirectory(provider, library, '/auto', () => {}), /offline/)
  assert.equal(library.listTracksPage('baidu', 0, 10).total, 1)
  assert.equal(library.listPlaylistTracks(first.playlistId)[0].id, newId)
})

test('an authenticated catalog key rotation on a verified Baidu move refreshes only mirror-owned labels', async t => {
  const { library } = fixture(t)
  const a = { id: '812', name: 'Original.mp3', path: '/auto/Original.mp3', size: 9600, modifiedAt: 100, md5: 'a'.repeat(32) }
  const { trackId } = library.upsertBaiduTrack(a, 1)
  const apply = (key, title) => {
    const meta = { ...enrichment, webId: 'ts1:' + key.repeat(64), revision: 1, title, artist: 'Artist ' + title,
      kindSource: 'web', evidence: { sameAudio: true } }
    return library.applyCloudMetadata(library.metadataTargets('desktop')[0], meta, meta)
  }
  assert(apply('a', 'First'))
  await library.editTrack(trackId, { title: 'First', artist: 'My artist' })
  const moved = { ...a, name: 'Renamed.mp3', path: '/auto/Renamed.mp3', modifiedAt: 250 }
  assert.equal(library.upsertBaiduTrack(moved, 2).trackId, trackId)
  assert(apply('b', 'Second'))
  const detail = library.getTrackDetail(trackId)
  assert.equal(detail.title, 'Second')
  assert.equal(detail.artist, 'My artist')
})

test('Baidu WMA coalesces range probes, preserves decoded seeks, and rejects changed or oversized inputs', async t => {
  const { streamTrack } = await import('./track-stream.ts')
  let bytes
  const folder = mkdtempSync(join(tmpdir(), 'corner-wma-test-'))
  const path = join(folder, 'silence.wma')
  t.after(() => rmSync(folder, { recursive: true, force: true }))
  // ASF muxed to a pipe is a broadcast stream with no packet count. Use a
  // seekable target to exercise the finite file format stored on the drive.
  try {
    execFileSync('ffmpeg', ['-nostdin', '-loglevel', 'error', '-f', 'lavfi', '-i',
      'anullsrc=r=44100:cl=stereo', '-t', '1', '-c:a', 'wmav2', '-f', 'asf', path])
    bytes = readFileSync(path)
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
    t.skip('ffmpeg is required only to generate the silent fixture')
    return
  }
  const { library } = fixture(t)
  const file = { id: '841', path: '/auto/Example.wma', name: 'Example.wma', size: bytes.length, modifiedAt: 33 }
  const { trackId } = library.upsertBaiduTrack(file, 1)
  let count = 0
  const provider = { async stream(path, request) {
    count++
    assert.equal(request.headers.get('range'), null)
    return new Response(bytes)
  } }
  const read = (range, method = 'GET') => streamTrack(library, provider, null, trackId, new Request('https://example.invalid', {
    method, headers: range ? { range } : {}
  }))
  const [head, first] = await Promise.all([read(null, 'HEAD'), read('bytes=0-43')])
  assert.equal(head.status, 200)
  assert.equal(head.headers.get('content-type'), 'audio/wav')
  assert.equal(head.body, null)
  const size = Number(head.headers.get('content-length'))
  assert.equal(first.status, 206)
  assert.equal(first.headers.get('content-range'), 'bytes 0-43/' + size)
  const wave = Buffer.from(await first.arrayBuffer())
  assert.equal(wave.toString('ascii', 0, 4), 'RIFF')
  assert.equal(wave.readUInt32LE(40), size - 44)
  assert.equal((await (await read('bytes=-17')).arrayBuffer()).byteLength, 17)
  assert.equal((await read('bytes=' + size + '-')).status, 416)
  assert.equal(count, 1)
  library.upsertBaiduTrack({ ...file, modifiedAt: 44, size: file.size - 1 }, 2)
  assert.equal((await read()).status, 415)
  assert.equal(count, 2)
  library.upsertBaiduTrack({ ...file, modifiedAt: 55, size: 40 * 1024 * 1024 }, 3)
  assert.equal((await read()).status, 413)
  assert.equal(count, 2)
})
