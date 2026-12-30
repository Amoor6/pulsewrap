import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { parseFile } from 'music-metadata';
import { db } from './db.js';
import { COVERS_DIR, loadSettings } from './config.js';
import { proxyFetchBuffer, proxyFetchJson } from './net.js';
import { isS3Configured, offloadTrackToS3 } from './s3.js';

const AUDIO_MIME_BY_EXT: Record<string, string> = {
  '.mp3': 'audio/mpeg',
  '.flac': 'audio/flac',
  '.m4a': 'audio/mp4',
  '.aac': 'audio/aac',
  '.ogg': 'audio/ogg',
  '.opus': 'audio/opus',
  '.wav': 'audio/wav',
  '.webm': 'audio/webm'
};

export function normalizeKey(input: string): string {
  return input
    .toLowerCase()
    .normalize('NFKC')
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
    .replace(/\s+/g, ' ');
}

const JUNK_PATTERNS: RegExp[] = [
  /@[a-zA-Z0-9_]{3,}/g,
  /https?:\/\/\S+/gi,
  /t\.me\/\S+/gi,
  /www\.[a-z0-9.-]+\.[a-z]{2,}/gi,
  /\((?:official\s*(?:music\s*)?(?:video|audio|lyric\s*video)|lyrics?|hd|hq|audio|visualizer|320\s*kbps|128\s*kbps)\)/gi,
  /\[(?:official\s*(?:music\s*)?(?:video|audio|lyric\s*video)|lyrics?|hd|hq|320\s*kbps|128\s*kbps|flac)\]/gi,
  /\s+\(\d+\)$/, // duplicate download suffix e.g. "Song (2)"
];

export function cleanText(raw?: string | null): string {
  if (!raw) return '';
  let text = raw.replace(/_/g, ' ');
  for (const pat of JUNK_PATTERNS) {
    text = text.replace(pat, '');
  }
  return text.replace(/\s+/g, ' ').trim();
}

export function parseFilenameFallback(filePath: string): { artist: string; title: string } {
  const base = path.basename(filePath, path.extname(filePath));
  let cleaned = cleanText(base);
  // Strip leading track numbers like "01 - " or "20-" ONLY if followed by more words
  const trackNumMatch = cleaned.match(/^\d{1,3}\s*[-.]\s*(.+)$/);
  if (trackNumMatch && trackNumMatch[1].length > 2) {
    cleaned = trackNumMatch[1].trim();
  }
  const dashParts = cleaned.split(/\s+[-–—]\s+/);
  if (dashParts.length >= 2) {
    return {
      artist: cleanText(dashParts[0]) || 'Unknown Artist',
      title: cleanText(dashParts.slice(1).join(' - ')) || cleaned
    };
  }
  return {
    artist: 'Unknown Artist',
    title: cleaned || base
  };
}

export interface ArtistRef {
  id: number;
  name: string;
}

const PROTECTED_ARTIST_NAMES: string[] = [
  'Crosby, Stills, Nash & Young',
  'Bruce Springsteen & The E Street Band',
  'Frankie Valli & The Four Seasons',
  'Edward Sharpe & The Magnetic Zeros',
  'Smokey Robinson & The Miracles',
  'Tom Petty & The Heartbreakers',
  'Diana Ross & The Supremes',
  'Gladys Knight & The Pips',
  'Bob Marley & The Wailers',
  'Prince & The Revolution',
  'Martha & The Vandellas',
  'Nick Cave & The Bad Seeds',
  'Siouxsie & The Banshees',
  'Huey Lewis & The News',
  'Florence + The Machine',
  'Florence & The Machine',
  'Echo & The Bunnymen',
  'Daryl Hall & John Oates',
  'Sly & The Family Stone',
  'KC & The Sunshine Band',
  'Crosby, Stills & Nash',
  'Blood, Sweat & Tears',
  'Emerson, Lake & Palmer',
  'Peter, Paul and Mary',
  'Peter, Bjorn and John',
  'Earth, Wind & Fire',
  'Tyler, The Creator',
  'Simon & Garfunkel',
  'Hootie & The Blowfish',
  'Angus & Julia Stone',
  'Belle & Sebastian',
  'Above & Beyond',
  'Mumford & Sons',
  'Chase & Status',
  'Kool & The Gang',
  'Guns N\' Roses',
  'Hall & Oates',
  'Ike & Tina Turner',
  'Brooks & Dunn',
  'Of Mice & Men',
  'Tegan & Sara',
  'Sonny & Cher',
  'Iron & Wine',
  'She & Him',
  'AC/DC'
];

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function splitArtistNames(rawInput: string | string[]): string[] {
  const inputs = Array.isArray(rawInput) ? rawInput : [rawInput];
  const results: string[] = [];
  const seen = new Set<string>();

  const sortedProtected = [...PROTECTED_ARTIST_NAMES].sort((a, b) => b.length - a.length);

  for (const item of inputs) {
    if (!item || typeof item !== 'string') continue;
    let working = item;
    const tokenMap = new Map<string, string>();
    let tokenIdx = 0;

    for (const protectedName of sortedProtected) {
      const re = new RegExp(`(?<![\\p{L}\\p{N}])${escapeRegex(protectedName)}(?![\\p{L}\\p{N}])`, 'giu');
      working = working.replace(re, (match) => {
        const token = `__PWPROT${tokenIdx++}__`;
        tokenMap.set(token, protectedName || match);
        return token;
      });
    }

    const parts = working
      .split(/\s+(?:feat\.?|ft\.?|featuring)\s+|\s*;\s*|\s*,\s*|\s+&\s+|\s+\+\s+|\s+[×x]\s+|\s*\/\s+|\s+\/\s*/i);

    for (let piece of parts) {
      for (const [token, original] of tokenMap.entries()) {
        if (piece.includes(token)) {
          piece = piece.split(token).join(original);
        }
      }
      const cleaned = cleanText(piece);
      if (!cleaned) continue;
      const norm = normalizeKey(cleaned);
      if (!norm || seen.has(norm)) continue;
      seen.add(norm);
      results.push(cleaned);
    }
  }

  return results.length ? results : ['Unknown Artist'];
}

