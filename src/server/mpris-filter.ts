export type MprisPlayerCategory = 'music' | 'messenger' | 'browser' | 'video';

export interface KnownMprisPlayer {
  key: string;
  label: string;
  category: MprisPlayerCategory;
}

export interface MprisFilterConfig {
  allowedPlayers: string[];
  ignoreUnknownArtist: boolean;
  ignoreVideoFiles: boolean;
}

export const DEFAULT_MPRIS_ALLOWED_PLAYERS: string[] = [
  'spotify',
  'amberol',
  'g4music',
  'lollypop',
  'strawberry',
  'elisa',
  'rhythmbox',
  'audacious',
  'cmus',
  'mpd',
  'telegram'
];

export const KNOWN_MPRIS_PLAYERS: KnownMprisPlayer[] = [
  { key: 'spotify', label: 'Spotify', category: 'music' },
  { key: 'amberol', label: 'Amberol', category: 'music' },
  { key: 'g4music', label: 'Gapless', category: 'music' },
  { key: 'lollypop', label: 'Lollypop', category: 'music' },
  { key: 'strawberry', label: 'Strawberry', category: 'music' },
  { key: 'elisa', label: 'Elisa', category: 'music' },
  { key: 'rhythmbox', label: 'Rhythmbox', category: 'music' },
  { key: 'audacious', label: 'Audacious', category: 'music' },
  { key: 'cmus', label: 'cmus', category: 'music' },
  { key: 'mpd', label: 'MPD', category: 'music' },
  { key: 'telegram', label: 'Telegram Desktop', category: 'messenger' },
  { key: 'chromium', label: 'Chromium / Chrome', category: 'browser' },
  { key: 'firefox', label: 'Firefox', category: 'browser' },
  { key: 'brave', label: 'Brave', category: 'browser' },
  { key: 'zen', label: 'Zen Browser', category: 'browser' },
  { key: 'edge', label: 'Edge', category: 'browser' },
  { key: 'omaview', label: 'Omaview', category: 'video' },
  { key: 'vlc', label: 'VLC', category: 'video' },
  { key: 'mpv', label: 'MPV', category: 'video' }
];

const LABEL_BY_KEY = new Map<string, string>(KNOWN_MPRIS_PLAYERS.map((p) => [p.key, p.label]));

const VIDEO_EXT_RE = /\.(?:mp4|mkv|mov|avi|wmv|flv|m4v|ts|mpg|mpeg|3gp|ogv)$/i;
const AUDIO_EXT_RE = /\.(?:mp3|flac|m4a|aac|ogg|opus|wav|webm)$/i;
const SHORTS_RE = /#shorts\b/i;
const NUMBERED_COURSE_RE = /^\d{1,3}\s*[.)]\s+/;
const MESSENGER_TITLE_RE = /^(?:bale web|telegram web|whatsapp web|discord)$/i;

export function normalizePlayerKey(rawOrPretty: string): string {
  const clean = (rawOrPretty || '')
    .trim()
    .replace(/^org\.mpris\.MediaPlayer2\./i, '')
    .split('.instance')[0]
    .trim()
    .toLowerCase();

  if (!clean) return 'unknown';
  if (/^mpris_[0-9a-f]{8,}$/.test(clean)) return 'mpris-anonymous';

  if (clean.includes('amberol')) return 'amberol';
  if (clean.includes('g4music') || clean.includes('gapless')) return 'g4music';
  if (clean.includes('lollypop')) return 'lollypop';
  if (clean.includes('strawberry')) return 'strawberry';
  if (clean.includes('elisa')) return 'elisa';
  if (clean.includes('rhythmbox')) return 'rhythmbox';
  if (clean.includes('audacious')) return 'audacious';
  if (clean.includes('cmus')) return 'cmus';
  if (clean === 'mpd' || clean.includes('.mpd')) return 'mpd';
  if (clean.includes('spotify')) return 'spotify';
  if (clean.includes('telegram')) return 'telegram';
  if (clean.includes('omaview')) return 'omaview';
  if (clean === 'vlc' || clean.includes('.vlc') || clean.includes('vlc')) return 'vlc';
  if (clean === 'mpv' || clean.includes('.mpv') || clean.includes('mpv')) return 'mpv';
  if (clean.includes('firefox')) return 'firefox';
  if (clean.includes('brave')) return 'brave';
  if (clean.includes('zen')) return 'zen';
  if (clean.includes('edge')) return 'edge';
  if (clean.includes('chromium') || clean.includes('chrome') || clean.includes('plasma-browser')) {
    return 'chromium';
  }

  const segs = clean.split('.');
  return segs[segs.length - 1] || clean;
}

