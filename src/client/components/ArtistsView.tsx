import React, { useEffect, useMemo, useState } from 'react';
import {
  ArrowLeft,
  Camera,
  CheckCircle2,
  Disc3,
  HardDriveDownload,
  Loader2,
  MoreHorizontal,
  Pencil,
  Play,
  Search,
  Shuffle,
  Sparkles,
  UserCheck,
  UserPlus,
  Users,
  X
} from 'lucide-react';
import type { Artist, ArtistRef, Track } from '../types';
import { apiFetch } from '../serverConnection';
import { SongRow } from './SongRow';
import { CoverArt } from './CoverArt';
import { getAlbumGrouping, sortAlbumTracks } from './AlbumsView';
import { EditAlbumModal } from './EditAlbumModal';

interface AlbumGroup {
  key: string;
  name: string;
  artistName: string;
  albumArtists: ArtistRef[];
  year: number | null;
  coverPath: string | null;
  tracks: Track[];
  totalDurationSec: number;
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

function getTrackCreditedArtistIds(track: Track): number[] {
  if (track.artists?.length) return track.artists.map((a) => a.id);
  return [track.artist_id];
}

function getTrackAlbumOwnerIds(track: Track): number[] {
  if (track.album_artists?.length) return track.album_artists.map((a) => a.id);
  return getTrackCreditedArtistIds(track);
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
  onDownloadAlbum,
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
  onDownloadAlbum?: (tracks: Track[]) => void;
  onLibraryChanged: () => void;
  onNotify: (kind: 'success' | 'error' | 'info', text: string) => void;
}) {
  const [subTab, setSubTab] = useState<'all' | 'unassigned'>('all');
  const [search, setSearch] = useState('');
  const [artistViewMode, setArtistViewMode] = useState<'grouped' | 'all'>('grouped');
  const [selectedAlbumKey, setSelectedAlbumKey] = useState<string | null>(null);
  const [editingAlbum, setEditingAlbum] = useState(false);
  const [fetchingCover, setFetchingCover] = useState(false);
  const [uploadingCover, setUploadingCover] = useState(false);

  useEffect(() => {
    setSelectedAlbumKey(null);
    setEditingAlbum(false);
  }, [selectedArtistId]);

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
      for (const aid of getTrackCreditedArtistIds(t)) {
        const list = byArtistId.get(aid) || [];
        list.push(t);
        byArtistId.set(aid, list);
      }
    }

    return artists
      .filter((a) => a.name.toLowerCase() !== 'unknown artist' && (byArtistId.get(a.id)?.length || 0) > 0)
      .map((a) => {
        const list = byArtistId.get(a.id) || [];
        const ownedAlbumKeys = new Set<string>();
        const albumTrackCounts = new Map<string, number>();
        for (const t of list) {
          const grp = getAlbumGrouping(t);
          if (!grp) continue;
          albumTrackCounts.set(grp.key, (albumTrackCounts.get(grp.key) || 0) + 1);
        }
        for (const t of list) {
          const grp = getAlbumGrouping(t);
          if (!grp) continue;
          const ownerIds = getTrackAlbumOwnerIds(t);
          if (!ownerIds.includes(a.id)) continue;
          const isRealAlbum =
            (albumTrackCounts.get(grp.key) || 0) >= 2 ||
            grp.albumName.toLowerCase() !== t.title.trim().toLowerCase();
          if (isRealAlbum) ownedAlbumKeys.add(grp.key);
        }
        const fallbackCover = a.image_path || list.find((t) => t.cover_path)?.cover_path || null;
        return {
          ...a,
          displayCover: fallbackCover,
          playableCount: list.length,
          albumCount: ownedAlbumKeys.size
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
    return playableTracks.filter((t) => getTrackCreditedArtistIds(t).includes(selectedArtist.id));
  }, [playableTracks, selectedArtist]);

  const { albums, singles } = useMemo(() => {
    if (!selectedArtist) return { albums: [] as AlbumGroup[], singles: [] as Track[] };

    // Index all playable tracks by album grouping so owned albums show the complete tracklist
    const allByAlbumKey = new Map<string, { meta: NonNullable<ReturnType<typeof getAlbumGrouping>>; tracks: Track[] }>();
    for (const t of playableTracks) {
      const grp = getAlbumGrouping(t);
      if (!grp) continue;
      const entry = allByAlbumKey.get(grp.key) || { meta: grp, tracks: [] };
      entry.tracks.push(t);
      allByAlbumKey.set(grp.key, entry);
    }

    const ownedKeys = new Set<string>();
    for (const t of artistTracks) {
      const grp = getAlbumGrouping(t);
      if (!grp) continue;
      const ownerIds = getTrackAlbumOwnerIds(t);
      if (!ownerIds.includes(selectedArtist.id)) continue;
      const fullAlbum = allByAlbumKey.get(grp.key);
      const isRealAlbum =
        (fullAlbum?.tracks.length || 0) >= 2 ||
        grp.albumName.toLowerCase() !== t.title.trim().toLowerCase();
      if (isRealAlbum) {
        ownedKeys.add(grp.key);
      }
    }

    const albumList: AlbumGroup[] = [];
    for (const key of ownedKeys) {
      const entry = allByAlbumKey.get(key);
      if (!entry) continue;
      const sortedGroup = sortAlbumTracks(entry.tracks);
      albumList.push({
        key,
        name: sortedGroup[0].album || entry.meta.albumName,
        artistName: entry.meta.displayArtistName,
        albumArtists: entry.meta.albumArtists,
        year: sortedGroup.find((t) => t.release_year)?.release_year || null,
        coverPath: sortedGroup.find((t) => t.cover_path)?.cover_path || null,
        tracks: sortedGroup,
        totalDurationSec: sortedGroup.reduce((sum, t) => sum + (t.duration_sec || 0), 0)
      });
    }
    albumList.sort((a, b) => (b.year || 0) - (a.year || 0) || a.name.localeCompare(b.name));

    const singleList = artistTracks.filter((t) => {
      const grp = getAlbumGrouping(t);
      if (!grp) return true;
      return !ownedKeys.has(grp.key);
    });

    return { albums: albumList, singles: singleList };
  }, [artistTracks, playableTracks, selectedArtist]);

  const selectedAlbum = useMemo(
    () => (selectedAlbumKey ? albums.find((a) => a.key === selectedAlbumKey) || null : null),
    [albums, selectedAlbumKey]
  );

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

    const renderTrackRow = (track: Track, queueIds: number[], subtitleOverride?: string) => {
      const active = currentTrackId === track.id;
      const cached = offlineIds.has(track.id);
      const subText = subtitleOverride ?? track.album ?? '';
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
              {subText && <span className="truncate">{subText}</span>}
              {track.duration_sec > 0 && (
                <span className="text-zinc-500 shrink-0 tabular-nums">
                  {subText ? '• ' : ''}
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

    // === Album Drill-Down View Inside Artist Profile ===
    if (selectedAlbum) {
      const albumQueue = selectedAlbum.tracks.map((t) => t.id);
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
            <ArrowLeft className="w-4 h-4" /> Back to {selectedArtist.name}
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
                {selectedAlbum.albumArtists.map((aa) => (
                  <button
                    key={aa.id}
                    type="button"
                    onClick={() => onSelectArtistId(aa.id)}
                    className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-xs font-semibold border transition cursor-pointer ${
                      aa.id === selectedArtist.id
                        ? 'bg-emerald-500/15 border-emerald-500/35 text-emerald-200'
                        : 'bg-zinc-950/80 border-zinc-700/80 text-zinc-200 hover:border-emerald-500/40 hover:text-emerald-200'
                    }`}
                  >
                    {aa.name}
                  </button>
                ))}
              </div>
              <div className="text-xs text-zinc-400 tabular-nums">
                {selectedAlbum.tracks.length}{' '}
                {selectedAlbum.tracks.length === 1 ? 'song' : 'songs'} •{' '}
                {formatAlbumDuration(selectedAlbum.totalDurationSec)}
              </div>

              <div className="flex flex-wrap items-center justify-center sm:justify-start gap-2 pt-1.5">
                <button
                  type="button"
                  onClick={() => albumQueue.length && onPlayTrack(albumQueue[0], albumQueue)}
                  className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-emerald-500 text-zinc-950 text-xs font-bold hover:bg-emerald-400 active:scale-95 transition cursor-pointer"
                >
                  <Play className="w-3.5 h-3.5 fill-current" /> Play Album
                </button>
                <button
                  type="button"
                  onClick={() => {
                    const shuffled = [...albumQueue].sort(() => Math.random() - 0.5);
                    if (shuffled.length) onPlayTrack(shuffled[0], shuffled);
                  }}
                  className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl bg-zinc-950 border border-zinc-700 text-zinc-200 text-xs font-semibold hover:text-white transition cursor-pointer"
                >
                  <Shuffle className="w-3.5 h-3.5" /> Shuffle
                </button>
                {onDownloadAlbum && (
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
                    <span>
                      {undownloaded === 0 ? 'Saved Offline' : `Save Album (${undownloaded})`}
                    </span>
                  </button>
                )}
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
                  onPlay={() => onPlayTrack(track.id, albumQueue)}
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
              trackIds={albumQueue}
              allArtists={artists}
              onClose={() => setEditingAlbum(false)}
              onSaved={(msg) => {
                onNotify('success', msg);
                setSelectedAlbumKey(null);
                onLibraryChanged();
              }}
            />
          )}
        </div>
      );
    }

    // Use track-level play sum so multi-artist plays don't inflate the denominator
    const totalTrackPlays = tracks.reduce((sum, t) => sum + (t.play_count || 0), 0);
    const sharePct =
      totalTrackPlays > 0 && selectedArtist.play_count > 0
        ? Math.min(100, Math.max(1, Math.round((selectedArtist.play_count / totalTrackPlays) * 100)))
        : 0;
    const topTrack = [...artistTracks].sort(
      (a, b) => b.play_count - a.play_count || b.listened_minutes - a.listened_minutes
    )[0];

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
                {singles.length > 0 && ` • ${singles.length} ${singles.length === 1 ? 'single/feature' : 'singles & features'}`}
                {selectedArtist.play_count > 0 && ` • ${selectedArtist.play_count} plays`}
              </p>

              {(selectedArtist.play_count > 0 || selectedArtist.listened_minutes > 0) && (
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
              )}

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
            {/* Clean Spotify-Style Albums Card Grid */}
            {albums.length > 0 && (
              <div className="space-y-3.5">
                <h3 className="text-xs font-bold uppercase tracking-wider text-zinc-400 flex items-center gap-1.5">
                  <Disc3 className="w-3.5 h-3.5 text-indigo-400" /> Albums ({albums.length})
                </h3>
                <div className="grid grid-cols-2 sm:grid-cols-3 gap-4 min-w-0">
                  {albums.map((alb) => {
                    const albumQueue = alb.tracks.map((t) => t.id);
                    const allSaved = alb.tracks.every((t) => offlineIds.has(t.id));
                    const isJoint = alb.albumArtists.length > 1;
                    const coArtists = alb.albumArtists.filter((aa) => aa.id !== selectedArtist.id);
                    return (
                      <div
                        key={alb.key}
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
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              if (albumQueue.length) onPlayTrack(albumQueue[0], albumQueue);
                            }}
                            className="absolute bottom-2.5 right-2.5 p-2.5 rounded-full bg-emerald-500 text-zinc-950 shadow-xl hover:bg-emerald-400 active:scale-90 transition sm:opacity-0 sm:group-hover:opacity-100 cursor-pointer"
                            title={`Play ${alb.name}`}
                          >
                            <Play className="w-4 h-4 fill-current ml-0.5" />
                          </button>
                        </div>
                        <div className="min-w-0 px-0.5">
                          <div className="text-sm sm:text-[15px] font-bold text-white truncate">
                            {alb.name}
                          </div>
                          <div className="text-xs text-zinc-400 truncate mt-0.5 tabular-nums">
                            {alb.year ? `${alb.year} • ` : ''}
                            {alb.tracks.length} {alb.tracks.length === 1 ? 'track' : 'tracks'}
                          </div>
                          {isJoint && (
                            <div className="flex flex-wrap items-center gap-1 mt-1.5">
                              {coArtists.map((ca) => (
                                <button
                                  key={ca.id}
                                  type="button"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    onSelectArtistId(ca.id);
                                  }}
                                  className="inline-flex items-center px-2 py-0.5 rounded-full bg-emerald-500/15 border border-emerald-500/30 text-[10px] font-semibold text-emerald-200 hover:bg-emerald-500/25 transition cursor-pointer truncate max-w-full"
                                  title={`Open ${ca.name} profile`}
                                >
                                  with {ca.name}
                                </button>
                              ))}
                            </div>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}

            {/* Singles & Features Section */}
            {singles.length > 0 && (
              <div className={`space-y-3 ${albums.length > 0 ? 'pt-6 border-t border-zinc-800/80' : ''}`}>
                <h3 className="text-xs font-bold uppercase tracking-wider text-zinc-400">
                  Singles &amp; Features ({singles.length})
                </h3>
                <div className="space-y-1.5">
                  {singles.map((t) => {
                    const isCollab = (t.artists?.length || 1) > 1;
                    const sub = isCollab
                      ? t.album
                        ? `${t.artist_name} • ${t.album}`
                        : t.artist_name
                      : t.album || '';
                    return renderTrackRow(
                      t,
                      singles.map((s) => s.id),
                      sub
                    );
                  })}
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
