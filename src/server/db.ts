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

  CREATE TABLE IF NOT EXISTS telegram_imported_files (
    file_unique_id TEXT PRIMARY KEY,
    track_id INTEGER REFERENCES tracks(id) ON DELETE SET NULL,
    file_name TEXT,
    imported_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS track_artists (
    track_id INTEGER NOT NULL REFERENCES tracks(id) ON DELETE CASCADE,
    artist_id INTEGER NOT NULL REFERENCES artists(id) ON DELETE CASCADE,
    position INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (track_id, artist_id)
  );

  CREATE TABLE IF NOT EXISTS track_album_artists (
    track_id INTEGER NOT NULL REFERENCES tracks(id) ON DELETE CASCADE,
    artist_id INTEGER NOT NULL REFERENCES artists(id) ON DELETE CASCADE,
    position INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (track_id, artist_id)
  );

  CREATE INDEX IF NOT EXISTS idx_tracks_artist ON tracks(artist_id);
  CREATE INDEX IF NOT EXISTS idx_tracks_hash ON tracks(file_hash);
  CREATE INDEX IF NOT EXISTS idx_track_artists_artist ON track_artists(artist_id);
  CREATE INDEX IF NOT EXISTS idx_track_album_artists_artist ON track_album_artists(artist_id);
  CREATE INDEX IF NOT EXISTS idx_sessions_started ON play_sessions(started_at);
  CREATE INDEX IF NOT EXISTS idx_sessions_track ON play_sessions(track_id);
  CREATE INDEX IF NOT EXISTS idx_sessions_device ON play_sessions(device_id);

  CREATE TABLE IF NOT EXISTS device_local_tracks (
    device_id TEXT NOT NULL,
    file_hash TEXT NOT NULL,
    local_path TEXT,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (device_id, file_hash)
  );
  CREATE INDEX IF NOT EXISTS idx_device_local_hash ON device_local_tracks(file_hash);

  CREATE TABLE IF NOT EXISTS laptop_pull_queue (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    track_id INTEGER NOT NULL REFERENCES tracks(id) ON DELETE CASCADE,
    target_device_id TEXT,
    status TEXT NOT NULL DEFAULT 'pending',
    error TEXT,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
  CREATE INDEX IF NOT EXISTS idx_laptop_pull_status ON laptop_pull_queue(status);
`);

// Safe incremental schema migrations
const trackCols = new Set(
  (db.prepare('PRAGMA table_info(tracks)').all() as Array<{ name: string }>).map((c) => c.name)
);
if (!trackCols.has('storage_provider')) {
  db.exec("ALTER TABLE tracks ADD COLUMN storage_provider TEXT NOT NULL DEFAULT 'local'");
}
if (!trackCols.has('storage_key')) {
  db.exec('ALTER TABLE tracks ADD COLUMN storage_key TEXT');
}
if (!trackCols.has('storage_mime')) {
  db.exec('ALTER TABLE tracks ADD COLUMN storage_mime TEXT');
}
db.exec('CREATE INDEX IF NOT EXISTS idx_tracks_storage_key ON tracks(storage_key)');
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
if (!trackCols.has('album_artist')) {
  db.exec('ALTER TABLE tracks ADD COLUMN album_artist TEXT');
}

const deviceCols = new Set(
  (db.prepare('PRAGMA table_info(devices)').all() as Array<{ name: string }>).map((c) => c.name)
);
if (!deviceCols.has('offline_track_count')) {
  db.exec('ALTER TABLE devices ADD COLUMN offline_track_count INTEGER NOT NULL DEFAULT 0');
}
if (!deviceCols.has('offline_audio_bytes')) {
  db.exec('ALTER TABLE devices ADD COLUMN offline_audio_bytes INTEGER NOT NULL DEFAULT 0');
}
if (!deviceCols.has('offline_cover_bytes')) {
  db.exec('ALTER TABLE devices ADD COLUMN offline_cover_bytes INTEGER NOT NULL DEFAULT 0');
}
if (!deviceCols.has('offline_lyrics_count')) {
  db.exec('ALTER TABLE devices ADD COLUMN offline_lyrics_count INTEGER NOT NULL DEFAULT 0');
}
if (!deviceCols.has('storage_reported_at')) {
  db.exec('ALTER TABLE devices ADD COLUMN storage_reported_at TEXT');
}

const playlistCols = new Set(
  (db.prepare('PRAGMA table_info(playlists)').all() as Array<{ name: string }>).map((c) => c.name)
);
if (!playlistCols.has('cover_path')) {
  db.exec('ALTER TABLE playlists ADD COLUMN cover_path TEXT');
}

// Idempotent backfill for track_artists & track_album_artists
db.exec(`
  INSERT OR IGNORE INTO track_artists (track_id, artist_id, position)
  SELECT id, artist_id, 0
  FROM tracks
  WHERE id NOT IN (SELECT DISTINCT track_id FROM track_artists);

  INSERT OR IGNORE INTO track_album_artists (track_id, artist_id, position)
  SELECT ta.track_id, ta.artist_id, ta.position
  FROM track_artists ta
  JOIN tracks t ON t.id = ta.track_id
  WHERE t.album IS NOT NULL AND TRIM(t.album) != ''
    AND ta.track_id NOT IN (SELECT DISTINCT track_id FROM track_album_artists);
`);

export function ensureDevice(id: string, nickname: string, platform: string): string {
  const safeName = (nickname || 'My Device').trim() || 'My Device';
  const safePlatform = (platform || 'Web').trim() || 'Web';

  // Consolidate browser/PWA devices that share the same nickname + platform
  // (e.g. when localStorage was cleared or opened on a new origin/private tab).
  if (id.startsWith('pwa-')) {
    const exact = db
      .prepare('SELECT id FROM devices WHERE id = ?')
      .get(id) as { id: string } | undefined;
    if (!exact) {
      const existing = db
        .prepare(`
          SELECT id FROM devices
          WHERE id LIKE 'pwa-%'
            AND LOWER(TRIM(nickname)) = LOWER(TRIM(?))
            AND LOWER(TRIM(platform)) = LOWER(TRIM(?))
          ORDER BY last_synced_at DESC
          LIMIT 1
        `)
        .get(safeName, safePlatform) as { id: string } | undefined;
      if (existing) {
        db.prepare('UPDATE devices SET last_synced_at = CURRENT_TIMESTAMP WHERE id = ?').run(
          existing.id
        );
        return existing.id;
      }
    }
  }

  const stmt = db.prepare(`
    INSERT INTO devices (id, nickname, platform, last_synced_at)
    VALUES (?, ?, ?, CURRENT_TIMESTAMP)
    ON CONFLICT(id) DO UPDATE SET
      nickname = COALESCE(NULLIF(excluded.nickname, ''), devices.nickname),
      platform = COALESCE(NULLIF(excluded.platform, ''), devices.platform),
      last_synced_at = CURRENT_TIMESTAMP
  `);
  stmt.run(id, safeName, safePlatform);
  return id;
}

export function mergeDuplicatePwaDevices(): number {
  const rows = db
    .prepare(`
      SELECT
        id, nickname, platform, last_synced_at,
        offline_track_count, offline_audio_bytes, offline_cover_bytes, offline_lyrics_count, storage_reported_at
      FROM devices
      WHERE id LIKE 'pwa-%'
      ORDER BY last_synced_at DESC
    `)
    .all() as Array<{
    id: string;
    nickname: string;
    platform: string;
    last_synced_at: string;
    offline_track_count: number;
    offline_audio_bytes: number;
    offline_cover_bytes: number;
    offline_lyrics_count: number;
    storage_reported_at: string | null;
  }>;

  const groups = new Map<string, typeof rows>();
  for (const r of rows) {
    const key = `${r.nickname.trim().toLowerCase()}::${r.platform.trim().toLowerCase()}`;
    const list = groups.get(key) || [];
    list.push(r);
    groups.set(key, list);
  }

  let merged = 0;
  db.exec('BEGIN IMMEDIATE');
  try {
    const moveSessions = db.prepare('UPDATE play_sessions SET device_id = ? WHERE device_id = ?');
    const delDevice = db.prepare('DELETE FROM devices WHERE id = ?');
    const updStorage = db.prepare(`
      UPDATE devices SET
        offline_track_count = ?,
        offline_audio_bytes = ?,
        offline_cover_bytes = ?,
        offline_lyrics_count = ?,
        storage_reported_at = ?
      WHERE id = ?
    `);

    for (const list of groups.values()) {
      if (list.length <= 1) continue;
      const canonical = list[0]; // most recently synced
      const bestStorage = list
        .filter((d) => d.storage_reported_at)
        .sort((a, b) => (b.storage_reported_at || '').localeCompare(a.storage_reported_at || ''))[0];

      if (bestStorage && bestStorage.id !== canonical.id) {
        updStorage.run(
          bestStorage.offline_track_count,
          bestStorage.offline_audio_bytes,
          bestStorage.offline_cover_bytes,
          bestStorage.offline_lyrics_count,
          bestStorage.storage_reported_at,
          canonical.id
        );
      }

      for (const dup of list.slice(1)) {
        moveSessions.run(canonical.id, dup.id);
        delDevice.run(dup.id);
        merged++;
      }
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
  return merged;
}

export function updateDeviceStorage(
  id: string,
  nickname: string,
  platform: string,
  storage: {
    audioCount: number;
    audioBytes: number;
    coverBytes: number;
    lyricsCount: number;
  }
): void {
  const canonicalId = ensureDevice(id, nickname, platform);
  db.prepare(`
    UPDATE devices SET
      offline_track_count = ?,
      offline_audio_bytes = ?,
      offline_cover_bytes = ?,
      offline_lyrics_count = ?,
      storage_reported_at = CURRENT_TIMESTAMP
    WHERE id = ?
  `).run(
    Math.max(0, Math.round(storage.audioCount || 0)),
    Math.max(0, Math.round(storage.audioBytes || 0)),
    Math.max(0, Math.round(storage.coverBytes || 0)),
    Math.max(0, Math.round(storage.lyricsCount || 0)),
    canonicalId
  );
}

// Auto-consolidate any existing duplicate PWA device entries on startup
try {
  const mergedOnBoot = mergeDuplicatePwaDevices();
  if (mergedOnBoot > 0) {
    console.log(`[db] Consolidated ${mergedOnBoot} duplicate device row(s).`);
  }
} catch {
  // ignore non-fatal startup cleanup error
}
