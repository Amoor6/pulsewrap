import React, { useEffect, useState } from 'react';
import {
  AlertCircle,
  Check,
  ChevronDown,
  FolderOpen,
  GitMerge,
  Globe,
  Laptop,
  Send,
  ShieldCheck,
  Smartphone,
  Wifi
} from 'lucide-react';
import type { Artist, DeviceInfo } from '../types';
import { getDeviceProfile, updateDeviceNickname } from '../offlineDb';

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

export function SettingsView({
  artists,
  devices,
  onLibraryChanged,
  onNotify
}: {
  artists: Artist[];
  devices: DeviceInfo[];
  onLibraryChanged: () => void;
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

  // Artist merge
  const [sourceArtistId, setSourceArtistId] = useState<number>(0);
  const [targetArtistId, setTargetArtistId] = useState<number>(0);

  const load = async () => {
    try {
      const res = await fetch('/api/settings');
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
    } catch {
      // offline
    }
  };

  useEffect(() => {
    void load();
  }, []);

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
      const res = await fetch('/api/settings', {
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
      const res = await fetch('/api/artists/merge', {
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
                  src={`/api/qr?text=${encodeURIComponent(certHttpUrl)}`}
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
                  src={`/api/qr?text=${encodeURIComponent(appHttpsUrl)}`}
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

      {/* 3. Duplicate Artist Merger */}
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
