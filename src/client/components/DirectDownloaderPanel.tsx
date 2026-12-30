import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  CloudDownload,
  Download,
  FileUp,
  Globe,
  ListMusic,
  Loader2,
  RotateCcw,
  Search,
  Sparkles,
  Square,
  Zap
} from 'lucide-react';
import { apiFetch } from '../serverConnection';

interface DetectedProxy {
  url: string;
  host: string;
  port: number;
  label: string;
}

interface SearchResultItem {
  id: string;
  title: string;
  channel: string;
  durationSec: number;
  url: string;
  thumbnail: string | null;
  isOfficialTopic: boolean;
}

interface DirectDownloadJob {
  id: string;
  query: string;
  url: string;
  title: string;
  artist: string;
  format: 'mp3' | 'm4a';
  status: 'queued' | 'downloading' | 'indexing' | 'done' | 'error';
  percent: number;
  trackId: number | null;
  error: string | null;
  updatedAt: string;
}

interface BulkDownloadProgress {
  running: boolean;
  cancelled: boolean;
  total: number;
  done: number;
  skipped: number;
  failed: number;
  currentTitle: string | null;
}

interface AnnotatedSongItem {
  query: string;
  alreadyInLibrary: boolean;
  existingQuality?: string;
}

interface DownloaderStatusPayload {
  tools: { ytDlp: boolean; ffmpeg: boolean };
  detectedProxies: DetectedProxy[];
  configuredProxy: string;
  downloads: DirectDownloadJob[];
  bulkProgress: BulkDownloadProgress;
  failedCount: number;
}

