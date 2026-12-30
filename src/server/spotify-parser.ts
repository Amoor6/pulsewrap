export interface SpotifyTrackEntry {
  title: string;
  artist: string;
  query: string;
  spotifyUrl: string | null;
  durationSec: number;
}

export interface SpotifyExtractResult {
  playlistName: string;
  source: 'url' | 'csv';
  tracks: SpotifyTrackEntry[];
}

export function parseSpotifyUrl(
  rawUrl: string
): { kind: 'playlist' | 'album' | 'track'; id: string } | null {
  const trimmed = (rawUrl || '').trim();
  if (!trimmed) return null;

  const webMatch = trimmed.match(
    /open\.spotify\.com\/(?:intl-[a-z-]+\/)?(?:embed\/)?(playlist|album|track)\/([A-Za-z0-9]{22})/i
  );
  if (webMatch) {
    return {
      kind: webMatch[1].toLowerCase() as 'playlist' | 'album' | 'track',
      id: webMatch[2]
    };
  }

  const uriMatch = trimmed.match(/spotify:(playlist|album|track):([A-Za-z0-9]{22})/i);
  if (uriMatch) {
    return {
      kind: uriMatch[1].toLowerCase() as 'playlist' | 'album' | 'track',
      id: uriMatch[2]
    };
  }

  return null;
}

function spotifyUriToUrl(uri?: string | null): string | null {
  if (!uri) return null;
  const trimmed = uri.trim();
  if (/^https?:\/\/open\.spotify\.com\/track\/[A-Za-z0-9]{22}/i.test(trimmed)) {
    return trimmed.split('?')[0];
  }
  const m = trimmed.match(/spotify:track:([A-Za-z0-9]{22})/i);
  if (m) return `https://open.spotify.com/track/${m[1]}`;
  if (/^[A-Za-z0-9]{22}$/.test(trimmed)) return `https://open.spotify.com/track/${trimmed}`;
  return null;
}

function findEntityWithTrackList(node: unknown): Record<string, unknown> | null {
  if (!node || typeof node !== 'object') return null;
  const obj = node as Record<string, unknown>;
  if (Array.isArray(obj.trackList)) {
    return obj;
  }
  for (const val of Object.values(obj)) {
    if (val && typeof val === 'object') {
      const hit = findEntityWithTrackList(val);
      if (hit) return hit;
    }
  }
  return null;
}