export function splitPrimaryArtist(rawArtist: string): string {
  return splitArtistNames(rawArtist)[0] || 'Unknown Artist';
}

export function findOrCreateArtist(singleName: string): number {
  const cleaned = cleanText(singleName) || singleName.trim() || 'Unknown Artist';
  const norm = normalizeKey(cleaned) || 'unknown artist';

  const existing = db
    .prepare('SELECT id FROM artists WHERE normalized_name = ?')
    .get(norm) as { id: number } | undefined;
  if (existing) return existing.id;

  // Check merged aliases
  const allArtists = db
    .prepare("SELECT id, aliases_json FROM artists WHERE aliases_json != '[]'")
    .all() as Array<{ id: number; aliases_json: string }>;
  for (const row of allArtists) {
    try {
      const aliases: string[] = JSON.parse(row.aliases_json);
      if (aliases.includes(norm)) return row.id;
    } catch {
      // ignore
    }
  }

  const res = db
    .prepare('INSERT INTO artists (name, normalized_name) VALUES (?, ?)')
    .run(cleaned, norm);
  const newArtistId = Number(res.lastInsertRowid);

  const settings = loadSettings();
  if (settings.enableOnlineEnrichment && norm !== 'unknown artist') {
    void fetchArtistCoverOnline(newArtistId, cleaned).catch(() => {});
  }
  return newArtistId;
}

export function resolveArtistIds(rawInput: string | string[], split = true): number[] {
  const names = split
    ? splitArtistNames(rawInput)
    : (Array.isArray(rawInput) ? rawInput : [rawInput])
        .map((n) => cleanText(n) || n.trim())
        .filter(Boolean);

  const finalNames = names.length ? names : ['Unknown Artist'];
  const ids: number[] = [];
  const seen = new Set<number>();
  for (const name of finalNames) {
    const id = findOrCreateArtist(name);
    if (!seen.has(id)) {
      seen.add(id);
      ids.push(id);
    }
  }
  return ids;
}

export function setTrackArtists(trackId: number, artistIds: number[]): void {
  const uniqueIds = Array.from(new Set(artistIds.filter((id) => Number.isInteger(id) && id > 0)));
  if (!uniqueIds.length) {
    uniqueIds.push(findOrCreateArtist('Unknown Artist'));
  }
  db.prepare('UPDATE tracks SET artist_id = ? WHERE id = ?').run(uniqueIds[0], trackId);
  db.prepare('DELETE FROM track_artists WHERE track_id = ?').run(trackId);
  const ins = db.prepare(
    'INSERT OR IGNORE INTO track_artists (track_id, artist_id, position) VALUES (?, ?, ?)'
  );
  uniqueIds.forEach((artistId, idx) => ins.run(trackId, artistId, idx));
}

export function setTrackAlbumArtists(trackId: number, albumArtistIds: number[]): void {
  const uniqueIds = Array.from(new Set(albumArtistIds.filter((id) => Number.isInteger(id) && id > 0)));
  db.prepare('DELETE FROM track_album_artists WHERE track_id = ?').run(trackId);
  if (!uniqueIds.length) {
    db.prepare('UPDATE tracks SET album_artist = NULL WHERE id = ?').run(trackId);
    return;
  }
  const ins = db.prepare(
    'INSERT OR IGNORE INTO track_album_artists (track_id, artist_id, position) VALUES (?, ?, ?)'
  );
  uniqueIds.forEach((artistId, idx) => ins.run(trackId, artistId, idx));
  const nameById = new Map<number, string>();
  const rows = db
    .prepare(
      `SELECT id, name FROM artists WHERE id IN (SELECT value FROM json_each(?))`
    )
    .all(JSON.stringify(uniqueIds)) as Array<{ id: number; name: string }>;
  for (const r of rows) nameById.set(r.id, r.name);
  const display = uniqueIds
    .map((id) => nameById.get(id))
    .filter((n): n is string => Boolean(n))
    .join(', ');
  db.prepare('UPDATE tracks SET album_artist = ? WHERE id = ?').run(display || null, trackId);
}

export function refreshTrackAlbumArtistCache(trackIds?: number[]): void {
  const map = getTrackAlbumArtistMap(trackIds);
  const upd = db.prepare('UPDATE tracks SET album_artist = ? WHERE id = ?');
  if (trackIds && trackIds.length) {
    for (const tid of trackIds) {
      const list = map.get(tid) || [];
      upd.run(list.length ? list.map((a) => a.name).join(', ') : null, tid);
    }
    return;
  }
  const allTracks = db
    .prepare('SELECT id, album_artist FROM tracks')
    .all() as Array<{ id: number; album_artist: string | null }>;
  for (const t of allTracks) {
    const list = map.get(t.id) || [];
    const next = list.length ? list.map((a) => a.name).join(', ') : null;
    if (next !== t.album_artist) {
      upd.run(next, t.id);
    }
  }
}

