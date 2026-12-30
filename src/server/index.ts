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
  DB_PATH,
  PROJECT_ROOT,
  STAGING_DIR,
  getLanAddresses,
  loadSettings,
  saveSettings
} from './config.js';
import {
  checkLoginRateLimit,
  clearAuthSessionCookie,
  clearLoginFailures,
  createAuthMiddleware,
  ensureAuthSecrets,
  generateToken,
  getClientIp,
  hashPassword,
  isRequestAuthenticated,
  recordLoginFailure,
  setAuthSessionCookie,
  verifyPassword
} from './auth.js';
import {
  clearStreamCache,
  configureS3Cors,
  createPresignedGetUrl,
  deleteS3ObjectIfUnreferenced,
  getCachedAudioPath,
  getMigrationStatus,
  getStreamCacheStats,
  isS3Configured,
  listS3Backups,
  runS3VaultBackup,
  s3GetObjectResponse,
  startLocalToS3Migration,
  startS3BackupScheduler,
  stopLocalToS3Migration,
  testS3Connection,
  warmStreamCacheInBackground
} from './s3.js';
import { db, ensureDevice, mergeDuplicatePwaDevices, updateDeviceStorage } from './db.js';
import {
  KNOWN_MPRIS_PLAYERS,
  normalizePlayerKey,
  shouldTrackMprisPlayback
} from './mpris-filter.js';
import {
  cleanupOrphanArtists,
  fetchArtistCoverOnline,
  findOrCreateArtist,
  getTrackAlbumArtistMap,
  getTrackArtistMap,
  indexAudioFile,
  lookupTrackMetadataOnline,
  matchOrCreateMprisTrack,
  migrateExistingMultiArtistTracks,
  normalizeKey,
  refreshTrackAlbumArtistCache,
  resolveArtistIds,
  resolveUniqueFilePath,
  setTrackAlbumArtists,
  setTrackArtists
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
  pruneMissingFilesAsync,
  scanLibraryNow,
  startLibraryWatcher
} from './scanner.js';
import { getDashboardStats, getWrappedReport, listWrappedPeriods, type StatsRange } from './stats.js';
import { getTelegramStatus, restartTelegramBot } from './telegram.js';
import {
  activateProxy,
  clearDeadProxies,
  clickBotButton,
  deleteProxy,
  getBotMessages,
  getTgClientStatus,
  importProxies,
  initTgClientIfConfigured,
  listSyncableChats,
  logoutTgClient,
  pingAllProxies,
  previewChatAudio,
  queueMessageDownload,
  requestQrLogin,
  searchBot,
  submitCode,
  submitPassword,
  submitPhone,
  syncChatAudio,
  updateProxy,
  updateTgClientConfig
} from './tg-client.js';
import {
  checkDownloaderTools,
  detectLocalProxies,
  exportLibraryNames,
  extractAndAnnotateSongs,
  getDownloaderStatus,
  queueDirectDownload,
  retryFailedDownloads,
  searchMusic,
  startBulkDownload,
  stopBulkDownload
} from './downloader.js';
import {
  annotateSpotifyTracks,
  fetchSpotifyPlaylistFromUrl,
  parseSpotifyCsv,
  syncSpotifyPlaylistToLibrary
} from './spotify-import.js';

const app = new Hono();

app.use(
  '*',
  cors({
    origin: (origin) => origin || '*',
    credentials: true
  })
);
app.use('/api/*', createAuthMiddleware());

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

let certCheckInProgress = false;

function ensureCertCoversCurrentIps(httpsServer?: https.Server): void {
  if (certCheckInProgress || !hasHttpsCerts()) return;
  const scriptPath = path.join(PROJECT_ROOT, 'scripts', 'setup-https.sh');
  if (!fs.existsSync(scriptPath)) return;

  const currentIps = getLanAddresses();
  const certIps = new Set(getCertSanIps());
  const missing = currentIps.filter((ip) => ip && !certIps.has(ip));
  if (!missing.length) return;

  certCheckInProgress = true;
  try {
    execFileSync('bash', [scriptPath], {
      timeout: 15000,
      stdio: 'pipe',
      env: {
        ...process.env,
        PATH: `${process.env.PATH || ''}:/usr/local/bin:/usr/bin:/bin`
      }
    });
    if (httpsServer) {
      httpsServer.setSecureContext({
        cert: fs.readFileSync(path.join(CERTS_DIR, 'server.pem')),
        key: fs.readFileSync(path.join(CERTS_DIR, 'server-key.pem')),
        ecdhCurve: 'X25519:P-256'
      });
    }
    console.log(`[PulseWrap] Auto-renewed HTTPS cert for new LAN IP(s): ${missing.join(', ')}`);
  } catch (err) {
    console.warn('[PulseWrap] Could not auto-renew HTTPS cert:', (err as Error).message);
  } finally {
    certCheckInProgress = false;
  }
}

// Health & Network Discovery (for easy multi-device, hotspot & iPhone auto-failover)
app.get('/api/health', (c) => {
  const settings = loadSettings();
  const authenticated = isRequestAuthenticated(c);
  const authRequired = Boolean(settings.authEnabled);
  const host = os.hostname();

  if (authRequired && !authenticated) {
    return c.json({
      ok: true,
      hostname: host,
      httpPort: settings.httpPort,
      httpsPort: settings.httpsPort,
      httpsReady: hasHttpsCerts(),
      authRequired: true,
      authenticated: false
    });
  }

  const lanIps = getLanAddresses();
  const certIps = getCertSanIps();
  const allIps = Array.from(new Set([...lanIps, ...certIps]));
  const trackCount = (db.prepare('SELECT COUNT(*) as c FROM tracks').get() as { c: number }).c;
  const httpsReady = hasHttpsCerts();
  const rootCaAvailable = Boolean(findRootCaPath());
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
    telegram: getTelegramStatus(),
    authRequired,
    authenticated
  });
});

// Single-User VPS Auth Endpoints (HttpOnly cookie for iOS Safari <audio> + API token for MPRIS)
app.get('/api/auth/status', (c) => {
  const settings = loadSettings();
  c.header('Cache-Control', 'no-store');
  return c.json({
    ok: true,
    authEnabled: Boolean(settings.authEnabled),
    authenticated: isRequestAuthenticated(c)
  });
});

app.post('/api/auth/login', async (c) => {
  const settings = loadSettings();
  if (!settings.authEnabled) {
    return c.json({ ok: true, authenticated: true });
  }
  const ip = getClientIp(c);
  const limit = checkLoginRateLimit(ip);
  if (!limit.allowed) {
    return c.json(
      { ok: false, error: `Too many failed attempts. Try again in ${limit.retryAfterSec}s.` },
      429
    );
  }
  const body = (await c.req.json().catch(() => ({}))) as { password?: string };
  if (!verifyPassword(body.password || '', settings.authPasswordHash)) {
    recordLoginFailure(ip);
    return c.json({ ok: false, error: 'Invalid password.' }, 401);
  }
  clearLoginFailures(ip);
  setAuthSessionCookie(c);
  return c.json({ ok: true, authenticated: true });
});

app.post('/api/auth/logout', (c) => {
  clearAuthSessionCookie(c);
  return c.json({ ok: true });
});

app.get('/api/auth/config', (c) => {
  ensureAuthSecrets();
  const settings = loadSettings();
  c.header('Cache-Control', 'no-store');
  return c.json({
    ok: true,
    authEnabled: Boolean(settings.authEnabled),
    hasPassword: Boolean(settings.authPasswordHash || process.env.PULSEWRAP_PASSWORD),
    apiToken: settings.authApiToken || ''
  });
});

