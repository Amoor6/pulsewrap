import { db } from './db.js';
import { normalizeKey } from './metadata.js';
import { proxyFetchBuffer } from './net.js';
import {
  parseSpotifyCsv,
  parseSpotifyEmbedHtml,
  parseSpotifyUrl,
  type SpotifyExtractResult,
  type SpotifyTrackEntry
} from './spotify-parser.js';

export {
  parseSpotifyCsv,
  parseSpotifyEmbedHtml,
  parseSpotifyUrl,
  type SpotifyExtractResult,
  type SpotifyTrackEntry
};

export interface AnnotatedSpotifyTrack extends SpotifyTrackEntry {
  alreadyInLibrary: boolean;
  trackId: number | null;
  existingQuality: string | null;
}

export async function fetchSpotifyPlaylistFromUrl(
  rawUrl: string,
  proxyUrl?: string
): Promise<SpotifyExtractResult> {
  const parsed = parseSpotifyUrl(rawUrl);
  if (!parsed) {
    throw new Error(
      'Paste a valid Spotify playlist or album URL (e.g. https://open.spotify.com/playlist/...).'
    );
  }

  const embedUrl = `https://open.spotify.com/embed/${parsed.kind}/${parsed.id}`;
  const res = await proxyFetchBuffer(embedUrl, {
    timeoutMs: 12000,
    proxyUrl,
    headers: {
      'User-Agent':
        'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
      Accept: 'text/html,application/xhtml+xml'
    }
  });

  if (!res.ok) {
    throw new Error(
      `Spotify returned HTTP ${res.status}. Make sure the playlist is Public and your proxy is reachable.`
    );
  }

  return parseSpotifyEmbedHtml(res.buffer.toString('utf8'));
}

function buildLibraryTrackMatcher() {
  const rows = db
    .prepare(`
      SELECT t.id, t.title, t.normalized_title, a.name AS artist, a.normalized_name AS norm_artist,
             COALESCE(t.audio_quality, '') AS quality
      FROM tracks t
      JOIN artists a ON a.id = t.artist_id
      WHERE (t.file_path IS NOT NULL OR t.storage_key IS NOT NULL)
    `)
    .all() as Array<{
    id: number;
    title: string;
    normalized_title: string;
    artist: string;
    norm_artist: string;
    quality: string;
  }>;

  const byArtistTitle = new Map<string, { id: number; quality: string }>();
  const byTitle = new Map<string, { id: number; quality: string }>();
  for (const r of rows) {
    byArtistTitle.set(`${r.norm_artist}::${r.normalized_title}`, { id: r.id, quality: r.quality });
    if (!byTitle.has(r.normalized_title)) {
      byTitle.set(r.normalized_title, { id: r.id, quality: r.quality });
    }
  }

  return (artist: string, title: string, query: string): { id: number; quality: string } | null => {
    const primaryArtist = artist.split(',')[0]?.trim() || artist;
    const na = normalizeKey(primaryArtist);
    const nt = normalizeKey(title);
    if (na && nt) {
      const exact = byArtistTitle.get(`${na}::${nt}`);
      if (exact) return exact;
    }
    if (nt) {
      const byT = byTitle.get(nt);
      if (byT) return byT;
    }
    const parts = query.split(/\s+[-–—]\s+/);
    if (parts.length >= 2) {
      const qna = normalizeKey(parts[0]);
      const qnt = normalizeKey(parts.slice(1).join(' - '));
      return byArtistTitle.get(`${qna}::${qnt}`) || byTitle.get(qnt) || null;
    }
    return null;
  };
}

export function annotateSpotifyTracks(result: SpotifyExtractResult): {
  playlistName: string;
  source: 'url' | 'csv';
  total: number;
  inLibraryCount: number;
  missingCount: number;
  tracks: AnnotatedSpotifyTrack[];
} {
  const match = buildLibraryTrackMatcher();
  let inLibraryCount = 0;

  const annotated: AnnotatedSpotifyTrack[] = result.tracks.map((t) => {
    const hit = match(t.artist, t.title, t.query);
    if (hit) inLibraryCount++;
    return {
      ...t,
      alreadyInLibrary: Boolean(hit),
      trackId: hit?.id ?? null,
      existingQuality: hit?.quality || null
    };
  });

  return {
    playlistName: result.playlistName,
    source: result.source,
    total: annotated.length,
    inLibraryCount,
    missingCount: annotated.length - inLibraryCount,
    tracks: annotated
  };
}

export function syncSpotifyPlaylistToLibrary(
  name: string,
  tracks: Array<{ title?: string; artist?: string; query: string }>
): {
  playlistId: number;
  name: string;
  matched: number;
  total: number;
  missing: number;
} {
  const cleanName = name.trim() || 'Spotify Playlist';
  const match = buildLibraryTrackMatcher();
  const matchedIds: number[] = [];
  const seen = new Set<number>();

  for (const t of tracks) {
    const hit = match(t.artist || '', t.title || t.query, t.query);
    if (hit && !seen.has(hit.id)) {
      seen.add(hit.id);
      matchedIds.push(hit.id);
    }
  }

  const existing = db
    .prepare('SELECT id FROM playlists WHERE lower(name) = lower(?) LIMIT 1')
    .get(cleanName) as { id: number } | undefined;

  let playlistId: number;
  if (existing) {
    playlistId = existing.id;
    db.prepare('UPDATE playlists SET description = ? WHERE id = ?').run(
      `Synced from Spotify (${matchedIds.length}/${tracks.length} in library)`,
      playlistId
    );
    db.prepare('DELETE FROM playlist_tracks WHERE playlist_id = ?').run(playlistId);
  } else {
    const res = db
      .prepare('INSERT INTO playlists (name, description) VALUES (?, ?)')
      .run(cleanName, `Synced from Spotify (${matchedIds.length}/${tracks.length} in library)`);
    playlistId = Number(res.lastInsertRowid);
  }

  const ins = db.prepare(
    'INSERT OR IGNORE INTO playlist_tracks (playlist_id, track_id, position) VALUES (?, ?, ?)'
  );
  matchedIds.forEach((tid, idx) => ins.run(playlistId, tid, idx));

  return {
    playlistId,
    name: cleanName,
    matched: matchedIds.length,
    total: tracks.length,
    missing: Math.max(0, tracks.length - matchedIds.length)
  };
}
