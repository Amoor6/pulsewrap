import React, { useState } from 'react';
import { AlertCircle, Check, X } from 'lucide-react';
import type { Track } from '../types';
import { apiFetch } from '../serverConnection';

export function TagEditorModal({
  track,
  onClose,
  onSaved
}: {
  track: Track;
  onClose: () => void;
  onSaved: (msg: string) => void;
}) {
  const [title, setTitle] = useState(track.title);
  const [artistName, setArtistName] = useState(track.artist_name);
  const [album, setAlbum] = useState(track.album || '');
  const [genre, setGenre] = useState(track.genre || '');
  const [releaseYear, setReleaseYear] = useState(track.release_year ? String(track.release_year) : '');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const validate = (): string | null => {
    if (!title.trim()) return 'Song title cannot be empty.';
    if (title.trim().length > 160) return 'Song title is too long (max 160 characters).';
    if (!artistName.trim()) return 'Artist name cannot be empty.';
    if (artistName.trim().length > 120) return 'Artist name is too long (max 120 characters).';
    if (releaseYear.trim()) {
      const yr = Number(releaseYear.trim());
      const maxYr = new Date().getFullYear() + 1;
      if (!Number.isInteger(yr) || yr < 1900 || yr > maxYr) {
        return `Release year must be between 1900 and ${maxYr}.`;
      }
    }
    return null;
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const validationError = validate();
    if (validationError) {
      setError(validationError);
      return;
    }
    setError(null);
    setSaving(true);
    try {
      const res = await apiFetch(`/api/tracks/${track.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: title.trim(),
          artistName: artistName.trim(),
          album: album.trim() || null,
          genre: genre.trim() || null,
          releaseYear: releaseYear.trim() ? Number(releaseYear.trim()) : null
        })
      });
      if (!res.ok) {
        setError('Could not save changes. Make sure your server is reachable.');
        return;
      }
      onSaved(`Updated "${title.trim()}"`);
      onClose();
    } catch {
      setError('You appear to be offline — connect to Wi-Fi to edit master tags.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div
      onClick={onClose}
      className="fixed inset-0 z-[60] bg-black/75 backdrop-blur-sm flex items-end sm:items-center justify-center p-0 sm:p-4"
    >
      <form
        onClick={(e) => e.stopPropagation()}
        onSubmit={(e) => void handleSubmit(e)}
        className="animate-sheet-up sm:animate-modal-pop w-full sm:max-w-md rounded-t-3xl sm:rounded-3xl bg-zinc-900 border-t sm:border border-zinc-800 p-5 sm:p-6 pb-[calc(1.5rem+env(safe-area-inset-bottom))] sm:pb-6 space-y-4 shadow-2xl"
      >
        <div className="w-10 h-1 rounded-full bg-zinc-700 mx-auto sm:hidden mb-1" />

        <div className="flex items-center justify-between">
          <h3 className="text-base font-bold text-white">Edit Song Metadata</h3>
          <button
            type="button"
            onClick={onClose}
            className="p-2 -mr-1 rounded-xl text-zinc-400 hover:text-white active:scale-95 transition cursor-pointer"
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
            <label className="block text-xs font-medium text-zinc-400 mb-1">Song Title *</label>
            <input
              value={title}
              onChange={(e) => {
                setTitle(e.target.value);
                if (error) setError(null);
              }}
              className="w-full px-3.5 py-2.5 rounded-xl bg-zinc-950 border border-zinc-800 focus:border-emerald-500 focus:outline-none text-[16px] sm:text-sm text-white transition"
            />
          </div>

          <div>
            <label className="block text-xs font-medium text-zinc-400 mb-1">Artist *</label>
            <input
              value={artistName}
              onChange={(e) => {
                setArtistName(e.target.value);
                if (error) setError(null);
              }}
              className="w-full px-3.5 py-2.5 rounded-xl bg-zinc-950 border border-zinc-800 focus:border-emerald-500 focus:outline-none text-[16px] sm:text-sm text-white transition"
            />
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="block text-xs font-medium text-zinc-400 mb-1">Genre</label>
              <input
                value={genre}
                onChange={(e) => setGenre(e.target.value)}
                placeholder="Pop, Rock..."
                className="w-full px-3.5 py-2.5 rounded-xl bg-zinc-950 border border-zinc-800 focus:border-emerald-500 focus:outline-none text-[16px] sm:text-sm text-white transition"
              />
            </div>
            <div>
              <label className="block text-xs font-medium text-zinc-400 mb-1">Year</label>
              <input
                type="number"
                inputMode="numeric"
                value={releaseYear}
                onChange={(e) => {
                  setReleaseYear(e.target.value);
                  if (error) setError(null);
                }}
                placeholder="2025"
                className="w-full px-3.5 py-2.5 rounded-xl bg-zinc-950 border border-zinc-800 focus:border-emerald-500 focus:outline-none text-[16px] sm:text-sm text-white transition"
              />
            </div>
          </div>

          <div>
            <label className="block text-xs font-medium text-zinc-400 mb-1">Album</label>
            <input
              value={album}
              onChange={(e) => setAlbum(e.target.value)}
              placeholder="Optional album name"
              className="w-full px-3.5 py-2.5 rounded-xl bg-zinc-950 border border-zinc-800 focus:border-emerald-500 focus:outline-none text-[16px] sm:text-sm text-white transition"
            />
          </div>
        </div>

        <div className="flex gap-2.5 pt-2">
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
            {saving ? 'Saving...' : 'Save Changes'}
          </button>
        </div>
      </form>
    </div>
  );
}
