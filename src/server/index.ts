import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import https from 'node:https';
import { execFileSync } from 'node:child_process';
import { Readable } from 'node:stream';
import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { serve, createAdaptorServer } from '@hono/node-server';
import {
  CERTS_DIR,
  COVERS_DIR,
  PROJECT_ROOT,
  getLanAddresses,
  loadSettings,
  saveSettings
} from './config.js';
import { db, ensureDevice } from './db.js';
import {
  fetchArtistCoverOnline,
  findOrCreateArtist,
  indexAudioFile,
  lookupTrackMetadataOnline,
  matchOrCreateMprisTrack,
  normalizeKey
} from './metadata.js';
import {
  autoFetchTrackLyrics,
  getStoredLyrics,
  saveLyricsOffset,
  saveTrackLyrics,
  searchLrclib
} from './lyrics.js';
import {
  getWatchedDirectories,
  isAudioFile,
  pruneMissingFiles,
  reconcileTrackOrigins,
  scanLibraryNow,
  startLibraryWatcher
} from './scanner.js';
import { getDashboardStats, getWrappedReport, listWrappedPeriods, type StatsRange } from './stats.js';
import { getTelegramStatus, restartTelegramBot } from './telegram.js';

const app = new Hono();

app.use('*', cors());

const MIME_BY_EXT: Record<string, string> = {
  '.mp3': 'audio/mpeg',
  '.flac': 'audio/flac',
  '.m4a': 'audio/mp4',
  '.aac': 'audio/aac',
  '.ogg': 'audio/ogg',
  '.opus': 'audio/opus',
  '.wav': 'audio/wav',
  '.webm': 'audio/webm'
};

function hasHttpsCerts(): boolean {
  return (
    fs.existsSync(path.join(CERTS_DIR, 'server.pem')) &&
    fs.existsSync(path.join(CERTS_DIR, 'server-key.pem'))
  );
}

function findRootCaPath(): string | null {
  const localCopy = path.join(CERTS_DIR, 'rootCA.pem');
  if (fs.existsSync(localCopy)) return localCopy;
  const stdMkcert = path.join(os.homedir(), '.local/share/mkcert/rootCA.pem');
  if (fs.existsSync(stdMkcert)) return stdMkcert;
  return null;
}

function getCertSanIps(): string[] {
  const certPath = path.join(CERTS_DIR, 'server.pem');
  if (!fs.existsSync(certPath)) return [];
  try {
    const cert = new crypto.X509Certificate(fs.readFileSync(certPath));
    const alt = cert.subjectAltName || '';
    const matches = alt.match(/IP Address:(\d+\.\d+\.\d+\.\d+)/g) || [];
    return Array.from(
      new Set(
        matches
          .map((m) => m.replace('IP Address:', '').trim())
          .filter((ip) => ip && !ip.startsWith('127.'))
      )
    );
  } catch {
    return [];
  }
}

// Health & Network Discovery (for easy multi-device, hotspot & iPhone auto-failover)
app.get('/api/health', (c) => {
  const settings = loadSettings();
  const lanIps = getLanAddresses();
  const certIps = getCertSanIps();
  const allIps = Array.from(new Set([...lanIps, ...certIps]));
  const trackCount = (db.prepare('SELECT COUNT(*) as c FROM tracks').get() as { c: number }).c;
  const httpsReady = hasHttpsCerts();
  const rootCaAvailable = Boolean(findRootCaPath());
  const host = os.hostname();
  const endpoints = httpsReady
    ? [
        ...allIps.map((ip) => `https://${ip}:${settings.httpsPort}`),
        `https://${host}.local:${settings.httpsPort}`
      ]
    : [
        ...allIps.map((ip) => `http://${ip}:${settings.httpPort}`),
        `http://${host}.local:${settings.httpPort}`
      ];

  return c.json({
    ok: true,
    hostname: host,
    lanIps,
    certIps,
    endpoints: Array.from(new Set(endpoints)),
    httpPort: settings.httpPort,
    httpsPort: settings.httpsPort,
    httpsReady,
    rootCaAvailable,
    primaryHttpsUrl: lanIps[0] ? `https://${lanIps[0]}:${settings.httpsPort}` : null,
    primaryHttpUrl: lanIps[0] ? `http://${lanIps[0]}:${settings.httpPort}` : null,
    trackCount,
    telegram: getTelegramStatus()
  });
});

// Serve mkcert rootCA (.pem or .cer) so iPhone on same Wi-Fi can install trust profile in 1 tap
const serveRootCa = (c: { text: (msg: string, status: 404) => Response }) => {
  const caPath = findRootCaPath();
  if (!caPath) {
    return c.text('mkcert rootCA.pem not generated yet. Run npm run setup:https on Linux.', 404);
  }
  const pem = fs.readFileSync(caPath);
  return new Response(pem, {
    status: 200,
    headers: {
      'Content-Type': 'application/x-x509-ca-cert',
      'Content-Disposition': 'inline; filename="PulseWrap-Local-WiFi-CA.cer"',
      'Content-Length': String(pem.length)
    }
  });
};

app.get('/certs/rootCA.pem', serveRootCa);
app.get('/certs/rootCA.cer', serveRootCa);

// Local SVG QR Code Generator (uses /usr/bin/qrencode — 100% offline, zero internet)
app.get('/api/qr', (c) => {
  const text = c.req.query('text') || '';
  if (!text || text.length > 300) return c.text('Invalid QR text', 400);
  try {
    const svg = execFileSync('qrencode', ['-t', 'SVG', '-m', '1', '-o', '-', text], {
      encoding: 'utf8',
      timeout: 2000
    });
    return new Response(svg, {
      status: 200,
      headers: {
        'Content-Type': 'image/svg+xml',
        'Cache-Control': 'no-cache'
      }
    });
  } catch {
    return c.text('qrencode unavailable', 500);
  }
});

// Full Library Catalog (Tracks, Artists, Playlists) — auto-prunes deleted files on disk
app.on(['GET', 'POST'], '/api/library', async (c) => {
  const receiptIds = c.req.method === 'POST'
    ? (await c.req.json<{ receiptIds: string[] }>()).receiptIds
    : [];
  if (!Array.isArray(receiptIds) || receiptIds.some((id) => typeof id !== 'string')) {
    return c.json({ error: 'Invalid receipt IDs' }, 400);
  }
  pruneMissingFiles();
  reconcileTrackOrigins();

  const tracks = db
    .prepare(`
      SELECT
        t.id,
        t.title,
        t.artist_id,
        a.name AS artist_name,
        t.album,
        t.genre,
        t.release_year,
        t.track_number,
        t.disc_number,
        t.duration_sec,
        t.file_size,
        t.cover_path,
        t.audio_quality,
        t.source_origin,
        t.is_liked,
        t.liked_at,
        CASE WHEN t.file_path IS NOT NULL THEN 1 ELSE 0 END AS playable,
        CASE WHEN t.lyrics_synced IS NOT NULL OR t.lyrics_plain IS NOT NULL THEN 1 ELSE 0 END AS has_lyrics,
        COALESCE(SUM(ps.counted_as_play), 0) AS play_count,
        ROUND(COALESCE(SUM(ps.active_seconds), 0) / 60.0, 1) AS listened_minutes,
        MAX(ps.started_at) AS last_played_at
      FROM tracks t
      JOIN artists a ON a.id = t.artist_id
      LEFT JOIN play_sessions ps ON ps.track_id = t.id
      GROUP BY t.id
      ORDER BY t.created_at DESC, t.id DESC
    `)
    .all();

  const artists = db
    .prepare(`
      SELECT
        a.id,
        a.name,
        a.image_path,
        COUNT(DISTINCT t.id) AS track_count,
        COALESCE(SUM(ps.counted_as_play), 0) AS play_count,
        ROUND(COALESCE(SUM(ps.active_seconds), 0) / 60.0, 1) AS listened_minutes
      FROM artists a
      LEFT JOIN tracks t ON t.artist_id = a.id
      LEFT JOIN play_sessions ps ON ps.track_id = t.id
      GROUP BY a.id
      ORDER BY play_count DESC, a.name ASC
    `)
    .all();

  const playlists = (
    db
      .prepare('SELECT id, name, description, cover_path, is_wrapped, wrapped_key, created_at FROM playlists ORDER BY created_at DESC')
      .all() as Array<{
      id: number;
      name: string;
      description: string | null;
      cover_path: string | null;
      is_wrapped: number;
      wrapped_key: string | null;
      created_at: string;
    }>
  ).map((pl) => {
    const trackIds = (
      db
        .prepare('SELECT track_id FROM playlist_tracks WHERE playlist_id = ? ORDER BY position ASC')
        .all(pl.id) as Array<{ track_id: number }>
    ).map((r) => r.track_id);
    return { ...pl, trackIds };
  });

  const devices = db
    .prepare('SELECT id, nickname, platform, last_synced_at FROM devices ORDER BY last_synced_at DESC')
    .all();

  const countedReceiptIds = (db.prepare(`
    SELECT uuid FROM play_sessions
    WHERE counted_as_play = 1 AND uuid IN (SELECT value FROM json_each(?))
  `).all(JSON.stringify(receiptIds)) as Array<{ uuid: string }>).map(({ uuid }) => uuid);
  c.header('Cache-Control', 'no-store');
  return c.json({ tracks, artists, playlists, devices, countedReceiptIds });
});