function formatDuration(sec: number): string {
  if (!sec || sec <= 0) return '';
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${m}:${String(s).padStart(2, '0')}`;
}

export function DirectDownloaderPanel({
  onLibraryChanged,
  onNotify
}: {
  onLibraryChanged: () => void;
  onNotify: (kind: 'success' | 'error' | 'info', text: string) => void;
}) {
  const [status, setStatus] = useState<DownloaderStatusPayload | null>(null);
  const [proxyInput, setProxyInput] = useState('');
  const [proxyInitialized, setProxyInitialized] = useState(false);
  const [savingProxy, setSavingProxy] = useState(false);
  const [format, setFormat] = useState<'mp3' | 'm4a'>('mp3');

  // Search
  const [searchInput, setSearchInput] = useState('');
  const [searching, setSearching] = useState(false);
  const [results, setResults] = useState<SearchResultItem[]>([]);

  // Extract & Bulk
  const [rawListText, setRawListText] = useState('');
  const [extracting, setExtracting] = useState(false);
  const [extracted, setExtracted] = useState<AnnotatedSongItem[]>([]);
  const [skipExisting, setSkipExisting] = useState(true);

  const prevDoneRef = useRef(0);

  const fetchStatus = useCallback(async () => {
    try {
      const res = await apiFetch('/api/downloader/status', { cache: 'no-store' });
      if (!res.ok) return;
      const json = (await res.json()) as DownloaderStatusPayload;
      setStatus(json);

      if (!proxyInitialized) {
        setProxyInitialized(true);
        if (json.configuredProxy) {
          setProxyInput(json.configuredProxy);
        } else if (json.detectedProxies[0]) {
          setProxyInput(json.detectedProxies[0].url);
        }
      }

      const doneCount = json.downloads.filter((d) => d.status === 'done').length;
      if (doneCount > prevDoneRef.current) {
        prevDoneRef.current = doneCount;
        onLibraryChanged();
      }
    } catch {
      // offline
    }
  }, [onLibraryChanged, proxyInitialized]);

  useEffect(() => {
    void fetchStatus();
  }, [fetchStatus]);

  useEffect(() => {
    const active =
      status?.bulkProgress.running ||
      status?.downloads.some((d) => d.status === 'queued' || d.status === 'downloading' || d.status === 'indexing');
    const id = setInterval(() => void fetchStatus(), active ? 1200 : 6000);
    return () => clearInterval(id);
  }, [fetchStatus, status?.bulkProgress.running, status?.downloads]);

  const handleSaveProxy = async (urlOverride?: string) => {
    const nextUrl = (urlOverride ?? proxyInput).trim();
    if (urlOverride !== undefined) setProxyInput(nextUrl);
    setSavingProxy(true);
    try {
      const res = await apiFetch('/api/settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ telegramProxyUrl: nextUrl })
      });
      if (!res.ok) {
        onNotify('error', 'Failed saving proxy.');
        return;
      }
      await fetchStatus();
      onNotify('success', nextUrl ? `Saved proxy: ${nextUrl}` : 'Cleared proxy (direct mode).');
    } catch {
      onNotify('error', 'Server unreachable.');
    } finally {
      setSavingProxy(false);
    }
  };

  const handleSearch = async (e?: React.FormEvent) => {
    e?.preventDefault();
    if (!searchInput.trim()) return;
    setSearching(true);
    try {
      const res = await apiFetch('/api/downloader/search', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ query: searchInput.trim(), proxyUrl: proxyInput.trim() })
      });
      const json = (await res.json()) as { ok?: boolean; results?: SearchResultItem[]; error?: string };
      if (!res.ok || !json.ok) {
        onNotify('error', json.error || 'Search failed — check proxy connection.');
        return;
      }
      setResults(json.results || []);
      if (!json.results?.length) onNotify('info', 'No matching tracks found.');
    } catch {
      onNotify('error', 'Search request failed.');
    } finally {
      setSearching(false);
    }
  };

  const handleDownloadResult = async (item: SearchResultItem) => {
    try {
      const res = await apiFetch('/api/downloader/download', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          url: item.url,
          title: item.title,
          artist: item.channel.replace(/\s*-\s*Topic$/i, ''),
          format,
          proxyUrl: proxyInput.trim()
        })
      });
      const json = (await res.json()) as { ok?: boolean; error?: string };
      if (!res.ok || !json.ok) {
        onNotify('error', json.error || 'Download failed.');
        return;
      }
      onNotify('info', `Downloading "${item.title}" to ~/Music/Downloads...`);
      await fetchStatus();
    } catch {
      onNotify('error', 'Could not start download.');
    }
  };

  const runExtract = async (content: string, filename?: string) => {
    if (!content.trim()) return;
    setExtracting(true);
    try {
      const res = await apiFetch('/api/downloader/extract', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content, filename })
      });
      const json = (await res.json()) as { ok?: boolean; items?: AnnotatedSongItem[]; error?: string };
      if (!res.ok || !json.ok) {
        onNotify('error', json.error || 'Could not extract song names.');
        return;
      }
      setExtracted(json.items || []);
      onNotify('success', `Extracted ${json.items?.length || 0} unique song names!`);
    } catch {
      onNotify('error', 'Extract request failed.');
    } finally {
      setExtracting(false);
    }
  };

  const handleFileUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const text = await file.text();
      await runExtract(text, file.name);
    } catch {
      onNotify('error', 'Could not read selected file.');
    } finally {
      e.target.value = '';
    }
  };

  const handleExportLibrary = async (lowQuality: boolean) => {
    try {
      const res = await apiFetch(`/api/downloader/export-names${lowQuality ? '?lowQuality=1' : ''}`);
      const json = (await res.json()) as { ok?: boolean; text?: string; items?: Array<{ line: string; quality: string }> };
      if (!json.ok) return;
      setRawListText(json.text || '');
      const annotated: AnnotatedSongItem[] = (json.items || []).map((i) => ({
        query: i.line,
        alreadyInLibrary: !lowQuality,
        existingQuality: i.quality || undefined
      }));
      setExtracted(annotated);
      if (lowQuality) setSkipExisting(false);
      onNotify(
        'success',
        lowQuality
          ? `Found ${annotated.length} lower-quality songs to upgrade.`
          : `Exported ${annotated.length} songs from your PulseWrap library.`
      );
    } catch {
      onNotify('error', 'Could not export library names.');
    }
  };

  const handleStartBulk = async () => {
    const queries = extracted.length > 0
      ? extracted.map((i) => i.query)
      : rawListText.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    if (!queries.length) {
      onNotify('error', 'Add or extract at least one song name first.');
      return;
    }
    try {
      const res = await apiFetch('/api/downloader/bulk', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          queries,
          format,
          skipExisting,
          proxyUrl: proxyInput.trim()
        })
      });
      const json = (await res.json()) as { ok?: boolean; error?: string };
      if (!res.ok || !json.ok) {
        onNotify('error', json.error || 'Could not start bulk download.');
        return;
      }
      onNotify('success', 'Bulk download started!');
      await fetchStatus();
    } catch {
      onNotify('error', 'Failed starting bulk download.');
    }
  };

  const handleStopBulk = async () => {
    await apiFetch('/api/downloader/bulk/stop', { method: 'POST' });
    await fetchStatus();
    onNotify('info', 'Stopping after current track finishes.');
  };

  const handleRetryFailed = async () => {
    const res = await apiFetch('/api/downloader/retry-failed', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ proxyUrl: proxyInput.trim() })
    });
    const json = (await res.json()) as { retried?: number };
    await fetchStatus();
    onNotify('info', `Retrying ${json.retried || 0} failed downloads.`);
  };

  const missingCount = extracted.filter((i) => !i.alreadyInLibrary).length;
  const activeJobs = (status?.downloads || []).filter(
    (j) => j.status === 'queued' || j.status === 'downloading' || j.status === 'indexing'
  );
  const recentJobs = (status?.downloads || []).slice(0, 10);

  return (
    <div className="space-y-4 min-w-0">
      {/* Tooling Warning if missing */}
      {status && (!status.tools.ytDlp || !status.tools.ffmpeg) && (
        <div className="flex items-start gap-2 px-3.5 py-2.5 rounded-xl bg-amber-500/10 border border-amber-500/30 text-xs text-amber-200">
          <AlertCircle className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" />
          <span>
            Missing system tool(s): {!status.tools.ytDlp ? 'yt-dlp ' : ''}{!status.tools.ffmpeg ? 'ffmpeg' : ''}.
          </span>
        </div>
      )}

      {/* 1. Proxy & Format Card */}
      <div className="rounded-2xl bg-zinc-900/85 border border-zinc-800/90 p-4 sm:p-5 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Globe className="w-4 h-4 text-emerald-400" />
            <h3 className="text-sm font-bold text-white">Local Proxy &amp; Format</h3>
          </div>
          <div className="flex items-center gap-1 bg-zinc-950 p-0.5 rounded-xl border border-zinc-800">
            <button
              type="button"
              onClick={() => setFormat('mp3')}
              className={`px-2.5 py-1 rounded-lg text-[11px] font-semibold cursor-pointer ${
                format === 'mp3' ? 'bg-emerald-500 text-zinc-950' : 'text-zinc-400 hover:text-white'
              }`}
            >
              MP3 320k
            </button>
            <button
              type="button"
              onClick={() => setFormat('m4a')}
              className={`px-2.5 py-1 rounded-lg text-[11px] font-semibold cursor-pointer ${
                format === 'm4a' ? 'bg-emerald-500 text-zinc-950' : 'text-zinc-400 hover:text-white'
              }`}
            >
              M4A AAC
            </button>
          </div>
        </div>

        <div className="flex flex-col sm:flex-row gap-2">
          <input
            value={proxyInput}
            onChange={(e) => setProxyInput(e.target.value)}
            placeholder="http://127.0.0.1:7897 or socks5://127.0.0.1:10808 (leave empty for direct)"
            className="flex-1 min-w-0 px-3.5 py-2 rounded-xl bg-zinc-950 border border-zinc-800 text-[16px] sm:text-xs font-mono text-white focus:outline-none focus:border-emerald-500"
          />
          <div className="flex gap-2 shrink-0">
            <button
              type="button"
              onClick={() => void fetchStatus()}
              className="inline-flex items-center gap-1 px-3 py-2 rounded-xl bg-zinc-800 hover:bg-zinc-700 text-xs font-semibold text-zinc-200 cursor-pointer"
            >
              <Zap className="w-3.5 h-3.5 text-amber-300" /> Auto-Detect
            </button>
            <button
              type="button"
              disabled={savingProxy}
              onClick={() => void handleSaveProxy()}
              className="px-3.5 py-2 rounded-xl bg-emerald-500 text-zinc-950 font-bold text-xs hover:bg-emerald-400 disabled:opacity-50 cursor-pointer"
            >
              {savingProxy ? 'Saving...' : 'Save'}
            </button>
          </div>
        </div>

        {(status?.detectedProxies.length || 0) > 0 && (
          <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
            <span className="text-zinc-500">Detected on PC:</span>
            {status!.detectedProxies.map((p) => (
              <button
                key={p.url}
                type="button"
                onClick={() => void handleSaveProxy(p.url)}
                className={`px-2.5 py-1 rounded-lg font-mono border cursor-pointer transition ${
                  proxyInput === p.url
                    ? 'bg-emerald-500/20 border-emerald-500/40 text-emerald-300'
                    : 'bg-zinc-950 border-zinc-800 text-zinc-300 hover:border-zinc-600'
                }`}
              >
                {p.label} ({p.port})
              </button>
            ))}
          </div>
        )}
      </div>

      {/* 2. Search & Pick Best Version */}
      <div className="rounded-2xl bg-zinc-900/85 border border-zinc-800/90 p-4 sm:p-5 space-y-3">
        <div className="flex items-center gap-2">
          <Search className="w-4 h-4 text-sky-400" />
          <h3 className="text-sm font-bold text-white">Search &amp; Download (No Telegram Login Needed)</h3>
        </div>
        <form onSubmit={(e) => void handleSearch(e)} className="flex gap-2">
          <input
            value={searchInput}
            onChange={(e) => setSearchInput(e.target.value)}
            placeholder="Type Artist - Song name or paste a YouTube / SoundCloud URL..."
            className="flex-1 min-w-0 px-3.5 py-2.5 rounded-xl bg-zinc-950 border border-zinc-800 text-[16px] sm:text-sm text-white focus:outline-none focus:border-emerald-500"
          />
          <button
            type="submit"
            disabled={searching || !searchInput.trim()}
            className="inline-flex items-center gap-1.5 px-4 py-2.5 rounded-xl bg-emerald-500 text-zinc-950 font-bold text-xs hover:bg-emerald-400 disabled:opacity-50 cursor-pointer shrink-0"
          >
            {searching ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Search className="w-3.5 h-3.5" />}
            <span>Search</span>
          </button>
        </form>

        {results.length > 0 && (
          <div className="space-y-2 pt-1">
            {results.map((item) => {
              const job = status?.downloads.find((d) => d.url === item.url);
              return (
                <div
                  key={item.id}
                  className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5 p-3 rounded-xl bg-zinc-950/75 border border-zinc-800/80"
                >
                  <div className="min-w-0 flex-1 space-y-0.5">
                    <div className="flex items-center gap-1.5 flex-wrap">
                      <span className="text-xs sm:text-sm font-semibold text-white truncate">
                        {item.title}
                      </span>
                      {item.isOfficialTopic && (
                        <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md bg-emerald-500/15 border border-emerald-500/30 text-[10px] font-bold text-emerald-300">
                          <Sparkles className="w-2.5 h-2.5" /> Official
                        </span>
                      )}
                    </div>
                    <div className="text-[11px] text-zinc-400 truncate">
                      {item.channel}
                      {item.durationSec > 0 ? ` • ${formatDuration(item.durationSec)}` : ''}
                    </div>
                  </div>
                  {job?.status === 'done' ? (
                    <span className="inline-flex items-center gap-1 px-3 py-1.5 rounded-xl bg-emerald-500/15 text-emerald-300 text-xs font-semibold shrink-0">
                      <CheckCircle2 className="w-3.5 h-3.5" /> Saved ✓
                    </span>
                  ) : job && (job.status === 'queued' || job.status === 'downloading' || job.status === 'indexing') ? (
                    <span className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-sky-500/20 text-sky-200 text-xs font-semibold shrink-0">
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                      {job.status === 'indexing' ? 'Indexing...' : `${job.percent}%`}
                    </span>
                  ) : (
                    <button
                      type="button"
                      onClick={() => void handleDownloadResult(item)}
                      className="inline-flex items-center justify-center gap-1.5 px-3.5 py-2 rounded-xl bg-emerald-500 text-zinc-950 font-bold text-xs hover:bg-emerald-400 active:scale-95 transition cursor-pointer shrink-0"
                    >
                      <Download className="w-3.5 h-3.5" /> Save ({format.toUpperCase()})
                    </button>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* 3. Extract & Bulk Download Panel */}
      <div className="rounded-2xl bg-zinc-900/85 border border-zinc-800/90 p-4 sm:p-5 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <ListMusic className="w-4 h-4 text-indigo-400" />
            <h3 className="text-sm font-bold text-white">Extract Song Names &amp; Bulk Download</h3>
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            <label className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-xl bg-zinc-950 border border-indigo-500/35 text-indigo-300 text-[11px] font-semibold hover:bg-indigo-500/10 cursor-pointer">
              <FileUp className="w-3.5 h-3.5" />
              Import Telegram / M3U / TXT
              <input
                type="file"
                accept=".json,.html,.htm,.m3u,.m3u8,.txt"
                onChange={(e) => void handleFileUpload(e)}
                className="hidden"
              />
            </label>
            <button
              type="button"
              onClick={() => void handleExportLibrary(false)}
              className="px-2.5 py-1.5 rounded-xl bg-zinc-800 hover:bg-zinc-700 text-[11px] font-semibold text-zinc-200 cursor-pointer"
            >
              Export My Library
            </button>
            <button
              type="button"
              onClick={() => void handleExportLibrary(true)}
              className="px-2.5 py-1.5 rounded-xl bg-amber-500/15 border border-amber-500/30 text-[11px] font-semibold text-amber-200 hover:bg-amber-500/25 cursor-pointer"
            >
              Find Low-Quality
            </button>
          </div>
        </div>

        <p className="text-[11px] text-zinc-400 leading-relaxed">
          In Telegram Desktop you can export a chat&apos;s metadata (<strong>⋮ → Export chat history</strong> → uncheck audio downloads for instant speed) and drop <code>result.json</code> or <code>messages.html</code> here — or just paste song names one per line.
        </p>

        <textarea
          value={rawListText}
          onChange={(e) => setRawListText(e.target.value)}
          rows={4}
          placeholder={'Artist 1 - Song 1\nArtist 2 - Song 2\n(or import a Telegram result.json / messages.html / .m3u file above)'}
          className="w-full px-3.5 py-2.5 rounded-xl bg-zinc-950 border border-zinc-800 text-[16px] sm:text-xs text-white focus:outline-none focus:border-indigo-500 resize-y"
        />

        <div className="flex flex-wrap items-center justify-between gap-2.5">
          <div className="flex items-center gap-3 flex-wrap">
            <button
              type="button"
              disabled={extracting || !rawListText.trim()}
              onClick={() => void runExtract(rawListText)}
              className="px-3.5 py-2 rounded-xl bg-zinc-800 hover:bg-zinc-700 text-xs font-semibold text-white disabled:opacity-50 cursor-pointer"
            >
              {extracting ? 'Checking...' : 'Check Against Library'}
            </button>
            <label className="inline-flex items-center gap-2 text-xs text-zinc-300 cursor-pointer">
              <input
                type="checkbox"
                checked={skipExisting}
                onChange={(e) => setSkipExisting(e.target.checked)}
                className="rounded accent-emerald-500"
              />
              <span>Skip already in library</span>
            </label>
          </div>

          <div className="flex items-center gap-2">
            {status?.bulkProgress.running ? (
              <button
                type="button"
                onClick={() => void handleStopBulk()}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-rose-500/20 border border-rose-500/35 text-rose-200 text-xs font-semibold cursor-pointer"
              >
                <Square className="w-3 h-3" /> Stop
              </button>
            ) : (
              <button
                type="button"
                disabled={!extracted.length && !rawListText.trim()}
                onClick={() => void handleStartBulk()}
                className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-emerald-500 text-zinc-950 font-bold text-xs hover:bg-emerald-400 disabled:opacity-40 cursor-pointer"
              >
                <CloudDownload className="w-3.5 h-3.5" />
                Bulk Download{extracted.length > 0 && skipExisting ? ` (${missingCount})` : ''}
              </button>
            )}
            {(status?.failedCount ?? 0) > 0 && (
              <button
                type="button"
                onClick={() => void handleRetryFailed()}
                className="inline-flex items-center gap-1 px-3 py-2 rounded-xl bg-amber-500/15 border border-amber-500/30 text-amber-200 text-xs font-semibold cursor-pointer"
              >
                <RotateCcw className="w-3.5 h-3.5" /> Retry Failed ({status!.failedCount})
              </button>
            )}
          </div>
        </div>

        {status?.bulkProgress.running && (
          <div className="rounded-xl bg-emerald-500/10 border border-emerald-500/25 p-3 space-y-1.5 text-xs">
            <div className="flex items-center justify-between gap-2 text-emerald-200">
              <span className="truncate">
                Downloading: <strong>{status.bulkProgress.currentTitle || '...'}</strong>
              </span>
              <span className="font-mono shrink-0">
                {status.bulkProgress.done + status.bulkProgress.failed}/{status.bulkProgress.total}
                {status.bulkProgress.skipped > 0 ? ` (${status.bulkProgress.skipped} skipped)` : ''}
              </span>
            </div>
            <div className="h-1.5 rounded-full bg-zinc-900 overflow-hidden">
              <div
                className="h-full bg-emerald-400 transition-all"
                style={{
                  width: `${
                    status.bulkProgress.total > 0
                      ? Math.round(((status.bulkProgress.done + status.bulkProgress.failed) / status.bulkProgress.total) * 100)
                      : 0
                  }%`
                }}
              />
            </div>
          </div>
        )}

        {extracted.length > 0 && (
          <div className="space-y-1.5 max-h-56 overflow-y-auto pr-0.5 pt-1">
            {extracted.map((item) => (
              <div
                key={item.query}
                className="flex items-center justify-between gap-2 px-3 py-2 rounded-xl bg-zinc-950/70 border border-zinc-800/70 text-xs"
              >
                <span className="text-zinc-200 truncate">{item.query}</span>
                {item.alreadyInLibrary ? (
                  <span className="px-2 py-0.5 rounded-md bg-emerald-500/15 text-emerald-300 text-[10px] font-semibold shrink-0">
                    In Library{item.existingQuality ? ` • ${item.existingQuality}` : ''}
                  </span>
                ) : (
                  <span className="px-2 py-0.5 rounded-md bg-zinc-800 text-zinc-400 text-[10px] font-semibold shrink-0">
                    {item.existingQuality ? `Upgrade (${item.existingQuality})` : 'Missing'}
                  </span>
                )}
              </div>
            ))}
          </div>
        )}
      </div>

      {/* 4. Active / Recent Downloads */}
      {(activeJobs.length > 0 || recentJobs.length > 0) && (
        <div className="rounded-2xl bg-zinc-900/75 border border-zinc-800/80 p-4 space-y-2">
          <div className="text-xs font-semibold text-zinc-300">
            Downloads ({activeJobs.length} active)
          </div>
          <div className="space-y-1.5 max-h-56 overflow-y-auto pr-0.5">
            {recentJobs.map((job) => (
              <div key={job.id} className="px-3 py-2 rounded-xl bg-zinc-950/70 border border-zinc-800/70 space-y-1 text-xs">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-zinc-100 truncate">
                    {job.artist ? `${job.artist} — ` : ''}{job.title}
                  </span>
                  <span
                    className={`text-[11px] font-semibold shrink-0 ${
                      job.status === 'done'
                        ? 'text-emerald-400'
                        : job.status === 'error'
                          ? 'text-rose-400'
                          : 'text-sky-300'
                    }`}
                  >
                    {job.status === 'done'
                      ? 'Saved ✓'
                      : job.status === 'error'
                        ? 'Failed'
                        : job.status === 'indexing'
                          ? 'Indexing...'
                          : `${job.percent}%`}
                  </span>
                </div>
                {(job.status === 'downloading' || job.status === 'indexing') && (
                  <div className="h-1 rounded-full bg-zinc-800 overflow-hidden">
                    <div
                      className="h-full bg-sky-400 transition-all"
                      style={{ width: `${job.status === 'indexing' ? 100 : job.percent}%` }}
                    />
                  </div>
                )}
                {job.status === 'error' && job.error && (
                  <div className="text-[10px] text-rose-300 truncate">{job.error}</div>
                )}
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