export function cleanupOrphanArtists(): number {
  const res = db.prepare(`
    DELETE FROM artists
    WHERE id NOT IN (SELECT DISTINCT artist_id FROM tracks)
      AND id NOT IN (SELECT DISTINCT artist_id FROM track_artists)
      AND id NOT IN (SELECT DISTINCT artist_id FROM track_album_artists)
  `).run();
  return Number(res.changes || 0);
}

export function getTrackArtistMap(trackIds?: number[]): Map<number, ArtistRef[]> {
  const map = new Map<number, ArtistRef[]>();
  const rows = trackIds && trackIds.length
    ? (db
        .prepare(`
          SELECT ta.track_id, a.id, a.name
          FROM track_artists ta
          JOIN artists a ON a.id = ta.artist_id
          WHERE ta.track_id IN (SELECT value FROM json_each(?))
          ORDER BY ta.track_id ASC, ta.position ASC
        `)
        .all(JSON.stringify(trackIds)) as Array<{ track_id: number; id: number; name: string }>)
    : (db
        .prepare(`
          SELECT ta.track_id, a.id, a.name
          FROM track_artists ta
          JOIN artists a ON a.id = ta.artist_id
          ORDER BY ta.track_id ASC, ta.position ASC
        `)
        .all() as Array<{ track_id: number; id: number; name: string }>);

  for (const r of rows) {
    const list = map.get(r.track_id) || [];
    list.push({ id: r.id, name: r.name });
    map.set(r.track_id, list);
  }
  return map;
}

export function getTrackAlbumArtistMap(trackIds?: number[]): Map<number, ArtistRef[]> {
  const map = new Map<number, ArtistRef[]>();
  const rows = trackIds && trackIds.length
    ? (db
        .prepare(`
          SELECT taa.track_id, a.id, a.name
          FROM track_album_artists taa
          JOIN artists a ON a.id = taa.artist_id
          WHERE taa.track_id IN (SELECT value FROM json_each(?))
          ORDER BY taa.track_id ASC, taa.position ASC
        `)
        .all(JSON.stringify(trackIds)) as Array<{ track_id: number; id: number; name: string }>)
    : (db
        .prepare(`
          SELECT taa.track_id, a.id, a.name
          FROM track_album_artists taa
          JOIN artists a ON a.id = taa.artist_id
          ORDER BY taa.track_id ASC, taa.position ASC
        `)
        .all() as Array<{ track_id: number; id: number; name: string }>);

  for (const r of rows) {
    const list = map.get(r.track_id) || [];
    list.push({ id: r.id, name: r.name });
    map.set(r.track_id, list);
  }
  return map;
}

export async function fetchArtistCoverOnline(
  artistId: number,
  artistName: string
): Promise<string | null> {
  if (!artistName || artistName.toLowerCase() === 'unknown artist') return null;

  let imageUrl: string | null = null;

  // 1. Try Deezer public artist search (real high-res artist portraits, zero API key)
  try {
    const res = await proxyFetchJson<{
      data?: Array<{ picture_xl?: string; picture_big?: string; picture_medium?: string }>;
    }>(`https://api.deezer.com/search/artist?q=${encodeURIComponent(artistName)}&limit=1`, {
      timeoutMs: 4000,
      headers: { 'User-Agent': 'PulseWrap/1.1' }
    });
    if (res.ok && res.data) {
      const hit = res.data.data?.[0];
      imageUrl = hit?.picture_xl || hit?.picture_big || hit?.picture_medium || null;
    }
  } catch {
    // fallback to iTunes
  }

  // 2. Fallback to iTunes Search artwork
  if (!imageUrl) {
    try {
      const res = await proxyFetchJson<{ results?: Array<{ artworkUrl100?: string }> }>(
        `https://itunes.apple.com/search?term=${encodeURIComponent(artistName)}&entity=song&limit=1`,
        { timeoutMs: 3500, headers: { 'User-Agent': 'PulseWrap/1.1' } }
      );
      if (res.ok && res.data) {
        const art = res.data.results?.[0]?.artworkUrl100;
        if (art) imageUrl = art.replace('100x100bb', '600x600bb');
      }
    } catch {
      // ignore
    }
  }

  if (!imageUrl) return null;

  try {
    const imgRes = await proxyFetchBuffer(imageUrl, { timeoutMs: 4500 });
    if (!imgRes.ok) return null;
    const buf = imgRes.buffer;
    const rawCt = imgRes.headers['content-type'];
    const contentType = Array.isArray(rawCt) ? rawCt[0] || '' : rawCt || '';
    const ext = contentType.includes('png') ? 'png' : contentType.includes('webp') ? 'webp' : 'jpg';
    const picHash = crypto.createHash('md5').update(buf).digest('hex');
    const filename = `artist-${picHash}.${ext}`;
    const dest = path.join(COVERS_DIR, filename);
    if (!fs.existsSync(dest)) {
      fs.writeFileSync(dest, buf);
    }
    db.prepare('UPDATE artists SET image_path = ? WHERE id = ?').run(filename, artistId);
    return filename;
  } catch {
    return null;
  }
}

