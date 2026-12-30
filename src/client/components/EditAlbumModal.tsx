import React, { useMemo, useState } from 'react';
import { AlertCircle, Check, Disc3, Plus, Search, UserPlus, X } from 'lucide-react';
import type { Artist, ArtistRef } from '../types';
import { apiFetch } from '../serverConnection';

export function EditAlbumModal({
  albumName,
  albumArtists,
  releaseYear,
  trackIds,
  allArtists,
  onClose,
  onSaved
}: {
  albumName: string;
  albumArtists: ArtistRef[];
  releaseYear: number | null;
  trackIds: number[];
  allArtists: Artist[];
  onClose: () => void;
  onSaved: (msg: string) => void;
}) {
  const [title, setTitle] = useState(albumName);
  const [year, setYear] = useState(releaseYear ? String(releaseYear) : '');
  const [selectedNames, setSelectedNames] = useState<string[]>(() =>
    albumArtists.length ? albumArtists.map((a) => a.name) : []
  );
  const [artistQuery, setArtistQuery] = useState('');
  const [updateTrackArtists, setUpdateTrackArtists] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const activeLibraryArtists = useMemo(
    () =>
      allArtists.filter(
        (a) =>
          a.name.toLowerCase() !== 'unknown artist' &&
          (a.playable_track_count ?? a.track_count) > 0
      ),
    [allArtists]
  );

  const selectedLowerSet = useMemo(
    () => new Set(selectedNames.map((n) => n.trim().toLowerCase())),
    [selectedNames]
  );

  const suggestions = useMemo(() => {
    const q = artistQuery.trim().toLowerCase();
    return activeLibraryArtists
      .filter((a) => !selectedLowerSet.has(a.name.toLowerCase()))
      .filter((a) => !q || a.name.toLowerCase().includes(q))
      .slice(0, 8);
  }, [activeLibraryArtists, artistQuery, selectedLowerSet]);

  const queryTrimmed = artistQuery.trim();
  const canAddCustom =
    Boolean(queryTrimmed) && !selectedLowerSet.has(queryTrimmed.toLowerCase());

  const addArtistName = (name: string) => {
    const trimmed = name.trim();
    if (!trimmed) return;
    if (selectedLowerSet.has(trimmed.toLowerCase())) {
      setArtistQuery('');
      return;
    }
    setSelectedNames((prev) => [...prev, trimmed]);
    setArtistQuery('');
    setError(null);
  };

  const removeArtistName = (name: string) => {
    setSelectedNames((prev) => prev.filter((n) => n !== name));
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!title.trim()) {
      setError('Album title cannot be empty.');
      return;
    }
    if (!selectedNames.length) {
      setError('Keep at least one album artist.');
      return;
    }
    let parsedYear: number | null = null;
    if (year.trim()) {
      const yr = Number(year.trim());
      const maxYr = new Date().getFullYear() + 1;
      if (!Number.isInteger(yr) || yr < 1900 || yr > maxYr) {
        setError(`Release year must be between 1900 and ${maxYr}.`);
        return;
      }
      parsedYear = yr;
    }

    setError(null);
    setSaving(true);
    try {
      const res = await apiFetch('/api/albums', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          trackIds,
          album: title.trim(),
          albumArtistNames: selectedNames,
          releaseYear: parsedYear,
          updateTrackArtists
        })
      });
      if (!res.ok) {
        const json = (await res.json().catch(() => ({}))) as { error?: string };
        setError(json.error || 'Could not update album. Check Wi-Fi connection.');
        return;
      }
      onSaved(`Updated album "${title.trim()}" (${selectedNames.join(', ')})`);
      onClose();
    } catch {
      setError('Connect to home Wi-Fi to edit album metadata.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div
      onClick={onClose}
      className="fixed inset-0 z-[70] bg-black/75 backdrop-blur-sm flex items-end sm:items-center justify-center p-0 sm:p-4"
    >
      <form
        onClick={(e) => e.stopPropagation()}
        onSubmit={(e) => void handleSubmit(e)}
        className="animate-sheet-up sm:animate-modal-pop w-full sm:max-w-md max-h-[90dvh] overflow-y-auto rounded-t-3xl sm:rounded-3xl bg-zinc-900 border-t sm:border border-zinc-800 p-5 pb-[calc(1.5rem+env(safe-area-inset-bottom))] sm:pb-5 space-y-4 shadow-2xl"
      >
        <div className="w-10 h-1 rounded-full bg-zinc-700 mx-auto sm:hidden" />

        <div className="flex items-center justify-between gap-2 min-w-0">
          <div className="flex items-center gap-2 min-w-0">
            <Disc3 className="w-4 h-4 text-emerald-400 shrink-0" />
            <div className="min-w-0">
              <h3 className="text-base font-bold text-white truncate">Edit Album</h3>
              <p className="text-xs text-zinc-400 truncate">
                Applies to {trackIds.length} {trackIds.length === 1 ? 'song' : 'songs'}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-2 -mr-1 rounded-xl text-zinc-400 hover:text-white cursor-pointer shrink-0"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {error && (
          <div className="flex items-center gap-2 px-3.5 py-2.5 rounded-xl bg-rose-500/10 border border-rose-500/30 text-xs text-rose-200">
            <AlertCircle className="w-4 h-4 text-rose-400 shrink-0" />
            <span>{error}</span>
          </div>
        )}

        <div className="space-y-3">
          <div>
            <label className="block text-xs font-medium text-zinc-400 mb-1">Album Title *</label>
            <input
              value={title}
              onChange={(e) => {
                setTitle(e.target.value);
                if (error) setError(null);
              }}
              className="w-full px-3.5 py-2.5 rounded-xl bg-zinc-950 border border-zinc-800 focus:border-emerald-500 focus:outline-none text-[16px] sm:text-sm text-white transition"
            />
          </div>

          <div className="space-y-2">
            <label className="block text-xs font-medium text-zinc-400">
              Album Artist(s) *
            </label>
            <div className="flex flex-wrap gap-1.5 min-h-[2rem]">
              {selectedNames.length === 0 ? (
                <span className="text-xs text-zinc-500 italic py-1">
                  Add at least one artist below
                </span>
              ) : (
                selectedNames.map((name) => (
                  <span
                    key={name}
                    className="inline-flex items-center gap-1.5 pl-3 pr-2 py-1 rounded-full bg-emerald-500/15 border border-emerald-500/35 text-xs font-semibold text-emerald-200 max-w-full"
                  >
                    <span className="truncate">{name}</span>
                    <button
                      type="button"
                      onClick={() => removeArtistName(name)}
                      className="text-emerald-300/80 hover:text-white cursor-pointer shrink-0"
                      aria-label={`Remove ${name}`}
                    >
                      <X className="w-3.5 h-3.5" />
                    </button>
                  </span>
                ))
              )}
            </div>

            <div className="relative">
              <Search className="w-4 h-4 text-zinc-500 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                value={artistQuery}
                onChange={(e) => setArtistQuery(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && queryTrimmed) {
                    e.preventDefault();
                    addArtistName(queryTrimmed);
                  }
                }}
                placeholder="Add existing artist or type new name..."
                className="w-full pl-9 pr-3.5 py-2 rounded-xl bg-zinc-950 border border-zinc-800 focus:border-emerald-500 focus:outline-none text-[16px] sm:text-sm text-white transition"
              />
            </div>

            <div className="flex flex-wrap gap-1.5">
              {canAddCustom &&
                !suggestions.some((s) => s.name.toLowerCase() === queryTrimmed.toLowerCase()) && (
                  <button
                    type="button"
                    onClick={() => addArtistName(queryTrimmed)}
                    className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-xl bg-emerald-500/20 border border-emerald-500/40 text-xs font-semibold text-emerald-200 hover:bg-emerald-500/30 cursor-pointer"
                  >
                    <UserPlus className="w-3 h-3" />
                    <span>Add &ldquo;{queryTrimmed}&rdquo;</span>
                  </button>
                )}
              {suggestions.map((artist) => (
                <button
                  key={artist.id}
                  type="button"
                  onClick={() => addArtistName(artist.name)}
                  className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-xl bg-zinc-950 border border-zinc-800 hover:border-zinc-600 text-xs text-zinc-300 hover:text-white cursor-pointer"
                >
                  <Plus className="w-3 h-3 text-zinc-500" />
                  <span className="truncate max-w-[160px]">{artist.name}</span>
                </button>
              ))}
            </div>
          </div>

          <div>
            <label className="block text-xs font-medium text-zinc-400 mb-1">Release Year</label>
            <input
              type="number"
              inputMode="numeric"
              value={year}
              onChange={(e) => {
                setYear(e.target.value);
                if (error) setError(null);
              }}
              placeholder="2024"
              className="w-full px-3.5 py-2.5 rounded-xl bg-zinc-950 border border-zinc-800 focus:border-emerald-500 focus:outline-none text-[16px] sm:text-sm text-white transition"
            />
          </div>

          <label className="flex items-start gap-2.5 p-3 rounded-xl bg-zinc-950/70 border border-zinc-800/80 text-xs text-zinc-300 cursor-pointer">
            <input
              type="checkbox"
              checked={updateTrackArtists}
              onChange={(e) => setUpdateTrackArtists(e.target.checked)}
              className="mt-0.5 rounded accent-emerald-500 shrink-0"
            />
            <span>
              Also update track artists on all {trackIds.length}{' '}
              {trackIds.length === 1 ? 'song' : 'songs'} (leave off to keep guest credits like Daft Punk on Starboy)
            </span>
          </label>
        </div>

        <div className="flex gap-2.5 pt-1">
          <button
            type="button"
            onClick={onClose}
            className="flex-1 py-2.5 px-4 rounded-xl bg-zinc-800 text-zinc-300 font-medium text-sm active:scale-[0.98] transition cursor-pointer"
          >
            Cancel
          </button>
          <button
            type="submit"
            disabled={saving}
            className="flex-1 py-2.5 px-5 rounded-xl bg-emerald-500 text-zinc-950 font-semibold text-sm inline-flex items-center justify-center gap-1.5 hover:bg-emerald-400 active:scale-[0.98] disabled:opacity-50 transition cursor-pointer"
          >
            <Check className="w-4 h-4" />
            {saving ? 'Saving...' : 'Save Album'}
          </button>
        </div>
      </form>
    </div>
  );
}