export function formatPrettyPlayerName(raw: string): string {
  const key = normalizePlayerKey(raw);
  const known = LABEL_BY_KEY.get(key);
  if (known) return known;
  if (key === 'mpris-anonymous') return 'Anonymous Player';
  return key.charAt(0).toUpperCase() + key.slice(1);
}

function getDecodedFilePath(fileUrl: string): string {
  if (!fileUrl) return '';
  try {
    if (fileUrl.startsWith('file://')) {
      return decodeURIComponent(new URL(fileUrl).pathname);
    }
    return decodeURIComponent(fileUrl.split('?')[0].split('#')[0]);
  } catch {
    return fileUrl;
  }
}

export function isVideoMedia(title: string, fileUrl: string): boolean {
  const decodedPath = getDecodedFilePath(fileUrl);
  if (VIDEO_EXT_RE.test(decodedPath)) return true;
  if (VIDEO_EXT_RE.test((title || '').trim())) return true;
  if (SHORTS_RE.test(title || '')) return true;
  return false;
}

function isLocalAudioFileUrl(fileUrl: string): boolean {
  if (!fileUrl || !fileUrl.startsWith('file://')) return false;
  const decodedPath = getDecodedFilePath(fileUrl);
  return AUDIO_EXT_RE.test(decodedPath);
}

function hasClearArtistTitleSplit(title: string): boolean {
  const trimmed = (title || '').trim();
  if (!trimmed) return false;
  if (MESSENGER_TITLE_RE.test(trimmed)) return false;
  if (NUMBERED_COURSE_RE.test(trimmed)) return false;
  const parts = trimmed.split(/\s+[-–—]\s+/);
  if (parts.length < 2) return false;
  const left = parts[0].trim();
  const right = parts.slice(1).join(' - ').trim();
  return left.length >= 2 && right.length >= 2;
}

export function shouldTrackMprisPlayback(input: {
  playerRaw: string;
  artist: string;
  title: string;
  album?: string;
  fileUrl?: string;
  config: MprisFilterConfig;
}): { allowed: boolean; reason?: string; playerKey: string } {
  const playerKey = normalizePlayerKey(input.playerRaw);
  const artist = (input.artist || '').trim();
  const title = (input.title || '').trim();
  const album = (input.album || '').trim();
  const fileUrl = (input.fileUrl || '').trim();

  // Anti-Double-Count Guard: never log PulseWrap's own tab playback
  if (
    album.includes('PulseWrap') ||
    title.includes('PulseWrap') ||
    fileUrl.includes(':4580') ||
    fileUrl.includes(':4583') ||
    artist.toLowerCase() === 'pulsewrap'
  ) {
    return { allowed: false, reason: 'pulsewrap-self', playerKey };
  }

  // Always drop anonymous Mpris_<hex> instances (typically Chromium/Electron video tabs)
  if (playerKey === 'mpris-anonymous') {
    return { allowed: false, reason: 'anonymous-player', playerKey };
  }

  const allowedSet = new Set(input.config.allowedPlayers.map((k) => normalizePlayerKey(k)));
  if (!allowedSet.has(playerKey)) {
    return { allowed: false, reason: 'player-not-allowed', playerKey };
  }

  if (input.config.ignoreVideoFiles && isVideoMedia(title, fileUrl)) {
    return { allowed: false, reason: 'video-file', playerKey };
  }

  if (input.config.ignoreUnknownArtist) {
    const artistLower = artist.toLowerCase();
    const isUnknown = !artistLower || artistLower === 'unknown artist';
    if (isUnknown) {
      if (isLocalAudioFileUrl(fileUrl)) {
        return { allowed: true, playerKey };
      }
      if (hasClearArtistTitleSplit(title)) {
        return { allowed: true, playerKey };
      }
      return { allowed: false, reason: 'unknown-artist', playerKey };
    }
  }

  return { allowed: true, playerKey };
}