export function formatAudioQuality(
  filePath: string,
  format?: {
    lossless?: boolean;
    bitrate?: number;
    sampleRate?: number;
    bitsPerSample?: number;
    codec?: string;
    container?: string;
  }
): string {
  const ext = path.extname(filePath).toLowerCase().replace('.', '');
  const bitrateKbps = format?.bitrate ? Math.round(format.bitrate / 1000) : 0;
  const sampleRate = format?.sampleRate || 0;
  const bitDepth = format?.bitsPerSample || 0;
  const isLossless =
    Boolean(format?.lossless) || ext === 'flac' || ext === 'wav';

  if (isLossless) {
    if (bitDepth >= 24 || sampleRate > 48000) {
      return ext === 'wav' ? 'WAV Hi-Res' : 'FLAC Hi-Res';
    }
    return ext === 'wav' ? 'WAV' : 'FLAC';
  }

  const labelMap: Record<string, string> = {
    mp3: 'MP3',
    m4a: 'AAC',
    aac: 'AAC',
    opus: 'OPUS',
    ogg: 'OGG',
    webm: 'OPUS'
  };
  const codec = labelMap[ext] || ext.toUpperCase() || 'AUDIO';
  if (bitrateKbps > 0) {
    // Round standard CBR/VBR bitrates cleanly (e.g. 319 -> 320k, 127 -> 128k)
    const standard = [64, 96, 128, 160, 192, 256, 320];
    const snapped = standard.find((s) => Math.abs(s - bitrateKbps) <= 6) ?? bitrateKbps;
    return `${codec} ${snapped}k`;
  }
  return codec;
}

export async function computeFileQuality(filePath: string): Promise<string | null> {
  if (!fs.existsSync(filePath)) return null;
  try {
    const meta = await parseFile(filePath, { duration: true, skipCovers: true });
    return formatAudioQuality(filePath, meta.format);
  } catch {
    return formatAudioQuality(filePath);
  }
}

export function computeBufferHash(buf: Buffer): { hash: string; size: number } {
  const hash = crypto.createHash('sha256');
  const chunkSize = Math.min(buf.length, 2 * 1024 * 1024);
  hash.update(buf.subarray(0, chunkSize));
  hash.update(String(buf.length));
  return { hash: hash.digest('hex'), size: buf.length };
}

export function resolveUniqueFilePath(dir: string, filename: string): string {
  const candidate = path.join(dir, filename);
  if (!fs.existsSync(candidate)) return candidate;
  const ext = path.extname(filename);
  const stem = filename.slice(0, filename.length - ext.length);
  let counter = 2;
  while (counter < 10000) {
    const next = path.join(dir, `${stem} (${counter})${ext}`);
    if (!fs.existsSync(next)) return next;
    counter++;
  }
  return path.join(dir, `${stem} (${Date.now()})${ext}`);
}

export function computeFileHash(filePath: string): { hash: string; size: number } {
  const stat = fs.statSync(filePath);
  const hash = crypto.createHash('sha256');
  // Hash up to first 2MB + file size for blazing fast deduplication even on huge FLACs
  const fd = fs.openSync(filePath, 'r');
  try {
    const chunkSize = Math.min(stat.size, 2 * 1024 * 1024);
    const buf = Buffer.alloc(chunkSize);
    fs.readSync(fd, buf, 0, chunkSize, 0);
    hash.update(buf);
    hash.update(String(stat.size));
  } finally {
    fs.closeSync(fd);
  }
  return { hash: hash.digest('hex'), size: stat.size };
}

export interface IndexAudioOptions {
  allowS3Offload?: boolean;
}

const indexingByPath = new Map<string, Promise<number | null>>();

export function indexAudioFile(
  filePath: string,
  origin: 'local' | 'telegram' | 'upload' = 'local',
  options?: IndexAudioOptions
): Promise<number | null> {
  const key = path.resolve(filePath);
  const existing = indexingByPath.get(key);
  if (existing) return existing;

  const task = indexAudioFileInternal(filePath, origin, options).finally(() => {
    indexingByPath.delete(key);
  });
  indexingByPath.set(key, task);
  return task;
}

