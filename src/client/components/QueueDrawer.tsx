import React from 'react';
import { ArrowDown, ArrowUp, ListMusic, Shuffle, Trash2, X } from 'lucide-react';
import type { Track } from '../types';
import { CoverArt } from './CoverArt';

export function QueueDrawer({
  currentTrack,
  isPlaying,
  shuffle,
  upNext,
  upcomingQueue,
  trackMap,
  canPlayTrack,
  onPlayUpNext,
  onRemoveUpNext,
  onMoveUpNext,
  onClearUpNext,
  onPlayUpcoming,
  onClose
}: {
  currentTrack: Track | null;
  isPlaying: boolean;
  shuffle: boolean;
  upNext: number[];
  upcomingQueue: number[];
  trackMap: Map<number, Track>;
  canPlayTrack: (id: number) => boolean;
  onPlayUpNext: (id: number) => void;
  onRemoveUpNext: (id: number) => void;
  onMoveUpNext: (index: number, direction: -1 | 1) => void;
  onClearUpNext: () => void;
  onPlayUpcoming: (id: number) => void;
  onClose: () => void;
}) {
  const visibleUpcoming = upcomingQueue.slice(0, 40);

  return (
    <div
      onClick={onClose}
      className="fixed inset-0 z-[60] bg-black/75 backdrop-blur-sm flex items-end sm:items-center justify-center sm:p-4"
    >
      <section
        role="dialog"
        aria-modal="true"
        aria-label="Up Next"
        onClick={(event) => event.stopPropagation()}
        className="animate-sheet-up sm:animate-modal-pop w-full sm:max-w-md max-h-[85dvh] flex flex-col rounded-t-3xl sm:rounded-3xl bg-zinc-900 border-t sm:border border-zinc-800 p-5 pb-[calc(1.25rem+env(safe-area-inset-bottom))] sm:pb-5 shadow-2xl min-w-0"
      >
        <div className="w-10 h-1 rounded-full bg-zinc-700 mx-auto sm:hidden mb-3 shrink-0" />
        <div className="flex items-center justify-between gap-2 pb-3 border-b border-zinc-800 shrink-0">
          <div className="flex items-center gap-2 min-w-0">
            <ListMusic className="w-4 h-4 text-emerald-400 shrink-0" />
            <h2 className="text-base font-bold text-white truncate">Queue</h2>
          </div>
          <button
            type="button"
            aria-label="Close Up Next"
            onClick={onClose}
            className="p-2 -mr-1 rounded-xl text-zinc-400 hover:text-white cursor-pointer shrink-0"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="flex-1 overflow-y-auto space-y-4 pt-3.5 pr-0.5 min-h-0">
          {/* Now Playing */}
          {currentTrack && (
            <div className="space-y-1.5">
              <div className="text-[11px] font-semibold uppercase tracking-wider text-zinc-500">
                Now Playing
              </div>
              <div className="flex items-center gap-3 p-2.5 rounded-2xl bg-emerald-500/10 border border-emerald-500/30 min-w-0">
                <div className="relative shrink-0">
                  <CoverArt
                    coverPath={currentTrack.cover_path}
                    title={currentTrack.title}
                    className="w-10 h-10 rounded-xl"
                  />
                  {isPlaying && (
                    <div className="absolute inset-0 rounded-xl bg-black/50 flex items-end justify-center gap-0.5 pb-2.5">
                      <span className="w-1 bg-emerald-400 rounded-full eq-bar-1" />
                      <span className="w-1 bg-emerald-400 rounded-full eq-bar-2" />
                      <span className="w-1 bg-emerald-400 rounded-full eq-bar-3" />
                    </div>
                  )}
                </div>
                <div className="min-w-0 flex-1">
                  <div className="text-sm font-semibold text-emerald-300 truncate">
                    {currentTrack.title}
                  </div>
                  <div className="text-xs text-zinc-400 truncate">{currentTrack.artist_name}</div>
                </div>
              </div>
            </div>
          )}

          {/* Manual Up Next Queue */}
          <div className="space-y-1.5">
            <div className="flex items-center justify-between gap-2">
              <div className="text-[11px] font-semibold uppercase tracking-wider text-zinc-500">
                Next in Queue {upNext.length > 0 ? `(${upNext.length})` : ''}
              </div>
              {upNext.length > 0 && (
                <button
                  type="button"
                  onClick={onClearUpNext}
                  className="inline-flex items-center gap-1 text-[11px] font-semibold text-zinc-400 hover:text-rose-400 transition cursor-pointer"
                >
                  <Trash2 className="w-3 h-3" />
                  Clear
                </button>
              )}
            </div>

            {upNext.length === 0 ? (
              <p className="text-xs text-zinc-500 py-2">
                Swipe right on a song or choose Play Next / Add to Queue in its menu.
              </p>
            ) : (
              <ul className="space-y-1">
                {upNext.map((id, idx) => {
                  const track = trackMap.get(id);
                  const playable = canPlayTrack(id);
                  return (
                    <li
                      key={`${id}-${idx}`}
                      className="flex items-center gap-2 p-1.5 rounded-xl bg-zinc-950/60 border border-zinc-800/80 min-w-0"
                    >
                      <button
                        type="button"
                        disabled={!playable}
                        onClick={() => onPlayUpNext(id)}
                        className="flex-1 flex items-center gap-2.5 text-left min-w-0 hover:text-emerald-400 disabled:opacity-50 cursor-pointer"
                      >
                        <CoverArt
                          coverPath={track?.cover_path}
                          title={track?.title ?? 'Song'}
                          className="w-9 h-9 rounded-lg"
                        />
                        <div className="min-w-0 flex-1">
                          <div className="text-sm font-medium text-zinc-100 truncate">
                            {track?.title ?? 'Unavailable song'}
                          </div>
                          {track && (
                            <div className="text-[11px] text-zinc-400 truncate">
                              {track.artist_name}
                            </div>
                          )}
                        </div>
                      </button>

                      <div className="flex items-center gap-0.5 shrink-0">
                        {upNext.length > 1 && (
                          <>
                            <button
                              type="button"
                              aria-label={`Move ${track?.title ?? 'song'} up`}
                              disabled={idx === 0}
                              onClick={() => onMoveUpNext(idx, -1)}
                              className="p-1.5 rounded-lg text-zinc-500 hover:text-white disabled:opacity-30 cursor-pointer"
                            >
                              <ArrowUp className="w-3.5 h-3.5" />
                            </button>
                            <button
                              type="button"
                              aria-label={`Move ${track?.title ?? 'song'} down`}
                              disabled={idx === upNext.length - 1}
                              onClick={() => onMoveUpNext(idx, 1)}
                              className="p-1.5 rounded-lg text-zinc-500 hover:text-white disabled:opacity-30 cursor-pointer"
                            >
                              <ArrowDown className="w-3.5 h-3.5" />
                            </button>
                          </>
                        )}
                        <button
                          type="button"
                          aria-label={`Remove ${track?.title ?? 'song'} from Up Next`}
                          onClick={() => onRemoveUpNext(id)}
                          className="p-1.5 rounded-lg text-zinc-400 hover:text-rose-400 cursor-pointer"
                        >
                          <X className="w-4 h-4" />
                        </button>
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>

          {/* Upcoming From Context Queue */}
          {visibleUpcoming.length > 0 && (
            <div className="space-y-1.5 pt-2 border-t border-zinc-800/80">
              <div className="flex items-center justify-between gap-2">
                <div className="text-[11px] font-semibold uppercase tracking-wider text-zinc-500">
                  Upcoming ({upcomingQueue.length})
                </div>
                {shuffle && (
                  <span className="inline-flex items-center gap-1 text-[10px] font-semibold text-emerald-400">
                    <Shuffle className="w-3 h-3" /> Shuffle On
                  </span>
                )}
              </div>
              <ul className="space-y-1">
                {visibleUpcoming.map((id) => {
                  const track = trackMap.get(id);
                  if (!track) return null;
                  const playable = canPlayTrack(id);
                  return (
                    <li key={id} className="min-w-0">
                      <button
                        type="button"
                        disabled={!playable}
                        onClick={() => onPlayUpcoming(id)}
                        className="w-full flex items-center gap-2.5 p-1.5 rounded-xl hover:bg-zinc-800/70 text-left transition disabled:opacity-45 cursor-pointer min-w-0"
                      >
                        <CoverArt
                          coverPath={track.cover_path}
                          title={track.title}
                          className="w-8 h-8 rounded-lg"
                        />
                        <div className="min-w-0 flex-1">
                          <div className="text-xs font-medium text-zinc-200 truncate">
                            {track.title}
                          </div>
                          <div className="text-[11px] text-zinc-500 truncate">
                            {track.artist_name}
                          </div>
                        </div>
                      </button>
                    </li>
                  );
                })}
              </ul>
              {upcomingQueue.length > visibleUpcoming.length && (
                <p className="text-[11px] text-zinc-500 text-center pt-1">
                  +{upcomingQueue.length - visibleUpcoming.length} more songs in queue
                </p>
              )}
            </div>
          )}
        </div>
      </section>
    </div>
  );
}
