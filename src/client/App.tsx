import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  BarChart3,
  CheckCircle2,
  ChevronDown,
  CloudDownload,
  Edit3,
  FolderSync,
  HardDriveDownload,
  Library,
  ListMusic,
  ListPlus,
  MoreHorizontal,
  Pause,
  Play,
  Plus,
  Repeat,
  Repeat1,
  Search,
  Settings,
  Shuffle,
  SkipBack,
  SkipForward,
  Sparkles,
  Trash2,
  Upload,
  X
} from 'lucide-react';
import type { LibraryPayload, Track } from './types';
import {
  downloadTrackForOffline,
  flushQueuedSessions,
  getOfflineAudioEntry,
  getOfflineStorageSummary,
  getOfflineTrackIds,
  getPendingSessionCount,
  loadCatalogCache,
  removeTrackFromOffline,
  saveCatalogCache,
  saveQueuedSession,
  type QueuedPlaySession
} from './offlineDb';
import { CoverArt } from './components/CoverArt';
import { DashboardView } from './components/DashboardView';
import { SettingsView } from './components/SettingsView';
import { TagEditorModal } from './components/TagEditorModal';
import { ToastViewport, type ToastMessage } from './components/Toast';
import { WrappedModal } from './components/WrappedModal';

type TabKey = 'library' | 'dashboard' | 'settings';
type SourceFilter = 'all' | 'offline' | 'telegram' | 'local';

