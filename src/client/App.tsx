import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowDown,
  ArrowUp,
  BarChart3,
  Camera,
  Check,
  CheckCircle2,
  CheckSquare,
  ChevronDown,
  Clock,
  Cloud,
  CloudDownload,
  Copy,
  Disc3,
  Download,
  Edit3,
  Flame,
  FolderSync,
  HardDriveDownload,
  Heart,
  Laptop,
  Library,
  ListEnd,
  ListMusic,
  ListPlus,
  Loader2,
  Lock,
  Mic2,
  Moon,
  MoreHorizontal,
  Pause,
  Pencil,
  Play,
  Plus,
  Repeat,
  Repeat1,
  RefreshCw,
  Search,
  Send,
  Settings,
  Shuffle,
  SkipBack,
  SkipForward,
  SlidersHorizontal,
  Sparkles,
  Square,
  Trash2,
  Upload,
  UserPlus,
  Users,
  Volume1,
  Volume2,
  VolumeX,
  WifiOff,
  X
} from 'lucide-react';
import type { DuplicateGroup, LibraryPayload, Track } from './types';
import {
  downloadTrackForOffline,
  flushPendingLikes,
  flushPendingUploads,
  flushQueuedSessions,
  getCachedCoverUrl,
  getOfflineAudioEntry,
  getOfflineStorageSummary,
  getOfflineTrackIds,
  getPendingLikes,
  getQueuedSessions,
  getPendingUploadCount,
  loadCatalogCache,
  queueFilesForUpload,
  queueLikeChange,
  removeTrackFromOffline,
  reportDeviceStorageToServer,
  saveCatalogCache,
  saveQueuedSession,
  deleteQueuedSession,
  recoverOrphanedSessions,
  sessionOwner,
  syncAllCatalogCovers,
  type QueuedPlaySession
} from './offlineDb';
import { listenedSeconds, type ListeningSample } from './listeningClock';
import {
  applyEqToAudioElement,
  EQ_BANDS,
  EQ_PRESETS,
  isIOSDevice,
  loadEqConfig,
  resumeEqContextIfAttached,
  saveEqConfig,
  type EqConfig,
  type EqPresetId
} from './audioEq';
import {
  apiFetch,
  apiUrl,
  discoverServerConnection,
  getActiveConnectionLabel,
  isPublicDomainHost,
  onAuthRequired
} from './serverConnection';
import { AlbumsView } from './components/AlbumsView';
import { ArtistsView } from './components/ArtistsView';
import { AssignArtistModal } from './components/AssignArtistModal';
import { CoverArt } from './components/CoverArt';
import { DashboardView } from './components/DashboardView';
import { DuplicatesModal } from './components/DuplicatesModal';
import { LyricsPanel } from './components/LyricsPanel';
import { QueueDrawer } from './components/QueueDrawer';
import { SongRow } from './components/SongRow';
import { SettingsView } from './components/SettingsView';
import { TagEditorModal } from './components/TagEditorModal';
import { TelegramView } from './components/TelegramView';
import { ToastViewport, type ToastMessage } from './components/Toast';
import { WrappedModal } from './components/WrappedModal';

type TabKey = 'library' | 'artists' | 'telegram' | 'dashboard' | 'settings';
type SourceFilter = 'all' | 'offline' | 'telegram' | 'local' | 'on_laptop' | 'cloud_only';

const TRACK_SORTS = {
  manual: 'Default order',
  title: 'Title A–Z',
  artist: 'Artist A–Z',
  album: 'Album A–Z',
  mostPlayed: 'Most played',
  shortest: 'Shortest first',
  longest: 'Longest first'
};
type TrackSort = keyof typeof TRACK_SORTS;
type PlaylistSort = 'recent' | 'name' | 'size';
const nameOrder = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
const trackComparators: Record<Exclude<TrackSort, 'manual'>, (a: Track, b: Track) => number> = {
  title: (a, b) => nameOrder.compare(a.title, b.title),
  artist: (a, b) => nameOrder.compare(a.artist_name, b.artist_name),
  album: (a, b) => nameOrder.compare(a.album || '', b.album || ''),
  mostPlayed: (a, b) => b.play_count - a.play_count,
  shortest: (a, b) => a.duration_sec - b.duration_sec,
  longest: (a, b) => b.duration_sec - a.duration_sec
};

const ALLOWED_UPLOAD_EXT = /\.(mp3|flac|m4a|aac|ogg|opus|wav|webm)$/i;
const PLAYBACK_STATE_KEY = 'pulsewrap_playback_state';
const AUTO_OFFLINE_KEY = 'pulsewrap_auto_offline_targets';

const PLAYBACK_RATES = [0.75, 1, 1.25, 1.5, 2] as const;

interface PersistedPlaybackState {
  trackId: number;
  currentTime: number;
  queueIds: number[];
  upNext: number[];
  shuffle: boolean;
  repeatMode: 'off' | 'all' | 'one';
  volume: number;
  muted: boolean;
  playbackRate?: number;
}