app.put('/api/auth/config', async (c) => {
  const settings = loadSettings();
  const body = (await c.req.json().catch(() => ({}))) as {
    authEnabled?: boolean;
    currentPassword?: string;
    newPassword?: string;
    regenerateApiToken?: boolean;
  };

  const patch: Partial<ReturnType<typeof loadSettings>> = {};
  const hasExistingPassword = Boolean(settings.authPasswordHash || process.env.PULSEWRAP_PASSWORD);

  if (body.newPassword !== undefined && body.newPassword.length > 0) {
    if (settings.authEnabled && hasExistingPassword) {
      if (!verifyPassword(body.currentPassword || '', settings.authPasswordHash)) {
        return c.json({ ok: false, error: 'Current password is incorrect.' }, 403);
      }
    }
    if (body.newPassword.length < 4) {
      return c.json({ ok: false, error: 'Password must be at least 4 characters.' }, 400);
    }
    patch.authPasswordHash = hashPassword(body.newPassword);
  }

  if (typeof body.authEnabled === 'boolean') {
    if (body.authEnabled && !patch.authPasswordHash && !hasExistingPassword) {
      return c.json({ ok: false, error: 'Set a password before enabling Passcode Lock.' }, 400);
    }
    if (!body.authEnabled && settings.authEnabled && hasExistingPassword) {
      if (!verifyPassword(body.currentPassword || '', settings.authPasswordHash)) {
        return c.json({ ok: false, error: 'Enter your current password to disable Passcode Lock.' }, 403);
      }
    }
    patch.authEnabled = body.authEnabled;
    if (body.authEnabled && !settings.authApiToken) {
      patch.authApiToken = generateToken();
    }
  }

  if (body.regenerateApiToken) {
    patch.authApiToken = generateToken();
  }

  const updated = saveSettings(patch);
  ensureAuthSecrets();
  if (updated.authEnabled) {
    setAuthSessionCookie(c);
  }
  return c.json({
    ok: true,
    authEnabled: Boolean(updated.authEnabled),
    hasPassword: Boolean(updated.authPasswordHash || process.env.PULSEWRAP_PASSWORD),
    apiToken: updated.authApiToken || ''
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

  const rawTracks = db
    .prepare(`
      SELECT
        t.id,
        t.title,
        t.artist_id,
        a.name AS artist_name,
        t.album,
        t.album_artist,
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
        t.storage_provider,
        CASE WHEN (t.file_path IS NOT NULL OR t.storage_key IS NOT NULL) THEN 1 ELSE 0 END AS playable,
        CASE WHEN EXISTS (
          SELECT 1 FROM device_local_tracks dlt WHERE dlt.file_hash = t.file_hash
        ) OR (
          t.file_path IS NOT NULL AND NOT EXISTS (SELECT 1 FROM device_local_tracks)
        ) THEN 1 ELSE 0 END AS on_laptop,
        (
          SELECT lpq.status FROM laptop_pull_queue lpq
          WHERE lpq.track_id = t.id AND lpq.status IN ('pending', 'downloading')
          ORDER BY lpq.id DESC LIMIT 1
        ) AS laptop_pull_status,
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
    .all() as Array<{
    id: number;
    artist_id: number;
    artist_name: string;
    album: string | null;
    album_artist: string | null;
    [key: string]: unknown;
  }>;

  const trackArtistMap = getTrackArtistMap();
  const trackAlbumArtistMap = getTrackAlbumArtistMap();

  const tracks = rawTracks.map((t) => {
    const artistRefs = trackArtistMap.get(t.id);
    const artistsList = artistRefs?.length ? artistRefs : [{ id: t.artist_id, name: t.artist_name }];
    const albumArtistsList = trackAlbumArtistMap.get(t.id) || [];
    return {
      ...t,
      artist_name: artistsList.map((r) => r.name).join(', '),
      artists: artistsList,
      album_artist: albumArtistsList.length
        ? albumArtistsList.map((r) => r.name).join(', ')
        : t.album_artist,
      album_artists: albumArtistsList
    };
  });

  const artists = db
    .prepare(`
      SELECT
        a.id,
        a.name,
        a.image_path,
        COUNT(DISTINCT ta.track_id) AS track_count,
        COUNT(DISTINCT CASE WHEN (t.file_path IS NOT NULL OR t.storage_key IS NOT NULL) THEN ta.track_id END) AS playable_track_count,
        COALESCE(SUM(ps.counted_as_play), 0) AS play_count,
        ROUND(COALESCE(SUM(ps.active_seconds), 0) / 60.0, 1) AS listened_minutes
      FROM artists a
      LEFT JOIN track_artists ta ON ta.artist_id = a.id
      LEFT JOIN tracks t ON t.id = ta.track_id
      LEFT JOIN play_sessions ps ON ps.track_id = ta.track_id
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
    .prepare(`
      SELECT
        id, nickname, platform, last_synced_at,
        offline_track_count, offline_audio_bytes, offline_cover_bytes, offline_lyrics_count, storage_reported_at
      FROM devices
      ORDER BY last_synced_at DESC
    `)
    .all();

  const laptopConnectedRow = db
    .prepare(`
      SELECT COUNT(DISTINCT device_id) AS c
      FROM device_local_tracks
      WHERE updated_at >= datetime('now', '-10 minutes')
    `)
    .get() as { c: number };
  const laptopConnected = laptopConnectedRow.c > 0;

  const countedReceiptIds = (db.prepare(`
    SELECT uuid FROM play_sessions
    WHERE counted_as_play = 1 AND uuid IN (SELECT value FROM json_each(?))
  `).all(JSON.stringify(receiptIds)) as Array<{ uuid: string }>).map(({ uuid }) => uuid);
  c.header('Cache-Control', 'no-store');
  return c.json({ tracks, artists, playlists, devices, countedReceiptIds, laptopConnected });
});

// Hash-First Dedup Check (0 bytes uploaded for files already stored locally or in S3)
app.post('/api/library/check-hashes', async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as { hashes?: unknown };
  if (!Array.isArray(body.hashes)) {
    return c.json({ ok: false, error: 'hashes array required' }, 400);
  }
  const cleanHashes = Array.from(
    new Set(
      body.hashes
        .filter((h): h is string => typeof h === 'string' && h.trim().length >= 8)
        .map((h) => h.trim().toLowerCase())
    )
  ).slice(0, 5000);

  if (!cleanHashes.length) {
    return c.json({ ok: true, existing: {} });
  }

  const rows = db
    .prepare(`
      SELECT file_hash, id
      FROM tracks
      WHERE file_hash IN (SELECT value FROM json_each(?))
        AND (file_path IS NOT NULL OR storage_key IS NOT NULL)
    `)
    .all(JSON.stringify(cleanHashes)) as Array<{ file_hash: string; id: number }>;

  const existing: Record<string, number> = {};
  for (const r of rows) {
    if (r.file_hash) existing[r.file_hash] = r.id;
  }
  return c.json({ ok: true, existing });
});

// Laptop Local Inventory Sync (drives "On Laptop" badges across all devices)
app.post('/api/devices/local-inventory', async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as {
    device?: { id?: string; nickname?: string; platform?: string };
    hashes?: Array<string | { hash?: string; path?: string }>;
  };
  const deviceId = body.device?.id?.trim();
  if (!deviceId || !Array.isArray(body.hashes)) {
    return c.json({ ok: false, error: 'device.id and hashes array required' }, 400);
  }
  ensureDevice(deviceId, body.device?.nickname || 'Laptop', body.device?.platform || 'Linux Laptop');

  const entries: Array<{ hash: string; localPath: string | null }> = [];
  const seen = new Set<string>();
  for (const item of body.hashes) {
    const rawHash = typeof item === 'string' ? item : item?.hash;
    if (typeof rawHash !== 'string') continue;
    const h = rawHash.trim().toLowerCase();
    if (!h || seen.has(h)) continue;
    seen.add(h);
    entries.push({
      hash: h,
      localPath: typeof item === 'object' && item?.path ? String(item.path).slice(0, 300) : null
    });
  }

  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare('DELETE FROM device_local_tracks WHERE device_id = ?').run(deviceId);
    const ins = db.prepare(`
      INSERT INTO device_local_tracks (device_id, file_hash, local_path, updated_at)
      VALUES (?, ?, ?, CURRENT_TIMESTAMP)
    `);
    for (const e of entries) {
      ins.run(deviceId, e.hash, e.localPath);
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }

  return c.json({ ok: true, count: entries.length });
});

// Remote "Save to Laptop" Pull Queue (downloads straight from ArvanCloud presigned URL -> 0 VPS egress!)
app.post('/api/tracks/:id/save-to-laptop', (c) => {
  const trackId = Number(c.req.param('id'));
  const track = db
    .prepare('SELECT id, file_path, storage_key FROM tracks WHERE id = ?')
    .get(trackId) as { id: number; file_path: string | null; storage_key: string | null } | undefined;
  if (!track || (!track.file_path && !track.storage_key)) {
    return c.json({ ok: false, error: 'Track is not available to download.' }, 404);
  }
  const existing = db
    .prepare("SELECT id, status FROM laptop_pull_queue WHERE track_id = ? AND status IN ('pending', 'downloading') LIMIT 1")
    .get(trackId) as { id: number; status: string } | undefined;
  if (existing) {
    return c.json({ ok: true, queued: true, id: existing.id, status: existing.status });
  }
  const res = db
    .prepare("INSERT INTO laptop_pull_queue (track_id, status) VALUES (?, 'pending')")
    .run(trackId);
  return c.json({ ok: true, queued: true, id: Number(res.lastInsertRowid), status: 'pending' });
});

app.get('/api/laptop/pull-queue', (c) => {
  const settings = loadSettings();
  const s3Ready = isS3Configured(settings);
  const rows = db
    .prepare(`
      SELECT
        lpq.id,
        lpq.track_id,
        t.title,
        a.name AS artist_name,
        t.file_hash,
        t.file_size,
        t.file_path,
        t.storage_provider,
        t.storage_key
      FROM laptop_pull_queue lpq
      JOIN tracks t ON t.id = lpq.track_id
      JOIN artists a ON a.id = t.artist_id
      WHERE lpq.status = 'pending'
      ORDER BY lpq.id ASC
      LIMIT 50
    `)
    .all() as Array<{
    id: number;
    track_id: number;
    title: string;
    artist_name: string;
    file_hash: string | null;
    file_size: number;
    file_path: string | null;
    storage_provider: string | null;
    storage_key: string | null;
  }>;

  const items = rows.map((r) => {
    const ext =
      path.extname(r.storage_key || r.file_path || '').toLowerCase() || '.mp3';
    const downloadUrl =
      s3Ready && r.storage_provider === 's3' && r.storage_key
        ? createPresignedGetUrl(settings, r.storage_key, 3600)
        : `/api/stream/${r.track_id}`;
    return {
      id: r.id,
      trackId: r.track_id,
      title: r.title,
      artist: r.artist_name,
      fileHash: r.file_hash,
      fileSize: r.file_size || 0,
      ext,
      downloadUrl
    };
  });

  c.header('Cache-Control', 'no-store');
  return c.json({ ok: true, items });
});

app.post('/api/laptop/pull-queue/:id/status', async (c) => {
  const id = Number(c.req.param('id'));
  const body = (await c.req.json().catch(() => ({}))) as {
    status?: 'downloading' | 'done' | 'failed';
    error?: string;
  };
  if (!body.status || !['downloading', 'done', 'failed'].includes(body.status)) {
    return c.json({ ok: false, error: 'Invalid status' }, 400);
  }
  db.prepare(`
    UPDATE laptop_pull_queue
    SET status = ?, error = ?, updated_at = CURRENT_TIMESTAMP
    WHERE id = ?
  `).run(body.status, body.error ? String(body.error).slice(0, 300) : null, id);
  return c.json({ ok: true });
});

app.post('/api/library/rescan', async (c) => {
  const result = await scanLibraryNow();
  return c.json({ ok: true, ...result });
});

const FAST_HASH_LIMIT = 2 * 1024 * 1024;

async function streamFileToDiskWithHash(
  file: File,
  destPath: string
): Promise<{ hash: string; size: number }> {
  const hash = crypto.createHash('sha256');
  let hashedBytes = 0;
  const out = fs.createWriteStream(destPath);
  let size = 0;
  const reader = file.stream().getReader();
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      if (hashedBytes < FAST_HASH_LIMIT) {
        const remaining = FAST_HASH_LIMIT - hashedBytes;
        const slice = value.byteLength <= remaining ? value : value.subarray(0, remaining);
        hash.update(slice);
        hashedBytes += slice.byteLength;
      }
      size += value.byteLength;
      if (!out.write(value)) {
        await new Promise<void>((resolve, reject) => {
          const onDrain = () => {
            out.off('error', onErr);
            resolve();
          };
          const onErr = (err: Error) => {
            out.off('drain', onDrain);
            reject(err);
          };
          out.once('drain', onDrain);
          out.once('error', onErr);
        });
      }
    }
    hash.update(String(size));
    await new Promise<void>((resolve, reject) => {
      out.end((err?: Error | null) => (err ? reject(err) : resolve()));
    });
    return { hash: hash.digest('hex'), size };
  } catch (err) {
    out.destroy();
    fs.rmSync(destPath, { force: true });
    throw err;
  } finally {
    reader.releaseLock();
  }
}