async function indexAudioFileInternal(
  filePath: string,
  origin: 'local' | 'telegram' | 'upload' = 'local',
  options?: IndexAudioOptions
): Promise<number | null> {
  if (!fs.existsSync(filePath)) return null;

  const byPath = db
    .prepare('SELECT id, source_origin, file_hash, file_size FROM tracks WHERE file_path = ?')
    .get(filePath) as
    | { id: number; source_origin: string; file_hash: string | null; file_size: number }
    | undefined;

  let reindexExistingId: number | null = null;
  let precomputed: { hash: string; size: number } | null = null;

  if (byPath) {
    const currentSize = fs.statSync(filePath).size;
    if (currentSize === byPath.file_size && byPath.file_hash) {
      if (byPath.source_origin !== origin) {
        db.prepare('UPDATE tracks SET source_origin = ? WHERE id = ?').run(origin, byPath.id);
      }
      return byPath.id;
    }
    precomputed = computeFileHash(filePath);
    if (byPath.file_hash && precomputed.hash === byPath.file_hash) {
      if (byPath.source_origin !== origin || byPath.file_size !== precomputed.size) {
        db.prepare('UPDATE tracks SET source_origin = ?, file_size = ? WHERE id = ?').run(
          origin,
          precomputed.size,
          byPath.id
        );
      }
      return byPath.id;
    }
    reindexExistingId = byPath.id;
  }

  const { hash, size } = precomputed ?? computeFileHash(filePath);

  // Deduplicate exact identical binary files (e.g. "Song (2).mp3")
  const byHash = reindexExistingId
    ? undefined
    : (db
        .prepare('SELECT id, file_path, storage_key, source_origin FROM tracks WHERE file_hash = ?')
        .get(hash) as { id: number; file_path: string | null; storage_key: string | null; source_origin: string } | undefined);
  if (byHash && (byHash.storage_key || (byHash.file_path && fs.existsSync(byHash.file_path)))) {
    // If duplicate exists in Telegram Desktop and a copy is now in ~/Music, prefer ~/Music
    if (!byHash.storage_key && byHash.source_origin === 'telegram' && origin !== 'telegram') {
      db.prepare('UPDATE tracks SET file_path = ?, file_size = ?, source_origin = ? WHERE id = ?').run(
        filePath,
        size,
        origin,
        byHash.id
      );
    }
    if (options?.allowS3Offload && byHash.storage_key && loadSettings().s3DeleteLocalAfterUpload) {
      try {
        if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
      } catch {
        // ignore
      }
    }
    return byHash.id;
  }

  let title = '';
  let rawTrackArtists: string[] = [];
  let rawAlbumArtist = '';
  let album: string | null = null;
  let genre: string | null = null;
  let releaseYear: number | null = null;
  let trackNumber: number | null = null;
  let discNumber: number | null = null;
  let durationSec = 0;
  let coverFilename: string | null = null;
  let audioQuality: string | null = null;

  try {
    const meta = await parseFile(filePath, { duration: true });
    title = cleanText(meta.common.title);
    if (meta.common.artists?.length) {
      rawTrackArtists = meta.common.artists.map((a) => cleanText(a)).filter(Boolean);
    } else if (meta.common.artist) {
      rawTrackArtists = [cleanText(meta.common.artist)].filter(Boolean);
    }
    rawAlbumArtist = cleanText(meta.common.albumartist || '');
    if (!rawTrackArtists.length && rawAlbumArtist) {
      rawTrackArtists = [rawAlbumArtist];
    }
    album = cleanText(meta.common.album) || null;
    genre = meta.common.genre?.[0] ? cleanText(meta.common.genre[0]) : null;
    releaseYear = meta.common.year || null;
    trackNumber = meta.common.track?.no || null;
    discNumber = meta.common.disk?.no || null;
    durationSec = meta.format.duration || 0;
    audioQuality = formatAudioQuality(filePath, meta.format);

    const pic = meta.common.picture?.[0];
    if (pic && pic.data?.length) {
      const ext = pic.format?.includes('png') ? 'png' : 'jpg';
      const picHash = crypto.createHash('md5').update(pic.data).digest('hex');
      coverFilename = `${picHash}.${ext}`;
      const dest = path.join(COVERS_DIR, coverFilename);
      if (!fs.existsSync(dest)) {
        fs.writeFileSync(dest, pic.data);
      }
    }
  } catch (err) {
    console.warn(`[metadata] Could not parse tags for ${filePath}, falling back to filename:`, err);
    audioQuality = formatAudioQuality(filePath);
  }

  const fallback = parseFilenameFallback(filePath);
  if (!title) title = fallback.title;
  if (!rawTrackArtists.length) rawTrackArtists = [fallback.artist];

  const artistIds = resolveArtistIds(rawTrackArtists, true);
  const albumArtistIds = rawAlbumArtist
    ? resolveArtistIds(rawAlbumArtist, true)
    : album
      ? artistIds
      : [];
  const primaryArtistId = artistIds[0];
  const primaryArtistName = splitArtistNames(rawTrackArtists)[0] || 'Unknown Artist';
  const normTitle = normalizeKey(title) || normalizeKey(path.basename(filePath));

  // If an MPRIS-only placeholder track existed for this song, upgrade it with the real file!
  const placeholder = reindexExistingId
    ? undefined
    : (db
        .prepare(`
          SELECT t.id FROM tracks t
          WHERE t.normalized_title = ? AND t.file_path IS NULL AND t.storage_key IS NULL
            AND (t.artist_id = ? OR EXISTS (SELECT 1 FROM track_artists ta WHERE ta.track_id = t.id AND ta.artist_id = ?))
          LIMIT 1
        `)
        .get(normTitle, primaryArtistId, primaryArtistId) as { id: number } | undefined);

  let trackId: number;
  if (reindexExistingId !== null) {
    db.prepare(`
      UPDATE tracks SET
        title = ?, normalized_title = ?, artist_id = ?,
        album = ?, genre = ?, release_year = ?, track_number = ?, disc_number = ?,
        duration_sec = ?, file_size = ?, file_hash = ?,
        cover_path = ?, audio_quality = ?, source_origin = ?
      WHERE id = ?
    `).run(
      title, normTitle, primaryArtistId,
      album, genre, releaseYear, trackNumber, discNumber,
      durationSec, size, hash,
      coverFilename, audioQuality, origin,
      reindexExistingId
    );
    trackId = reindexExistingId;
    setTrackArtists(trackId, artistIds);
    setTrackAlbumArtists(trackId, albumArtistIds);
  } else if (placeholder) {
    db.prepare(`
      UPDATE tracks SET
        file_path = ?, file_size = ?, file_hash = ?,
        duration_sec = CASE WHEN ? > 0 THEN ? ELSE duration_sec END,
        album = COALESCE(?, album),
        genre = COALESCE(?, genre),
        release_year = COALESCE(?, release_year),
        track_number = COALESCE(?, track_number),
        disc_number = COALESCE(?, disc_number),
        cover_path = COALESCE(?, cover_path),
        audio_quality = COALESCE(?, audio_quality),
        source_origin = ?
      WHERE id = ?
    `).run(
      filePath, size, hash,
      durationSec, durationSec,
      album, genre, releaseYear, trackNumber, discNumber, coverFilename, audioQuality, origin,
      placeholder.id
    );
    trackId = placeholder.id;
    setTrackArtists(trackId, artistIds);
    setTrackAlbumArtists(trackId, albumArtistIds);
  } else if (byHash) {
    // Re-point missing file path to new location & origin
    db.prepare('UPDATE tracks SET file_path = ?, file_size = ?, audio_quality = COALESCE(?, audio_quality), source_origin = ? WHERE id = ?').run(
      filePath,
      size,
      audioQuality,
      origin,
      byHash.id
    );
    trackId = byHash.id;
  } else {
    const res = db
      .prepare(`
        INSERT INTO tracks (
          title, normalized_title, artist_id, album, genre, release_year, track_number, disc_number,
          duration_sec, file_path, file_size, file_hash, cover_path, audio_quality, source_origin
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        title, normTitle, primaryArtistId, album, genre, releaseYear, trackNumber, discNumber,
        durationSec, filePath, size, hash, coverFilename, audioQuality, origin
      );
    trackId = Number(res.lastInsertRowid);
    setTrackArtists(trackId, artistIds);
    setTrackAlbumArtists(trackId, albumArtistIds);
  }

  if (coverFilename) {
    const artistRow = db
      .prepare('SELECT image_path FROM artists WHERE id = ?')
      .get(primaryArtistId) as { image_path: string | null } | undefined;
    if (artistIds.length === 1 || !artistRow?.image_path) {
      db.prepare('UPDATE artists SET image_path = COALESCE(image_path, ?) WHERE id = ?').run(
        coverFilename,
        primaryArtistId
      );
    }
  }

  // Opportunistic non-blocking online cover art & genre enrichment
  const settings = loadSettings();
  if (settings.enableOnlineEnrichment && (!coverFilename || !genre) && primaryArtistName !== 'Unknown Artist') {
    void enrichTrackOnline(trackId, primaryArtistName, title).catch(() => {
      // Offline or filtered — fail silently
    });
  }

  // Optional S3 offload-and-delete on explicit ingest (uploads, Telegram, downloader)
  if (options?.allowS3Offload && isS3Configured(settings) && fs.existsSync(filePath)) {
    const ext = path.extname(filePath).toLowerCase() || '.mp3';
    const mime = AUDIO_MIME_BY_EXT[ext] || 'audio/mpeg';
    try {
      await offloadTrackToS3(trackId, filePath, hash, ext, mime, settings.s3DeleteLocalAfterUpload);
    } catch (err) {
      console.warn(`[s3] Offload failed for track #${trackId}, keeping local copy:`, (err as Error).message);
    }
  }

  return trackId;
}

