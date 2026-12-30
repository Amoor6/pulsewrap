export interface ArtistRef {
  id: number;
  name: string;
}

export interface Track {
  id: number;
  title: string;
  artist_id: number;
  artist_name: string;
  artists?: ArtistRef[];
  album: string | null;
  album_artist?: string | null;
  album_artists?: ArtistRef[];
  genre: string | null;
  release_year: number | null;
  track_number?: number | null;
  disc_number?: number | null;
  duration_sec: number;
  file_size: number;
  cover_path: string | null;
  audio_quality?: string | null;
  source_origin: 'local' | 'telegram' | 'upload' | 'mpris';
  storage_provider?: 'local' | 's3';
  on_laptop?: number;
  laptop_pull_status?: 'pending' | 'downloading' | null;
  is_liked?: number;
  liked_at?: string | null;
  playable: number;
  has_lyrics?: number;
  play_count: number;
  listened_minutes: number;
  last_played_at?: string | null;
}

export interface LiveNowPlayingItem {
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

export interface Artist {
  id: number;
  name: string;
  image_path: string | null;
  track_count: number;
  playable_track_count?: number;
  play_count: number;
  listened_minutes: number;
}

export interface Playlist {
  id: number;
  name: string;
  description: string | null;
  cover_path: string | null;
  is_wrapped: number;
  wrapped_key: string | null;
  created_at: string;
  trackIds: number[];
}

export interface DeviceInfo {
  id: string;
  nickname: string;
  platform: string;
  last_synced_at: string;
  offline_track_count?: number;
  offline_audio_bytes?: number;
  offline_cover_bytes?: number;
  offline_lyrics_count?: number;
  storage_reported_at?: string | null;
}

export interface StorageOverview {
  ok: boolean;
  server: {
    hostname: string;
    musicDir: string;
    playableCount: number;
    totalAudioBytes: number;
    localCount?: number;
    localAudioBytes?: number;
    s3Count?: number;
    s3AudioBytes?: number;
    proxyCacheCount?: number;
    proxyCacheBytes?: number;
    s3Enabled?: boolean;
    s3Bucket?: string;
    s3Endpoint?: string;
    s3StreamMode?: 'redirect' | 'proxy';
    s3LastBackupAt?: string;
    coverCount: number;
    coverBytes: number;
    dbBytes: number;
    totalVaultBytes: number;
    formats: Array<{ quality: string; count: number; bytes: number }>;
  };
  devices: DeviceInfo[];
}

export interface MprisKnownPlayer {
  key: string;
  label: string;
  category: 'music' | 'messenger' | 'browser' | 'video';
}

export interface MprisConfigPayload {
  allowedPlayers: string[];
  ignoreUnknownArtist: boolean;
  ignoreVideoFiles: boolean;
  knownPlayers: MprisKnownPlayer[];
  seenPlayers: Array<{ key: string; label: string; lastSeenAt: number }>;
}

export interface LibraryPayload {
  tracks: Track[];
  artists: Artist[];
  playlists: Playlist[];
  devices: DeviceInfo[];
  countedReceiptIds?: string[];
  laptopConnected?: boolean;
}

export type StatsRange = 'today' | '7d' | '30d' | 'year' | 'all';

export interface DashboardStats {
  range: StatsRange;
  summary: {
    todayMinutes: number;
    todayPlays: number;
    rangeMinutes: number;
    rangeHours: number;
    rangePlays: number;
    uniqueArtists: number;
    uniqueTracks: number;
    offlinePercent: number;
    currentStreakDays: number;
    longestStreakDays: number;
  };
  dailyActivity: Array<{ day: string; minutes: number; plays: number }>;
  hourlyClock?: Array<{ hour: number; minutes: number }>;
  weekdayActivity?: Array<{ weekday: number; label: string; minutes: number; plays: number }>;
  topArtists: Array<{
    id: number;
    name: string;
    image_path: string | null;
    plays: number;
    minutes: number;
    track_count: number;
  }>;
  topTracks: Array<{
    id: number;
    title: string;
    artist_name: string;
    cover_path: string | null;
    duration_sec: number;
    has_file: number;
    plays: number;
    minutes: number;
  }>;
  topGenres: Array<{ genre: string; plays: number; minutes: number }>;
  deviceBreakdown: Array<{
    id: string;
    nickname: string;
    platform: string;
    player_app: string;
    plays: number;
    minutes: number;
  }>;
  recentSessions: Array<{
    uuid: string;
    track_id: number;
    title: string;
    artist_name: string;
    cover_path: string | null;
    device_nickname: string;
    player_app: string;
    started_at: string;
    active_seconds: number;
    counted_as_play: number;
    was_offline: number;
  }>;
}

export interface WrappedPeriodOption {
  key: string;
  label: string;
  kind: 'annual' | 'monthly';
  minutes: number;
  unlocked: boolean;
}

export interface WrappedPeriodsResponse {
  isWrappedSeason: boolean;
  annualWrappedMonth: number;
  annualWrappedDay: number;
  readyPeriod: WrappedPeriodOption | null;
  nextMonthly: {
    label: string;
    daysRemaining: number;
    unlockDate: string;
  };
  nextAnnual: {
    label: string;
    daysRemaining: number;
    unlockDate: string;
  };
  periods: WrappedPeriodOption[];
}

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
  offsetMs?: number;
}

export interface DuplicateTrackItem {
  id: number;
  title: string;
  artist_id: number;
  artist_name: string;
  album: string | null;
  cover_path: string | null;
  audio_quality: string | null;
  file_size: number;
  duration_sec: number;
  file_name: string;
  play_count: number;
}

export interface DuplicateGroup {
  normalized_title: string;
  recommendedId: number;
  tracks: DuplicateTrackItem[];
}

export interface WrappedReport {
  periodKey: string;
  periodTitle: string;
  totals: {
    totalMinutes: number;
    totalHours: number;
    totalPlays: number;
    uniqueArtists: number;
    uniqueTracks: number;
    daysListened: number;
    offlineMinutes: number;
    onlineMinutes: number;
    offlinePercent: number;
  };
  peakDay: { day: string; minutes: number; plays: number } | null;
  topArtists: Array<{
    id: number;
    name: string;
    image_path: string | null;
    plays: number;
    minutes: number;
    first_listened_day: string;
    favoriteTrack: { title: string; plays: number } | null;
  }>;
  topTracks: Array<{
    id: number;
    title: string;
    artist_name: string;
    cover_path: string | null;
    duration_sec: number;
    has_file: number;
    plays: number;
    minutes: number;
  }>;
  playlistTrackIds: number[];
  singleDayObsession: {
    track_id: number;
    title: string;
    artist_name: string;
    cover_path: string | null;
    day: string;
    plays_in_day: number;
    minutes_in_day: number;
  } | null;
  topGenres: Array<{ genre: string; plays: number; minutes: number }>;
  hourlyClock: Array<{ hour: number; minutes: number }>;
  persona: { title: string; subtitle: string };
  streaks: {
    currentStreakDays: number;
    longestStreakDays: number;
    longestStart: string | null;
    longestEnd: string | null;
  };
  devices: Array<{
    nickname: string;
    platform: string;
    player_app: string;
    plays: number;
    minutes: number;
  }>;
}
