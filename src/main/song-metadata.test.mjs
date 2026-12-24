import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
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
export const shell = new Proxy({}, { get: () => () => Promise.resolve('') })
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
  assert.equal(db.prepare('SELECT version FROM schema_meta').get().version, 8)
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

test('populated V6 migrates through V8 with only matching successful track-bound tasks', t => {
  const base = mkdtempSync(join(tmpdir(), 'corner-song-meta-v6-'))
  process.env.CORNER_DATA_DIR = join(base, 'data')
  let db = openLibraryDatabase()
  t.after(() => { db.close(); rmSync(base, { recursive: true, force: true }) })
  // Reconstruct V6 using the normal schema, removing both V7 and V8 additions.
  db.exec(`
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
  assert.equal(db.prepare('SELECT version FROM schema_meta').get().version, 8)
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