export async function enrichTrackOnline(
  trackId: number,
  artistName: string,
  title: string
): Promise<boolean> {
  const query = encodeURIComponent(`${artistName} ${title}`);
  const url = `https://itunes.apple.com/search?term=${query}&entity=song&limit=1`;

  const res = await proxyFetchJson<{
    results?: Array<{
      primaryGenreName?: string;
      releaseDate?: string;
      collectionName?: string;
      artworkUrl100?: string;
    }>;
  }>(url, {
    timeoutMs: 3500,
    headers: { 'User-Agent': 'PulseWrap/1.0' }
  });
  if (!res.ok || !res.data) return false;

  const data = res.data;
  const hit = data.results?.[0];
  if (!hit) {
    db.prepare('UPDATE tracks SET enriched = 1 WHERE id = ?').run(trackId);
    return false;
  }

  const genre = hit.primaryGenreName || null;
  const year = hit.releaseDate ? Number(hit.releaseDate.slice(0, 4)) || null : null;
  const album = hit.collectionName || null;

  let savedCover: string | null = null;
  const current = db
    .prepare('SELECT cover_path, artist_id FROM tracks WHERE id = ?')
    .get(trackId) as { cover_path: string | null; artist_id: number } | undefined;

  if (current && !current.cover_path && hit.artworkUrl100) {
    const hiResUrl = hit.artworkUrl100.replace('100x100bb', '600x600bb');
    try {
      const imgRes = await proxyFetchBuffer(hiResUrl, { timeoutMs: 4000 });
      if (imgRes.ok) {
        const buf = imgRes.buffer;
        const picHash = crypto.createHash('md5').update(buf).digest('hex');
        savedCover = `${picHash}.jpg`;
        const dest = path.join(COVERS_DIR, savedCover);
        if (!fs.existsSync(dest)) {
          fs.writeFileSync(dest, buf);
        }
      }
    } catch {
      // ignore cover download timeout
    }
  }

  db.prepare(`
    UPDATE tracks SET
      genre = COALESCE(genre, ?),
      release_year = COALESCE(release_year, ?),
      album = COALESCE(album, ?),
      cover_path = COALESCE(cover_path, ?),
      enriched = 1
    WHERE id = ?
  `).run(genre, year, album, savedCover, trackId);

  if (savedCover && current) {
    db.prepare('UPDATE artists SET image_path = COALESCE(image_path, ?) WHERE id = ?').run(
      savedCover,
      current.artist_id
    );
  }
  return true;
}

