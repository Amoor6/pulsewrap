import React, { useState } from 'react';
import { AlertCircle, Camera, Check, Loader2, Sparkles, Trash2, X } from 'lucide-react';
import type { Track } from '../types';
import { apiFetch } from '../serverConnection';
import { cacheCoverBlob, removeTrackFromOffline } from '../offlineDb';
import { CoverArt } from './CoverArt';

export function TagEditorModal({
  track,
  onClose,
  onSaved,
  onDeleted
}: {
  track: Track;
  onClose: () => void;
  onSaved: (msg: string) => void;
  onDeleted?: (trackId: number, deletedFile: boolean) => void;
}) {
  const [title, setTitle] = useState(track.title);
  const [artistName, setArtistName] = useState(track.artist_name);
  const [albumArtist, setAlbumArtist] = useState(track.album_artist || '');
  const [album, setAlbum] = useState(track.album || '');
  const [genre, setGenre] = useState(track.genre || '');
  const [releaseYear, setReleaseYear] = useState(track.release_year ? String(track.release_year) : '');
  const [coverPath, setCoverPath] = useState<string | null>(track.cover_path);
  const [saving, setSaving] = useState(false);
  const [uploadingCover, setUploadingCover] = useState(false);
  const [enriching, setEnriching] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleteFileFromDisk, setDeleteFileFromDisk] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [infoMsg, setInfoMsg] = useState<string | null>(null);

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

  const handleUploadCover = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setUploadingCover(true);
    setError(null);
    try {
      const fd = new FormData();
      fd.append('file', file);
      const res = await apiFetch(`/api/tracks/${track.id}/cover`, { method: 'POST', body: fd });
      const json = (await res.json()) as { ok?: boolean; cover_path?: string; error?: string };
      if (!res.ok || !json.cover_path) {
        setError(json.error || 'Could not upload cover image.');
        return;
      }
      setCoverPath(json.cover_path);
      void cacheCoverBlob(json.cover_path);
      setInfoMsg('Cover art updated!');
    } catch {
      setError('Connect to Wi-Fi/Hotspot to upload cover art.');
    } finally {
      setUploadingCover(false);
      e.target.value = '';
    }
  };

  const handleAutoEnrich = async () => {
    setEnriching(true);
    setError(null);
    setInfoMsg(null);
    try {
      const res = await apiFetch(`/api/tracks/${track.id}/enrich`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: title.trim(), artistName: artistName.trim() })
      });
      const json = (await res.json()) as {
        ok?: boolean;
        error?: string;
        match?: {
          title: string | null;
          artistName: string | null;
          album: string | null;
          genre: string | null;
          releaseYear: number | null;
          coverPath: string | null;
        };
      };
      if (!res.ok || !json.match) {
        setError(json.error || 'No online match found for this track.');
        return;
      }
      const m = json.match;
      if (m.title) setTitle(m.title);
      if (m.artistName) setArtistName(m.artistName);
      if (m.album) setAlbum(m.album);
      if (m.genre) setGenre(m.genre);
      if (m.releaseYear) setReleaseYear(String(m.releaseYear));
      if (m.coverPath) {
        setCoverPath(m.coverPath);
        void cacheCoverBlob(m.coverPath);
      }
      setInfoMsg('Found metadata & cover! Review fields and tap Save Changes.');
    } catch {
      setError('Online lookup failed — check Wi-Fi/internet connection.');
    } finally {
      setEnriching(false);
    }
  };

  const handleDeleteTrack = async () => {
    setDeleting(true);
    setError(null);
    try {
      const res = await apiFetch(
        `/api/tracks/${track.id}${deleteFileFromDisk ? '?deleteFile=1' : ''}`,
        { method: 'DELETE' }
      );
      if (!res.ok) {
        setError('Could not delete song. Check server connection.');
        return;
      }
      const json = (await res.json()) as { deletedFile?: boolean };
      await removeTrackFromOffline(track.id).catch(() => {});
      onDeleted?.(track.id, Boolean(json.deletedFile));
      onClose();
    } catch {
      setError('Connect to Wi-Fi/Hotspot to delete songs.');
    } finally {
      setDeleting(false);
    }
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
          albumArtist: albumArtist.trim() || null,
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
        className="animate-sheet-up sm:animate-modal-pop w-full sm:max-w-md max-h-[90dvh] overflow-y-auto rounded-t-3xl sm:rounded-3xl bg-zinc-900 border-t sm:border border-zinc-800 p-5 sm:p-6 pb-[calc(1.5rem+env(safe-area-inset-bottom))] sm:pb-6 space-y-4 shadow-2xl"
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

        {/* Track Cover Art Upload + 1-Tap Auto-Fix Tags */}
        <div className="flex items-center gap-3.5 p-3 rounded-2xl bg-zinc-950/70 border border-zinc-800/80">
          <div className="relative shrink-0">
            <CoverArt
              coverPath={coverPath}
              title={title || track.title}
              className="w-16 h-16 rounded-2xl shadow-lg ring-1 ring-white/10"
            />
            <label
              className="absolute -bottom-1.5 -right-1.5 p-1.5 rounded-full bg-zinc-900 border border-zinc-700 text-zinc-200 hover:text-white shadow cursor-pointer transition"
              title="Upload custom song cover"
            >
              {uploadingCover ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin text-emerald-400" />
              ) : (
                <Camera className="w-3.5 h-3.5" />
              )}
              <input
                type="file"
                accept="image/png,image/jpeg,image/webp"
                onChange={(e) => void handleUploadCover(e)}
                className="hidden"
              />
            </label>
          </div>
          <div className="flex-1 min-w-0 space-y-1.5">
            <div className="text-xs font-semibold text-zinc-200 truncate">
              Cover &amp; Smart Tags
            </div>
            <button
              type="button"
              disabled={enriching}
              onClick={() => void handleAutoEnrich()}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-indigo-500/20 border border-indigo-400/40 text-indigo-200 text-xs font-semibold hover:bg-indigo-500/30 disabled:opacity-50 transition cursor-pointer"
            >
              {enriching ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
              ) : (
                <Sparkles className="w-3.5 h-3.5" />
              )}
              <span>{enriching ? 'Searching...' : 'Auto-Fix Tags & Cover'}</span>
            </button>
          </div>
        </div>

        {error && (
          <div className="flex items-center gap-2 px-3.5 py-2.5 rounded-xl bg-rose-500/10 border border-rose-500/30 text-xs text-rose-200">
            <AlertCircle className="w-4 h-4 text-rose-400 shrink-0" />
            <span>{error}</span>
          </div>
        )}

        {infoMsg && (
          <div className="flex items-center gap-2 px-3.5 py-2 rounded-xl bg-emerald-500/10 border border-emerald-500/30 text-xs text-emerald-200">
            <Check className="w-4 h-4 text-emerald-400 shrink-0" />
            <span>{infoMsg}</span>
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
            <label className="block text-xs font-medium text-zinc-400 mb-1">Artist(s) *</label>
            <input
              value={artistName}
              onChange={(e) => {
                setArtistName(e.target.value);
                if (error) setError(null);
              }}
              className="w-full px-3.5 py-2.5 rounded-xl bg-zinc-950 border border-zinc-800 focus:border-emerald-500 focus:outline-none text-[16px] sm:text-sm text-white transition"
            />
            <p className="text-[11px] text-zinc-500 mt-1">
              Separate multiple artists with commas (e.g. Future, Metro Boomin)
            </p>
          </div>

          <div>
            <label className="block text-xs font-medium text-zinc-400 mb-1">Album Artist(s)</label>
            <input
              value={albumArtist}
              onChange={(e) => setAlbumArtist(e.target.value)}
              placeholder="Optional — e.g. The Weeknd (groups collab tracks into 1 album)"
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

        {/* Delete Song Danger Zone */}
        {onDeleted && (
          <div className="pt-3 border-t border-zinc-800/80">
            {!confirmDelete ? (
              <button
                type="button"
                onClick={() => setConfirmDelete(true)}
                className="w-full inline-flex items-center justify-center gap-1.5 py-2 rounded-xl text-xs font-semibold text-rose-400 hover:bg-rose-500/10 transition cursor-pointer"
              >
                <Trash2 className="w-3.5 h-3.5" />
                Delete Song from Library
              </button>
            ) : (
              <div className="rounded-2xl bg-rose-500/10 border border-rose-500/30 p-3 space-y-2.5">
                <div className="text-xs font-semibold text-rose-200">
                  Delete &ldquo;{track.title}&rdquo;?
                </div>
                {Boolean(track.playable) && (
                  <label className="flex items-center gap-2 text-xs text-zinc-300 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={deleteFileFromDisk}
                      onChange={(e) => setDeleteFileFromDisk(e.target.checked)}
                      className="rounded accent-rose-500"
                    />
                    <span>Also permanently delete audio file from Linux disk</span>
                  </label>
                )}
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    disabled={deleting}
                    onClick={() => void handleDeleteTrack()}
                    className="flex-1 py-2 rounded-xl bg-rose-500 text-white text-xs font-bold hover:bg-rose-400 disabled:opacity-50 transition cursor-pointer"
                  >
                    {deleting ? 'Deleting...' : 'Confirm Delete'}
                  </button>
                  <button
                    type="button"
                    onClick={() => setConfirmDelete(false)}
                    className="px-3 py-2 rounded-xl bg-zinc-800 text-zinc-300 text-xs font-medium cursor-pointer"
                  >
                    Cancel
                  </button>
                </div>
              </div>
            )}
          </div>
        )}
      </form>
    </div>
  );
}
