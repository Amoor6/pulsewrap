import { db } from './db.js';
import { proxyFetchJson } from './net.js';

export interface LyricsCandidate {
  id: number;
  trackName: string;
  artistName: string;
  albumName: string | null;
  duration: number | null;
  instrumental: boolean;
  plainLyrics: string | null;
  syncedLyrics: string | null;
}

export interface TrackLyricsPayload {
  trackId: number;
  plainLyrics: string | null;
  syncedLyrics: string | null;
  source: string | null;
  offsetMs: number;
}

const LRCLIB_HEADERS = {
  'User-Agent': 'PulseWrap/1.1 (https://github.com/Amoor6/pulsewrap)'
};

export function getStoredLyrics(trackId: number): TrackLyricsPayload | null {
  const row = db
    .prepare('SELECT id, lyrics_plain, lyrics_synced, lyrics_source, lyrics_offset_ms FROM tracks WHERE id = ?')
    .get(trackId) as
    | {
        id: number;
        lyrics_plain: string | null;
        lyrics_synced: string | null;
        lyrics_source: string | null;
        lyrics_offset_ms: number | null;
      }
    | undefined;
  if (!row) return null;
  return {
    trackId: row.id,
    plainLyrics: row.lyrics_plain,
    syncedLyrics: row.lyrics_synced,
    source: row.lyrics_source,
    offsetMs: row.lyrics_offset_ms || 0
  };
}

export function saveLyricsOffset(trackId: number, offsetMs: number): number {
  const clamped = Math.max(-30000, Math.min(30000, Math.round(offsetMs)));
  db.prepare('UPDATE tracks SET lyrics_offset_ms = ? WHERE id = ?').run(clamped, trackId);
  return clamped;
}

export function saveTrackLyrics(
  trackId: number,
  plainLyrics: string | null,
  syncedLyrics: string | null,
  source: string
): void {
  db.prepare(`
    UPDATE tracks
    SET lyrics_plain = ?, lyrics_synced = ?, lyrics_source = ?
    WHERE id = ?
  `).run(plainLyrics?.trim() || null, syncedLyrics?.trim() || null, source, trackId);
}

export async function searchLrclib(params: {
  q?: string;
  trackName?: string;
  artistName?: string;
}): Promise<LyricsCandidate[]> {
  const qs = new URLSearchParams();
  if (params.q?.trim()) {
    qs.set('q', params.q.trim());
  } else {
    if (params.trackName?.trim()) qs.set('track_name', params.trackName.trim());
    if (params.artistName?.trim() && params.artistName.toLowerCase() !== 'unknown artist') {
      qs.set('artist_name', params.artistName.trim());
    }
  }
  if (!qs.toString()) return [];

  try {
    const res = await proxyFetchJson<Array<{
      id: number;
      trackName?: string;
      artistName?: string;
      albumName?: string;
      duration?: number;
      instrumental?: boolean;
      plainLyrics?: string | null;
      syncedLyrics?: string | null;
    }>>(`https://lrclib.net/api/search?${qs.toString()}`, {
      headers: LRCLIB_HEADERS,
      timeoutMs: 5500
    });
    if (!res.ok || !res.data) return [];
    const data = res.data;
    if (!Array.isArray(data)) return [];
    return data
      .filter((item) => Boolean(item.syncedLyrics || item.plainLyrics))
      .slice(0, 10)
      .map((item) => ({
        id: item.id,
        trackName: item.trackName || '',
        artistName: item.artistName || '',
        albumName: item.albumName || null,
        duration: typeof item.duration === 'number' ? item.duration : null,
        instrumental: Boolean(item.instrumental),
        plainLyrics: item.plainLyrics || null,
        syncedLyrics: item.syncedLyrics || null
      }));
  } catch {
    return [];
  }
}

export async function autoFetchTrackLyrics(trackId: number): Promise<TrackLyricsPayload | null> {
  const track = db
    .prepare(`
      SELECT t.id, t.title, t.album, t.duration_sec, t.lyrics_plain, t.lyrics_synced, t.lyrics_source, t.lyrics_offset_ms, a.name AS artist_name
      FROM tracks t
      JOIN artists a ON a.id = t.artist_id
      WHERE t.id = ?
    `)
    .get(trackId) as
    | {
        id: number;
        title: string;
        album: string | null;
        duration_sec: number;
        lyrics_plain: string | null;
        lyrics_synced: string | null;
        lyrics_source: string | null;
        lyrics_offset_ms: number | null;
        artist_name: string;
      }
    | undefined;

  if (!track) return null;

  // Return immediately if already stored
  if (track.lyrics_synced || track.lyrics_plain) {
    return {
      trackId: track.id,
      plainLyrics: track.lyrics_plain,
      syncedLyrics: track.lyrics_synced,
      source: track.lyrics_source,
      offsetMs: track.lyrics_offset_ms || 0
    };
  }

  const hasArtist = Boolean(track.artist_name && track.artist_name.toLowerCase() !== 'unknown artist');

  // 1. Try exact LRCLIB /api/get when artist & duration are known
  if (hasArtist) {
    try {
      const qs = new URLSearchParams({
        artist_name: track.artist_name,
        track_name: track.title
      });
      if (track.album) qs.set('album_name', track.album);
      if (track.duration_sec > 5) qs.set('duration', String(Math.round(track.duration_sec)));

      const res = await proxyFetchJson<{
        plainLyrics?: string | null;
        syncedLyrics?: string | null;
      }>(`https://lrclib.net/api/get?${qs.toString()}`, {
        headers: LRCLIB_HEADERS,
        timeoutMs: 4500
      });
      if (res.ok && res.data) {
        const hit = res.data;
        if (hit.syncedLyrics || hit.plainLyrics) {
          saveTrackLyrics(trackId, hit.plainLyrics || null, hit.syncedLyrics || null, 'lrclib');
          return {
            trackId,
            plainLyrics: hit.plainLyrics || null,
            syncedLyrics: hit.syncedLyrics || null,
            source: 'lrclib',
            offsetMs: track.lyrics_offset_ms || 0
          };
        }
      }
    } catch {
      // fall through to search
    }
  }

  // 2. Fallback to fuzzy search
  const candidates = await searchLrclib(
    hasArtist
      ? { trackName: track.title, artistName: track.artist_name }
      : { q: track.title }
  );

  if (candidates.length > 0) {
    // Prefer synced lyrics with closest duration if available
    const sorted = [...candidates].sort((a, b) => {
      const aSynced = a.syncedLyrics ? 1 : 0;
      const bSynced = b.syncedLyrics ? 1 : 0;
      if (aSynced !== bSynced) return bSynced - aSynced;
      if (track.duration_sec > 5 && a.duration && b.duration) {
        return Math.abs(a.duration - track.duration_sec) - Math.abs(b.duration - track.duration_sec);
      }
      return 0;
    });
    const best = sorted[0];
    saveTrackLyrics(trackId, best.plainLyrics, best.syncedLyrics, 'lrclib');
    return {
      trackId,
      plainLyrics: best.plainLyrics,
      syncedLyrics: best.syncedLyrics,
      source: 'lrclib',
      offsetMs: track.lyrics_offset_ms || 0
    };
  }

  return {
    trackId,
    plainLyrics: null,
    syncedLyrics: null,
    source: null,
    offsetMs: track.lyrics_offset_ms || 0
  };
}
