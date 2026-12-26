import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { parseFile } from 'music-metadata';
import { db } from './db.js';
import { COVERS_DIR, loadSettings } from './config.js';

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

export function splitPrimaryArtist(rawArtist: string): string {
  const cleaned = cleanText(rawArtist);
  if (!cleaned) return 'Unknown Artist';
  // Keep primary artist clean if feat. is tacked onto artist tag
  const parts = cleaned.split(/\s+(?:feat\.?|ft\.?|featuring)\s+/i);
  return parts[0].trim() || cleaned;
}

export function findOrCreateArtist(rawName: string): number {
  const primary = splitPrimaryArtist(rawName);
  const norm = normalizeKey(primary) || 'unknown artist';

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
    .run(primary, norm);
  const newArtistId = Number(res.lastInsertRowid);

  const settings = loadSettings();
  if (settings.enableOnlineEnrichment && norm !== 'unknown artist') {
    void fetchArtistCoverOnline(newArtistId, primary).catch(() => {});
  }
  return newArtistId;
}

export async function fetchArtistCoverOnline(
  artistId: number,
  artistName: string
): Promise<string | null> {
  if (!artistName || artistName.toLowerCase() === 'unknown artist') return null;

  let imageUrl: string | null = null;

  // 1. Try Deezer public artist search (real high-res artist portraits, zero API key)
  try {
    const res = await fetch(
      `https://api.deezer.com/search/artist?q=${encodeURIComponent(artistName)}&limit=1`,
      { signal: AbortSignal.timeout(4000), headers: { 'User-Agent': 'PulseWrap/1.1' } }
    );
    if (res.ok) {
      const json = (await res.json()) as {
        data?: Array<{ picture_xl?: string; picture_big?: string; picture_medium?: string }>;
      };
      const hit = json.data?.[0];
      imageUrl = hit?.picture_xl || hit?.picture_big || hit?.picture_medium || null;
    }
  } catch {
    // fallback to iTunes
  }

  // 2. Fallback to iTunes Search artwork
  if (!imageUrl) {
    try {
      const res = await fetch(
        `https://itunes.apple.com/search?term=${encodeURIComponent(artistName)}&entity=song&limit=1`,
        { signal: AbortSignal.timeout(3500), headers: { 'User-Agent': 'PulseWrap/1.1' } }
      );
      if (res.ok) {
        const json = (await res.json()) as { results?: Array<{ artworkUrl100?: string }> };
        const art = json.results?.[0]?.artworkUrl100;
        if (art) imageUrl = art.replace('100x100bb', '600x600bb');
      }
    } catch {
      // ignore
    }
  }

  if (!imageUrl) return null;

  try {
    const imgRes = await fetch(imageUrl, { signal: AbortSignal.timeout(4500) });
    if (!imgRes.ok) return null;
    const buf = Buffer.from(await imgRes.arrayBuffer());
    const contentType = imgRes.headers.get('content-type') || '';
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

export async function indexAudioFile(
  filePath: string,
  origin: 'local' | 'telegram' | 'upload' = 'local'
): Promise<number | null> {
  if (!fs.existsSync(filePath)) return null;

  const byPath = db
    .prepare('SELECT id, source_origin FROM tracks WHERE file_path = ?')
    .get(filePath) as { id: number; source_origin: string } | undefined;
  if (byPath) {
    if (byPath.source_origin !== origin) {
      db.prepare('UPDATE tracks SET source_origin = ? WHERE id = ?').run(origin, byPath.id);
    }
    return byPath.id;
  }

  const { hash, size } = computeFileHash(filePath);

  // Deduplicate exact identical binary files (e.g. "Song (2).mp3")
  const byHash = db
    .prepare('SELECT id, file_path, source_origin FROM tracks WHERE file_hash = ?')
    .get(hash) as { id: number; file_path: string | null; source_origin: string } | undefined;
  if (byHash && byHash.file_path && fs.existsSync(byHash.file_path)) {
    // If duplicate exists in Telegram Desktop and a copy is now in ~/Music, prefer ~/Music
    if (byHash.source_origin === 'telegram' && origin !== 'telegram') {
      db.prepare('UPDATE tracks SET file_path = ?, file_size = ?, source_origin = ? WHERE id = ?').run(
        filePath,
        size,
        origin,
        byHash.id
      );
    }
    return byHash.id;
  }

  let title = '';
  let artistName = '';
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
    artistName = cleanText(meta.common.artist || meta.common.albumartist);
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
  if (!artistName) artistName = fallback.artist;

  const artistId = findOrCreateArtist(artistName);
  const normTitle = normalizeKey(title) || normalizeKey(path.basename(filePath));

  // If an MPRIS-only placeholder track existed for this song, upgrade it with the real file!
  const placeholder = db
    .prepare(
      "SELECT id FROM tracks WHERE artist_id = ? AND normalized_title = ? AND file_path IS NULL LIMIT 1"
    )
    .get(artistId, normTitle) as { id: number } | undefined;

  let trackId: number;
  if (placeholder) {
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
        title, normTitle, artistId, album, genre, releaseYear, trackNumber, discNumber,
        durationSec, filePath, size, hash, coverFilename, audioQuality, origin
      );
    trackId = Number(res.lastInsertRowid);
  }

  if (coverFilename) {
    db.prepare('UPDATE artists SET image_path = COALESCE(image_path, ?) WHERE id = ?').run(
      coverFilename,
      artistId
    );
  }

  // Opportunistic non-blocking online cover art & genre enrichment
  const settings = loadSettings();
  if (settings.enableOnlineEnrichment && (!coverFilename || !genre) && artistName !== 'Unknown Artist') {
    void enrichTrackOnline(trackId, artistName, title).catch(() => {
      // Offline or filtered — fail silently
    });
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

  const res = await fetch(url, {
    signal: AbortSignal.timeout(3500),
    headers: { 'User-Agent': 'PulseWrap/1.0' }
  });
  if (!res.ok) return false;

  const data = (await res.json()) as {
    results?: Array<{
      primaryGenreName?: string;
      releaseDate?: string;
      collectionName?: string;
      artworkUrl100?: string;
    }>;
  };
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
      const imgRes = await fetch(hiResUrl, { signal: AbortSignal.timeout(4000) });
      if (imgRes.ok) {
        const buf = Buffer.from(await imgRes.arrayBuffer());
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
  const res = await fetch(url, {
    signal: AbortSignal.timeout(5000),
    headers: { 'User-Agent': 'PulseWrap/1.2' }
  });
  if (!res.ok) return null;

  const data = (await res.json()) as {
    results?: Array<{
      trackName?: string;
      artistName?: string;
      primaryGenreName?: string;
      releaseDate?: string;
      collectionName?: string;
      artworkUrl100?: string;
    }>;
  };
  const hit = data.results?.[0];
  if (!hit) return null;

  let savedCover: string | null = null;
  if (hit.artworkUrl100) {
    const hiResUrl = hit.artworkUrl100.replace('100x100bb', '600x600bb');
    try {
      const imgRes = await fetch(hiResUrl, { signal: AbortSignal.timeout(5000) });
      if (imgRes.ok) {
        const buf = Buffer.from(await imgRes.arrayBuffer());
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
  const artistId = findOrCreateArtist(cleanedArtist);

  // 2. Exact normalized artist + title match
  const exact = db
    .prepare('SELECT id FROM tracks WHERE artist_id = ? AND normalized_title = ? LIMIT 1')
    .get(artistId, normTitle) as { id: number } | undefined;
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
    .run(finalTitle, normTitle, artistId, durationSec);
  const trackId = Number(res.lastInsertRowid);

  const settings = loadSettings();
  if (settings.enableOnlineEnrichment && cleanedArtist !== 'Unknown Artist') {
    void enrichTrackOnline(trackId, cleanedArtist, finalTitle).catch(() => {});
  }

  return trackId;
}