function cleanArtists(raw: string): string {
  return raw
    .replace(/\u00A0/g, ' ')
    .replace(/\s*;\s*/g, ', ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function parseSpotifyEmbedHtml(html: string): SpotifyExtractResult {
  const scriptMatch = html.match(
    /<script[^>]*id=["']__NEXT_DATA__["'][^>]*>([\s\S]*?)<\/script>/i
  );
  if (!scriptMatch) {
    throw new Error(
      'Could not read Spotify playlist data. Make sure the playlist is Public (or export a CSV via exportify.net).'
    );
  }

  const nextData = JSON.parse(scriptMatch[1]) as unknown;
  const entity = findEntityWithTrackList(nextData);
  if (!entity || !Array.isArray(entity.trackList)) {
    throw new Error(
      'No tracks found in Spotify embed response. If this is a private playlist, export it as CSV via exportify.net.'
    );
  }

  const playlistName =
    (typeof entity.name === 'string' && entity.name.trim()) ||
    (typeof entity.title === 'string' && entity.title.trim()) ||
    'Spotify Playlist';

  const tracks: SpotifyTrackEntry[] = [];
  const seen = new Set<string>();

  for (const item of entity.trackList as Array<Record<string, unknown>>) {
    if (!item || typeof item !== 'object') continue;
    const title = String(item.title || item.name || '').trim();
    if (!title) continue;

    let artist = '';
    if (typeof item.subtitle === 'string') {
      artist = cleanArtists(item.subtitle);
    } else if (Array.isArray(item.artists)) {
      artist = cleanArtists(
        item.artists
          .map((a) =>
            typeof a === 'string'
              ? a
              : typeof (a as { name?: string })?.name === 'string'
                ? (a as { name: string }).name
                : ''
          )
          .filter(Boolean)
          .join(', ')
      );
    }

    const primaryArtist = artist.split(',')[0]?.trim() || artist;
    const query = primaryArtist ? `${primaryArtist} - ${title}` : title;
    const dedupKey = query.toLowerCase();
    if (seen.has(dedupKey)) continue;
    seen.add(dedupKey);

    const durMs = typeof item.duration === 'number' ? item.duration : 0;
    tracks.push({
      title,
      artist: artist || 'Unknown Artist',
      query,
      spotifyUrl: spotifyUriToUrl(
        typeof item.uri === 'string' ? item.uri : typeof item.uid === 'string' ? item.uid : null
      ),
      durationSec: durMs > 1000 ? Math.round(durMs / 1000) : Math.round(durMs)
    });
  }

  return {
    playlistName,
    source: 'url',
    tracks
  };
}

function parseCsvRows(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let inQuotes = false;
  const input = text.replace(/^\uFEFF/, '');

  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (inQuotes) {
      if (ch === '"') {
        if (input[i + 1] === '"') {
          cell += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        cell += ch;
      }
    } else {
      if (ch === '"') {
        inQuotes = true;
      } else if (ch === ',') {
        row.push(cell);
        cell = '';
      } else if (ch === '\r') {
        // skip CR
      } else if (ch === '\n') {
        row.push(cell);
        if (row.some((c) => c.trim().length > 0)) rows.push(row);
        row = [];
        cell = '';
      } else {
        cell += ch;
      }
    }
  }
  row.push(cell);
  if (row.some((c) => c.trim().length > 0)) rows.push(row);
  return rows;
}

function prettifyCsvFilename(filename?: string): string {
  if (!filename) return 'Spotify Playlist';
  const base = filename.replace(/\.[^.]+$/, '').replace(/[_-]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!base) return 'Spotify Playlist';
  return base.replace(/\b\w/g, (c) => c.toUpperCase());
}

export function parseSpotifyCsv(csvText: string, filename?: string): SpotifyExtractResult {
  const rows = parseCsvRows(csvText);
  if (rows.length < 2) {
    throw new Error('CSV appears empty. Export a playlist CSV from exportify.net.');
  }

  const headers = rows[0].map((h) => h.trim().toLowerCase());
  const findCol = (candidates: string[]) =>
    headers.findIndex((h) => candidates.some((c) => h === c || h.includes(c)));

  const titleCol = findCol(['track name', 'song name', 'title', 'name']);
  const artistCol = findCol(['artist name(s)', 'artist name', 'artists', 'artist']);
  const uriCol = findCol(['track uri', 'spotify uri', 'track url', 'spotify url', 'spotify id']);
  const durCol = findCol(['duration (ms)', 'track duration (ms)', 'duration']);

  if (titleCol < 0) {
    throw new Error('Could not find a "Track Name" column in the CSV.');
  }

  const tracks: SpotifyTrackEntry[] = [];
  const seen = new Set<string>();

  for (let i = 1; i < rows.length; i++) {
    const cols = rows[i];
    const title = (cols[titleCol] || '').trim();
    if (!title) continue;
    const rawArtist = artistCol >= 0 ? cleanArtists(cols[artistCol] || '') : '';
    const primaryArtist = rawArtist.split(',')[0]?.trim() || rawArtist;
    const query = primaryArtist ? `${primaryArtist} - ${title}` : title;
    const dedupKey = query.toLowerCase();
    if (seen.has(dedupKey)) continue;
    seen.add(dedupKey);

    const rawUri = uriCol >= 0 ? cols[uriCol] : null;
    const rawDur = durCol >= 0 ? Number(cols[durCol] || 0) : 0;
    const durationSec =
      Number.isFinite(rawDur) && rawDur > 0
        ? rawDur > 1000
          ? Math.round(rawDur / 1000)
          : Math.round(rawDur)
        : 0;

    tracks.push({
      title,
      artist: rawArtist || 'Unknown Artist',
      query,
      spotifyUrl: spotifyUriToUrl(rawUri),
      durationSec
    });
  }

  return {
    playlistName: prettifyCsvFilename(filename),
    source: 'csv',
    tracks
  };
}
