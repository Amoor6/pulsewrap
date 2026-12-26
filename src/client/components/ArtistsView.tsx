import React, { useMemo, useState } from 'react';
import {
  ArrowLeft,
  Camera,
  CheckCircle2,
  Disc3,
  Loader2,
  MoreHorizontal,
  Play,
  Search,
  Shuffle,
  Sparkles,
  UserCheck,
  UserPlus,
  Users,
  X
} from 'lucide-react';
import type { Artist, Track } from '../types';
import { apiFetch } from '../serverConnection';
import { SongRow } from './SongRow';
import { CoverArt } from './CoverArt';
import { sortAlbumTracks } from './AlbumsView';

interface AlbumGroup {
  name: string;
  year: number | null;
  coverPath: string | null;
  tracks: Track[];
}

function formatTime(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0) return '0:00';
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${m}:${String(s).padStart(2, '0')}`;
}

export function ArtistsView({
  artists,
  tracks,
  selectedArtistId,
  onSelectArtistId,
  currentTrackId,
  isPlaying,
  offlineIds,
  onPlayTrack,
  onOpenTrackMenu,
  onQueueTrack,
  onAssignArtist,
  onLibraryChanged,
  onNotify
}: {
  artists: Artist[];
  tracks: Track[];
  selectedArtistId: number | null;
  onSelectArtistId: (id: number | null) => void;
  currentTrackId: number | null;
  isPlaying: boolean;
  offlineIds: Set<number>;
  onPlayTrack: (trackId: number, queue?: number[]) => void;
  onOpenTrackMenu: (track: Track, playlistOnly?: boolean) => void;
  onQueueTrack: (track: Track) => void;
  onAssignArtist: (track: Track) => void;
  onLibraryChanged: () => void;
  onNotify: (kind: 'success' | 'error' | 'info', text: string) => void;
}) {
  const [subTab, setSubTab] = useState<'all' | 'unassigned'>('all');
  const [search, setSearch] = useState('');
  const [artistViewMode, setArtistViewMode] = useState<'grouped' | 'all'>('grouped');
  const [fetchingCover, setFetchingCover] = useState(false);
  const [uploadingCover, setUploadingCover] = useState(false);

  const playableTracks = useMemo(
    () => tracks.filter((t) => Boolean(t.playable) || offlineIds.has(t.id)),
    [tracks, offlineIds]
  );

  const unassignedTracks = useMemo(
    () =>
      playableTracks.filter(
        (t) => !t.artist_name || t.artist_name.trim().toLowerCase() === 'unknown artist'
      ),
    [playableTracks]
  );

  const knownArtists = useMemo(() => {
    const byArtistId = new Map<number, Track[]>();
    for (const t of playableTracks) {
      const list = byArtistId.get(t.artist_id) || [];
      list.push(t);
      byArtistId.set(t.artist_id, list);
    }

    return artists
      .filter((a) => a.name.toLowerCase() !== 'unknown artist' && (byArtistId.get(a.id)?.length || 0) > 0)
      .map((a) => {
        const list = byArtistId.get(a.id) || [];
        const albumCounts = new Map<string, number>();
        for (const t of list) {
          if (t.album?.trim()) {
            const key = t.album.trim().toLowerCase();
            albumCounts.set(key, (albumCounts.get(key) || 0) + 1);
          }
        }
        const albumCount = Array.from(albumCounts.values()).filter((c) => c >= 2).length;
        const fallbackCover = a.image_path || list.find((t) => t.cover_path)?.cover_path || null;
        return {
          ...a,
          displayCover: fallbackCover,
          playableCount: list.length,
          albumCount
        };
      })
      .filter((a) => !search.trim() || a.name.toLowerCase().includes(search.toLowerCase()));
  }, [artists, playableTracks, search]);

  const selectedArtist = useMemo(
    () => artists.find((a) => a.id === selectedArtistId) || null,
    [artists, selectedArtistId]
  );

  const artistTracks = useMemo(() => {
    if (!selectedArtist) return [];
    return playableTracks.filter((t) => t.artist_id === selectedArtist.id);
  }, [playableTracks, selectedArtist]);

  const { albums, singles } = useMemo(() => {
    const byAlbum = new Map<string, Track[]>();
    const noAlbum: Track[] = [];

    for (const t of artistTracks) {
      const alb = t.album?.trim();
      if (!alb) {
        noAlbum.push(t);
      } else {
        const key = alb.toLowerCase();
        const arr = byAlbum.get(key) || [];
        arr.push(t);
        byAlbum.set(key, arr);
      }
    }

    const albumList: AlbumGroup[] = [];
    const singleList: Track[] = [...noAlbum];

    for (const group of byAlbum.values()) {
      if (group.length >= 2) {
        const sortedGroup = sortAlbumTracks(group);
        albumList.push({
          name: sortedGroup[0].album || 'Album',
          year: sortedGroup.find((t) => t.release_year)?.release_year || null,
          coverPath: sortedGroup.find((t) => t.cover_path)?.cover_path || null,
          tracks: sortedGroup
        });
      } else {
        singleList.push(...group);
      }
    }

    albumList.sort((a, b) => (b.year || 0) - (a.year || 0) || a.name.localeCompare(b.name));
    return { albums: albumList, singles: singleList };
  }, [artistTracks]);

  const handleAutoFetchCover = async (artist: Artist) => {
    setFetchingCover(true);
    try {
      const res = await apiFetch(`/api/artists/${artist.id}/cover/auto`, { method: 'POST' });
      const json = (await res.json()) as { ok: boolean; error?: string; source?: string };
      if (!res.ok || !json.ok) {
        onNotify('info', json.error || 'No cover found online — you can upload one.');
        return;
      }
      onLibraryChanged();
      onNotify(
        'success',
        json.source === 'online'
          ? `Fetched cover art for ${artist.name}`
          : `Set cover from ${artist.name}'s tracks`
      );
    } catch {
      onNotify('error', 'Connect to Wi-Fi to fetch artist cover.');
    } finally {
      setFetchingCover(false);
    }
  };

  const handleUploadCover = async (artist: Artist, e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setUploadingCover(true);
    try {
      const fd = new FormData();
      fd.append('file', file);
      const res = await apiFetch(`/api/artists/${artist.id}/cover`, { method: 'POST', body: fd });
      if (!res.ok) {
        onNotify('error', 'Failed to upload artist cover.');
        return;
      }
      onLibraryChanged();
      onNotify('success', `Updated cover for ${artist.name}`);
    } catch {
      onNotify('error', 'Connect to Wi-Fi to upload cover.');
    } finally {
      setUploadingCover(false);
      e.target.value = '';
    }
  };

  // === Unified Single Artist Page ===
  if (selectedArtist) {
    const displayCover =
      selectedArtist.image_path || artistTracks.find((t) => t.cover_path)?.cover_path || null;
    const allIds = artistTracks.map((t) => t.id);

    const playShuffle = () => {
      if (!allIds.length) return;
      const shuffled = [...allIds].sort(() => Math.random() - 0.5);
      onPlayTrack(shuffled[0], shuffled);
    };

    const renderTrackRow = (track: Track, queueIds: number[]) => {
      const active = currentTrackId === track.id;
      const cached = offlineIds.has(track.id);
      return (
        <SongRow
          key={track.id}
          onPlay={() => onPlayTrack(track.id, queueIds)}
          onQueue={() => onQueueTrack(track)}
          onPlaylist={() => onOpenTrackMenu(track, true)}
          onMenu={() => onOpenTrackMenu(track)}
          className={`flex items-center gap-3 p-2.5 rounded-2xl border transition cursor-pointer min-w-0 ${
            active
              ? 'bg-emerald-500/10 border-emerald-500/35'
              : 'bg-zinc-900/50 border-zinc-900 hover:bg-zinc-900 hover:border-zinc-800'
          }`}
        >
          <div className="relative shrink-0">
            <CoverArt coverPath={track.cover_path} title={track.title} className="w-10 h-10 rounded-xl" />
            {active && isPlaying && (
              <div className="absolute inset-0 rounded-xl bg-black/55 flex items-end justify-center gap-0.5 pb-2.5">
                <span className="w-1 bg-emerald-400 rounded-full eq-bar-1" />
                <span className="w-1 bg-emerald-400 rounded-full eq-bar-2" />
                <span className="w-1 bg-emerald-400 rounded-full eq-bar-3" />
              </div>
            )}
          </div>
          <div className="flex-1 min-w-0">
            <div className="flex items-center gap-1.5 min-w-0">
              <span className={`text-sm font-semibold truncate ${active ? 'text-emerald-400' : 'text-white'}`}>
                {track.title}
              </span>
              {cached && (
                <span className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded-md bg-emerald-500/15 text-emerald-300 text-[10px] font-semibold shrink-0">
                  <CheckCircle2 className="w-2.5 h-2.5" />
                  Saved
                </span>
              )}
              {track.audio_quality && (
                <span className="px-1.5 py-0.5 rounded-md bg-zinc-800/90 text-zinc-300 text-[10px] font-semibold shrink-0">
                  {track.audio_quality}
                </span>
              )}
            </div>
            <div className="text-xs text-zinc-400 truncate flex items-center gap-1.5">
              {track.album && <span className="truncate">{track.album}</span>}
              {track.duration_sec > 0 && (
                <span className="text-zinc-500 shrink-0 tabular-nums">
                  {track.album ? '• ' : ''}
                  {formatTime(track.duration_sec)}
                </span>
              )}
              {track.play_count > 0 && (
                <span className="text-emerald-400/90 shrink-0 tabular-nums">• {track.play_count}x</span>
              )}
            </div>
          </div>
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              onOpenTrackMenu(track);
            }}
            className="p-2 rounded-xl text-zinc-500 hover:text-white cursor-pointer shrink-0"
          >
            <MoreHorizontal className="w-4 h-4" />
          </button>
        </SongRow>
      );
    };

    return (
      <div className="animate-fade-up space-y-5 min-w-0">
        <button
          type="button"
          onClick={() => onSelectArtistId(null)}
          className="inline-flex items-center gap-1.5 text-xs font-semibold text-zinc-400 hover:text-white transition cursor-pointer"
        >
          <ArrowLeft className="w-4 h-4" /> All Artists
        </button>

        {/* Artist Header Card */}
        <div className="rounded-3xl bg-gradient-to-br from-zinc-900 via-zinc-900/90 to-emerald-950/35 border border-zinc-800/90 p-4 sm:p-6">
          <div className="flex flex-col sm:flex-row items-center sm:items-end gap-4 sm:gap-5 min-w-0">
            <div className="relative shrink-0">
              <CoverArt
                coverPath={displayCover}
                title={selectedArtist.name}
                className="w-28 h-28 sm:w-32 sm:h-32 rounded-3xl shadow-2xl ring-1 ring-white/10"
              />
              <label
                className="absolute -bottom-2 -right-2 p-2 rounded-full bg-zinc-900 border border-zinc-700 text-zinc-200 hover:text-white hover:bg-zinc-800 shadow-lg cursor-pointer transition"
                title="Upload custom artist cover"
              >
                {uploadingCover ? (
                  <Loader2 className="w-4 h-4 animate-spin text-emerald-400" />
                ) : (
                  <Camera className="w-4 h-4" />
                )}
                <input
                  type="file"
                  accept="image/png,image/jpeg,image/webp"
                  onChange={(e) => void handleUploadCover(selectedArtist, e)}
                  className="hidden"
                />
              </label>
            </div>

            <div className="flex-1 text-center sm:text-left min-w-0 space-y-2">
              <div className="text-[11px] font-semibold uppercase tracking-widest text-emerald-400">
                Artist
              </div>
              <h2 className="text-2xl sm:text-3xl font-black text-white truncate">
                {selectedArtist.name}
              </h2>
              <p className="text-xs text-zinc-400">
                {artistTracks.length} {artistTracks.length === 1 ? 'song' : 'songs'}
                {albums.length > 0 && ` • ${albums.length} ${albums.length === 1 ? 'album' : 'albums'}`}
                {singles.length > 0 && ` • ${singles.length} ${singles.length === 1 ? 'single' : 'singles'}`}
                {selectedArtist.play_count > 0 && ` • ${selectedArtist.play_count} plays`}
              </p>

              {/* Artist Listening Insights Pill Row */}
              {(() => {
                const totalAllPlays = artists.reduce((sum, a) => sum + (a.play_count || 0), 0);
                const sharePct =
                  totalAllPlays > 0 && selectedArtist.play_count > 0
                    ? Math.max(1, Math.round((selectedArtist.play_count / totalAllPlays) * 100))
                    : 0;
                const topTrack = [...artistTracks].sort(
                  (a, b) => b.play_count - a.play_count || b.listened_minutes - a.listened_minutes
                )[0];
                if (!selectedArtist.play_count && !selectedArtist.listened_minutes) return null;
                return (
                  <div className="flex flex-wrap items-center justify-center sm:justify-start gap-1.5 text-[11px]">
                    {selectedArtist.listened_minutes > 0 && (
                      <span className="px-2.5 py-1 rounded-xl bg-zinc-950/80 border border-zinc-800 text-zinc-300 tabular-nums">
                        {selectedArtist.listened_minutes} min listened
                      </span>
                    )}
                    {sharePct > 0 && (
                      <span className="px-2.5 py-1 rounded-xl bg-emerald-500/15 border border-emerald-500/30 text-emerald-300 font-semibold tabular-nums">
                        {sharePct}% of your plays
                      </span>
                    )}
                    {topTrack && topTrack.play_count > 0 && (
                      <span className="px-2.5 py-1 rounded-xl bg-indigo-500/15 border border-indigo-500/30 text-indigo-200 truncate max-w-[240px]">
                        #1: {topTrack.title} ({topTrack.play_count}x)
                      </span>
                    )}
                  </div>
                );
              })()}

              <div className="flex flex-wrap items-center justify-center sm:justify-start gap-2 pt-1">
                {allIds.length > 0 && (
                  <>
                    <button
                      type="button"
                      onClick={() => onPlayTrack(allIds[0], allIds)}
                      className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-emerald-500 text-zinc-950 text-xs font-bold hover:bg-emerald-400 active:scale-95 transition cursor-pointer"
                    >
                      <Play className="w-3.5 h-3.5 fill-current" /> Play All
                    </button>
                    <button
                      type="button"
                      onClick={playShuffle}
                      className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-zinc-800 text-zinc-200 text-xs font-semibold hover:bg-zinc-700 active:scale-95 transition cursor-pointer"
                    >
                      <Shuffle className="w-3.5 h-3.5" /> Shuffle
                    </button>
                  </>
                )}
                <button
                  type="button"
                  disabled={fetchingCover}
                  onClick={() => void handleAutoFetchCover(selectedArtist)}
                  className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl bg-zinc-900 border border-zinc-700/80 text-zinc-300 text-xs font-semibold hover:text-white active:scale-95 transition cursor-pointer"
                >
                  {fetchingCover ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin text-emerald-400" />
                  ) : (
                    <Sparkles className="w-3.5 h-3.5 text-emerald-400" />
                  )}
                  Auto Cover
                </button>
              </div>
            </div>
          </div>
        </div>

        {/* Grouped vs All Songs Toggle */}
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-1 bg-zinc-900/90 p-1 rounded-xl border border-zinc-800/90 text-xs">
            <button
              type="button"
              onClick={() => setArtistViewMode('grouped')}
              className={`px-3 py-1.5 rounded-lg font-semibold transition cursor-pointer ${
                artistViewMode === 'grouped' ? 'bg-zinc-800 text-white' : 'text-zinc-400'
              }`}
            >
              Albums &amp; Singles
            </button>
            <button
              type="button"
              onClick={() => setArtistViewMode('all')}
              className={`px-3 py-1.5 rounded-lg font-semibold transition cursor-pointer ${
                artistViewMode === 'all' ? 'bg-zinc-800 text-white' : 'text-zinc-400'
              }`}
            >
              All Songs ({artistTracks.length})
            </button>
          </div>
        </div>

        {artistViewMode === 'all' ? (
          <div className="space-y-1.5">
            {artistTracks.map((t) => renderTrackRow(t, allIds))}
          </div>
        ) : (
          <div className="space-y-6">
            {/* Albums Section */}
            {albums.length > 0 && (
              <div className="space-y-3">
                <h3 className="text-xs font-bold uppercase tracking-wider text-zinc-400 flex items-center gap-1.5">
                  <Disc3 className="w-3.5 h-3.5 text-indigo-400" /> Albums ({albums.length})
                </h3>
                <div className="space-y-4">
                  {albums.map((alb) => {
                    const albumQueue = alb.tracks.map((t) => t.id);
                    return (
                      <div
                        key={alb.name}
                        className="rounded-3xl bg-zinc-900/60 border border-zinc-800/80 p-3.5 sm:p-4 space-y-3"
                      >
                        <div className="flex items-center justify-between gap-3 min-w-0">
                          <div className="flex items-center gap-3 min-w-0">
                            <CoverArt
                              coverPath={alb.coverPath}
                              title={alb.name}
                              className="w-12 h-12 rounded-2xl shrink-0"
                            />
                            <div className="min-w-0">
                              <div className="text-sm sm:text-base font-bold text-white truncate">
                                {alb.name}
                              </div>
                              <div className="text-xs text-zinc-400">
                                {alb.tracks.length} tracks{alb.year ? ` • ${alb.year}` : ''}
                              </div>
                            </div>
                          </div>
                          <button
                            type="button"
                            onClick={() => onPlayTrack(albumQueue[0], albumQueue)}
                            className="p-2.5 rounded-full bg-emerald-500 text-zinc-950 hover:bg-emerald-400 active:scale-90 transition cursor-pointer shrink-0"
                            title={`Play ${alb.name}`}
                          >
                            <Play className="w-4 h-4 fill-current ml-0.5" />
                          </button>
                        </div>
                        <div className="space-y-1.5">
                          {alb.tracks.map((t) => renderTrackRow(t, albumQueue))}
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}

            {/* Singles Section */}
            {singles.length > 0 && (
              <div className="space-y-2.5">
                <h3 className="text-xs font-bold uppercase tracking-wider text-zinc-400">
                  Singles &amp; Standalone Tracks ({singles.length})
                </h3>
                <div className="space-y-1.5">
                  {singles.map((t) =>
                    renderTrackRow(
                      t,
                      singles.map((s) => s.id)
                    )
                  )}
                </div>
              </div>
            )}
          </div>
        )}
      </div>
    );
  }

  // === Main Artists Directory + Needs Artist Sub-Tab ===
  return (
    <div className="animate-fade-up space-y-4 min-w-0">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5 min-w-0">
        <div className="flex items-center gap-1 bg-zinc-900/90 p-1 rounded-2xl border border-zinc-800/90 self-start">
          <button
            type="button"
            onClick={() => setSubTab('all')}
            className={`inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-xl text-xs font-semibold transition cursor-pointer ${
              subTab === 'all' ? 'bg-emerald-500 text-zinc-950' : 'text-zinc-400 hover:text-white'
            }`}
          >
            <Users className="w-3.5 h-3.5" />
            Artists ({knownArtists.length})
          </button>
          <button
            type="button"
            onClick={() => setSubTab('unassigned')}
            className={`inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-xl text-xs font-semibold transition cursor-pointer ${
              subTab === 'unassigned'
                ? 'bg-amber-500 text-zinc-950'
                : 'text-zinc-400 hover:text-white'
            }`}
          >
            <UserPlus className="w-3.5 h-3.5" />
            Needs Artist
            {unassignedTracks.length > 0 && (
              <span
                className={`px-1.5 py-0.2 rounded-full text-[10px] font-bold ${
                  subTab === 'unassigned'
                    ? 'bg-zinc-950/20 text-zinc-950'
                    : 'bg-amber-500/20 text-amber-300'
                }`}
              >
                {unassignedTracks.length}
              </span>
            )}
          </button>
        </div>

        {subTab === 'all' && (
          <div className="relative flex-1 sm:max-w-xs min-w-0">
            <Search className="w-4 h-4 text-zinc-500 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Filter artists..."
              className="w-full pl-10 pr-8 py-2 rounded-2xl bg-zinc-900/90 border border-zinc-800/90 text-[16px] sm:text-sm text-white placeholder-zinc-500 focus:outline-none focus:border-emerald-500"
            />
            {search && (
              <button
                type="button"
                onClick={() => setSearch('')}
                className="absolute right-2.5 top-1/2 -translate-y-1/2 text-zinc-500 hover:text-white cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            )}
          </div>
        )}
      </div>

      {subTab === 'unassigned' ? (
        !unassignedTracks.length ? (
          <div className="rounded-3xl bg-zinc-900/50 border border-zinc-800/70 p-8 text-center space-y-2">
            <UserCheck className="w-8 h-8 text-emerald-400 mx-auto" />
            <p className="text-sm font-bold text-white">All tracks have an artist!</p>
            <p className="text-xs text-zinc-400">
              Every song in your library is organized into its unified artist profile.
            </p>
          </div>
        ) : (
          <div className="space-y-2">
            <p className="text-xs text-zinc-400 px-1">
              Assign these tracks to an existing artist or create a new artist in one tap.
            </p>
            {unassignedTracks.map((track) => (
              <SongRow
                key={track.id}
                onPlay={() => onPlayTrack(track.id)}
                onQueue={() => onQueueTrack(track)}
                onPlaylist={() => onOpenTrackMenu(track, true)}
                onMenu={() => onOpenTrackMenu(track)}
                className="flex items-center gap-3 p-2.5 rounded-2xl bg-zinc-900/60 border border-zinc-800/80 min-w-0"
              >
                <div className="shrink-0">
                  <CoverArt coverPath={track.cover_path} title={track.title} className="w-11 h-11 rounded-xl" />
                </div>
                <div className="flex-1 min-w-0">
                  <div className="text-sm font-semibold text-white truncate">{track.title}</div>
                  <div className="text-xs text-amber-300/80 truncate">Unknown Artist</div>
                </div>
                <button
                  type="button"
                  onClick={(event) => {
                    event.stopPropagation();
                    onAssignArtist(track);
                  }}
                  className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl bg-emerald-500/15 border border-emerald-500/35 text-emerald-300 text-xs font-semibold hover:bg-emerald-500/25 active:scale-95 transition cursor-pointer shrink-0"
                >
                  <UserPlus className="w-3.5 h-3.5" /> Assign
                </button>
              </SongRow>
            ))}
          </div>
        )
      ) : !knownArtists.length ? (
        <div className="rounded-3xl bg-zinc-900/50 border border-zinc-800/70 p-8 text-center space-y-2">
          <Users className="w-8 h-8 text-zinc-500 mx-auto" />
          <p className="text-sm font-semibold text-white">No artists found</p>
          <p className="text-xs text-zinc-400">
            Artists are automatically created from your music tags or assigned in Needs Artist.
          </p>
        </div>
      ) : (
        <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 gap-3">
          {knownArtists.map((artist) => (
            <button
              key={artist.id}
              type="button"
              onClick={() => onSelectArtistId(artist.id)}
              className="group text-left rounded-3xl bg-zinc-900/60 border border-zinc-800/80 hover:border-zinc-700 hover:bg-zinc-900 p-3 space-y-2.5 transition active:scale-[0.98] cursor-pointer min-w-0"
            >
              <div className="aspect-square w-full overflow-hidden rounded-2xl">
                <CoverArt
                  coverPath={artist.displayCover}
                  title={artist.name}
                  className="w-full h-full rounded-2xl group-hover:scale-105 transition-transform duration-300"
                />
              </div>
              <div className="min-w-0">
                <div className="text-sm font-bold text-white truncate">{artist.name}</div>
                <div className="text-[11px] text-zinc-400 truncate mt-0.5">
                  {artist.playableCount} {artist.playableCount === 1 ? 'song' : 'songs'}
                  {artist.albumCount > 0 && ` • ${artist.albumCount} ${artist.albumCount === 1 ? 'album' : 'albums'}`}
                </div>
              </div>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