export interface EnrichTrackResult {
  title: string | null;
  artistName: string | null;
  album: string | null;
  genre: string | null;
  releaseYear: number | null;
  coverPath: string | null;
}

export async function lookupTrackMetadataOnline(
  trackId: number,
  artistName: string,
  title: string
): Promise<EnrichTrackResult | null> {
  const cleanArtist =
    artistName && artistName.trim().toLowerCase() !== 'unknown artist' ? cleanText(artistName) : '';
  const cleanTitle = cleanText(title) || title.trim();
  const term = `${cleanArtist} ${cleanTitle}`.trim();
  if (!term) return null;

  const url = `https://itunes.apple.com/search?term=${encodeURIComponent(term)}&entity=song&limit=1`;
  const res = await proxyFetchJson<{
    results?: Array<{
      trackName?: string;
      artistName?: string;
      primaryGenreName?: string;
      releaseDate?: string;
      collectionName?: string;
      artworkUrl100?: string;
    }>;
  }>(url, {
    timeoutMs: 5000,
    headers: { 'User-Agent': 'PulseWrap/1.2' }
  });
  if (!res.ok || !res.data) return null;

  const data = res.data;
  const hit = data.results?.[0];
  if (!hit) return null;

  let savedCover: string | null = null;
  if (hit.artworkUrl100) {
    const hiResUrl = hit.artworkUrl100.replace('100x100bb', '600x600bb');
    try {
      const imgRes = await proxyFetchBuffer(hiResUrl, { timeoutMs: 5000 });
      if (imgRes.ok) {
        const buf = imgRes.buffer;
        const picHash = crypto.createHash('md5').update(buf).digest('hex');
        savedCover = `${picHash}.jpg`;
        const dest = path.join(COVERS_DIR, savedCover);
        if (!fs.existsSync(dest)) {
          fs.writeFileSync(dest, buf);
        }
        db.prepare('UPDATE tracks SET cover_path = ?, enriched = 1 WHERE id = ?').run(savedCover, trackId);
      }
    } catch {
      // ignore cover fetch timeout
    }
  }

  return {
    title: hit.trackName?.trim() || null,
    artistName: hit.artistName?.trim() || null,
    album: hit.collectionName?.trim() || null,
    genre: hit.primaryGenreName?.trim() || null,
    releaseYear: hit.releaseDate ? Number(hit.releaseDate.slice(0, 4)) || null : null,
    coverPath: savedCover
  };
}

export function matchOrCreateMprisTrack(
  rawArtist: string,
  rawTitle: string,
  durationSec = 0,
  fileUrl?: string
): number {
  // 1. Check direct file:// path match if MPRIS provided xesam:url
  if (fileUrl && fileUrl.startsWith('file://')) {
    try {
      const decodedPath = decodeURIComponent(new URL(fileUrl).pathname);
      const byPath = db
        .prepare('SELECT id FROM tracks WHERE file_path = ?')
        .get(decodedPath) as { id: number } | undefined;
      if (byPath) return byPath.id;
    } catch {
      // ignore malformed URL
    }
  }

  const cleanedTitle = cleanText(rawTitle) || rawTitle || 'Unknown Track';
  let cleanedArtist = cleanText(rawArtist);
  let finalTitle = cleanedTitle;

  if (!cleanedArtist || cleanedArtist.toLowerCase() === 'unknown artist') {
    const split = cleanedTitle.split(/\s+[-–—]\s+/);
    if (split.length >= 2) {
      cleanedArtist = split[0];
      finalTitle = split.slice(1).join(' - ');
    } else {
      cleanedArtist = 'Unknown Artist';
    }
  }

  const normTitle = normalizeKey(finalTitle) || 'unknown track';
  const artistIds = resolveArtistIds(cleanedArtist, true);
  const primaryArtistId = artistIds[0];

  // 2. Exact normalized artist (primary or co-artist) + title match
  const exact = db
    .prepare(`
      SELECT t.id FROM tracks t
      WHERE t.normalized_title = ?
        AND (t.artist_id = ? OR EXISTS (SELECT 1 FROM track_artists ta WHERE ta.track_id = t.id AND ta.artist_id = ?))
      LIMIT 1
    `)
    .get(normTitle, primaryArtistId, primaryArtistId) as { id: number } | undefined;
  if (exact) return exact.id;

  // 3. Title match when artist was unknown
  if (cleanedArtist === 'Unknown Artist') {
    const byTitleOnly = db
      .prepare('SELECT id FROM tracks WHERE normalized_title = ? LIMIT 1')
      .get(normTitle) as { id: number } | undefined;
    if (byTitleOnly) return byTitleOnly.id;
  }

  // 4. Create external MPRIS-tracked song entry (auto-upgrades if file is added later!)
  const res = db
    .prepare(`
      INSERT INTO tracks (title, normalized_title, artist_id, duration_sec, source_origin)
      VALUES (?, ?, ?, ?, 'mpris')
    `)
    .run(finalTitle, normTitle, primaryArtistId, durationSec);
  const trackId = Number(res.lastInsertRowid);
  setTrackArtists(trackId, artistIds);

  const settings = loadSettings();
  if (settings.enableOnlineEnrichment && cleanedArtist !== 'Unknown Artist') {
    void enrichTrackOnline(trackId, splitArtistNames(cleanedArtist)[0] || cleanedArtist, finalTitle).catch(() => {});
  }

  return trackId;
}

