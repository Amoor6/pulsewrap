import React, { useMemo, useState } from 'react';
import {
  ArrowLeft,
  CheckCircle2,
  Disc3,
  HardDriveDownload,
  MoreHorizontal,
  Pencil,
  Play,
  Search,
  Shuffle,
  X
} from 'lucide-react';
import type { Artist, ArtistRef, Track } from '../types';
import { CoverArt } from './CoverArt';
import { EditAlbumModal } from './EditAlbumModal';
import { SongRow } from './SongRow';

interface AlbumSummary {
  key: string;
  name: string;
  artistName: string;
  albumArtists: ArtistRef[];
  year: number | null;
  coverPath: string | null;
  tracks: Track[];
  totalDurationSec: number;
}

export function getAlbumGrouping(track: Track): {
  key: string;
  albumName: string;
  albumArtists: ArtistRef[];
  displayArtistName: string;
} | null {
  const alb = track.album?.trim();
  if (!alb) return null;
  const albumArtists: ArtistRef[] = track.album_artists?.length
    ? track.album_artists
    : track.artists?.length
      ? track.artists
      : [{ id: track.artist_id, name: track.artist_name }];
  const sortedIds = albumArtists
    .map((a) => a.id)
    .sort((a, b) => a - b)
    .join(',');
  return {
    key: `${alb.toLowerCase()}::${sortedIds}`,
    albumName: alb,
    albumArtists,
    displayArtistName: albumArtists.map((a) => a.name).join(', ')
  };
}

