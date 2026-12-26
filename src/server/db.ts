import { DatabaseSync } from 'node:sqlite';
import { DB_PATH } from './config.js';

export const db = new DatabaseSync(DB_PATH);

db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA synchronous = NORMAL;
  PRAGMA foreign_keys = ON;

  CREATE TABLE IF NOT EXISTS artists (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    normalized_name TEXT NOT NULL UNIQUE,
    image_path TEXT,
    aliases_json TEXT NOT NULL DEFAULT '[]',
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS tracks (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    title TEXT NOT NULL,
    normalized_title TEXT NOT NULL,
    artist_id INTEGER NOT NULL REFERENCES artists(id) ON DELETE CASCADE,
    album TEXT,
    genre TEXT,
    release_year INTEGER,
    duration_sec REAL NOT NULL DEFAULT 0,
    file_path TEXT UNIQUE,
    file_size INTEGER NOT NULL DEFAULT 0,
    file_hash TEXT,
    cover_path TEXT,
    source_origin TEXT NOT NULL DEFAULT 'local',
    enriched INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS devices (
    id TEXT PRIMARY KEY,
    nickname TEXT NOT NULL,
    platform TEXT NOT NULL,
    last_synced_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS play_sessions (
    uuid TEXT PRIMARY KEY,
    track_id INTEGER NOT NULL REFERENCES tracks(id) ON DELETE CASCADE,
    device_id TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
    player_app TEXT NOT NULL DEFAULT 'PulseWrap PWA',
    started_at TEXT NOT NULL,
    ended_at TEXT NOT NULL,
    active_seconds REAL NOT NULL,
    counted_as_play INTEGER NOT NULL DEFAULT 0,
    was_offline INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS playlists (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    description TEXT,
    is_wrapped INTEGER NOT NULL DEFAULT 0,
    wrapped_key TEXT UNIQUE,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS playlist_tracks (
    playlist_id INTEGER NOT NULL REFERENCES playlists(id) ON DELETE CASCADE,
    track_id INTEGER NOT NULL REFERENCES tracks(id) ON DELETE CASCADE,
    position INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (playlist_id, track_id)
  );

  CREATE INDEX IF NOT EXISTS idx_tracks_artist ON tracks(artist_id);
  CREATE INDEX IF NOT EXISTS idx_tracks_hash ON tracks(file_hash);
  CREATE INDEX IF NOT EXISTS idx_sessions_started ON play_sessions(started_at);
  CREATE INDEX IF NOT EXISTS idx_sessions_track ON play_sessions(track_id);
  CREATE INDEX IF NOT EXISTS idx_sessions_device ON play_sessions(device_id);
`);

// Safe incremental schema migrations
const trackCols = new Set(
  (db.prepare('PRAGMA table_info(tracks)').all() as Array<{ name: string }>).map((c) => c.name)
);
if (!trackCols.has('lyrics_plain')) {
  db.exec('ALTER TABLE tracks ADD COLUMN lyrics_plain TEXT');
}
if (!trackCols.has('lyrics_synced')) {
  db.exec('ALTER TABLE tracks ADD COLUMN lyrics_synced TEXT');
}
if (!trackCols.has('lyrics_source')) {
  db.exec('ALTER TABLE tracks ADD COLUMN lyrics_source TEXT');
}
if (!trackCols.has('audio_quality')) {
  db.exec('ALTER TABLE tracks ADD COLUMN audio_quality TEXT');
}
if (!trackCols.has('is_liked')) {
  db.exec('ALTER TABLE tracks ADD COLUMN is_liked INTEGER NOT NULL DEFAULT 0');
}
if (!trackCols.has('liked_at')) {
  db.exec('ALTER TABLE tracks ADD COLUMN liked_at TEXT');
}
if (!trackCols.has('track_number')) {
  db.exec('ALTER TABLE tracks ADD COLUMN track_number INTEGER');
}
if (!trackCols.has('disc_number')) {
  db.exec('ALTER TABLE tracks ADD COLUMN disc_number INTEGER');
}
if (!trackCols.has('lyrics_offset_ms')) {
  db.exec('ALTER TABLE tracks ADD COLUMN lyrics_offset_ms INTEGER NOT NULL DEFAULT 0');
}

const playlistCols = new Set(
  (db.prepare('PRAGMA table_info(playlists)').all() as Array<{ name: string }>).map((c) => c.name)
);
if (!playlistCols.has('cover_path')) {
  db.exec('ALTER TABLE playlists ADD COLUMN cover_path TEXT');
}

export function ensureDevice(id: string, nickname: string, platform: string): void {
  const stmt = db.prepare(`
    INSERT INTO devices (id, nickname, platform, last_synced_at)
    VALUES (?, ?, ?, CURRENT_TIMESTAMP)
    ON CONFLICT(id) DO UPDATE SET
      nickname = COALESCE(NULLIF(excluded.nickname, ''), devices.nickname),
      platform = COALESCE(NULLIF(excluded.platform, ''), devices.platform),
      last_synced_at = CURRENT_TIMESTAMP
  `);
  stmt.run(id, nickname || 'My Device', platform || 'Web');
}
