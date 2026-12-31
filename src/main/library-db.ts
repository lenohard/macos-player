import { DatabaseSync } from 'node:sqlite'
import { join } from 'path'
import { getDataDir } from './data-path'

const SCHEMA_VERSION = 9

const MIGRATION_V1 = `
CREATE TABLE IF NOT EXISTS schema_meta (
  version INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS sources (
  id TEXT PRIMARY KEY,
  type TEXT NOT NULL,
  name TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS tracks (
  id TEXT PRIMARY KEY,
  source_id TEXT NOT NULL REFERENCES sources(id),
  remote_id TEXT,
  path TEXT NOT NULL,
  title TEXT NOT NULL,
  artist TEXT,
  duration_sec REAL,
  size INTEGER NOT NULL DEFAULT 0,
  modified_at INTEGER NOT NULL DEFAULT 0,
  md5 TEXT,
  is_deleted INTEGER NOT NULL DEFAULT 0,
  last_seen_sync INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE(source_id, path)
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_tracks_source_remote
  ON tracks(source_id, remote_id)
  WHERE remote_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_tracks_source_active
  ON tracks(source_id, is_deleted, title);

CREATE TABLE IF NOT EXISTS library_roots (
  id TEXT PRIMARY KEY,
  source_id TEXT NOT NULL REFERENCES sources(id),
  root_path TEXT NOT NULL,
  playlist_id TEXT,
  last_sync_at INTEGER,
  last_sync_status TEXT,
  UNIQUE(source_id, root_path)
);

CREATE TABLE IF NOT EXISTS playlists (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS playlist_tracks (
  playlist_id TEXT NOT NULL REFERENCES playlists(id) ON DELETE CASCADE,
  track_id TEXT NOT NULL REFERENCES tracks(id),
  position INTEGER NOT NULL,
  added_at INTEGER NOT NULL,
  PRIMARY KEY (playlist_id, track_id)
);

CREATE INDEX IF NOT EXISTS idx_playlist_tracks_order
  ON playlist_tracks(playlist_id, position);
`

const MIGRATION_V2 = `
CREATE TABLE IF NOT EXISTS queue_tracks (
  position INTEGER PRIMARY KEY,
  track_id TEXT NOT NULL REFERENCES tracks(id)
);

CREATE TABLE IF NOT EXISTS queue_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  current_index INTEGER NOT NULL DEFAULT -1,
  shuffle INTEGER NOT NULL DEFAULT 0,
  repeat_mode TEXT NOT NULL DEFAULT 'off',
  play_order TEXT NOT NULL DEFAULT '[]'
);
`

const MIGRATION_V3 = `
CREATE TABLE IF NOT EXISTS favorites (
  track_id TEXT PRIMARY KEY REFERENCES tracks(id) ON DELETE CASCADE,
  added_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS play_history (
  track_id TEXT NOT NULL REFERENCES tracks(id) ON DELETE CASCADE,
  played_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_play_history_played
  ON play_history(played_at DESC);
`

const MIGRATION_V4 = `
CREATE TABLE IF NOT EXISTS song_meta (
  id TEXT PRIMARY KEY,
  path TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL,
  intro TEXT NOT NULL DEFAULT '',
  lyrics TEXT NOT NULL DEFAULT '',
  lyrics_bilingual TEXT NOT NULL DEFAULT '[]',
  source TEXT NOT NULL DEFAULT '',
  model TEXT NOT NULL DEFAULT '',
  found INTEGER NOT NULL DEFAULT 0,
  reason TEXT,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_song_meta_title
  ON song_meta(title COLLATE NOCASE);
`

const MIGRATION_V5 = `
CREATE TABLE IF NOT EXISTS song_info_tasks (
  id TEXT PRIMARY KEY,
  track_id TEXT,
  prompt TEXT NOT NULL,
  path TEXT NOT NULL,
  title TEXT NOT NULL,
  artist TEXT,
  source TEXT NOT NULL DEFAULT '',
  model TEXT NOT NULL,
  status TEXT NOT NULL,
  started_at INTEGER NOT NULL,
  finished_at INTEGER,
  tool_call_count INTEGER NOT NULL DEFAULT 0,
  current_tool TEXT,
  message TEXT,
  result_json TEXT
);

CREATE INDEX IF NOT EXISTS idx_song_info_tasks_running
  ON song_info_tasks(track_id, started_at DESC)
  WHERE status = 'running';

CREATE INDEX IF NOT EXISTS idx_song_info_tasks_finished
  ON song_info_tasks(finished_at DESC)
  WHERE status != 'running';
`

const MIGRATION_V6 = `
ALTER TABLE tracks ADD COLUMN album TEXT;
ALTER TABLE tracks ADD COLUMN cover_url TEXT;
ALTER TABLE tracks ADD COLUMN mb_recording_id TEXT;
ALTER TABLE tracks ADD COLUMN mb_release_id TEXT;
ALTER TABLE tracks ADD COLUMN mb_artist_id TEXT;
ALTER TABLE tracks ADD COLUMN mb_score INTEGER;
ALTER TABLE tracks ADD COLUMN mb_identified_at INTEGER;
`

