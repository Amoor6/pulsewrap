import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Activity,
  AlertCircle,
  Check,
  ChevronDown,
  Cloud,
  Database,
  Download,
  FileJson,
  FolderOpen,
  GitMerge,
  Globe,
  HardDrive,
  Image,
  Laptop,
  ListMusic,
  Loader2,
  Lock,
  Mic2,
  Plus,
  RefreshCw,
  Send,
  ShieldCheck,
  Smartphone,
  Trash2,
  Upload,
  Wifi,
  X
} from 'lucide-react';
import type { Artist, DeviceInfo, MprisConfigPayload, StorageOverview, Track } from '../types';
import {
  clearOfflineAudio,
  clearOfflineCovers,
  getDeviceProfile,
  getOfflineCacheCapMb,
  getOfflineStorageBreakdown,
  loadLyricsCache,
  removeTrackFromOffline,
  reportDeviceStorageToServer,
  saveLyricsCache,
  setOfflineCacheCapMb,
  updateDeviceNickname,
  type OfflineStorageBreakdown
} from '../offlineDb';
import {
  addCustomEndpoint,
  apiFetch,
  apiUrl,
  getActiveConnectionLabel,
  getActiveServerUrl,
  getCustomEndpoints,
  getLearnedEndpoints,
  removeCustomEndpoint
} from '../serverConnection';
import { CloudStorageCard } from './CloudStorageCard';

interface SettingsPayload {
  settings: {
    musicDir: string;
    watchTelegramDesktopDownloads: boolean;
    httpPort: number;
    httpsPort: number;
    telegramBotToken: string;
    telegramAllowedUserId: string;
    telegramProxyUrl: string;
    enableOnlineEnrichment: boolean;
    annualWrappedMonth: number;
    annualWrappedDay: number;
    mprisAllowedPlayers?: string[];
    mprisIgnoreUnknownArtist?: boolean;
    mprisIgnoreVideoFiles?: boolean;
  };
  telegramBotTokenSet?: boolean;
  watchedDirs: string[];
  telegram: {
    enabled: boolean;
    connected: boolean;
    botUsername: string | null;
    usingProxy: string | null;
    lastError: string | null;
    downloadedCount: number;
  };
  httpsReady: boolean;
  lanIps: string[];
}

