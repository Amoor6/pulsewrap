import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertCircle,
  Check,
  ChevronDown,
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
  Mic2,
  Plus,
  Send,
  ShieldCheck,
  Smartphone,
  Trash2,
  Upload,
  Wifi,
  X
} from 'lucide-react';
import type { Artist, DeviceInfo, Track } from '../types';
import {
  clearOfflineAudio,
  clearOfflineCovers,
  getDeviceProfile,
  getOfflineStorageBreakdown,
  loadLyricsCache,
  removeTrackFromOffline,
  saveLyricsCache,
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
  };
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
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function SettingsView({
  artists,
  tracks,
  devices,
  autoOfflineCount,
  onLibraryChanged,
  onOfflineChanged,
  onReconnect,
  onSyncAllCovers,
  onNotify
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
}) {
  const [data, setData] = useState<SettingsPayload | null>(null);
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

  // Offline storage manager state
  const [storage, setStorage] = useState<OfflineStorageBreakdown | null>(null);
  const [showCachedTracks, setShowCachedTracks] = useState(false);
  const [syncingCovers, setSyncingCovers] = useState(false);
  const [lyricsBatchProgress, setLyricsBatchProgress] = useState<{ done: number; total: number } | null>(null);
  const [confirmClearAudio, setConfirmClearAudio] = useState(false);
  const [downloadingBackup, setDownloadingBackup] = useState<'sqlite' | 'json' | null>(null);
  const [restoringJson, setRestoringJson] = useState(false);
  const [importingM3u, setImportingM3u] = useState(false);

  // Artist merge
  const [sourceArtistId, setSourceArtistId] = useState<number>(0);
  const [targetArtistId, setTargetArtistId] = useState<number>(0);

  const trackById = useMemo(() => {
    const m = new Map<number, Track>();
    for (const t of tracks) m.set(t.id, t);
    return m;
  }, [tracks]);

  const loadStorage = useCallback(async () => {
    try {
      setStorage(await getOfflineStorageBreakdown());
    } catch {
      // ignore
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
    void loadStorage();
  }, [loadStorage]);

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
    onOfflineChanged();
    onNotify('info', 'Removed track from offline storage');
  };

  const handleClearAudio = async () => {
    await clearOfflineAudio();
    setConfirmClearAudio(false);
    await loadStorage();
    onOfflineChanged();
    onNotify('info', 'Cleared offline audio cache on this device');
  };

  const handleClearCovers = async () => {
    await clearOfflineCovers();
    await loadStorage();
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
    if (allowedUserId.trim() && !/^\d+$/.test(allowedUserId.trim())) {
      return 'Telegram User ID must contain digits only.';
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

  return (
    <div className="animate-fade-up space-y-5 pb-8 max-w-4xl min-w-0">
      {/* 1. Device Identity & Modular Connected Devices */}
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

      {/* 2. Music Folders & Wrapped Date */}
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
            </span>
            <ChevronDown className={`w-4 h-4 shrink-0 transition-transform duration-200 ${showBotAccordion ? 'rotate-180' : ''}`} />
          </button>

          {showBotAccordion && (
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5 mt-3.5">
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
                <label className="block text-xs font-medium text-zinc-400 mb-1">Your Telegram User ID</label>
                <input
                  inputMode="numeric"
                  value={allowedUserId}
                  onChange={(e) => setAllowedUserId(e.target.value)}
                  placeholder="Digits only..."
                  className="w-full px-3.5 py-2.5 rounded-xl bg-zinc-950 border border-zinc-800 text-[16px] sm:text-sm text-white"
                />
              </div>
              <div className="sm:col-span-2">
                <label className="block text-xs font-medium text-zinc-400 mb-1">
                  Local Proxy URL (e.g. socks5://127.0.0.1:1080)
                </label>
                <input
                  value={proxyUrl}
                  onChange={(e) => setProxyUrl(e.target.value)}
                  placeholder="Optional..."
                  className="w-full px-3.5 py-2.5 rounded-xl bg-zinc-950 border border-zinc-800 text-[16px] sm:text-sm text-white"
                />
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

      {/* 3. Offline Storage Manager (This Device) */}
      <div className="rounded-2xl bg-zinc-900/80 border border-zinc-800/90 p-4 sm:p-5 space-y-4 min-w-0">
        <div className="flex items-center justify-between gap-2 min-w-0">
          <div className="flex items-center gap-2.5 min-w-0">
            <HardDrive className="w-4 h-4 text-cyan-400 shrink-0" />
            <h3 className="text-sm sm:text-base font-semibold text-white truncate">
              Offline Storage Manager
            </h3>
          </div>
          <span className="text-xs font-semibold text-cyan-300 tabular-nums shrink-0">
            {formatBytes((storage?.audioBytes || 0) + (storage?.coverBytes || 0))} total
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

      {/* 4. Vault Backup & Export */}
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

      {/* 5. Duplicate Artist Merger */}
      <div className="rounded-2xl bg-zinc-900/80 border border-zinc-800/90 p-4 sm:p-5 space-y-3.5 min-w-0">
        <div className="flex items-center gap-2.5">
          <GitMerge className="w-4 h-4 text-pink-400 shrink-0" />
          <h3 className="text-sm sm:text-base font-semibold text-white truncate">Merge Duplicate Artists</h3>
        </div>
        <p className="text-xs text-zinc-400">
          Combine two spellings of the same artist into one unified play count.
        </p>
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 items-end">
          <div>
            <label className="block text-xs text-zinc-400 mb-1">Merge From</label>
            <select
              value={sourceArtistId}
              onChange={(e) => setSourceArtistId(Number(e.target.value))}
              className="w-full px-3 py-2.5 rounded-xl bg-zinc-950 border border-zinc-800 text-[16px] sm:text-sm text-white"
            >
              <option value={0}>Select artist...</option>
              {artists.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.name} ({a.track_count})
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
              {artists.map((a) => (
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
    </div>
  );
}