const MIGRATION_V7 = `
ALTER TABLE tracks ADD COLUMN ai_identified_at INTEGER;
ALTER TABLE tracks ADD COLUMN manual_song_fields INTEGER NOT NULL DEFAULT 0;
ALTER TABLE tracks ADD COLUMN manual_lyrics TEXT;
ALTER TABLE song_meta ADD COLUMN artist TEXT;
ALTER TABLE song_meta ADD COLUMN album TEXT;
ALTER TABLE song_meta ADD COLUMN cover_url TEXT;

-- Previous successful track-bound searches counted as recognition; their
-- original result format did not store a structured album or cover.
UPDATE tracks SET ai_identified_at = previous.finished_at
FROM (
  SELECT track_id, path, source, MAX(finished_at) AS finished_at
  FROM song_info_tasks WHERE status = 'succeeded' AND track_id IS NOT NULL
  GROUP BY track_id, path, source
) AS previous
WHERE tracks.id = previous.track_id AND tracks.path = previous.path AND tracks.source_id = previous.source;
`

const MIGRATION_V8 = `
ALTER TABLE playlists ADD COLUMN cover_url TEXT;
ALTER TABLE playlists ADD COLUMN description TEXT;
`

// Keep file-bound evidence and user corrections separate. An old observation
// cannot describe a replacement file with the same path.
const MIGRATION_V9 = `
-- Baidu list responses can report a different digest even after a byte-for-byte
-- verified upload. Only use this hint as positive evidence.
ALTER TABLE tracks ADD COLUMN listed_md5 TEXT;
ALTER TABLE tracks ADD COLUMN equivalent_content TEXT;
CREATE TABLE track_enrichment (
  track_id TEXT PRIMARY KEY REFERENCES tracks(id) ON DELETE CASCADE,
  size INTEGER NOT NULL,
  modified_at INTEGER NOT NULL,
  checked_at INTEGER,
  source TEXT CHECK(source IN ('tags','catalog','fingerprint','luna')),
  source_url TEXT,
  cover_key TEXT,
  cached_cover_url TEXT,
  mirror_id TEXT,
  mirror_revision INTEGER,
  mirrored_values TEXT,
  actual_duration REAL,
  audio_issue TEXT CHECK(audio_issue IN ('shortened','preview','damaged','unplayable')),
  search_aliases TEXT,
  search_text TEXT,
  local_lyrics TEXT,
  has_draft INTEGER NOT NULL DEFAULT 0,
  detected_kind TEXT NOT NULL DEFAULT 'unknown' CHECK(detected_kind IN ('song','instrumental','unknown')),
  manual_kind TEXT CHECK(manual_kind IN ('song','instrumental','unknown')),
  kind_source TEXT CHECK(kind_source IN ('audio','audio-web','audio-lyrics','audio-transcript','web')),
  sample_count INTEGER NOT NULL DEFAULT 0,
  retry INTEGER NOT NULL DEFAULT 0,
  original_json TEXT,
  evidence_json TEXT
);
`

function migrate(db: DatabaseSync): void {
  const hasMeta = db.prepare(`
    SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'schema_meta'
  `).get() as { name: string } | undefined
  const versionRow = hasMeta
    ? db.prepare('SELECT version FROM schema_meta LIMIT 1').get() as { version: number } | undefined
    : undefined
  const currentVersion = versionRow?.version ?? 0

  if (currentVersion > SCHEMA_VERSION) {
    throw new Error(`不支持的音乐库版本：${currentVersion}`)
  }
  if (currentVersion === SCHEMA_VERSION) return

  db.exec('BEGIN')
  try {
    if (!hasMeta) {
      db.exec(MIGRATION_V1)
      db.prepare('INSERT INTO schema_meta (version) VALUES (?)').run(1)
      db.prepare('INSERT INTO sources (id, type, name) VALUES (?, ?, ?)').run('local', 'local', '本地音乐')
      db.prepare('INSERT INTO sources (id, type, name) VALUES (?, ?, ?)').run('baidu', 'baidu', '百度网盘')
      db.prepare('INSERT INTO sources (id, type, name) VALUES (?, ?, ?)').run('quark', 'quark', '夸克网盘')
    }
    if (currentVersion < 2) {
      db.exec(MIGRATION_V2)
    }
    if (currentVersion < 3) {
      db.exec(MIGRATION_V3)
    }
    if (currentVersion < 4) {
      db.exec(MIGRATION_V4)
    }
    if (currentVersion < 5) {
      db.exec(MIGRATION_V5)
    }
    if (currentVersion < 6) {
      db.exec(MIGRATION_V6)
    }
    if (currentVersion < 7) {
      db.exec(MIGRATION_V7)
    }
    if (currentVersion < 8) {
      db.exec(MIGRATION_V8)
    }
    if (currentVersion < 9) db.exec(MIGRATION_V9)
    db.prepare('UPDATE schema_meta SET version = ?').run(SCHEMA_VERSION)
    db.exec('COMMIT')
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
}

export function openLibraryDatabase(): DatabaseSync {
  const dbPath = join(getDataDir(), 'library.sqlite')
  const db = new DatabaseSync(dbPath)
  db.exec('PRAGMA journal_mode = WAL')
  db.exec('PRAGMA foreign_keys = ON')
  migrate(db)
  return db
}

export type LibraryDatabase = DatabaseSync