app.post('/api/library/rescan', async (c) => {
  const result = await scanLibraryNow();
  return c.json({ ok: true, ...result });
});

// Direct Local Wi-Fi File Upload (100% offline/filter-proof fallback to Telegram)
app.post('/api/library/upload', async (c) => {
  const body = await c.req.parseBody({ all: true });
  const rawFiles = body['files'] ?? body['file'];
  const fileList: File[] = Array.isArray(rawFiles)
    ? rawFiles.filter((f): f is File => f instanceof File)
    : rawFiles instanceof File
      ? [rawFiles]
      : [];

  if (!fileList.length) {
    return c.json({ ok: false, error: 'No audio files attached' }, 400);
  }

  const settings = loadSettings();
  const uploadDir = path.join(settings.musicDir, 'Uploads');
  fs.mkdirSync(uploadDir, { recursive: true });

  const indexedIds: number[] = [];
  for (const file of fileList) {
    const safeName = file.name.replace(/[<>:"/\\|?*\x00-\x1F]/g, '_').trim();
    if (!isAudioFile(safeName)) continue;
    const dest = path.join(uploadDir, safeName);
    const buf = Buffer.from(await file.arrayBuffer());
    fs.writeFileSync(dest, buf);
    const id = await indexAudioFile(dest, 'upload');
    if (id) indexedIds.push(id);
  }

  return c.json({ ok: true, uploaded: indexedIds.length, trackIds: indexedIds });
});

// Tag Editor (fix messy Telegram tags right inside the UI)
app.patch('/api/tracks/:id', async (c) => {
  const trackId = Number(c.req.param('id'));
  const body = (await c.req.json()) as {
    title?: string;
    artistName?: string;
    album?: string | null;
    genre?: string | null;
    releaseYear?: number | null;
  };

  const existing = db
    .prepare('SELECT id, title, artist_id, album, genre, release_year FROM tracks WHERE id = ?')
    .get(trackId) as
    | {
        id: number;
        title: string;
        artist_id: number;
        album: string | null;
        genre: string | null;
        release_year: number | null;
      }
    | undefined;
  if (!existing) return c.json({ ok: false, error: 'Track not found' }, 404);

  const nextTitle = body.title?.trim() || existing.title;
  const nextArtistId = body.artistName?.trim()
    ? findOrCreateArtist(body.artistName.trim())
    : existing.artist_id;
  const nextAlbum = body.album !== undefined ? body.album?.trim() || null : existing.album;
  const nextGenre = body.genre !== undefined ? body.genre?.trim() || null : existing.genre;
  const nextYear =
    body.releaseYear !== undefined ? (body.releaseYear ? Number(body.releaseYear) : null) : existing.release_year;

  db.prepare(`
    UPDATE tracks
    SET title = ?, normalized_title = ?, artist_id = ?, album = ?, genre = ?, release_year = ?
    WHERE id = ?
  `).run(nextTitle, normalizeKey(nextTitle) || nextTitle.toLowerCase(), nextArtistId, nextAlbum, nextGenre, nextYear, trackId);

  // Clean up empty orphan artists (e.g. if Unknown Artist now has 0 tracks)
  if (nextArtistId !== existing.artist_id) {
    db.prepare('DELETE FROM artists WHERE id = ? AND id NOT IN (SELECT DISTINCT artist_id FROM tracks)').run(
      existing.artist_id
    );
  }

  return c.json({ ok: true, artistId: nextArtistId });
});

// Liked / Favorite Songs (single toggle + offline batch sync)
app.post('/api/tracks/:id/like', async (c) => {
  const trackId = Number(c.req.param('id'));
  const existing = db.prepare('SELECT id, is_liked FROM tracks WHERE id = ?').get(trackId) as
    | { id: number; is_liked: number }
    | undefined;
  if (!existing) return c.json({ ok: false, error: 'Track not found' }, 404);

  const body = (await c.req.json().catch(() => ({}))) as { liked?: boolean };
  const nextLiked = typeof body.liked === 'boolean' ? (body.liked ? 1 : 0) : existing.is_liked ? 0 : 1;
  const likedAt = nextLiked ? new Date().toISOString() : null;

  db.prepare('UPDATE tracks SET is_liked = ?, liked_at = ? WHERE id = ?').run(
    nextLiked,
    likedAt,
    trackId
  );
  return c.json({ ok: true, trackId, is_liked: nextLiked, liked_at: likedAt });
});

app.post('/api/likes/sync', async (c) => {
  const body = (await c.req.json()) as {
    changes?: Array<{ trackId: number; liked: boolean; updatedAt?: string }>;
  };
  if (!Array.isArray(body.changes)) {
    return c.json({ ok: false, error: 'changes array required' }, 400);
  }

  const upd = db.prepare('UPDATE tracks SET is_liked = ?, liked_at = ? WHERE id = ?');
  let applied = 0;
  db.exec('BEGIN IMMEDIATE');
  try {
    for (const item of body.changes) {
      if (!item || !Number.isFinite(item.trackId)) continue;
      const nextLiked = item.liked ? 1 : 0;
      const likedAt = nextLiked ? item.updatedAt || new Date().toISOString() : null;
      const res = upd.run(nextLiked, likedAt, item.trackId);
      if (res.changes > 0) applied++;
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }

  return c.json({ ok: true, applied });
});

// Upload custom cover art for an individual track
app.post('/api/tracks/:id/cover', async (c) => {
  const trackId = Number(c.req.param('id'));
  const existing = db.prepare('SELECT id FROM tracks WHERE id = ?').get(trackId);
  if (!existing) return c.json({ ok: false, error: 'Track not found' }, 404);

  const body = await c.req.parseBody();
  const file = body['file'];
  if (!(file instanceof File)) {
    return c.json({ ok: false, error: 'Image file required' }, 400);
  }
  const buf = Buffer.from(await file.arrayBuffer());
  if (buf.length > 10 * 1024 * 1024) {
    return c.json({ ok: false, error: 'Image must be under 10 MB' }, 400);
  }
  const lowerName = file.name.toLowerCase();
  const ext = lowerName.endsWith('.png')
    ? 'png'
    : lowerName.endsWith('.webp')
      ? 'webp'
      : 'jpg';
  const picHash = crypto.createHash('md5').update(buf).digest('hex');
  const filename = `track-${picHash}.${ext}`;
  const dest = path.join(COVERS_DIR, filename);
  if (!fs.existsSync(dest)) {
    fs.writeFileSync(dest, buf);
  }
  db.prepare('UPDATE tracks SET cover_path = ? WHERE id = ?').run(filename, trackId);
  return c.json({ ok: true, cover_path: filename });
});

// 1-Tap Online Metadata & Cover Auto-Fix for messy Telegram/local tracks
app.post('/api/tracks/:id/enrich', async (c) => {
  const trackId = Number(c.req.param('id'));
  const row = db
    .prepare(`
      SELECT t.id, t.title, a.name AS artist_name
      FROM tracks t
      JOIN artists a ON a.id = t.artist_id
      WHERE t.id = ?
    `)
    .get(trackId) as { id: number; title: string; artist_name: string } | undefined;
  if (!row) return c.json({ ok: false, error: 'Track not found' }, 404);

  const body = (await c.req.json().catch(() => ({}))) as { title?: string; artistName?: string };
  const match = await lookupTrackMetadataOnline(
    trackId,
    body.artistName ?? row.artist_name,
    body.title ?? row.title
  );
  if (!match) {
    return c.json({ ok: false, error: 'No online metadata match found.' }, 404);
  }
  return c.json({ ok: true, match });
});

// Lyrics: Get (with optional LRCLIB auto-fetch), Search, and Save
app.get('/api/tracks/:id/lyrics', async (c) => {
  const trackId = Number(c.req.param('id'));
  const auto = c.req.query('auto') === '1';
  const stored = getStoredLyrics(trackId);
  if (!stored) return c.json({ ok: false, error: 'Track not found' }, 404);
  if (stored.syncedLyrics || stored.plainLyrics || !auto) {
    return c.json({ ok: true, ...stored });
  }
  const fetched = await autoFetchTrackLyrics(trackId);
  return c.json({ ok: true, ...(fetched || stored) });
});

app.get('/api/lyrics/search', async (c) => {
  const q = c.req.query('q') || '';
  const artist = c.req.query('artist') || '';
  const title = c.req.query('title') || '';
  const results = await searchLrclib({ q, artistName: artist, trackName: title });
  return c.json({ ok: true, results });
});

app.put('/api/tracks/:id/lyrics', async (c) => {
  const trackId = Number(c.req.param('id'));
  const existing = db.prepare('SELECT id FROM tracks WHERE id = ?').get(trackId);
  if (!existing) return c.json({ ok: false, error: 'Track not found' }, 404);
  const body = (await c.req.json()) as {
    plainLyrics?: string | null;
    syncedLyrics?: string | null;
    source?: string;
  };
  saveTrackLyrics(
    trackId,
    body.plainLyrics ?? null,
    body.syncedLyrics ?? null,
    body.source || 'manual'
  );
  return c.json({ ok: true });
});

app.patch('/api/tracks/:id/lyrics/offset', async (c) => {
  const trackId = Number(c.req.param('id'));
  const existing = db.prepare('SELECT id FROM tracks WHERE id = ?').get(trackId);
  if (!existing) return c.json({ ok: false, error: 'Track not found' }, 404);
  const body = (await c.req.json()) as { offsetMs?: number };
  if (typeof body.offsetMs !== 'number' || !Number.isFinite(body.offsetMs)) {
    return c.json({ ok: false, error: 'offsetMs number required' }, 400);
  }
  const offsetMs = saveLyricsOffset(trackId, body.offsetMs);
  return c.json({ ok: true, offsetMs });
});

// Artists: Create, Rename, Auto-Fetch Cover, and Upload Custom Cover
app.post('/api/artists', async (c) => {
  const { name } = (await c.req.json()) as { name?: string };
  if (!name?.trim()) return c.json({ ok: false, error: 'Artist name required' }, 400);
  const artistId = findOrCreateArtist(name.trim());
  const artist = db.prepare('SELECT id, name, image_path FROM artists WHERE id = ?').get(artistId);
  return c.json({ ok: true, artist });
});

app.patch('/api/artists/:id', async (c) => {
  const artistId = Number(c.req.param('id'));
  const { name } = (await c.req.json()) as { name?: string };
  if (!name?.trim()) return c.json({ ok: false, error: 'Artist name required' }, 400);
  const norm = normalizeKey(name.trim());
  if (!norm) return c.json({ ok: false, error: 'Invalid artist name' }, 400);
  const conflict = db
    .prepare('SELECT id FROM artists WHERE normalized_name = ? AND id != ?')
    .get(norm, artistId);
  if (conflict) {
    return c.json({ ok: false, error: 'An artist with that name already exists. Use Merge instead.' }, 409);
  }
  db.prepare('UPDATE artists SET name = ?, normalized_name = ? WHERE id = ?').run(
    name.trim(),
    norm,
    artistId
  );
  return c.json({ ok: true });
});

app.post('/api/artists/:id/cover/auto', async (c) => {
  const artistId = Number(c.req.param('id'));
  const artist = db
    .prepare('SELECT id, name, image_path FROM artists WHERE id = ?')
    .get(artistId) as { id: number; name: string; image_path: string | null } | undefined;
  if (!artist) return c.json({ ok: false, error: 'Artist not found' }, 404);

  const fetched = await fetchArtistCoverOnline(artistId, artist.name);
  if (fetched) {
    return c.json({ ok: true, image_path: fetched, source: 'online' });
  }

  // Fallback to one of the artist's own track covers
  const trackCover = db
    .prepare('SELECT cover_path FROM tracks WHERE artist_id = ? AND cover_path IS NOT NULL LIMIT 1')
    .get(artistId) as { cover_path: string } | undefined;
  if (trackCover?.cover_path) {
    db.prepare('UPDATE artists SET image_path = ? WHERE id = ?').run(trackCover.cover_path, artistId);
    return c.json({ ok: true, image_path: trackCover.cover_path, source: 'track' });
  }

  return c.json({ ok: false, error: 'Could not find cover online — you can upload one manually.' }, 404);
});

app.post('/api/artists/:id/cover', async (c) => {
  const artistId = Number(c.req.param('id'));
  const artist = db.prepare('SELECT id FROM artists WHERE id = ?').get(artistId);
  if (!artist) return c.json({ ok: false, error: 'Artist not found' }, 404);

  const body = await c.req.parseBody();
  const file = body['file'];
  if (!(file instanceof File)) {
    return c.json({ ok: false, error: 'Image file required' }, 400);
  }
  const buf = Buffer.from(await file.arrayBuffer());
  if (buf.length > 10 * 1024 * 1024) {
    return c.json({ ok: false, error: 'Image must be under 10 MB' }, 400);
  }
  const lowerName = file.name.toLowerCase();
  const ext = lowerName.endsWith('.png')
    ? 'png'
    : lowerName.endsWith('.webp')
      ? 'webp'
      : 'jpg';
  const picHash = crypto.createHash('md5').update(buf).digest('hex');
  const filename = `artist-${picHash}.${ext}`;
  const dest = path.join(COVERS_DIR, filename);
  if (!fs.existsSync(dest)) {
    fs.writeFileSync(dest, buf);
  }
  db.prepare('UPDATE artists SET image_path = ? WHERE id = ?').run(filename, artistId);
  return c.json({ ok: true, image_path: filename });
});

app.delete('/api/tracks/:id', (c) => {
  const trackId = Number(c.req.param('id'));
  const deleteFile = c.req.query('deleteFile') === '1';
  const existing = db
    .prepare('SELECT id, file_path FROM tracks WHERE id = ?')
    .get(trackId) as { id: number; file_path: string | null } | undefined;
  if (!existing) return c.json({ ok: false, error: 'Track not found' }, 404);

  db.prepare('DELETE FROM tracks WHERE id = ?').run(trackId);
  db.prepare('DELETE FROM artists WHERE id NOT IN (SELECT DISTINCT artist_id FROM tracks)').run();

  let deletedFile = false;
  if (deleteFile && existing.file_path) {
    try {
      if (fs.existsSync(existing.file_path)) {
        fs.unlinkSync(existing.file_path);
        deletedFile = true;
      }
    } catch (err) {
      console.warn(`[tracks] Could not unlink ${existing.file_path}:`, err);
    }
  }
  return c.json({ ok: true, deletedFile });
});

function qualityScore(audioQuality: string | null, fileSize: number): number {
  const up = (audioQuality || '').toUpperCase();
  let score = 0;
  if (up.includes('HI-RES')) score += 10000;
  else if (up.includes('FLAC') || up.includes('WAV')) score += 8000;
  else {
    const m = up.match(/(\d+)K/);
    if (m) score += Number(m[1]) * 10;
    if (up.includes('OPUS') || up.includes('AAC')) score += 200;
  }
  // Tie-break by file size (in MB)
  score += Math.min(500, Math.round((fileSize || 0) / (1024 * 1024)));
  return score;
}

// Duplicates Cartable: find playable tracks sharing the same normalized title
app.get('/api/duplicates', (c) => {
  pruneMissingFiles();
  const rows = db
    .prepare(`
      SELECT
        t.id,
        t.title,
        t.normalized_title,
        t.artist_id,
        a.name AS artist_name,
        t.album,
        t.cover_path,
        t.audio_quality,
        t.file_size,
        t.duration_sec,
        t.file_path,
        COALESCE(SUM(ps.counted_as_play), 0) AS play_count
      FROM tracks t
      JOIN artists a ON a.id = t.artist_id
      LEFT JOIN play_sessions ps ON ps.track_id = t.id
      WHERE t.file_path IS NOT NULL
      GROUP BY t.id
      ORDER BY t.normalized_title ASC, t.file_size DESC
    `)
    .all() as Array<{
    id: number;
    title: string;
    normalized_title: string;
    artist_id: number;
    artist_name: string;
    album: string | null;
    cover_path: string | null;
    audio_quality: string | null;
    file_size: number;
    duration_sec: number;
    file_path: string;
    play_count: number;
  }>;

  const byKey = new Map<string, typeof rows>();
  for (const r of rows) {
    if (!r.normalized_title) continue;
    const list = byKey.get(r.normalized_title) || [];
    list.push(r);
    byKey.set(r.normalized_title, list);
  }

  const groups = [];
  for (const [normalized_title, list] of byKey.entries()) {
    if (list.length < 2) continue;
    const sorted = [...list].sort(
      (a, b) => qualityScore(b.audio_quality, b.file_size) - qualityScore(a.audio_quality, a.file_size)
    );
    groups.push({
      normalized_title,
      recommendedId: sorted[0].id,
      tracks: sorted.map((t) => ({
        id: t.id,
        title: t.title,
        artist_id: t.artist_id,
        artist_name: t.artist_name,
        album: t.album,
        cover_path: t.cover_path,
        audio_quality: t.audio_quality,
        file_size: t.file_size,
        duration_sec: t.duration_sec,
        file_name: path.basename(t.file_path),
        play_count: t.play_count
      }))
    });
  }

  return c.json({ ok: true, groups });
});

// Resolve a duplicate group: keep chosen track, merge stats/playlists/lyrics, delete other file(s)
app.post('/api/duplicates/resolve', async (c) => {
  const { keepTrackId, deleteTrackIds } = (await c.req.json()) as {
    keepTrackId: number;
    deleteTrackIds: number[];
  };

  if (!keepTrackId || !Array.isArray(deleteTrackIds) || !deleteTrackIds.length) {
    return c.json({ ok: false, error: 'keepTrackId and deleteTrackIds required' }, 400);
  }

  const keepRow = db
    .prepare('SELECT id, file_path, cover_path, lyrics_plain, lyrics_synced, lyrics_source FROM tracks WHERE id = ?')
    .get(keepTrackId) as
    | {
        id: number;
        file_path: string | null;
        cover_path: string | null;
        lyrics_plain: string | null;
        lyrics_synced: string | null;
        lyrics_source: string | null;
      }
    | undefined;
  if (!keepRow) return c.json({ ok: false, error: 'Selected track to keep was not found' }, 404);

  const uniqueDeletes = Array.from(new Set(deleteTrackIds.filter((id) => id !== keepTrackId)));
  const filesToUnlink: string[] = [];

  db.exec('BEGIN IMMEDIATE');
  try {
    for (const delId of uniqueDeletes) {
      const delRow = db
        .prepare('SELECT id, file_path, cover_path, lyrics_plain, lyrics_synced, lyrics_source FROM tracks WHERE id = ?')
        .get(delId) as
        | {
            id: number;
            file_path: string | null;
            cover_path: string | null;
            lyrics_plain: string | null;
            lyrics_synced: string | null;
            lyrics_source: string | null;
          }
        | undefined;
      if (!delRow) continue;

      // Preserve play history & playlist memberships by moving them to keepTrackId
      db.prepare('UPDATE play_sessions SET track_id = ? WHERE track_id = ?').run(keepTrackId, delId);

      const plRows = db
        .prepare('SELECT playlist_id, position FROM playlist_tracks WHERE track_id = ?')
        .all(delId) as Array<{ playlist_id: number; position: number }>;
      for (const pl of plRows) {
        db.prepare(
          'INSERT OR IGNORE INTO playlist_tracks (playlist_id, track_id, position) VALUES (?, ?, ?)'
        ).run(pl.playlist_id, keepTrackId, pl.position);
      }

      // Preserve cover or lyrics if kept track didn't have them
      db.prepare(`
        UPDATE tracks SET
          cover_path = COALESCE(cover_path, ?),
          lyrics_plain = COALESCE(lyrics_plain, ?),
          lyrics_synced = COALESCE(lyrics_synced, ?),
          lyrics_source = COALESCE(lyrics_source, ?)
        WHERE id = ?
      `).run(delRow.cover_path, delRow.lyrics_plain, delRow.lyrics_synced, delRow.lyrics_source, keepTrackId);

      if (delRow.file_path && delRow.file_path !== keepRow.file_path) {
        filesToUnlink.push(delRow.file_path);
      }

      db.prepare('DELETE FROM tracks WHERE id = ?').run(delId);
    }

    db.prepare('DELETE FROM artists WHERE id NOT IN (SELECT DISTINCT artist_id FROM tracks)').run();
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }

  let deletedFiles = 0;
  for (const fp of filesToUnlink) {
    try {
      if (fs.existsSync(fp)) {
        fs.unlinkSync(fp);
        deletedFiles++;
      }
    } catch (err) {
      console.warn(`[duplicates] Could not unlink ${fp}:`, err);
    }
  }

  return c.json({ ok: true, deletedTracks: uniqueDeletes.length, deletedFiles });
});

// Merge Duplicate Artists (combines all plays & remembers alias for future files)
app.post('/api/artists/merge', async (c) => {
  const { sourceArtistId, targetArtistId } = (await c.req.json()) as {
    sourceArtistId: number;
    targetArtistId: number;
  };
  if (!sourceArtistId || !targetArtistId || sourceArtistId === targetArtistId) {
    return c.json({ ok: false, error: 'Select two distinct artists' }, 400);
  }

  const source = db
    .prepare('SELECT id, normalized_name, aliases_json FROM artists WHERE id = ?')
    .get(sourceArtistId) as { id: number; normalized_name: string; aliases_json: string } | undefined;
  const target = db
    .prepare('SELECT id, aliases_json FROM artists WHERE id = ?')
    .get(targetArtistId) as { id: number; aliases_json: string } | undefined;

  if (!source || !target) return c.json({ ok: false, error: 'Artist not found' }, 404);

  const mergedAliases = new Set<string>([
    ...JSON.parse(target.aliases_json || '[]'),
    ...JSON.parse(source.aliases_json || '[]'),
    source.normalized_name
  ]);

  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare('UPDATE tracks SET artist_id = ? WHERE artist_id = ?').run(
      targetArtistId,
      sourceArtistId
    );
    db.prepare('UPDATE artists SET aliases_json = ? WHERE id = ?').run(
      JSON.stringify(Array.from(mergedAliases)),
      targetArtistId
    );
    db.prepare('DELETE FROM artists WHERE id = ?').run(sourceArtistId);
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }

  return c.json({ ok: true });
});

// Cover Art Static Endpoint
app.get('/api/covers/:filename', (c) => {
  const safe = path.basename(c.req.param('filename'));
  const full = path.join(COVERS_DIR, safe);
  if (!fs.existsSync(full)) return c.notFound();
  const ext = path.extname(safe).toLowerCase();
  const buf = fs.readFileSync(full);
  const contentType =
    ext === '.png' ? 'image/png' : ext === '.webp' ? 'image/webp' : 'image/jpeg';
  return new Response(buf, {
    status: 200,
    headers: {
      'Content-Type': contentType,
      'Cache-Control': 'public, max-age=31536000, immutable',
      'Content-Length': String(buf.length),
      'Access-Control-Allow-Origin': '*'
    }
  });
});

// RFC 7233 Byte-Range Audio Streaming (Required by iOS Safari <audio> & Offline Caching)
app.get('/api/stream/:id', (c) => {
  const trackId = Number(c.req.param('id'));
  const row = db
    .prepare('SELECT file_path FROM tracks WHERE id = ?')
    .get(trackId) as { file_path: string | null } | undefined;

  if (!row?.file_path || !fs.existsSync(row.file_path)) {
    return c.json({ ok: false, error: 'Audio file not on disk' }, 404);
  }

  const stat = fs.statSync(row.file_path);
  const total = stat.size;
  const ext = path.extname(row.file_path).toLowerCase();
  const mime = MIME_BY_EXT[ext] || 'audio/mpeg';
  const range = c.req.header('range');

  if (range) {
    const match = range.match(/bytes=(\d*)-(\d*)/);
    if (!match) {
      return new Response(null, {
        status: 416,
        headers: { 'Content-Range': `bytes */${total}` }
      });
    }
    const start = match[1] ? parseInt(match[1], 10) : 0;
    const end = match[2] ? Math.min(parseInt(match[2], 10), total - 1) : total - 1;

    if (start >= total || start > end) {
      return new Response(null, {
        status: 416,
        headers: { 'Content-Range': `bytes */${total}` }
      });
    }

    const chunkSize = end - start + 1;
    const stream = fs.createReadStream(row.file_path, { start, end });
    return new Response(Readable.toWeb(stream) as ReadableStream, {
      status: 206,
      headers: {
        'Content-Range': `bytes ${start}-${end}/${total}`,
        'Accept-Ranges': 'bytes',
        'Content-Length': String(chunkSize),
        'Content-Type': mime,
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Expose-Headers': 'Content-Range, Content-Length, Accept-Ranges'
      }
    });
  }

  const stream = fs.createReadStream(row.file_path);
  return new Response(Readable.toWeb(stream) as ReadableStream, {
    status: 200,
    headers: {
      'Accept-Ranges': 'bytes',
      'Content-Length': String(total),
      'Content-Type': mime,
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Expose-Headers': 'Content-Range, Content-Length, Accept-Ranges'
    }
  });
});

// Idempotent Offline & Online Play Session Batch Sync (~50 bytes per receipt!)
interface IncomingSession {
  uuid: string;
  trackId: number;
  playerApp?: string;
  startedAt: string;
  endedAt: string;
  activeSeconds: number;
  wasOffline?: boolean;
}

app.post('/api/sessions/sync', async (c) => {
  const body = (await c.req.json()) as {
    device: { id: string; nickname: string; platform: string };
    sessions: IncomingSession[];
  };

  if (!body.device?.id || !Array.isArray(body.sessions)) {
    return c.json({ ok: false, error: 'Invalid sync payload' }, 400);
  }

  ensureDevice(body.device.id, body.device.nickname, body.device.platform);

  const upsert = db.prepare(`
    INSERT INTO play_sessions (
      uuid, track_id, device_id, player_app, started_at, ended_at,
      active_seconds, counted_as_play, was_offline
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(uuid) DO UPDATE SET
      ended_at = MAX(play_sessions.ended_at, excluded.ended_at),
      active_seconds = MAX(play_sessions.active_seconds, excluded.active_seconds),
      counted_as_play = MAX(play_sessions.counted_as_play, excluded.counted_as_play),
      was_offline = MAX(play_sessions.was_offline, excluded.was_offline)
  `);

  const findTrack = db.prepare(`
    SELECT COALESCE(
      (SELECT track_id FROM play_sessions WHERE uuid = ? AND device_id = ?),
      (SELECT id FROM tracks WHERE id = ?)
    ) AS id
  `);
  let accepted = 0;
  const missingReceiptIds: string[] = [];

  db.exec('BEGIN IMMEDIATE');
  try {
    for (const s of body.sessions) {
      if (!s.uuid || !s.trackId || !Number.isFinite(s.activeSeconds) || s.activeSeconds <= 0) continue;
      const { id } = findTrack.get(s.uuid, body.device.id, s.trackId) as { id: number | null };
      if (id === null) {
        missingReceiptIds.push(s.uuid);
        continue;
      }
      const secs = s.activeSeconds;
      const counted = secs >= 30 ? 1 : 0; // Spotify 30-second play rule
      upsert.run(
        s.uuid,
        id,
        body.device.id,
        s.playerApp || 'PulseWrap PWA',
        s.startedAt,
        s.endedAt || s.startedAt,
        secs,
        counted,
        s.wasOffline ? 1 : 0
      );
      accepted++;
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }

  return c.json({ ok: true, accepted, missingReceiptIds });
});

// Delete a single listening session (clean up accidental plays or mismatched MPRIS logs)
app.delete('/api/sessions/:uuid', (c) => {
  const uuid = c.req.param('uuid');
  if (!uuid) return c.json({ ok: false, error: 'Session UUID required' }, 400);
  const res = db.prepare('DELETE FROM play_sessions WHERE uuid = ?').run(uuid);
  if (res.changes === 0) {
    return c.json({ ok: false, error: 'Session not found' }, 404);
  }
  return c.json({ ok: true, deleted: res.changes });
});

// Live Linux MPRIS Now-Playing Handoff State (in-memory, auto-expires after 15s)
interface LiveMprisEntry {
  key: string;
  deviceId: string;
  deviceName: string;
  playerApp: string;
  trackId: number | null;
  title: string;
  artist: string;
  coverPath: string | null;
  playable: boolean;
  positionSec: number;
  durationSec: number;
  updatedAt: number;
}

const liveNowPlaying = new Map<string, LiveMprisEntry>();

app.post('/api/mpris/now-playing', async (c) => {
  const body = (await c.req.json()) as {
    device: { id: string; nickname: string };
    playerApp: string;
    status: 'Playing' | 'Paused' | 'Stopped';
    artist?: string;
    title?: string;
    durationSec?: number;
    positionSec?: number;
    fileUrl?: string;
  };
  if (!body.device?.id || !body.playerApp) return c.json({ ok: false }, 400);
  const key = `${body.device.id}::${body.playerApp}`;
  if (body.status !== 'Playing' || !body.title?.trim()) {
    liveNowPlaying.delete(key);
    return c.json({ ok: true });
  }

  const trackId = matchOrCreateMprisTrack(
    body.artist || 'Unknown Artist',
    body.title,
    body.durationSec || 0,
    body.fileUrl
  );
  const row = db
    .prepare(`
      SELECT t.id, t.title, a.name AS artist_name, t.cover_path, t.file_path
      FROM tracks t
      JOIN artists a ON a.id = t.artist_id
      WHERE t.id = ?
    `)
    .get(trackId) as
    | { id: number; title: string; artist_name: string; cover_path: string | null; file_path: string | null }
    | undefined;

  liveNowPlaying.set(key, {
    key,
    deviceId: body.device.id,
    deviceName: body.device.nickname || 'Linux',
    playerApp: body.playerApp,
    trackId: row?.id ?? trackId,
    title: row?.title || body.title,
    artist: row?.artist_name || body.artist || 'Unknown Artist',
    coverPath: row?.cover_path ?? null,
    playable: Boolean(row?.file_path),
    positionSec: Math.max(0, Math.round(body.positionSec || 0)),
    durationSec: Math.max(0, Math.round(body.durationSec || 0)),
    updatedAt: Date.now()
  });

  return c.json({ ok: true, trackId });
});

app.get('/api/now-playing/live', (c) => {
  const now = Date.now();
  const active: LiveMprisEntry[] = [];
  for (const [k, entry] of liveNowPlaying.entries()) {
    if (now - entry.updatedAt > 15_000) {
      liveNowPlaying.delete(k);
    } else {
      active.push(entry);
    }
  }
  c.header('Cache-Control', 'no-store');
  return c.json({ ok: true, items: active });
});

// Native Linux Music Player (MPRIS) Session Endpoint (Modular: works locally or from a 2nd Linux PC!)
app.post('/api/mpris/session', async (c) => {
  const body = (await c.req.json()) as {
    device: { id: string; nickname: string; platform: string };
    session: {
      uuid: string;
      artist: string;
      title: string;
      durationSec?: number;
      fileUrl?: string;
      playerApp: string;
      startedAt: string;
      endedAt: string;
      activeSeconds: number;
    };
  };

  if (!body.device?.id || !body.session?.uuid || body.session.activeSeconds <= 0) {
    return c.json({ ok: false }, 400);
  }

  ensureDevice(body.device.id, body.device.nickname, body.device.platform || 'Linux');
  const s = body.session;
  const trackId = matchOrCreateMprisTrack(s.artist, s.title, s.durationSec || 0, s.fileUrl);
  const secs = Math.min(Math.round(s.activeSeconds * 10) / 10, 7200);
  const counted = secs >= 30 ? 1 : 0;

  db.prepare(`
    INSERT INTO play_sessions (
      uuid, track_id, device_id, player_app, started_at, ended_at,
      active_seconds, counted_as_play, was_offline
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0)
    ON CONFLICT(uuid) DO UPDATE SET
      ended_at = MAX(play_sessions.ended_at, excluded.ended_at),
      active_seconds = MAX(play_sessions.active_seconds, excluded.active_seconds),
      counted_as_play = MAX(play_sessions.counted_as_play, excluded.counted_as_play)
  `).run(
    s.uuid,
    trackId,
    body.device.id,
    s.playerApp || 'Linux MPRIS',
    s.startedAt,
    s.endedAt,
    secs,
    counted
  );

  return c.json({ ok: true, trackId, countedAsPlay: counted === 1 });
});

// Live Monitoring Dashboard API
app.get('/api/stats', (c) => {
  const range = (c.req.query('range') as StatsRange) || '30d';
  return c.json(getDashboardStats(range));
});

// Wrapped Periods & Animated Story Data API
app.get('/api/wrapped/periods', (c) => {
  return c.json(listWrappedPeriods());
});

app.get('/api/wrapped', (c) => {
  const period = c.req.query('period') || 'all-time';
  return c.json(getWrappedReport(period));
});

// Playlists & One-Tap Wrapped Top Songs Playlist Creator
app.post('/api/playlists', async (c) => {
  const { name, description, trackIds } = (await c.req.json()) as {
    name: string;
    description?: string;
    trackIds?: number[];
  };
  if (!name?.trim()) return c.json({ ok: false, error: 'Name required' }, 400);

  const res = db
    .prepare('INSERT INTO playlists (name, description) VALUES (?, ?)')
    .run(name.trim(), description?.trim() || null);
  const playlistId = Number(res.lastInsertRowid);

  if (Array.isArray(trackIds) && trackIds.length) {
    const ins = db.prepare(
      'INSERT OR IGNORE INTO playlist_tracks (playlist_id, track_id, position) VALUES (?, ?, ?)'
    );
    trackIds.forEach((tid, idx) => ins.run(playlistId, tid, idx));
  }
  return c.json({ ok: true, playlistId });
});

app.post('/api/playlists/wrapped', async (c) => {
  const { periodKey, name, trackIds } = (await c.req.json()) as {
    periodKey: string;
    name: string;
    trackIds: number[];
  };
  if (!periodKey || !Array.isArray(trackIds) || !trackIds.length) {
    return c.json({ ok: false, error: 'No tracks to save' }, 400);
  }

  const existing = db
    .prepare('SELECT id FROM playlists WHERE wrapped_key = ?')
    .get(periodKey) as { id: number } | undefined;

  let playlistId: number;
  if (existing) {
    playlistId = existing.id;
    db.prepare('UPDATE playlists SET name = ? WHERE id = ?').run(name, playlistId);
    db.prepare('DELETE FROM playlist_tracks WHERE playlist_id = ?').run(playlistId);
  } else {
    const res = db
      .prepare('INSERT INTO playlists (name, description, is_wrapped, wrapped_key) VALUES (?, ?, 1, ?)')
      .run(name, 'Auto-generated from your PulseWrap Wrapped reveal', periodKey);
    playlistId = Number(res.lastInsertRowid);
  }

  const ins = db.prepare(
    'INSERT OR IGNORE INTO playlist_tracks (playlist_id, track_id, position) VALUES (?, ?, ?)'
  );
  trackIds.forEach((tid, idx) => ins.run(playlistId, tid, idx));

  return c.json({ ok: true, playlistId });
});

app.patch('/api/playlists/:id', async (c) => {
  const playlistId = Number(c.req.param('id'));
  const { name, description } = (await c.req.json()) as {
    name?: string;
    description?: string | null;
  };
  const existing = db
    .prepare('SELECT id, name, description FROM playlists WHERE id = ?')
    .get(playlistId) as { id: number; name: string; description: string | null } | undefined;
  if (!existing) return c.json({ ok: false, error: 'Playlist not found' }, 404);
  const nextName = name?.trim() || existing.name;
  const nextDesc = description !== undefined ? description?.trim() || null : existing.description;
  db.prepare('UPDATE playlists SET name = ?, description = ? WHERE id = ?').run(
    nextName,
    nextDesc,
    playlistId
  );
  return c.json({ ok: true });
});

app.post('/api/playlists/:id/tracks', async (c) => {
  const playlistId = Number(c.req.param('id'));
  const body = (await c.req.json()) as { trackId?: number; trackIds?: number[] };
  const ids = Array.isArray(body.trackIds)
    ? body.trackIds
    : body.trackId
      ? [body.trackId]
      : [];
  if (!ids.length) return c.json({ ok: false, error: 'trackId required' }, 400);

  const maxRow = db
    .prepare('SELECT COALESCE(MAX(position), -1) + 1 AS nextPos FROM playlist_tracks WHERE playlist_id = ?')
    .get(playlistId) as { nextPos: number };
  const ins = db.prepare(
    'INSERT OR IGNORE INTO playlist_tracks (playlist_id, track_id, position) VALUES (?, ?, ?)'
  );
  let pos = maxRow.nextPos;
  for (const tid of ids) {
    ins.run(playlistId, tid, pos++);
  }
  return c.json({ ok: true });
});

app.delete('/api/playlists/:id/tracks/:trackId', (c) => {
  const playlistId = Number(c.req.param('id'));
  const trackId = Number(c.req.param('trackId'));
  db.prepare('DELETE FROM playlist_tracks WHERE playlist_id = ? AND track_id = ?').run(
    playlistId,
    trackId
  );
  return c.json({ ok: true });
});

app.put('/api/playlists/:id/reorder', async (c) => {
  const playlistId = Number(c.req.param('id'));
  const { trackIds } = (await c.req.json()) as { trackIds: number[] };
  if (!Array.isArray(trackIds)) return c.json({ ok: false, error: 'trackIds array required' }, 400);

  db.exec('BEGIN IMMEDIATE');
  try {
    const upd = db.prepare(
      'UPDATE playlist_tracks SET position = ? WHERE playlist_id = ? AND track_id = ?'
    );
    trackIds.forEach((tid, idx) => upd.run(idx, playlistId, tid));
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
  return c.json({ ok: true });
});

app.delete('/api/playlists/:id', (c) => {
  const playlistId = Number(c.req.param('id'));
  db.prepare('DELETE FROM playlists WHERE id = ?').run(playlistId);
  return c.json({ ok: true });
});

// Export a playlist as standard #EXTM3U
app.get('/api/playlists/:id/m3u', (c) => {
  const playlistId = Number(c.req.param('id'));
  const pl = db.prepare('SELECT id, name FROM playlists WHERE id = ?').get(playlistId) as
    | { id: number; name: string }
    | undefined;
  if (!pl) return c.json({ ok: false, error: 'Playlist not found' }, 404);

  const rows = db
    .prepare(`
      SELECT t.title, a.name AS artist_name, t.duration_sec, t.file_path
      FROM playlist_tracks pt
      JOIN tracks t ON t.id = pt.track_id
      JOIN artists a ON a.id = t.artist_id
      WHERE pt.playlist_id = ?
      ORDER BY pt.position ASC
    `)
    .all(playlistId) as Array<{
    title: string;
    artist_name: string;
    duration_sec: number;
    file_path: string | null;
  }>;

  const lines = ['#EXTM3U', `#PLAYLIST:${pl.name}`];
  for (const r of rows) {
    const dur = Math.round(r.duration_sec || -1);
    lines.push(`#EXTINF:${dur},${r.artist_name} - ${r.title}`);
    lines.push(r.file_path || `${r.artist_name} - ${r.title}.mp3`);
  }
  const content = lines.join('\n') + '\n';
  const safeName = pl.name.replace(/[^a-zA-Z0-9._-]+/g, '_') || 'playlist';
  const buf = Buffer.from(content, 'utf8');
  return new Response(buf, {
    status: 200,
    headers: {
      'Content-Type': 'audio/x-mpegurl; charset=utf-8',
      'Content-Disposition': `attachment; filename="${safeName}.m3u8"`,
      'Content-Length': String(buf.length),
      'Access-Control-Allow-Origin': '*'
    }
  });
});

// Import an M3U / M3U8 playlist by matching existing library tracks
app.post('/api/playlists/import-m3u', async (c) => {
  const body = (await c.req.json()) as { name?: string; content?: string };
  const raw = body.content || '';
  if (!raw.trim()) return c.json({ ok: false, error: 'Empty M3U playlist' }, 400);

  const allTracks = db
    .prepare(`
      SELECT t.id, t.title, t.normalized_title, t.file_path, a.name AS artist_name, a.normalized_name AS normalized_artist
      FROM tracks t
      JOIN artists a ON a.id = t.artist_id
    `)
    .all() as Array<{
    id: number;
    title: string;
    normalized_title: string;
    file_path: string | null;
    artist_name: string;
    normalized_artist: string;
  }>;

  const byBasename = new Map<string, number>();
  const byArtistTitle = new Map<string, number>();
  const byTitleOnly = new Map<string, number>();
  for (const t of allTracks) {
    if (t.file_path) {
      byBasename.set(path.basename(t.file_path).toLowerCase(), t.id);
    }
    byArtistTitle.set(`${t.normalized_artist}::${t.normalized_title}`, t.id);
    if (!byTitleOnly.has(t.normalized_title)) {
      byTitleOnly.set(t.normalized_title, t.id);
    }
  }

  let parsedName = body.name?.trim() || '';
  let pendingExtInf: string | null = null;
  const matchedIds: number[] = [];
  const seen = new Set<number>();
  let totalEntries = 0;

  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith('#PLAYLIST:')) {
      if (!parsedName) parsedName = line.slice('#PLAYLIST:'.length).trim();
      continue;
    }
    if (line.startsWith('#EXTINF:')) {
      const comma = line.indexOf(',');
      pendingExtInf = comma >= 0 ? line.slice(comma + 1).trim() : null;
      continue;
    }
    if (line.startsWith('#')) continue;

    totalEntries++;
    let hitId: number | undefined;

    // 1. Exact file basename match
    const base = path.basename(line.replace(/\\/g, '/')).toLowerCase();
    hitId = byBasename.get(base);

    // 2. #EXTINF "Artist - Title" match
    if (!hitId && pendingExtInf) {
      const parts = pendingExtInf.split(/\s+[-–—]\s+/);
      if (parts.length >= 2) {
        const na = normalizeKey(parts[0]);
        const nt = normalizeKey(parts.slice(1).join(' - '));
        hitId = byArtistTitle.get(`${na}::${nt}`) ?? byTitleOnly.get(nt);
      } else {
        hitId = byTitleOnly.get(normalizeKey(pendingExtInf));
      }
    }

    // 3. Fallback filename stem match
    if (!hitId) {
      const stem = path.basename(base, path.extname(base));
      const parts = stem.split(/\s+[-–—]\s+/);
      if (parts.length >= 2) {
        hitId = byArtistTitle.get(`${normalizeKey(parts[0])}::${normalizeKey(parts.slice(1).join(' - '))}`);
      }
      if (!hitId) {
        hitId = byTitleOnly.get(normalizeKey(stem));
      }
    }

    pendingExtInf = null;
    if (hitId && !seen.has(hitId)) {
      seen.add(hitId);
      matchedIds.push(hitId);
    }
  }

  const finalName = parsedName || `Imported Playlist (${new Date().toISOString().slice(0, 10)})`;
  if (!matchedIds.length) {
    return c.json({ ok: false, error: `Matched 0 of ${totalEntries} songs against your library.` }, 400);
  }

  const res = db
    .prepare('INSERT INTO playlists (name, description) VALUES (?, ?)')
    .run(finalName, `Imported from M3U (${matchedIds.length}/${totalEntries} matched)`);
  const playlistId = Number(res.lastInsertRowid);
  const ins = db.prepare('INSERT OR IGNORE INTO playlist_tracks (playlist_id, track_id, position) VALUES (?, ?, ?)');
  matchedIds.forEach((tid, idx) => ins.run(playlistId, tid, idx));

  return c.json({ ok: true, playlistId, name: finalName, matched: matchedIds.length, total: totalEntries });
});

app.post('/api/playlists/:id/cover', async (c) => {
  const playlistId = Number(c.req.param('id'));
  const existing = db.prepare('SELECT id FROM playlists WHERE id = ?').get(playlistId);
  if (!existing) return c.json({ ok: false, error: 'Playlist not found' }, 404);

  const body = await c.req.parseBody();
  const file = body['file'];
  if (!(file instanceof File)) {
    return c.json({ ok: false, error: 'Image file required' }, 400);
  }
  const buf = Buffer.from(await file.arrayBuffer());
  if (buf.length > 10 * 1024 * 1024) {
    return c.json({ ok: false, error: 'Image must be under 10 MB' }, 400);
  }
  const lowerName = file.name.toLowerCase();
  const ext = lowerName.endsWith('.png')
    ? 'png'
    : lowerName.endsWith('.webp')
      ? 'webp'
      : 'jpg';
  const picHash = crypto.createHash('md5').update(buf).digest('hex');
  const filename = `playlist-${picHash}.${ext}`;
  const dest = path.join(COVERS_DIR, filename);
  if (!fs.existsSync(dest)) {
    fs.writeFileSync(dest, buf);
  }
  db.prepare('UPDATE playlists SET cover_path = ? WHERE id = ?').run(filename, playlistId);
  return c.json({ ok: true, cover_path: filename });
});

// Settings & Proxy-Aware Telegram Bot Hot-Reload
app.get('/api/settings', (c) => {
  return c.json({
    settings: loadSettings(),
    watchedDirs: getWatchedDirectories(),
    telegram: getTelegramStatus(),
    httpsReady: hasHttpsCerts(),
    lanIps: getLanAddresses()
  });
});

app.put('/api/settings', async (c) => {
  const body = await c.req.json();
  const updated = saveSettings(body);
  await startLibraryWatcher();
  restartTelegramBot();
  return c.json({ ok: true, settings: updated, telegram: getTelegramStatus() });
});

// Vault Backup & Export (WAL-safe SQLite snapshot + full JSON history export)
app.get('/api/backup/sqlite', (c) => {
  const dateStr = new Date().toISOString().slice(0, 10);
  const tmpPath = path.join(os.tmpdir(), `pulsewrap-backup-${crypto.randomUUID()}.db`);
  try {
    db.prepare('VACUUM INTO ?').run(tmpPath);
    const buf = fs.readFileSync(tmpPath);
    return new Response(buf, {
      status: 200,
      headers: {
        'Content-Type': 'application/vnd.sqlite3',
        'Content-Disposition': `attachment; filename="pulsewrap-backup-${dateStr}.db"`,
        'Content-Length': String(buf.length),
        'Cache-Control': 'no-store'
      }
    });
  } finally {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // ignore temp cleanup errors
    }
  }
});

app.get('/api/backup/json', (c) => {
  const dateStr = new Date().toISOString().slice(0, 10);
  const payload = {
    version: 1,
    exportedAt: new Date().toISOString(),
    artists: db.prepare('SELECT * FROM artists ORDER BY id ASC').all(),
    tracks: db.prepare('SELECT * FROM tracks ORDER BY id ASC').all(),
    playlists: db.prepare('SELECT * FROM playlists ORDER BY id ASC').all(),
    playlist_tracks: db
      .prepare('SELECT * FROM playlist_tracks ORDER BY playlist_id ASC, position ASC')
      .all(),
    devices: db.prepare('SELECT * FROM devices ORDER BY last_synced_at DESC').all(),
    play_sessions: db.prepare('SELECT * FROM play_sessions ORDER BY started_at DESC').all()
  };
  const jsonText = JSON.stringify(payload, null, 2);
  const buf = Buffer.from(jsonText, 'utf8');
  return new Response(buf, {
    status: 200,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Disposition': `attachment; filename="pulsewrap-export-${dateStr}.json"`,
      'Content-Length': String(buf.length),
      'Cache-Control': 'no-store'
    }
  });
});