function loadPersistedPlayback(): PersistedPlaybackState | null {
  try {
    const raw = localStorage.getItem(PLAYBACK_STATE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<PersistedPlaybackState>;
    if (!parsed || typeof parsed.trackId !== 'number') return null;
    return {
      trackId: parsed.trackId,
      currentTime: Number.isFinite(parsed.currentTime) ? Math.max(0, parsed.currentTime!) : 0,
      queueIds: Array.isArray(parsed.queueIds) ? parsed.queueIds.filter((n) => typeof n === 'number') : [],
      upNext: Array.isArray(parsed.upNext) ? parsed.upNext.filter((n) => typeof n === 'number') : [],
      shuffle: Boolean(parsed.shuffle),
      repeatMode: parsed.repeatMode === 'all' || parsed.repeatMode === 'one' ? parsed.repeatMode : 'off',
      volume: typeof parsed.volume === 'number' && Number.isFinite(parsed.volume)
        ? Math.min(1, Math.max(0, parsed.volume))
        : 1,
      muted: Boolean(parsed.muted),
      playbackRate: typeof parsed.playbackRate === 'number' && PLAYBACK_RATES.includes(parsed.playbackRate as (typeof PLAYBACK_RATES)[number])
        ? parsed.playbackRate
        : 1
    };
  } catch {
    return null;
  }
}

function loadAutoOfflineTargets(): Set<string> {
  try {
    const raw = localStorage.getItem(AUTO_OFFLINE_KEY);
    if (!raw) return new Set();
    const arr = JSON.parse(raw);
    return new Set(Array.isArray(arr) ? arr.filter((x): x is string => typeof x === 'string') : []);
  } catch {
    return new Set();
  }
}

function formatCountdown(sec: number): string {
  const clamped = Math.max(0, Math.ceil(sec));
  const m = Math.floor(clamped / 60);
  const s = clamped % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

function formatTime(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0) return '0:00';
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${m}:${String(s).padStart(2, '0')}`;
}

function formatBytes(bytes: number): string {
  if (bytes === 0) return '0 MB';
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function qualityBadgeClass(q: string): string {
  const up = q.toUpperCase();
  if (up.includes('FLAC') || up.includes('WAV') || up.includes('HI-RES')) {
    return 'bg-amber-500/15 text-amber-300 border border-amber-500/25';
  }
  const m = up.match(/(\d+)K/);
  const kbps = m ? Number(m[1]) : 0;
  if (kbps >= 256 || (up.includes('OPUS') && kbps >= 128)) {
    return 'bg-indigo-500/15 text-indigo-300 border border-indigo-500/25';
  }
  return 'bg-zinc-800/90 text-zinc-400 border border-zinc-700/60';
}

function makeUuid(): string {
  if (typeof crypto !== 'undefined' && crypto.randomUUID) return crypto.randomUUID();
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    return (c === 'x' ? r : (r & 0x3) | 0x8).toString(16);
  });
}

export function App() {
  const [tab, setTab] = useState<TabKey>('library');
  const [catalog, setCatalog] = useState<LibraryPayload>({
    tracks: [],
    artists: [],
    playlists: [],
    devices: []
  });
  const [isOnline, setIsOnline] = useState<boolean>(navigator.onLine);
  const [connectionLabel, setConnectionLabel] = useState<string>(() => getActiveConnectionLabel());
  const [authLocked, setAuthLocked] = useState(false);
  const [authOfflineBypass, setAuthOfflineBypass] = useState(false);
  const [loginPassword, setLoginPassword] = useState('');
  const [loginError, setLoginError] = useState<string | null>(null);
  const [loginBusy, setLoginBusy] = useState(false);
  const [search, setSearch] = useState('');
  const [sourceFilter, setSourceFilter] = useState<SourceFilter>('all');
  const [librarySubView, setLibrarySubView] = useState<'songs' | 'albums'>('songs');
  const [selectedPlaylistId, setSelectedPlaylistId] = useState<number | 'liked' | 'recent' | 'top' | 'gems' | null>(null);
  const [genreFilter, setGenreFilter] = useState<string>('all');
  const [eqConfig, setEqConfig] = useState<EqConfig>(() => loadEqConfig());
  const [eqOpen, setEqOpen] = useState(false);
  const desktopEqSupported = useMemo(() => !isIOSDevice(), []);
  const preloadAudioRef = useRef<HTMLAudioElement | null>(null);
  const preloadedTrackRef = useRef<{ trackId: number; blobUrl: string | null } | null>(null);
  const [selectMode, setSelectMode] = useState(false);
  const [selectedTrackIds, setSelectedTrackIds] = useState<Set<number>>(new Set());
  const [batchPlaylistPickerOpen, setBatchPlaylistPickerOpen] = useState(false);
  const [batchConfirmDelete, setBatchConfirmDelete] = useState(false);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const [pendingLikes, setPendingLikes] = useState<Map<number, boolean>>(new Map());
  const [autoOfflineTargets, setAutoOfflineTargets] = useState<Set<string>>(() => loadAutoOfflineTargets());
  const autoSyncRunningRef = useRef(false);
  const [trackSorts, setTrackSorts] = useState<Record<string, TrackSort>>(() => {
    try {
      return JSON.parse(localStorage.getItem('pulsewrap_track_sorts') || '{}') ?? {};
    } catch {
      return {};
    }
  });
  const [playlistSort, setPlaylistSort] = useState<PlaylistSort>(() =>
    (localStorage.getItem('pulsewrap_playlist_sort') as PlaylistSort | null) ?? 'recent'
  );
  const sortKey = selectedPlaylistId ?? 'library';
  const sortPreference = trackSorts[sortKey];
  const trackSort = Object.hasOwn(TRACK_SORTS, sortPreference ?? '') ? sortPreference : 'manual';

  // Toasts
  const [toasts, setToasts] = useState<ToastMessage[]>([]);
  const notify = useCallback((kind: ToastMessage['kind'], text: string) => {
    const id = Date.now() + Math.random();
    setToasts((prev) => [...prev.slice(-2), { id, kind, text }]);
    setTimeout(() => {
      setToasts((prev) => prev.filter((t) => t.id !== id));
    }, 3400);
  }, []);

  // Offline storage & sync queue state
  const [offlineIds, setOfflineIds] = useState<Set<number>>(new Set());
  const [offlineSummary, setOfflineSummary] = useState<{ count: number; totalBytes: number }>({
    count: 0,
    totalBytes: 0
  });
  const [downloadingIds, setDownloadingIds] = useState<Set<number>>(new Set());
  const [batchProgress, setBatchProgress] = useState<{ done: number; total: number } | null>(null);
  const [queuedSessions, setQueuedSessions] = useState<QueuedPlaySession[]>([]);
  const refreshChain = useRef(Promise.resolve());
  const [refreshing, setRefreshing] = useState(false);
  const servedCatalog = useRef(false);
  const lastLibraryRefresh = useRef(0);
  const [pendingUploads, setPendingUploads] = useState<number>(0);
  const [uploadProgress, setUploadProgress] = useState<{ done: number; total: number } | null>(null);
  const [uploadingPlaylistCover, setUploadingPlaylistCover] = useState(false);

  // Player state
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const activeBlobUrlRef = useRef<string | null>(null);
  const [queueIds, setQueueIds] = useState<number[]>([]);
  const [upNext, setUpNext] = useState<number[]>([]);
  const [upNextOpen, setUpNextOpen] = useState(false);
  const playRequest = useRef(0);
  const queueCursor = useRef<number | null>(null);
  const [currentTrackId, setCurrentTrackId] = useState<number | null>(null);
  const currentTrackIdRef = useRef<number | null>(null);
  currentTrackIdRef.current = currentTrackId;
  const [updateAvailable, setUpdateAvailable] = useState(false);
  const hadSwControllerRef = useRef<boolean>(
    typeof navigator !== 'undefined' && 'serviceWorker' in navigator && Boolean(navigator.serviceWorker.controller)
  );
  const reloadingForUpdateRef = useRef(false);
  const [isPlaying, setIsPlaying] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [shuffle, setShuffle] = useState(() => loadPersistedPlayback()?.shuffle ?? false);
  const [repeatMode, setRepeatMode] = useState<'off' | 'all' | 'one'>(
    () => loadPersistedPlayback()?.repeatMode ?? 'off'
  );
  const [volume, setVolume] = useState<number>(() => loadPersistedPlayback()?.volume ?? 1);
  const [muted, setMuted] = useState<boolean>(() => loadPersistedPlayback()?.muted ?? false);
  const [playbackRate, setPlaybackRate] = useState<number>(() => loadPersistedPlayback()?.playbackRate ?? 1);
  const [nowPlayingExpanded, setNowPlayingExpanded] = useState(false);
  const [nowPlayingTab, setNowPlayingTab] = useState<'player' | 'lyrics'>('player');
  const npSheetSwipeRef = useRef<{ x: number; y: number } | null>(null);
  const npArtSwipeRef = useRef<{ x: number; y: number } | null>(null);
  const restoredPlaybackRef = useRef(false);
  const pendingRestoreTimeRef = useRef<number | null>(null);
  const lastPersistMsRef = useRef(0);

  // Sleep Timer state
  const [sleepTimerMode, setSleepTimerMode] = useState<'off' | 'countdown' | 'end_of_track'>('off');
  const [sleepTimerRemainingSec, setSleepTimerRemainingSec] = useState(0);
  const [sleepTimerOpen, setSleepTimerOpen] = useState(false);
  const sleepTimerEndMsRef = useRef<number | null>(null);
  const sleepFadeActiveRef = useRef(false);

  // Active listening telemetry session
  const sessionRef = useRef<QueuedPlaySession | null>(null);
  const listeningSample = useRef<ListeningSample | null>(null);
  const offlineRef = useRef(!navigator.onLine);
  const [liveSessionSec, setLiveSessionSec] = useState(0);
  const [statsRefreshCounter, setStatsRefreshCounter] = useState(0);

  // Modals & sheets
  const [actionTrack, setActionTrack] = useState<Track | null>(null);
  const [playlistActionOnly, setPlaylistActionOnly] = useState(false);
  const menuSwipeStart = useRef<number | null>(null);
  const menuPointerStartedInside = useRef(false);
  const openTrackMenu = (track: Track, playlistOnly = false) => {
    menuPointerStartedInside.current = false;
    setPlaylistActionOnly(playlistOnly);
    setActionTrack(track);
  };
  useEffect(() => {
    if (!actionTrack && !upNextOpen && !sleepTimerOpen && !eqOpen) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      setActionTrack(null);
      setUpNextOpen(false);
      setSleepTimerOpen(false);
      setEqOpen(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [actionTrack, upNextOpen, sleepTimerOpen, eqOpen]);
  const [editingTrack, setEditingTrack] = useState<Track | null>(null);
  const [assigningArtistTrack, setAssigningArtistTrack] = useState<Track | null>(null);
  const [selectedArtistId, setSelectedArtistId] = useState<number | null>(null);
  const [wrappedOpen, setWrappedOpen] = useState(false);
  const [wrappedInitialPeriod, setWrappedInitialPeriod] = useState<string | undefined>(undefined);
  const [uploading, setUploading] = useState(false);
  const [rescanning, setRescanning] = useState(false);
  const [playlistModalOpen, setPlaylistModalOpen] = useState(false);
  const [newPlaylistName, setNewPlaylistName] = useState('');
  const [playlistError, setPlaylistError] = useState<string | null>(null);
  const [renamingPlaylistId, setRenamingPlaylistId] = useState<number | null>(null);
  const [renamePlaylistDraft, setRenamePlaylistDraft] = useState('');
  const [addSongsModalOpen, setAddSongsModalOpen] = useState(false);
  const [addSongsSearch, setAddSongsSearch] = useState('');
  const [duplicateGroups, setDuplicateGroups] = useState<DuplicateGroup[]>([]);
  const [duplicatesOpen, setDuplicatesOpen] = useState(false);

  const refreshOfflineState = useCallback(async () => {
    const [ids, summary, pending, uploads, likes] = await Promise.all([
      getOfflineTrackIds(),
      getOfflineStorageSummary(),
      getQueuedSessions(),
      getPendingUploadCount(),
      getPendingLikes()
    ]);
    setOfflineIds(ids);
    setOfflineSummary(summary);
    setQueuedSessions(pending);
    setPendingUploads(uploads);
    setPendingLikes(new Map(likes.map((l) => [l.trackId, l.liked])));
  }, []);

  useEffect(() => {
    return onAuthRequired(() => {
      setAuthLocked(true);
    });
  }, []);

  const handlePasscodeLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!loginPassword) return;
    setLoginBusy(true);
    setLoginError(null);
    try {
      const res = await apiFetch('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: loginPassword })
      });
      const json = (await res.json().catch(() => ({}))) as { ok?: boolean; error?: string };
      if (!res.ok || !json.ok) {
        setLoginError(json.error || 'Invalid password.');
        return;
      }
      setAuthLocked(false);
      setAuthOfflineBypass(false);
      offlineRef.current = false;
      setIsOnline(true);
      setLoginPassword('');
      void loadLibrary();
      setStatsRefreshCounter((count) => count + 1);
    } catch {
      setLoginError('Could not reach server.');
    } finally {
      setLoginBusy(false);
    }
  };

  const checkServerConnection = useCallback(async (): Promise<boolean> => {
    const info = await discoverServerConnection();
    offlineRef.current = !info.reachable;
    setIsOnline(info.reachable);
    setConnectionLabel(info.label);
    if (info.reachable) {
      try {
        const res = await apiFetch('/api/auth/status', {
          cache: 'no-store',
          signal: AbortSignal.timeout(3000)
        });
        if (res.ok) {
          const auth = (await res.json()) as { authEnabled?: boolean; authenticated?: boolean };
          if (auth.authEnabled && !auth.authenticated) {
            setAuthLocked(true);
            return false;
          }
          setAuthLocked(false);
        }
      } catch {
        // leave current auth state unchanged on transient error
      }
    }
    return info.reachable;
  }, []);

  const refreshLibrary = useCallback((syncPlays: boolean, force: boolean) => {
    const update = async () => {
      await recoverOrphanedSessions();
      if (!servedCatalog.current) {
        const cached = await loadCatalogCache();
        if (cached) setCatalog(cached);
      }
      if (!await checkServerConnection()) {
        await refreshOfflineState();
        return;
      }

      const syncedLikes = await flushPendingLikes();
      const synced = syncPlays ? await flushQueuedSessions() : 0;
      if (synced > 0) setStatsRefreshCounter((count) => count + 1);
      if (force || synced > 0 || syncedLikes > 0 || Date.now() - lastLibraryRefresh.current >= 60000) {
        const receiptIds = (await getQueuedSessions())
          .filter((session) => session.activeSeconds >= 30)
          .map((session) => session.uuid);
        const res = await apiFetch('/api/library', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ receiptIds }),
          signal: AbortSignal.timeout(4500)
        });
        if (!res.ok) throw new Error('Could not refresh library');
        const data = await res.json() as LibraryPayload;
        await saveCatalogCache(data);
        servedCatalog.current = true;
        lastLibraryRefresh.current = Date.now();
        setCatalog(data);
        // Quietly background-cache all track, artist, and playlist cover art in IndexedDB
        const coverNames = [
          ...data.tracks.map((t) => t.cover_path),
          ...data.artists.map((a) => a.image_path),
          ...data.playlists.map((p) => p.cover_path)
        ];
        void syncAllCatalogCovers(coverNames);
      }
      await refreshOfflineState();
      void reportDeviceStorageToServer();
    };
    const refresh = refreshChain.current.then(async () => {
      if (navigator.locks) await navigator.locks.request('pulsewrap-sync-library', update);
      else await update();
    }).catch(() => {
      // The next reconnect, visibility change or periodic sync retries saved receipts.
    });
    refreshChain.current = refresh;
    return refresh;
  }, [checkServerConnection, refreshOfflineState]);

  const loadDuplicates = useCallback(async () => {
    if (offlineRef.current) return;
    try {
      const res = await apiFetch('/api/duplicates', { signal: AbortSignal.timeout(4500) });
      if (res.ok) {
        const data = await res.json() as { groups?: DuplicateGroup[] };
        setDuplicateGroups(data.groups || []);
      }
    } catch {
      // Duplicate suggestions can wait until the next library refresh.
    }
  }, []);

  const loadLibrary = useCallback(async () => {
    await refreshLibrary(false, true);
    await loadDuplicates();
  }, [loadDuplicates, refreshLibrary]);

  const refreshPlays = useCallback(() => refreshLibrary(true, false), [refreshLibrary]);

  const handleRefresh = async () => {
    setRefreshing(true);
    try {
      await refreshLibrary(true, true);
      setStatsRefreshCounter((count) => count + 1);
    } finally {
      setRefreshing(false);
    }
  };

  useEffect(() => {
    if (!('serviceWorker' in navigator)) return;
    const onControllerChange = () => {
      if (!hadSwControllerRef.current) {
        hadSwControllerRef.current = true;
        return;
      }
      const audio = audioRef.current;
      if (!currentTrackIdRef.current && (!audio || audio.paused)) {
        if (!reloadingForUpdateRef.current) {
          reloadingForUpdateRef.current = true;
          window.location.reload();
        }
      } else {
        setUpdateAvailable(true);
      }
    };
    navigator.serviceWorker.addEventListener('controllerchange', onControllerChange);
    return () => navigator.serviceWorker.removeEventListener('controllerchange', onControllerChange);
  }, []);

  useEffect(() => {
    let syncingUploads = false;
    const sync = async (reconnect = false) => {
      await refreshLibrary(true, reconnect);
      if (offlineRef.current || syncingUploads) return;
      syncingUploads = true;
      try {
        const { uploaded } = await flushPendingUploads(
          (done, total) => setUploadProgress(done < total ? { done, total } : null)
        );
        if (uploaded > 0) {
          await loadLibrary();
          notify('success', `Synced ${uploaded} queued ${uploaded === 1 ? 'upload' : 'uploads'} to your laptop!`);
        }
      } finally {
        syncingUploads = false;
        setUploadProgress(null);
      }
    };

    void sync(true).then(loadDuplicates);
    const onOnline = () => void sync(true);
    const onOffline = () => {
      offlineRef.current = true;
      if (sessionRef.current) sessionRef.current.wasOffline = true;
      setIsOnline(false);
    };
    const onVisibility = () => {
      if (document.visibilityState === 'visible') void sync();
    };
    window.addEventListener('online', onOnline);
    window.addEventListener('offline', onOffline);
    document.addEventListener('visibilitychange', onVisibility);
    const syncTimer = setInterval(() => void sync(), 15000);
    return () => {
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOffline);
      document.removeEventListener('visibilitychange', onVisibility);
      clearInterval(syncTimer);
    };
  }, [loadDuplicates, loadLibrary, notify, refreshLibrary]);

  const confirmed = useMemo(() => new Set(catalog.countedReceiptIds), [catalog.countedReceiptIds]);
  const pendingReceipts = queuedSessions.filter((session) =>
    session.activeSeconds >= 1 && !confirmed.has(session.uuid)
  ).length;
  const pendingCounts = useMemo(() => {
    const counts = new Map<number, number>();
    for (const session of queuedSessions) {
      if (session.activeSeconds >= 30 && !confirmed.has(session.uuid)) {
        counts.set(session.trackId, (counts.get(session.trackId) ?? 0) + 1);
      }
    }
    return counts;
  }, [confirmed, queuedSessions]);

  const artistMap = useMemo(() => {
    const m = new Map<number, LibraryPayload['artists'][number]>();
    for (const a of catalog.artists) m.set(a.id, a);
    return m;
  }, [catalog.artists]);

  const tracksWithLocalPlays = useMemo(() => catalog.tracks.map((track) => {
    const pending = pendingCounts.get(track.id);
    const hasPendingLike = pendingLikes.has(track.id);
    if (!pending && !hasPendingLike) return track;
    return {
      ...track,
      play_count: pending ? track.play_count + pending : track.play_count,
      is_liked: hasPendingLike ? (pendingLikes.get(track.id) ? 1 : 0) : (track.is_liked ?? 0)
    };
  }), [catalog.tracks, pendingCounts, pendingLikes]);

  const trackMap = useMemo(() => {
    const m = new Map<number, Track>();
    for (const t of tracksWithLocalPlays) m.set(t.id, t);
    return m;
  }, [tracksWithLocalPlays]);

  const currentTrack = currentTrackId ? trackMap.get(currentTrackId) || null : null;

  const canPlayTrack = useCallback((id: number) => (
    offlineIds.has(id) || (navigator.onLine && !offlineRef.current && Boolean(trackMap.get(id)?.playable))
  ), [offlineIds, trackMap]);

  const enqueueNext = (track: Track) => {
    if (!canPlayTrack(track.id)) {
      notify('info', 'Save this song offline to queue it without Wi-Fi.');
      return;
    }
    setUpNext((ids) => [track.id, ...ids.filter((id) => id !== track.id)]);
    notify('success', `Playing "${track.title}" next`);
  };

  const enqueueEnd = (track: Track) => {
    if (!canPlayTrack(track.id)) {
      notify('info', 'Save this song offline to queue it without Wi-Fi.');
      return;
    }
    setUpNext((ids) => [...ids.filter((id) => id !== track.id), track.id]);
    notify('success', `Added "${track.title}" to queue`);
  };

  const moveUpNext = (index: number, direction: -1 | 1) => {
    setUpNext((ids) => {
      const target = index + direction;
      if (index < 0 || target < 0 || target >= ids.length) return ids;
      const next = [...ids];
      [next[index], next[target]] = [next[target], next[index]];
      return next;
    });
  };

  const downloadTrackWithMeta = useCallback(
    async (trackId: number) => {
      const t = trackMap.get(trackId);
      const artistImg = t ? artistMap.get(t.artist_id)?.image_path : null;
      await downloadTrackForOffline(trackId, {
        coverPath: t?.cover_path,
        artistImagePath: artistImg,
        cacheLyrics: true
      });
    },
    [artistMap, trackMap]
  );

  const toggleLikeTrack = useCallback(
    async (track: Track, e?: React.MouseEvent) => {
      e?.stopPropagation();
      const nextLiked = !Boolean(track.is_liked);
      setPendingLikes((prev) => {
        const next = new Map(prev);
        next.set(track.id, nextLiked);
        return next;
      });
      await queueLikeChange(track.id, nextLiked);
      notify(
        nextLiked ? 'success' : 'info',
        nextLiked ? `Added "${track.title}" to Liked Songs` : `Removed "${track.title}" from Liked Songs`
      );
      if (!offlineRef.current && navigator.onLine) {
        const synced = await flushPendingLikes();
        if (synced > 0) {
          setCatalog((prev) => ({
            ...prev,
            tracks: prev.tracks.map((t) =>
              t.id === track.id
                ? { ...t, is_liked: nextLiked ? 1 : 0, liked_at: nextLiked ? new Date().toISOString() : null }
                : t
            )
          }));
          await refreshOfflineState();
        }
        if (nextLiked && autoOfflineTargets.has('liked') && track.playable && !offlineIds.has(track.id)) {
          void downloadTrackWithMeta(track.id).then(refreshOfflineState).catch(() => {});
        }
      }
    },
    [autoOfflineTargets, downloadTrackWithMeta, notify, offlineIds, refreshOfflineState]
  );

  const toggleAutoOfflineTarget = useCallback(
    (key: string, label: string) => {
      setAutoOfflineTargets((prev) => {
        const next = new Set(prev);
        const turningOn = !next.has(key);
        if (turningOn) next.add(key);
        else next.delete(key);
        localStorage.setItem(AUTO_OFFLINE_KEY, JSON.stringify(Array.from(next)));
        notify(
          turningOn ? 'success' : 'info',
          turningOn
            ? `Auto-Offline enabled for ${label} — new songs will cache on Wi-Fi`
            : `Auto-Offline disabled for ${label}`
        );
        return next;
      });
    },
    [notify]
  );

  const checkpointListening = useCallback((stop = false, reset = false) => {
    const audio = audioRef.current;
    const session = sessionRef.current;
    if (!audio || !session) return;
    const sample = { position: audio.currentTime, now: performance.now(), rate: audio.playbackRate };
    const delta = reset || audio.seeking ? 0 : listenedSeconds(listeningSample.current, sample);
    listeningSample.current = stop || audio.paused || audio.ended || audio.seeking ? null : sample;
    if (delta <= 0) return;

    const before = session.activeSeconds;
    session.activeSeconds += delta;
    session.endedAt = new Date().toISOString();
    if (offlineRef.current || !navigator.onLine) session.wasOffline = true;
    setLiveSessionSec(Math.floor(session.activeSeconds));
    if (Math.floor(before) === Math.floor(session.activeSeconds) && !stop) return;

    const receipt = { ...session };
    void saveQueuedSession(receipt).then(() => {
      if (before < 30 && receipt.activeSeconds >= 30) {
        setQueuedSessions((existing) => [...existing.filter((s) => s.uuid !== receipt.uuid), receipt]);
        if (!offlineRef.current) void refreshPlays();
      }
    }).catch(() => {});
  }, [refreshPlays]);

  const finalizeCurrentSession = useCallback(() => {
    const session = sessionRef.current;
    if (!session) return;
    checkpointListening(true);
    sessionRef.current = null;
    setLiveSessionSec(0);
    if (session.activeSeconds >= 1) {
      void saveQueuedSession({ ...session, finalized: true }).then(() => {
        if (!offlineRef.current) void refreshPlays();
        else void refreshOfflineState();
      }).catch(() => {});
    } else {
      void deleteQueuedSession(session.uuid).catch(() => {});
    }
  }, [checkpointListening, refreshOfflineState, refreshPlays]);

  const startNewTelemetrySession = useCallback((trackId: number) => {
    const nowIso = new Date().toISOString();
    sessionRef.current = {
      uuid: makeUuid(),
      trackId,
      playerApp: 'PulseWrap PWA',
      startedAt: nowIso,
      endedAt: nowIso,
      activeSeconds: 0,
      wasOffline: offlineRef.current || !navigator.onLine,
      finalized: false,
      owner: sessionOwner
    };
    listeningSample.current = null;
    setLiveSessionSec(0);
  }, []);

  const playTrack = useCallback(
    async (trackId: number, customQueue?: number[], keepQueuePosition = false) => {
      const track = trackMap.get(trackId);
      const audio = audioRef.current;
      if (!track || !audio) return;

      const request = ++playRequest.current;
      const [offlineEntry] = await Promise.all([
        getOfflineAudioEntry(trackId).catch(() => undefined),
        recoverOrphanedSessions()
      ]);
      if (request !== playRequest.current) return;
      if (!offlineEntry && !track.playable) {
        notify('error', 'Audio file was removed from your Linux folder.');
        void loadLibrary();
        return;
      }
      if (!offlineEntry && (offlineRef.current || !navigator.onLine)) {
        notify('info', 'Away from home Wi-Fi — save songs offline to play on LTE.');
        return;
      }

      finalizeCurrentSession();

      if (!keepQueuePosition) {
        queueCursor.current = trackId;
        if (customQueue) {
          setQueueIds(customQueue);
        } else if (!queueIds.includes(trackId)) {
          setQueueIds(catalog.tracks.filter((t) => t.playable || offlineIds.has(t.id)).map((t) => t.id));
        }
      }

      if (activeBlobUrlRef.current) {
        URL.revokeObjectURL(activeBlobUrlRef.current);
        activeBlobUrlRef.current = null;
      }

      if (offlineEntry) {
        if (preloadedTrackRef.current?.trackId === trackId && preloadedTrackRef.current.blobUrl) {
          activeBlobUrlRef.current = preloadedTrackRef.current.blobUrl;
          audio.src = preloadedTrackRef.current.blobUrl;
          preloadedTrackRef.current = null;
        } else {
          const blobUrl = URL.createObjectURL(offlineEntry.blob);
          activeBlobUrlRef.current = blobUrl;
          audio.src = blobUrl;
        }
      } else {
        audio.src = apiUrl(`/api/stream/${trackId}`);
      }

      setCurrentTrackId(trackId);
      setCurrentTime(0);
      audio.playbackRate = playbackRate;
      startNewTelemetrySession(trackId);

      try {
        await audio.play();
      } catch {
        if (request === playRequest.current) setIsPlaying(false);
      }
    },
    [catalog.tracks, finalizeCurrentSession, loadLibrary, notify, offlineIds, playbackRate, queueIds, startNewTelemetrySession, trackMap]
  );

  const resumePlayback = useCallback(() => {
    const audio = audioRef.current;
    if (!audio || !currentTrackId || !audio.paused) return;
    if (audio.ended || !audio.currentSrc) {
      void playTrack(currentTrackId, undefined, true);
    } else {
      if (!sessionRef.current) {
        startNewTelemetrySession(currentTrackId);
      }
      void audio.play().catch(() => {});
    }
  }, [currentTrackId, playTrack, startNewTelemetrySession]);

  const togglePlayPause = useCallback(() => {
    const audio = audioRef.current;
    if (!audio || !currentTrackId) return;
    if (audio.paused) resumePlayback();
    else audio.pause();
  }, [currentTrackId, resumePlayback]);

  const seekPlayback = useCallback((position: number) => {
    const audio = audioRef.current;
    if (!audio) return;
    checkpointListening(true);
    audio.currentTime = position;
  }, [checkpointListening]);

  const playNext = useCallback(
    (autoEnded = false) => {
      if (autoEnded && repeatMode === 'one' && currentTrackId && canPlayTrack(currentTrackId)) {
        void playTrack(currentTrackId, undefined, true);
        return;
      }
      const queued = upNext.find(canPlayTrack);
      if (queued !== undefined) {
        setUpNext((ids) => ids.filter((id) => id !== queued));
        void playTrack(queued, undefined, true);
        return;
      }

      const activeQueue = queueIds.filter(canPlayTrack);
      if (shuffle && activeQueue.length > 1) {
        const candidates = activeQueue.filter((id) => id !== currentTrackId);
        void playTrack(candidates[Math.floor(Math.random() * candidates.length)]);
        return;
      }
      const index = queueIds.indexOf(queueCursor.current ?? -1);
      const next = queueIds.slice(index + 1).find(canPlayTrack);
      if (next !== undefined) {
        void playTrack(next);
      } else if (activeQueue.length && (repeatMode === 'all' || !autoEnded)) {
        void playTrack(activeQueue[0]);
      } else {
        setIsPlaying(false);
        finalizeCurrentSession();
      }
    },
    [canPlayTrack, currentTrackId, finalizeCurrentSession, playTrack, queueIds, repeatMode, shuffle, upNext]
  );

  const playPrev = useCallback(() => {
    if ((audioRef.current?.currentTime ?? 0) > 4) {
      seekPlayback(0);
      return;
    }
    const index = queueIds.indexOf(queueCursor.current ?? -1);
    const prev = queueIds.slice(0, Math.max(0, index)).findLast(canPlayTrack)
      ?? queueIds.findLast(canPlayTrack);
    if (prev !== undefined) void playTrack(prev);
  }, [canPlayTrack, playTrack, queueIds, seekPlayback]);

  const persistPlaybackState = useCallback(
    (force = false) => {
      if (!currentTrackId) return;
      const now = Date.now();
      if (!force && now - lastPersistMsRef.current < 2500) return;
      lastPersistMsRef.current = now;
      const payload: PersistedPlaybackState = {
        trackId: currentTrackId,
        currentTime: audioRef.current?.currentTime ?? currentTime,
        queueIds: queueIds.slice(0, 500),
        upNext: upNext.slice(0, 200),
        shuffle,
        repeatMode,
        volume,
        muted,
        playbackRate
      };
      try {
        localStorage.setItem(PLAYBACK_STATE_KEY, JSON.stringify(payload));
      } catch {
        // ignore quota errors
      }
    },
    [currentTime, currentTrackId, muted, playbackRate, queueIds, repeatMode, shuffle, upNext, volume]
  );

  // Sync audio element volume (safe no-op on iOS where hardware buttons control volume)
  useEffect(() => {
    const audio = audioRef.current;
    if (!audio || sleepFadeActiveRef.current) return;
    audio.volume = muted ? 0 : volume;
  }, [volume, muted]);

  // Sync playback rate
  useEffect(() => {
    const audio = audioRef.current;
    if (!audio) return;
    audio.playbackRate = playbackRate;
  }, [playbackRate]);

  // Apply opt-in desktop EQ (strictly no-op on iOS or when flat)
  useEffect(() => {
    saveEqConfig(eqConfig);
    const audio = audioRef.current;
    if (!audio || !desktopEqSupported) return;
    applyEqToAudioElement(audio, eqConfig);
  }, [desktopEqSupported, eqConfig]);

  // Persist playback preferences & position on state change and pagehide
  useEffect(() => {
    persistPlaybackState(true);
  }, [currentTrackId, muted, playbackRate, queueIds, repeatMode, shuffle, upNext, volume]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    const onUnload = () => persistPlaybackState(true);
    window.addEventListener('pagehide', onUnload);
    return () => window.removeEventListener('pagehide', onUnload);
  }, [persistPlaybackState]);

  // Restore last playback session once catalog loads (paused, ready to resume)
  useEffect(() => {
    if (restoredPlaybackRef.current || currentTrackId || !tracksWithLocalPlays.length) return;
    restoredPlaybackRef.current = true;
    const saved = loadPersistedPlayback();
    if (!saved) return;
    const track = trackMap.get(saved.trackId);
    if (!track) return;

    void (async () => {
      const offlineEntry = await getOfflineAudioEntry(saved.trackId).catch(() => undefined);
      if (!offlineEntry && (!track.playable || offlineRef.current || !navigator.onLine)) return;
      const audio = audioRef.current;
      if (!audio) return;

      if (activeBlobUrlRef.current) {
        URL.revokeObjectURL(activeBlobUrlRef.current);
        activeBlobUrlRef.current = null;
      }
      if (offlineEntry) {
        const blobUrl = URL.createObjectURL(offlineEntry.blob);
        activeBlobUrlRef.current = blobUrl;
        audio.src = blobUrl;
      } else {
        audio.src = apiUrl(`/api/stream/${saved.trackId}`);
      }
      const validIds = new Set(tracksWithLocalPlays.map((t) => t.id));
      const restoredQueue = saved.queueIds.filter((id) => validIds.has(id));
      const restoredUpNext = saved.upNext.filter((id) => validIds.has(id));
      queueCursor.current = saved.trackId;
      setQueueIds(restoredQueue.length ? restoredQueue : tracksWithLocalPlays.filter((t) => t.playable || offlineIds.has(t.id)).map((t) => t.id));
      setUpNext(restoredUpNext);
      setCurrentTrackId(saved.trackId);
      setCurrentTime(saved.currentTime);
      pendingRestoreTimeRef.current = saved.currentTime > 0 ? saved.currentTime : null;
    })();
  }, [currentTrackId, offlineIds, trackMap, tracksWithLocalPlays]);

  // Sleep Timer countdown & 5-second gentle fade-out
  const startSleepTimer = useCallback(
    (minutes: number | 'end_of_track' | 'off') => {
      sleepFadeActiveRef.current = false;
      if (audioRef.current) {
        audioRef.current.volume = muted ? 0 : volume;
      }
      if (minutes === 'off') {
        sleepTimerEndMsRef.current = null;
        setSleepTimerMode('off');
        setSleepTimerRemainingSec(0);
        setSleepTimerOpen(false);
        notify('info', 'Sleep timer turned off');
        return;
      }
      if (minutes === 'end_of_track') {
        sleepTimerEndMsRef.current = null;
        setSleepTimerMode('end_of_track');
        setSleepTimerRemainingSec(0);
        setSleepTimerOpen(false);
        notify('info', 'Sleep timer set for end of current song');
        return;
      }
      sleepTimerEndMsRef.current = Date.now() + minutes * 60_000;
      setSleepTimerMode('countdown');
      setSleepTimerRemainingSec(minutes * 60);
      setSleepTimerOpen(false);
      notify('info', `Sleep timer set for ${minutes} min`);
    },
    [muted, notify, volume]
  );

  useEffect(() => {
    if (sleepTimerMode !== 'countdown') return;
    const id = setInterval(() => {
      const endMs = sleepTimerEndMsRef.current;
      if (!endMs) return;
      const remSec = Math.max(0, (endMs - Date.now()) / 1000);
      setSleepTimerRemainingSec(Math.ceil(remSec));
      const audio = audioRef.current;
      if (remSec <= 5 && remSec > 0 && audio && !audio.paused) {
        sleepFadeActiveRef.current = true;
        const baseVol = muted ? 0 : volume;
        audio.volume = Math.max(0, Math.min(1, baseVol * (remSec / 5)));
      }
      if (remSec <= 0) {
        sleepTimerEndMsRef.current = null;
        setSleepTimerMode('off');
        setSleepTimerRemainingSec(0);
        if (audio && !audio.paused) {
          audio.pause();
        }
        sleepFadeActiveRef.current = false;
        if (audio) {
          audio.volume = muted ? 0 : volume;
        }
        notify('info', 'Sleep timer ended — playback paused');
      }
    }, 500);
    return () => clearInterval(id);
  }, [muted, notify, sleepTimerMode, volume]);

  // Background Auto-Offline Sync for Keep-Offline playlists & Liked Songs
  useEffect(() => {
    if (!isOnline || offlineRef.current || autoSyncRunningRef.current || !autoOfflineTargets.size) return;
    const needed = new Set<number>();
    if (autoOfflineTargets.has('liked')) {
      for (const t of tracksWithLocalPlays) {
        if (t.is_liked && t.playable && !offlineIds.has(t.id)) needed.add(t.id);
      }
    }
    for (const pl of catalog.playlists) {
      if (!autoOfflineTargets.has(`playlist:${pl.id}`)) continue;
      for (const tid of pl.trackIds) {
        const t = trackMap.get(tid);
        if (t?.playable && !offlineIds.has(tid)) needed.add(tid);
      }
    }
    const targetIds = Array.from(needed);
    if (!targetIds.length) return;

    autoSyncRunningRef.current = true;
    void (async () => {
      try {
        for (const tid of targetIds) {
          if (offlineRef.current || !navigator.onLine) break;
          try {
            await downloadTrackWithMeta(tid);
            await refreshOfflineState();
          } catch {
            // continue to next track
          }
        }
      } finally {
        autoSyncRunningRef.current = false;
      }
    })();
  }, [autoOfflineTargets, catalog.playlists, downloadTrackWithMeta, isOnline, offlineIds, refreshOfflineState, trackMap, tracksWithLocalPlays]);

  useEffect(() => {
    const saveProgress = () => checkpointListening();
    const timer = setInterval(saveProgress, 1000);
    const onPageHide = () => checkpointListening(true);
    window.addEventListener('pagehide', onPageHide);
    document.addEventListener('visibilitychange', saveProgress);
    return () => {
      clearInterval(timer);
      window.removeEventListener('pagehide', onPageHide);
      document.removeEventListener('visibilitychange', saveProgress);
    };
  }, [checkpointListening]);

  // Update MediaSession metadata (with offline cached cover art), playbackState & Lock Screen scrubber
  useEffect(() => {
    if (!currentTrack) {
      if ('mediaSession' in navigator) {
        navigator.mediaSession.playbackState = 'none';
      }
      return;
    }
    document.title = `${currentTrack.title} — ${currentTrack.artist_name} • PulseWrap`;
    if (!('mediaSession' in navigator)) return;

    let cancelled = false;
    const applyMetadata = (artworkSrc: string, artworkType: string) => {
      if (cancelled) return;
      navigator.mediaSession.metadata = new MediaMetadata({
        title: currentTrack.title,
        artist: currentTrack.artist_name,
        album: `${currentTrack.album || 'Library'} • PulseWrap`,
        artwork: [{ src: artworkSrc, sizes: '512x512', type: artworkType }]
      });
    };

    if (currentTrack.cover_path) {
      void getCachedCoverUrl(currentTrack.cover_path).then((cachedUrl) => {
        if (cachedUrl) {
          applyMetadata(cachedUrl, 'image/jpeg');
        } else {
          applyMetadata(apiUrl(`/api/covers/${currentTrack.cover_path}`), 'image/jpeg');
        }
      });
    } else {
      applyMetadata('/icon-512.png', 'image/png');
    }

    navigator.mediaSession.setActionHandler('play', resumePlayback);
    navigator.mediaSession.setActionHandler('pause', () => audioRef.current?.pause());
    navigator.mediaSession.setActionHandler('previoustrack', () => playPrev());
    navigator.mediaSession.setActionHandler('nexttrack', () => playNext(false));
    try {
      navigator.mediaSession.setActionHandler('seekto', (details) => {
        if (typeof details.seekTime === 'number' && Number.isFinite(details.seekTime)) {
          setCurrentTime(details.seekTime);
          seekPlayback(details.seekTime);
        }
      });
      navigator.mediaSession.setActionHandler('seekbackward', (details) => {
        const offset = details.seekOffset || 10;
        const next = Math.max(0, (audioRef.current?.currentTime ?? 0) - offset);
        setCurrentTime(next);
        seekPlayback(next);
      });
      navigator.mediaSession.setActionHandler('seekforward', (details) => {
        const offset = details.seekOffset || 10;
        const dur = audioRef.current?.duration || duration || 0;
        const next = Math.min(dur, (audioRef.current?.currentTime ?? 0) + offset);
        setCurrentTime(next);
        seekPlayback(next);
      });
    } catch {
      // Some older browsers omit seek handlers
    }

    return () => {
      cancelled = true;
    };
  }, [currentTrack, duration, playNext, playPrev, resumePlayback, seekPlayback]);

  useEffect(() => {
    if (!('mediaSession' in navigator)) return;
    navigator.mediaSession.playbackState = !currentTrack
      ? 'none'
      : isPlaying
        ? 'playing'
        : 'paused';
  }, [currentTrack, isPlaying]);

  const updateMediaPositionState = useCallback(() => {
    const audio = audioRef.current;
    if (!audio || !('mediaSession' in navigator) || typeof navigator.mediaSession.setPositionState !== 'function') {
      return;
    }
    const dur = audio.duration;
    if (!Number.isFinite(dur) || dur <= 0) return;
    const pos = Math.min(dur, Math.max(0, audio.currentTime || 0));
    try {
      navigator.mediaSession.setPositionState({
        duration: dur,
        playbackRate: audio.playbackRate || 1,
        position: pos
      });
    } catch {
      // Safari may throw if position > duration during metadata transitions
    }
  }, []);

  // Desktop Keyboard Shortcuts
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable)
      ) {
        return;
      }
      if (event.ctrlKey || event.metaKey || event.altKey) return;

      if (event.key === '/' && !event.shiftKey) {
        event.preventDefault();
        setTab('library');
        setTimeout(() => searchInputRef.current?.focus(), 0);
        return;
      }
      if (event.code === 'Space') {
        if (!currentTrackId) return;
        event.preventDefault();
        togglePlayPause();
        return;
      }
      if (event.key === 'ArrowRight' && (event.shiftKey || nowPlayingExpanded)) {
        if (!currentTrackId) return;
        event.preventDefault();
        if (event.shiftKey) {
          playNext(false);
        } else {
          const dur = audioRef.current?.duration || duration || 0;
          const next = Math.min(dur, (audioRef.current?.currentTime ?? 0) + 5);
          setCurrentTime(next);
          seekPlayback(next);
        }
        return;
      }
      if (event.key === 'ArrowLeft' && (event.shiftKey || nowPlayingExpanded)) {
        if (!currentTrackId) return;
        event.preventDefault();
        if (event.shiftKey) {
          playPrev();
        } else {
          const next = Math.max(0, (audioRef.current?.currentTime ?? 0) - 5);
          setCurrentTime(next);
          seekPlayback(next);
        }
        return;
      }
      // Shift+Up / Shift+Down (or +/-) adjusts volume without hijacking plain arrow-key page scrolling on PC
      if ((event.key === 'ArrowUp' && event.shiftKey) || event.key === '+' || event.key === '=') {
        event.preventDefault();
        setMuted(false);
        setVolume((v) => Math.min(1, Math.round((v + 0.05) * 100) / 100));
        return;
      }
      if ((event.key === 'ArrowDown' && event.shiftKey) || event.key === '-') {
        event.preventDefault();
        setVolume((v) => Math.max(0, Math.round((v - 0.05) * 100) / 100));
        return;
      }
      const lower = event.key.toLowerCase();
      if (lower === 'm') {
        event.preventDefault();
        setMuted((m) => !m);
      } else if (lower === 's') {
        event.preventDefault();
        setShuffle((s) => !s);
      } else if (lower === 'r') {
        event.preventDefault();
        setRepeatMode((m) => (m === 'off' ? 'all' : m === 'all' ? 'one' : 'off'));
      } else if (lower === 'l' && currentTrack) {
        event.preventDefault();
        void toggleLikeTrack(currentTrack);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [currentTrack, currentTrackId, duration, nowPlayingExpanded, playNext, playPrev, seekPlayback, toggleLikeTrack, togglePlayPause]);

  const availableTracks = useMemo(
    () => tracksWithLocalPlays.filter((t) => Boolean(t.playable) || offlineIds.has(t.id)),
    [tracksWithLocalPlays, offlineIds]
  );

  const sortedPlaylists = useMemo(() => {
    if (playlistSort === 'name') {
      return [...catalog.playlists].sort((a, b) => nameOrder.compare(a.name, b.name));
    }
    if (playlistSort === 'size') {
      return [...catalog.playlists].sort((a, b) =>
        b.trackIds.length - a.trackIds.length || nameOrder.compare(a.name, b.name)
      );
    }
    return catalog.playlists;
  }, [catalog.playlists, playlistSort]);

  const unassignedCount = useMemo(
    () =>
      availableTracks.filter(
        (t) => !t.artist_name || t.artist_name.trim().toLowerCase() === 'unknown artist'
      ).length,
    [availableTracks]
  );

  const telegramCount = useMemo(
    () => availableTracks.filter((t) => t.source_origin === 'telegram').length,
    [availableTracks]
  );

  const selectedPlaylist = useMemo(
    () =>
      typeof selectedPlaylistId === 'number'
        ? catalog.playlists.find((p) => p.id === selectedPlaylistId) || null
        : null,
    [catalog.playlists, selectedPlaylistId]
  );

  const likedTracks = useMemo(
    () => availableTracks.filter((t) => Boolean(t.is_liked)),
    [availableTracks]
  );

  const recentTracks = useMemo(
    () =>
      availableTracks
        .filter((t) => Boolean(t.last_played_at))
        .sort((a, b) => (b.last_played_at || '').localeCompare(a.last_played_at || '')),
    [availableTracks]
  );

  const topPlayedTracks = useMemo(
    () =>
      availableTracks
        .filter((t) => t.play_count > 0)
        .sort((a, b) => b.play_count - a.play_count || b.listened_minutes - a.listened_minutes),
    [availableTracks]
  );

  const forgottenGems = useMemo(() => {
    const thirtyDaysAgoIso = new Date(Date.now() - 30 * 86400_000).toISOString();
    return availableTracks.filter(
      (t) => t.play_count === 0 || (t.last_played_at && t.last_played_at < thirtyDaysAgoIso)
    );
  }, [availableTracks]);

  const availableGenres = useMemo(() => {
    const set = new Set<string>();
    for (const t of availableTracks) {
      const g = t.genre?.trim();
      if (g) set.add(g);
    }
    return Array.from(set).sort((a, b) => nameOrder.compare(a, b));
  }, [availableTracks]);

  const upcomingQueue = useMemo(() => {
    const activeQueue = queueIds.filter(canPlayTrack);
    if (!activeQueue.length) return [];
    const cursor = queueCursor.current ?? currentTrackId;
    const idx = cursor !== null ? activeQueue.indexOf(cursor) : -1;
    if (idx >= 0) {
      return activeQueue.slice(idx + 1);
    }
    return activeQueue.filter((id) => id !== currentTrackId);
  }, [canPlayTrack, currentTrackId, queueIds]);

  // Near-gapless Next-Track Preloading when current track passes 75% or enters final 20s
  useEffect(() => {
    if (!isPlaying || !currentTrackId || !Number.isFinite(duration) || duration <= 5) return;
    if (currentTime < duration * 0.75 && duration - currentTime > 20) return;

    const nextId =
      repeatMode === 'one'
        ? null
        : upNext.find(canPlayTrack) ?? upcomingQueue[0] ?? null;
    if (!nextId || nextId === currentTrackId || preloadedTrackRef.current?.trackId === nextId) return;

    let cancelled = false;
    void (async () => {
      if (!preloadAudioRef.current) {
        const el = new Audio();
        el.preload = 'auto';
        el.muted = true;
        preloadAudioRef.current = el;
      }
      const preloader = preloadAudioRef.current;
      if (preloadedTrackRef.current?.blobUrl) {
        URL.revokeObjectURL(preloadedTrackRef.current.blobUrl);
        preloadedTrackRef.current = null;
      }
      const entry = await getOfflineAudioEntry(nextId).catch(() => undefined);
      if (cancelled) return;
      if (entry) {
        const url = URL.createObjectURL(entry.blob);
        preloadedTrackRef.current = { trackId: nextId, blobUrl: url };
        preloader.src = url;
        preloader.load();
      } else if (!offlineRef.current && navigator.onLine) {
        preloadedTrackRef.current = { trackId: nextId, blobUrl: null };
        preloader.src = apiUrl(`/api/stream/${nextId}`);
        preloader.load();
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [canPlayTrack, currentTime, currentTrackId, duration, isPlaying, repeatMode, upNext, upcomingQueue]);

  const visibleTracks = useMemo(() => {
    let list = availableTracks;
    if (selectedPlaylistId === 'liked') {
      list = list
        .filter((t) => Boolean(t.is_liked))
        .sort((a, b) => (b.liked_at || '').localeCompare(a.liked_at || '') || b.id - a.id);
    } else if (selectedPlaylistId === 'recent') {
      list = list
        .filter((t) => Boolean(t.last_played_at))
        .sort((a, b) => (b.last_played_at || '').localeCompare(a.last_played_at || ''));
    } else if (selectedPlaylistId === 'top') {
      list = list
        .filter((t) => t.play_count > 0)
        .sort((a, b) => b.play_count - a.play_count || b.listened_minutes - a.listened_minutes);
    } else if (selectedPlaylistId === 'gems') {
      const thirtyDaysAgoIso = new Date(Date.now() - 30 * 86400_000).toISOString();
      list = list.filter(
        (t) => t.play_count === 0 || (t.last_played_at && t.last_played_at < thirtyDaysAgoIso)
      );
    } else if (typeof selectedPlaylistId === 'number') {
      const pl = catalog.playlists.find((p) => p.id === selectedPlaylistId);
      if (pl) {
        const orderMap = new Map(pl.trackIds.map((id, i) => [id, i]));
        list = list
          .filter((t) => orderMap.has(t.id))
          .sort((a, b) => (orderMap.get(a.id) ?? 0) - (orderMap.get(b.id) ?? 0));
      }
    }
    if (genreFilter !== 'all') {
      list = list.filter((t) => (t.genre?.trim() || '') === genreFilter);
    }
    if (sourceFilter === 'offline') {
      list = list.filter((t) => offlineIds.has(t.id));
    } else if (sourceFilter === 'telegram') {
      list = list.filter((t) => t.source_origin === 'telegram');
    } else if (sourceFilter === 'local') {
      list = list.filter((t) => t.source_origin === 'local' || t.source_origin === 'upload');
    } else if (sourceFilter === 'on_laptop') {
      list = list.filter((t) => Boolean(t.on_laptop));
    } else if (sourceFilter === 'cloud_only') {
      list = list.filter((t) => t.storage_provider === 's3' && !t.on_laptop);
    }
    if (search.trim()) {
      const q = search.toLowerCase();
      list = list.filter(
        (t) =>
          t.title.toLowerCase().includes(q) ||
          t.artist_name.toLowerCase().includes(q) ||
          (t.album || '').toLowerCase().includes(q) ||
          (t.genre || '').toLowerCase().includes(q)
      );
    }
    if (trackSort === 'manual') return list;
    return [...list].sort((a, b) => trackComparators[trackSort](a, b) || nameOrder.compare(a.title, b.title));
  }, [availableTracks, catalog.playlists, genreFilter, offlineIds, search, selectedPlaylistId, sourceFilter, trackSort]);

  const handleSaveTrackToLaptop = async (track: Track) => {
    try {
      const res = await apiFetch(`/api/tracks/${track.id}/save-to-laptop`, {
        method: 'POST'
      });
      const json = (await res.json().catch(() => ({}))) as { ok?: boolean; error?: string };
      if (!res.ok || !json.ok) {
        throw new Error(json.error || 'Could not queue track for laptop.');
      }
      setCatalog((prev) => ({
        ...prev,
        tracks: prev.tracks.map((t) =>
          t.id === track.id ? { ...t, laptop_pull_status: 'pending' } : t
        )
      }));
      notify(
        'success',
        `Queued "${track.title}" — your laptop will pull it straight from ArvanCloud into ~/Music/PulseWrap!`
      );
    } catch (err) {
      notify('error', (err as Error).message);
    }
  };

  const hasCloudTracks = useMemo(
    () => catalog.tracks.some((t) => t.storage_provider === 's3'),
    [catalog.tracks]
  );

  const handleToggleOfflineTrack = async (track: Track, e?: React.MouseEvent) => {
    e?.stopPropagation();
    if (offlineIds.has(track.id)) {
      await removeTrackFromOffline(track.id);
      await refreshOfflineState();
      void reportDeviceStorageToServer(true);
      notify('info', `Removed "${track.title}" from offline storage`);
      return;
    }
    if (!isOnline) {
      notify('error', 'Connect to Wi-Fi to save tracks offline.');
      return;
    }
    setDownloadingIds((prev) => new Set(prev).add(track.id));
    try {
      await downloadTrackWithMeta(track.id);
      await refreshOfflineState();
      void reportDeviceStorageToServer(true);
      notify('success', `Saved "${track.title}" for offline listening`);
    } catch {
      notify('error', `Failed to cache "${track.title}"`);
    } finally {
      setDownloadingIds((prev) => {
        const next = new Set(prev);
        next.delete(track.id);
        return next;
      });
    }
  };

  const handleDownloadVisibleOffline = async (customTracks?: Track[]) => {
    const pool = customTracks || visibleTracks;
    const targets = pool.filter((t) => t.playable && !offlineIds.has(t.id));
    if (!targets.length) {
      notify('info', 'All songs here are already saved offline!');
      return;
    }
    if (!isOnline) {
      notify('error', 'Connect to home Wi-Fi to download songs offline.');
      return;
    }
    setBatchProgress({ done: 0, total: targets.length });
    let done = 0;
    let succeeded = 0;
    for (const t of targets) {
      setDownloadingIds((prev) => new Set(prev).add(t.id));
      try {
        await downloadTrackWithMeta(t.id);
        succeeded++;
      } catch {
        // skip
      } finally {
        setDownloadingIds((prev) => {
          const next = new Set(prev);
          next.delete(t.id);
          return next;
        });
      }
      done++;
      setBatchProgress({ done, total: targets.length });
      await refreshOfflineState();
    }
    setBatchProgress(null);
    void reportDeviceStorageToServer(true);
    notify('success', `Saved ${succeeded} ${succeeded === 1 ? 'song' : 'songs'} offline!`);
  };

  const handleUploadFiles = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = e.target.files;
    if (!files?.length) return;

    const validFiles: File[] = [];
    let skipped = 0;
    for (const f of Array.from(files)) {
      if (f.type.startsWith('audio/') || ALLOWED_UPLOAD_EXT.test(f.name)) {
        validFiles.push(f);
      } else {
        skipped++;
      }
    }

    if (!validFiles.length) {
      notify('error', 'Please choose valid audio files (.mp3, .m4a, .flac, .ogg, .wav).');
      e.target.value = '';
      return;
    }

    setUploading(true);
    setUploadProgress({ done: 0, total: validFiles.length });

    try {
      const reachable = await checkServerConnection();
      if (!reachable) {
        const queued = await queueFilesForUpload(validFiles);
        await refreshOfflineState();
        notify(
          'info',
          `Queued ${queued} ${queued === 1 ? 'song' : 'songs'} — will auto-upload to your laptop on home Wi-Fi.`
        );
        return;
      }

      let uploadedCount = 0;
      let queuedCount = 0;
      for (let i = 0; i < validFiles.length; i++) {
        const file = validFiles[i];
        try {
          const fd = new FormData();
          fd.append('files', file);
          const res = await apiFetch('/api/library/upload', { method: 'POST', body: fd });
          if (!res.ok) throw new Error('Upload failed');
          const json = (await res.json()) as { uploaded: number; trackIds?: number[] };
          uploadedCount += json.uploaded || 0;
          if (Array.isArray(json.trackIds)) {
            for (const tid of json.trackIds) {
              try {
                await downloadTrackWithMeta(tid);
              } catch {
                // ignore
              }
            }
          }
        } catch {
          await queueFilesForUpload([file]);
          queuedCount++;
        }
        setUploadProgress({ done: i + 1, total: validFiles.length });
      }

      await refreshOfflineState();
      await loadLibrary();
      if (uploadedCount > 0) {
        notify(
          'success',
          `Bulk added ${uploadedCount} ${uploadedCount === 1 ? 'song' : 'songs'} & saved offline${
            queuedCount ? ` (${queuedCount} queued for later)` : ''
          }${skipped ? ` (${skipped} non-audio skipped)` : ''}`
        );
      } else if (queuedCount > 0) {
        notify('info', `Queued ${queuedCount} songs — will upload when back on home Wi-Fi.`);
      }
    } finally {
      setUploading(false);
      setUploadProgress(null);
      e.target.value = '';
    }
  };

  const handleUploadPlaylistCover = async (
    playlistId: number,
    e: React.ChangeEvent<HTMLInputElement>
  ) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setUploadingPlaylistCover(true);
    try {
      const fd = new FormData();
      fd.append('file', file);
      const res = await apiFetch(`/api/playlists/${playlistId}/cover`, { method: 'POST', body: fd });
      if (!res.ok) {
        notify('error', 'Failed to update playlist picture.');
        return;
      }
      await loadLibrary();
      notify('success', 'Updated playlist picture!');
    } catch {
      notify('error', 'Connect to home Wi-Fi to change playlist picture.');
    } finally {
      setUploadingPlaylistCover(false);
      e.target.value = '';
    }
  };

  const handleRescan = async () => {
    setRescanning(true);
    try {
      const res = await apiFetch('/api/library/rescan', { method: 'POST' });
      if (!res.ok) throw new Error('Rescan failed');
      const json = (await res.json()) as { scanned: number };
      await loadLibrary();
      notify('success', `Library synced (${json.scanned} files checked)`);
    } catch {
      notify('error', 'Offline — showing cached library');
    } finally {
      setRescanning(false);
    }
  };

  const handleCreatePlaylist = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = newPlaylistName.trim();
    if (!trimmed) {
      setPlaylistError('Please enter a playlist name.');
      return;
    }
    if (trimmed.length > 50) {
      setPlaylistError('Playlist name must be 50 characters or fewer.');
      return;
    }
    if (catalog.playlists.some((p) => p.name.toLowerCase() === trimmed.toLowerCase())) {
      setPlaylistError('A playlist with this name already exists.');
      return;
    }

    try {
      const res = await apiFetch('/api/playlists', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: trimmed,
          trackIds: actionTrack ? [actionTrack.id] : undefined
        })
      });
      if (!res.ok) throw new Error('Failed');
      setNewPlaylistName('');
      setPlaylistError(null);
      setPlaylistModalOpen(false);
      await loadLibrary();
      notify(
        'success',
        actionTrack ? `Created "${trimmed}" with "${actionTrack.title}"` : `Created playlist "${trimmed}"`
      );
      setActionTrack(null);
    } catch {
      setPlaylistError('Connect to Wi-Fi to create a playlist.');
    }
  };

  const handleAddTrackToPlaylist = async (playlistId: number, playlistName: string, track: Track) => {
    try {
      const res = await apiFetch(`/api/playlists/${playlistId}/tracks`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ trackId: track.id })
      });
      if (res.ok) {
        await loadLibrary();
        notify('success', `Added "${track.title}" to ${playlistName}`);
        setActionTrack(null);
      }
    } catch {
      notify('error', 'Connect to Wi-Fi to update playlists.');
    }
  };

  const handleDeletePlaylist = async (playlistId: number, name: string) => {
    try {
      await apiFetch(`/api/playlists/${playlistId}`, { method: 'DELETE' });
      if (selectedPlaylistId === playlistId) setSelectedPlaylistId(null);
      await loadLibrary();
      notify('info', `Deleted playlist "${name}"`);
    } catch {
      notify('error', 'Connect to Wi-Fi to delete playlist.');
    }
  };

  const handleRenamePlaylist = async (e: React.FormEvent) => {
    e.preventDefault();
    if (renamingPlaylistId === null) return;
    const trimmed = renamePlaylistDraft.trim();
    if (!trimmed) return;
    try {
      const res = await apiFetch(`/api/playlists/${renamingPlaylistId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: trimmed })
      });
      if (res.ok) {
        setRenamingPlaylistId(null);
        setRenamePlaylistDraft('');
        await loadLibrary();
        notify('success', `Renamed playlist to "${trimmed}"`);
      }
    } catch {
      notify('error', 'Connect to Wi-Fi to rename playlist.');
    }
  };

  const handleRemoveTrackFromPlaylist = async (playlistId: number, track: Track) => {
    try {
      const res = await apiFetch(`/api/playlists/${playlistId}/tracks/${track.id}`, {
        method: 'DELETE'
      });
      if (res.ok) {
        await loadLibrary();
        notify('info', `Removed "${track.title}" from playlist`);
      }
    } catch {
      notify('error', 'Connect to Wi-Fi to update playlist.');
    }
  };

  const handleMovePlaylistTrack = async (playlistId: number, trackId: number, direction: -1 | 1) => {
    const pl = catalog.playlists.find((p) => p.id === playlistId);
    if (!pl) return;
    const idx = pl.trackIds.indexOf(trackId);
    const nextIdx = idx + direction;
    if (idx < 0 || nextIdx < 0 || nextIdx >= pl.trackIds.length) return;
    const nextIds = [...pl.trackIds];
    [nextIds[idx], nextIds[nextIdx]] = [nextIds[nextIdx], nextIds[idx]];
    try {
      const res = await apiFetch(`/api/playlists/${playlistId}/reorder`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ trackIds: nextIds })
      });
      if (res.ok) {
        await loadLibrary();
      }
    } catch {
      notify('error', 'Connect to Wi-Fi to reorder playlist.');
    }
  };

  const handleResolveDuplicate = async (
    keepTrackId: number,
    deleteTrackIds: number[],
    title: string
  ) => {
    try {
      const res = await apiFetch('/api/duplicates/resolve', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ keepTrackId, deleteTrackIds })
      });
      if (!res.ok) {
        notify('error', 'Could not resolve duplicate. Check home Wi-Fi connection.');
        return;
      }
      for (const delId of deleteTrackIds) {
        await removeTrackFromOffline(delId).catch(() => {});
        if (currentTrackId === delId) {
          setCurrentTrackId(keepTrackId);
        }
      }
      await refreshOfflineState();
      await loadLibrary();
      notify('success', `Kept best version of "${title}" & removed duplicate`);
    } catch {
      notify('error', 'Connect to home Wi-Fi to resolve duplicates.');
    }
  };

  const handleToggleTrackInSelectedPlaylist = async (track: Track) => {
    if (!selectedPlaylist) return;
    const exists = selectedPlaylist.trackIds.includes(track.id);
    if (exists) {
      await handleRemoveTrackFromPlaylist(selectedPlaylist.id, track);
    } else {
      await handleAddTrackToPlaylist(selectedPlaylist.id, selectedPlaylist.name, track);
    }
  };

  const handleExportPlaylistM3u = async (playlistId: number, name: string) => {
    try {
      const res = await apiFetch(`/api/playlists/${playlistId}/m3u`);
      if (!res.ok) throw new Error('Export failed');
      const blob = await res.blob();
      const safeName = name.replace(/[^a-zA-Z0-9._-]+/g, '_') || 'playlist';
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `${safeName}.m3u8`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      notify('success', `Exported "${name}.m3u8"`);
    } catch {
      notify('error', 'Connect to Wi-Fi/Hotspot to export playlists.');
    }
  };

  const handleTrackDeleted = (trackId: number, deletedFile: boolean) => {
    if (currentTrackId === trackId) {
      audioRef.current?.pause();
      setCurrentTrackId(null);
      setIsPlaying(false);
    }
    setUpNext((ids) => ids.filter((id) => id !== trackId));
    setQueueIds((ids) => ids.filter((id) => id !== trackId));
    void refreshOfflineState();
    void loadLibrary();
    notify('info', deletedFile ? 'Deleted song & audio file from disk' : 'Removed song from library');
  };

  const toggleSelectTrack = (trackId: number) => {
    setSelectedTrackIds((prev) => {
      const next = new Set(prev);
      if (next.has(trackId)) next.delete(trackId);
      else next.add(trackId);
      return next;
    });
  };

  const exitSelectMode = () => {
    setSelectMode(false);
    setSelectedTrackIds(new Set());
    setBatchPlaylistPickerOpen(false);
    setBatchConfirmDelete(false);
  };

  const handleBatchAddToPlaylist = async (playlistId: number, playlistName: string) => {
    const ids = Array.from(selectedTrackIds);
    if (!ids.length) return;
    try {
      const res = await apiFetch(`/api/playlists/${playlistId}/tracks`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ trackIds: ids })
      });
      if (!res.ok) throw new Error('Failed');
      await loadLibrary();
      notify('success', `Added ${ids.length} songs to ${playlistName}`);
      exitSelectMode();
    } catch {
      notify('error', 'Connect to Wi-Fi/Hotspot to update playlists.');
    }
  };

  const handleBatchLike = async () => {
    const targets = visibleTracks.filter((t) => selectedTrackIds.has(t.id) && !t.is_liked);
    for (const t of targets) {
      await toggleLikeTrack(t);
    }
    exitSelectMode();
  };

  const handleBatchDelete = async () => {
    const ids = Array.from(selectedTrackIds);
    if (!ids.length) return;
    let deleted = 0;
    for (const tid of ids) {
      try {
        const res = await apiFetch(`/api/tracks/${tid}`, { method: 'DELETE' });
        if (res.ok) {
          await removeTrackFromOffline(tid).catch(() => {});
          deleted++;
        }
      } catch {
        // continue
      }
    }
    if (currentTrackId && selectedTrackIds.has(currentTrackId)) {
      audioRef.current?.pause();
      setCurrentTrackId(null);
      setIsPlaying(false);
    }
    exitSelectMode();
    await refreshOfflineState();
    await loadLibrary();
    notify('info', `Removed ${deleted} ${deleted === 1 ? 'song' : 'songs'} from library`);
  };

  const handleContinueFromLinux = (trackId: number, positionSec: number) => {
    pendingRestoreTimeRef.current = positionSec > 2 ? positionSec : null;
    void playTrack(trackId);
    setTab('library');
    setNowPlayingExpanded(true);
    notify('success', 'Continuing playback on this device');
  };

  const progressPercent = duration > 0 ? Math.min(100, (currentTime / duration) * 100) : 0;

  return (
    <div className="min-h-screen w-full max-w-full overflow-x-clip bg-zinc-950 text-zinc-100 flex flex-col pb-40 md:pb-28">
      <audio
        ref={audioRef}
        onLoadedMetadata={(e) => {
          const el = e.currentTarget;
          setDuration(el.duration || 0);
          if (pendingRestoreTimeRef.current !== null && Number.isFinite(el.duration) && el.duration > 0) {
            const target = Math.min(Math.max(0, pendingRestoreTimeRef.current), Math.max(0, el.duration - 1));
            el.currentTime = target;
            setCurrentTime(target);
            pendingRestoreTimeRef.current = null;
          }
          updateMediaPositionState();
        }}
        onTimeUpdate={(e) => {
          setCurrentTime(e.currentTarget.currentTime);
          checkpointListening();
          persistPlaybackState();
        }}
        onDurationChange={(e) => {
          setDuration(e.currentTarget.duration || 0);
          updateMediaPositionState();
        }}
        onPlay={() => {
          if (audioRef.current) resumeEqContextIfAttached(audioRef.current);
          checkpointListening(false, true);
          updateMediaPositionState();
        }}
        onPlaying={() => {
          checkpointListening();
          setIsPlaying(true);
          updateMediaPositionState();
        }}
        onWaiting={() => checkpointListening(true)}
        onSeeking={() => checkpointListening(true, true)}
        onSeeked={() => {
          checkpointListening(false, true);
          updateMediaPositionState();
        }}
        onRateChange={() => {
          checkpointListening();
          updateMediaPositionState();
        }}
        onPause={(event) => {
          if (!event.currentTarget.paused) return;
          checkpointListening(true);
          setIsPlaying(false);
          persistPlaybackState(true);
          updateMediaPositionState();
          if (!offlineRef.current) void refreshPlays();
        }}
        onEnded={(event) => {
          if (!event.currentTarget.ended) return;
          finalizeCurrentSession();
          if (sleepTimerMode === 'end_of_track') {
            setSleepTimerMode('off');
            setIsPlaying(false);
            notify('info', 'Sleep timer paused playback at end of song');
            return;
          }
          playNext(true);
        }}
        onError={() => {
          finalizeCurrentSession();
          setIsPlaying(false);
          if (currentTrackId) {
            if (!offlineIds.has(currentTrackId)) {
              if (!navigator.onLine) {
                offlineRef.current = true;
                setIsOnline(false);
                notify(
                  'info',
                  'Device is offline — switch to Offline filter to play downloaded songs.'
                );
              } else {
                notify(
                  'error',
                  'Could not play this track right now — checking connection...'
                );
                void checkServerConnection();
              }
            } else {
              notify('error', 'Could not play cached track — try re-downloading.');
            }
          }
        }}
      />

      <ToastViewport
        toasts={toasts}
        onDismiss={(id) => setToasts((prev) => prev.filter((t) => t.id !== id))}
      />

      {/* Clean Minimal Top Header (Never Crowds or Wraps on Mobile!) */}
      <header className="sticky top-0 z-30 bg-zinc-950/85 backdrop-blur-xl border-b border-zinc-900/90 pt-safe">
        <div className="max-w-5xl mx-auto px-4 h-14 flex items-center justify-between gap-3 min-w-0">
          <div className="flex items-center gap-2.5 min-w-0">
            <img
              src="/icon-192.png"
              alt="PulseWrap"
              className="w-8 h-8 rounded-xl shadow-md ring-1 ring-white/10 shrink-0"
            />
            <span className="text-base font-bold tracking-tight text-white truncate">PulseWrap</span>
          </div>

          {/* Desktop Navigation Tabs (hidden on <md; mobile uses sleek Bottom Dock) */}
          <nav className="hidden md:flex items-center gap-1 bg-zinc-900/90 p-1 rounded-2xl border border-zinc-800/90">
            <button
              onClick={() => setTab('library')}
              className={`inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-xl text-xs font-semibold transition cursor-pointer ${
                tab === 'library' ? 'bg-zinc-800 text-white shadow-sm' : 'text-zinc-400 hover:text-white'
              }`}
            >
              <Library className="w-3.5 h-3.5" /> Library
            </button>
            <button
              onClick={() => setTab('artists')}
              className={`inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-xl text-xs font-semibold transition cursor-pointer ${
                tab === 'artists' ? 'bg-zinc-800 text-white shadow-sm' : 'text-zinc-400 hover:text-white'
              }`}
            >
              <Users className="w-3.5 h-3.5" /> Artists
              {unassignedCount > 0 && (
                <span className="px-1.5 py-0.2 rounded-full bg-amber-500/20 text-amber-300 text-[10px] font-bold">
                  {unassignedCount}
                </span>
              )}
            </button>
            <button
              onClick={() => setTab('telegram')}
              className={`inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-xl text-xs font-semibold transition cursor-pointer ${
                tab === 'telegram' ? 'bg-zinc-800 text-white shadow-sm' : 'text-zinc-400 hover:text-white'
              }`}
            >
              <CloudDownload className="w-3.5 h-3.5" /> Download
            </button>
            <button
              onClick={() => setTab('dashboard')}
              className={`inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-xl text-xs font-semibold transition cursor-pointer ${
                tab === 'dashboard' ? 'bg-zinc-800 text-white shadow-sm' : 'text-zinc-400 hover:text-white'
              }`}
            >
              <BarChart3 className="w-3.5 h-3.5" /> Monitor
            </button>
            <button
              onClick={() => setTab('settings')}
              className={`inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-xl text-xs font-semibold transition cursor-pointer ${
                tab === 'settings' ? 'bg-zinc-800 text-white shadow-sm' : 'text-zinc-400 hover:text-white'
              }`}
            >
              <Settings className="w-3.5 h-3.5" /> Setup
            </button>
          </nav>

          {/* Compact Status Pill & Update Ready Button */}
          <div className="flex items-center gap-1.5 shrink-0">
            {updateAvailable && (
              <button
                type="button"
                onClick={() => window.location.reload()}
                className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full bg-emerald-500 text-zinc-950 text-[11px] font-bold hover:bg-emerald-400 active:scale-95 transition cursor-pointer whitespace-nowrap"
              >
                <RefreshCw className="w-3 h-3" />
                <span>Update Ready</span>
              </button>
            )}
            <div className="flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-zinc-900/90 border border-zinc-800 text-[11px] font-medium shrink-0">
              <span
                className={`w-2 h-2 rounded-full ${
                  isOnline ? 'bg-emerald-400' : 'bg-cyan-400'
                }`}
              />
              <span className="text-zinc-300">{isOnline ? connectionLabel : 'Offline'}</span>
              {offlineSummary.count > 0 && (
                <span className="text-zinc-400">
                  • {offlineSummary.count}
                  <span className="hidden sm:inline"> ({formatBytes(offlineSummary.totalBytes)})</span>
                </span>
              )}
              {pendingReceipts > 0 && (
                <span className="text-amber-400">• {pendingReceipts}q</span>
              )}
              {pendingUploads > 0 && (
                <span className="text-emerald-300" title="Queued uploads waiting for home Wi-Fi">
                  • ↑{pendingUploads}
                </span>
              )}
            </div>
          </div>
        </div>
      </header>

      {/* Main Content */}
      <main className="flex-1 max-w-5xl w-full mx-auto px-3.5 sm:px-4 pt-4 min-w-0">
        {/* Clear Offline / Away-from-Home-Wi-Fi Notice Banner */}
        {!isOnline && (
          <div className="mb-4 rounded-2xl bg-cyan-500/10 border border-cyan-500/30 px-3.5 py-2.5 flex flex-col sm:flex-row sm:items-center justify-between gap-2.5 min-w-0">
            <div className="flex items-start sm:items-center gap-2.5 min-w-0">
              <WifiOff className="w-4 h-4 text-cyan-400 shrink-0 mt-0.5 sm:mt-0" />
              <div className="min-w-0">
                <div className="text-xs font-bold text-cyan-200">
                  {isPublicDomainHost()
                    ? 'Offline Mode — Server unreachable'
                    : 'Offline Mode — Not connected to home Wi-Fi'}
                </div>
                <div className="text-[11px] text-cyan-100/75 leading-snug">
                  {offlineSummary.count > 0
                    ? `${offlineSummary.count} downloaded ${offlineSummary.count === 1 ? 'song' : 'songs'} ready to play locally (${formatBytes(offlineSummary.totalBytes)}). Plays will sync back on Wi-Fi.`
                    : 'No songs saved offline yet. Connect to home Wi-Fi and tap Save Offline to listen away from home.'}
                </div>
              </div>
            </div>
            <div className="flex items-center gap-1.5 shrink-0">
              {offlineSummary.count > 0 && !(tab === 'library' && sourceFilter === 'offline') && (
                <button
                  type="button"
                  onClick={() => {
                    setTab('library');
                    setSelectedPlaylistId(null);
                    setSourceFilter('offline');
                  }}
                  className="px-2.5 py-1.5 rounded-xl bg-cyan-500/20 border border-cyan-400/35 text-cyan-200 text-[11px] font-semibold hover:bg-cyan-500/30 transition cursor-pointer whitespace-nowrap"
                >
                  Show Offline ({offlineSummary.count})
                </button>
              )}
              <button
                type="button"
                onClick={() => void handleRefresh()}
                className="px-2.5 py-1.5 rounded-xl bg-zinc-900/90 border border-zinc-700 text-zinc-300 text-[11px] font-semibold hover:text-white transition cursor-pointer whitespace-nowrap"
              >
                Retry
              </button>
            </div>
          </div>
        )}
        {tab === 'library' && (
          <div className="animate-fade-up space-y-4 min-w-0">
            {/* Songs | Albums Sub-View Switcher */}
            <div className="flex items-center justify-between gap-2">
              <div className="inline-flex items-center gap-1 bg-zinc-900/90 p-1 rounded-2xl border border-zinc-800/90">
                <button
                  type="button"
                  onClick={() => setLibrarySubView('songs')}
                  className={`inline-flex items-center gap-1.5 px-3 py-1 rounded-xl text-xs font-semibold transition cursor-pointer ${
                    librarySubView === 'songs'
                      ? 'bg-zinc-800 text-white shadow-sm'
                      : 'text-zinc-400 hover:text-white'
                  }`}
                >
                  <Library className="w-3.5 h-3.5" /> Songs
                </button>
                <button
                  type="button"
                  onClick={() => setLibrarySubView('albums')}
                  className={`inline-flex items-center gap-1.5 px-3 py-1 rounded-xl text-xs font-semibold transition cursor-pointer ${
                    librarySubView === 'albums'
                      ? 'bg-zinc-800 text-white shadow-sm'
                      : 'text-zinc-400 hover:text-white'
                  }`}
                >
                  <Disc3 className="w-3.5 h-3.5" /> Albums
                </button>
              </div>
              {desktopEqSupported && (
                <button
                  type="button"
                  onClick={() => setEqOpen(true)}
                  className={`hidden md:inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl border text-xs font-semibold transition cursor-pointer ${
                    eqConfig.preset !== 'flat'
                      ? 'bg-emerald-500/15 border-emerald-500/40 text-emerald-300'
                      : 'bg-zinc-900/90 border-zinc-800 text-zinc-400 hover:text-white'
                  }`}
                  title="Desktop Equalizer"
                >
                  <SlidersHorizontal className="w-3.5 h-3.5" />
                  <span>EQ{eqConfig.preset !== 'flat' ? `: ${eqConfig.preset === 'custom' ? 'Custom' : EQ_PRESETS[eqConfig.preset].label}` : ''}</span>
                </button>
              )}
            </div>

            {librarySubView === 'albums' ? (
              <AlbumsView
                tracks={availableTracks}
                artists={catalog.artists}
                currentTrackId={currentTrackId}
                isPlaying={isPlaying}
                offlineIds={offlineIds}
                onPlayTrack={(id, q) => void playTrack(id, q)}
                onOpenTrackMenu={openTrackMenu}
                onQueueTrack={enqueueNext}
                onDownloadAlbum={(albumTracks) => void handleDownloadVisibleOffline(albumTracks)}
                onSelectArtist={(artistId) => {
                  setSelectedArtistId(artistId);
                  setTab('artists');
                }}
                onLibraryChanged={() => void loadLibrary()}
                onNotify={notify}
              />
            ) : (
            <>
            {/* Search & Compact Quick Actions */}
            <div className="flex flex-col sm:flex-row gap-2.5 items-stretch sm:items-center min-w-0">
              <div className="relative flex-1 min-w-0">
                <Search className="w-4 h-4 text-zinc-500 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                <input
                  ref={searchInputRef}
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  placeholder="Search songs, artists, genres..."
                  className="w-full pl-10 pr-9 py-2.5 rounded-2xl bg-zinc-900/90 border border-zinc-800/90 text-[16px] sm:text-sm text-white placeholder-zinc-500 focus:outline-none focus:border-emerald-500 transition"
                />
                {search && (
                  <button
                    onClick={() => setSearch('')}
                    className="absolute right-3 top-1/2 -translate-y-1/2 text-zinc-500 hover:text-zinc-300 cursor-pointer"
                  >
                    <X className="w-4 h-4" />
                  </button>
                )}
              </div>

              <div className="flex items-center gap-2 shrink-0">
                <button
                  onClick={() => void handleDownloadVisibleOffline()}
                  disabled={Boolean(batchProgress)}
                  className="flex-1 sm:flex-none inline-flex items-center justify-center gap-1.5 px-3.5 py-2.5 rounded-2xl bg-zinc-900 border border-zinc-800 text-xs font-semibold text-cyan-300 hover:bg-zinc-800 active:scale-[0.97] transition whitespace-nowrap cursor-pointer"
                >
                  <HardDriveDownload className="w-3.5 h-3.5 shrink-0" />
                  <span>
                    {batchProgress
                      ? `${batchProgress.done}/${batchProgress.total}`
                      : 'Save Offline'}
                  </span>
                </button>

                <label className="flex-1 sm:flex-none inline-flex items-center justify-center gap-1.5 px-3.5 py-2.5 rounded-2xl bg-emerald-500 text-zinc-950 text-xs font-bold hover:bg-emerald-400 active:scale-[0.97] transition whitespace-nowrap cursor-pointer">
                  {uploading ? (
                    <Loader2 className="w-3.5 h-3.5 shrink-0 animate-spin" />
                  ) : (
                    <Upload className="w-3.5 h-3.5 shrink-0" />
                  )}
                  <span>
                    {uploadProgress
                      ? `Adding ${uploadProgress.done}/${uploadProgress.total}`
                      : uploading
                        ? 'Adding...'
                        : 'Bulk Upload'}
                  </span>
                  <input
                    type="file"
                    accept="audio/*,.mp3,.flac,.m4a,.ogg,.opus,.wav"
                    multiple
                    onChange={(e) => void handleUploadFiles(e)}
                    className="hidden"
                  />
                </label>

                <button
                  onClick={() => void handleRescan()}
                  disabled={rescanning}
                  className="p-2.5 rounded-2xl bg-zinc-900 border border-zinc-800 text-zinc-400 hover:text-white active:scale-95 transition shrink-0 cursor-pointer"
                  title="Rescan music folders"
                >
                  <FolderSync className={`w-4 h-4 ${rescanning ? 'animate-spin' : ''}`} />
                </button>
              </div>
            </div>

            {/* Clean Horizontal Filter & Playlist Strip (Wheel-Scrollable on PC, Hidden Scrollbar) */}
            <div
              onWheel={(e) => {
                if (Math.abs(e.deltaY) > Math.abs(e.deltaX) && e.currentTarget.scrollWidth > e.currentTarget.clientWidth) {
                  e.currentTarget.scrollLeft += e.deltaY;
                  e.preventDefault();
                }
              }}
              className="flex items-center gap-1.5 overflow-x-auto no-scrollbar pb-0.5 min-w-0"
            >
              {(
                [
                  { key: 'all', label: `All (${availableTracks.length})` },
                  { key: 'offline', label: `Offline (${offlineSummary.count})` },
                  ...(telegramCount > 0
                    ? [{ key: 'telegram' as SourceFilter, label: `Telegram (${telegramCount})` }]
                    : []),
                  ...(hasCloudTracks
                    ? [
                        {
                          key: 'on_laptop' as SourceFilter,
                          label: `On Laptop (${availableTracks.filter((t) => Boolean(t.on_laptop)).length})`
                        },
                        {
                          key: 'cloud_only' as SourceFilter,
                          label: `Cloud Only (${availableTracks.filter((t) => t.storage_provider === 's3' && !t.on_laptop).length})`
                        }
                      ]
                    : []),
                  {
                    key: 'local',
                    label: `Local (${availableTracks.filter((t) => t.source_origin === 'local' || t.source_origin === 'upload').length})`
                  }
                ] as Array<{ key: SourceFilter; label: string }>
              ).map((f) => (
                <button
                  key={f.key}
                  onClick={() => {
                    setSourceFilter(f.key);
                    setSelectedPlaylistId(null);
                  }}
                  className={`px-3 py-1.5 rounded-xl text-xs font-semibold whitespace-nowrap transition-all duration-150 cursor-pointer shrink-0 ${
                    sourceFilter === f.key && selectedPlaylistId === null
                      ? 'bg-emerald-500 text-zinc-950 shadow-sm'
                      : 'bg-zinc-900/90 text-zinc-400 border border-zinc-800/80 hover:text-white'
                  }`}
                >
                  {f.label}
                </button>
              ))}

              <div className="h-4 w-px bg-zinc-800 mx-1 shrink-0" />

              <button
                type="button"
                aria-label="Liked Songs"
                aria-pressed={selectedPlaylistId === 'liked'}
                onClick={() => setSelectedPlaylistId(selectedPlaylistId === 'liked' ? null : 'liked')}
                className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-semibold whitespace-nowrap transition cursor-pointer shrink-0 ${
                  selectedPlaylistId === 'liked'
                    ? 'bg-rose-500 text-white shadow-sm'
                    : 'bg-zinc-900/90 text-rose-300 border border-rose-500/30 hover:text-white hover:border-rose-400/60'
                }`}
              >
                <Heart className={`w-3.5 h-3.5 shrink-0 ${selectedPlaylistId === 'liked' ? 'fill-current' : 'fill-rose-400/30'}`} />
                <span>Liked Songs</span>
                <span className="opacity-80">({likedTracks.length})</span>
              </button>

              {recentTracks.length > 0 && (
                <button
                  type="button"
                  aria-label="Recently Played"
                  aria-pressed={selectedPlaylistId === 'recent'}
                  onClick={() => setSelectedPlaylistId(selectedPlaylistId === 'recent' ? null : 'recent')}
                  className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-semibold whitespace-nowrap transition cursor-pointer shrink-0 ${
                    selectedPlaylistId === 'recent'
                      ? 'bg-amber-500 text-zinc-950 shadow-sm'
                      : 'bg-zinc-900/90 text-amber-300 border border-amber-500/30 hover:text-white'
                  }`}
                >
                  <Clock className="w-3.5 h-3.5 shrink-0" />
                  <span>Recent</span>
                  <span className="opacity-80">({recentTracks.length})</span>
                </button>
              )}

              {topPlayedTracks.length > 0 && (
                <button
                  type="button"
                  aria-label="Most Played"
                  aria-pressed={selectedPlaylistId === 'top'}
                  onClick={() => setSelectedPlaylistId(selectedPlaylistId === 'top' ? null : 'top')}
                  className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-semibold whitespace-nowrap transition cursor-pointer shrink-0 ${
                    selectedPlaylistId === 'top'
                      ? 'bg-emerald-500 text-zinc-950 shadow-sm'
                      : 'bg-zinc-900/90 text-emerald-300 border border-emerald-500/30 hover:text-white'
                  }`}
                >
                  <Flame className="w-3.5 h-3.5 shrink-0" />
                  <span>Top</span>
                  <span className="opacity-80">({topPlayedTracks.length})</span>
                </button>
              )}

              {forgottenGems.length > 0 && (
                <button
                  type="button"
                  aria-label="Forgotten Gems"
                  aria-pressed={selectedPlaylistId === 'gems'}
                  onClick={() => setSelectedPlaylistId(selectedPlaylistId === 'gems' ? null : 'gems')}
                  className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-semibold whitespace-nowrap transition cursor-pointer shrink-0 ${
                    selectedPlaylistId === 'gems'
                      ? 'bg-purple-500 text-white shadow-sm'
                      : 'bg-zinc-900/90 text-purple-300 border border-purple-500/30 hover:text-white'
                  }`}
                >
                  <Sparkles className="w-3.5 h-3.5 shrink-0" />
                  <span>Gems</span>
                  <span className="opacity-80">({forgottenGems.length})</span>
                </button>
              )}

              {sortedPlaylists.map((pl) => (
                <button
                  key={pl.id}
                  aria-label={pl.name}
                  aria-pressed={selectedPlaylistId === pl.id}
                  onClick={() => setSelectedPlaylistId(selectedPlaylistId === pl.id ? null : pl.id)}
                  className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-semibold whitespace-nowrap transition cursor-pointer shrink-0 ${
                    selectedPlaylistId === pl.id
                      ? 'bg-indigo-500 text-white shadow-sm'
                      : 'bg-zinc-900/90 text-zinc-300 border border-zinc-800/80 hover:text-white'
                  }`}
                >
                  {pl.cover_path ? (
                    <CoverArt
                      coverPath={pl.cover_path}
                      title={pl.name}
                      className="w-4 h-4 rounded shrink-0"
                    />
                  ) : (
                    <ListMusic className="w-3.5 h-3.5 shrink-0" />
                  )}
                  <span className="max-w-[140px] truncate">{pl.name}</span>
                  <span className="opacity-70">({pl.trackIds.length})</span>
                </button>
              ))}

              <button
                onClick={() => {
                  setActionTrack(null);
                  setPlaylistError(null);
                  setNewPlaylistName('');
                  setPlaylistModalOpen(true);
                }}
                className="inline-flex items-center gap-1 px-3 py-1.5 rounded-xl bg-zinc-900/50 border border-dashed border-zinc-700/90 text-xs text-zinc-400 hover:text-white whitespace-nowrap shrink-0 cursor-pointer"
              >
                <Plus className="w-3.5 h-3.5" /> Playlist
              </button>

              {duplicateGroups.length > 0 && (
                <button
                  onClick={() => setDuplicatesOpen(true)}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-amber-500/15 border border-amber-500/35 text-xs font-semibold text-amber-300 hover:bg-amber-500/25 whitespace-nowrap shrink-0 cursor-pointer"
                >
                  <Copy className="w-3.5 h-3.5 shrink-0" />
                  Duplicates ({duplicateGroups.length})
                </button>
              )}
            </div>

            <div className="flex items-center flex-wrap gap-2">
              <select
                aria-label="Sort songs"
                value={trackSort}
                onChange={(event) => {
                  const next = { ...trackSorts, [sortKey]: event.target.value as TrackSort };
                  setTrackSorts(next);
                  localStorage.setItem('pulsewrap_track_sorts', JSON.stringify(next));
                }}
                className="max-w-full rounded-xl bg-zinc-900 border border-zinc-800 px-2.5 py-1.5 text-[16px] sm:text-sm text-zinc-200"
              >
                {Object.entries(TRACK_SORTS).map(([key, label]) => (
                  <option key={key} value={key}>{key === 'manual' && selectedPlaylist ? 'Playlist order' : label}</option>
                ))}
              </select>
              {availableGenres.length > 0 && (
                <select
                  aria-label="Filter by genre"
                  value={genreFilter}
                  onChange={(e) => setGenreFilter(e.target.value)}
                  className="max-w-full rounded-xl bg-zinc-900 border border-zinc-800 px-2.5 py-1.5 text-[16px] sm:text-sm text-zinc-200"
                >
                  <option value="all">All genres</option>
                  {availableGenres.map((g) => (
                    <option key={g} value={g}>{g}</option>
                  ))}
                </select>
              )}
              {catalog.playlists.length > 1 && (
                <select
                  aria-label="Sort playlists"
                  value={playlistSort}
                  onChange={(event) => {
                    const value = event.target.value as PlaylistSort;
                    setPlaylistSort(value);
                    localStorage.setItem('pulsewrap_playlist_sort', value);
                  }}
                  className="max-w-full rounded-xl bg-zinc-900 border border-zinc-800 px-2.5 py-1.5 text-[16px] sm:text-sm text-zinc-200"
                >
                  <option value="recent">Newest playlists</option>
                  <option value="name">Playlists A–Z</option>
                  <option value="size">Largest playlists</option>
                </select>
              )}
              <button
                type="button"
                aria-label="Up Next"
                onClick={() => setUpNextOpen(true)}
                className="inline-flex items-center gap-1.5 px-2.5 py-2 rounded-xl bg-zinc-900 border border-zinc-800 text-xs font-medium text-zinc-300 hover:text-white cursor-pointer"
              >
                <ListMusic className="w-4 h-4" /> Up Next{upNext.length > 0 ? ` (${upNext.length})` : ''}
              </button>
              <button
                type="button"
                aria-pressed={selectMode}
                onClick={() => (selectMode ? exitSelectMode() : setSelectMode(true))}
                className={`inline-flex items-center gap-1.5 px-2.5 py-2 rounded-xl border text-xs font-medium transition cursor-pointer ${
                  selectMode
                    ? 'bg-emerald-500/20 border-emerald-400/50 text-emerald-300'
                    : 'bg-zinc-900 border-zinc-800 text-zinc-300 hover:text-white'
                }`}
              >
                <CheckSquare className="w-4 h-4" /> {selectMode ? 'Done' : 'Select'}
              </button>
              <button
                type="button"
                aria-label="Refresh play counts"
                title="Refresh play counts"
                disabled={refreshing}
                onClick={() => void handleRefresh()}
                className="p-2 rounded-xl bg-zinc-900 border border-zinc-800 text-zinc-400 hover:text-white cursor-pointer"
              >
                <RefreshCw className={`w-4 h-4 ${refreshing ? 'animate-spin' : ''}`} />
              </button>
            </div>

            {/* Pinned Liked Songs Header Bar */}
            {selectedPlaylistId === 'liked' && (() => {
              const likedUndownloaded = visibleTracks.filter(
                (t) => t.playable && !offlineIds.has(t.id)
              ).length;
              const autoOfflineOn = autoOfflineTargets.has('liked');
              return (
                <div className="rounded-2xl bg-rose-500/10 border border-rose-500/25 p-3.5 flex flex-col sm:flex-row sm:items-center justify-between gap-3 min-w-0">
                  <div className="flex items-center gap-3 min-w-0">
                    <div className="w-14 h-14 rounded-2xl bg-gradient-to-br from-rose-500 to-pink-600 flex items-center justify-center shadow-lg ring-1 ring-white/15 shrink-0">
                      <Heart className="w-7 h-7 text-white fill-white" />
                    </div>
                    <div className="min-w-0 flex-1">
                      <div className="text-sm font-bold text-white truncate">Liked Songs</div>
                      <div className="text-xs text-rose-200/80">
                        {visibleTracks.length} {visibleTracks.length === 1 ? 'song' : 'songs'}
                        {visibleTracks.length > 0 && likedUndownloaded === 0 && (
                          <span className="text-emerald-300"> • All saved offline</span>
                        )}
                      </div>
                    </div>
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5 shrink-0">
                    {visibleTracks.length > 0 && (
                      <>
                        <button
                          type="button"
                          onClick={() => {
                            const ids = visibleTracks.map((t) => t.id);
                            void playTrack(ids[0], ids);
                          }}
                          className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-emerald-500 text-zinc-950 text-xs font-bold hover:bg-emerald-400 active:scale-95 transition cursor-pointer"
                        >
                          <Play className="w-3.5 h-3.5 fill-current" /> Play
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            const ids = [...visibleTracks.map((t) => t.id)].sort(() => Math.random() - 0.5);
                            void playTrack(ids[0], ids);
                          }}
                          className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-xl bg-zinc-900 border border-zinc-700 text-zinc-200 text-xs font-semibold hover:text-white cursor-pointer"
                          title="Shuffle Liked Songs"
                        >
                          <Shuffle className="w-3.5 h-3.5" />
                        </button>
                        <button
                          type="button"
                          disabled={Boolean(batchProgress) || likedUndownloaded === 0}
                          onClick={() => void handleDownloadVisibleOffline(visibleTracks)}
                          className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-semibold transition cursor-pointer ${
                            likedUndownloaded === 0
                              ? 'bg-emerald-500/15 border border-emerald-500/35 text-emerald-300'
                              : 'bg-zinc-900 border border-cyan-500/35 text-cyan-300 hover:bg-zinc-800'
                          }`}
                        >
                          {batchProgress ? (
                            <Loader2 className="w-3.5 h-3.5 animate-spin" />
                          ) : likedUndownloaded === 0 ? (
                            <CheckCircle2 className="w-3.5 h-3.5" />
                          ) : (
                            <HardDriveDownload className="w-3.5 h-3.5" />
                          )}
                          <span>
                            {batchProgress
                              ? `${batchProgress.done}/${batchProgress.total}`
                              : likedUndownloaded === 0
                                ? 'All Saved'
                                : `Download All (${likedUndownloaded})`}
                          </span>
                        </button>
                      </>
                    )}
                    <button
                      type="button"
                      aria-pressed={autoOfflineOn}
                      onClick={() => toggleAutoOfflineTarget('liked', 'Liked Songs')}
                      className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-semibold border transition cursor-pointer ${
                        autoOfflineOn
                          ? 'bg-cyan-500/20 border-cyan-400/50 text-cyan-200'
                          : 'bg-zinc-900 border-zinc-700 text-zinc-300 hover:text-white'
                      }`}
                      title="Automatically save newly liked songs offline when on home Wi-Fi"
                    >
                      <CloudDownload className="w-3.5 h-3.5" />
                      <span>{autoOfflineOn ? 'Keep Offline: On' : 'Keep Offline'}</span>
                    </button>
                  </div>
                </div>
              );
            })()}

            {/* Active Playlist Control Bar (with Cover Picture & Download All!) */}
            {selectedPlaylist && (() => {
              const playlistFallbackCover =
                selectedPlaylist.cover_path ||
                visibleTracks.find((t) => t.cover_path)?.cover_path ||
                null;
              const playlistUndownloaded = visibleTracks.filter(
                (t) => t.playable && !offlineIds.has(t.id)
              ).length;
              return (
              <div className="rounded-2xl bg-indigo-500/10 border border-indigo-500/25 p-3.5 flex flex-col sm:flex-row sm:items-center justify-between gap-3 min-w-0">
                <div className="flex items-center gap-3 min-w-0">
                  <div className="relative shrink-0">
                    <CoverArt
                      coverPath={playlistFallbackCover}
                      title={selectedPlaylist.name}
                      className="w-14 h-14 rounded-2xl shadow-lg ring-1 ring-white/10"
                    />
                    <label
                      className="absolute -bottom-1.5 -right-1.5 p-1.5 rounded-full bg-zinc-900 border border-zinc-700 text-zinc-200 hover:text-white shadow cursor-pointer transition"
                      title="Change playlist picture"
                    >
                      {uploadingPlaylistCover ? (
                        <Loader2 className="w-3 h-3 animate-spin text-emerald-400" />
                      ) : (
                        <Camera className="w-3 h-3" />
                      )}
                      <input
                        type="file"
                        accept="image/png,image/jpeg,image/webp"
                        onChange={(e) => void handleUploadPlaylistCover(selectedPlaylist.id, e)}
                        className="hidden"
                      />
                    </label>
                  </div>

                  <div className="min-w-0 flex-1">
                    {renamingPlaylistId === selectedPlaylist.id ? (
                      <form onSubmit={(e) => void handleRenamePlaylist(e)} className="flex items-center gap-2">
                        <input
                          value={renamePlaylistDraft}
                          onChange={(e) => setRenamePlaylistDraft(e.target.value)}
                          autoFocus
                          className="px-2.5 py-1 rounded-lg bg-zinc-950 border border-indigo-500 text-[16px] sm:text-sm text-white min-w-0 flex-1"
                        />
                        <button
                          type="submit"
                          className="p-1.5 rounded-lg bg-emerald-500 text-zinc-950 cursor-pointer"
                        >
                          <Check className="w-3.5 h-3.5" />
                        </button>
                        <button
                          type="button"
                          onClick={() => setRenamingPlaylistId(null)}
                          className="p-1.5 rounded-lg bg-zinc-800 text-zinc-300 cursor-pointer"
                        >
                          <X className="w-3.5 h-3.5" />
                        </button>
                      </form>
                    ) : (
                      <>
                        <div className="text-sm font-bold text-white truncate">{selectedPlaylist.name}</div>
                        <div className="text-xs text-indigo-200/80">
                          {visibleTracks.length} {visibleTracks.length === 1 ? 'song' : 'songs'}
                          {visibleTracks.length > 0 && playlistUndownloaded === 0 && (
                            <span className="text-emerald-300"> • All saved offline</span>
                          )}
                        </div>
                      </>
                    )}
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-1.5 shrink-0">
                  {visibleTracks.length > 0 && (
                    <>
                      <button
                        type="button"
                        onClick={() => {
                          const ids = visibleTracks.map((t) => t.id);
                          void playTrack(ids[0], ids);
                        }}
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-emerald-500 text-zinc-950 text-xs font-bold hover:bg-emerald-400 active:scale-95 transition cursor-pointer"
                      >
                        <Play className="w-3.5 h-3.5 fill-current" /> Play
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          const ids = [...visibleTracks.map((t) => t.id)].sort(() => Math.random() - 0.5);
                          void playTrack(ids[0], ids);
                        }}
                        className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-xl bg-zinc-900 border border-zinc-700 text-zinc-200 text-xs font-semibold hover:text-white cursor-pointer"
                        title="Shuffle playlist"
                      >
                        <Shuffle className="w-3.5 h-3.5" />
                      </button>
                      <button
                        type="button"
                        disabled={Boolean(batchProgress) || playlistUndownloaded === 0}
                        onClick={() => void handleDownloadVisibleOffline(visibleTracks)}
                        className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-semibold transition cursor-pointer ${
                          playlistUndownloaded === 0
                            ? 'bg-emerald-500/15 border border-emerald-500/35 text-emerald-300'
                            : 'bg-zinc-900 border border-cyan-500/35 text-cyan-300 hover:bg-zinc-800'
                        }`}
                      >
                        {batchProgress ? (
                          <Loader2 className="w-3.5 h-3.5 animate-spin" />
                        ) : playlistUndownloaded === 0 ? (
                          <CheckCircle2 className="w-3.5 h-3.5" />
                        ) : (
                          <HardDriveDownload className="w-3.5 h-3.5" />
                        )}
                        <span>
                          {batchProgress
                            ? `${batchProgress.done}/${batchProgress.total}`
                            : playlistUndownloaded === 0
                              ? 'All Saved'
                              : `Download All (${playlistUndownloaded})`}
                        </span>
                      </button>
                    </>
                  )}
                  <button
                    type="button"
                    aria-pressed={autoOfflineTargets.has(`playlist:${selectedPlaylist.id}`)}
                    onClick={() =>
                      toggleAutoOfflineTarget(`playlist:${selectedPlaylist.id}`, selectedPlaylist.name)
                    }
                    className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-semibold border transition cursor-pointer ${
                      autoOfflineTargets.has(`playlist:${selectedPlaylist.id}`)
                        ? 'bg-cyan-500/20 border-cyan-400/50 text-cyan-200'
                        : 'bg-zinc-900 border-zinc-700 text-zinc-300 hover:text-white'
                    }`}
                    title="Automatically save songs in this playlist offline on home Wi-Fi"
                  >
                    <CloudDownload className="w-3.5 h-3.5" />
                    <span>
                      {autoOfflineTargets.has(`playlist:${selectedPlaylist.id}`)
                        ? 'Keep Offline: On'
                        : 'Keep Offline'}
                    </span>
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setAddSongsSearch('');
                      setAddSongsModalOpen(true);
                    }}
                    className="inline-flex items-center gap-1 px-3 py-1.5 rounded-xl bg-indigo-500 text-white text-xs font-semibold hover:bg-indigo-400 active:scale-95 transition cursor-pointer"
                  >
                    <Plus className="w-3.5 h-3.5" /> Add Songs
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleExportPlaylistM3u(selectedPlaylist.id, selectedPlaylist.name)}
                    className="p-1.5 rounded-xl bg-zinc-900 border border-zinc-800 text-zinc-400 hover:text-emerald-300 cursor-pointer"
                    title="Export playlist as M3U8"
                  >
                    <Download className="w-3.5 h-3.5" />
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setRenamingPlaylistId(selectedPlaylist.id);
                      setRenamePlaylistDraft(selectedPlaylist.name);
                    }}
                    className="p-1.5 rounded-xl bg-zinc-900 border border-zinc-800 text-zinc-400 hover:text-white cursor-pointer"
                    title="Rename playlist"
                  >
                    <Pencil className="w-3.5 h-3.5" />
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleDeletePlaylist(selectedPlaylist.id, selectedPlaylist.name)}
                    className="p-1.5 rounded-xl bg-zinc-900 border border-zinc-800 text-zinc-400 hover:text-rose-400 cursor-pointer"
                    title="Delete playlist"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                </div>
              </div>
              );
            })()}

            {/* Track List — Zero Cramped Wrapping, Live Equalizer, Clean Action Menu */}
            {!visibleTracks.length ? (
              <div className="rounded-3xl bg-zinc-900/50 border border-zinc-800/70 p-8 sm:p-10 text-center space-y-2.5">
                <p className="text-sm sm:text-base font-semibold text-white">No songs in this view</p>
                <p className="text-xs text-zinc-400 max-w-sm mx-auto leading-relaxed">
                  Drop audio files into <code className="text-emerald-300">~/Music</code> on your Linux laptop or tap{' '}
                  <strong>Upload</strong> above.
                </p>
              </div>
            ) : (
              <div className="space-y-1.5 min-w-0">
                {visibleTracks.map((track) => {
                  const active = currentTrackId === track.id;
                  const cached = offlineIds.has(track.id);
                  const downloading = downloadingIds.has(track.id);
                  const checked = selectedTrackIds.has(track.id);

                  return (
                    <SongRow
                      key={track.id}
                      onQueue={() => enqueueNext(track)}
                      onPlaylist={() => openTrackMenu(track, true)}
                      onMenu={() => openTrackMenu(track)}
                      onPlay={() => {
                        if (selectMode) {
                          toggleSelectTrack(track.id);
                          return;
                        }
                        if (track.playable || cached) {
                          void playTrack(
                            track.id,
                            visibleTracks
                              .filter((t) => t.playable || offlineIds.has(t.id))
                              .map((t) => t.id)
                          );
                        }
                      }}
                      className={`group flex items-center gap-3 p-2.5 rounded-2xl border transition-all duration-150 min-w-0 ${
                        selectMode && checked
                          ? 'bg-indigo-500/15 border-indigo-500/45'
                          : active
                            ? 'bg-emerald-500/10 border-emerald-500/35'
                            : 'bg-zinc-900/45 border-zinc-900/90 hover:bg-zinc-900/90 hover:border-zinc-800'
                      } ${!isOnline && !cached ? 'opacity-50' : ''} active:scale-[0.99] cursor-pointer`}
                    >
                      {selectMode && (
                        <div className="shrink-0 text-indigo-400">
                          {checked ? (
                            <CheckSquare className="w-5 h-5" />
                          ) : (
                            <Square className="w-5 h-5 text-zinc-600" />
                          )}
                        </div>
                      )}
                      <div className="relative shrink-0">
                        <CoverArt
                          coverPath={track.cover_path}
                          title={track.title}
                          className="w-11 h-11 rounded-xl"
                        />
                        {active && isPlaying && (
                          <div className="absolute inset-0 rounded-xl bg-black/55 flex items-end justify-center gap-0.5 pb-3">
                            <span className="w-1 bg-emerald-400 rounded-full eq-bar-1" />
                            <span className="w-1 bg-emerald-400 rounded-full eq-bar-2" />
                            <span className="w-1 bg-emerald-400 rounded-full eq-bar-3" />
                          </div>
                        )}
                      </div>

                      <div className="flex-1 min-w-0">
                        <div className="flex items-center gap-1.5 min-w-0">
                          <span
                            className={`text-sm font-semibold truncate ${
                              active ? 'text-emerald-400' : 'text-zinc-100'
                            }`}
                          >
                            {track.title}
                          </span>
                          {downloading ? (
                            <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md bg-cyan-500/20 text-cyan-300 text-[10px] font-semibold shrink-0">
                              <Loader2 className="w-2.5 h-2.5 animate-spin" />
                              Saving...
                            </span>
                          ) : cached ? (
                            <span
                              className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded-md bg-emerald-500/15 text-emerald-300 text-[10px] font-semibold shrink-0"
                              title="Downloaded on this device"
                            >
                              <CheckCircle2 className="w-2.5 h-2.5" />
                              Saved
                            </span>
                          ) : null}
                          {!isOnline && !cached && (
                            <span className="px-1.5 py-0.5 rounded-md bg-zinc-800 text-zinc-400 text-[10px] font-medium shrink-0">
                              Wi-Fi
                            </span>
                          )}
                          {track.audio_quality && (
                            <span
                              className={`px-1.5 py-0.2 rounded-md text-[10px] font-semibold tracking-tight shrink-0 ${qualityBadgeClass(
                                track.audio_quality
                              )}`}
                            >
                              {track.audio_quality}
                            </span>
                          )}
                          {track.source_origin === 'telegram' && (
                            <span className="px-1.5 py-0.5 rounded-md bg-sky-500/15 text-sky-300 text-[10px] font-semibold shrink-0">
                              TG
                            </span>
                          )}
                          {track.laptop_pull_status === 'pending' || track.laptop_pull_status === 'downloading' ? (
                            <span
                              className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded-md bg-indigo-500/15 text-indigo-300 text-[10px] font-semibold shrink-0"
                              title="Queued to download to your laptop"
                            >
                              <Loader2 className="w-2.5 h-2.5 animate-spin" />
                              Laptop
                            </span>
                          ) : hasCloudTracks && track.on_laptop ? (
                            <span
                              className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded-md bg-zinc-800/90 text-emerald-300 border border-emerald-500/20 text-[10px] font-semibold shrink-0"
                              title="Stored locally on your laptop"
                            >
                              <Laptop className="w-2.5 h-2.5" />
                              PC
                            </span>
                          ) : track.storage_provider === 's3' && !track.on_laptop ? (
                            <span
                              className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded-md bg-sky-500/10 text-sky-300 border border-sky-500/20 text-[10px] font-semibold shrink-0"
                              title="Cloud-only (streams from ArvanCloud S3)"
                            >
                              <Cloud className="w-2.5 h-2.5" />
                            </span>
                          ) : null}
                        </div>

                        <div className="flex items-center gap-1.5 text-xs text-zinc-400 min-w-0 mt-0.5">
                          <span className="truncate">{track.artist_name}</span>
                          {track.duration_sec > 0 && (
                            <span className="text-zinc-500 shrink-0 tabular-nums">
                              • {formatTime(track.duration_sec)}
                            </span>
                          )}
                          {track.play_count > 0 && (
                            <span className="text-emerald-400/90 shrink-0 tabular-nums">
                              • {track.play_count}x
                            </span>
                          )}
                        </div>
                      </div>

                      {/* Clean Minimal Right Actions: Heart + Per-Song Download Indicator + Playlist Reorder/Remove + ••• Options */}
                      <div
                        className="flex items-center gap-0.5 shrink-0"
                        onClick={(e) => e.stopPropagation()}
                      >
                        <button
                          type="button"
                          aria-label={track.is_liked ? `Unlike ${track.title}` : `Like ${track.title}`}
                          onClick={(e) => void toggleLikeTrack(track, e)}
                          className={`p-1.5 sm:p-2 rounded-xl transition active:scale-90 cursor-pointer ${
                            track.is_liked
                              ? 'text-rose-400 hover:text-rose-300'
                              : 'text-zinc-600 hover:text-rose-300'
                          }`}
                          title={track.is_liked ? 'Remove from Liked Songs' : 'Add to Liked Songs'}
                        >
                          <Heart className={`w-4 h-4 ${track.is_liked ? 'fill-current' : ''}`} />
                        </button>
                        {(Boolean(track.playable) || cached) && (
                          <button
                            onClick={(e) => void handleToggleOfflineTrack(track, e)}
                            disabled={downloading}
                            className={`p-1.5 sm:p-2 rounded-xl transition active:scale-90 cursor-pointer ${
                              downloading
                                ? 'text-cyan-400'
                                : cached
                                  ? 'text-emerald-400'
                                  : 'text-zinc-500 hover:text-cyan-300'
                            }`}
                            title={
                              downloading
                                ? 'Downloading...'
                                : cached
                                  ? 'Saved offline'
                                  : 'Download offline'
                            }
                          >
                            {downloading ? (
                              <Loader2 className="w-4 h-4 animate-spin" />
                            ) : cached ? (
                              <CheckCircle2 className="w-4 h-4" />
                            ) : (
                              <CloudDownload className="w-4 h-4" />
                            )}
                          </button>
                        )}

                        {selectedPlaylist && (
                          <>
                            {trackSort === 'manual' && (
                              <>
                                <button
                                  onClick={() => void handleMovePlaylistTrack(selectedPlaylist.id, track.id, -1)}
                                  className="p-1.5 rounded-lg text-zinc-500 hover:text-white cursor-pointer"
                                  title="Move up"
                                >
                                  <ArrowUp className="w-3.5 h-3.5" />
                                </button>
                                <button
                                  onClick={() => void handleMovePlaylistTrack(selectedPlaylist.id, track.id, 1)}
                                  className="p-1.5 rounded-lg text-zinc-500 hover:text-white cursor-pointer"
                                  title="Move down"
                                >
                                  <ArrowDown className="w-3.5 h-3.5" />
                                </button>
                              </>
                            )}
                            <button
                              onClick={() => void handleRemoveTrackFromPlaylist(selectedPlaylist.id, track)}
                              className="p-1.5 rounded-lg text-zinc-500 hover:text-rose-400 cursor-pointer"
                              title="Remove from playlist"
                            >
                              <X className="w-3.5 h-3.5" />
                            </button>
                          </>
                        )}

                        <button
                          onClick={() => openTrackMenu(track)}
                          className="p-2 rounded-xl text-zinc-500 hover:text-white active:scale-90 transition cursor-pointer"
                          title="Track options"
                        >
                          <MoreHorizontal className="w-4 h-4" />
                        </button>
                      </div>
                    </SongRow>
                  );
                })}
              </div>
            )}
            </>
            )}
          </div>
        )}

        {tab === 'artists' && (
          <ArtistsView
            artists={catalog.artists}
            tracks={tracksWithLocalPlays}
            selectedArtistId={selectedArtistId}
            onSelectArtistId={setSelectedArtistId}
            currentTrackId={currentTrackId}
            isPlaying={isPlaying}
            offlineIds={offlineIds}
            onPlayTrack={(id, q) => void playTrack(id, q)}
            onOpenTrackMenu={openTrackMenu}
            onQueueTrack={enqueueNext}
            onAssignArtist={(track) => setAssigningArtistTrack(track)}
            onDownloadAlbum={(albumTracks) => void handleDownloadVisibleOffline(albumTracks)}
            onLibraryChanged={() => void loadLibrary()}
            onNotify={notify}
          />
        )}

        {tab === 'telegram' && (
          <TelegramView
            onLibraryChanged={() => void loadLibrary()}
            onNotify={notify}
          />
        )}

        {tab === 'dashboard' && (
          <DashboardView
            onPlayTrackId={(id) => void playTrack(id)}
            onContinueFromLinux={handleContinueFromLinux}
            onOpenWrapped={(periodKey) => {
              setWrappedInitialPeriod(periodKey);
              setWrappedOpen(true);
            }}
            onSessionDeleted={() => {
              void loadLibrary();
              setStatsRefreshCounter((c) => c + 1);
            }}
            onNotify={notify}
            refreshTrigger={statsRefreshCounter}
          />
        )}

        {tab === 'settings' && (
          <SettingsView
            artists={catalog.artists}
            tracks={tracksWithLocalPlays}
            devices={catalog.devices}
            autoOfflineCount={autoOfflineTargets.size}
            onLibraryChanged={() => void loadLibrary()}
            onOfflineChanged={() => void refreshOfflineState()}
            onReconnect={() => void handleRefresh()}
            onSyncAllCovers={async () => {
              const names = [
                ...catalog.tracks.map((t) => t.cover_path),
                ...catalog.artists.map((a) => a.image_path),
                ...catalog.playlists.map((p) => p.cover_path)
              ];
              return syncAllCatalogCovers(names);
            }}
            onNotify={notify}
            onSignedOut={() => {
              setAuthOfflineBypass(false);
              setAuthLocked(true);
            }}
          />
        )}
      </main>

      {/* Floating Multi-Select Batch Action Bar */}
      {selectMode && tab === 'library' && (
        <div className="fixed inset-x-0 bottom-[calc(8.2rem+env(safe-area-inset-bottom))] md:bottom-20 z-45 px-3 pointer-events-none">
          <div className="pointer-events-auto max-w-2xl mx-auto rounded-2xl bg-zinc-900/95 backdrop-blur-2xl border border-indigo-500/40 shadow-2xl px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2 text-xs font-semibold text-white">
              <span>{selectedTrackIds.size} selected</span>
              <button
                type="button"
                onClick={() =>
                  setSelectedTrackIds(
                    selectedTrackIds.size === visibleTracks.length
                      ? new Set()
                      : new Set(visibleTracks.map((t) => t.id))
                  )
                }
                className="text-indigo-300 hover:text-white cursor-pointer"
              >
                {selectedTrackIds.size === visibleTracks.length ? 'Clear' : 'Select All'}
              </button>
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              <button
                type="button"
                disabled={selectedTrackIds.size === 0}
                onClick={() => {
                  const chosen = visibleTracks.filter((t) => selectedTrackIds.has(t.id));
                  void handleDownloadVisibleOffline(chosen);
                  exitSelectMode();
                }}
                className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-xl bg-cyan-500/20 border border-cyan-400/40 text-cyan-200 text-xs font-semibold disabled:opacity-40 cursor-pointer"
              >
                <CloudDownload className="w-3.5 h-3.5" /> Offline
              </button>
              <button
                type="button"
                disabled={selectedTrackIds.size === 0}
                onClick={() => void handleBatchLike()}
                className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-xl bg-rose-500/20 border border-rose-400/40 text-rose-200 text-xs font-semibold disabled:opacity-40 cursor-pointer"
              >
                <Heart className="w-3.5 h-3.5" /> Like
              </button>
              {catalog.playlists.length > 0 && (
                <button
                  type="button"
                  disabled={selectedTrackIds.size === 0}
                  onClick={() => setBatchPlaylistPickerOpen((o) => !o)}
                  className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-xl bg-indigo-500/20 border border-indigo-400/40 text-indigo-200 text-xs font-semibold disabled:opacity-40 cursor-pointer"
                >
                  <ListPlus className="w-3.5 h-3.5" /> Playlist
                </button>
              )}
              {batchConfirmDelete ? (
                <button
                  type="button"
                  onClick={() => void handleBatchDelete()}
                  className="px-2.5 py-1.5 rounded-xl bg-rose-500 text-white text-xs font-bold cursor-pointer"
                >
                  Confirm Delete
                </button>
              ) : (
                <button
                  type="button"
                  disabled={selectedTrackIds.size === 0}
                  onClick={() => setBatchConfirmDelete(true)}
                  className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-xl bg-zinc-800 text-rose-300 text-xs font-semibold disabled:opacity-40 cursor-pointer"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                </button>
              )}
            </div>
            {batchPlaylistPickerOpen && catalog.playlists.length > 0 && (
              <div className="w-full pt-2 border-t border-zinc-800 flex flex-wrap gap-1.5">
                {sortedPlaylists.map((pl) => (
                  <button
                    key={pl.id}
                    type="button"
                    onClick={() => void handleBatchAddToPlaylist(pl.id, pl.name)}
                    className="px-2.5 py-1 rounded-xl bg-zinc-800 hover:bg-indigo-500 text-xs text-zinc-200 hover:text-white transition cursor-pointer"
                  >
                    + {pl.name}
                  </button>
                ))}
              </div>
            )}
          </div>
        </div>
      )}

      {/* Floating Glass Mini-Player Pill (Tappable to Open Full-Screen Now Playing!) */}
      {currentTrack && (
        <div className="fixed inset-x-0 bottom-[calc(3.9rem+env(safe-area-inset-bottom))] md:bottom-3 z-40 px-2.5 sm:px-4 pointer-events-none">
          <div
            title="Open Now Playing"
            onClick={() => setNowPlayingExpanded(true)}
            className="pointer-events-auto max-w-3xl mx-auto relative overflow-hidden rounded-2xl bg-zinc-900/95 backdrop-blur-2xl border border-white/10 shadow-2xl shadow-black/70 px-3 py-2 flex items-center gap-3 cursor-pointer active:scale-[0.99] transition"
          >
            <CoverArt
              coverPath={currentTrack.cover_path}
              title={currentTrack.title}
              className="w-10 h-10 rounded-xl"
            />

            <div className="flex-1 min-w-0">
              <div className="text-xs sm:text-sm font-bold text-white truncate">
                {currentTrack.title}
              </div>
              <div className="flex items-center gap-1.5 text-[11px] text-zinc-400 min-w-0">
                <span className="truncate">{currentTrack.artist_name}</span>
                <span
                  className={`px-1.5 py-0.2 rounded text-[10px] font-semibold tabular-nums shrink-0 ${
                    liveSessionSec >= 30
                      ? 'bg-emerald-500/20 text-emerald-300'
                      : 'bg-zinc-800 text-zinc-400'
                  }`}
                >
                  {liveSessionSec >= 30 ? `+1 Play` : `${liveSessionSec}s/30s`}
                </span>
                {sleepTimerMode !== 'off' && (
                  <span className="inline-flex items-center gap-0.5 px-1.5 py-0.2 rounded bg-indigo-500/20 text-indigo-300 text-[10px] font-semibold tabular-nums shrink-0">
                    <Moon className="w-2.5 h-2.5" />
                    {sleepTimerMode === 'end_of_track' ? 'End' : formatCountdown(sleepTimerRemainingSec)}
                  </span>
                )}
              </div>
            </div>

            <div
              className="flex items-center gap-1 shrink-0"
              onClick={(e) => e.stopPropagation()}
            >
              {/* Desktop Volume Slider */}
              <div className="hidden md:flex items-center gap-1.5 mr-1">
                <button
                  type="button"
                  aria-label={muted || volume === 0 ? 'Unmute' : 'Mute'}
                  onClick={() => setMuted((m) => !m)}
                  className="p-1.5 rounded-lg text-zinc-400 hover:text-white transition cursor-pointer"
                  title="Mute / Unmute (M)"
                >
                  {muted || volume === 0 ? (
                    <VolumeX className="w-4 h-4" />
                  ) : volume < 0.5 ? (
                    <Volume1 className="w-4 h-4" />
                  ) : (
                    <Volume2 className="w-4 h-4" />
                  )}
                </button>
                <input
                  type="range"
                  aria-label="Volume"
                  min={0}
                  max={1}
                  step={0.02}
                  value={muted ? 0 : volume}
                  onChange={(e) => {
                    const next = Number(e.target.value);
                    setVolume(next);
                    if (next > 0 && muted) setMuted(false);
                  }}
                  className="w-20 h-1 accent-emerald-400 bg-zinc-700 rounded-lg cursor-pointer"
                />
              </div>

              <button
                type="button"
                aria-label={currentTrack.is_liked ? 'Unlike current song' : 'Like current song'}
                onClick={(e) => void toggleLikeTrack(currentTrack, e)}
                className={`hidden sm:flex p-2 rounded-xl transition active:scale-90 cursor-pointer ${
                  currentTrack.is_liked ? 'text-rose-400' : 'text-zinc-400 hover:text-rose-300'
                }`}
                title="Like song (L)"
              >
                <Heart className={`w-4 h-4 ${currentTrack.is_liked ? 'fill-current' : ''}`} />
              </button>

              <button
                onClick={() => void togglePlayPause()}
                className="w-9 h-9 rounded-full bg-emerald-500 text-zinc-950 flex items-center justify-center hover:bg-emerald-400 active:scale-90 transition cursor-pointer"
              >
                {isPlaying ? (
                  <Pause className="w-4 h-4 fill-current" />
                ) : (
                  <Play className="w-4 h-4 fill-current ml-0.5" />
                )}
              </button>
              <button
                onClick={() => playNext(false)}
                className="p-2 rounded-xl text-zinc-300 hover:text-white active:scale-90 transition cursor-pointer"
              >
                <SkipForward className="w-4 h-4" />
              </button>
            </div>

            {/* Thin Bottom Edge Progress Line */}
            <div className="absolute bottom-0 inset-x-0 h-[2px] bg-zinc-800">
              <div
                style={{ width: `${progressPercent}%` }}
                className="h-full bg-emerald-400 transition-[width] duration-200"
              />
            </div>
          </div>
        </div>
      )}

      {/* Dedicated Mobile iOS Bottom Tab Bar (md:hidden) */}
      <nav className="md:hidden fixed bottom-0 inset-x-0 z-40 bg-zinc-950/92 backdrop-blur-2xl border-t border-zinc-900 pb-safe">
        <div className="grid grid-cols-5 h-14 px-1">
          <button
            onClick={() => setTab('library')}
            className={`flex flex-col items-center justify-center gap-0.5 text-[10px] font-medium transition cursor-pointer min-w-0 ${
              tab === 'library' ? 'text-emerald-400' : 'text-zinc-500'
            }`}
          >
            <Library className="w-5 h-5" />
            <span className="truncate">Library</span>
          </button>

          <button
            onClick={() => setTab('artists')}
            className={`relative flex flex-col items-center justify-center gap-0.5 text-[10px] font-medium transition cursor-pointer min-w-0 ${
              tab === 'artists' ? 'text-emerald-400' : 'text-zinc-500'
            }`}
          >
            <Users className="w-5 h-5" />
            <span className="truncate">Artists</span>
            {unassignedCount > 0 && (
              <span className="absolute top-1.5 right-3 w-2 h-2 rounded-full bg-amber-400" />
            )}
          </button>

          <button
            onClick={() => setTab('telegram')}
            className={`flex flex-col items-center justify-center gap-0.5 text-[10px] font-medium transition cursor-pointer min-w-0 ${
              tab === 'telegram' ? 'text-emerald-400' : 'text-zinc-500'
            }`}
          >
            <CloudDownload className="w-5 h-5" />
            <span className="truncate">Download</span>
          </button>

          <button
            onClick={() => setTab('dashboard')}
            className={`flex flex-col items-center justify-center gap-0.5 text-[10px] font-medium transition cursor-pointer min-w-0 ${
              tab === 'dashboard' ? 'text-emerald-400' : 'text-zinc-500'
            }`}
          >
            <BarChart3 className="w-5 h-5" />
            <span className="truncate">Monitor</span>
          </button>

          <button
            onClick={() => setTab('settings')}
            className={`flex flex-col items-center justify-center gap-0.5 text-[10px] font-medium transition cursor-pointer min-w-0 ${
              tab === 'settings' ? 'text-emerald-400' : 'text-zinc-500'
            }`}
          >
            <Settings className="w-5 h-5" />
            <span className="truncate">Setup</span>
          </button>
        </div>
      </nav>

      {/* Expandable Full-Screen Now Playing Sheet (Apple Music Style + Ambient Glow + Gestures + Lyrics Tab!) */}
      {nowPlayingExpanded && currentTrack && (
        <div className="fixed inset-0 z-[55] bg-zinc-950/98 backdrop-blur-3xl overflow-hidden flex flex-col justify-between px-6 pt-[calc(1rem+env(safe-area-inset-top))] pb-[calc(1.5rem+env(safe-area-inset-bottom))] animate-sheet-up">
          {/* Dynamic Ambient Cover Art Glow */}
          {currentTrack.cover_path && (
            <div aria-hidden="true" className="pointer-events-none absolute inset-0 -z-10 overflow-hidden">
              <CoverArt
                coverPath={currentTrack.cover_path}
                title=""
                className="w-full h-full opacity-25 blur-3xl scale-125"
              />
              <div className="absolute inset-0 bg-gradient-to-b from-zinc-950/70 via-zinc-950/80 to-zinc-950/95" />
            </div>
          )}

          {/* Top Dismiss Bar (Swipe Down to Close!) + Player/Lyrics Switcher */}
          <div
            onPointerDown={(e) => {
              npSheetSwipeRef.current = { x: e.clientX, y: e.clientY };
            }}
            onPointerUp={(e) => {
              const start = npSheetSwipeRef.current;
              npSheetSwipeRef.current = null;
              if (start && e.clientY - start.y > 65 && Math.abs(e.clientX - start.x) < 80) {
                setNowPlayingExpanded(false);
              }
            }}
            className="max-w-md w-full mx-auto flex items-center justify-between gap-2 shrink-0 touch-none"
          >
            <button
              aria-label="Close Now Playing"
              onClick={() => setNowPlayingExpanded(false)}
              className="p-2 -ml-2 rounded-full text-zinc-400 hover:text-white active:scale-90 transition cursor-pointer"
            >
              <ChevronDown className="w-6 h-6" />
            </button>

            <div className="flex items-center gap-1 bg-zinc-900/90 p-1 rounded-2xl border border-zinc-800/90">
              <button
                type="button"
                onClick={() => setNowPlayingTab('player')}
                className={`px-3 py-1 rounded-xl text-xs font-semibold transition cursor-pointer ${
                  nowPlayingTab === 'player' ? 'bg-zinc-800 text-white' : 'text-zinc-400 hover:text-white'
                }`}
              >
                Player
              </button>
              <button
                type="button"
                onClick={() => setNowPlayingTab('lyrics')}
                className={`inline-flex items-center gap-1 px-3 py-1 rounded-xl text-xs font-semibold transition cursor-pointer ${
                  nowPlayingTab === 'lyrics' ? 'bg-emerald-500 text-zinc-950' : 'text-zinc-400 hover:text-white'
                }`}
              >
                <Mic2 className="w-3 h-3" />
                Lyrics
              </button>
            </div>

            <div className="flex items-center gap-0.5 -mr-2">
              <button
                type="button"
                aria-label="Sleep Timer"
                onClick={() => setSleepTimerOpen(true)}
                className={`p-2 rounded-full active:scale-90 transition cursor-pointer ${
                  sleepTimerMode !== 'off'
                    ? 'text-indigo-300 bg-indigo-500/20'
                    : 'text-zinc-400 hover:text-white'
                }`}
                title="Sleep Timer"
              >
                <Moon className="w-4 h-4" />
              </button>
              <button
                onClick={() => {
                  setNowPlayingExpanded(false);
                  setEditingTrack(currentTrack);
                }}
                className="p-2 rounded-full text-zinc-400 hover:text-white active:scale-90 transition cursor-pointer"
                title="Edit song tags"
              >
                <Edit3 className="w-4 h-4" />
              </button>
            </div>
          </div>

          {nowPlayingTab === 'lyrics' ? (
            <>
              <div className="flex-1 flex flex-col min-h-0 py-3">
                <LyricsPanel
                  key={currentTrack.id}
                  track={currentTrack}
                  currentTime={currentTime}
                  onSeek={(sec) => {
                    setCurrentTime(sec);
                    seekPlayback(sec);
                  }}
                  onNotify={notify}
                />
              </div>

              {/* Compact Bottom Controls While Reading Lyrics */}
              <div className="max-w-md w-full mx-auto pt-3 border-t border-white/10 space-y-2.5 shrink-0">
                <input
                  type="range"
                  min={0}
                  max={duration || 100}
                  step={0.25}
                  value={Math.min(currentTime, duration || 100)}
                  onChange={(e) => {
                    const next = Number(e.target.value);
                    setCurrentTime(next);
                    seekPlayback(next);
                  }}
                  className="w-full h-1 accent-emerald-400 bg-zinc-800 rounded-lg cursor-pointer"
                />
                <div className="flex items-center justify-between">
                  <span className="text-[11px] text-zinc-400 tabular-nums w-10">
                    {formatTime(currentTime)}
                  </span>
                  <div className="flex items-center gap-4">
                    <button
                      onClick={playPrev}
                      className="p-2 text-zinc-200 hover:text-white active:scale-90 transition cursor-pointer"
                    >
                      <SkipBack className="w-5 h-5 fill-current" />
                    </button>
                    <button
                      onClick={() => void togglePlayPause()}
                      className="w-11 h-11 rounded-full bg-emerald-500 text-zinc-950 flex items-center justify-center hover:bg-emerald-400 active:scale-90 transition cursor-pointer"
                    >
                      {isPlaying ? (
                        <Pause className="w-5 h-5 fill-current" />
                      ) : (
                        <Play className="w-5 h-5 fill-current ml-0.5" />
                      )}
                    </button>
                    <button
                      onClick={() => playNext(false)}
                      className="p-2 text-zinc-200 hover:text-white active:scale-90 transition cursor-pointer"
                    >
                      <SkipForward className="w-5 h-5 fill-current" />
                    </button>
                  </div>
                  <span className="text-[11px] text-zinc-400 tabular-nums w-10 text-right">
                    {formatTime(duration)}
                  </span>
                </div>
              </div>
            </>
          ) : (
            <>
              {/* Large Album Art with Play/Pause Spring Breathing Scale & Swipe Left/Right to Skip */}
              <div className="max-w-md w-full mx-auto flex flex-col items-center my-auto py-4">
                <div
                  onPointerDown={(e) => {
                    npArtSwipeRef.current = { x: e.clientX, y: e.clientY };
                  }}
                  onPointerUp={(e) => {
                    const start = npArtSwipeRef.current;
                    npArtSwipeRef.current = null;
                    if (!start) return;
                    const dx = e.clientX - start.x;
                    const dy = e.clientY - start.y;
                    if (dy > 85 && Math.abs(dx) < 60) {
                      setNowPlayingExpanded(false);
                    } else if (Math.abs(dx) > 60 && Math.abs(dx) > Math.abs(dy) * 1.2) {
                      if (dx < 0) playNext(false);
                      else playPrev();
                    }
                  }}
                  className={`touch-pan-y select-none transition-transform duration-500 ease-out ${
                    isPlaying ? 'scale-100 shadow-2xl shadow-emerald-500/15' : 'scale-92 opacity-85'
                  }`}
                >
                  <CoverArt
                    coverPath={currentTrack.cover_path}
                    title={currentTrack.title}
                    className="w-64 h-64 sm:w-76 sm:h-76 rounded-3xl shadow-2xl ring-1 ring-white/10"
                  />
                </div>

                {/* Song Info + Quick Playlist & Offline Actions */}
                <div className="w-full mt-7 flex items-center justify-between gap-2.5 min-w-0">
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2 min-w-0">
                      <h2 className="text-xl font-extrabold text-white truncate">
                        {currentTrack.title}
                      </h2>
                      {currentTrack.audio_quality && (
                        <span
                          className={`px-2 py-0.5 rounded-md text-[10px] font-bold shrink-0 ${qualityBadgeClass(
                            currentTrack.audio_quality
                          )}`}
                        >
                          {currentTrack.audio_quality}
                        </span>
                      )}
                    </div>
                    <div className="flex items-center gap-2 mt-0.5 min-w-0">
                      {currentTrack.artist_name.toLowerCase() === 'unknown artist' ? (
                        <button
                          type="button"
                          onClick={() => setAssigningArtistTrack(currentTrack)}
                          className="text-sm truncate transition cursor-pointer text-amber-300 hover:text-amber-200 underline decoration-dotted"
                          title="Tap to assign artist"
                        >
                          Unknown Artist — Tap to assign
                        </button>
                      ) : (
                        <>
                          <div className="text-sm text-zinc-400 truncate min-w-0">
                            {(currentTrack.artists?.length
                              ? currentTrack.artists
                              : [{ id: currentTrack.artist_id, name: currentTrack.artist_name }]
                            ).map((ar, idx, arr) => (
                              <React.Fragment key={ar.id}>
                                <button
                                  type="button"
                                  onClick={() => {
                                    setNowPlayingExpanded(false);
                                    setSelectedArtistId(ar.id);
                                    setTab('artists');
                                  }}
                                  className="hover:text-emerald-300 transition cursor-pointer"
                                  title={`Open ${ar.name} profile`}
                                >
                                  {ar.name}
                                </button>
                                {idx < arr.length - 1 && <span className="text-zinc-500">, </span>}
                              </React.Fragment>
                            ))}
                          </div>
                          <button
                            type="button"
                            onClick={() => setAssigningArtistTrack(currentTrack)}
                            className="p-1 rounded-lg text-zinc-500 hover:text-white cursor-pointer shrink-0"
                            title="Change artist"
                          >
                            <UserPlus className="w-3.5 h-3.5" />
                          </button>
                        </>
                      )}
                    </div>
                  </div>

                  <div className="flex items-center gap-1.5 shrink-0">
                    <button
                      type="button"
                      aria-label={currentTrack.is_liked ? 'Unlike song' : 'Like song'}
                      onClick={() => void toggleLikeTrack(currentTrack)}
                      className={`p-2.5 rounded-2xl border transition active:scale-90 shrink-0 cursor-pointer ${
                        currentTrack.is_liked
                          ? 'bg-rose-500/15 border-rose-500/35 text-rose-400'
                          : 'bg-zinc-900 border-zinc-800 text-zinc-400 hover:text-rose-300'
                      }`}
                      title={currentTrack.is_liked ? 'Remove from Liked Songs' : 'Add to Liked Songs'}
                    >
                      <Heart className={`w-5 h-5 ${currentTrack.is_liked ? 'fill-current' : ''}`} />
                    </button>

                    <button
                      onClick={() => openTrackMenu(currentTrack)}
                      className="p-2.5 rounded-2xl bg-zinc-900 border border-zinc-800 text-zinc-300 hover:text-white active:scale-90 transition cursor-pointer"
                      title="Add to playlist / track options"
                    >
                      <ListPlus className="w-5 h-5" />
                    </button>

                    <button
                      onClick={() => void handleToggleOfflineTrack(currentTrack)}
                      className={`p-2.5 rounded-2xl border transition active:scale-90 shrink-0 cursor-pointer ${
                        offlineIds.has(currentTrack.id)
                          ? 'bg-emerald-500/15 border-emerald-500/35 text-emerald-400'
                          : 'bg-zinc-900 border-zinc-800 text-zinc-400'
                      }`}
                    >
                      {offlineIds.has(currentTrack.id) ? (
                        <CheckCircle2 className="w-5 h-5" />
                      ) : (
                        <CloudDownload className="w-5 h-5" />
                      )}
                    </button>
                  </div>
                </div>

                {/* Scrubber & Live 30s Counter */}
                <div className="w-full mt-5 space-y-1.5">
                  <input
                    type="range"
                    min={0}
                    max={duration || 100}
                    step={0.25}
                    value={Math.min(currentTime, duration || 100)}
                    onChange={(e) => {
                      const next = Number(e.target.value);
                      setCurrentTime(next);
                      seekPlayback(next);
                    }}
                    className="w-full h-1.5 accent-emerald-400 bg-zinc-800 rounded-lg cursor-pointer"
                  />
                  <div className="flex items-center justify-between text-xs text-zinc-400 tabular-nums">
                    <span>{formatTime(currentTime)}</span>
                    <span
                      className={`px-2 py-0.5 rounded-full text-[11px] font-semibold ${
                        liveSessionSec >= 30
                          ? 'bg-emerald-500/20 text-emerald-300'
                          : 'bg-zinc-900 text-zinc-400'
                      }`}
                    >
                      {liveSessionSec >= 30
                        ? `+1 Play Logged (${liveSessionSec}s)`
                        : `Counting play: ${liveSessionSec}s / 30s`}
                    </span>
                    <span>{formatTime(duration)}</span>
                  </div>
                </div>

                {/* Full Transport Controls */}
                <div className="w-full mt-6 flex items-center justify-between px-2">
                  <button
                    onClick={() => setShuffle((s) => !s)}
                    className={`p-2.5 rounded-2xl transition active:scale-90 cursor-pointer ${
                      shuffle ? 'text-emerald-400 bg-emerald-500/15' : 'text-zinc-400'
                    }`}
                  >
                    <Shuffle className="w-5 h-5" />
                  </button>

                  <button
                    onClick={playPrev}
                    className="p-3 rounded-full text-white active:scale-90 transition cursor-pointer"
                  >
                    <SkipBack className="w-7 h-7 fill-current" />
                  </button>

                  <button
                    onClick={() => void togglePlayPause()}
                    className="w-16 h-16 rounded-full bg-emerald-500 text-zinc-950 flex items-center justify-center shadow-xl shadow-emerald-500/30 hover:bg-emerald-400 active:scale-92 transition cursor-pointer"
                  >
                    {isPlaying ? (
                      <Pause className="w-7 h-7 fill-current" />
                    ) : (
                      <Play className="w-7 h-7 fill-current ml-1" />
                    )}
                  </button>

                  <button
                    onClick={() => playNext(false)}
                    className="p-3 rounded-full text-white active:scale-90 transition cursor-pointer"
                  >
                    <SkipForward className="w-7 h-7 fill-current" />
                  </button>

                  <button
                    aria-label="Repeat mode"
                    title={repeatMode === 'one' ? 'Repeat one' : repeatMode === 'all' ? 'Repeat all' : 'Repeat off'}
                    onClick={() =>
                      setRepeatMode((m) => (m === 'off' ? 'all' : m === 'all' ? 'one' : 'off'))
                    }
                    className={`p-2.5 rounded-2xl transition active:scale-90 cursor-pointer ${
                      repeatMode !== 'off' ? 'text-emerald-400 bg-emerald-500/15' : 'text-zinc-400'
                    }`}
                  >
                    {repeatMode === 'one' ? (
                      <Repeat1 className="w-5 h-5" />
                    ) : (
                      <Repeat className="w-5 h-5" />
                    )}
                  </button>
                </div>

                {/* Secondary Controls: Sleep Timer, Playback Speed, Desktop Volume & Queue Button */}
                <div className="w-full mt-5 flex items-center justify-between gap-2 px-2">
                  <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() => setSleepTimerOpen(true)}
                      className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-semibold border transition cursor-pointer ${
                        sleepTimerMode !== 'off'
                          ? 'bg-indigo-500/20 border-indigo-400/40 text-indigo-200'
                          : 'bg-zinc-900/90 border-zinc-800 text-zinc-400 hover:text-white'
                      }`}
                    >
                      <Moon className="w-3.5 h-3.5" />
                      <span className="tabular-nums">
                        {sleepTimerMode === 'countdown'
                          ? formatCountdown(sleepTimerRemainingSec)
                          : sleepTimerMode === 'end_of_track'
                            ? 'End of song'
                            : 'Sleep'}
                      </span>
                    </button>

                    <button
                      type="button"
                      aria-label="Playback speed"
                      onClick={() => {
                        const idx = PLAYBACK_RATES.indexOf(playbackRate as (typeof PLAYBACK_RATES)[number]);
                        const nextRate = PLAYBACK_RATES[(idx + 1) % PLAYBACK_RATES.length];
                        setPlaybackRate(nextRate);
                        notify('info', `Playback speed: ${nextRate}×`);
                      }}
                      className={`px-2.5 py-1.5 rounded-xl text-xs font-semibold border tabular-nums transition cursor-pointer ${
                        playbackRate !== 1
                          ? 'bg-emerald-500/20 border-emerald-400/40 text-emerald-200'
                          : 'bg-zinc-900/90 border-zinc-800 text-zinc-400 hover:text-white'
                      }`}
                      title="Change playback speed"
                    >
                      {playbackRate}×
                    </button>

                    {desktopEqSupported && (
                      <button
                        type="button"
                        aria-label="Desktop Equalizer"
                        onClick={() => setEqOpen(true)}
                        className={`hidden sm:inline-flex items-center gap-1 px-2.5 py-1.5 rounded-xl text-xs font-semibold border transition cursor-pointer ${
                          eqConfig.preset !== 'flat'
                            ? 'bg-emerald-500/20 border-emerald-400/40 text-emerald-200'
                            : 'bg-zinc-900/90 border-zinc-800 text-zinc-400 hover:text-white'
                        }`}
                        title="Desktop 5-band Equalizer"
                      >
                        <SlidersHorizontal className="w-3.5 h-3.5" />
                        <span>EQ</span>
                      </button>
                    )}
                  </div>

                  {/* Desktop Volume Slider */}
                  <div className="hidden sm:flex items-center gap-2 flex-1 max-w-[160px]">
                    <button
                      type="button"
                      aria-label={muted || volume === 0 ? 'Unmute' : 'Mute'}
                      onClick={() => setMuted((m) => !m)}
                      className="text-zinc-400 hover:text-white transition cursor-pointer"
                    >
                      {muted || volume === 0 ? (
                        <VolumeX className="w-4 h-4" />
                      ) : volume < 0.5 ? (
                        <Volume1 className="w-4 h-4" />
                      ) : (
                        <Volume2 className="w-4 h-4" />
                      )}
                    </button>
                    <input
                      type="range"
                      aria-label="Now Playing Volume"
                      min={0}
                      max={1}
                      step={0.02}
                      value={muted ? 0 : volume}
                      onChange={(e) => {
                        const next = Number(e.target.value);
                        setVolume(next);
                        if (next > 0 && muted) setMuted(false);
                      }}
                      className="flex-1 h-1 accent-emerald-400 bg-zinc-800 rounded-lg cursor-pointer"
                    />
                  </div>

                  <button
                    type="button"
                    onClick={() => setUpNextOpen(true)}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-zinc-900/90 border border-zinc-800 text-xs font-semibold text-zinc-300 hover:text-white transition cursor-pointer"
                  >
                    <ListMusic className="w-3.5 h-3.5" />
                    <span>Queue{upNext.length > 0 ? ` (${upNext.length})` : ''}</span>
                  </button>
                </div>
              </div>

              <div className="h-2" />
            </>
          )}
        </div>
      )}

      {upNextOpen && (
        <QueueDrawer
          currentTrack={currentTrack}
          isPlaying={isPlaying}
          shuffle={shuffle}
          upNext={upNext}
          upcomingQueue={upcomingQueue}
          trackMap={trackMap}
          canPlayTrack={canPlayTrack}
          onPlayUpNext={(id) => {
            setUpNext((ids) => ids.filter((queued) => queued !== id));
            void playTrack(id, undefined, true);
            setUpNextOpen(false);
          }}
          onRemoveUpNext={(id) => setUpNext((ids) => ids.filter((queued) => queued !== id))}
          onMoveUpNext={moveUpNext}
          onClearUpNext={() => {
            setUpNext([]);
            notify('info', 'Cleared Up Next queue');
          }}
          onPlayUpcoming={(id) => {
            void playTrack(id, queueIds);
            setUpNextOpen(false);
          }}
          onClose={() => setUpNextOpen(false)}
        />
      )}

      {/* Opt-In Desktop 5-Band Equalizer Modal */}
      {eqOpen && desktopEqSupported && (
        <div
          onClick={() => setEqOpen(false)}
          className="fixed inset-0 z-[65] bg-black/75 backdrop-blur-sm flex items-end sm:items-center justify-center sm:p-4"
        >
          <section
            role="dialog"
            aria-modal="true"
            aria-label="Desktop Equalizer"
            onClick={(e) => e.stopPropagation()}
            className="animate-sheet-up sm:animate-modal-pop w-full sm:max-w-sm rounded-t-3xl sm:rounded-3xl bg-zinc-900 border-t sm:border border-zinc-800 p-5 pb-[calc(1.5rem+env(safe-area-inset-bottom))] sm:pb-5 space-y-4 shadow-2xl"
          >
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <SlidersHorizontal className="w-4 h-4 text-emerald-400" />
                <h3 className="text-base font-bold text-white">Desktop Equalizer</h3>
              </div>
              <button
                type="button"
                aria-label="Close Equalizer"
                onClick={() => setEqOpen(false)}
                className="p-1.5 rounded-xl text-zinc-400 hover:text-white cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="flex flex-wrap gap-1.5">
              {(Object.keys(EQ_PRESETS) as Array<Exclude<EqPresetId, 'custom'>>).map((key) => (
                <button
                  key={key}
                  type="button"
                  onClick={() => setEqConfig({ preset: key, gains: [...EQ_PRESETS[key].gains] as EqConfig['gains'] })}
                  className={`px-3 py-1.5 rounded-xl text-xs font-semibold border transition cursor-pointer ${
                    eqConfig.preset === key
                      ? 'bg-emerald-500 text-zinc-950 border-emerald-400'
                      : 'bg-zinc-950 border-zinc-800 text-zinc-300 hover:text-white'
                  }`}
                >
                  {EQ_PRESETS[key].label}
                </button>
              ))}
            </div>

            <div className="space-y-2.5 pt-1">
              {EQ_BANDS.map((band, idx) => (
                <div key={band.freq} className="flex items-center gap-3 text-xs">
                  <span className="w-12 text-zinc-400 font-mono tabular-nums">{band.label}</span>
                  <input
                    type="range"
                    min={-12}
                    max={12}
                    step={1}
                    value={eqConfig.gains[idx]}
                    onChange={(e) => {
                      const val = Number(e.target.value);
                      const nextGains = [...eqConfig.gains] as EqConfig['gains'];
                      nextGains[idx] = val;
                      setEqConfig({ preset: 'custom', gains: nextGains });
                    }}
                    className="flex-1 h-1.5 accent-emerald-400 bg-zinc-800 rounded-lg cursor-pointer"
                  />
                  <span className="w-10 text-right font-mono tabular-nums text-zinc-300">
                    {eqConfig.gains[idx] > 0 ? `+${eqConfig.gains[idx]}` : eqConfig.gains[idx]}dB
                  </span>
                </div>
              ))}
            </div>
          </section>
        </div>
      )}

      {/* Sleep Timer Picker Sheet */}
      {sleepTimerOpen && (
        <div
          onClick={() => setSleepTimerOpen(false)}
          className="fixed inset-0 z-[65] bg-black/75 backdrop-blur-sm flex items-end sm:items-center justify-center sm:p-4"
        >
          <section
            role="dialog"
            aria-modal="true"
            aria-label="Sleep Timer"
            onClick={(e) => e.stopPropagation()}
            className="animate-sheet-up sm:animate-modal-pop w-full sm:max-w-xs rounded-t-3xl sm:rounded-3xl bg-zinc-900 border-t sm:border border-zinc-800 p-5 pb-[calc(1.5rem+env(safe-area-inset-bottom))] sm:pb-5 space-y-3 shadow-2xl"
          >
            <div className="w-10 h-1 rounded-full bg-zinc-700 mx-auto sm:hidden" />
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <Moon className="w-4 h-4 text-indigo-400" />
                <h3 className="text-base font-bold text-white">Sleep Timer</h3>
              </div>
              <button
                type="button"
                aria-label="Close Sleep Timer"
                onClick={() => setSleepTimerOpen(false)}
                className="p-1.5 rounded-xl text-zinc-400 hover:text-white cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <p className="text-xs text-zinc-400">
              {sleepTimerMode === 'countdown'
                ? `Pausing in ${formatCountdown(sleepTimerRemainingSec)} (with gentle fade-out)`
                : sleepTimerMode === 'end_of_track'
                  ? 'Will pause when the current song finishes.'
                  : 'Pause playback automatically after a set time.'}
            </p>
            <div className="grid grid-cols-2 gap-2">
              {[15, 30, 45, 60].map((mins) => (
                <button
                  key={mins}
                  type="button"
                  onClick={() => startSleepTimer(mins)}
                  className="py-2.5 px-3 rounded-xl bg-zinc-950 border border-zinc-800 hover:border-indigo-400/50 text-sm font-semibold text-zinc-200 hover:text-white transition cursor-pointer"
                >
                  {mins} min
                </button>
              ))}
              <button
                type="button"
                onClick={() => startSleepTimer('end_of_track')}
                className={`col-span-2 py-2.5 px-3 rounded-xl border text-sm font-semibold transition cursor-pointer ${
                  sleepTimerMode === 'end_of_track'
                    ? 'bg-indigo-500/20 border-indigo-400/50 text-indigo-200'
                    : 'bg-zinc-950 border-zinc-800 text-zinc-200 hover:border-indigo-400/50'
                }`}
              >
                End of current song
              </button>
              {sleepTimerMode !== 'off' && (
                <button
                  type="button"
                  onClick={() => startSleepTimer('off')}
                  className="col-span-2 py-2.5 px-3 rounded-xl bg-rose-500/15 border border-rose-500/35 text-sm font-semibold text-rose-300 hover:bg-rose-500/25 transition cursor-pointer"
                >
                  Turn Off Timer
                </button>
              )}
            </div>
          </section>
        </div>
      )}

      {/* Clean Mobile Track Action Sheet (••• Menu) */}
      {actionTrack && (
        <div
          onClick={() => setActionTrack(null)}
          onPointerDownCapture={() => { menuPointerStartedInside.current = true; }}
          onClickCapture={(event) => {
            // A touch that opened this sheet can produce a click here on release.
            if (event.detail > 0 && !menuPointerStartedInside.current) {
              event.preventDefault();
              event.stopPropagation();
            }
            menuPointerStartedInside.current = false;
          }}
          className="fixed inset-0 z-[60] bg-black/70 backdrop-blur-sm flex items-end sm:items-center justify-center p-0 sm:p-4"
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-label={playlistActionOnly ? 'Add to playlist' : 'Song options'}
            onClick={(e) => e.stopPropagation()}
            className="animate-sheet-up sm:animate-modal-pop w-full sm:max-w-sm max-h-[90dvh] overflow-y-auto rounded-t-3xl sm:rounded-3xl bg-zinc-900 border-t sm:border border-zinc-800 p-5 pb-[calc(1.5rem+env(safe-area-inset-bottom))] sm:pb-5 space-y-3 shadow-2xl min-w-0"
          >
            <button
              type="button"
              aria-label="Close song options"
              onClick={() => setActionTrack(null)}
              onPointerDown={(event) => {
                menuSwipeStart.current = event.clientY;
                event.currentTarget.setPointerCapture(event.pointerId);
              }}
              onPointerUp={(event) => {
                if (menuSwipeStart.current !== null && event.clientY - menuSwipeStart.current > 40) {
                  setActionTrack(null);
                }
                menuSwipeStart.current = null;
              }}
              onPointerCancel={() => { menuSwipeStart.current = null; }}
              className="flex w-full h-7 items-center justify-center touch-none cursor-pointer"
            >
              <ChevronDown className="w-5 h-5 text-zinc-400" />
            </button>
            <div className="flex items-center gap-3 pb-3 border-b border-zinc-800 min-w-0">
              <CoverArt
                coverPath={actionTrack.cover_path}
                title={actionTrack.title}
                className="w-11 h-11 rounded-xl"
              />
              <div className="min-w-0 flex-1">
                <div className="text-sm font-bold text-white truncate">{actionTrack.title}</div>
                <div className="text-xs text-zinc-400 truncate">{actionTrack.artist_name}</div>
              </div>
            </div>

            <div className="space-y-1">
              {!playlistActionOnly && (
                <>
                  <button
                    type="button"
                    onClick={() => {
                      enqueueNext(actionTrack);
                      setActionTrack(null);
                    }}
                    className="w-full flex items-center gap-3 px-3.5 py-2.5 rounded-xl text-sm text-zinc-200 hover:bg-zinc-800 transition cursor-pointer"
                  >
                    <ListMusic className="w-4 h-4 text-emerald-400 shrink-0" />
                    <span>Play Next</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      enqueueEnd(actionTrack);
                      setActionTrack(null);
                    }}
                    className="w-full flex items-center gap-3 px-3.5 py-2.5 rounded-xl text-sm text-zinc-200 hover:bg-zinc-800 transition cursor-pointer"
                  >
                    <ListEnd className="w-4 h-4 text-indigo-400 shrink-0" />
                    <span>Add to Queue</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      void toggleLikeTrack(actionTrack);
                      setActionTrack(null);
                    }}
                    className="w-full flex items-center gap-3 px-3.5 py-2.5 rounded-xl text-sm text-zinc-200 hover:bg-zinc-800 transition cursor-pointer"
                  >
                    <Heart className={`w-4 h-4 text-rose-400 shrink-0 ${actionTrack.is_liked ? 'fill-current' : ''}`} />
                    <span>{actionTrack.is_liked ? 'Remove from Liked Songs' : 'Add to Liked Songs'}</span>
                  </button>
                  {(Boolean(actionTrack.playable) || offlineIds.has(actionTrack.id)) && (
                    <button
                      onClick={() => {
                        void handleToggleOfflineTrack(actionTrack);
                        setActionTrack(null);
                      }}
                      className="w-full flex items-center gap-3 px-3.5 py-2.5 rounded-xl text-sm text-zinc-200 hover:bg-zinc-800 transition cursor-pointer"
                    >
                      <CloudDownload className="w-4 h-4 text-cyan-400 shrink-0" />
                      <span>
                        {offlineIds.has(actionTrack.id)
                          ? 'Remove from Offline Storage'
                          : 'Save for Offline Listening'}
                      </span>
                    </button>
                  )}

                  {Boolean(actionTrack.playable) && !actionTrack.on_laptop && (
                    <button
                      onClick={() => {
                        void handleSaveTrackToLaptop(actionTrack);
                        setActionTrack(null);
                      }}
                      className="w-full flex items-center gap-3 px-3.5 py-2.5 rounded-xl text-sm text-zinc-200 hover:bg-zinc-800 transition cursor-pointer"
                    >
                      <Laptop className="w-4 h-4 text-indigo-400 shrink-0" />
                      <span>
                        {actionTrack.laptop_pull_status
                          ? 'Queued for Laptop Download...'
                          : 'Save to Laptop (~/Music)'}
                      </span>
                    </button>
                  )}

                  {Boolean(actionTrack.playable) && (
                    <a
                      href={apiUrl(`/api/stream/${actionTrack.id}`)}
                      download
                      onClick={() => setActionTrack(null)}
                      className="w-full flex items-center gap-3 px-3.5 py-2.5 rounded-xl text-sm text-zinc-200 hover:bg-zinc-800 transition cursor-pointer"
                    >
                      <Download className="w-4 h-4 text-zinc-400 shrink-0" />
                      <span>Download Audio File</span>
                    </a>
                  )}

                  <button
                    onClick={() => {
                      const t = actionTrack;
                      setActionTrack(null);
                      setAssigningArtistTrack(t);
                    }}
                    className="w-full flex items-center gap-3 px-3.5 py-2.5 rounded-xl text-sm text-zinc-200 hover:bg-zinc-800 transition cursor-pointer"
                  >
                    <UserPlus className="w-4 h-4 text-amber-400 shrink-0" />
                    <span>Assign / Change Artist</span>
                  </button>

                  <button
                    onClick={() => {
                      const t = actionTrack;
                      setActionTrack(null);
                      setEditingTrack(t);
                    }}
                    className="w-full flex items-center gap-3 px-3.5 py-2.5 rounded-xl text-sm text-zinc-200 hover:bg-zinc-800 transition cursor-pointer"
                  >
                    <Edit3 className="w-4 h-4 text-emerald-400 shrink-0" />
                    <span>Edit Song Metadata</span>
                  </button>
                </>
              )}

              <button
                onClick={() => {
                  setPlaylistError(null);
                  setNewPlaylistName('');
                  setPlaylistModalOpen(true);
                }}
                className="w-full flex items-center gap-3 px-3.5 py-2.5 rounded-xl text-sm text-zinc-200 hover:bg-zinc-800 transition cursor-pointer"
              >
                <ListPlus className="w-4 h-4 text-indigo-400 shrink-0" />
                <span>Add to New Playlist...</span>
              </button>
            </div>

            {catalog.playlists.length > 0 && (
              <div className="pt-2 border-t border-zinc-800 space-y-1">
                <div className="px-3.5 text-[11px] font-semibold uppercase tracking-wider text-zinc-500">
                  Add to Existing Playlist
                </div>
                <div className="max-h-36 overflow-y-auto space-y-1">
                  {sortedPlaylists.map((pl) => (
                    <button
                      key={pl.id}
                      onClick={() => void handleAddTrackToPlaylist(pl.id, pl.name, actionTrack)}
                      className="w-full flex items-center gap-2.5 px-3.5 py-2 rounded-xl text-xs font-medium text-zinc-300 hover:bg-zinc-800 transition cursor-pointer"
                    >
                      <ListMusic className="w-3.5 h-3.5 text-zinc-400 shrink-0" />
                      <span className="truncate">{pl.name}</span>
                    </button>
                  ))}
                </div>
              </div>
            )}
          </div>
        </div>
      )}

      {/* Validated Create Playlist Modal */}
      {playlistModalOpen && (
        <div
          onClick={() => setPlaylistModalOpen(false)}
          className="fixed inset-0 z-[65] bg-black/75 backdrop-blur-sm flex items-end sm:items-center justify-center p-0 sm:p-4"
        >
          <form
            onClick={(e) => e.stopPropagation()}
            onSubmit={(e) => void handleCreatePlaylist(e)}
            className="animate-sheet-up sm:animate-modal-pop w-full sm:max-w-sm rounded-t-3xl sm:rounded-3xl bg-zinc-900 border-t sm:border border-zinc-800 p-5 pb-[calc(1.5rem+env(safe-area-inset-bottom))] sm:pb-5 space-y-4 shadow-2xl"
          >
            <div className="w-10 h-1 rounded-full bg-zinc-700 mx-auto sm:hidden" />
            <div className="flex items-center justify-between">
              <h3 className="text-base font-bold text-white">New Playlist</h3>
              <button
                type="button"
                onClick={() => setPlaylistModalOpen(false)}
                className="p-1.5 rounded-xl text-zinc-400 hover:text-white cursor-pointer"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <div>
              <input
                value={newPlaylistName}
                onChange={(e) => {
                  setNewPlaylistName(e.target.value);
                  if (playlistError) setPlaylistError(null);
                }}
                placeholder="e.g. Late Night Drives"
                autoFocus
                className="w-full px-3.5 py-2.5 rounded-xl bg-zinc-950 border border-zinc-800 focus:border-emerald-500 focus:outline-none text-[16px] sm:text-sm text-white"
              />
              {playlistError && (
                <p className="text-xs text-rose-400 mt-1.5">{playlistError}</p>
              )}
            </div>

            <div className="flex gap-2">
              <button
                type="button"
                onClick={() => setPlaylistModalOpen(false)}
                className="flex-1 py-2.5 rounded-xl bg-zinc-800 text-zinc-300 text-sm font-medium cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="submit"
                className="flex-1 py-2.5 rounded-xl bg-emerald-500 text-zinc-950 text-sm font-semibold hover:bg-emerald-400 active:scale-98 transition cursor-pointer"
              >
                Create
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Add Songs to Playlist Picker Modal */}
      {addSongsModalOpen && selectedPlaylist && (
        <div
          onClick={() => setAddSongsModalOpen(false)}
          className="fixed inset-0 z-[65] bg-black/75 backdrop-blur-sm flex items-end sm:items-center justify-center p-0 sm:p-4"
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="animate-sheet-up sm:animate-modal-pop w-full sm:max-w-md rounded-t-3xl sm:rounded-3xl bg-zinc-900 border-t sm:border border-zinc-800 p-5 pb-[calc(1.5rem+env(safe-area-inset-bottom))] sm:pb-5 space-y-3.5 shadow-2xl max-h-[82vh] flex flex-col"
          >
            <div className="w-10 h-1 rounded-full bg-zinc-700 mx-auto sm:hidden shrink-0" />
            <div className="flex items-center justify-between shrink-0 min-w-0">
              <div className="min-w-0">
                <h3 className="text-base font-bold text-white truncate">
                  Add to {selectedPlaylist.name}
                </h3>
                <p className="text-xs text-zinc-400">Tap any song to add or remove</p>
              </div>
              <button
                type="button"
                onClick={() => setAddSongsModalOpen(false)}
                className="p-1.5 rounded-xl text-zinc-400 hover:text-white cursor-pointer shrink-0"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="relative shrink-0">
              <Search className="w-4 h-4 text-zinc-500 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                value={addSongsSearch}
                onChange={(e) => setAddSongsSearch(e.target.value)}
                placeholder="Search songs or artists..."
                className="w-full pl-10 pr-3.5 py-2 rounded-xl bg-zinc-950 border border-zinc-800 focus:border-emerald-500 focus:outline-none text-[16px] sm:text-sm text-white"
              />
            </div>

            <div className="flex-1 overflow-y-auto space-y-1.5 min-h-0 pr-0.5">
              {availableTracks
                .filter((t) => {
                  const q = addSongsSearch.trim().toLowerCase();
                  if (!q) return true;
                  return (
                    t.title.toLowerCase().includes(q) ||
                    t.artist_name.toLowerCase().includes(q)
                  );
                })
                .map((track) => {
                  const inPlaylist = selectedPlaylist.trackIds.includes(track.id);
                  return (
                    <button
                      key={track.id}
                      type="button"
                      onClick={() => void handleToggleTrackInSelectedPlaylist(track)}
                      className={`w-full flex items-center gap-3 p-2 rounded-2xl border text-left transition cursor-pointer ${
                        inPlaylist
                          ? 'bg-indigo-500/15 border-indigo-500/35'
                          : 'bg-zinc-950/60 border-zinc-800/80 hover:bg-zinc-800/60'
                      }`}
                    >
                      <CoverArt
                        coverPath={track.cover_path}
                        title={track.title}
                        className="w-9 h-9 rounded-xl shrink-0"
                      />
                      <div className="flex-1 min-w-0">
                        <div className="text-sm font-semibold text-white truncate">{track.title}</div>
                        <div className="text-xs text-zinc-400 truncate">{track.artist_name}</div>
                      </div>
                      <span
                        className={`w-7 h-7 rounded-full flex items-center justify-center shrink-0 ${
                          inPlaylist
                            ? 'bg-indigo-500 text-white'
                            : 'bg-zinc-800 text-zinc-400'
                        }`}
                      >
                        {inPlaylist ? <Check className="w-4 h-4" /> : <Plus className="w-4 h-4" />}
                      </span>
                    </button>
                  );
                })}
            </div>
          </div>
        </div>
      )}

      {/* Duplicates Cartable Modal */}
      {duplicatesOpen && (
        <DuplicatesModal
          groups={duplicateGroups}
          onClose={() => setDuplicatesOpen(false)}
          onPlayTrack={(id) => void playTrack(id)}
          onResolve={handleResolveDuplicate}
        />
      )}

      {/* Quick Assign Artist Modal (Works while listening or from Needs Artist!) */}
      {assigningArtistTrack && (
        <AssignArtistModal
          track={assigningArtistTrack}
          artists={catalog.artists}
          onClose={() => setAssigningArtistTrack(null)}
          onAssigned={(artistName) => {
            notify('success', `Assigned "${assigningArtistTrack.title}" to ${artistName}`);
            void loadLibrary();
          }}
        />
      )}

      {/* Tag Editor Modal */}
      {editingTrack && (
        <TagEditorModal
          track={editingTrack}
          onClose={() => setEditingTrack(null)}
          onSaved={(msg) => {
            notify('success', msg);
            void loadLibrary();
          }}
          onDeleted={handleTrackDeleted}
        />
      )}

      {/* Full-Screen Animated Wrapped Story Modal */}
      {wrappedOpen && (
        <WrappedModal
          initialPeriod={wrappedInitialPeriod}
          onClose={() => setWrappedOpen(false)}
          onNotify={notify}
          onPlaylistCreated={(pid) => {
            void loadLibrary().then(() => {
              setTab('library');
              setSelectedPlaylistId(pid);
            });
          }}
          pauseMainPlayer={() => {
            if (audioRef.current && !audioRef.current.paused) {
              audioRef.current.pause();
              setIsPlaying(false);
            }
          }}
        />
      )}

      {/* Optional Single-User VPS Passcode Lock Overlay */}
      {authLocked && !authOfflineBypass && (
        <div className="fixed inset-0 z-[100] bg-zinc-950/95 backdrop-blur-2xl flex items-center justify-center p-4">
          <form
            onSubmit={(e) => void handlePasscodeLogin(e)}
            className="w-full max-w-sm rounded-3xl bg-zinc-900/90 border border-zinc-800 p-6 space-y-5 shadow-2xl"
          >
            <div className="flex flex-col items-center text-center gap-2">
              <div className="w-12 h-12 rounded-2xl bg-indigo-500/15 border border-indigo-500/30 flex items-center justify-center">
                <Lock className="w-5 h-5 text-indigo-400" />
              </div>
              <h2 className="text-lg font-bold text-white">PulseWrap Locked</h2>
              <p className="text-xs text-zinc-400">
                Enter your passcode to access your cloud music library.
              </p>
            </div>
            <div className="space-y-2">
              <input
                type="password"
                value={loginPassword}
                onChange={(e) => setLoginPassword(e.target.value)}
                placeholder="Passcode / Password"
                autoFocus
                autoComplete="current-password"
                className="w-full px-4 py-3 rounded-xl bg-zinc-950 border border-zinc-800 text-[16px] sm:text-sm text-white focus:outline-none focus:border-indigo-500"
              />
              {loginError && (
                <p className="text-xs text-rose-400">{loginError}</p>
              )}
            </div>
            <button
              type="submit"
              disabled={loginBusy || !loginPassword}
              className="w-full py-3 rounded-xl bg-indigo-500 hover:bg-indigo-400 disabled:opacity-50 text-white font-semibold text-sm flex items-center justify-center gap-2 transition cursor-pointer"
            >
              {loginBusy && <Loader2 className="w-4 h-4 animate-spin" />}
              Unlock PulseWrap
            </button>
            {offlineIds.size > 0 && (
              <button
                type="button"
                onClick={() => setAuthOfflineBypass(true)}
                className="w-full py-2.5 rounded-xl bg-zinc-800/80 hover:bg-zinc-800 text-zinc-300 text-xs font-medium transition cursor-pointer"
              >
                Continue in Offline Mode ({offlineIds.size} saved songs)
              </button>
            )}
          </form>
        </div>
      )}
    </div>
  );
}