function formatBytes(bytes: number): string {
  if (!bytes) return '0 MB';
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  if (bytes >= 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

const FORMAT_BAR_COLORS = [
  'bg-emerald-500',
  'bg-amber-400',
  'bg-indigo-400',
  'bg-cyan-400',
  'bg-pink-400',
  'bg-zinc-500'
];

export function SettingsView({
  artists,
  tracks,
  devices,
  autoOfflineCount,
  onLibraryChanged,
  onOfflineChanged,
  onReconnect,
  onSyncAllCovers,
  onNotify,
  onSignedOut
}: {
  artists: Artist[];
  tracks: Track[];
  devices: DeviceInfo[];
  autoOfflineCount: number;
  onLibraryChanged: () => void;
  onOfflineChanged: () => void;
  onReconnect: () => void;
  onSyncAllCovers: () => Promise<number>;
  onNotify: (kind: 'success' | 'error' | 'info', text: string) => void;
  onSignedOut?: () => void;
}) {
  const [data, setData] = useState<SettingsPayload | null>(null);
  const [settingsTab, setSettingsTab] = useState<'general' | 'cloud' | 'storage' | 'security' | 'library'>('general');
  const [cleaningDevices, setCleaningDevices] = useState(false);
  const [deviceName, setDeviceName] = useState(getDeviceProfile().nickname);

  const [musicDir, setMusicDir] = useState('');
  const [watchTgDesktop, setWatchTgDesktop] = useState(true);
  const [botToken, setBotToken] = useState('');
  const [allowedUserId, setAllowedUserId] = useState('');
  const [proxyUrl, setProxyUrl] = useState('');
  const [enableEnrich, setEnableEnrich] = useState(true);
  const [wrappedMonth, setWrappedMonth] = useState(12);
  const [wrappedDay, setWrappedDay] = useState(1);
  const [saving, setSaving] = useState(false);
  const [validationError, setValidationError] = useState<string | null>(null);
  const [showBotAccordion, setShowBotAccordion] = useState(false);
  const [showQrAccordion, setShowQrAccordion] = useState(false);
  const [customEndpointInput, setCustomEndpointInput] = useState('');
  const [customEndpoints, setCustomEndpoints] = useState<string[]>(() => getCustomEndpoints());
  const [learnedEndpoints, setLearnedEndpoints] = useState<string[]>(() => getLearnedEndpoints());

  // Offline & cross-device storage manager state
  const [storage, setStorage] = useState<OfflineStorageBreakdown | null>(null);
  const [storageOverview, setStorageOverview] = useState<StorageOverview | null>(null);
  const [browserQuota, setBrowserQuota] = useState<{ usage: number; quota: number } | null>(null);
  const [showCachedTracks, setShowCachedTracks] = useState(false);
  const [syncingCovers, setSyncingCovers] = useState(false);
  const [lyricsBatchProgress, setLyricsBatchProgress] = useState<{ done: number; total: number } | null>(null);
  const [confirmClearAudio, setConfirmClearAudio] = useState(false);
  const [cacheCapMb, setCacheCapMb] = useState<number>(() => getOfflineCacheCapMb());
  const [downloadingBackup, setDownloadingBackup] = useState<'sqlite' | 'json' | null>(null);
  const [restoringJson, setRestoringJson] = useState(false);
  const [importingM3u, setImportingM3u] = useState(false);

  // MPRIS player allowlist state
  const [mprisConfig, setMprisConfig] = useState<MprisConfigPayload | null>(null);
  const [mprisAllowed, setMprisAllowed] = useState<string[]>([]);
  const [mprisIgnoreUnknown, setMprisIgnoreUnknown] = useState(true);
  const [mprisIgnoreVideo, setMprisIgnoreVideo] = useState(true);
  const [savingMpris, setSavingMpris] = useState(false);

  // Artist merge
  const [sourceArtistId, setSourceArtistId] = useState<number>(0);
  const [targetArtistId, setTargetArtistId] = useState<number>(0);
  const [showHistoryArtistsInMerge, setShowHistoryArtistsInMerge] = useState(false);

  const currentDeviceId = useMemo(() => getDeviceProfile().id, []);

  const mergeableArtists = useMemo(
    () =>
      artists.filter((a) =>
        showHistoryArtistsInMerge
          ? true
          : (a.playable_track_count ?? a.track_count) > 0
      ),
    [artists, showHistoryArtistsInMerge]
  );

  const trackById = useMemo(() => {
    const m = new Map<number, Track>();
    for (const t of tracks) m.set(t.id, t);
    return m;
  }, [tracks]);

  const loadStorageOverview = useCallback(async () => {
    try {
      const res = await apiFetch('/api/storage/overview', { cache: 'no-store' });
      if (res.ok) {
        setStorageOverview((await res.json()) as StorageOverview);
      }
    } catch {
      // offline
    }
  }, []);

  const loadStorage = useCallback(async () => {
    try {
      setStorage(await getOfflineStorageBreakdown());
    } catch {
      // ignore
    }
    try {
      if (navigator.storage?.estimate) {
        const est = await navigator.storage.estimate();
        if (typeof est.usage === 'number' && typeof est.quota === 'number' && est.quota > 0) {
          setBrowserQuota({ usage: est.usage, quota: est.quota });
        }
      }
    } catch {
      // ignore
    }
  }, []);

  const loadMprisConfig = useCallback(async () => {
    try {
      const res = await apiFetch('/api/mpris/config', { cache: 'no-store' });
      if (!res.ok) return;
      const json = (await res.json()) as MprisConfigPayload;
      setMprisConfig(json);
      setMprisAllowed(json.allowedPlayers || []);
      setMprisIgnoreUnknown(Boolean(json.ignoreUnknownArtist));
      setMprisIgnoreVideo(Boolean(json.ignoreVideoFiles));
    } catch {
      // offline
    }
  }, []);

  const load = async () => {
    try {
      const res = await apiFetch('/api/settings');
      if (!res.ok) return;
      const json = (await res.json()) as SettingsPayload;
      setData(json);
      setMusicDir(json.settings.musicDir);
      setWatchTgDesktop(json.settings.watchTelegramDesktopDownloads ?? true);
      setBotToken(json.settings.telegramBotToken);
      setAllowedUserId(json.settings.telegramAllowedUserId);
      setProxyUrl(json.settings.telegramProxyUrl);
      setEnableEnrich(json.settings.enableOnlineEnrichment);
      setWrappedMonth(json.settings.annualWrappedMonth);
      setWrappedDay(json.settings.annualWrappedDay);
      setLearnedEndpoints(getLearnedEndpoints());
    } catch {
      // offline
    }
  };

  const handleSaveMpris = async () => {
    setSavingMpris(true);
    try {
      const res = await apiFetch('/api/settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mprisAllowedPlayers: mprisAllowed,
          mprisIgnoreUnknownArtist: mprisIgnoreUnknown,
          mprisIgnoreVideoFiles: mprisIgnoreVideo
        })
      });
      if (!res.ok) throw new Error('Save failed');
      await loadMprisConfig();
      onNotify('success', 'Saved Linux player tracking rules!');
    } catch {
      onNotify('error', 'Connect to home Wi-Fi to update player rules.');
    } finally {
      setSavingMpris(false);
    }
  };

  const toggleMprisPlayer = (key: string) => {
    setMprisAllowed((prev) =>
      prev.includes(key) ? prev.filter((k) => k !== key) : [...prev, key]
    );
  };

  const handleAddCustomEndpoint = (e: React.FormEvent) => {
    e.preventDefault();
    const added = addCustomEndpoint(customEndpointInput);
    if (!added) {
      onNotify(
        'error',
        window.location.protocol === 'https:'
          ? 'Enter a valid HTTPS URL or LAN IP (e.g. 192.168.200.138 or 10.42.0.1).'
          : 'Enter a valid server URL or LAN IP.'
      );
      return;
    }
    setCustomEndpoints(getCustomEndpoints());
    setCustomEndpointInput('');
    onNotify('success', `Added ${added} — checking connection...`);
    onReconnect();
  };

  const handleRemoveCustomEndpoint = (url: string) => {
    removeCustomEndpoint(url);
    setCustomEndpoints(getCustomEndpoints());
    onNotify('info', `Removed ${url}`);
  };

  useEffect(() => {
    void load();
    void loadStorage().then(async () => {
      await reportDeviceStorageToServer(true);
      await loadStorageOverview();
    });
    void loadMprisConfig();
  }, [loadMprisConfig, loadStorage, loadStorageOverview]);

  const handleSyncCoversNow = async () => {
    setSyncingCovers(true);
    try {
      const count = await onSyncAllCovers();
      await loadStorage();
      onNotify(
        'success',
        count > 0
          ? `Cached ${count} new cover ${count === 1 ? 'image' : 'images'} offline!`
          : 'All cover images are already cached offline.'
      );
    } catch {
      onNotify('error', 'Connect to home Wi-Fi to cache cover art.');
    } finally {
      setSyncingCovers(false);
    }
  };

  const handleFetchAllLyrics = async () => {
    if (!navigator.onLine) {
      onNotify('error', 'Connect to Wi-Fi/Hotspot to fetch lyrics.');
      return;
    }
    const playable = tracks.filter((t) => Boolean(t.playable));
    if (!playable.length) return;
    setLyricsBatchProgress({ done: 0, total: playable.length });
    let found = 0;
    try {
      for (let i = 0; i < playable.length; i++) {
        if (!navigator.onLine) break;
        const t = playable[i];
        try {
          const cached = await loadLyricsCache(t.id);
          if (!cached?.syncedLyrics && !cached?.plainLyrics) {
            const res = await apiFetch(`/api/tracks/${t.id}/lyrics?auto=1`, {
              signal: AbortSignal.timeout(5500)
            });
            if (res.ok) {
              const data = (await res.json()) as {
                trackId: number;
                plainLyrics: string | null;
                syncedLyrics: string | null;
                source: string | null;
                offsetMs?: number;
              };
              if (data.syncedLyrics || data.plainLyrics) {
                await saveLyricsCache(data);
                found++;
              }
            }
          }
        } catch {
          // continue to next song
        }
        setLyricsBatchProgress({ done: i + 1, total: playable.length });
      }
      await loadStorage();
      onNotify(
        'success',
        found > 0
          ? `Cached lyrics for ${found} new ${found === 1 ? 'song' : 'songs'} offline!`
          : 'Lyrics check complete — all available lyrics are cached.'
      );
    } finally {
      setLyricsBatchProgress(null);
    }
  };

  const handleRemoveCachedTrack = async (trackId: number) => {
    await removeTrackFromOffline(trackId);
    await loadStorage();
    await reportDeviceStorageToServer(true);
    await loadStorageOverview();
    onOfflineChanged();
    onNotify('info', 'Removed track from offline storage');
  };

  const handleClearAudio = async () => {
    await clearOfflineAudio();
    setConfirmClearAudio(false);
    await loadStorage();
    await reportDeviceStorageToServer(true);
    await loadStorageOverview();
    onOfflineChanged();
    onNotify('info', 'Cleared offline audio cache on this device');
  };

  const handleClearCovers = async () => {
    await clearOfflineCovers();
    await loadStorage();
    await reportDeviceStorageToServer(true);
    await loadStorageOverview();
    onNotify('info', 'Cleared offline cover art cache on this device');
  };

  const handleDownloadBackup = async (kind: 'sqlite' | 'json') => {
    setDownloadingBackup(kind);
    try {
      const res = await apiFetch(`/api/backup/${kind}`, { cache: 'no-store' });
      if (!res.ok) throw new Error('Backup failed');
      const blob = await res.blob();
      const dateStr = new Date().toISOString().slice(0, 10);
      const filename = kind === 'sqlite' ? `pulsewrap-backup-${dateStr}.db` : `pulsewrap-export-${dateStr}.json`;
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      onNotify('success', `Downloaded ${filename}`);
    } catch {
      onNotify('error', 'Connect to home Wi-Fi to download a vault backup.');
    } finally {
      setDownloadingBackup(null);
    }
  };

  const handleRestoreJsonBackup = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setRestoringJson(true);
    try {
      const text = await file.text();
      const parsed = JSON.parse(text);
      const res = await apiFetch('/api/backup/restore-json', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(parsed)
      });
      const json = (await res.json()) as {
        ok?: boolean;
        error?: string;
        restoredLikes?: number;
        restoredPlaylists?: number;
        restoredSessions?: number;
      };
      if (!res.ok || !json.ok) {
        onNotify('error', json.error || 'Could not restore JSON backup.');
        return;
      }
      onLibraryChanged();
      onNotify(
        'success',
        `Restored ${json.restoredSessions ?? 0} plays, ${json.restoredPlaylists ?? 0} playlists & ${json.restoredLikes ?? 0} likes!`
      );
    } catch {
      onNotify('error', 'Invalid JSON backup file or server unreachable.');
    } finally {
      setRestoringJson(false);
      e.target.value = '';
    }
  };

  const handleImportM3u = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setImportingM3u(true);
    try {
      const content = await file.text();
      const defaultName = file.name.replace(/\.(m3u8?|txt)$/i, '').trim();
      const res = await apiFetch('/api/playlists/import-m3u', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: defaultName, content })
      });
      const json = (await res.json()) as {
        ok?: boolean;
        error?: string;
        name?: string;
        matched?: number;
        total?: number;
      };
      if (!res.ok || !json.ok) {
        onNotify('error', json.error || 'Could not import M3U playlist.');
        return;
      }
      onLibraryChanged();
      onNotify(
        'success',
        `Imported "${json.name}" (${json.matched}/${json.total} songs matched)!`
      );
    } catch {
      onNotify('error', 'Connect to Wi-Fi/Hotspot to import M3U playlists.');
    } finally {
      setImportingM3u(false);
      e.target.value = '';
    }
  };

  const handleSaveDeviceNickname = () => {
    const trimmed = deviceName.trim();
    if (trimmed.length < 2 || trimmed.length > 40) {
      onNotify('error', 'Device name must be between 2 and 40 characters.');
      return;
    }
    updateDeviceNickname(trimmed);
    onNotify('success', `Device renamed to "${trimmed}"`);
  };

  const validateServerSettings = (): string | null => {
    if (!musicDir.trim() || !musicDir.trim().startsWith('/')) {
      return 'Music folder must be a valid Linux absolute path (starting with /).';
    }
    if (!Number.isInteger(wrappedMonth) || wrappedMonth < 1 || wrappedMonth > 12) {
      return 'Annual Wrapped month must be between 1 and 12.';
    }
    if (!Number.isInteger(wrappedDay) || wrappedDay < 1 || wrappedDay > 31) {
      return 'Annual Wrapped day must be between 1 and 31.';
    }
    if (proxyUrl.trim()) {
      const ok = /^(socks5h?|https?):\/\/[^\s]+$/i.test(proxyUrl.trim());
      if (!ok) {
        return 'Proxy URL must start with socks5://, http://, or https:// (e.g. socks5://127.0.0.1:1080).';
      }
    }
    if (allowedUserId.trim() && !/^-?\d+(\s*,\s*-?\d+)*$/.test(allowedUserId.trim())) {
      return 'Allowed IDs must be digits (comma-separated for multiple, negative IDs allowed for channels like -100...).';
    }
    return null;
  };

  const handleSaveServerSettings = async (e: React.FormEvent) => {
    e.preventDefault();
    const err = validateServerSettings();
    if (err) {
      setValidationError(err);
      onNotify('error', err);
      return;
    }
    setValidationError(null);
    setSaving(true);
    try {
      const res = await apiFetch('/api/settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          musicDir: musicDir.trim(),
          watchTelegramDesktopDownloads: watchTgDesktop,
          telegramBotToken: botToken.trim(),
          telegramAllowedUserId: allowedUserId.trim(),
          telegramProxyUrl: proxyUrl.trim(),
          enableOnlineEnrichment: enableEnrich,
          annualWrappedMonth: Number(wrappedMonth),
          annualWrappedDay: Number(wrappedDay)
        })
      });
      if (!res.ok) throw new Error('Save failed');
      onNotify('success', 'Settings saved & folders synced!');
      await load();
      if (botToken.trim()) {
        setTimeout(() => void load(), 1500);
      }
      onLibraryChanged();
    } catch {
      onNotify('error', 'Could not reach server — connect to Wi-Fi first.');
    } finally {
      setSaving(false);
    }
  };

  const handleMergeArtists = async () => {
    if (!sourceArtistId || !targetArtistId) {
      onNotify('error', 'Select both the duplicate artist and the target artist.');
      return;
    }
    if (sourceArtistId === targetArtistId) {
      onNotify('error', 'Please choose two different artists to merge.');
      return;
    }
    try {
      const res = await apiFetch('/api/artists/merge', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sourceArtistId, targetArtistId })
      });
      if (res.ok) {
        onNotify('success', 'Artists merged! Past and future plays are now combined.');
        setSourceArtistId(0);
        onLibraryChanged();
      }
    } catch {
      onNotify('error', 'Connect to Wi-Fi to merge artists.');
    }
  };

  const primaryIp = data?.lanIps?.[0] || window.location.hostname;
  const httpPort = data?.settings.httpPort || 4580;
  const httpsPort = data?.settings.httpsPort || 4583;
  const certHttpUrl = `http://${primaryIp}:${httpPort}/certs/rootCA.cer`;
  const appHttpsUrl = `https://${primaryIp}:${httpsPort}`;

  const handleDedupeDevices = async () => {
    setCleaningDevices(true);
    try {
      const res = await apiFetch('/api/devices/deduplicate', { method: 'POST' });
      const json = (await res.json().catch(() => ({}))) as { ok?: boolean; merged?: number };
      if (res.ok && json.ok) {
        await loadStorageOverview();
        onLibraryChanged();
        onNotify(
          'success',
          json.merged && json.merged > 0
            ? `Merged ${json.merged} duplicate device entry(s)!`
            : 'No duplicate devices found.'
        );
      }
    } finally {
      setCleaningDevices(false);
    }
  };

  return (
    <div className="animate-fade-up space-y-5 pb-8 max-w-4xl min-w-0">
      {/* Clean Tabbed Settings Navigation */}
      <div className="flex items-center gap-1.5 overflow-x-auto no-scrollbar pb-1 min-w-0">
        {(
          [
            { key: 'general', label: 'General', icon: Wifi },
            { key: 'cloud', label: 'Cloud & Sync', icon: Cloud },
            { key: 'storage', label: 'Storage', icon: HardDrive },
            { key: 'security', label: 'Security', icon: Lock },
            { key: 'library', label: 'Library & Tools', icon: FolderOpen }
          ] as const
        ).map((item) => {
          const Icon = item.icon;
          const active = settingsTab === item.key;
          return (
            <button
              key={item.key}
              type="button"
              onClick={() => setSettingsTab(item.key)}
              className={`inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl text-xs font-semibold whitespace-nowrap transition cursor-pointer shrink-0 border ${
                active
                  ? 'bg-emerald-500 text-zinc-950 border-emerald-400 shadow-sm'
                  : 'bg-zinc-900/90 text-zinc-400 border-zinc-800/80 hover:text-white hover:border-zinc-700'
              }`}
            >
              <Icon className="w-3.5 h-3.5 shrink-0" />
              <span>{item.label}</span>
            </button>
          );
        })}
      </div>

      {/* 1. Device Identity & Modular Connected Devices */}
      {settingsTab === 'general' && (
      <div className="rounded-2xl bg-zinc-900/80 border border-zinc-800/90 p-4 sm:p-5 space-y-4 min-w-0">
        <div className="flex items-center gap-2.5">
          <Wifi className="w-4 h-4 text-emerald-400 shrink-0" />
          <h3 className="text-sm sm:text-base font-semibold text-white truncate">
            Devices &amp; Wi-Fi Pairing
          </h3>
        </div>

        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="min-w-0">
            <div className="text-xs sm:text-sm font-medium text-white">This Device&apos;s Name</div>
            <div className="text-xs text-zinc-400">Appears in your Monitor &amp; Wrapped breakdown</div>
          </div>
          <div className="flex items-center gap-2 min-w-0">
            <input
              value={deviceName}
              onChange={(e) => setDeviceName(e.target.value)}
              className="flex-1 sm:w-48 min-w-0 px-3.5 py-2 rounded-xl bg-zinc-950 border border-zinc-800 text-[16px] sm:text-sm text-white focus:outline-none focus:border-emerald-500 transition"
              placeholder="My iPhone"
            />
            <button
              type="button"
              onClick={handleSaveDeviceNickname}
              className="px-4 py-2.5 rounded-xl bg-emerald-500 text-zinc-950 font-semibold text-xs hover:bg-emerald-400 active:scale-95 transition cursor-pointer shrink-0"
            >
              Save
            </button>
          </div>
        </div>

        {devices.length > 0 && (
          <div className="pt-2 border-t border-zinc-800/80">
            <div className="text-xs font-medium text-zinc-400 mb-2">Connected Devices</div>
            <div className="flex flex-wrap gap-2">
              {devices.map((d) => (
                <span
                  key={d.id}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-zinc-950 border border-zinc-800 text-xs text-zinc-200 max-w-full"
                >
                  {d.platform.toLowerCase().includes('ios') ? (
                    <Smartphone className="w-3.5 h-3.5 text-pink-400 shrink-0" />
                  ) : (
                    <Laptop className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
                  )}
                  <span className="truncate">{d.nickname}</span>
                  <span className="text-zinc-500 shrink-0">({d.platform})</span>
                </span>
              ))}
            </div>
          </div>
        )}

        {/* Auto-Failover Endpoints (Unified Wi-Fi / Hotspot / LAN) */}
        <div className="pt-2 border-t border-zinc-800/80 space-y-2.5">
          <div className="flex items-center justify-between gap-2 min-w-0">
            <div className="min-w-0">
              <div className="text-xs font-medium text-white">
                Auto-Switch Endpoints (Wi-Fi &amp; Hotspot)
              </div>
              <div className="text-[11px] text-zinc-400 truncate">
                Active: <code className="text-emerald-300">{getActiveServerUrl()}</code> ({getActiveConnectionLabel()})
              </div>
            </div>
            <button
              type="button"
              onClick={onReconnect}
              className="px-2.5 py-1.5 rounded-xl bg-zinc-950 border border-zinc-800 text-[11px] font-semibold text-zinc-300 hover:text-white cursor-pointer shrink-0"
            >
              Re-detect
            </button>
          </div>

          {(learnedEndpoints.length > 0 || customEndpoints.length > 0) && (
            <div className="flex flex-wrap gap-1.5">
              {Array.from(new Set([...customEndpoints, ...learnedEndpoints])).map((url) => {
                const isCustom = customEndpoints.includes(url);
                const isActive = url === getActiveServerUrl();
                return (
                  <span
                    key={url}
                    className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-[11px] font-mono border ${
                      isActive
                        ? 'bg-emerald-500/15 border-emerald-500/35 text-emerald-300'
                        : 'bg-zinc-950 border-zinc-800 text-zinc-400'
                    }`}
                  >
                    <span>{url.replace(/^https?:\/\//, '')}</span>
                    {isCustom && (
                      <button
                        type="button"
                        onClick={() => handleRemoveCustomEndpoint(url)}
                        className="text-zinc-500 hover:text-rose-400 cursor-pointer"
                        title="Remove custom endpoint"
                      >
                        <X className="w-3 h-3" />
                      </button>
                    )}
                  </span>
                );
              })}
            </div>
          )}

          <form onSubmit={handleAddCustomEndpoint} className="flex items-center gap-2 min-w-0">
            <input
              value={customEndpointInput}
              onChange={(e) => setCustomEndpointInput(e.target.value)}
              placeholder="Add backup IP (e.g. 192.168.200.138 or 10.42.0.1)"
              className="flex-1 min-w-0 px-3 py-2 rounded-xl bg-zinc-950 border border-zinc-800 text-[16px] sm:text-xs text-white focus:outline-none focus:border-emerald-500"
            />
            <button
              type="submit"
              className="inline-flex items-center gap-1 px-3 py-2 rounded-xl bg-zinc-800 hover:bg-zinc-700 text-xs font-semibold text-white cursor-pointer shrink-0"
            >
              <Plus className="w-3.5 h-3.5" /> Add
            </button>
          </form>
        </div>

        {/* Collapsible Pair Another Phone/Tablet QR Drawer */}
        <div className="pt-2 border-t border-zinc-800/80">
          <button
            type="button"
            onClick={() => setShowQrAccordion((s) => !s)}
            className="flex items-center justify-between w-full text-left text-xs font-medium text-emerald-400 hover:text-emerald-300 cursor-pointer"
          >
            <span>Pair another phone, iPad, or computer via QR code</span>
            <ChevronDown className={`w-4 h-4 transition-transform duration-200 ${showQrAccordion ? 'rotate-180' : ''}`} />
          </button>

          {showQrAccordion && (
            <div className="grid grid-cols-1 md:grid-cols-2 gap-3.5 mt-3.5">
              <div className="rounded-xl bg-zinc-950/70 border border-zinc-800 p-3.5 space-y-2.5 min-w-0">
                <div className="text-xs font-semibold text-emerald-400">1. Install Wi-Fi Certificate</div>
                <div className="text-[11px] font-mono text-zinc-300 break-all bg-zinc-900 px-2.5 py-1.5 rounded-lg">
                  {certHttpUrl}
                </div>
                <img
                  src={apiUrl(`/api/qr?text=${encodeURIComponent(certHttpUrl)}`)}
                  alt="Cert QR"
                  className="w-28 h-28 rounded-xl bg-white p-1.5 mx-auto"
                />
              </div>

              <div className="rounded-xl bg-zinc-950/70 border border-zinc-800 p-3.5 space-y-2.5 min-w-0">
                <div className="text-xs font-semibold text-indigo-400">2. Open App &amp; Add to Home Screen</div>
                <div className="text-[11px] font-mono text-zinc-300 break-all bg-zinc-900 px-2.5 py-1.5 rounded-lg">
                  {appHttpsUrl}
                </div>
                <img
                  src={apiUrl(`/api/qr?text=${encodeURIComponent(appHttpsUrl)}`)}
                  alt="App QR"
                  className="w-28 h-28 rounded-xl bg-white p-1.5 mx-auto"
                />
              </div>
            </div>
          )}
        </div>
      </div>
      )}

      {/* Cloud & Sync Tab */}
      {settingsTab === 'cloud' && (
        <CloudStorageCard
          mode="cloud"
          storageOverview={storageOverview}
          onReloadOverview={() => void loadStorageOverview()}
          onNotify={onNotify}
          onSignedOut={onSignedOut}
        />
      )}

      {/* Security Tab */}
      {settingsTab === 'security' && (
        <CloudStorageCard
          mode="security"
          storageOverview={storageOverview}
          onReloadOverview={() => void loadStorageOverview()}
          onNotify={onNotify}
          onSignedOut={onSignedOut}
        />
      )}

      {/* 2. Music Folders & Wrapped Date */}
      {settingsTab === 'library' && (
      <form
        onSubmit={(e) => void handleSaveServerSettings(e)}
        className="rounded-2xl bg-zinc-900/80 border border-zinc-800/90 p-4 sm:p-5 space-y-4 min-w-0"
      >
        <div className="flex items-center gap-2.5">
          <FolderOpen className="w-4 h-4 text-emerald-400 shrink-0" />
          <h3 className="text-sm sm:text-base font-semibold text-white truncate">
            Music Folders &amp; Wrapped Schedule
          </h3>
        </div>

        {validationError && (
          <div className="flex items-center gap-2 px-3.5 py-2.5 rounded-xl bg-rose-500/10 border border-rose-500/30 text-xs text-rose-200">
            <AlertCircle className="w-4 h-4 text-rose-400 shrink-0" />
            <span className="break-words">{validationError}</span>
          </div>
        )}

        <div className="rounded-xl bg-emerald-500/10 border border-emerald-500/20 p-3 text-xs text-zinc-300 leading-relaxed">
          <strong className="text-emerald-300">Bulk Telegram Tip:</strong> In Telegram Desktop on Linux, open any music chat →{' '}
          <strong>⋮ → Export chat history → Audio files</strong> into <code className="break-all">~/Music/TelegramExport</code>. Every song imports automatically with zero bots.
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5 min-w-0">
          <div className="sm:col-span-2 min-w-0">
            <label className="block text-xs font-medium text-zinc-400 mb-1">
              Main Linux Music Folder
            </label>
            <input
              value={musicDir}
              onChange={(e) => {
                setMusicDir(e.target.value);
                if (validationError) setValidationError(null);
              }}
              className="w-full px-3.5 py-2.5 rounded-xl bg-zinc-950 border border-zinc-800 focus:border-emerald-500 focus:outline-none text-[16px] sm:text-sm text-white transition"
            />
          </div>

          <div className="sm:col-span-2 min-w-0">
            <label className="flex items-start gap-2.5 text-xs text-zinc-200 cursor-pointer">
              <input
                type="checkbox"
                checked={watchTgDesktop}
                onChange={(e) => setWatchTgDesktop(e.target.checked)}
                className="mt-0.5 rounded accent-emerald-500 shrink-0"
              />
              <span className="break-words">
                Auto-watch <code>~/Downloads/Telegram Desktop</code> for downloaded Telegram songs
              </span>
            </label>
          </div>

          <div>
            <label className="block text-xs font-medium text-zinc-400 mb-1">Wrapped Month (1–12)</label>
            <input
              type="number"
              inputMode="numeric"
              min={1}
              max={12}
              value={wrappedMonth}
              onChange={(e) => setWrappedMonth(Number(e.target.value))}
              className="w-full px-3.5 py-2.5 rounded-xl bg-zinc-950 border border-zinc-800 focus:border-emerald-500 focus:outline-none text-[16px] sm:text-sm text-white transition"
            />
          </div>

          <div>
            <label className="block text-xs font-medium text-zinc-400 mb-1">Wrapped Day (1–31)</label>
            <input
              type="number"
              inputMode="numeric"
              min={1}
              max={31}
              value={wrappedDay}
              onChange={(e) => setWrappedDay(Number(e.target.value))}
              className="w-full px-3.5 py-2.5 rounded-xl bg-zinc-950 border border-zinc-800 focus:border-emerald-500 focus:outline-none text-[16px] sm:text-sm text-white transition"
            />
          </div>
        </div>

        <label className="flex items-start gap-2.5 text-xs text-zinc-300 cursor-pointer">
          <input
            type="checkbox"
            checked={enableEnrich}
            onChange={(e) => setEnableEnrich(e.target.checked)}
            className="mt-0.5 rounded accent-emerald-500 shrink-0"
          />
          <Globe className="w-4 h-4 text-indigo-400 shrink-0 mt-0.5" />
          <span>Auto-fetch missing cover art &amp; genres online when reachable</span>
        </label>

        {/* Optional Telegram Bot Accordion */}
        <div className="border-t border-zinc-800/80 pt-3">
          <button
            type="button"
            onClick={() => setShowBotAccordion((s) => !s)}
            className="flex items-center justify-between w-full text-left text-xs text-zinc-400 hover:text-zinc-200 cursor-pointer gap-2"
          >
            <span className="inline-flex items-center gap-2 min-w-0">
              <Send className="w-3.5 h-3.5 text-sky-400 shrink-0" />
              <span className="truncate">Optional: Telegram Uploader Bot &amp; Proxy</span>
              {data?.telegram && (
                data.telegram.enabled ? (
                  data.telegram.connected ? (
                    <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-emerald-500/15 border border-emerald-500/30 text-[10px] font-semibold text-emerald-300 shrink-0">
                      <span className="w-1.5 h-1.5 rounded-full bg-emerald-400" />
                      {data.telegram.botUsername ? `@${data.telegram.botUsername}` : 'Connected'}
                    </span>
                  ) : data.telegram.lastError ? (
                    <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-rose-500/15 border border-rose-500/30 text-[10px] font-semibold text-rose-300 shrink-0">
                      <span className="w-1.5 h-1.5 rounded-full bg-rose-400" />
                      Error
                    </span>
                  ) : (
                    <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-amber-500/15 border border-amber-500/30 text-[10px] font-semibold text-amber-300 shrink-0">
                      <span className="w-1.5 h-1.5 rounded-full bg-amber-400" />
                      Connecting
                    </span>
                  )
                ) : (
                  <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-zinc-800 border border-zinc-700 text-[10px] font-medium text-zinc-400 shrink-0">
                    Off
                  </span>
                )
              )}
            </span>
            <ChevronDown className={`w-4 h-4 shrink-0 transition-transform duration-200 ${showBotAccordion ? 'rotate-180' : ''}`} />
          </button>

          {showBotAccordion && (
            <div className="space-y-3.5 mt-3.5">
              {data?.telegram && (
                <div className="rounded-xl bg-zinc-950/70 border border-zinc-800/80 p-3 space-y-2 text-xs">
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 min-w-0 text-zinc-300">
                      <span className="font-medium">
                        Status:{' '}
                        <span
                          className={
                            !data.telegram.enabled
                              ? 'text-zinc-400'
                              : data.telegram.connected
                                ? 'text-emerald-300'
                                : data.telegram.lastError
                                  ? 'text-rose-300'
                                  : 'text-amber-300'
                          }
                        >
                          {!data.telegram.enabled
                            ? 'Disabled'
                            : data.telegram.connected
                              ? `Connected${data.telegram.botUsername ? ` (@${data.telegram.botUsername})` : ''}`
                              : data.telegram.lastError
                                ? 'Disconnected'
                                : 'Connecting...'}
                        </span>
                      </span>
                      <span className="text-zinc-500">
                        Proxy: <span className="text-zinc-300">{data.telegram.usingProxy || 'Direct'}</span>
                      </span>
                      <span className="text-zinc-500">
                        Saved: <span className="text-zinc-300 tabular-nums">{data.telegram.downloadedCount}</span>
                      </span>
                    </div>
                    <button
                      type="button"
                      onClick={() => void load()}
                      className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-zinc-900 border border-zinc-700 text-[11px] font-medium text-zinc-300 hover:text-white cursor-pointer shrink-0"
                    >
                      <RefreshCw className="w-3 h-3" />
                      Refresh Status
                    </button>
                  </div>
                  {data.telegram.lastError && (
                    <div className="flex items-start gap-2 px-2.5 py-2 rounded-lg bg-rose-500/10 border border-rose-500/25 text-[11px] text-rose-200 break-words">
                      <AlertCircle className="w-3.5 h-3.5 text-rose-400 shrink-0 mt-0.5" />
                      <span>{data.telegram.lastError}</span>
                    </div>
                  )}
                </div>
              )}

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
                <div>
                  <label className="block text-xs font-medium text-zinc-400 mb-1">Bot Token</label>
                  <input
                    type="password"
                    value={botToken}
                    onChange={(e) => setBotToken(e.target.value)}
                    placeholder="Optional..."
                    className="w-full px-3.5 py-2.5 rounded-xl bg-zinc-950 border border-zinc-800 text-[16px] sm:text-sm text-white"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-zinc-400 mb-1">
                    Allowed User / Channel IDs
                  </label>
                  <input
                    value={allowedUserId}
                    onChange={(e) => setAllowedUserId(e.target.value)}
                    placeholder="e.g. 123456789, -1001234567890"
                    className="w-full px-3.5 py-2.5 rounded-xl bg-zinc-950 border border-zinc-800 text-[16px] sm:text-sm text-white"
                  />
                </div>
                <div className="sm:col-span-2">
                  <label className="block text-xs font-medium text-zinc-400 mb-1">
                    Proxy URL for Telegram Bot &amp; Online Covers/Metadata/Lyrics
                  </label>
                  <input
                    value={proxyUrl}
                    onChange={(e) => setProxyUrl(e.target.value)}
                    placeholder="socks5://127.0.0.1:1080 or http://127.0.0.1:8080"
                    className="w-full px-3.5 py-2.5 rounded-xl bg-zinc-950 border border-zinc-800 text-[16px] sm:text-sm text-white"
                  />
                </div>
              </div>
            </div>
          )}
        </div>

        <button
          type="submit"
          disabled={saving}
          className="w-full sm:w-auto inline-flex items-center justify-center gap-2 px-5 py-2.5 rounded-xl bg-emerald-500 text-zinc-950 font-semibold text-sm hover:bg-emerald-400 active:scale-[0.98] disabled:opacity-50 transition cursor-pointer"
        >
          <ShieldCheck className="w-4 h-4" />
          {saving ? 'Saving...' : 'Save Settings'}
        </button>
      </form>
      )}

      {/* 3. Storage Across All Devices */}
      {settingsTab === 'storage' && (
      <div className="rounded-2xl bg-zinc-900/80 border border-zinc-800/90 p-4 sm:p-5 space-y-4 min-w-0">
        <div className="flex items-center justify-between gap-2 min-w-0">
          <div className="flex items-center gap-2.5 min-w-0">
            <HardDrive className="w-4 h-4 text-cyan-400 shrink-0" />
            <h3 className="text-sm sm:text-base font-semibold text-white truncate">
              Storage Across All Devices
            </h3>
          </div>
          <span className="text-xs font-semibold text-cyan-300 tabular-nums shrink-0">
            {storageOverview
              ? `${formatBytes(storageOverview.server.totalVaultBytes)} vault`
              : `${formatBytes((storage?.audioBytes || 0) + (storage?.coverBytes || 0))} local`}
          </span>
        </div>

        {/* Master Music Vault (Server / Laptop) */}
        {storageOverview && (
          <div className="rounded-xl bg-zinc-950/70 border border-zinc-800/80 p-3.5 space-y-3 min-w-0">
            <div className="flex items-center justify-between gap-2 min-w-0">
              <div className="flex items-center gap-2 min-w-0">
                <Laptop className="w-4 h-4 text-emerald-400 shrink-0" />
                <div className="min-w-0">
                  <div className="text-xs font-semibold text-white truncate">
                    Master Vault ({storageOverview.server.hostname})
                  </div>
                  <div className="text-[11px] text-zinc-400 truncate">
                    {storageOverview.server.playableCount} songs •{' '}
                    {formatBytes(storageOverview.server.totalAudioBytes)} audio
                    {(storageOverview.server.s3Count ?? 0) > 0 && (
                      <>
                        {' '}({formatBytes(storageOverview.server.s3AudioBytes || 0)} S3 /{' '}
                        {formatBytes(storageOverview.server.localAudioBytes || 0)} local)
                      </>
                    )}
                    {' '}• {formatBytes(storageOverview.server.coverBytes)} covers •{' '}
                    {formatBytes(storageOverview.server.dbBytes)} DB
                  </div>
                </div>
              </div>
              <span className="text-sm font-bold text-emerald-300 tabular-nums shrink-0">
                {formatBytes(storageOverview.server.totalVaultBytes)}
              </span>
            </div>

            {storageOverview.server.formats.length > 0 && (
              <div className="space-y-2">
                <div className="h-2 w-full rounded-full overflow-hidden flex bg-zinc-900">
                  {storageOverview.server.formats.map((fmt, idx) => {
                    const pct =
                      storageOverview.server.totalAudioBytes > 0
                        ? Math.max(2, (fmt.bytes / storageOverview.server.totalAudioBytes) * 100)
                        : 0;
                    return (
                      <div
                        key={fmt.quality}
                        style={{ width: `${pct}%` }}
                        className={`${FORMAT_BAR_COLORS[idx % FORMAT_BAR_COLORS.length]} h-full`}
                        title={`${fmt.quality}: ${fmt.count} songs (${formatBytes(fmt.bytes)})`}
                      />
                    );
                  })}
                </div>
                <div className="flex flex-wrap gap-x-3 gap-y-1 text-[11px] text-zinc-300">
                  {storageOverview.server.formats.map((fmt, idx) => (
                    <span key={fmt.quality} className="inline-flex items-center gap-1.5 tabular-nums">
                      <span
                        className={`w-2 h-2 rounded-full ${FORMAT_BAR_COLORS[idx % FORMAT_BAR_COLORS.length]}`}
                      />
                      <span className="font-semibold text-zinc-200">{fmt.quality}</span>
                      <span className="text-zinc-400">
                        {fmt.count} • {formatBytes(fmt.bytes)}
                      </span>
                    </span>
                  ))}
                </div>
              </div>
            )}
          </div>
        )}

        {/* This Device (Local Offline Cache) */}
        <div className="space-y-2.5">
          <div className="text-xs font-semibold text-zinc-300 flex items-center justify-between gap-2">
            <span>This Device Cache</span>
            <span className="text-zinc-400 font-normal tabular-nums">
              {formatBytes((storage?.audioBytes || 0) + (storage?.coverBytes || 0))} used
            </span>
          </div>
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
            <div className="rounded-xl bg-zinc-950/70 border border-zinc-800/80 p-3 min-w-0">
              <div className="text-[11px] text-zinc-400">Cached Songs</div>
              <div className="text-base font-bold text-white tabular-nums mt-0.5">
                {storage?.audioCount ?? 0}
              </div>
              <div className="text-[11px] text-zinc-500 tabular-nums">
                {formatBytes(storage?.audioBytes || 0)}
              </div>
            </div>
            <div className="rounded-xl bg-zinc-950/70 border border-zinc-800/80 p-3 min-w-0">
              <div className="text-[11px] text-zinc-400">Cover Art</div>
              <div className="text-base font-bold text-white tabular-nums mt-0.5">
                {storage?.coverCount ?? 0}
              </div>
              <div className="text-[11px] text-zinc-500 tabular-nums">
                {formatBytes(storage?.coverBytes || 0)}
              </div>
            </div>
            <div className="rounded-xl bg-zinc-950/70 border border-zinc-800/80 p-3 min-w-0">
              <div className="text-[11px] text-zinc-400">Cached Lyrics</div>
              <div className="text-base font-bold text-white tabular-nums mt-0.5">
                {storage?.lyricsCount ?? 0}
              </div>
              <div className="text-[11px] text-zinc-500">Offline ready</div>
            </div>
            <div className="rounded-xl bg-zinc-950/70 border border-zinc-800/80 p-3 min-w-0">
              <div className="text-[11px] text-zinc-400">Keep Offline</div>
              <div className="text-base font-bold text-white tabular-nums mt-0.5">
                {autoOfflineCount}
              </div>
              <div className="text-[11px] text-zinc-500">Auto-synced lists</div>
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
            <label className="text-xs text-zinc-400" htmlFor="offline-cache-cap">
              Phone / Device Offline Storage Cap
            </label>
            <select
              id="offline-cache-cap"
              value={cacheCapMb}
              onChange={(e) => {
                const nextMb = Number(e.target.value);
                setCacheCapMb(nextMb);
                void setOfflineCacheCapMb(nextMb).then(async ({ evictedCount, freedBytes }) => {
                  await loadStorage();
                  onOfflineChanged();
                  if (evictedCount > 0) {
                    onNotify(
                      'info',
                      `Freed ${formatBytes(freedBytes)} by removing ${evictedCount} oldest offline track(s).`
                    );
                  } else {
                    onNotify(
                      'success',
                      nextMb === 0
                        ? 'Offline storage cap set to Unlimited.'
                        : `Offline storage cap set to ${nextMb >= 1024 ? `${nextMb / 1024} GB` : `${nextMb} MB`}.`
                    );
                  }
                });
              }}
              className="px-3 py-1.5 rounded-xl bg-zinc-950 border border-zinc-800 text-[16px] sm:text-xs text-white"
            >
              <option value={0}>Unlimited (Manual)</option>
              <option value={250}>250 MB (Light)</option>
              <option value={500}>500 MB (Balanced)</option>
              <option value={1024}>1 GB</option>
              <option value={2048}>2 GB</option>
            </select>
          </div>

          {browserQuota && (
            <div className="space-y-1">
              <div className="flex justify-between text-[11px] text-zinc-400 tabular-nums">
                <span>Browser storage estimate</span>
                <span>
                  {formatBytes(browserQuota.usage)} / {formatBytes(browserQuota.quota)}
                </span>
              </div>
              <div className="h-1.5 w-full rounded-full bg-zinc-950 overflow-hidden">
                <div
                  className="h-full bg-cyan-400 rounded-full"
                  style={{
                    width: `${Math.min(100, Math.max(1, (browserQuota.usage / browserQuota.quota) * 100))}%`
                  }}
                />
              </div>
            </div>
          )}
        </div>

        {/* All Connected Devices Reported Storage */}
        {storageOverview && storageOverview.devices.length > 0 && (
          <div className="space-y-2 pt-2 border-t border-zinc-800/80">
            <div className="flex items-center justify-between gap-2">
              <div className="text-xs font-semibold text-zinc-300">
                Connected Devices ({storageOverview.devices.length})
              </div>
              <button
                type="button"
                onClick={() => void handleDedupeDevices()}
                disabled={cleaningDevices}
                className="px-2.5 py-1 rounded-lg bg-zinc-800 hover:bg-zinc-700 disabled:opacity-50 text-[11px] font-medium text-zinc-200 transition cursor-pointer"
              >
                {cleaningDevices ? 'Cleaning...' : 'Clean Duplicates'}
              </button>
            </div>
            <div className="space-y-1.5">
              {storageOverview.devices.map((dev) => {
                const isThisDevice = dev.id === currentDeviceId;
                const totalDevBytes =
                  (dev.offline_audio_bytes || 0) + (dev.offline_cover_bytes || 0);
                const isPhone =
                  dev.platform.toLowerCase().includes('ios') ||
                  dev.platform.toLowerCase().includes('android');
                const reported = Boolean(dev.storage_reported_at);
                return (
                  <div
                    key={dev.id}
                    className="flex items-center justify-between gap-3 px-3 py-2.5 rounded-xl bg-zinc-950/70 border border-zinc-800/70 text-xs min-w-0"
                  >
                    <div className="flex items-center gap-2.5 min-w-0">
                      {isPhone ? (
                        <Smartphone className="w-4 h-4 text-pink-400 shrink-0" />
                      ) : (
                        <Laptop className="w-4 h-4 text-emerald-400 shrink-0" />
                      )}
                      <div className="min-w-0">
                        <div className="flex items-center gap-1.5 min-w-0">
                          <span className="font-semibold text-white truncate">{dev.nickname}</span>
                          {isThisDevice && (
                            <span className="px-1.5 py-0.5 rounded bg-emerald-500/15 text-emerald-300 text-[10px] font-semibold shrink-0">
                              This device
                            </span>
                          )}
                        </div>
                        <div className="text-[11px] text-zinc-500 truncate">
                          {dev.platform}
                          {dev.storage_reported_at
                            ? ` • Synced ${new Date(dev.storage_reported_at + (dev.storage_reported_at.endsWith('Z') ? '' : 'Z')).toLocaleDateString()}`
                            : ' • No offline report yet'}
                        </div>
                      </div>
                    </div>
                    <div className="text-right shrink-0 tabular-nums">
                      {reported ? (
                        <>
                          <div className="font-semibold text-cyan-300">
                            {formatBytes(totalDevBytes)}
                          </div>
                          <div className="text-[11px] text-zinc-500">
                            {dev.offline_track_count || 0} songs
                          </div>
                        </>
                      ) : (
                        <span className="text-[11px] text-zinc-500">—</span>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        )}

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            disabled={syncingCovers}
            onClick={() => void handleSyncCoversNow()}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-cyan-500/15 border border-cyan-500/35 text-cyan-200 text-xs font-semibold hover:bg-cyan-500/25 disabled:opacity-50 transition cursor-pointer"
          >
            {syncingCovers ? (
              <Loader2 className="w-3.5 h-3.5 animate-spin" />
            ) : (
              <Image className="w-3.5 h-3.5" />
            )}
            <span>{syncingCovers ? 'Caching Covers...' : 'Sync All Covers Now'}</span>
          </button>

          <button
            type="button"
            disabled={Boolean(lyricsBatchProgress)}
            onClick={() => void handleFetchAllLyrics()}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-emerald-500/15 border border-emerald-500/35 text-emerald-200 text-xs font-semibold hover:bg-emerald-500/25 disabled:opacity-50 transition cursor-pointer"
          >
            {lyricsBatchProgress ? (
              <Loader2 className="w-3.5 h-3.5 animate-spin" />
            ) : (
              <Mic2 className="w-3.5 h-3.5" />
            )}
            <span>
              {lyricsBatchProgress
                ? `Lyrics ${lyricsBatchProgress.done}/${lyricsBatchProgress.total}`
                : 'Fetch & Cache All Lyrics'}
            </span>
          </button>

          {(storage?.coverCount ?? 0) > 0 && (
            <button
              type="button"
              onClick={() => void handleClearCovers()}
              className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl bg-zinc-950 border border-zinc-800 text-zinc-300 hover:text-white text-xs font-medium transition cursor-pointer"
            >
              Clear Cover Cache
            </button>
          )}

          {(storage?.audioCount ?? 0) > 0 && (
            confirmClearAudio ? (
              <div className="inline-flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => void handleClearAudio()}
                  className="px-3 py-2 rounded-xl bg-rose-500 text-white text-xs font-semibold hover:bg-rose-400 transition cursor-pointer"
                >
                  Confirm Clear Songs
                </button>
                <button
                  type="button"
                  onClick={() => setConfirmClearAudio(false)}
                  className="px-3 py-2 rounded-xl bg-zinc-800 text-zinc-300 text-xs font-medium cursor-pointer"
                >
                  Cancel
                </button>
              </div>
            ) : (
              <button
                type="button"
                onClick={() => setConfirmClearAudio(true)}
                className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl bg-rose-500/10 border border-rose-500/30 text-rose-300 hover:bg-rose-500/20 text-xs font-semibold transition cursor-pointer"
              >
                <Trash2 className="w-3.5 h-3.5" />
                Clear Audio Cache
              </button>
            )
          )}
        </div>

        {(storage?.tracks.length ?? 0) > 0 && (
          <div className="pt-2 border-t border-zinc-800/80">
            <button
              type="button"
              onClick={() => setShowCachedTracks((s) => !s)}
              className="flex items-center justify-between w-full text-left text-xs font-medium text-zinc-300 hover:text-white cursor-pointer"
            >
              <span>Manage {storage!.tracks.length} cached songs on this device</span>
              <ChevronDown
                className={`w-4 h-4 transition-transform duration-200 ${showCachedTracks ? 'rotate-180' : ''}`}
              />
            </button>
            {showCachedTracks && (
              <div className="mt-3 space-y-1.5 max-h-60 overflow-y-auto pr-0.5">
                {storage!.tracks.map((item) => {
                  const t = trackById.get(item.trackId);
                  return (
                    <div
                      key={item.trackId}
                      className="flex items-center justify-between gap-2 px-3 py-2 rounded-xl bg-zinc-950/70 border border-zinc-800/70 text-xs min-w-0"
                    >
                      <div className="min-w-0 flex-1">
                        <div className="text-zinc-100 font-medium truncate">
                          {t?.title ?? `Track #${item.trackId}`}
                        </div>
                        <div className="text-[11px] text-zinc-500 truncate">
                          {t?.artist_name ?? 'Offline file'} • {formatBytes(item.size)}
                        </div>
                      </div>
                      <button
                        type="button"
                        aria-label={`Remove ${t?.title ?? 'track'} from offline storage`}
                        onClick={() => void handleRemoveCachedTrack(item.trackId)}
                        className="p-1.5 rounded-lg text-zinc-400 hover:text-rose-400 transition cursor-pointer shrink-0"
                        title="Remove from device"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}
      </div>
      )}

      {/* 4. Linux Player Tracking (MPRIS Allowlist) */}
      {settingsTab === 'library' && (
      <div className="rounded-2xl bg-zinc-900/80 border border-zinc-800/90 p-4 sm:p-5 space-y-4 min-w-0">
        <div className="flex items-center justify-between gap-2 min-w-0">
          <div className="flex items-center gap-2.5 min-w-0">
            <Activity className="w-4 h-4 text-emerald-400 shrink-0" />
            <h3 className="text-sm sm:text-base font-semibold text-white truncate">
              Linux Player Tracking (MPRIS)
            </h3>
          </div>
          <button
            type="button"
            disabled={savingMpris || !mprisConfig}
            onClick={() => void handleSaveMpris()}
            className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-xl bg-emerald-500 text-zinc-950 text-xs font-bold hover:bg-emerald-400 disabled:opacity-50 transition cursor-pointer shrink-0"
          >
            {savingMpris ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Check className="w-3.5 h-3.5" />}
            Save Rules
          </button>
        </div>
        <p className="text-xs text-zinc-400 leading-relaxed">
          Only selected apps are logged to your Monitor &amp; Wrapped. Video players, browser courses, and voice notes stay out of your music stats.
        </p>

        {mprisConfig && (
          <div className="space-y-3.5">
            {(() => {
              const knownKeys = new Set(mprisConfig.knownPlayers.map((p) => p.key));
              const extraSeen = mprisConfig.seenPlayers.filter((s) => !knownKeys.has(s.key));
              const musicAndMsg = mprisConfig.knownPlayers.filter(
                (p) => p.category === 'music' || p.category === 'messenger'
              );
              const browserAndVideo = mprisConfig.knownPlayers.filter(
                (p) => p.category === 'browser' || p.category === 'video'
              );
              const renderPill = (key: string, label: string) => {
                const enabled = mprisAllowed.includes(key);
                return (
                  <button
                    key={key}
                    type="button"
                    onClick={() => toggleMprisPlayer(key)}
                    className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-semibold border transition cursor-pointer ${
                      enabled
                        ? 'bg-emerald-500/15 border-emerald-500/40 text-emerald-200'
                        : 'bg-zinc-950 border-zinc-800 text-zinc-400 hover:text-zinc-200'
                    }`}
                  >
                    <span
                      className={`w-1.5 h-1.5 rounded-full ${enabled ? 'bg-emerald-400' : 'bg-zinc-600'}`}
                    />
                    <span>{label}</span>
                  </button>
                );
              };
              return (
                <>
                  <div className="space-y-1.5">
                    <div className="text-[11px] font-semibold uppercase tracking-wider text-zinc-500">
                      Music Players &amp; Telegram
                    </div>
                    <div className="flex flex-wrap gap-1.5">
                      {musicAndMsg.map((p) => renderPill(p.key, p.label))}
                    </div>
                  </div>
                  <div className="space-y-1.5">
                    <div className="text-[11px] font-semibold uppercase tracking-wider text-zinc-500">
                      Browsers &amp; Video Players (Off by default)
                    </div>
                    <div className="flex flex-wrap gap-1.5">
                      {browserAndVideo.map((p) => renderPill(p.key, p.label))}
                      {extraSeen.map((s) => renderPill(s.key, `${s.label} (detected)`))}
                    </div>
                  </div>
                </>
              );
            })()}

            <div className="space-y-2 pt-2 border-t border-zinc-800/80">
              <label className="flex items-start gap-2.5 text-xs text-zinc-300 cursor-pointer">
                <input
                  type="checkbox"
                  checked={mprisIgnoreVideo}
                  onChange={(e) => setMprisIgnoreVideo(e.target.checked)}
                  className="mt-0.5 rounded accent-emerald-500 shrink-0"
                />
                <span>Ignore video files (.mp4, .mkv, .mov, .avi, #Shorts)</span>
              </label>
              <label className="flex items-start gap-2.5 text-xs text-zinc-300 cursor-pointer">
                <input
                  type="checkbox"
                  checked={mprisIgnoreUnknown}
                  onChange={(e) => setMprisIgnoreUnknown(e.target.checked)}
                  className="mt-0.5 rounded accent-emerald-500 shrink-0"
                />
                <span>Ignore untagged / Unknown Artist audio (blocks voice notes &amp; web clips)</span>
              </label>
            </div>
          </div>
        )}
      </div>
      )}

      {/* 5. Vault Backup & Export */}
      {settingsTab === 'library' && (
      <div className="rounded-2xl bg-zinc-900/80 border border-zinc-800/90 p-4 sm:p-5 space-y-3.5 min-w-0">
        <div className="flex items-center gap-2.5">
          <Database className="w-4 h-4 text-emerald-400 shrink-0" />
          <h3 className="text-sm sm:text-base font-semibold text-white truncate">
            Vault Backup &amp; Export
          </h3>
        </div>
        <p className="text-xs text-zinc-400 leading-relaxed">
          Download a full, crash-safe snapshot of your SQLite listening database or export your playlists, likes, and play history as portable JSON.
        </p>
        <div className="flex flex-wrap items-center gap-2.5">
          <button
            type="button"
            disabled={downloadingBackup !== null}
            onClick={() => void handleDownloadBackup('sqlite')}
            className="inline-flex items-center gap-2 px-4 py-2.5 rounded-xl bg-emerald-500 text-zinc-950 text-xs font-bold hover:bg-emerald-400 active:scale-[0.98] disabled:opacity-50 transition cursor-pointer"
          >
            {downloadingBackup === 'sqlite' ? (
              <Loader2 className="w-4 h-4 animate-spin" />
            ) : (
              <Download className="w-4 h-4" />
            )}
            <span>Download SQLite Backup (.db)</span>
          </button>

          <button
            type="button"
            disabled={downloadingBackup !== null}
            onClick={() => void handleDownloadBackup('json')}
            className="inline-flex items-center gap-2 px-4 py-2.5 rounded-xl bg-zinc-950 border border-zinc-700 text-zinc-200 text-xs font-semibold hover:bg-zinc-800 hover:text-white active:scale-[0.98] disabled:opacity-50 transition cursor-pointer"
          >
            {downloadingBackup === 'json' ? (
              <Loader2 className="w-4 h-4 animate-spin" />
            ) : (
              <FileJson className="w-4 h-4 text-indigo-400" />
            )}
            <span>Export JSON Snapshot (.json)</span>
          </button>

          <label className="inline-flex items-center gap-2 px-4 py-2.5 rounded-xl bg-zinc-950 border border-emerald-500/35 text-emerald-300 text-xs font-semibold hover:bg-emerald-500/10 active:scale-[0.98] transition cursor-pointer">
            {restoringJson ? (
              <Loader2 className="w-4 h-4 animate-spin" />
            ) : (
              <Upload className="w-4 h-4" />
            )}
            <span>{restoringJson ? 'Restoring...' : 'Restore JSON Backup'}</span>
            <input
              type="file"
              accept="application/json,.json"
              disabled={restoringJson}
              onChange={(e) => void handleRestoreJsonBackup(e)}
              className="hidden"
            />
          </label>

          <label className="inline-flex items-center gap-2 px-4 py-2.5 rounded-xl bg-zinc-950 border border-indigo-500/35 text-indigo-300 text-xs font-semibold hover:bg-indigo-500/10 active:scale-[0.98] transition cursor-pointer">
            {importingM3u ? (
              <Loader2 className="w-4 h-4 animate-spin" />
            ) : (
              <ListMusic className="w-4 h-4" />
            )}
            <span>{importingM3u ? 'Importing...' : 'Import M3U Playlist'}</span>
            <input
              type="file"
              accept=".m3u,.m3u8,audio/x-mpegurl"
              disabled={importingM3u}
              onChange={(e) => void handleImportM3u(e)}
              className="hidden"
            />
          </label>
        </div>
      </div>
      )}

      {/* 6. Duplicate Artist Merger */}
      {settingsTab === 'library' && (
      <div className="rounded-2xl bg-zinc-900/80 border border-zinc-800/90 p-4 sm:p-5 space-y-3.5 min-w-0">
        <div className="flex items-center gap-2.5">
          <GitMerge className="w-4 h-4 text-pink-400 shrink-0" />
          <h3 className="text-sm sm:text-base font-semibold text-white truncate">Merge Duplicate Artists</h3>
        </div>
        <p className="text-xs text-zinc-400">
          Combine two spellings of the same artist into one unified play count.
        </p>
        <label className="inline-flex items-center gap-2 text-xs text-zinc-300 cursor-pointer">
          <input
            type="checkbox"
            checked={showHistoryArtistsInMerge}
            onChange={(e) => setShowHistoryArtistsInMerge(e.target.checked)}
            className="rounded accent-pink-500"
          />
          <span>Include history-only artists (0 songs in library)</span>
        </label>
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 items-end">
          <div>
            <label className="block text-xs text-zinc-400 mb-1">Merge From</label>
            <select
              value={sourceArtistId}
              onChange={(e) => setSourceArtistId(Number(e.target.value))}
              className="w-full px-3 py-2.5 rounded-xl bg-zinc-950 border border-zinc-800 text-[16px] sm:text-sm text-white"
            >
              <option value={0}>Select artist...</option>
              {mergeableArtists.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.name} ({a.playable_track_count ?? a.track_count})
                </option>
              ))}
            </select>
          </div>
          <div>
            <label className="block text-xs text-zinc-400 mb-1">Merge Into</label>
            <select
              value={targetArtistId}
              onChange={(e) => setTargetArtistId(Number(e.target.value))}
              className="w-full px-3 py-2.5 rounded-xl bg-zinc-950 border border-zinc-800 text-[16px] sm:text-sm text-white"
            >
              <option value={0}>Select target...</option>
              {mergeableArtists.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.name}
                </option>
              ))}
            </select>
          </div>
          <button
            type="button"
            onClick={() => void handleMergeArtists()}
            disabled={!sourceArtistId || !targetArtistId || sourceArtistId === targetArtistId}
            className="w-full py-2.5 px-4 rounded-xl bg-pink-500 text-white font-semibold text-sm disabled:opacity-40 hover:bg-pink-400 active:scale-[0.98] transition cursor-pointer"
          >
            Merge
          </button>
        </div>
      </div>
      )}
    </div>
  );
}
