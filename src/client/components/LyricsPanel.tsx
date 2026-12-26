import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Check, Edit3, Loader2, Music2, Search, Sparkles, X } from 'lucide-react';
import { loadLyricsCache, saveLyricsCache } from '../offlineDb';
import { apiFetch } from '../serverConnection';
import type { LyricsCandidate, Track, TrackLyricsPayload } from '../types';

interface SyncedLine {
  timeSec: number;
  text: string;
}

function parseLrc(lrc: string): SyncedLine[] {
  const lines: SyncedLine[] = [];
  const regex = /\[(\d{1,2}):(\d{2})(?:\.(\d{1,3}))?\]\s*(.*)/;
  for (const raw of lrc.split(/\r?\n/)) {
    const match = raw.match(regex);
    if (!match) continue;
    const min = Number(match[1]);
    const sec = Number(match[2]);
    const frac = match[3] ? Number(match[3].padEnd(3, '0')) / 1000 : 0;
    const text = match[4].trim();
    if (!text) continue;
    lines.push({ timeSec: min * 60 + sec + frac, text });
  }
  return lines.sort((a, b) => a.timeSec - b.timeSec);
}

function formatDuration(sec: number | null): string {
  if (!sec || sec <= 0) return '';
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${m}:${String(s).padStart(2, '0')}`;
}

export function LyricsPanel({
  track,
  currentTime,
  onSeek,
  onNotify
}: {
  track: Track;
  currentTime: number;
  onSeek: (sec: number) => void;
  onNotify: (kind: 'success' | 'error' | 'info', text: string) => void;
}) {
  const [lyrics, setLyrics] = useState<TrackLyricsPayload | null>(null);
  const [loading, setLoading] = useState(true);
  const [mode, setMode] = useState<'view' | 'search' | 'edit'>('view');

  // Search state
  const [searchQuery, setSearchQuery] = useState('');
  const [searching, setSearching] = useState(false);
  const [results, setResults] = useState<LyricsCandidate[]>([]);
  const [searchDone, setSearchDone] = useState(false);

  // Manual edit state
  const [draftLyrics, setDraftLyrics] = useState('');
  const [saving, setSaving] = useState(false);
  const [offsetMs, setOffsetMs] = useState(0);

  const saveVersion = useRef(0);
  const activeLineRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    let cancelled = false;
    const controller = new AbortController();
    const version = saveVersion.current;
    setLoading(true);
    setLyrics(null);
    setDraftLyrics('');
    setOffsetMs(0);
    setMode('view');
    setResults([]);
    setSearchDone(false);
    setSearchQuery(
      track.artist_name && track.artist_name !== 'Unknown Artist'
        ? `${track.artist_name} ${track.title}`
        : track.title
    );

    const show = (data: TrackLyricsPayload) => {
      if (cancelled || saveVersion.current !== version) return;
      setLyrics(data);
      setOffsetMs(data.offsetMs || 0);
      setDraftLyrics(data.syncedLyrics || data.plainLyrics || '');
      setLoading(false);
    };

    void (async () => {
      try {
        const cached = await loadLyricsCache(track.id).catch(() => undefined);
        if (cached) show(cached);
        if (cancelled || !navigator.onLine) return;
        const timeout = setTimeout(() => controller.abort(), 6500);
        try {
          const res = await apiFetch(`/api/tracks/${track.id}/lyrics?auto=1`, { signal: controller.signal });
          if (!res.ok) return;
          const data = await res.json() as TrackLyricsPayload;
          if (saveVersion.current !== version) return;
          if (data.plainLyrics || data.syncedLyrics || !cached || data.source === 'manual') {
            show(data);
            await saveLyricsCache(data);
          }
        } finally {
          clearTimeout(timeout);
        }
      } catch {
        // The next open can retry a failed lookup.
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();

    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [track.id, track.artist_name, track.title]);

  const syncedLines = useMemo(() => {
    if (!lyrics?.syncedLyrics) return [];
    return parseLrc(lyrics.syncedLyrics);
  }, [lyrics?.syncedLyrics]);

  const activeLineIndex = useMemo(() => {
    if (!syncedLines.length) return -1;
    const adjustedTime = currentTime + offsetMs / 1000;
    let idx = -1;
    for (let i = 0; i < syncedLines.length; i++) {
      if (adjustedTime + 0.2 >= syncedLines[i].timeSec) {
        idx = i;
      } else {
        break;
      }
    }
    return idx;
  }, [syncedLines, currentTime, offsetMs]);

  const handleAdjustOffset = async (deltaMs: number | 'reset') => {
    const next = deltaMs === 'reset' ? 0 : Math.max(-30000, Math.min(30000, offsetMs + deltaMs));
    setOffsetMs(next);
    if (lyrics) {
      const updated: TrackLyricsPayload = { ...lyrics, offsetMs: next };
      setLyrics(updated);
      void saveLyricsCache(updated).catch(() => {});
    }
    if (!navigator.onLine) return;
    try {
      await apiFetch(`/api/tracks/${track.id}/lyrics/offset`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ offsetMs: next })
      });
    } catch {
      // Offline cache still keeps the offset locally
    }
  };

  useEffect(() => {
    if (mode === 'view' && activeLineIndex >= 0 && activeLineRef.current) {
      activeLineRef.current.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
  }, [activeLineIndex, mode]);

  const handleSearch = async (e?: React.FormEvent) => {
    e?.preventDefault();
    const q = searchQuery.trim();
    if (!q) return;
    setSearching(true);
    setSearchDone(false);
    try {
      const res = await apiFetch(`/api/lyrics/search?q=${encodeURIComponent(q)}`);
      if (res.ok) {
        const json = (await res.json()) as { results: LyricsCandidate[] };
        setResults(json.results || []);
      }
    } catch {
      onNotify('error', 'Lyrics search requires internet connection.');
    } finally {
      setSearching(false);
      setSearchDone(true);
    }
  };

  const handleApplyCandidate = async (cand: LyricsCandidate) => {
    saveVersion.current++;
    setSaving(true);
    try {
      const res = await apiFetch(`/api/tracks/${track.id}/lyrics`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          plainLyrics: cand.plainLyrics,
          syncedLyrics: cand.syncedLyrics,
          source: 'lrclib'
        })
      });
      if (!res.ok) throw new Error('Lyrics save failed');
      const next: TrackLyricsPayload = {
        trackId: track.id,
        plainLyrics: cand.plainLyrics,
        syncedLyrics: cand.syncedLyrics,
        source: 'lrclib'
      };
      await saveLyricsCache(next);
      setLyrics(next);
      setDraftLyrics(cand.syncedLyrics || cand.plainLyrics || '');
      setMode('view');
      onNotify('success', `Saved lyrics for "${track.title}"`);
    } catch {
      onNotify('error', 'Could not save lyrics.');
    } finally {
      setSaving(false);
    }
  };

  const handleSaveManual = async (e: React.FormEvent) => {
    e.preventDefault();
    saveVersion.current++;
    setSaving(true);
    const trimmed = draftLyrics.trim();
    const looksSynced = /\[\d{1,2}:\d{2}/.test(trimmed);
    try {
      const res = await apiFetch(`/api/tracks/${track.id}/lyrics`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          plainLyrics: looksSynced ? null : trimmed || null,
          syncedLyrics: looksSynced ? trimmed || null : null,
          source: 'manual'
        })
      });
      if (!res.ok) throw new Error('Lyrics save failed');
      const next: TrackLyricsPayload = {
        trackId: track.id,
        plainLyrics: looksSynced ? null : trimmed || null,
        syncedLyrics: looksSynced ? trimmed || null : null,
        source: 'manual'
      };
      await saveLyricsCache(next);
      setLyrics(next);
      setMode('view');
      onNotify('success', 'Saved custom lyrics');
    } catch {
      onNotify('error', 'Could not save lyrics.');
    } finally {
      setSaving(false);
    }
  };

  const hasLyrics = Boolean(lyrics?.syncedLyrics || lyrics?.plainLyrics);

  return (
    <div className="flex-1 flex flex-col min-h-0 min-w-0 w-full max-w-md mx-auto">
      {/* Compact Track Header + Mode Actions */}
      <div className="flex items-center justify-between gap-2 pb-3 border-b border-white/10 shrink-0 min-w-0">
        <div className="min-w-0 flex-1">
          <div className="text-sm font-bold text-white truncate">{track.title}</div>
          <div className="text-xs text-zinc-400 truncate">{track.artist_name}</div>
        </div>
        <div className="flex items-center gap-1.5 shrink-0">
          <button
            type="button"
            onClick={() => {
              const nextMode = mode === 'search' ? 'view' : 'search';
              setMode(nextMode);
              if (nextMode === 'search' && !results.length) {
                void handleSearch();
              }
            }}
            className={`inline-flex items-center gap-1 px-2.5 py-1.5 rounded-xl text-xs font-semibold transition cursor-pointer ${
              mode === 'search'
                ? 'bg-emerald-500 text-zinc-950'
                : 'bg-zinc-900 border border-zinc-800 text-zinc-300 hover:text-white'
            }`}
          >
            <Search className="w-3.5 h-3.5" />
            Find
          </button>
          <button
            type="button"
            onClick={() => setMode(mode === 'edit' ? 'view' : 'edit')}
            className={`p-1.5 rounded-xl transition cursor-pointer ${
              mode === 'edit'
                ? 'bg-indigo-500 text-white'
                : 'bg-zinc-900 border border-zinc-800 text-zinc-400 hover:text-white'
            }`}
            title="Edit or paste lyrics"
          >
            <Edit3 className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>

      {/* Mode 1: Search Online Lyrics */}
      {mode === 'search' && (
        <div className="flex-1 flex flex-col min-h-0 pt-3 space-y-3">
          <form onSubmit={(e) => void handleSearch(e)} className="flex gap-2 shrink-0">
            <input
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Song title or artist..."
              className="flex-1 min-w-0 px-3.5 py-2 rounded-xl bg-zinc-900 border border-zinc-800 focus:border-emerald-500 focus:outline-none text-[16px] sm:text-sm text-white"
            />
            <button
              type="submit"
              disabled={searching}
              className="px-4 py-2 rounded-xl bg-emerald-500 text-zinc-950 text-xs font-bold hover:bg-emerald-400 disabled:opacity-50 transition cursor-pointer shrink-0"
            >
              {searching ? <Loader2 className="w-4 h-4 animate-spin" /> : 'Search'}
            </button>
          </form>

          <div className="flex-1 overflow-y-auto space-y-2 pr-0.5">
            {searching && (
              <div className="py-10 text-center text-xs text-zinc-400 flex flex-col items-center gap-2">
                <Loader2 className="w-5 h-5 animate-spin text-emerald-400" />
                Searching lyrics database...
              </div>
            )}

            {!searching && searchDone && !results.length && (
              <div className="py-8 text-center space-y-2">
                <p className="text-sm font-semibold text-zinc-300">No matches found</p>
                <p className="text-xs text-zinc-500">
                  Try simplifying the query or paste lyrics manually using the edit button.
                </p>
              </div>
            )}

            {!searching &&
              results.map((cand) => (
                <div
                  key={cand.id}
                  className="p-3 rounded-2xl bg-zinc-900/90 border border-zinc-800 space-y-2"
                >
                  <div className="flex items-start justify-between gap-2 min-w-0">
                    <div className="min-w-0 flex-1">
                      <div className="text-sm font-bold text-white truncate">{cand.trackName}</div>
                      <div className="text-xs text-zinc-400 truncate">
                        {cand.artistName}
                        {cand.albumName ? ` • ${cand.albumName}` : ''}
                        {cand.duration ? ` • ${formatDuration(cand.duration)}` : ''}
                      </div>
                    </div>
                    <span
                      className={`px-2 py-0.5 rounded-md text-[10px] font-bold shrink-0 ${
                        cand.syncedLyrics
                          ? 'bg-emerald-500/20 text-emerald-300'
                          : 'bg-zinc-800 text-zinc-400'
                      }`}
                    >
                      {cand.syncedLyrics ? 'Synced' : 'Plain'}
                    </span>
                  </div>
                  <p className="text-[11px] text-zinc-500 line-clamp-2 whitespace-pre-line">
                    {(cand.plainLyrics || cand.syncedLyrics || '').replace(/\[\d+:\d+(?:\.\d+)?\]\s*/g, '')}
                  </p>
                  <button
                    type="button"
                    disabled={saving}
                    onClick={() => void handleApplyCandidate(cand)}
                    className="w-full py-2 rounded-xl bg-emerald-500/15 border border-emerald-500/35 text-emerald-300 text-xs font-semibold hover:bg-emerald-500/25 transition cursor-pointer"
                  >
                    Use These Lyrics
                  </button>
                </div>
              ))}
          </div>
        </div>
      )}

      {/* Mode 2: Manual Paste / Edit */}
      {mode === 'edit' && (
        <form onSubmit={(e) => void handleSaveManual(e)} className="flex-1 flex flex-col min-h-0 pt-3 space-y-3">
          <textarea
            value={draftLyrics}
            onChange={(e) => setDraftLyrics(e.target.value)}
            placeholder="Paste plain lyrics or [mm:ss.xx] synced LRC lyrics here..."
            className="flex-1 w-full p-3.5 rounded-2xl bg-zinc-900 border border-zinc-800 focus:border-emerald-500 focus:outline-none text-[16px] sm:text-sm text-zinc-100 resize-none leading-relaxed"
          />
          <div className="flex gap-2 shrink-0">
            <button
              type="button"
              onClick={() => setMode('view')}
              className="flex-1 py-2.5 rounded-xl bg-zinc-800 text-zinc-300 text-xs font-semibold cursor-pointer"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={saving}
              className="flex-1 py-2.5 rounded-xl bg-emerald-500 text-zinc-950 text-xs font-bold inline-flex items-center justify-center gap-1.5 hover:bg-emerald-400 transition cursor-pointer"
            >
              <Check className="w-4 h-4" />
              {saving ? 'Saving...' : 'Save Lyrics'}
            </button>
          </div>
        </form>
      )}

      {/* Mode 3: Live Lyrics Reader */}
      {mode === 'view' && (
        <div className="flex-1 overflow-y-auto py-5 no-scrollbar min-h-0">
          {loading ? (
            <div className="h-full flex flex-col items-center justify-center gap-2 text-zinc-400 text-xs">
              <Loader2 className="w-5 h-5 animate-spin text-emerald-400" />
              Looking up lyrics...
            </div>
          ) : !hasLyrics ? (
            <div className="h-full flex flex-col items-center justify-center text-center px-4 space-y-3">
              <div className="w-12 h-12 rounded-2xl bg-zinc-900 border border-zinc-800 flex items-center justify-center">
                <Music2 className="w-6 h-6 text-zinc-500" />
              </div>
              <div>
                <p className="text-sm font-bold text-white">No lyrics found automatically</p>
                <p className="text-xs text-zinc-400 mt-1">
                  Search with a custom title/artist or paste lyrics manually.
                </p>
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => {
                    setMode('search');
                    void handleSearch();
                  }}
                  className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-emerald-500 text-zinc-950 text-xs font-bold cursor-pointer"
                >
                  <Search className="w-3.5 h-3.5" /> Search Lyrics
                </button>
                <button
                  type="button"
                  onClick={() => setMode('edit')}
                  className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-zinc-800 text-zinc-200 text-xs font-semibold cursor-pointer"
                >
                  <Edit3 className="w-3.5 h-3.5" /> Paste
                </button>
              </div>
            </div>
          ) : syncedLines.length > 0 ? (
            <div className="space-y-4 pb-16">
              {/* Compact Lyrics Sync Offset Nudge Bar */}
              <div className="flex items-center justify-between gap-2 px-3 py-1.5 rounded-xl bg-zinc-900/80 border border-zinc-800/80 text-[11px]">
                <span className="text-zinc-400">Sync offset</span>
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    aria-label="Delay lyrics by 0.5 seconds"
                    onClick={() => void handleAdjustOffset(-500)}
                    className="px-2 py-0.5 rounded-lg bg-zinc-800 text-zinc-200 hover:bg-zinc-700 font-semibold cursor-pointer"
                  >
                    -0.5s
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleAdjustOffset('reset')}
                    className={`px-2 py-0.5 rounded-lg font-mono font-semibold tabular-nums cursor-pointer ${
                      offsetMs !== 0 ? 'bg-emerald-500/20 text-emerald-300' : 'text-zinc-400'
                    }`}
                    title="Tap to reset offset to 0.0s"
                  >
                    {offsetMs >= 0 ? '+' : ''}
                    {(offsetMs / 1000).toFixed(1)}s
                  </button>
                  <button
                    type="button"
                    aria-label="Advance lyrics by 0.5 seconds"
                    onClick={() => void handleAdjustOffset(500)}
                    className="px-2 py-0.5 rounded-lg bg-zinc-800 text-zinc-200 hover:bg-zinc-700 font-semibold cursor-pointer"
                  >
                    +0.5s
                  </button>
                </div>
              </div>
              {syncedLines.map((line, idx) => {
                const isActive = idx === activeLineIndex;
                const isPast = idx < activeLineIndex;
                return (
                  <button
                    key={`${line.timeSec}-${idx}`}
                    ref={isActive ? activeLineRef : null}
                    type="button"
                    onClick={() => onSeek(Math.max(0, line.timeSec - offsetMs / 1000))}
                    className={`block w-full text-left transition-all duration-300 cursor-pointer leading-snug ${
                      isActive
                        ? 'text-xl sm:text-2xl font-extrabold text-white scale-[1.01] origin-left'
                        : isPast
                          ? 'text-base sm:text-lg font-semibold text-zinc-500 hover:text-zinc-300'
                          : 'text-base sm:text-lg font-semibold text-zinc-400/80 hover:text-zinc-200'
                    }`}
                  >
                    {line.text}
                  </button>
                );
              })}
              <div className="pt-4 flex items-center gap-1.5 text-[11px] text-zinc-500">
                <Sparkles className="w-3 h-3 text-emerald-400" />
                Tap any line to jump • Synced lyrics
              </div>
            </div>
          ) : (
            <div className="whitespace-pre-line text-base sm:text-lg font-medium text-zinc-200 leading-relaxed pb-12">
              {lyrics?.plainLyrics}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