// Low-RAM Streaming Upload (single-pass SHA-256 -> ~64 KB RAM per file, auto-offloads to S3 if enabled)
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
  const useS3Staging = isS3Configured(settings) && settings.s3DeleteLocalAfterUpload;
  const uploadDir = useS3Staging ? STAGING_DIR : path.join(settings.musicDir, 'Uploads');
  fs.mkdirSync(uploadDir, { recursive: true });

  const indexedIds: number[] = [];
  for (const file of fileList) {
    const safeName = file.name.replace(/[<>:"/\\|?*\x00-\x1F]/g, '_').trim();
    if (!isAudioFile(safeName)) continue;

    const tmpPath = path.join(uploadDir, `.upload-${crypto.randomUUID()}.part`);
    const { hash } = await streamFileToDiskWithHash(file, tmpPath);

    const existingByHash = db
      .prepare('SELECT id, file_path, storage_key FROM tracks WHERE file_hash = ? LIMIT 1')
      .get(hash) as { id: number; file_path: string | null; storage_key: string | null } | undefined;

    if (
      existingByHash &&
      (existingByHash.storage_key || (existingByHash.file_path && fs.existsSync(existingByHash.file_path)))
    ) {
      fs.rmSync(tmpPath, { force: true });
      indexedIds.push(existingByHash.id);
      continue;
    }

    const dest = resolveUniqueFilePath(uploadDir, safeName);
    try {
      fs.renameSync(tmpPath, dest);
      const id = await indexAudioFile(dest, 'upload', { allowS3Offload: isS3Configured(settings) });
      if (id) indexedIds.push(id);
    } catch (err) {
      fs.rmSync(tmpPath, { force: true });
      throw err;
    }
  }

  return c.json({ ok: true, uploaded: indexedIds.length, trackIds: indexedIds });
});

// Tag Editor (fix messy Telegram tags right inside the UI)
app.patch('/api/tracks/:id', async (c) => {
  const trackId = Number(c.req.param('id'));
  const body = (await c.req.json()) as {
    title?: string;
    artistName?: string;
    artistNames?: string[];
    albumArtist?: string | null;
    albumArtistNames?: string[] | null;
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
  const nextAlbum = body.album !== undefined ? body.album?.trim() || null : existing.album;
  const nextGenre = body.genre !== undefined ? body.genre?.trim() || null : existing.genre;
  const nextYear =
    body.releaseYear !== undefined ? (body.releaseYear ? Number(body.releaseYear) : null) : existing.release_year;

  let nextArtistId = existing.artist_id;
  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare(`
      UPDATE tracks
      SET title = ?, normalized_title = ?, album = ?, genre = ?, release_year = ?
      WHERE id = ?
    `).run(nextTitle, normalizeKey(nextTitle) || nextTitle.toLowerCase(), nextAlbum, nextGenre, nextYear, trackId);

    if (Array.isArray(body.artistNames) && body.artistNames.some((n) => n?.trim())) {
      const ids = resolveArtistIds(body.artistNames.filter((n) => n?.trim()), false);
      setTrackArtists(trackId, ids);
      nextArtistId = ids[0];
    } else if (body.artistName?.trim()) {
      const ids = resolveArtistIds(body.artistName.trim(), true);
      setTrackArtists(trackId, ids);
      nextArtistId = ids[0];
    }

    if (body.albumArtistNames !== undefined) {
      const cleaned = Array.isArray(body.albumArtistNames)
        ? body.albumArtistNames.map((n) => n?.trim()).filter((n): n is string => Boolean(n))
        : [];
      setTrackAlbumArtists(trackId, cleaned.length ? resolveArtistIds(cleaned, false) : []);
    } else if (body.albumArtist !== undefined) {
      const trimmed = body.albumArtist?.trim() || '';
      setTrackAlbumArtists(trackId, trimmed ? resolveArtistIds(trimmed, true) : []);
    }

    cleanupOrphanArtists();
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }

  return c.json({ ok: true, artistId: nextArtistId });
});