export async function migrateExistingMultiArtistTracks(): Promise<{
  migratedTracks: number;
  cleanedArtists: number;
}> {
  const allArtists = db
    .prepare('SELECT id, name FROM artists ORDER BY id ASC')
    .all() as Array<{ id: number; name: string }>;

  const multiArtists = allArtists.filter((a) => {
    const parts = splitArtistNames(a.name);
    if (parts.length > 1) return true;
    return parts.length === 1 && normalizeKey(parts[0]) !== normalizeKey(a.name);
  });
  const explicitAlbumArtistByAlbum = new Map<string, number[]>();
  const migratedTrackIds = new Set<number>();

  // Pre-scan explicit embedded albumartist tags for albums touched by multi-artist rows
  if (multiArtists.length > 0) {
    const affectedAlbums = new Set<string>();
    const getTracksForArtist = db.prepare(`
      SELECT DISTINCT t.id, t.album, t.file_path
      FROM tracks t
      LEFT JOIN track_artists ta ON ta.track_id = t.id
      WHERE t.artist_id = ? OR ta.artist_id = ?
    `);
    for (const ma of multiArtists) {
      const tracks = getTracksForArtist.all(ma.id, ma.id) as Array<{
        id: number;
        album: string | null;
        file_path: string | null;
      }>;
      for (const tr of tracks) {
        if (tr.album?.trim()) affectedAlbums.add(tr.album.trim().toLowerCase());
      }
    }

    if (affectedAlbums.size > 0) {
      const candidateTracks = db
        .prepare("SELECT id, album, file_path FROM tracks WHERE file_path IS NOT NULL AND album IS NOT NULL AND TRIM(album) != ''")
        .all() as Array<{ id: number; album: string; file_path: string }>;
      for (const ct of candidateTracks) {
        const key = ct.album.trim().toLowerCase();
        if (!affectedAlbums.has(key) || explicitAlbumArtistByAlbum.has(key)) continue;
        if (!fs.existsSync(ct.file_path)) continue;
        try {
          const meta = await parseFile(ct.file_path, { skipCovers: true, duration: false });
          const aa = cleanText(meta.common.albumartist || '');
          if (aa) {
            explicitAlbumArtistByAlbum.set(key, resolveArtistIds(aa, true));
          }
        } catch {
          // ignore unreadable metadata
        }
      }
    }

    for (const ma of multiArtists) {
      const tracks = getTracksForArtist.all(ma.id, ma.id) as Array<{
        id: number;
        album: string | null;
        file_path: string | null;
      }>;
      const splitNames = splitArtistNames(ma.name);
      const individualIds = resolveArtistIds(splitNames, false);

      for (const tr of tracks) {
        setTrackArtists(tr.id, individualIds);
        let albumArtistIds: number[] = [];
        if (tr.file_path && fs.existsSync(tr.file_path)) {
          try {
            const meta = await parseFile(tr.file_path, { skipCovers: true, duration: false });
            const aa = cleanText(meta.common.albumartist || '');
            if (aa) {
              albumArtistIds = resolveArtistIds(aa, true);
              if (tr.album?.trim()) {
                explicitAlbumArtistByAlbum.set(tr.album.trim().toLowerCase(), albumArtistIds);
              }
            }
          } catch {
            // ignore
          }
        }
        if (!albumArtistIds.length && tr.album?.trim()) {
          albumArtistIds = explicitAlbumArtistByAlbum.get(tr.album.trim().toLowerCase()) || individualIds;
        }
        setTrackAlbumArtists(tr.id, albumArtistIds);
        migratedTrackIds.add(tr.id);
      }
    }
  }

  // Ensure any remaining active album tracks missing track_album_artists get populated cleanly
  const unpopulatedAlbumTracks = db
    .prepare(`
      SELECT t.id, t.album, t.file_path
      FROM tracks t
      WHERE t.file_path IS NOT NULL
        AND t.album IS NOT NULL AND TRIM(t.album) != ''
        AND t.id NOT IN (SELECT DISTINCT track_id FROM track_album_artists)
    `)
    .all() as Array<{ id: number; album: string; file_path: string }>;

  for (const tr of unpopulatedAlbumTracks) {
    let albumArtistIds: number[] = [];
    if (fs.existsSync(tr.file_path)) {
      try {
        const meta = await parseFile(tr.file_path, { skipCovers: true, duration: false });
        const aa = cleanText(meta.common.albumartist || '');
        if (aa) albumArtistIds = resolveArtistIds(aa, true);
      } catch {
        // ignore
      }
    }
    if (!albumArtistIds.length) {
      const existingRows = db
        .prepare('SELECT artist_id FROM track_artists WHERE track_id = ? ORDER BY position ASC')
        .all(tr.id) as Array<{ artist_id: number }>;
      albumArtistIds = existingRows.map((r) => r.artist_id);
    }
    setTrackAlbumArtists(tr.id, albumArtistIds);
    migratedTrackIds.add(tr.id);
  }

  refreshTrackAlbumArtistCache();
  const cleanedArtists = cleanupOrphanArtists();
  return { migratedTracks: migratedTrackIds.size, cleanedArtists };
}
