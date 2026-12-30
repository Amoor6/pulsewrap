import React, { useMemo, useState } from 'react';
import { Check, Plus, Search, UserPlus, X } from 'lucide-react';
import type { Artist, Track } from '../types';
import { apiFetch } from '../serverConnection';
import { CoverArt } from './CoverArt';

export function AssignArtistModal({
  track,
  artists,
  onClose,
  onAssigned
}: {
  track: Track;
  artists: Artist[];
  onClose: () => void;
  onAssigned: (artistName: string) => void;
}) {
  const [query, setQuery] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const realArtists = useMemo(
    () =>
      artists.filter(
        (a) =>
          a.name.toLowerCase() !== 'unknown artist' &&
          (a.playable_track_count ?? a.track_count) > 0
      ),
    [artists]
  );

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return realArtists;
    return realArtists.filter((a) => a.name.toLowerCase().includes(q));
  }, [query, realArtists]);

  const exactMatch = useMemo(() => {
    const q = query.trim().toLowerCase();
    return Boolean(q && realArtists.some((a) => a.name.toLowerCase() === q));
  }, [query, realArtists]);

  const assignArtist = async (artistName: string) => {
    const trimmed = artistName.trim();
    if (!trimmed) return;
    setSaving(true);
    setError(null);
    try {
      const res = await apiFetch(`/api/tracks/${track.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ artistName: trimmed })
      });
      if (!res.ok) {
        setError('Could not update artist. Check Wi-Fi connection.');
        return;
      }
      onAssigned(trimmed);
      onClose();
    } catch {
      setError('Offline — connect to Wi-Fi to assign artists.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div
      onClick={onClose}
      className="fixed inset-0 z-[70] bg-black/75 backdrop-blur-sm flex items-end sm:items-center justify-center p-0 sm:p-4"
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="animate-sheet-up sm:animate-modal-pop w-full sm:max-w-md rounded-t-3xl sm:rounded-3xl bg-zinc-900 border-t sm:border border-zinc-800 p-5 pb-[calc(1.5rem+env(safe-area-inset-bottom))] sm:pb-5 space-y-4 shadow-2xl max-h-[85vh] flex flex-col"
      >
        <div className="w-10 h-1 rounded-full bg-zinc-700 mx-auto sm:hidden shrink-0" />

        <div className="flex items-center justify-between gap-2 shrink-0 min-w-0">
          <div className="min-w-0">
            <h3 className="text-base font-bold text-white">Assign Artist</h3>
            <p className="text-xs text-zinc-400 truncate mt-0.5">{track.title}</p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-2 -mr-1 rounded-xl text-zinc-400 hover:text-white cursor-pointer shrink-0"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        <div className="relative shrink-0">
          <Search className="w-4 h-4 text-zinc-500 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Pick existing artist or type a new name..."
            autoFocus
            className="w-full pl-10 pr-3.5 py-2.5 rounded-xl bg-zinc-950 border border-zinc-800 focus:border-emerald-500 focus:outline-none text-[16px] sm:text-sm text-white"
          />
        </div>

        {error && <p className="text-xs text-rose-400 shrink-0">{error}</p>}

        {/* Quick Create New Artist Option */}
        {query.trim() && !exactMatch && (
          <button
            type="button"
            disabled={saving}
            onClick={() => void assignArtist(query)}
            className="w-full flex items-center gap-3 p-3 rounded-2xl bg-emerald-500/15 border border-emerald-500/35 text-left hover:bg-emerald-500/25 active:scale-[0.99] transition cursor-pointer shrink-0"
          >
            <div className="w-9 h-9 rounded-full bg-emerald-500 text-zinc-950 flex items-center justify-center shrink-0">
              <UserPlus className="w-4 h-4" />
            </div>
            <div className="min-w-0 flex-1">
              <div className="text-sm font-bold text-emerald-300 truncate">
                Create &ldquo;{query.trim()}&rdquo;
              </div>
              <div className="text-[11px] text-emerald-200/70">
                Creates or reconnects to artist profile (keeps past Monitor history)
              </div>
            </div>
            <Plus className="w-4 h-4 text-emerald-300 shrink-0" />
          </button>
        )}

        {/* Existing Artists List */}
        <div className="flex-1 overflow-y-auto space-y-1.5 min-h-0 pr-0.5">
          {!filtered.length ? (
            <p className="text-xs text-zinc-500 text-center py-6">
              {realArtists.length
                ? 'No matching artists — tap above to create a new one.'
                : 'Type an artist name above to create your first artist profile.'}
            </p>
          ) : (
            filtered.map((artist) => {
              const isCurrent =
                artist.id === track.artist_id ||
                Boolean(track.artists?.some((ta) => ta.id === artist.id));
              const songCount = artist.playable_track_count ?? artist.track_count;
              return (
                <button
                  key={artist.id}
                  type="button"
                  disabled={saving}
                  onClick={() => void assignArtist(artist.name)}
                  className={`w-full flex items-center gap-3 p-2.5 rounded-2xl border text-left transition cursor-pointer ${
                    isCurrent
                      ? 'bg-emerald-500/10 border-emerald-500/35'
                      : 'bg-zinc-950/60 border-zinc-800/80 hover:bg-zinc-800/70'
                  }`}
                >
                  <CoverArt
                    coverPath={artist.image_path}
                    title={artist.name}
                    className="w-9 h-9 rounded-full shrink-0"
                  />
                  <div className="min-w-0 flex-1">
                    <div className="text-sm font-semibold text-white truncate">{artist.name}</div>
                    <div className="text-[11px] text-zinc-400">
                      {songCount} {songCount === 1 ? 'song' : 'songs'}
                    </div>
                  </div>
                  {isCurrent && <Check className="w-4 h-4 text-emerald-400 shrink-0" />}
                </button>
              );
            })
          )}
        </div>
      </div>
    </div>
  );
}
