import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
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
import { findOrCreateArtist, indexAudioFile, matchOrCreateMprisTrack } from './metadata.js';
import {
  getWatchedDirectories,
  isAudioFile,
  pruneMissingFiles,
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

// Health & Network Discovery (for easy multi-device & iPhone onboarding)
app.get('/api/health', (c) => {
  const settings = loadSettings();
  const lanIps = getLanAddresses();
  const trackCount = (db.prepare('SELECT COUNT(*) as c FROM tracks').get() as { c: number }).c;
  const httpsReady = hasHttpsCerts();
  const rootCaAvailable = Boolean(findRootCaPath());

  return c.json({
    ok: true,
    hostname: os.hostname(),
    lanIps,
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
app.get('/api/library', (c) => {
  pruneMissingFiles();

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
        t.duration_sec,
        t.file_size,
        t.cover_path,
        t.source_origin,
        CASE WHEN t.file_path IS NOT NULL THEN 1 ELSE 0 END AS playable,
        COALESCE(SUM(ps.counted_as_play), 0) AS play_count,
        ROUND(COALESCE(SUM(ps.active_seconds), 0) / 60.0, 1) AS listened_minutes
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
      .prepare('SELECT id, name, description, is_wrapped, wrapped_key, created_at FROM playlists ORDER BY created_at DESC')
      .all() as Array<{
      id: number;
      name: string;
      description: string | null;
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

  return c.json({ tracks, artists, playlists, devices });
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
    SET title = ?, normalized_title = lower(?), artist_id = ?, album = ?, genre = ?, release_year = ?
    WHERE id = ?
  `).run(nextTitle, nextTitle, nextArtistId, nextAlbum, nextGenre, nextYear, trackId);

  return c.json({ ok: true });
});

app.delete('/api/tracks/:id', (c) => {
  const trackId = Number(c.req.param('id'));
  db.prepare('DELETE FROM tracks WHERE id = ?').run(trackId);
  db.prepare('DELETE FROM artists WHERE id NOT IN (SELECT DISTINCT artist_id FROM tracks)').run();
  return c.json({ ok: true });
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
  return new Response(buf, {
    status: 200,
    headers: {
      'Content-Type': ext === '.png' ? 'image/png' : 'image/jpeg',
      'Cache-Control': 'public, max-age=31536000, immutable',
      'Content-Length': String(buf.length)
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
        'Content-Type': mime
      }
    });
  }

  const stream = fs.createReadStream(row.file_path);
  return new Response(Readable.toWeb(stream) as ReadableStream, {
    status: 200,
    headers: {
      'Accept-Ranges': 'bytes',
      'Content-Length': String(total),
      'Content-Type': mime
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
      ended_at = excluded.ended_at,
      active_seconds = MAX(play_sessions.active_seconds, excluded.active_seconds),
      counted_as_play = MAX(play_sessions.counted_as_play, excluded.counted_as_play)
  `);

  const checkTrack = db.prepare('SELECT id FROM tracks WHERE id = ?');
  let accepted = 0;

  db.exec('BEGIN IMMEDIATE');
  try {
    for (const s of body.sessions) {
      if (!s.uuid || !s.trackId || s.activeSeconds <= 0) continue;
      if (!checkTrack.get(s.trackId)) continue;
      const secs = Math.min(Math.round(s.activeSeconds * 10) / 10, 7200);
      const counted = secs >= 30 ? 1 : 0; // Spotify 30-second play rule
      upsert.run(
        s.uuid,
        s.trackId,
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

  return c.json({ ok: true, accepted });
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
      ended_at = excluded.ended_at,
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

app.post('/api/playlists/:id/tracks', async (c) => {
  const playlistId = Number(c.req.param('id'));
  const { trackId } = (await c.req.json()) as { trackId: number };
  const maxRow = db
    .prepare('SELECT COALESCE(MAX(position), -1) + 1 AS nextPos FROM playlist_tracks WHERE playlist_id = ?')
    .get(playlistId) as { nextPos: number };
  db.prepare(
    'INSERT OR IGNORE INTO playlist_tracks (playlist_id, track_id, position) VALUES (?, ?, ?)'
  ).run(playlistId, trackId, maxRow.nextPos);
  return c.json({ ok: true });
});

app.delete('/api/playlists/:id', (c) => {
  const playlistId = Number(c.req.param('id'));
  db.prepare('DELETE FROM playlists WHERE id = ?').run(playlistId);
  return c.json({ ok: true });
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