const ALLOWED_UPLOAD_EXT = /\.(mp3|flac|m4a|aac|ogg|opus|wav|webm)$/i;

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
  const [search, setSearch] = useState('');
  const [sourceFilter, setSourceFilter] = useState<SourceFilter>('all');
  const [selectedPlaylistId, setSelectedPlaylistId] = useState<number | null>(null);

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
  const [pendingReceipts, setPendingReceipts] = useState<number>(0);

  // Player state
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const activeBlobUrlRef = useRef<string | null>(null);
  const [queueIds, setQueueIds] = useState<number[]>([]);
  const [currentTrackId, setCurrentTrackId] = useState<number | null>(null);
  const [isPlaying, setIsPlaying] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [shuffle, setShuffle] = useState(false);
  const [repeatMode, setRepeatMode] = useState<'off' | 'all' | 'one'>('off');
  const [nowPlayingExpanded, setNowPlayingExpanded] = useState(false);

  // Active listening telemetry session
  const sessionRef = useRef<QueuedPlaySession | null>(null);
  const lastTickMsRef = useRef<number>(0);
  const [liveSessionSec, setLiveSessionSec] = useState(0);
  const [statsRefreshCounter, setStatsRefreshCounter] = useState(0);

  // Modals & sheets
  const [actionTrack, setActionTrack] = useState<Track | null>(null);
  const [editingTrack, setEditingTrack] = useState<Track | null>(null);
  const [wrappedOpen, setWrappedOpen] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [rescanning, setRescanning] = useState(false);
  const [playlistModalOpen, setPlaylistModalOpen] = useState(false);
  const [newPlaylistName, setNewPlaylistName] = useState('');
  const [playlistError, setPlaylistError] = useState<string | null>(null);

  const refreshOfflineState = useCallback(async () => {
    const [ids, summary, pending] = await Promise.all([
      getOfflineTrackIds(),
      getOfflineStorageSummary(),
      getPendingSessionCount()
    ]);
    setOfflineIds(ids);
    setOfflineSummary(summary);
    setPendingReceipts(pending);
  }, []);

  const loadLibrary = useCallback(async () => {
    try {
      const res = await fetch('/api/library');
      if (!res.ok) throw new Error('Server unreachable');
      const data = (await res.json()) as LibraryPayload;
      setCatalog(data);
      setIsOnline(true);
      await saveCatalogCache(data);
    } catch {
      const cached = await loadCatalogCache();
      if (cached) setCatalog(cached);
      setIsOnline(false);
    }
  }, []);

  useEffect(() => {
    void loadLibrary();
    void refreshOfflineState();

    const onOnline = () => {
      setIsOnline(true);
      void flushQueuedSessions(sessionRef.current?.uuid).then(({ synced }) => {
        void refreshOfflineState();
        void loadLibrary();
        if (synced > 0) notify('success', `Synced ${synced} offline play sessions!`);
      });
    };
    const onOffline = () => setIsOnline(false);
    window.addEventListener('online', onOnline);
    window.addEventListener('offline', onOffline);

    const syncTimer = setInterval(() => {
      void flushQueuedSessions(sessionRef.current?.uuid).then(({ synced }) => {
        void refreshOfflineState();
        if (synced > 0) setStatsRefreshCounter((c) => c + 1);
      });
    }, 15000);

    return () => {
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOffline);
      clearInterval(syncTimer);
    };
  }, [loadLibrary, notify, refreshOfflineState]);

  const trackMap = useMemo(() => {
    const m = new Map<number, Track>();
    for (const t of catalog.tracks) m.set(t.id, t);
    return m;
  }, [catalog.tracks]);

  const currentTrack = currentTrackId ? trackMap.get(currentTrackId) || null : null;

  const finalizeCurrentSession = useCallback(async () => {
    const sess = sessionRef.current;
    if (!sess) return;
    sessionRef.current = null;
    setLiveSessionSec(0);
    if (sess.activeSeconds >= 2) {
      sess.finalized = true;
      sess.endedAt = new Date().toISOString();
      await saveQueuedSession(sess);
      await flushQueuedSessions();
      await refreshOfflineState();
      setStatsRefreshCounter((c) => c + 1);
      if (sess.activeSeconds >= 30) {
        void loadLibrary();
      }
    }
  }, [loadLibrary, refreshOfflineState]);

  const startNewTelemetrySession = useCallback((trackId: number, playingFromOfflineBlob: boolean) => {
    const nowIso = new Date().toISOString();
    const sess: QueuedPlaySession = {
      uuid: makeUuid(),
      trackId,
      playerApp: 'PulseWrap PWA',
      startedAt: nowIso,
      endedAt: nowIso,
      activeSeconds: 0,
      wasOffline: !navigator.onLine || playingFromOfflineBlob,
      finalized: false
    };
    sessionRef.current = sess;
    lastTickMsRef.current = performance.now();
    setLiveSessionSec(0);
  }, []);

  const playTrack = useCallback(
    async (trackId: number, customQueue?: number[]) => {
      const track = trackMap.get(trackId);
      const audio = audioRef.current;
      if (!track || !audio) return;

      const offlineEntry = await getOfflineAudioEntry(trackId);
      if (!offlineEntry && !track.playable) {
        notify('error', 'Audio file was removed from your Linux folder.');
        void loadLibrary();
        return;
      }
      if (!offlineEntry && !isOnline) {
        notify('error', 'This track is not saved offline yet. Connect to Wi-Fi to download it.');
        return;
      }

      await finalizeCurrentSession();

      if (customQueue) {
        setQueueIds(customQueue);
      } else if (!queueIds.includes(trackId)) {
        setQueueIds(catalog.tracks.filter((t) => t.playable).map((t) => t.id));
      }

      if (activeBlobUrlRef.current) {
        URL.revokeObjectURL(activeBlobUrlRef.current);
        activeBlobUrlRef.current = null;
      }

      let usedOffline = false;
      if (offlineEntry) {
        const blobUrl = URL.createObjectURL(offlineEntry.blob);
        activeBlobUrlRef.current = blobUrl;
        audio.src = blobUrl;
        usedOffline = true;
      } else {
        audio.src = `/api/stream/${trackId}`;
      }

      setCurrentTrackId(trackId);
      startNewTelemetrySession(trackId, usedOffline);

      try {
        await audio.play();
        setIsPlaying(true);
      } catch {
        setIsPlaying(false);
      }
    },
    [catalog.tracks, finalizeCurrentSession, isOnline, notify, queueIds, startNewTelemetrySession, trackMap]
  );

  const togglePlayPause = useCallback(async () => {
    const audio = audioRef.current;
    if (!audio || !currentTrackId) return;
    if (audio.paused) {
      lastTickMsRef.current = performance.now();
      await audio.play().catch(() => {});
      setIsPlaying(true);
    } else {
      audio.pause();
      setIsPlaying(false);
      if (sessionRef.current && sessionRef.current.activeSeconds >= 2) {
        sessionRef.current.endedAt = new Date().toISOString();
        await saveQueuedSession(sessionRef.current);
        void flushQueuedSessions(sessionRef.current.uuid);
      }
    }
  }, [currentTrackId]);

  const playNext = useCallback(
    (autoEnded = false) => {
      if (!currentTrackId || !queueIds.length) return;
      if (autoEnded && repeatMode === 'one') {
        void playTrack(currentTrackId);
        return;
      }
      if (shuffle && queueIds.length > 1) {
        const candidates = queueIds.filter((id) => id !== currentTrackId);
        const nextId = candidates[Math.floor(Math.random() * candidates.length)];
        void playTrack(nextId);
        return;
      }
      const idx = queueIds.indexOf(currentTrackId);
      const nextIdx = idx + 1;
      if (nextIdx < queueIds.length) {
        void playTrack(queueIds[nextIdx]);
      } else if (repeatMode === 'all' || !autoEnded) {
        void playTrack(queueIds[0]);
      } else {
        setIsPlaying(false);
        void finalizeCurrentSession();
      }
    },
    [currentTrackId, finalizeCurrentSession, playTrack, queueIds, repeatMode, shuffle]
  );

  const playPrev = useCallback(() => {
    const audio = audioRef.current;
    if (audio && audio.currentTime > 4) {
      audio.currentTime = 0;
      return;
    }
    if (!currentTrackId || !queueIds.length) return;
    const idx = queueIds.indexOf(currentTrackId);
    const prevIdx = idx > 0 ? idx - 1 : queueIds.length - 1;
    void playTrack(queueIds[prevIdx]);
  }, [currentTrackId, playTrack, queueIds]);

  useEffect(() => {
    const timer = setInterval(() => {
      const audio = audioRef.current;
      const sess = sessionRef.current;
      const now = performance.now();
      if (!audio || !sess || audio.paused || audio.ended || audio.readyState < 2) {
        lastTickMsRef.current = now;
        return;
      }
      const deltaSec = Math.min((now - lastTickMsRef.current) / 1000, 2.5);
      lastTickMsRef.current = now;
      if (deltaSec > 0) {
        sess.activeSeconds += deltaSec;
        sess.endedAt = new Date().toISOString();
        if (!navigator.onLine) sess.wasOffline = true;
        setLiveSessionSec(Math.floor(sess.activeSeconds));
        void saveQueuedSession({ ...sess });
      }
    }, 1000);
    return () => clearInterval(timer);
  }, []);

  useEffect(() => {
    if (!currentTrack) return;
    document.title = `${currentTrack.title} — ${currentTrack.artist_name} • PulseWrap`;
    if ('mediaSession' in navigator) {
      navigator.mediaSession.metadata = new MediaMetadata({
        title: currentTrack.title,
        artist: currentTrack.artist_name,
        album: `${currentTrack.album || 'Library'} • PulseWrap`,
        artwork: currentTrack.cover_path
          ? [{ src: `/api/covers/${currentTrack.cover_path}`, sizes: '512x512', type: 'image/jpeg' }]
          : [{ src: '/icon-512.png', sizes: '512x512', type: 'image/png' }]
      });
      navigator.mediaSession.setActionHandler('play', () => void togglePlayPause());
      navigator.mediaSession.setActionHandler('pause', () => void togglePlayPause());
      navigator.mediaSession.setActionHandler('previoustrack', () => playPrev());
      navigator.mediaSession.setActionHandler('nexttrack', () => playNext(false));
    }
  }, [currentTrack, playNext, playPrev, togglePlayPause]);

  const availableTracks = useMemo(
    () => catalog.tracks.filter((t) => Boolean(t.playable) || offlineIds.has(t.id)),
    [catalog.tracks, offlineIds]
  );

  const visibleTracks = useMemo(() => {
    let list = availableTracks;
    if (selectedPlaylistId !== null) {
      const pl = catalog.playlists.find((p) => p.id === selectedPlaylistId);
      if (pl) {
        const orderMap = new Map(pl.trackIds.map((id, i) => [id, i]));
        list = list
          .filter((t) => orderMap.has(t.id))
          .sort((a, b) => (orderMap.get(a.id) ?? 0) - (orderMap.get(b.id) ?? 0));
      }
    }
    if (sourceFilter === 'offline') {
      list = list.filter((t) => offlineIds.has(t.id));
    } else if (sourceFilter === 'telegram') {
      list = list.filter((t) => t.source_origin === 'telegram');
    } else if (sourceFilter === 'local') {
      list = list.filter((t) => t.source_origin === 'local' || t.source_origin === 'upload');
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
    return list;
  }, [availableTracks, catalog.playlists, offlineIds, search, selectedPlaylistId, sourceFilter]);

  const handleToggleOfflineTrack = async (track: Track, e?: React.MouseEvent) => {
    e?.stopPropagation();
    if (offlineIds.has(track.id)) {
      await removeTrackFromOffline(track.id);
      await refreshOfflineState();
      notify('info', `Removed "${track.title}" from offline storage`);
      return;
    }
    if (!isOnline) {
      notify('error', 'Connect to Wi-Fi to save tracks offline.');
      return;
    }
    setDownloadingIds((prev) => new Set(prev).add(track.id));
    try {
      await downloadTrackForOffline(track.id);
      await refreshOfflineState();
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

  const handleDownloadVisibleOffline = async () => {
    const targets = visibleTracks.filter((t) => t.playable && !offlineIds.has(t.id));
    if (!targets.length) {
      notify('info', 'All visible songs are already saved offline!');
      return;
    }
    if (!isOnline) {
      notify('error', 'Connect to Wi-Fi to download songs offline.');
      return;
    }
    setBatchProgress({ done: 0, total: targets.length });
    let done = 0;
    let succeeded = 0;
    for (const t of targets) {
      try {
        await downloadTrackForOffline(t.id);
        succeeded++;
      } catch {
        // skip
      }
      done++;
      setBatchProgress({ done, total: targets.length });
      await refreshOfflineState();
    }
    setBatchProgress(null);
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
    try {
      const fd = new FormData();
      validFiles.forEach((f) => fd.append('files', f));
      const res = await fetch('/api/library/upload', { method: 'POST', body: fd });
      if (!res.ok) throw new Error('Upload failed');
      const json = (await res.json()) as { uploaded: number };
      await loadLibrary();
      notify(
        'success',
        `Added ${json.uploaded} ${json.uploaded === 1 ? 'song' : 'songs'}${skipped ? ` (${skipped} non-audio skipped)` : ''}`
      );
    } catch {
      notify('error', 'Upload failed — make sure your laptop is reachable on Wi-Fi.');
    } finally {
      setUploading(false);
      e.target.value = '';
    }
  };

  const handleRescan = async () => {
    setRescanning(true);
    try {
      const res = await fetch('/api/library/rescan', { method: 'POST' });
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
      const res = await fetch('/api/playlists', {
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
      const res = await fetch(`/api/playlists/${playlistId}/tracks`, {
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
      await fetch(`/api/playlists/${playlistId}`, { method: 'DELETE' });
      if (selectedPlaylistId === playlistId) setSelectedPlaylistId(null);
      await loadLibrary();
      notify('info', `Deleted playlist "${name}"`);
    } catch {
      notify('error', 'Connect to Wi-Fi to delete playlist.');
    }
  };

  const progressPercent = duration > 0 ? Math.min(100, (currentTime / duration) * 100) : 0;

  return (
    <div className="min-h-screen w-full max-w-[100vw] overflow-x-hidden bg-zinc-950 text-zinc-100 flex flex-col pb-40 md:pb-28">
      <audio
        ref={audioRef}
        onTimeUpdate={(e) => setCurrentTime(e.currentTarget.currentTime)}
        onDurationChange={(e) => setDuration(e.currentTarget.duration || 0)}
        onPlay={() => setIsPlaying(true)}
        onPause={() => setIsPlaying(false)}
        onEnded={() => playNext(true)}
        onError={() => {
          setIsPlaying(false);
          if (currentTrackId) {
            notify('error', 'Audio file is no longer on disk — refreshing library.');
            setCurrentTrackId(null);
            void loadLibrary();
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
              onClick={() => setTab('dashboard')}
              className={`inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-xl text-xs font-semibold transition cursor-pointer ${
                tab === 'dashboard' ? 'bg-zinc-800 text-white shadow-sm' : 'text-zinc-400 hover:text-white'
              }`}
            >
              <BarChart3 className="w-3.5 h-3.5" /> Monitor
            </button>
            <button
              onClick={() => setWrappedOpen(true)}
              className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-xl text-xs font-semibold bg-gradient-to-r from-emerald-500/20 via-indigo-500/20 to-pink-500/20 text-emerald-300 border border-emerald-500/30 hover:brightness-125 transition cursor-pointer"
            >
              <Sparkles className="w-3.5 h-3.5" /> Wrapped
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

          {/* Compact Status Pill */}
          <div className="flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-zinc-900/90 border border-zinc-800 text-[11px] font-medium shrink-0">
            <span
              className={`w-2 h-2 rounded-full ${
                isOnline ? 'bg-emerald-400' : 'bg-cyan-400'
              }`}
            />
            <span className="text-zinc-300">{isOnline ? 'Synced' : 'Offline'}</span>
            {offlineSummary.count > 0 && (
              <span className="text-zinc-500 hidden xs:inline">
                • {offlineSummary.count} ({formatBytes(offlineSummary.totalBytes)})
              </span>
            )}
            {pendingReceipts > 0 && (
              <span className="text-amber-400">• {pendingReceipts}q</span>
            )}
          </div>
        </div>
      </header>

      {/* Main Content */}
      <main className="flex-1 max-w-5xl w-full mx-auto px-3.5 sm:px-4 pt-4 min-w-0">
        {tab === 'library' && (
          <div className="animate-fade-up space-y-4 min-w-0">
            {/* Search & Compact Quick Actions */}
            <div className="flex flex-col sm:flex-row gap-2.5 items-stretch sm:items-center min-w-0">
              <div className="relative flex-1 min-w-0">
                <Search className="w-4 h-4 text-zinc-500 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                <input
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
                  <Upload className="w-3.5 h-3.5 shrink-0" />
                  <span>{uploading ? 'Adding...' : 'Upload'}</span>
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

            {/* Clean Horizontal Filter & Playlist Strip (Hidden Scrollbar) */}
            <div className="flex items-center gap-1.5 overflow-x-auto no-scrollbar pb-0.5 min-w-0">
              {(
                [
                  { key: 'all', label: `All (${availableTracks.length})` },
                  { key: 'offline', label: `Offline (${offlineSummary.count})` },
                  {
                    key: 'telegram',
                    label: `Telegram (${availableTracks.filter((t) => t.source_origin === 'telegram').length})`
                  },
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

              {catalog.playlists.map((pl) => (
                <div key={pl.id} className="inline-flex items-center shrink-0">
                  <button
                    onClick={() => setSelectedPlaylistId(selectedPlaylistId === pl.id ? null : pl.id)}
                    className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-semibold whitespace-nowrap transition cursor-pointer ${
                      selectedPlaylistId === pl.id
                        ? 'bg-indigo-500 text-white shadow-sm'
                        : 'bg-zinc-900/90 text-zinc-300 border border-zinc-800/80 hover:text-white'
                    }`}
                  >
                    <ListMusic className="w-3.5 h-3.5 shrink-0" />
                    <span className="max-w-[140px] truncate">{pl.name}</span>
                    <span className="opacity-70">({pl.trackIds.length})</span>
                  </button>
                  {selectedPlaylistId === pl.id && (
                    <button
                      onClick={() => void handleDeletePlaylist(pl.id, pl.name)}
                      className="ml-1 p-1.5 rounded-lg text-zinc-500 hover:text-rose-400 cursor-pointer"
                      title="Delete playlist"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  )}
                </div>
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
            </div>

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

                  return (
                    <div
                      key={track.id}
                      onClick={() =>
                        (track.playable || cached) &&
                        void playTrack(
                          track.id,
                          visibleTracks
                            .filter((t) => t.playable || offlineIds.has(t.id))
                            .map((t) => t.id)
                        )
                      }
                      className={`group flex items-center gap-3 p-2.5 rounded-2xl border transition-all duration-150 min-w-0 ${
                        active
                          ? 'bg-emerald-500/10 border-emerald-500/35'
                          : 'bg-zinc-900/45 border-zinc-900/90 hover:bg-zinc-900/90 hover:border-zinc-800'
                      } active:scale-[0.99] cursor-pointer`}
                    >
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
                          {track.source_origin === 'telegram' && (
                            <span className="px-1.5 py-0.5 rounded-md bg-sky-500/15 text-sky-300 text-[10px] font-semibold shrink-0">
                              TG
                            </span>
                          )}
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

                      {/* Clean Minimal Right Actions: Offline Badge + ••• Options */}
                      <div
                        className="flex items-center gap-0.5 shrink-0"
                        onClick={(e) => e.stopPropagation()}
                      >
                        {Boolean(track.playable) && (
                          <button
                            onClick={(e) => void handleToggleOfflineTrack(track, e)}
                            disabled={downloading}
                            className={`p-2 rounded-xl transition active:scale-90 cursor-pointer ${
                              cached
                                ? 'text-emerald-400'
                                : 'text-zinc-500 hover:text-cyan-300'
                            }`}
                            title={cached ? 'Saved offline' : 'Download offline'}
                          >
                            {cached ? (
                              <CheckCircle2 className="w-4 h-4" />
                            ) : (
                              <CloudDownload
                                className={`w-4 h-4 ${downloading ? 'animate-bounce text-cyan-400' : ''}`}
                              />
                            )}
                          </button>
                        )}

                        <button
                          onClick={() => setActionTrack(track)}
                          className="p-2 rounded-xl text-zinc-500 hover:text-white active:scale-90 transition cursor-pointer"
                          title="Track options"
                        >
                          <MoreHorizontal className="w-4 h-4" />
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}

        {tab === 'dashboard' && (
          <DashboardView
            onPlayTrackId={(id) => void playTrack(id)}
            onOpenWrapped={() => setWrappedOpen(true)}
            refreshTrigger={statsRefreshCounter}
          />
        )}

        {tab === 'settings' && (
          <SettingsView
            artists={catalog.artists}
            devices={catalog.devices}
            onLibraryChanged={() => void loadLibrary()}
            onNotify={notify}
          />
        )}
      </main>

      {/* Floating Glass Mini-Player Pill (Tappable to Open Full-Screen Now Playing!) */}
      {currentTrack && (
        <div className="fixed inset-x-0 bottom-[calc(3.9rem+env(safe-area-inset-bottom))] md:bottom-3 z-40 px-2.5 sm:px-4 pointer-events-none">
          <div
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
              </div>
            </div>

            <div
              className="flex items-center gap-1 shrink-0"
              onClick={(e) => e.stopPropagation()}
            >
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
        <div className="grid grid-cols-4 h-14 px-2">
          <button
            onClick={() => setTab('library')}
            className={`flex flex-col items-center justify-center gap-0.5 text-[11px] font-medium transition cursor-pointer ${
              tab === 'library' ? 'text-emerald-400' : 'text-zinc-500'
            }`}
          >
            <Library className="w-5 h-5" />
            <span>Library</span>
          </button>

          <button
            onClick={() => setTab('dashboard')}
            className={`flex flex-col items-center justify-center gap-0.5 text-[11px] font-medium transition cursor-pointer ${
              tab === 'dashboard' ? 'text-emerald-400' : 'text-zinc-500'
            }`}
          >
            <BarChart3 className="w-5 h-5" />
            <span>Monitor</span>
          </button>

          <button
            onClick={() => setWrappedOpen(true)}
            className="flex flex-col items-center justify-center gap-0.5 text-[11px] font-medium text-indigo-400 active:scale-95 transition cursor-pointer"
          >
            <Sparkles className="w-5 h-5" />
            <span>Wrapped</span>
          </button>

          <button
            onClick={() => setTab('settings')}
            className={`flex flex-col items-center justify-center gap-0.5 text-[11px] font-medium transition cursor-pointer ${
              tab === 'settings' ? 'text-emerald-400' : 'text-zinc-500'
            }`}
          >
            <Settings className="w-5 h-5" />
            <span>Setup</span>
          </button>
        </div>
      </nav>

      {/* Expandable Full-Screen Now Playing Sheet (Apple Music Style!) */}
      {nowPlayingExpanded && currentTrack && (
        <div className="fixed inset-0 z-[55] bg-zinc-950/98 backdrop-blur-3xl flex flex-col justify-between px-6 pt-[calc(1rem+env(safe-area-inset-top))] pb-[calc(1.75rem+env(safe-area-inset-bottom))] animate-sheet-up">
          {/* Top Dismiss Bar */}
          <div className="max-w-md w-full mx-auto flex items-center justify-between">
            <button
              onClick={() => setNowPlayingExpanded(false)}
              className="p-2 -ml-2 rounded-full text-zinc-400 hover:text-white active:scale-90 transition cursor-pointer"
            >
              <ChevronDown className="w-6 h-6" />
            </button>
            <div className="text-xs font-semibold uppercase tracking-widest text-zinc-400">
              Now Playing
            </div>
            <button
              onClick={() => {
                setNowPlayingExpanded(false);
                setEditingTrack(currentTrack);
              }}
              className="p-2 -mr-2 rounded-full text-zinc-400 hover:text-white active:scale-90 transition cursor-pointer"
              title="Edit song tags"
            >
              <Edit3 className="w-4 h-4" />
            </button>
          </div>

          {/* Large Album Art with Play/Pause Spring Breathing Scale */}
          <div className="max-w-md w-full mx-auto flex flex-col items-center my-auto py-4">
            <div
              className={`transition-transform duration-500 ease-out ${
                isPlaying ? 'scale-100 shadow-2xl shadow-emerald-500/15' : 'scale-92 opacity-85'
              }`}
            >
              <CoverArt
                coverPath={currentTrack.cover_path}
                title={currentTrack.title}
                className="w-64 h-64 sm:w-76 sm:h-76 rounded-3xl shadow-2xl ring-1 ring-white/10"
              />
            </div>

            {/* Song Info + Offline Action */}
            <div className="w-full mt-7 flex items-center justify-between gap-3 min-w-0">
              <div className="min-w-0 flex-1">
                <h2 className="text-xl font-extrabold text-white truncate">
                  {currentTrack.title}
                </h2>
                <p className="text-sm text-zinc-400 truncate mt-0.5">
                  {currentTrack.artist_name}
                </p>
              </div>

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
                  if (audioRef.current) audioRef.current.currentTime = next;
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
          </div>

          <div className="h-2" />
        </div>
      )}

      {/* Clean Mobile Track Action Sheet (••• Menu) */}
      {actionTrack && (
        <div
          onClick={() => setActionTrack(null)}
          className="fixed inset-0 z-[60] bg-black/70 backdrop-blur-sm flex items-end sm:items-center justify-center p-0 sm:p-4"
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="animate-sheet-up sm:animate-modal-pop w-full sm:max-w-sm rounded-t-3xl sm:rounded-3xl bg-zinc-900 border-t sm:border border-zinc-800 p-5 pb-[calc(1.5rem+env(safe-area-inset-bottom))] sm:pb-5 space-y-3 shadow-2xl min-w-0"
          >
            <div className="w-10 h-1 rounded-full bg-zinc-700 mx-auto sm:hidden mb-1" />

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
              {Boolean(actionTrack.playable) && (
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
                  {catalog.playlists.map((pl) => (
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

      {/* Tag Editor Modal */}
      {editingTrack && (
        <TagEditorModal
          track={editingTrack}
          onClose={() => setEditingTrack(null)}
          onSaved={(msg) => {
            notify('success', msg);
            void loadLibrary();
          }}
        />
      )}

      {/* Full-Screen Animated Wrapped Story Modal */}
      {wrappedOpen && (
        <WrappedModal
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
    </div>
  );
}