// Bulk Edit Album (change album name, album artist(s), year, and optionally track artists)
app.patch('/api/albums', async (c) => {
  const body = (await c.req.json()) as {
    trackIds?: number[];
    album?: string;
    albumArtistNames?: string[];
    albumArtist?: string;
    releaseYear?: number | null;
    updateTrackArtists?: boolean;
  };

  if (!Array.isArray(body.trackIds) || !body.trackIds.length) {
    return c.json({ ok: false, error: 'trackIds array required' }, 400);
  }
  const uniqueIds = Array.from(
    new Set(body.trackIds.filter((id) => Number.isInteger(id) && id > 0))
  );
  if (!uniqueIds.length) {
    return c.json({ ok: false, error: 'No valid trackIds provided' }, 400);
  }

  let albumArtistIds: number[] | null = null;
  if (Array.isArray(body.albumArtistNames)) {
    const cleaned = body.albumArtistNames.map((n) => n?.trim()).filter((n): n is string => Boolean(n));
    if (cleaned.length) {
      albumArtistIds = resolveArtistIds(cleaned, false);
    } else {
      return c.json({ ok: false, error: 'At least one album artist is required.' }, 400);
    }
  } else if (typeof body.albumArtist === 'string') {
    const trimmed = body.albumArtist.trim();
    if (trimmed) {
      albumArtistIds = resolveArtistIds(trimmed, true);
    } else {
      return c.json({ ok: false, error: 'At least one album artist is required.' }, 400);
    }
  }

  const nextAlbum = body.album !== undefined ? body.album.trim() || null : undefined;
  const nextYear =
    body.releaseYear !== undefined
      ? (body.releaseYear ? Number(body.releaseYear) : null)
      : undefined;

  let updated = 0;
  db.exec('BEGIN IMMEDIATE');
  try {
    const checkTrack = db.prepare('SELECT id FROM tracks WHERE id = ?');
    for (const tid of uniqueIds) {
      if (!checkTrack.get(tid)) continue;
      if (nextAlbum !== undefined && nextYear !== undefined) {
        db.prepare('UPDATE tracks SET album = ?, release_year = ? WHERE id = ?').run(
          nextAlbum,
          nextYear,
          tid
        );
      } else if (nextAlbum !== undefined) {
        db.prepare('UPDATE tracks SET album = ? WHERE id = ?').run(nextAlbum, tid);
      } else if (nextYear !== undefined) {
        db.prepare('UPDATE tracks SET release_year = ? WHERE id = ?').run(nextYear, tid);
      }

      if (albumArtistIds) {
        setTrackAlbumArtists(tid, albumArtistIds);
        if (body.updateTrackArtists === true) {
          setTrackArtists(tid, albumArtistIds);
        }
      }
      updated++;
    }
    cleanupOrphanArtists();
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }

  return c.json({ ok: true, updated });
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
  refreshTrackAlbumArtistCache();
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

  // Fallback to one of the artist's own (or collab) track covers
  const trackCover = db
    .prepare(`
      SELECT t.cover_path
      FROM tracks t
      LEFT JOIN track_artists ta ON ta.track_id = t.id
      WHERE (t.artist_id = ? OR ta.artist_id = ?) AND t.cover_path IS NOT NULL
      LIMIT 1
    `)
    .get(artistId, artistId) as { cover_path: string } | undefined;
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

app.delete('/api/tracks/:id', async (c) => {
  const trackId = Number(c.req.param('id'));
  const deleteFile = c.req.query('deleteFile') === '1';
  const existing = db
    .prepare('SELECT id, file_path, storage_key FROM tracks WHERE id = ?')
    .get(trackId) as { id: number; file_path: string | null; storage_key: string | null } | undefined;
  if (!existing) return c.json({ ok: false, error: 'Track not found' }, 404);

  const { c: sessionCount } = db
    .prepare('SELECT COUNT(*) AS c FROM play_sessions WHERE track_id = ?')
    .get(trackId) as { c: number };
  const preserveHistory = sessionCount > 0 && (existing.file_path !== null || existing.storage_key !== null);

  db.exec('BEGIN IMMEDIATE');
  try {
    if (preserveHistory) {
      db.prepare('DELETE FROM playlist_tracks WHERE track_id = ?').run(trackId);
      db.prepare(
        "UPDATE tracks SET file_path = NULL, storage_key = NULL, storage_provider = 'local', storage_mime = NULL, file_size = 0, is_liked = 0, liked_at = NULL WHERE id = ?"
      ).run(trackId);
    } else {
      db.prepare('DELETE FROM tracks WHERE id = ?').run(trackId);
      cleanupOrphanArtists();
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }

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
  if (deleteFile && existing.storage_key) {
    const s3Removed = await deleteS3ObjectIfUnreferenced(existing.storage_key);
    if (s3Removed) deletedFile = true;
  }
  return c.json({ ok: true, deletedFile, preservedHistory: preserveHistory });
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
app.get('/api/duplicates', async (c) => {
  await pruneMissingFilesAsync();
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
        t.storage_key,
        COALESCE(SUM(ps.counted_as_play), 0) AS play_count
      FROM tracks t
      JOIN artists a ON a.id = t.artist_id
      LEFT JOIN play_sessions ps ON ps.track_id = t.id
      WHERE (t.file_path IS NOT NULL OR t.storage_key IS NOT NULL)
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
    file_path: string | null;
    storage_key: string | null;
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
        file_name: t.file_path
          ? path.basename(t.file_path)
          : t.storage_key
            ? `s3://${t.storage_key}`
            : 'audio',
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
    .prepare('SELECT id, file_path, storage_key, cover_path, lyrics_plain, lyrics_synced, lyrics_source FROM tracks WHERE id = ?')
    .get(keepTrackId) as
    | {
        id: number;
        file_path: string | null;
        storage_key: string | null;
        cover_path: string | null;
        lyrics_plain: string | null;
        lyrics_synced: string | null;
        lyrics_source: string | null;
      }
    | undefined;
  if (!keepRow) return c.json({ ok: false, error: 'Selected track to keep was not found' }, 404);

  const uniqueDeletes = Array.from(new Set(deleteTrackIds.filter((id) => id !== keepTrackId)));
  const filesToUnlink: string[] = [];
  const s3KeysToDelete: string[] = [];

  db.exec('BEGIN IMMEDIATE');
  try {
    for (const delId of uniqueDeletes) {
      const delRow = db
        .prepare('SELECT id, file_path, storage_key, cover_path, lyrics_plain, lyrics_synced, lyrics_source FROM tracks WHERE id = ?')
        .get(delId) as
        | {
            id: number;
            file_path: string | null;
            storage_key: string | null;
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
      if (delRow.storage_key && delRow.storage_key !== keepRow.storage_key) {
        s3KeysToDelete.push(delRow.storage_key);
      }

      db.prepare('DELETE FROM tracks WHERE id = ?').run(delId);
    }

    cleanupOrphanArtists();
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
  for (const key of s3KeysToDelete) {
    if (await deleteS3ObjectIfUnreferenced(key)) {
      deletedFiles++;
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
    db.prepare(`
      INSERT OR IGNORE INTO track_artists (track_id, artist_id, position)
      SELECT track_id, ?, position FROM track_artists WHERE artist_id = ?
    `).run(targetArtistId, sourceArtistId);
    db.prepare('DELETE FROM track_artists WHERE artist_id = ?').run(sourceArtistId);

    db.prepare(`
      INSERT OR IGNORE INTO track_album_artists (track_id, artist_id, position)
      SELECT track_id, ?, position FROM track_album_artists WHERE artist_id = ?
    `).run(targetArtistId, sourceArtistId);
    db.prepare('DELETE FROM track_album_artists WHERE artist_id = ?').run(sourceArtistId);

    db.prepare('UPDATE artists SET aliases_json = ? WHERE id = ?').run(
      JSON.stringify(Array.from(mergedAliases)),
      targetArtistId
    );
    db.prepare('DELETE FROM artists WHERE id = ?').run(sourceArtistId);
    refreshTrackAlbumArtistCache();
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

function serveLocalAudioRange(filePath: string, range: string | undefined, mimeOverride?: string): Response {
  const stat = fs.statSync(filePath);
  const total = stat.size;
  const ext = path.extname(filePath).toLowerCase();
  const mime = mimeOverride || MIME_BY_EXT[ext] || 'audio/mpeg';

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
    const stream = fs.createReadStream(filePath, { start, end });
    return new Response(Readable.toWeb(stream) as ReadableStream, {
      status: 206,
      headers: {
        'Content-Range': `bytes ${start}-${end}/${total}`,
        'Accept-Ranges': 'bytes',
        'Content-Length': String(chunkSize),
        'Content-Type': mime,
        'Access-Control-Expose-Headers': 'Content-Range, Content-Length, Accept-Ranges'
      }
    });
  }

  const stream = fs.createReadStream(filePath);
  return new Response(Readable.toWeb(stream) as ReadableStream, {
    status: 200,
    headers: {
      'Accept-Ranges': 'bytes',
      'Content-Length': String(total),
      'Content-Type': mime,
      'Access-Control-Expose-Headers': 'Content-Range, Content-Length, Accept-Ranges'
    }
  });
}

// RFC 7233 Byte-Range Audio Streaming (Local Disk + S3 Redirect or VPS Proxy w/ LRU Cache)
app.get('/api/stream/:id', async (c) => {
  const trackId = Number(c.req.param('id'));
  const row = db
    .prepare('SELECT file_path, storage_provider, storage_key, storage_mime, file_size FROM tracks WHERE id = ?')
    .get(trackId) as
    | {
        file_path: string | null;
        storage_provider: string | null;
        storage_key: string | null;
        storage_mime: string | null;
        file_size: number;
      }
    | undefined;

  if (!row) {
    return c.json({ ok: false, error: 'Track not found' }, 404);
  }

  const range = c.req.header('range');

  // 1. Local file on disk
  if (row.file_path && fs.existsSync(row.file_path)) {
    return serveLocalAudioRange(row.file_path, range, row.storage_mime || undefined);
  }

  // 2. S3-backed track (ArvanCloud / Parspack / R2 / generic S3)
  if (row.storage_provider === 's3' && row.storage_key) {
    const settings = loadSettings();
    if (!isS3Configured(settings)) {
      return c.json({ ok: false, error: 'S3 storage is not configured for this track.' }, 503);
    }

    const useProxy = settings.s3StreamMode === 'proxy' || c.req.query('proxy') === '1';

    if (!useProxy) {
      const signedUrl = createPresignedGetUrl(settings, row.storage_key, 3600);
      return new Response(null, {
        status: 302,
        headers: {
          Location: signedUrl,
          'Cache-Control': 'private, no-store'
        }
      });
    }

    // Proxy mode: check bounded local LRU cache first
    const cachedPath = getCachedAudioPath(row.storage_key);
    if (cachedPath) {
      return serveLocalAudioRange(cachedPath, range, row.storage_mime || undefined);
    }

    try {
      const s3Res = await s3GetObjectResponse(row.storage_key, range);
      if (!s3Res.ok && s3Res.status !== 206) {
        return c.json({ ok: false, error: `S3 stream failed (${s3Res.status})` }, 502);
      }
      const headers = new Headers();
      headers.set('Accept-Ranges', 'bytes');
      headers.set(
        'Content-Type',
        s3Res.headers.get('content-type') || row.storage_mime || 'audio/mpeg'
      );
      const cl = s3Res.headers.get('content-length');
      if (cl) headers.set('Content-Length', cl);
      const cr = s3Res.headers.get('content-range');
      if (cr) headers.set('Content-Range', cr);
      headers.set('Access-Control-Expose-Headers', 'Content-Range, Content-Length, Accept-Ranges');

      // Warm bounded local LRU cache in the background for instant replay & seeking
      void warmStreamCacheInBackground(row.storage_key);

      return new Response(s3Res.body, {
        status: s3Res.status,
        headers
      });
    } catch (err) {
      return c.json({ ok: false, error: `S3 proxy error: ${(err as Error).message}` }, 502);
    }
  }

  return c.json({ ok: false, error: 'Audio file not available' }, 404);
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

  const canonicalDeviceId = ensureDevice(body.device.id, body.device.nickname, body.device.platform);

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
      const { id } = findTrack.get(s.uuid, canonicalDeviceId, s.trackId) as { id: number | null };
      if (id === null) {
        missingReceiptIds.push(s.uuid);
        continue;
      }
      const secs = s.activeSeconds;
      const counted = secs >= 30 ? 1 : 0; // Spotify 30-second play rule
      upsert.run(
        s.uuid,
        id,
        canonicalDeviceId,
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

app.post('/api/devices/deduplicate', (c) => {
  const merged = mergeDuplicatePwaDevices();
  return c.json({ ok: true, merged });
});

app.delete('/api/devices/:id', (c) => {
  const devId = decodeURIComponent(c.req.param('id'));
  const { c: sessionCount } = db
    .prepare('SELECT COUNT(*) AS c FROM play_sessions WHERE device_id = ?')
    .get(devId) as { c: number };
  if (sessionCount > 0) {
    return c.json(
      { ok: false, error: `Device has ${sessionCount} listening session(s). Use Clean Duplicates to merge instead.` },
      400
    );
  }
  db.prepare('DELETE FROM device_local_tracks WHERE device_id = ?').run(devId);
  db.prepare('DELETE FROM devices WHERE id = ?').run(devId);
  return c.json({ ok: true });
});

// Delete all listening sessions for a specific playerApp (clean up non-music apps)
app.delete('/api/sessions/by-app', (c) => {
  const playerApp = (c.req.query('playerApp') || '').trim();
  if (!playerApp) return c.json({ ok: false, error: 'playerApp query param required' }, 400);
  let deleted = 0;
  let removedTracks = 0;
  let removedArtists = 0;
  db.exec('BEGIN IMMEDIATE');
  try {
    const res = db.prepare('DELETE FROM play_sessions WHERE player_app = ?').run(playerApp);
    deleted = Number(res.changes || 0);
    const trRes = db.prepare(`
      DELETE FROM tracks
      WHERE source_origin = 'mpris'
        AND file_path IS NULL
        AND storage_key IS NULL
        AND id NOT IN (SELECT DISTINCT track_id FROM play_sessions)
    `).run();
    removedTracks = Number(trRes.changes || 0);
    removedArtists = cleanupOrphanArtists();
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
  return c.json({ ok: true, deleted, removedTracks, removedArtists });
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

// MPRIS live config & observed players registry
const seenMprisPlayers = new Map<string, { key: string; label: string; lastSeenAt: number }>();

app.get('/api/mpris/config', (c) => {
  const settings = loadSettings();
  c.header('Cache-Control', 'no-store');
  return c.json({
    allowedPlayers: settings.mprisAllowedPlayers,
    ignoreUnknownArtist: settings.mprisIgnoreUnknownArtist,
    ignoreVideoFiles: settings.mprisIgnoreVideoFiles,
    knownPlayers: KNOWN_MPRIS_PLAYERS,
    seenPlayers: Array.from(seenMprisPlayers.values()).sort((a, b) => a.label.localeCompare(b.label))
  });
});

app.post('/api/mpris/seen', async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as {
    players?: Array<{ key: string; label: string }>;
  };
  const now = Date.now();
  if (Array.isArray(body.players)) {
    for (const p of body.players) {
      if (!p?.key) continue;
      const key = normalizePlayerKey(p.key);
      if (key === 'mpris-anonymous' || key === 'unknown') continue;
      seenMprisPlayers.set(key, { key, label: p.label || key, lastSeenAt: now });
    }
  }
  return c.json({ ok: true });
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

  const settings = loadSettings();
  const filter = shouldTrackMprisPlayback({
    playerRaw: body.playerApp,
    artist: body.artist || '',
    title: body.title,
    fileUrl: body.fileUrl,
    config: {
      allowedPlayers: settings.mprisAllowedPlayers,
      ignoreUnknownArtist: settings.mprisIgnoreUnknownArtist,
      ignoreVideoFiles: settings.mprisIgnoreVideoFiles
    }
  });
  if (!filter.allowed) {
    liveNowPlaying.delete(key);
    return c.json({ ok: true, ignored: true, reason: filter.reason });
  }

  const trackId = matchOrCreateMprisTrack(
    body.artist || 'Unknown Artist',
    body.title,
    body.durationSec || 0,
    body.fileUrl
  );
  const row = db
    .prepare(`
      SELECT t.id, t.title, a.name AS artist_name, t.cover_path, t.file_path, t.storage_key
      FROM tracks t
      JOIN artists a ON a.id = t.artist_id
      WHERE t.id = ?
    `)
    .get(trackId) as
    | { id: number; title: string; artist_name: string; cover_path: string | null; file_path: string | null; storage_key: string | null }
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
    playable: Boolean(row?.file_path || row?.storage_key),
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

  const s = body.session;
  const settings = loadSettings();
  const filter = shouldTrackMprisPlayback({
    playerRaw: s.playerApp || '',
    artist: s.artist || '',
    title: s.title || '',
    fileUrl: s.fileUrl,
    config: {
      allowedPlayers: settings.mprisAllowedPlayers,
      ignoreUnknownArtist: settings.mprisIgnoreUnknownArtist,
      ignoreVideoFiles: settings.mprisIgnoreVideoFiles
    }
  });
  if (!filter.allowed) {
    return c.json({ ok: true, ignored: true, reason: filter.reason });
  }

  ensureDevice(body.device.id, body.device.nickname, body.device.platform || 'Linux');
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

// Cross-Device Storage Reporting & Overview
app.post('/api/devices/storage', async (c) => {
  const body = (await c.req.json()) as {
    device?: { id: string; nickname: string; platform: string };
    storage?: {
      audioCount: number;
      audioBytes: number;
      coverBytes: number;
      lyricsCount: number;
    };
  };
  if (!body.device?.id || !body.storage) {
    return c.json({ ok: false, error: 'device and storage required' }, 400);
  }
  updateDeviceStorage(
    body.device.id,
    body.device.nickname || 'My Device',
    body.device.platform || 'Web',
    body.storage
  );
  return c.json({ ok: true });
});

app.get('/api/storage/overview', (c) => {
  const settings = loadSettings();
  const rows = db
    .prepare(
      'SELECT file_path, storage_provider, storage_key, file_size, audio_quality FROM tracks WHERE (file_path IS NOT NULL OR storage_key IS NOT NULL)'
    )
    .all() as Array<{
    file_path: string | null;
    storage_provider: string | null;
    storage_key: string | null;
    file_size: number;
    audio_quality: string | null;
  }>;

  let totalAudioBytes = 0;
  let localCount = 0;
  let localAudioBytes = 0;
  let s3Count = 0;
  let s3AudioBytes = 0;
  const formatMap = new Map<string, { quality: string; count: number; bytes: number }>();
  for (const r of rows) {
    let sz = r.file_size || 0;
    const hasLocal = Boolean(r.file_path && fs.existsSync(r.file_path));
    if (hasLocal && r.file_path) {
      try {
        sz = fs.statSync(r.file_path).size;
      } catch {
        // keep db file_size fallback
      }
    }
    if (r.storage_provider === 's3' && r.storage_key) {
      s3Count++;
      s3AudioBytes += sz;
    } else if (hasLocal || r.file_path) {
      localCount++;
      localAudioBytes += sz;
    }
    totalAudioBytes += sz;
    const extHint = r.file_path
      ? path.extname(r.file_path)
      : r.storage_key
        ? path.extname(r.storage_key)
        : '';
    const q = (r.audio_quality || '').trim() || extHint.replace('.', '').toUpperCase() || 'AUDIO';
    const cur = formatMap.get(q) || { quality: q, count: 0, bytes: 0 };
    cur.count++;
    cur.bytes += sz;
    formatMap.set(q, cur);
  }

  let coverCount = 0;
  let coverBytes = 0;
  try {
    if (fs.existsSync(COVERS_DIR)) {
      for (const f of fs.readdirSync(COVERS_DIR)) {
        try {
          const st = fs.statSync(path.join(COVERS_DIR, f));
          if (st.isFile()) {
            coverCount++;
            coverBytes += st.size;
          }
        } catch {
          // ignore
        }
      }
    }
  } catch {
    // ignore
  }

  let dbBytes = 0;
  for (const candidate of [DB_PATH, `${DB_PATH}-wal`, `${DB_PATH}-shm`]) {
    try {
      if (fs.existsSync(candidate)) dbBytes += fs.statSync(candidate).size;
    } catch {
      // ignore
    }
  }

  const cacheStats = getStreamCacheStats();
  const formats = Array.from(formatMap.values()).sort((a, b) => b.bytes - a.bytes);
  const devices = db
    .prepare(`
      SELECT
        id, nickname, platform, last_synced_at,
        offline_track_count, offline_audio_bytes, offline_cover_bytes, offline_lyrics_count, storage_reported_at
      FROM devices
      ORDER BY storage_reported_at DESC, last_synced_at DESC
    `)
    .all();

  c.header('Cache-Control', 'no-store');
  return c.json({
    ok: true,
    server: {
      hostname: os.hostname(),
      musicDir: settings.musicDir,
      playableCount: rows.length,
      totalAudioBytes,
      localCount,
      localAudioBytes,
      s3Count,
      s3AudioBytes,
      proxyCacheCount: cacheStats.count,
      proxyCacheBytes: cacheStats.bytes,
      s3Enabled: isS3Configured(settings),
      s3Bucket: settings.s3Bucket || '',
      s3Endpoint: settings.s3Endpoint || '',
      s3StreamMode: settings.s3StreamMode || 'redirect',
      s3LastBackupAt: settings.s3LastBackupAt || '',
      coverCount,
      coverBytes,
      dbBytes,
      totalVaultBytes: totalAudioBytes + coverBytes + dbBytes,
      formats
    },
    devices
  });
});

// S3 Cloud Object Storage Management Endpoints
function resolveS3Override(body: Record<string, unknown> | undefined) {
  if (!body) return undefined;
  const current = loadSettings();
  const rawSecret = typeof body.s3SecretAccessKey === 'string' ? body.s3SecretAccessKey : undefined;
  return {
    s3Endpoint: typeof body.s3Endpoint === 'string' ? body.s3Endpoint : current.s3Endpoint,
    s3Region: typeof body.s3Region === 'string' ? body.s3Region : current.s3Region,
    s3Bucket: typeof body.s3Bucket === 'string' ? body.s3Bucket : current.s3Bucket,
    s3AccessKeyId: typeof body.s3AccessKeyId === 'string' ? body.s3AccessKeyId : current.s3AccessKeyId,
    s3SecretAccessKey:
      rawSecret && rawSecret !== MASKED_TOKEN ? rawSecret : current.s3SecretAccessKey,
    s3ForcePathStyle:
      typeof body.s3ForcePathStyle === 'boolean' ? body.s3ForcePathStyle : current.s3ForcePathStyle
  };
}

app.post('/api/storage/s3/test', async (c) => {
  const body = (await c.req.json().catch(() => undefined)) as Record<string, unknown> | undefined;
  const result = await testS3Connection(resolveS3Override(body));
  return c.json(result, result.ok ? 200 : 400);
});

app.post('/api/storage/s3/cors', async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
  const reqOrigin = c.req.header('origin');
  const origins: string[] = [];
  if (reqOrigin) origins.push(reqOrigin);
  if (Array.isArray(body.origins)) {
    for (const o of body.origins) {
      if (typeof o === 'string' && o.trim()) origins.push(o.trim());
    }
  }
  if (!origins.length) origins.push('*');
  const res = await configureS3Cors(origins, resolveS3Override(body));
  return c.json({ ...res, origins }, res.ok ? 200 : 400);
});

app.post('/api/storage/s3/migrate', async (c) => {
  try {
    const body = (await c.req.json().catch(() => ({}))) as { deleteLocal?: boolean };
    const status = startLocalToS3Migration({ deleteLocal: body.deleteLocal ?? true });
    return c.json({ ok: true, status });
  } catch (err) {
    return c.json({ ok: false, error: (err as Error).message }, 400);
  }
});

app.get('/api/storage/s3/migrate/status', (c) => {
  c.header('Cache-Control', 'no-store');
  return c.json({ ok: true, status: getMigrationStatus() });
});

app.post('/api/storage/s3/migrate/stop', (c) => {
  return c.json({ ok: true, status: stopLocalToS3Migration() });
});

app.post('/api/storage/s3/backup', async (c) => {
  try {
    const result = await runS3VaultBackup();
    return c.json(result);
  } catch (err) {
    return c.json({ ok: false, error: (err as Error).message }, 400);
  }
});

app.get('/api/storage/s3/backups', async (c) => {
  try {
    const backups = await listS3Backups();
    return c.json({ ok: true, backups });
  } catch (err) {
    return c.json({ ok: false, error: (err as Error).message, backups: [] }, 400);
  }
});

app.post('/api/storage/s3/cache/clear', (c) => {
  const result = clearStreamCache();
  return c.json({ ok: true, ...result });
});

// Settings & Proxy-Aware Telegram Bot Hot-Reload
const MASKED_TOKEN = '••••••••';

function maskSettings(settings: ReturnType<typeof loadSettings>) {
  const { authPasswordHash: _pw, authSessionSecret: _sec, authApiToken: _tok, ...rest } = settings;
  return {
    ...rest,
    telegramBotToken: settings.telegramBotToken ? MASKED_TOKEN : '',
    s3SecretAccessKey: settings.s3SecretAccessKey ? MASKED_TOKEN : ''
  };
}

app.get('/api/settings', (c) => {
  const settings = loadSettings();
  return c.json({
    settings: maskSettings(settings),
    telegramBotTokenSet: Boolean(settings.telegramBotToken),
    s3SecretAccessKeySet: Boolean(settings.s3SecretAccessKey),
    watchedDirs: getWatchedDirectories(),
    telegram: getTelegramStatus(),
    httpsReady: hasHttpsCerts(),
    lanIps: getLanAddresses()
  });
});

app.put('/api/settings', async (c) => {
  const body = (await c.req.json()) as Record<string, unknown>;
  if (body.musicDir !== undefined) {
    if (typeof body.musicDir !== 'string') {
      return c.json({ ok: false, error: 'Invalid music folder path.' }, 400);
    }
    const normalizedDir = path.resolve(body.musicDir.trim());
    if (!path.isAbsolute(body.musicDir.trim()) || normalizedDir === '/') {
      return c.json(
        { ok: false, error: 'Music folder must be a valid absolute path and cannot be "/".' },
        400
      );
    }
    body.musicDir = normalizedDir;
  }
  if (body.mprisAllowedPlayers !== undefined) {
    if (!Array.isArray(body.mprisAllowedPlayers)) {
      return c.json({ ok: false, error: 'mprisAllowedPlayers must be an array.' }, 400);
    }
    body.mprisAllowedPlayers = Array.from(
      new Set(
        body.mprisAllowedPlayers
          .filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
          .map((x) => normalizePlayerKey(x))
      )
    );
  }
  if (body.s3StreamMode !== undefined && body.s3StreamMode !== 'redirect' && body.s3StreamMode !== 'proxy') {
    return c.json({ ok: false, error: 's3StreamMode must be "redirect" or "proxy".' }, 400);
  }
  if (body.s3ProxyCacheMaxMb !== undefined) {
    const n = Number(body.s3ProxyCacheMaxMb);
    if (!Number.isFinite(n) || n < 0 || n > 51200) {
      return c.json({ ok: false, error: 's3ProxyCacheMaxMb must be between 0 and 51200.' }, 400);
    }
    body.s3ProxyCacheMaxMb = Math.round(n);
  }
  if (body.telegramBotToken === MASKED_TOKEN) {
    delete body.telegramBotToken;
  }
  if (body.s3SecretAccessKey === MASKED_TOKEN) {
    delete body.s3SecretAccessKey;
  }
  // Auth secrets are managed exclusively through /api/auth/config
  delete body.authEnabled;
  delete body.authPasswordHash;
  delete body.authSessionSecret;
  delete body.authApiToken;

  const updated = saveSettings(body);
  await startLibraryWatcher();
  restartTelegramBot();
  return c.json({
    ok: true,
    settings: maskSettings(updated),
    telegramBotTokenSet: Boolean(updated.telegramBotToken),
    s3SecretAccessKeySet: Boolean(updated.s3SecretAccessKey),
    telegram: getTelegramStatus()
  });
});

// Telegram Music Hub (TDLib + MTProto Fake-TLS Proxy + Bot Search + Vault Sync)
app.get('/api/tg/status', (c) => {
  c.header('Cache-Control', 'no-store');
  return c.json(getTgClientStatus());
});

app.put('/api/tg/config', async (c) => {
  try {
    const body = (await c.req.json()) as Record<string, unknown>;
    const status = await updateTgClientConfig(body);
    return c.json({ ok: true, ...status });
  } catch (err) {
    return c.json({ ok: false, error: (err as Error).message }, 400);
  }
});

app.post('/api/tg/proxies/import', async (c) => {
  try {
    const body = (await c.req.json()) as {
      text?: string;
      replace?: boolean;
      activate?: boolean;
    };
    const res = await importProxies(body.text || '', {
      replace: Boolean(body.replace),
      activate: body.activate !== false
    });
    return c.json({ ok: true, ...res });
  } catch (err) {
    return c.json({ ok: false, error: (err as Error).message }, 400);
  }
});

app.put('/api/tg/proxies/:id', async (c) => {
  try {
    const body = (await c.req.json()) as { text?: string; activate?: boolean };
    const status = await updateProxy(c.req.param('id'), body.text || '', body.activate !== false);
    return c.json({ ok: true, ...status });
  } catch (err) {
    return c.json({ ok: false, error: (err as Error).message }, 400);
  }
});

app.post('/api/tg/proxies/clear-dead', async (c) => {
  const res = await clearDeadProxies();
  return c.json({ ok: true, ...res });
});

app.post('/api/tg/proxies/ping', async (c) => {
  try {
    const body = (await c.req.json().catch(() => ({}))) as { autoSelectFastest?: boolean };
    const res = await pingAllProxies(Boolean(body.autoSelectFastest));
    return c.json({ ok: true, ...res });
  } catch (err) {
    return c.json({ ok: false, error: (err as Error).message }, 400);
  }
});

app.post('/api/tg/proxies/:id/activate', async (c) => {
  try {
    await activateProxy(c.req.param('id'));
    return c.json({ ok: true, ...getTgClientStatus() });
  } catch (err) {
    return c.json({ ok: false, error: (err as Error).message }, 400);
  }
});

app.delete('/api/tg/proxies/:id', async (c) => {
  await deleteProxy(c.req.param('id'));
  return c.json({ ok: true, ...getTgClientStatus() });
});

app.post('/api/tg/auth/qr', async (c) => {
  try {
    await requestQrLogin();
    return c.json({ ok: true, ...getTgClientStatus() });
  } catch (err) {
    return c.json({ ok: false, error: (err as Error).message }, 400);
  }
});

app.post('/api/tg/auth/phone', async (c) => {
  try {
    const body = (await c.req.json()) as { phoneNumber?: string };
    if (!body.phoneNumber?.trim()) {
      return c.json({ ok: false, error: 'Phone number required.' }, 400);
    }
    await submitPhone(body.phoneNumber);
    return c.json({ ok: true, ...getTgClientStatus() });
  } catch (err) {
    return c.json({ ok: false, error: (err as Error).message }, 400);
  }
});

app.post('/api/tg/auth/code', async (c) => {
  try {
    const body = (await c.req.json()) as { code?: string };
    if (!body.code?.trim()) {
      return c.json({ ok: false, error: 'Login code required.' }, 400);
    }
    await submitCode(body.code);
    return c.json({ ok: true, ...getTgClientStatus() });
  } catch (err) {
    return c.json({ ok: false, error: (err as Error).message }, 400);
  }
});

app.post('/api/tg/auth/password', async (c) => {
  try {
    const body = (await c.req.json()) as { password?: string };
    if (!body.password) {
      return c.json({ ok: false, error: '2FA password required.' }, 400);
    }
    await submitPassword(body.password);
    return c.json({ ok: true, ...getTgClientStatus() });
  } catch (err) {
    return c.json({ ok: false, error: (err as Error).message }, 400);
  }
});

app.post('/api/tg/auth/logout', async (c) => {
  await logoutTgClient();
  return c.json({ ok: true, ...getTgClientStatus() });
});

app.get('/api/tg/bot/messages', async (c) => {
  try {
    const bot = c.req.query('bot') || '';
    const limit = Math.min(50, Math.max(5, Number(c.req.query('limit') || 25)));
    const data = await getBotMessages(bot, limit);
    return c.json({ ok: true, ...data });
  } catch (err) {
    return c.json({ ok: false, error: (err as Error).message }, 400);
  }
});

app.post('/api/tg/bot/search', async (c) => {
  try {
    const body = (await c.req.json()) as { bot?: string; query?: string };
    const data = await searchBot(body.bot || '', body.query || '');
    return c.json({ ok: true, ...data });
  } catch (err) {
    return c.json({ ok: false, error: (err as Error).message }, 400);
  }
});

app.post('/api/tg/bot/click', async (c) => {
  try {
    const body = (await c.req.json()) as {
      chatId?: number;
      messageId?: number;
      dataBase64?: string;
    };
    if (!body.chatId || !body.messageId || !body.dataBase64) {
      return c.json({ ok: false, error: 'chatId, messageId, and dataBase64 required.' }, 400);
    }
    const data = await clickBotButton(body.chatId, body.messageId, body.dataBase64);
    return c.json({ ok: true, ...data });
  } catch (err) {
    return c.json({ ok: false, error: (err as Error).message }, 400);
  }
});

app.post('/api/tg/download', async (c) => {
  try {
    const body = (await c.req.json()) as { chatId?: number; messageId?: number };
    if (!body.chatId || !body.messageId) {
      return c.json({ ok: false, error: 'chatId and messageId required.' }, 400);
    }
    const job = await queueMessageDownload(body.chatId, body.messageId);
    return c.json({ ok: true, job });
  } catch (err) {
    return c.json({ ok: false, error: (err as Error).message }, 400);
  }
});

app.get('/api/tg/chats', async (c) => {
  try {
    const chats = await listSyncableChats();
    return c.json({ ok: true, chats });
  } catch (err) {
    return c.json({ ok: false, error: (err as Error).message }, 400);
  }
});

app.get('/api/tg/sync/preview', async (c) => {
  try {
    const chatId = Number(c.req.query('chatId'));
    const limit = Math.min(300, Math.max(20, Number(c.req.query('limit') || 100)));
    if (!Number.isFinite(chatId)) {
      return c.json({ ok: false, error: 'chatId required.' }, 400);
    }
    const items = await previewChatAudio(chatId, limit);
    return c.json({ ok: true, items });
  } catch (err) {
    return c.json({ ok: false, error: (err as Error).message }, 400);
  }
});

app.post('/api/tg/sync/run', async (c) => {
  try {
    const body = (await c.req.json()) as { chatId?: number; limit?: number };
    if (!body.chatId) {
      return c.json({ ok: false, error: 'chatId required.' }, 400);
    }
    const limit = Math.min(300, Math.max(20, Number(body.limit || 100)));
    const progress = await syncChatAudio(body.chatId, limit);
    return c.json({ ok: true, progress });
  } catch (err) {
    return c.json({ ok: false, error: (err as Error).message }, 400);
  }
});

// Zero-Login Proxy Music Extractor, Search & Bulk Downloader (yt-dlp + ffmpeg)
app.get('/api/downloader/status', async (c) => {
  const [tools, detectedProxies] = await Promise.all([
    checkDownloaderTools(),
    detectLocalProxies()
  ]);
  c.header('Cache-Control', 'no-store');
  return c.json({
    ok: true,
    tools,
    detectedProxies,
    ...getDownloaderStatus()
  });
});

app.get('/api/downloader/export-names', (c) => {
  const lowQuality = c.req.query('lowQuality') === '1';
  const result = exportLibraryNames(lowQuality);
  return c.json({ ok: true, ...result });
});

app.post('/api/downloader/extract', async (c) => {
  try {
    const body = (await c.req.json()) as { content?: string; filename?: string };
    const items = extractAndAnnotateSongs(body.content || '', body.filename);
    return c.json({ ok: true, items, total: items.length });
  } catch (err) {
    return c.json({ ok: false, error: (err as Error).message }, 400);
  }
});

app.post('/api/downloader/search', async (c) => {
  try {
    const body = (await c.req.json()) as { query?: string; proxyUrl?: string };
    const results = await searchMusic(body.query || '', body.proxyUrl);
    return c.json({ ok: true, results });
  } catch (err) {
    return c.json({ ok: false, error: (err as Error).message }, 400);
  }
});

app.post('/api/downloader/download', async (c) => {
  try {
    const body = (await c.req.json()) as {
      url?: string;
      query?: string;
      title?: string;
      artist?: string;
      format?: 'mp3' | 'm4a';
      proxyUrl?: string;
    };
    if (!body.url?.trim() && !body.query?.trim()) {
      return c.json({ ok: false, error: 'URL or search query required.' }, 400);
    }
    const job = queueDirectDownload(body);
    return c.json({ ok: true, job });
  } catch (err) {
    return c.json({ ok: false, error: (err as Error).message }, 400);
  }
});

app.post('/api/downloader/bulk', async (c) => {
  try {
    const body = (await c.req.json()) as {
      queries?: string[];
      format?: 'mp3' | 'm4a';
      skipExisting?: boolean;
      proxyUrl?: string;
    };
    if (!Array.isArray(body.queries) || !body.queries.length) {
      return c.json({ ok: false, error: 'Provide at least one song name.' }, 400);
    }
    const progress = startBulkDownload({
      queries: body.queries,
      format: body.format,
      skipExisting: body.skipExisting,
      proxyUrl: body.proxyUrl
    });
    return c.json({ ok: true, progress });
  } catch (err) {
    return c.json({ ok: false, error: (err as Error).message }, 400);
  }
});

app.post('/api/downloader/bulk/stop', (c) => {
  const progress = stopBulkDownload();
  return c.json({ ok: true, progress });
});

app.post('/api/downloader/retry-failed', async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as { proxyUrl?: string };
  const res = retryFailedDownloads(body.proxyUrl);
  return c.json({ ok: true, ...res });
});

// Spotify Playlist -> Telegram Bot Handoff & Auto-Playlist Sync
app.post('/api/spotify/extract', async (c) => {
  try {
    const body = (await c.req.json()) as {
      url?: string;
      csv?: string;
      filename?: string;
      proxyUrl?: string;
    };
    let extracted;
    if (body.csv?.trim()) {
      extracted = parseSpotifyCsv(body.csv, body.filename);
    } else if (body.url?.trim()) {
      extracted = await fetchSpotifyPlaylistFromUrl(body.url, body.proxyUrl);
    } else {
      return c.json({ ok: false, error: 'Provide a Spotify playlist URL or Exportify CSV file.' }, 400);
    }
    const annotated = annotateSpotifyTracks(extracted);
    return c.json({ ok: true, ...annotated });
  } catch (err) {
    return c.json({ ok: false, error: (err as Error).message }, 400);
  }
});

app.post('/api/spotify/sync-playlist', async (c) => {
  try {
    const body = (await c.req.json()) as {
      name?: string;
      tracks?: Array<{ title?: string; artist?: string; query: string }>;
    };
    if (!Array.isArray(body.tracks) || !body.tracks.length) {
      return c.json({ ok: false, error: 'Track list required.' }, 400);
    }
    const res = syncSpotifyPlaylistToLibrary(body.name || 'Spotify Playlist', body.tracks);
    return c.json({ ok: true, ...res });
  } catch (err) {
    return c.json({ ok: false, error: (err as Error).message }, 400);
  }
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
  ensureAuthSecrets();
  const settings = loadSettings();
  await startLibraryWatcher();
  startS3BackupScheduler();
  try {
    const mig = await migrateExistingMultiArtistTracks();
    if (mig.migratedTracks > 0 || mig.cleanedArtists > 0) {
      console.log(
        `[PulseWrap] Migrated ${mig.migratedTracks} multi-artist/album tracks (cleaned ${mig.cleanedArtists} combined/orphan artists).`
      );
    }
  } catch (err) {
    console.warn('[PulseWrap] Multi-artist migration warning:', (err as Error).message);
  }
  restartTelegramBot();
  void initTgClientIfConfigured();

  const httpServer = serve({
    fetch: app.fetch,
    hostname: '::',
    port: settings.httpPort
  });
  httpServer.on('error', (err: NodeJS.ErrnoException) => {
    if (err.code === 'EADDRNOTAVAIL' || err.code === 'EAFNOSUPPORT') {
      serve({ fetch: app.fetch, hostname: '0.0.0.0', port: settings.httpPort });
    }
  });

  const lanIps = getLanAddresses();
  console.log(`[PulseWrap] HTTP server listening on http://127.0.0.1:${settings.httpPort}`);
  if (lanIps[0]) {
    console.log(`[PulseWrap] Local Wi-Fi Onboarding: http://${lanIps[0]}:${settings.httpPort}`);
  }

  if (hasHttpsCerts()) {
    ensureCertCoversCurrentIps();
    const httpsServer = createAdaptorServer({
      fetch: app.fetch,
      createServer: https.createServer,
      serverOptions: {
        cert: fs.readFileSync(path.join(CERTS_DIR, 'server.pem')),
        key: fs.readFileSync(path.join(CERTS_DIR, 'server-key.pem')),
        ecdhCurve: 'X25519:P-256'
      }
    }) as https.Server;
    httpsServer.on('error', (err: NodeJS.ErrnoException) => {
      if (err.code === 'EADDRNOTAVAIL' || err.code === 'EAFNOSUPPORT') {
        httpsServer.listen(settings.httpsPort, '0.0.0.0');
      }
    });
    httpsServer.listen(settings.httpsPort, '::', () => {
      console.log(
        `[PulseWrap] Local Wi-Fi HTTPS PWA ready on https://${lanIps[0] || '127.0.0.1'}:${settings.httpsPort}`
      );
    });
    setInterval(() => ensureCertCoversCurrentIps(httpsServer), 30_000).unref();
  } else {
    console.log('[PulseWrap] HTTPS certs not found yet — run `npm run setup:https` to enable iOS Offline PWA.');
  }
}

void bootstrap();
