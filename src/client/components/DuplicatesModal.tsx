import React, { useState } from 'react';
import { Check, CheckCircle2, Copy, Loader2, Play, Sparkles, Trash2, X } from 'lucide-react';
import type { DuplicateGroup } from '../types';
import { CoverArt } from './CoverArt';

function formatBytes(bytes: number): string {
  if (!bytes) return '0 MB';
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatTime(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0) return '0:00';
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${m}:${String(s).padStart(2, '0')}`;
}

export function DuplicatesModal({
  groups,
  onClose,
  onPlayTrack,
  onResolve
}: {
  groups: DuplicateGroup[];
  onClose: () => void;
  onPlayTrack: (trackId: number) => void;
  onResolve: (keepTrackId: number, deleteTrackIds: number[], title: string) => Promise<void>;
}) {
  const [resolvingKey, setResolvingKey] = useState<string | null>(null);

  const handleKeep = async (group: DuplicateGroup, keepTrackId: number) => {
    const deleteIds = group.tracks.filter((t) => t.id !== keepTrackId).map((t) => t.id);
    if (!deleteIds.length) return;
    const kept = group.tracks.find((t) => t.id === keepTrackId);
    setResolvingKey(group.normalized_title);
    try {
      await onResolve(keepTrackId, deleteIds, kept?.title || group.normalized_title);
    } finally {
      setResolvingKey(null);
    }
  };

  return (
    <div
      onClick={onClose}
      className="fixed inset-0 z-[70] bg-black/75 backdrop-blur-sm flex items-end sm:items-center justify-center p-0 sm:p-4"
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="animate-sheet-up sm:animate-modal-pop w-full sm:max-w-xl rounded-t-3xl sm:rounded-3xl bg-zinc-900 border-t sm:border border-zinc-800 p-5 pb-[calc(1.5rem+env(safe-area-inset-bottom))] sm:pb-5 space-y-4 shadow-2xl max-h-[88vh] flex flex-col"
      >
        <div className="w-10 h-1 rounded-full bg-zinc-700 mx-auto sm:hidden shrink-0" />

        <div className="flex items-center justify-between gap-2 shrink-0">
          <div className="min-w-0">
            <h3 className="text-base font-bold text-white flex items-center gap-2">
              <Copy className="w-4 h-4 text-amber-400 shrink-0" />
              Duplicates Cartable ({groups.length})
            </h3>
            <p className="text-xs text-zinc-400 mt-0.5">
              Pick the version to keep — the duplicate file is deleted and all play stats &amp; playlists merge automatically.
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-2 -mr-1 rounded-xl text-zinc-400 hover:text-white cursor-pointer shrink-0"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        <div className="flex-1 overflow-y-auto space-y-4 min-h-0 pr-0.5">
          {!groups.length ? (
            <div className="py-10 text-center space-y-2">
              <CheckCircle2 className="w-9 h-9 text-emerald-400 mx-auto" />
              <p className="text-sm font-bold text-white">No duplicates found!</p>
              <p className="text-xs text-zinc-400">Your music library is completely clean.</p>
            </div>
          ) : (
            groups.map((group) => {
              const busy = resolvingKey === group.normalized_title;
              return (
                <div
                  key={group.normalized_title}
                  className="rounded-2xl bg-zinc-950/75 border border-zinc-800/90 p-3.5 space-y-2.5"
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="text-xs font-bold uppercase tracking-wider text-amber-300 truncate">
                      {group.tracks[0]?.title} ({group.tracks.length} files)
                    </div>
                  </div>

                  <div className="space-y-2">
                    {group.tracks.map((track) => {
                      const isBest = track.id === group.recommendedId;
                      return (
                        <div
                          key={track.id}
                          className={`rounded-2xl p-3 border space-y-2.5 ${
                            isBest
                              ? 'bg-emerald-500/8 border-emerald-500/30'
                              : 'bg-zinc-900/70 border-zinc-800/80'
                          }`}
                        >
                          <div className="flex items-center gap-3 min-w-0">
                            <button
                              type="button"
                              onClick={() => onPlayTrack(track.id)}
                              className="relative shrink-0 group cursor-pointer"
                              title="Preview song"
                            >
                              <CoverArt
                                coverPath={track.cover_path}
                                title={track.title}
                                className="w-11 h-11 rounded-xl"
                              />
                              <div className="absolute inset-0 rounded-xl bg-black/50 opacity-0 group-hover:opacity-100 flex items-center justify-center transition">
                                <Play className="w-4 h-4 text-white fill-white" />
                              </div>
                            </button>

                            <div className="flex-1 min-w-0">
                              <div className="flex items-center gap-1.5 flex-wrap">
                                <span className="text-sm font-bold text-white truncate">
                                  {track.title}
                                </span>
                                {track.audio_quality && (
                                  <span className="px-1.5 py-0.2 rounded-md bg-amber-500/15 text-amber-300 border border-amber-500/25 text-[10px] font-bold shrink-0">
                                    {track.audio_quality}
                                  </span>
                                )}
                                {isBest && (
                                  <span className="inline-flex items-center gap-0.5 px-1.5 py-0.2 rounded-md bg-emerald-500/20 text-emerald-300 text-[10px] font-bold shrink-0">
                                    <Sparkles className="w-2.5 h-2.5" /> Best Quality
                                  </span>
                                )}
                              </div>
                              <div className="text-xs text-zinc-400 truncate mt-0.5">
                                {track.artist_name} • {formatBytes(track.file_size)}
                                {track.duration_sec > 0 ? ` • ${formatTime(track.duration_sec)}` : ''}
                                {track.play_count > 0 ? ` • ${track.play_count}x plays` : ''}
                              </div>
                              <div className="text-[11px] text-zinc-500 truncate mt-0.5 font-mono">
                                {track.file_name}
                              </div>
                            </div>
                          </div>

                          <div className="flex items-center justify-end gap-2">
                            <button
                              type="button"
                              onClick={() => onPlayTrack(track.id)}
                              className="px-3 py-1.5 rounded-xl bg-zinc-800 text-zinc-200 text-xs font-semibold hover:bg-zinc-700 cursor-pointer"
                            >
                              Preview
                            </button>
                            <button
                              type="button"
                              disabled={busy}
                              onClick={() => void handleKeep(group, track.id)}
                              className={`inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-xl text-xs font-bold transition cursor-pointer ${
                                isBest
                                  ? 'bg-emerald-500 text-zinc-950 hover:bg-emerald-400'
                                  : 'bg-zinc-800 border border-zinc-700 text-white hover:bg-zinc-700'
                              }`}
                            >
                              {busy ? (
                                <Loader2 className="w-3.5 h-3.5 animate-spin" />
                              ) : (
                                <Check className="w-3.5 h-3.5" />
                              )}
                              Keep This &amp; Delete {group.tracks.length - 1 === 1 ? 'Other' : 'Others'}
                              <Trash2 className="w-3 h-3 opacity-70" />
                            </button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              );
            })
          )}
        </div>
      </div>
    </div>
  );
}