function formatTime(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0) return '0:00';
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${m}:${String(s).padStart(2, '0')}`;
}

function formatAlbumDuration(sec: number): string {
  const mins = Math.round(sec / 60);
  if (mins < 60) return `${mins} min`;
  const h = Math.floor(mins / 60);
  const rem = mins % 60;
  return rem ? `${h}h ${rem}m` : `${h}h`;
}

export function sortAlbumTracks(tracks: Track[]): Track[] {
  return [...tracks].sort((a, b) => {
    const discA = a.disc_number ?? 1;
    const discB = b.disc_number ?? 1;
    if (discA !== discB) return discA - discB;
    const numA = a.track_number ?? 9999;
    const numB = b.track_number ?? 9999;
    if (numA !== numB) return numA - numB;
    return a.title.localeCompare(b.title);
  });
}

export function AlbumsView({
  tracks,
  artists,
  currentTrackId,
  isPlaying,
  offlineIds,
  onPlayTrack,
  onOpenTrackMenu,
  onQueueTrack,
  onDownloadAlbum,
  onSelectArtist,
  onLibraryChanged,
  onNotify
}: {
  tracks: Track[];
  artists: Artist[];
  currentTrackId: number | null;
  isPlaying: boolean;
  offlineIds: Set<number>;
  onPlayTrack: (trackId: number, queue?: number[]) => void;
  onOpenTrackMenu: (track: Track, playlistOnly?: boolean) => void;
  onQueueTrack: (track: Track) => void;
  onDownloadAlbum: (tracks: Track[]) => void;
  onSelectArtist?: (artistId: number) => void;
  onLibraryChanged: () => void;
  onNotify: (kind: 'success' | 'error' | 'info', text: string) => void;
}) {
  const [selectedAlbumKey, setSelectedAlbumKey] = useState<string | null>(null);
  const [search, setSearch] = useState('');
  const [editingAlbum, setEditingAlbum] = useState(false);

  const albums = useMemo(() => {
    const byKey = new Map<string, { meta: NonNullable<ReturnType<typeof getAlbumGrouping>>; list: Track[] }>();
    for (const t of tracks) {
      const grp = getAlbumGrouping(t);
      if (!grp) continue;
      const entry = byKey.get(grp.key) || { meta: grp, list: [] };
      entry.list.push(t);
      byKey.set(grp.key, entry);
    }

    const result: AlbumSummary[] = [];
    for (const [key, { meta, list }] of byKey.entries()) {
      const sorted = sortAlbumTracks(list);
      const totalDurationSec = sorted.reduce((acc, t) => acc + (t.duration_sec || 0), 0);
      result.push({
        key,
        name: sorted[0].album || meta.albumName,
        artistName: meta.displayArtistName,
        albumArtists: meta.albumArtists,
        year: sorted.find((t) => t.release_year)?.release_year ?? null,
        coverPath: sorted.find((t) => t.cover_path)?.cover_path ?? null,
        tracks: sorted,
        totalDurationSec
      });
    }

    return result.sort(
      (a, b) => b.tracks.length - a.tracks.length || a.name.localeCompare(b.name)
    );
  }, [tracks]);

  const filteredAlbums = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return albums;
    return albums.filter(
      (a) => a.name.toLowerCase().includes(q) || a.artistName.toLowerCase().includes(q)
    );
  }, [albums, search]);

  const selectedAlbum = useMemo(
    () => (selectedAlbumKey ? albums.find((a) => a.key === selectedAlbumKey) || null : null),
    [albums, selectedAlbumKey]
  );

  if (selectedAlbum) {
    const ids = selectedAlbum.tracks.map((t) => t.id);
    const undownloaded = selectedAlbum.tracks.filter(
      (t) => t.playable && !offlineIds.has(t.id)
    ).length;

    return (
      <div className="animate-fade-up space-y-4 min-w-0">
        <button
          type="button"
          onClick={() => setSelectedAlbumKey(null)}
          className="inline-flex items-center gap-1.5 text-xs font-semibold text-zinc-400 hover:text-white transition cursor-pointer"
        >
          <ArrowLeft className="w-4 h-4" /> All Albums
        </button>

        <div className="rounded-3xl bg-gradient-to-b from-zinc-900 via-zinc-900/90 to-zinc-950/95 border border-zinc-800/90 p-5 sm:p-7 flex flex-col sm:flex-row items-center sm:items-end gap-5 sm:gap-6 min-w-0">
          <CoverArt
            coverPath={selectedAlbum.coverPath}
            title={selectedAlbum.name}
            className="w-44 h-44 sm:w-52 sm:h-52 rounded-3xl shadow-2xl ring-1 ring-white/15 mx-auto sm:mx-0 shrink-0"
          />
          <div className="flex-1 min-w-0 text-center sm:text-left space-y-2.5 w-full">
            <div className="text-[11px] font-semibold uppercase tracking-widest text-emerald-400">
              Album {selectedAlbum.year ? `• ${selectedAlbum.year}` : ''}
            </div>
            <h2 className="text-2xl sm:text-3xl font-black text-white leading-tight break-words">
              {selectedAlbum.name}
            </h2>
            <div className="flex flex-wrap items-center justify-center sm:justify-start gap-1.5">
              {selectedAlbum.albumArtists.map((aa) =>
                onSelectArtist ? (
                  <button
                    key={aa.id}
                    type="button"
                    onClick={() => onSelectArtist(aa.id)}
                    className="inline-flex items-center px-2.5 py-1 rounded-full bg-zinc-950/80 border border-zinc-700/80 text-xs font-semibold text-zinc-200 hover:border-emerald-500/40 hover:text-emerald-200 transition cursor-pointer"
                  >
                    {aa.name}
                  </button>
                ) : (
                  <span
                    key={aa.id}
                    className="inline-flex items-center px-2.5 py-1 rounded-full bg-zinc-950/80 border border-zinc-700/80 text-xs font-semibold text-zinc-200"
                  >
                    {aa.name}
                  </span>
                )
              )}
            </div>
            <div className="text-xs text-zinc-400 tabular-nums">
              {selectedAlbum.tracks.length}{' '}
              {selectedAlbum.tracks.length === 1 ? 'song' : 'songs'} •{' '}
              {formatAlbumDuration(selectedAlbum.totalDurationSec)}
            </div>

            <div className="flex flex-wrap items-center justify-center sm:justify-start gap-2 pt-1.5">
              <button
                type="button"
                onClick={() => ids.length && onPlayTrack(ids[0], ids)}
                className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-emerald-500 text-zinc-950 text-xs font-bold hover:bg-emerald-400 active:scale-95 transition cursor-pointer"
              >
                <Play className="w-3.5 h-3.5 fill-current" /> Play Album
              </button>
              <button
                type="button"
                onClick={() => {
                  const shuffled = [...ids].sort(() => Math.random() - 0.5);
                  if (shuffled.length) onPlayTrack(shuffled[0], shuffled);
                }}
                className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl bg-zinc-950 border border-zinc-700 text-zinc-200 text-xs font-semibold hover:text-white transition cursor-pointer"
              >
                <Shuffle className="w-3.5 h-3.5" /> Shuffle
              </button>
              <button
                type="button"
                disabled={undownloaded === 0}
                onClick={() => onDownloadAlbum(selectedAlbum.tracks)}
                className={`inline-flex items-center gap-1.5 px-3 py-2 rounded-xl text-xs font-semibold border transition cursor-pointer ${
                  undownloaded === 0
                    ? 'bg-emerald-500/15 border-emerald-500/35 text-emerald-300'
                    : 'bg-zinc-950 border-cyan-500/35 text-cyan-300 hover:bg-zinc-800'
                }`}
              >
                {undownloaded === 0 ? (
                  <CheckCircle2 className="w-3.5 h-3.5" />
                ) : (
                  <HardDriveDownload className="w-3.5 h-3.5" />
                )}
                <span>{undownloaded === 0 ? 'Saved Offline' : `Save Album (${undownloaded})`}</span>
              </button>
              <button
                type="button"
                onClick={() => setEditingAlbum(true)}
                className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl bg-zinc-950 border border-zinc-700 text-zinc-200 text-xs font-semibold hover:text-white hover:bg-zinc-800 transition cursor-pointer"
              >
                <Pencil className="w-3.5 h-3.5 text-emerald-400" /> Edit Album
              </button>
            </div>
          </div>
        </div>

        <div className="space-y-1.5 min-w-0">
          {selectedAlbum.tracks.map((track, idx) => {
            const active = currentTrackId === track.id;
            const cached = offlineIds.has(track.id);
            const displayNum = track.track_number ?? idx + 1;
            const showTrackArtist =
              track.artist_name.trim().toLowerCase() !==
              selectedAlbum.artistName.trim().toLowerCase();
            return (
              <SongRow
                key={track.id}
                onQueue={() => onQueueTrack(track)}
                onPlaylist={() => onOpenTrackMenu(track, true)}
                onMenu={() => onOpenTrackMenu(track)}
                onPlay={() => onPlayTrack(track.id, ids)}
                className={`group flex items-center gap-3 p-2.5 rounded-2xl border transition min-w-0 cursor-pointer ${
                  active
                    ? 'bg-emerald-500/10 border-emerald-500/35'
                    : 'bg-zinc-900/45 border-zinc-900/90 hover:bg-zinc-900/90 hover:border-zinc-800'
                }`}
              >
                <span className="w-6 text-center text-xs font-bold tabular-nums text-zinc-500 shrink-0">
                  {active && isPlaying ? '▶' : displayNum}
                </span>
                <div className="flex-1 min-w-0">
                  <div className={`text-sm font-semibold truncate ${active ? 'text-emerald-400' : 'text-zinc-100'}`}>
                    {track.title}
                  </div>
                  <div className="flex items-center gap-1.5 text-xs text-zinc-400 min-w-0">
                    {showTrackArtist && (
                      <span className="truncate text-zinc-300">{track.artist_name}</span>
                    )}
                    {track.duration_sec > 0 && (
                      <span className="tabular-nums shrink-0">
                        {showTrackArtist ? '• ' : ''}
                        {formatTime(track.duration_sec)}
                      </span>
                    )}
                    {track.play_count > 0 && (
                      <span className="text-emerald-400/90 tabular-nums shrink-0">• {track.play_count}x</span>
                    )}
                    {cached && <span className="text-cyan-300 shrink-0">• Saved</span>}
                  </div>
                </div>
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    onOpenTrackMenu(track);
                  }}
                  className="p-2 rounded-xl text-zinc-500 hover:text-white cursor-pointer shrink-0"
                  title="Track options"
                >
                  <MoreHorizontal className="w-4 h-4" />
                </button>
              </SongRow>
            );
          })}
        </div>

        {editingAlbum && (
          <EditAlbumModal
            albumName={selectedAlbum.name}
            albumArtists={selectedAlbum.albumArtists}
            releaseYear={selectedAlbum.year}
            trackIds={ids}
            allArtists={artists}
            onClose={() => setEditingAlbum(false)}
            onSaved={(msg) => {
              onNotify('success', msg);
              onLibraryChanged();
            }}
          />
        )}
      </div>
    );
  }

  return (
    <div className="animate-fade-up space-y-4 min-w-0">
      <div className="relative min-w-0">
        <Search className="w-4 h-4 text-zinc-500 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
        <input
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder="Search albums or artists..."
          className="w-full pl-10 pr-9 py-2.5 rounded-2xl bg-zinc-900/90 border border-zinc-800/90 text-[16px] sm:text-sm text-white placeholder-zinc-500 focus:outline-none focus:border-emerald-500 transition"
        />
        {search && (
          <button
            type="button"
            onClick={() => setSearch('')}
            className="absolute right-3 top-1/2 -translate-y-1/2 text-zinc-500 hover:text-zinc-300 cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        )}
      </div>

      {!filteredAlbums.length ? (
        <div className="rounded-3xl bg-zinc-900/50 border border-zinc-800/70 p-8 text-center space-y-2">
          <Disc3 className="w-8 h-8 text-zinc-600 mx-auto" />
          <p className="text-sm font-semibold text-white">No albums tagged yet</p>
          <p className="text-xs text-zinc-400 max-w-sm mx-auto">
            Songs with an Album tag (or fixed with Auto-Fix Tags) appear here as playable albums.
          </p>
        </div>
      ) : (
        <div className="grid grid-cols-2 sm:grid-cols-3 gap-4 min-w-0">
          {filteredAlbums.map((alb) => {
            const allSaved = alb.tracks.every((t) => offlineIds.has(t.id));
            return (
              <button
                key={alb.key}
                type="button"
                onClick={() => setSelectedAlbumKey(alb.key)}
                className="group text-left rounded-3xl bg-zinc-900/70 border border-zinc-800/80 hover:border-zinc-600/80 hover:bg-zinc-900 p-3 space-y-2.5 transition active:scale-[0.98] cursor-pointer min-w-0 shadow-lg shadow-black/20"
              >
                <div className="relative aspect-square w-full overflow-hidden rounded-2xl ring-1 ring-white/5">
                  <CoverArt
                    coverPath={alb.coverPath}
                    title={alb.name}
                    className="w-full h-full rounded-2xl group-hover:scale-[1.03] transition-transform duration-300"
                  />
                  {allSaved && (
                    <span
                      className="absolute top-2.5 right-2.5 p-1 rounded-full bg-zinc-950/80 text-emerald-400 backdrop-blur"
                      title="Album saved offline"
                    >
                      <CheckCircle2 className="w-3.5 h-3.5" />
                    </span>
                  )}
                </div>
                <div className="min-w-0 px-0.5">
                  <div className="text-sm sm:text-[15px] font-bold text-white truncate">{alb.name}</div>
                  <div className="text-xs text-zinc-400 truncate mt-0.5">{alb.artistName}</div>
                  <div className="text-[11px] text-zinc-500 mt-0.5 tabular-nums">
                    {alb.tracks.length} {alb.tracks.length === 1 ? 'track' : 'tracks'}
                    {alb.year ? ` • ${alb.year}` : ''}
                  </div>
                </div>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