// Safe idempotent JSON Vault Restore (merges likes, playlists, devices & play_sessions without duplicates)
app.post('/api/backup/restore-json', async (c) => {
  const payload = (await c.req.json()) as {
    artists?: Array<{ id: number; name: string; normalized_name?: string }>;
    tracks?: Array<{
      id: number;
      title: string;
      normalized_title?: string;
      artist_id: number;
      album?: string | null;
      genre?: string | null;
      release_year?: number | null;
      duration_sec?: number;
      is_liked?: number;
      liked_at?: string | null;
    }>;
    playlists?: Array<{
      id: number;
      name: string;
      description?: string | null;
      is_wrapped?: number;
      wrapped_key?: string | null;
    }>;
    playlist_tracks?: Array<{ playlist_id: number; track_id: number; position: number }>;
    devices?: Array<{ id: string; nickname: string; platform: string }>;
    play_sessions?: Array<{
      uuid: string;
      track_id: number;
      device_id: string;
      player_app?: string;
      started_at: string;
      ended_at?: string;
      active_seconds: number;
      counted_as_play?: number;
      was_offline?: number;
    }>;
  };

  if (!payload || typeof payload !== 'object' || !Array.isArray(payload.tracks)) {
    return c.json({ ok: false, error: 'Invalid PulseWrap JSON backup file.' }, 400);
  }

  const artistNameByOldId = new Map<number, string>();
  for (const a of payload.artists || []) {
    if (a?.id && a?.name) artistNameByOldId.set(a.id, a.name);
  }

  const trackIdMap = new Map<number, number>();
  let restoredLikes = 0;
  let restoredPlaylists = 0;
  let restoredSessions = 0;

  db.exec('BEGIN IMMEDIATE');
  try {
    for (const d of payload.devices || []) {
      if (d?.id) ensureDevice(d.id, d.nickname || 'Restored Device', d.platform || 'Web');
    }

    for (const t of payload.tracks || []) {
      if (!t?.id || !t?.title) continue;
      const artistName = artistNameByOldId.get(t.artist_id) || 'Unknown Artist';
      const newArtistId = findOrCreateArtist(artistName);
      const normTitle = t.normalized_title || normalizeKey(t.title) || t.title.toLowerCase();

      const existing = db
        .prepare('SELECT id, is_liked FROM tracks WHERE artist_id = ? AND normalized_title = ? LIMIT 1')
        .get(newArtistId, normTitle) as { id: number; is_liked: number } | undefined;

      let localTrackId: number;
      if (existing) {
        localTrackId = existing.id;
      } else {
        const ins = db
          .prepare(`
            INSERT INTO tracks (title, normalized_title, artist_id, album, genre, release_year, duration_sec, source_origin)
            VALUES (?, ?, ?, ?, ?, ?, ?, 'mpris')
          `)
          .run(
            t.title,
            normTitle,
            newArtistId,
            t.album ?? null,
            t.genre ?? null,
            t.release_year ?? null,
            t.duration_sec ?? 0
          );
        localTrackId = Number(ins.lastInsertRowid);
      }

      trackIdMap.set(t.id, localTrackId);
      if (t.is_liked && (!existing || !existing.is_liked)) {
        db.prepare('UPDATE tracks SET is_liked = 1, liked_at = COALESCE(liked_at, ?) WHERE id = ?').run(
          t.liked_at || new Date().toISOString(),
          localTrackId
        );
        restoredLikes++;
      }
    }

    const playlistIdMap = new Map<number, number>();
    for (const pl of payload.playlists || []) {
      if (!pl?.id || !pl?.name) continue;
      const existing = db
        .prepare('SELECT id FROM playlists WHERE lower(name) = lower(?) LIMIT 1')
        .get(pl.name) as { id: number } | undefined;
      if (existing) {
        playlistIdMap.set(pl.id, existing.id);
      } else {
        const res = db
          .prepare('INSERT INTO playlists (name, description, is_wrapped, wrapped_key) VALUES (?, ?, ?, ?)')
          .run(pl.name, pl.description ?? null, pl.is_wrapped ? 1 : 0, pl.wrapped_key ?? null);
        playlistIdMap.set(pl.id, Number(res.lastInsertRowid));
        restoredPlaylists++;
      }
    }

    const insPt = db.prepare(
      'INSERT OR IGNORE INTO playlist_tracks (playlist_id, track_id, position) VALUES (?, ?, ?)'
    );
    for (const pt of payload.playlist_tracks || []) {
      const newPl = playlistIdMap.get(pt.playlist_id);
      const newTr = trackIdMap.get(pt.track_id);
      if (newPl && newTr) insPt.run(newPl, newTr, pt.position ?? 0);
    }

    const insSess = db.prepare(`
      INSERT OR IGNORE INTO play_sessions (
        uuid, track_id, device_id, player_app, started_at, ended_at,
        active_seconds, counted_as_play, was_offline
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (const s of payload.play_sessions || []) {
      if (!s?.uuid || !s?.device_id) continue;
      const newTr = trackIdMap.get(s.track_id);
      if (!newTr) continue;
      ensureDevice(s.device_id, 'Restored Device', 'Web');
      const r = insSess.run(
        s.uuid,
        newTr,
        s.device_id,
        s.player_app || 'PulseWrap PWA',
        s.started_at,
        s.ended_at || s.started_at,
        s.active_seconds || 0,
        s.counted_as_play ? 1 : (s.active_seconds >= 30 ? 1 : 0),
        s.was_offline ? 1 : 0
      );
      if (r.changes > 0) restoredSessions++;
    }

    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }

  return c.json({ ok: true, restoredLikes, restoredPlaylists, restoredSessions });
});

// Static Built PWA Frontend Serving
const CLIENT_DIST = path.join(PROJECT_ROOT, 'dist/client');

app.get('*', (c) => {
  if (!fs.existsSync(CLIENT_DIST)) {
    return c.text('PulseWrap backend running. Build client with `npm run build` or run `npm run dev:client`.');
  }
  const reqPath = c.req.path === '/' ? '/index.html' : c.req.path;
  const fullPath = path.join(CLIENT_DIST, path.normalize(reqPath));
  if (fullPath.startsWith(CLIENT_DIST) && fs.existsSync(fullPath) && fs.statSync(fullPath).isFile()) {
    const ext = path.extname(fullPath).toLowerCase();
    const types: Record<string, string> = {
      '.html': 'text/html; charset=utf-8',
      '.js': 'application/javascript; charset=utf-8',
      '.css': 'text/css; charset=utf-8',
      '.json': 'application/json; charset=utf-8',
      '.webmanifest': 'application/manifest+json; charset=utf-8',
      '.svg': 'image/svg+xml',
      '.png': 'image/png',
      '.ico': 'image/x-icon',
      '.woff2': 'font/woff2'
    };
    const buf = fs.readFileSync(fullPath);
    return new Response(buf, {
      status: 200,
      headers: {
        'Content-Type': types[ext] || 'application/octet-stream',
        'Cache-Control':
          ext === '.html' || reqPath.includes('sw.js') || reqPath.includes('apple-touch-icon') || reqPath.includes('manifest')
            ? 'no-cache, must-revalidate'
            : 'public, max-age=86400'
      }
    });
  }

  // SPA fallback
  const indexHtml = path.join(CLIENT_DIST, 'index.html');
  if (fs.existsSync(indexHtml)) {
    return new Response(fs.readFileSync(indexHtml), {
      status: 200,
      headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' }
    });
  }
  return c.notFound();
});

async function bootstrap() {
  const settings = loadSettings();
  await startLibraryWatcher();
  restartTelegramBot();

  serve({
    fetch: app.fetch,
    hostname: '0.0.0.0',
    port: settings.httpPort
  });

  const lanIps = getLanAddresses();
  console.log(`[PulseWrap] HTTP server listening on http://127.0.0.1:${settings.httpPort}`);
  if (lanIps[0]) {
    console.log(`[PulseWrap] Local Wi-Fi Onboarding: http://${lanIps[0]}:${settings.httpPort}`);
  }

  if (hasHttpsCerts()) {
    const httpsServer = createAdaptorServer({
      fetch: app.fetch,
      createServer: https.createServer,
      serverOptions: {
        cert: fs.readFileSync(path.join(CERTS_DIR, 'server.pem')),
        key: fs.readFileSync(path.join(CERTS_DIR, 'server-key.pem')),
        ecdhCurve: 'X25519:P-256'
      }
    });
    httpsServer.listen(settings.httpsPort, '0.0.0.0', () => {
      console.log(
        `[PulseWrap] Local Wi-Fi HTTPS PWA ready on https://${lanIps[0] || '127.0.0.1'}:${settings.httpsPort}`
      );
    });
  } else {
    console.log('[PulseWrap] HTTPS certs not found yet — run `npm run setup:https` to enable iOS Offline PWA.');
  }
}

void bootstrap();
