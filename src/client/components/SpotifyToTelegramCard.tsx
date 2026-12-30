import React, { useMemo, useState } from 'react';
import {
  Check,
  CheckCircle2,
  Copy,
  Disc3,
  ExternalLink,
  FileUp,
  ListMusic,
  Loader2,
  RefreshCw,
  Send,
  Sparkles
} from 'lucide-react';
import { apiFetch } from '../serverConnection';

interface AnnotatedSpotifyTrack {
  title: string;
  artist: string;
  query: string;
  spotifyUrl: string | null;
  durationSec: number;
  alreadyInLibrary: boolean;
  trackId: number | null;
  existingQuality: string | null;
}

interface SpotifyPlaylistPayload {
  playlistName: string;
  source: 'url' | 'csv';
  total: number;
  inLibraryCount: number;
  missingCount: number;
  tracks: AnnotatedSpotifyTrack[];
}

const SAVED_SPOTIFY_KEY = 'pulsewrap_last_spotify_extract';
const BATCH_QUEUE_KEY = 'pulsewrap_tg_batch_queue';

async function copyToClipboard(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand('copy');
      ta.remove();
      return ok;
    } catch {
      return false;
    }
  }
}

export function SpotifyToTelegramCard({
  onLibraryChanged,
  onSendToTelegramQueue,
  onNotify
}: {
  onLibraryChanged: () => void;
  onSendToTelegramQueue?: (items: string[]) => void;
  onNotify: (kind: 'success' | 'error' | 'info', text: string) => void;
}) {
  const [urlInput, setUrlInput] = useState('');
  const [loading, setLoading] = useState(false);
  const [syncingPlaylist, setSyncingPlaylist] = useState(false);
  const [copyMode, setCopyMode] = useState<'query' | 'url'>('query');
  const [nextCursor, setNextCursor] = useState(0);
  const [lastCopied, setLastCopied] = useState<string | null>(null);
  const [showOnlyMissing, setShowOnlyMissing] = useState(false);

  const [playlist, setPlaylist] = useState<SpotifyPlaylistPayload | null>(() => {
    try {
      const raw = localStorage.getItem(SAVED_SPOTIFY_KEY);
      if (!raw) return null;
      return JSON.parse(raw) as SpotifyPlaylistPayload;
    } catch {
      return null;
    }
  });

  const persistPlaylist = (next: SpotifyPlaylistPayload | null) => {
    setPlaylist(next);
    setNextCursor(0);
    setLastCopied(null);
    try {
      if (next) localStorage.setItem(SAVED_SPOTIFY_KEY, JSON.stringify(next));
      else localStorage.removeItem(SAVED_SPOTIFY_KEY);
    } catch {
      // ignore storage errors
    }
  };

  const handleFetchUrl = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!urlInput.trim()) return;
    setLoading(true);
    try {
      const res = await apiFetch('/api/spotify/extract', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: urlInput.trim() })
      });
      const json = (await res.json()) as SpotifyPlaylistPayload & { ok?: boolean; error?: string };
      if (!res.ok || !json.ok) {
        onNotify('error', json.error || 'Could not load Spotify playlist.');
        return;
      }
      persistPlaylist({
        playlistName: json.playlistName,
        source: json.source,
        total: json.total,
        inLibraryCount: json.inLibraryCount,
        missingCount: json.missingCount,
        tracks: json.tracks
      });
      onNotify(
        'success',
        `Loaded "${json.playlistName}" (${json.missingCount} missing, ${json.inLibraryCount} already in library)!`
      );
    } catch {
      onNotify('error', 'Failed fetching Spotify playlist.');
    } finally {
      setLoading(false);
    }
  };

  const handleCsvUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setLoading(true);
    try {
      const csv = await file.text();
      const res = await apiFetch('/api/spotify/extract', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ csv, filename: file.name })
      });
      const json = (await res.json()) as SpotifyPlaylistPayload & { ok?: boolean; error?: string };
      if (!res.ok || !json.ok) {
        onNotify('error', json.error || 'Could not parse Exportify CSV.');
        return;
      }
      persistPlaylist({
        playlistName: json.playlistName,
        source: json.source,
        total: json.total,
        inLibraryCount: json.inLibraryCount,
        missingCount: json.missingCount,
        tracks: json.tracks
      });
      onNotify(
        'success',
        `Imported "${json.playlistName}" (${json.missingCount} missing, ${json.inLibraryCount} already in library)!`
      );
    } catch {
      onNotify('error', 'Could not read CSV file.');
    } finally {
      setLoading(false);
      e.target.value = '';
    }
  };

  const missingTracks = useMemo(
    () => (playlist?.tracks || []).filter((t) => !t.alreadyInLibrary),
    [playlist?.tracks]
  );

  const formatTrackForBot = (t: AnnotatedSpotifyTrack): string => {
    if (copyMode === 'url' && t.spotifyUrl) return t.spotifyUrl;
    return t.query;
  };

  const handleCopyNext = async () => {
    if (!missingTracks.length) return;
    const idx = nextCursor % missingTracks.length;
    const target = missingTracks[idx];
    const value = formatTrackForBot(target);
    const ok = await copyToClipboard(value);
    if (!ok) {
      onNotify('error', 'Clipboard blocked by browser.');
      return;
    }
    setLastCopied(`${idx + 1}/${missingTracks.length}: ${target.query}`);
    setNextCursor((idx + 1) % missingTracks.length);
    onNotify('success', `Copied (${idx + 1}/${missingTracks.length}): ${target.query}`);
  };

  const handleCopyAllMissing = async () => {
    if (!missingTracks.length) return;
    const text = missingTracks.map(formatTrackForBot).join('\n');
    const ok = await copyToClipboard(text);
    if (!ok) {
      onNotify('error', 'Clipboard blocked by browser.');
      return;
    }
    onNotify('success', `Copied all ${missingTracks.length} missing tracks!`);
  };

  const handleCopySingle = async (t: AnnotatedSpotifyTrack) => {
    const ok = await copyToClipboard(formatTrackForBot(t));
    if (ok) {
      setLastCopied(t.query);
      onNotify('success', `Copied: ${t.query}`);
    }
  };

  const handlePushToMtprotoQueue = () => {
    if (!missingTracks.length) return;
    const items = missingTracks.map(formatTrackForBot);
    try {
      const existing = JSON.parse(localStorage.getItem(BATCH_QUEUE_KEY) || '[]');
      const merged = Array.isArray(existing) ? [...existing, ...items] : items;
      localStorage.setItem(BATCH_QUEUE_KEY, JSON.stringify(merged));
    } catch {
      // ignore
    }
    onSendToTelegramQueue?.(items);
    onNotify('success', `Queued ${items.length} missing tracks in Telegram MTProto Batch Queue!`);
  };

  const handleSyncPlaylist = async () => {
    if (!playlist) return;
    setSyncingPlaylist(true);
    try {
      const res = await apiFetch('/api/spotify/sync-playlist', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: playlist.playlistName,
          tracks: playlist.tracks.map((t) => ({
            title: t.title,
            artist: t.artist,
            query: t.query
          }))
        })
      });
      const json = (await res.json()) as {
        ok?: boolean;
        name?: string;
        matched?: number;
        total?: number;
        missing?: number;
        error?: string;
      };
      if (!res.ok || !json.ok) {
        onNotify('error', json.error || 'Could not sync playlist.');
        return;
      }
      // Refresh inLibrary badges against current SQLite library
      const recheck = await apiFetch('/api/spotify/extract', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          csv:
            'Track Name,Artist Name(s),Track URI\n' +
            playlist.tracks
              .map(
                (t) =>
                  `"${t.title.replace(/"/g, '""')}","${t.artist.replace(/"/g, '""')}","${t.spotifyUrl || ''}"`
              )
              .join('\n'),
          filename: `${playlist.playlistName}.csv`
        })
      });
      if (recheck.ok) {
        const updated = (await recheck.json()) as SpotifyPlaylistPayload & { ok?: boolean };
        if (updated.ok) {
          persistPlaylist({
            playlistName: playlist.playlistName,
            source: playlist.source,
            total: updated.total,
            inLibraryCount: updated.inLibraryCount,
            missingCount: updated.missingCount,
            tracks: updated.tracks
          });
        }
      }
      onLibraryChanged();
      onNotify(
        'success',
        `Synced playlist "${json.name}" (${json.matched}/${json.total} songs matched in PulseWrap)!`
      );
    } catch {
      onNotify('error', 'Failed syncing playlist.');
    } finally {
      setSyncingPlaylist(false);
    }
  };

  const visibleTracks = useMemo(
    () => (showOnlyMissing ? missingTracks : playlist?.tracks || []),
    [missingTracks, playlist?.tracks, showOnlyMissing]
  );

  const hasUrls = useMemo(
    () => Boolean(playlist?.tracks.some((t) => Boolean(t.spotifyUrl))),
    [playlist?.tracks]
  );

  return (
    <div className="space-y-4 min-w-0">
      {/* Input Card */}
      <div className="rounded-2xl bg-zinc-900/85 border border-zinc-800/90 p-4 sm:p-5 space-y-3.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="w-9 h-9 rounded-xl bg-emerald-500/15 border border-emerald-500/30 flex items-center justify-center shrink-0">
              <Disc3 className="w-4 h-4 text-emerald-400" />
            </div>
            <div className="min-w-0">
              <h3 className="text-sm sm:text-base font-bold text-white truncate">
                Spotify Playlist → Telegram Bot
              </h3>
              <p className="text-[11px] text-zinc-400 truncate">
                Extract Artist + Song names &amp; Spotify links → grab FLAC/320k in Telegram → auto-build playlist
              </p>
            </div>
          </div>

          <label className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-zinc-950 border border-emerald-500/35 text-emerald-300 text-xs font-semibold hover:bg-emerald-500/10 cursor-pointer shrink-0">
            <FileUp className="w-3.5 h-3.5" />
            <span>Import Exportify CSV</span>
            <input
              type="file"
              accept=".csv,text/csv"
              disabled={loading}
              onChange={(e) => void handleCsvUpload(e)}
              className="hidden"
            />
          </label>
        </div>

        <form onSubmit={(e) => void handleFetchUrl(e)} className="flex gap-2">
          <input
            value={urlInput}
            onChange={(e) => setUrlInput(e.target.value)}
            placeholder="Paste public Spotify playlist or album URL (https://open.spotify.com/playlist/...)"
            className="flex-1 min-w-0 px-3.5 py-2.5 rounded-xl bg-zinc-950 border border-zinc-800 text-[16px] sm:text-sm text-white focus:outline-none focus:border-emerald-500"
          />
          <button
            type="submit"
            disabled={loading || !urlInput.trim()}
            className="inline-flex items-center gap-1.5 px-4 py-2.5 rounded-xl bg-emerald-500 text-zinc-950 font-bold text-xs hover:bg-emerald-400 disabled:opacity-50 cursor-pointer shrink-0"
          >
            {loading ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Sparkles className="w-3.5 h-3.5" />}
            <span>Extract</span>
          </button>
        </form>

        <p className="text-[11px] text-zinc-400 leading-relaxed">
          Public playlist URLs load up to 100 tracks directly. For <strong>private playlists, Liked Songs, or 100+ songs</strong>, export a CSV from{' '}
          <a
            href="https://exportify.net"
            target="_blank"
            rel="noreferrer"
            className="text-emerald-400 hover:underline inline-flex items-center gap-0.5"
          >
            exportify.net <ExternalLink className="w-3 h-3" />
          </a>{' '}
          and tap <strong>Import Exportify CSV</strong>.
        </p>
      </div>

      {/* Extracted Tracks + Fast Telegram Handoff */}
      {playlist && (
        <div className="rounded-2xl bg-zinc-900/85 border border-zinc-800/90 p-4 sm:p-5 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2.5">
            <div className="min-w-0">
              <div className="text-sm sm:text-base font-bold text-white truncate">
                {playlist.playlistName}
              </div>
              <div className="text-xs text-zinc-400 flex items-center gap-2 flex-wrap mt-0.5">
                <span>{playlist.total} tracks</span>
                <span className="text-emerald-400 font-semibold">• {playlist.inLibraryCount} already in library</span>
                <span className="text-amber-300 font-semibold">• {playlist.missingCount} to get in Telegram</span>
              </div>
            </div>

            {hasUrls && (
              <div className="flex items-center gap-1 bg-zinc-950 p-0.5 rounded-xl border border-zinc-800">
                <button
                  type="button"
                  onClick={() => setCopyMode('query')}
                  className={`px-2.5 py-1 rounded-lg text-[11px] font-semibold cursor-pointer ${
                    copyMode === 'query' ? 'bg-zinc-800 text-white' : 'text-zinc-400 hover:text-white'
                  }`}
                >
                  Artist - Song
                </button>
                <button
                  type="button"
                  onClick={() => setCopyMode('url')}
                  className={`px-2.5 py-1 rounded-lg text-[11px] font-semibold cursor-pointer ${
                    copyMode === 'url' ? 'bg-emerald-500 text-zinc-950' : 'text-zinc-400 hover:text-white'
                  }`}
                >
                  Spotify Links
                </button>
              </div>
            )}
          </div>

          {/* Primary Action Buttons */}
          <div className="flex flex-wrap items-center gap-2">
            {missingTracks.length > 0 && (
              <>
                <button
                  type="button"
                  onClick={() => void handleCopyNext()}
                  className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-emerald-500 text-zinc-950 font-bold text-xs hover:bg-emerald-400 active:scale-95 transition cursor-pointer"
                >
                  <Copy className="w-3.5 h-3.5" />
                  Copy Next Missing ({(nextCursor % missingTracks.length) + 1}/{missingTracks.length})
                </button>

                <button
                  type="button"
                  onClick={() => void handleCopyAllMissing()}
                  className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-zinc-800 hover:bg-zinc-700 text-white font-semibold text-xs cursor-pointer"
                >
                  <Copy className="w-3.5 h-3.5" />
                  Copy All Missing ({missingTracks.length})
                </button>

                <button
                  type="button"
                  onClick={handlePushToMtprotoQueue}
                  className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl bg-sky-500/15 border border-sky-500/30 text-sky-300 hover:bg-sky-500/25 font-semibold text-xs cursor-pointer"
                >
                  <Send className="w-3.5 h-3.5" />
                  Send to MTProto Queue
                </button>
              </>
            )}

            <button
              type="button"
              disabled={syncingPlaylist}
              onClick={() => void handleSyncPlaylist()}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-indigo-500/20 border border-indigo-500/35 text-indigo-200 hover:bg-indigo-500/30 font-semibold text-xs cursor-pointer"
            >
              {syncingPlaylist ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
              ) : (
                <ListMusic className="w-3.5 h-3.5" />
              )}
              <span>Create / Re-Sync PulseWrap Playlist</span>
            </button>
          </div>

          {lastCopied && (
            <div className="flex items-center gap-2 px-3 py-2 rounded-xl bg-emerald-500/10 border border-emerald-500/25 text-xs text-emerald-200">
              <Check className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
              <span className="truncate">
                Copied to clipboard — paste into your Telegram bot: <strong>{lastCopied}</strong>
              </span>
            </div>
          )}

          <div className="rounded-xl bg-zinc-950/70 border border-zinc-800/80 p-3 text-[11px] text-zinc-400 leading-relaxed">
            <strong className="text-zinc-200">Fast workflow:</strong> Switch to <strong>Spotify Links</strong> (bots like <code>@Ahangify</code> match exact track links with zero wrong remixes!), tap <strong>Copy Next Missing</strong> → paste into your Telegram bot → forward to your music channel → export into <code>~/Music/TelegramExport</code> → tap <strong>Create / Re-Sync PulseWrap Playlist</strong>!
          </div>

          {/* Filter + Track List */}
          <div className="flex items-center justify-between gap-2 text-xs">
            <label className="inline-flex items-center gap-2 text-zinc-300 cursor-pointer">
              <input
                type="checkbox"
                checked={showOnlyMissing}
                onChange={(e) => setShowOnlyMissing(e.target.checked)}
                className="rounded accent-emerald-500"
              />
              <span>Show missing only ({missingTracks.length})</span>
            </label>
            <button
              type="button"
              onClick={() => void handleSyncPlaylist()}
              className="inline-flex items-center gap-1 text-[11px] text-zinc-400 hover:text-white cursor-pointer"
            >
              <RefreshCw className="w-3 h-3" /> Recheck Library
            </button>
          </div>

          <div className="space-y-1.5 max-h-96 overflow-y-auto pr-0.5">
            {visibleTracks.map((t, idx) => (
              <div
                key={`${t.query}-${idx}`}
                className="flex items-center justify-between gap-2 px-3 py-2 rounded-xl bg-zinc-950/70 border border-zinc-800/70 text-xs min-w-0"
              >
                <div className="min-w-0 flex-1">
                  <div className="text-zinc-100 font-medium truncate">{t.title}</div>
                  <div className="text-[11px] text-zinc-500 truncate">{t.artist}</div>
                </div>
                <div className="flex items-center gap-1.5 shrink-0">
                  {t.alreadyInLibrary ? (
                    <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-emerald-500/15 text-emerald-300 text-[10px] font-semibold">
                      <CheckCircle2 className="w-3 h-3" />
                      {t.existingQuality || 'In Library'}
                    </span>
                  ) : (
                    <button
                      type="button"
                      onClick={() => void handleCopySingle(t)}
                      className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-zinc-800 hover:bg-zinc-700 text-zinc-200 text-[11px] font-semibold cursor-pointer"
                    >
                      <Copy className="w-3 h-3" /> Copy
                    </button>
                  )}
                </div>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
