import React, { useEffect, useRef, useState } from 'react';
import {
  Check,
  ChevronLeft,
  ChevronRight,
  Download,
  Flame,
  ListPlus,
  Share2,
  Sparkles,
  Volume2,
  VolumeX,
  X
} from 'lucide-react';
import type { WrappedPeriodsResponse, WrappedReport } from '../types';
import { apiFetch, apiUrl } from '../serverConnection';
import { getOfflineAudioEntry } from '../offlineDb';
import { CoverArt } from './CoverArt';

const SLIDE_GRADIENTS = [
  'from-emerald-950 via-zinc-950 to-teal-950',
  'from-indigo-950 via-zinc-950 to-violet-950',
  'from-pink-950 via-zinc-950 to-rose-950',
  'from-amber-950 via-zinc-950 to-orange-950',
  'from-cyan-950 via-zinc-950 to-blue-950',
  'from-fuchsia-950 via-zinc-950 to-purple-950',
  'from-emerald-950 via-indigo-950 to-pink-950'
];

function drawRoundedRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number
) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

async function generateWrappedPngBlob(report: WrappedReport): Promise<Blob> {
  const canvas = document.createElement('canvas');
  canvas.width = 1080;
  canvas.height = 1920;
  const ctx = canvas.getContext('2d')!;

  const bg = ctx.createLinearGradient(0, 0, 1080, 1920);
  bg.addColorStop(0, '#052e2b');
  bg.addColorStop(0.45, '#09090b');
  bg.addColorStop(1, '#2e1065');
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, 1080, 1920);

  const orb1 = ctx.createRadialGradient(920, 220, 20, 920, 220, 460);
  orb1.addColorStop(0, 'rgba(16, 185, 129, 0.35)');
  orb1.addColorStop(1, 'rgba(16, 185, 129, 0)');
  ctx.fillStyle = orb1;
  ctx.fillRect(0, 0, 1080, 900);

  const orb2 = ctx.createRadialGradient(160, 1650, 20, 160, 1650, 520);
  orb2.addColorStop(0, 'rgba(236, 72, 153, 0.3)');
  orb2.addColorStop(1, 'rgba(236, 72, 153, 0)');
  ctx.fillStyle = orb2;
  ctx.fillRect(0, 950, 1080, 970);

  ctx.fillStyle = '#34d399';
  ctx.font = 'bold 30px system-ui, -apple-system, sans-serif';
  ctx.fillText('PULSEWRAP • PERSONAL MUSIC VAULT', 84, 128);

  ctx.fillStyle = '#ffffff';
  ctx.font = '900 72px system-ui, -apple-system, sans-serif';
  ctx.fillText(report.periodTitle, 84, 220);

  drawRoundedRect(ctx, 84, 276, 912, 230, 38);
  ctx.fillStyle = 'rgba(24, 24, 27, 0.82)';
  ctx.fill();
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.12)';
  ctx.lineWidth = 3;
  ctx.stroke();

  ctx.fillStyle = '#a1a1aa';
  ctx.font = '600 28px system-ui, sans-serif';
  ctx.fillText('MINUTES LISTENED', 132, 344);
  ctx.fillText('TOTAL PLAYS', 560, 344);

  ctx.fillStyle = '#34d399';
  ctx.font = '900 76px system-ui, sans-serif';
  ctx.fillText(`${report.totals.totalMinutes.toLocaleString()}`, 132, 438);

  ctx.fillStyle = '#818cf8';
  ctx.fillText(`${report.totals.totalPlays.toLocaleString()}`, 560, 438);

  ctx.fillStyle = '#d4d4d8';
  ctx.font = '500 26px system-ui, sans-serif';
  ctx.fillText(
    `${report.totals.uniqueArtists} Artists • ${report.totals.uniqueTracks} Songs • ${report.streaks.longestStreakDays}-Day Best Streak`,
    132,
    482
  );

  drawRoundedRect(ctx, 84, 548, 912, 470, 38);
  ctx.fillStyle = 'rgba(24, 24, 27, 0.78)';
  ctx.fill();
  ctx.stroke();

  ctx.fillStyle = '#f472b6';
  ctx.font = 'bold 30px system-ui, sans-serif';
  ctx.fillText('TOP ARTISTS', 132, 616);

  report.topArtists.slice(0, 5).forEach((artist, i) => {
    const y = 684 + i * 64;
    ctx.fillStyle = '#71717a';
    ctx.font = 'bold 32px system-ui, sans-serif';
    ctx.fillText(`#${i + 1}`, 132, y);

    ctx.fillStyle = '#ffffff';
    ctx.font = 'bold 34px system-ui, sans-serif';
    const trunc = artist.name.length > 26 ? `${artist.name.slice(0, 25)}…` : artist.name;
    ctx.fillText(trunc, 200, y);

    ctx.fillStyle = '#a1a1aa';
    ctx.font = '600 26px system-ui, sans-serif';
    ctx.textAlign = 'right';
    ctx.fillText(`${artist.plays} plays • ${artist.minutes}m`, 948, y);
    ctx.textAlign = 'left';
  });

  drawRoundedRect(ctx, 84, 1058, 912, 490, 38);
  ctx.fillStyle = 'rgba(24, 24, 27, 0.78)';
  ctx.fill();
  ctx.stroke();

  ctx.fillStyle = '#38bdf8';
  ctx.font = 'bold 30px system-ui, sans-serif';
  ctx.fillText('TOP SONGS', 132, 1126);

  report.topTracks.slice(0, 5).forEach((track, i) => {
    const y = 1194 + i * 68;
    ctx.fillStyle = '#71717a';
    ctx.font = 'bold 32px system-ui, sans-serif';
    ctx.fillText(`#${i + 1}`, 132, y);

    ctx.fillStyle = '#ffffff';
    ctx.font = 'bold 32px system-ui, sans-serif';
    const label = `${track.title} — ${track.artist_name}`;
    const trunc = label.length > 32 ? `${label.slice(0, 31)}…` : label;
    ctx.fillText(trunc, 200, y);

    ctx.fillStyle = '#a1a1aa';
    ctx.font = '600 26px system-ui, sans-serif';
    ctx.textAlign = 'right';
    ctx.fillText(`${track.plays} plays`, 948, y);
    ctx.textAlign = 'left';
  });

  drawRoundedRect(ctx, 84, 1588, 912, 200, 38);
  ctx.fillStyle = 'rgba(16, 185, 129, 0.14)';
  ctx.fill();
  ctx.strokeStyle = 'rgba(52, 211, 153, 0.35)';
  ctx.stroke();

  ctx.fillStyle = '#34d399';
  ctx.font = 'bold 26px system-ui, sans-serif';
  ctx.fillText('LISTENING AURA & HABITS', 132, 1648);

  ctx.fillStyle = '#ffffff';
  ctx.font = 'bold 40px system-ui, sans-serif';
  ctx.fillText(report.persona.title, 132, 1706);

  ctx.fillStyle = '#d4d4d8';
  ctx.font = '500 26px system-ui, sans-serif';
  const topGenre = report.topGenres[0]?.genre || 'Mixed Vault';
  ctx.fillText(
    `Top Genre: ${topGenre}  •  ${report.totals.offlinePercent}% Offline Listening`,
    132,
    1754
  );

  ctx.fillStyle = '#71717a';
  ctx.font = '600 24px system-ui, sans-serif';
  ctx.textAlign = 'center';
  ctx.fillText('PulseWrap • Self-Hosted Offline + Online Music Wrapped', 540, 1856);
  ctx.textAlign = 'left';

  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (blob) resolve(blob);
      else reject(new Error('Canvas export failed'));
    }, 'image/png');
  });
}

export function WrappedModal({
  initialPeriod,
  onClose,
  onPlaylistCreated,
  pauseMainPlayer,
  onNotify
}: {
  initialPeriod?: string;
  onClose: () => void;
  onPlaylistCreated: (playlistId: number) => void;
  pauseMainPlayer: () => void;
  onNotify: (kind: 'success' | 'error' | 'info', text: string) => void;
}) {
  const [periodsData, setPeriodsData] = useState<WrappedPeriodsResponse | null>(null);
  const [selectedPeriod, setSelectedPeriod] = useState<string>(initialPeriod || '');
  const [report, setReport] = useState<WrappedReport | null>(null);
  const [slideIdx, setSlideIdx] = useState(0);
  const [muted, setMuted] = useState(false);
  const [playlistSavedId, setPlaylistSavedId] = useState<number | null>(null);
  const [exportingPng, setExportingPng] = useState(false);

  const clipAudioRef = useRef<HTMLAudioElement | null>(null);
  const clipBlobUrlRef = useRef<string | null>(null);

  useEffect(() => {
    pauseMainPlayer();
    void (async () => {
      try {
        const res = await apiFetch('/api/wrapped/periods');
        if (res.ok) {
          const json = (await res.json()) as WrappedPeriodsResponse;
          setPeriodsData(json);
          if (initialPeriod && json.periods.some((p) => p.key === initialPeriod)) {
            setSelectedPeriod(initialPeriod);
          } else {
            const firstWithData = json.periods.find((p) => p.minutes > 0) || json.periods[0];
            if (firstWithData) setSelectedPeriod(firstWithData.key);
          }
        }
      } catch {
        // ignore offline
      }
    })();

    return () => {
      if (clipAudioRef.current) clipAudioRef.current.pause();
      if (clipBlobUrlRef.current) URL.revokeObjectURL(clipBlobUrlRef.current);
    };
  }, [initialPeriod]);

  useEffect(() => {
    if (!selectedPeriod) return;
    void (async () => {
      setSlideIdx(0);
      setPlaylistSavedId(null);
      try {
        const res = await apiFetch(`/api/wrapped?period=${encodeURIComponent(selectedPeriod)}`);
        if (res.ok) {
          setReport((await res.json()) as WrappedReport);
        }
      } catch {
        // offline
      }
    })();
  }, [selectedPeriod]);

  useEffect(() => {
    const audio = clipAudioRef.current;
    if (!audio || !report) return;

    const playableTop = report.topTracks.filter((t) => t.has_file);
    if (!playableTop.length || muted) {
      audio.pause();
      return;
    }

    const chosen = playableTop[slideIdx % playableTop.length];
    let cancelled = false;

    void (async () => {
      if (clipBlobUrlRef.current) {
        URL.revokeObjectURL(clipBlobUrlRef.current);
        clipBlobUrlRef.current = null;
      }
      const offline = await getOfflineAudioEntry(chosen.id);
      if (cancelled) return;
      if (offline) {
        const url = URL.createObjectURL(offline.blob);
        clipBlobUrlRef.current = url;
        audio.src = url;
      } else {
        audio.src = apiUrl(`/api/stream/${chosen.id}`);
      }
      audio.volume = 0.55;
      const jumpSec = chosen.duration_sec > 60 ? Math.floor(chosen.duration_sec * 0.28) : 0;
      audio.onloadedmetadata = () => {
        if (jumpSec > 0 && audio.duration > jumpSec + 10) {
          audio.currentTime = jumpSec;
        }
      };
      await audio.play().catch(() => {});
    })();

    return () => {
      cancelled = true;
    };
  }, [slideIdx, report, muted]);

  const totalSlides = 7;
  const nextSlide = () => setSlideIdx((s) => Math.min(totalSlides - 1, s + 1));
  const prevSlide = () => setSlideIdx((s) => Math.max(0, s - 1));

  const handleSaveTopPlaylist = async () => {
    if (!report || !report.playlistTrackIds.length) return;
    try {
      const res = await apiFetch('/api/playlists/wrapped', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          periodKey: report.periodKey,
          name: `Top Songs — ${report.periodTitle}`,
          trackIds: report.playlistTrackIds
        })
      });
      if (res.ok) {
        const json = (await res.json()) as { playlistId: number };
        setPlaylistSavedId(json.playlistId);
        onNotify('success', `Saved "Top Songs — ${report.periodTitle}" playlist!`);
        onPlaylistCreated(json.playlistId);
      }
    } catch {
      onNotify('error', 'Connect to Wi-Fi to create playlist.');
    }
  };

  const handleExportCard = async (tryNativeShare: boolean) => {
    if (!report) return;
    setExportingPng(true);
    try {
      const blob = await generateWrappedPngBlob(report);
      const filename = `PulseWrap-${report.periodKey}.png`;
      const file = new File([blob], filename, { type: 'image/png' });

      if (tryNativeShare && navigator.canShare && navigator.canShare({ files: [file] })) {
        await navigator.share({
          title: report.periodTitle,
          text: `My ${report.periodTitle} — ${report.totals.totalMinutes} minutes across ${report.totals.totalPlays} plays!`,
          files: [file]
        });
        return;
      }

      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 5000);
      onNotify('success', 'Saved Wrapped summary card!');
    } catch {
      // user cancelled share sheet
    } finally {
      setExportingPng(false);
    }
  };

  const maxHourMin = Math.max(1, ...(report?.hourlyClock.map((h) => h.minutes) || [1]));

  return (
    <div className="fixed inset-0 z-[70] bg-black/95 flex items-center justify-center p-0 sm:p-4">
      <audio ref={clipAudioRef} loop />

      <div
        className={`animate-modal-pop relative w-full h-full sm:h-[88vh] sm:max-w-md sm:rounded-[2.25rem] overflow-hidden bg-gradient-to-br ${
          SLIDE_GRADIENTS[slideIdx % SLIDE_GRADIENTS.length]
        } sm:border border-white/15 shadow-2xl flex flex-col justify-between transition-colors duration-500`}
      >
        {/* Top Story Progress Bars & Header */}
        <div className="px-4 pt-[calc(0.75rem+env(safe-area-inset-top))] pb-2 space-y-3 z-20">
          <div className="flex gap-1.5">
            {Array.from({ length: totalSlides }).map((_, idx) => (
              <button
                key={idx}
                onClick={() => setSlideIdx(idx)}
                className="h-1 flex-1 rounded-full bg-white/20 overflow-hidden cursor-pointer"
              >
                <div
                  className={`h-full rounded-full transition-all duration-300 ${
                    idx <= slideIdx ? 'w-full bg-white' : 'w-0'
                  }`}
                />
              </button>
            ))}
          </div>

          <div className="flex items-center justify-between gap-2 min-w-0">
            {periodsData && periodsData.periods.length > 0 ? (
              <select
                value={selectedPeriod}
                onChange={(e) => setSelectedPeriod(e.target.value)}
                className="min-w-0 max-w-[65%] truncate px-3 py-1.5 rounded-xl bg-black/40 border border-white/15 text-[16px] sm:text-xs font-semibold text-white backdrop-blur-md"
              >
                {periodsData.periods.map((p) => (
                  <option key={p.key} value={p.key} className="bg-zinc-900 text-white">
                    {p.label}
                  </option>
                ))}
              </select>
            ) : (
              <span className="text-xs font-semibold text-zinc-300 truncate">Monthly &amp; Annual Wrapped</span>
            )}

            <div className="flex items-center gap-1.5 shrink-0">
              <button
                onClick={() => setMuted((m) => !m)}
                className="p-2 rounded-full bg-black/40 text-white/90 hover:bg-black/60 active:scale-95 transition cursor-pointer"
              >
                {muted ? <VolumeX className="w-4 h-4" /> : <Volume2 className="w-4 h-4" />}
              </button>
              <button
                onClick={onClose}
                className="p-2 rounded-full bg-black/40 text-white/90 hover:bg-black/60 active:scale-95 transition cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
          </div>
        </div>

        {/* Animated Slide Body */}
        <div
          key={`${selectedPeriod}-${slideIdx}`}
          className="animate-story-slide flex-1 px-5 py-2 flex flex-col justify-center overflow-y-auto min-w-0 z-10"
        >
          {!report || report.totals.totalMinutes === 0 ? (
            <div className="text-center space-y-4 px-2">
              <Sparkles className="w-12 h-12 text-emerald-400 mx-auto" />
              <h2 className="text-2xl font-black text-white">Your Wrapped Awaits</h2>
              <p className="text-sm text-zinc-300 leading-relaxed">
                Listen to a few tracks first — every second builds your Monthly &amp; Annual Wrapped stories.
              </p>
            </div>
          ) : (
            <>
              {slideIdx === 0 && (
                <div className="space-y-5 min-w-0">
                  <div className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-emerald-500/20 text-emerald-300 text-xs font-bold uppercase tracking-wider">
                    <Sparkles className="w-3.5 h-3.5 shrink-0" />
                    <span className="truncate">{report.periodTitle}</span>
                  </div>
                  <div>
                    <p className="text-zinc-300 text-sm font-medium">Total listening time</p>
                    <div className="text-5xl sm:text-6xl font-black text-white tracking-tight mt-1 tabular-nums">
                      {report.totals.totalMinutes.toLocaleString()}
                      <span className="text-xl sm:text-2xl font-bold text-emerald-400 ml-2">min</span>
                    </div>
                    <p className="text-xs sm:text-sm text-zinc-300 mt-2 leading-relaxed">
                      {report.totals.totalHours} hours across{' '}
                      <strong className="text-white">{report.totals.totalPlays} plays</strong> and{' '}
                      <strong className="text-white">{report.totals.daysListened} active days</strong>.
                    </p>
                  </div>

                  {report.peakDay && (
                    <div className="rounded-3xl bg-white/10 backdrop-blur-md border border-white/15 p-4 sm:p-5">
                      <div className="text-[11px] font-bold uppercase tracking-wider text-emerald-300">
                        Peak Listening Day
                      </div>
                      <div className="text-xl sm:text-2xl font-extrabold text-white mt-1">
                        {report.peakDay.day}
                      </div>
                      <div className="text-xs sm:text-sm text-zinc-200 mt-1">
                        {report.peakDay.minutes} min • {report.peakDay.plays} plays in one day
                      </div>
                    </div>
                  )}
                </div>
              )}

              {slideIdx === 1 && (
                <div className="space-y-4 min-w-0">
                  <div className="text-xs font-bold uppercase tracking-wider text-indigo-300">
                    Your #1 Artist
                  </div>
                  {report.topArtists[0] && (
                    <div className="rounded-3xl bg-white/10 border border-white/15 p-4 flex items-center gap-3.5 min-w-0">
                      <CoverArt
                        coverPath={report.topArtists[0].image_path}
                        title={report.topArtists[0].name}
                        className="w-16 h-16 sm:w-20 sm:h-20 rounded-2xl shadow-xl"
                      />
                      <div className="min-w-0 flex-1">
                        <h3 className="text-xl sm:text-2xl font-black text-white truncate">
                          {report.topArtists[0].name}
                        </h3>
                        <p className="text-xs sm:text-sm text-indigo-200 font-semibold mt-0.5 tabular-nums">
                          {report.topArtists[0].plays} plays • {report.topArtists[0].minutes} min
                        </p>
                        {report.topArtists[0].favoriteTrack && (
                          <p className="text-xs text-zinc-300 mt-1 truncate">
                            Top track: <strong>{report.topArtists[0].favoriteTrack.title}</strong>
                          </p>
                        )}
                      </div>
                    </div>
                  )}

                  <div className="space-y-2">
                    {report.topArtists.slice(1, 5).map((a, idx) => (
                      <div
                        key={a.id}
                        className="flex items-center justify-between gap-2 px-3.5 py-2.5 rounded-2xl bg-black/30 border border-white/10 min-w-0"
                      >
                        <div className="flex items-center gap-2.5 min-w-0">
                          <span className="text-xs font-black text-indigo-300 shrink-0">#{idx + 2}</span>
                          <span className="text-sm font-bold text-white truncate">{a.name}</span>
                        </div>
                        <span className="text-xs text-zinc-300 shrink-0 tabular-nums">
                          {a.plays}x • {a.minutes}m
                        </span>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {slideIdx === 2 && (
                <div className="space-y-3.5 min-w-0">
                  <div>
                    <div className="text-xs font-bold uppercase tracking-wider text-pink-300">
                      On Repeat
                    </div>
                    <h2 className="text-2xl sm:text-3xl font-black text-white mt-0.5">Your Top Songs</h2>
                  </div>

                  <div className="space-y-2">
                    {report.topTracks.map((t, idx) => (
                      <div
                        key={t.id}
                        className="flex items-center gap-3 p-2.5 rounded-2xl bg-white/10 border border-white/10 min-w-0"
                      >
                        <span className="w-5 text-sm font-black text-pink-300 shrink-0 tabular-nums">
                          #{idx + 1}
                        </span>
                        <CoverArt coverPath={t.cover_path} title={t.title} className="w-11 h-11 rounded-xl" />
                        <div className="flex-1 min-w-0">
                          <div className="text-sm font-bold text-white truncate">{t.title}</div>
                          <div className="text-xs text-zinc-300 truncate">{t.artist_name}</div>
                        </div>
                        <div className="text-right shrink-0 tabular-nums">
                          <div className="text-sm font-extrabold text-pink-300">{t.plays}x</div>
                          <div className="text-[11px] text-zinc-300">{t.minutes}m</div>
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {slideIdx === 3 && (
                <div className="space-y-5 min-w-0">
                  {report.singleDayObsession && (
                    <div className="rounded-3xl bg-white/10 border border-white/15 p-4 space-y-2.5 min-w-0">
                      <div className="text-[11px] font-bold uppercase tracking-wider text-amber-300">
                        Single-Day Obsession
                      </div>
                      <div className="flex items-center gap-3 min-w-0">
                        <CoverArt
                          coverPath={report.singleDayObsession.cover_path}
                          title={report.singleDayObsession.title}
                          className="w-14 h-14 rounded-2xl"
                        />
                        <div className="min-w-0 flex-1">
                          <div className="text-base font-black text-white truncate">
                            {report.singleDayObsession.title}
                          </div>
                          <div className="text-xs text-zinc-300 truncate">
                            {report.singleDayObsession.artist_name}
                          </div>
                          <div className="text-xs font-bold text-amber-300 mt-1">
                            {report.singleDayObsession.plays_in_day} plays on{' '}
                            {report.singleDayObsession.day}
                          </div>
                        </div>
                      </div>
                    </div>
                  )}

                  <div className="space-y-2.5 min-w-0">
                    <div className="text-xs font-bold uppercase tracking-wider text-amber-300">
                      Top Genres
                    </div>
                    {report.topGenres.map((g, i) => {
                      const topMin = report.topGenres[0]?.minutes || 1;
                      const widthPct = Math.max(15, Math.round((g.minutes / topMin) * 100));
                      return (
                        <div key={g.genre} className="space-y-1 min-w-0">
                          <div className="flex justify-between gap-2 text-xs font-semibold text-white">
                            <span className="truncate">
                              #{i + 1} {g.genre}
                            </span>
                            <span className="text-zinc-300 shrink-0 tabular-nums">{g.minutes}m</span>
                          </div>
                          <div className="h-2 rounded-full bg-black/40 overflow-hidden">
                            <div
                              style={{ width: `${widthPct}%` }}
                              className="h-full rounded-full bg-gradient-to-r from-amber-400 to-orange-500 transition-all duration-500"
                            />
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}

              {slideIdx === 4 && (
                <div className="space-y-4 min-w-0">
                  <div>
                    <div className="text-xs font-bold uppercase tracking-wider text-cyan-300">
                      Your Listening Clock
                    </div>
                    <h2 className="text-2xl sm:text-3xl font-black text-white mt-1 leading-tight">
                      {report.persona.title}
                    </h2>
                    <p className="text-xs sm:text-sm text-zinc-300 mt-1">{report.persona.subtitle}</p>
                  </div>

                  <div className="rounded-3xl bg-black/35 border border-white/10 p-4">
                    <div className="flex items-end gap-1 h-24">
                      {report.hourlyClock.map((h) => {
                        const pct = Math.max(h.minutes > 0 ? 10 : 4, Math.round((h.minutes / maxHourMin) * 100));
                        return (
                          <div
                            key={h.hour}
                            className="flex-1 h-full flex items-end"
                            title={`${h.hour}:00 — ${h.minutes} min`}
                          >
                            <div
                              style={{ height: `${pct}%` }}
                              className={`w-full rounded-t ${
                                h.minutes > 0 ? 'bg-cyan-400' : 'bg-white/10'
                              }`}
                            />
                          </div>
                        );
                      })}
                    </div>
                    <div className="flex justify-between text-[10px] text-zinc-400 mt-2 tabular-nums">
                      <span>00:00</span>
                      <span>06:00</span>
                      <span>12:00</span>
                      <span>18:00</span>
                      <span>23:00</span>
                    </div>
                  </div>

                  <div className="rounded-2xl bg-white/10 border border-white/15 p-3.5 flex items-center gap-3">
                    <Flame className="w-7 h-7 text-amber-400 shrink-0" />
                    <div className="min-w-0">
                      <div className="text-[11px] text-zinc-300 uppercase font-bold">Longest Streak</div>
                      <div className="text-lg font-black text-white">
                        {report.streaks.longestStreakDays} consecutive days
                      </div>
                    </div>
                  </div>
                </div>
              )}

              {slideIdx === 5 && (
                <div className="space-y-4 min-w-0">
                  <div>
                    <div className="text-xs font-bold uppercase tracking-wider text-fuchsia-300">
                      Everywhere You Listen
                    </div>
                    <h2 className="text-2xl sm:text-3xl font-black text-white mt-1">
                      Devices &amp; Offline Split
                    </h2>
                  </div>

                  <div className="rounded-3xl bg-white/10 border border-white/15 p-4 space-y-2">
                    <div className="flex justify-between text-xs font-bold tabular-nums">
                      <span className="text-cyan-300">Offline ({report.totals.offlinePercent}%)</span>
                      <span className="text-emerald-300">
                        Connected ({100 - report.totals.offlinePercent}%)
                      </span>
                    </div>
                    <div className="h-2.5 rounded-full bg-emerald-500/40 overflow-hidden flex">
                      <div
                        style={{ width: `${report.totals.offlinePercent}%` }}
                        className="h-full bg-cyan-400 transition-all duration-500"
                      />
                    </div>
                    <div className="text-xs text-zinc-300 tabular-nums">
                      {report.totals.offlineMinutes}m offline • {report.totals.onlineMinutes}m online
                    </div>
                  </div>

                  <div className="space-y-2">
                    {report.devices.slice(0, 5).map((d, i) => (
                      <div
                        key={`${d.nickname}-${d.player_app}-${i}`}
                        className="flex items-center justify-between gap-2 px-3.5 py-2.5 rounded-2xl bg-black/35 border border-white/10 min-w-0"
                      >
                        <div className="min-w-0">
                          <div className="text-sm font-bold text-white truncate">{d.nickname}</div>
                          <div className="text-[11px] text-zinc-400 truncate">{d.player_app}</div>
                        </div>
                        <div className="text-right shrink-0 tabular-nums">
                          <div className="text-xs font-extrabold text-fuchsia-300">{d.minutes} min</div>
                          <div className="text-[11px] text-zinc-400">{d.plays} plays</div>
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {slideIdx === 6 && (
                <div className="space-y-3.5 min-w-0">
                  <div className="rounded-3xl bg-black/45 border border-white/15 p-4 sm:p-5 space-y-3.5 min-w-0">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-[11px] font-bold uppercase tracking-widest text-emerald-400">
                        PulseWrap
                      </span>
                      <span className="text-xs font-semibold text-zinc-400 truncate">
                        {report.periodTitle}
                      </span>
                    </div>

                    <div className="grid grid-cols-2 gap-3 tabular-nums">
                      <div>
                        <div className="text-[11px] text-zinc-400 uppercase font-bold">Minutes</div>
                        <div className="text-2xl font-black text-emerald-400">
                          {report.totals.totalMinutes.toLocaleString()}
                        </div>
                      </div>
                      <div>
                        <div className="text-[11px] text-zinc-400 uppercase font-bold">Plays</div>
                        <div className="text-2xl font-black text-indigo-400">
                          {report.totals.totalPlays.toLocaleString()}
                        </div>
                      </div>
                    </div>

                    <div className="grid grid-cols-2 gap-3 pt-2 border-t border-white/10 text-xs min-w-0">
                      <div className="min-w-0">
                        <div className="font-bold text-pink-300 mb-1">Top Artists</div>
                        {report.topArtists.slice(0, 3).map((a, i) => (
                          <div key={a.id} className="text-zinc-200 truncate">
                            {i + 1}. {a.name}
                          </div>
                        ))}
                      </div>
                      <div className="min-w-0">
                        <div className="font-bold text-sky-300 mb-1">Top Songs</div>
                        {report.topTracks.slice(0, 3).map((t, i) => (
                          <div key={t.id} className="text-zinc-200 truncate">
                            {i + 1}. {t.title}
                          </div>
                        ))}
                      </div>
                    </div>

                    <div className="pt-2 border-t border-white/10 text-[11px] text-zinc-300 flex justify-between gap-2">
                      <span className="truncate">{report.persona.title}</span>
                      <span className="shrink-0">{report.streaks.longestStreakDays}d streak</span>
                    </div>
                  </div>

                  <div className="space-y-2">
                    <button
                      onClick={() => void handleSaveTopPlaylist()}
                      className="w-full py-3 px-4 rounded-2xl bg-white text-zinc-950 font-bold text-xs sm:text-sm flex items-center justify-center gap-2 hover:bg-zinc-200 active:scale-[0.98] transition cursor-pointer"
                    >
                      {playlistSavedId ? (
                        <>
                          <Check className="w-4 h-4 text-emerald-600 shrink-0" />
                          <span className="truncate">Saved Top Songs Playlist!</span>
                        </>
                      ) : (
                        <>
                          <ListPlus className="w-4 h-4 shrink-0" />
                          <span className="truncate">Create Playable Top Songs Playlist</span>
                        </>
                      )}
                    </button>

                    <div className="grid grid-cols-2 gap-2">
                      <button
                        onClick={() => void handleExportCard(false)}
                        disabled={exportingPng}
                        className="py-3 px-3 rounded-2xl bg-emerald-500 text-zinc-950 font-bold text-xs flex items-center justify-center gap-1.5 hover:bg-emerald-400 active:scale-[0.98] transition cursor-pointer"
                      >
                        <Download className="w-4 h-4 shrink-0" />
                        <span>Save PNG</span>
                      </button>
                      <button
                        onClick={() => void handleExportCard(true)}
                        disabled={exportingPng}
                        className="py-3 px-3 rounded-2xl bg-indigo-500 text-white font-bold text-xs flex items-center justify-center gap-1.5 hover:bg-indigo-400 active:scale-[0.98] transition cursor-pointer"
                      >
                        <Share2 className="w-4 h-4 shrink-0" />
                        <span>Share Card</span>
                      </button>
                    </div>
                  </div>
                </div>
              )}
            </>
          )}
        </div>

        {/* Bottom Prev / Next Controls */}
        <div className="px-4 pt-2 pb-[calc(1rem+env(safe-area-inset-bottom))] flex items-center justify-between z-20">
          <button
            onClick={prevSlide}
            disabled={slideIdx === 0}
            className="inline-flex items-center gap-1 px-4 py-2 rounded-xl bg-black/40 text-white text-xs font-semibold disabled:opacity-25 active:scale-95 transition cursor-pointer"
          >
            <ChevronLeft className="w-4 h-4" /> Back
          </button>
          <span className="text-xs text-white/60 font-medium tabular-nums">
            {slideIdx + 1} / {totalSlides}
          </span>
          <button
            onClick={nextSlide}
            disabled={slideIdx === totalSlides - 1}
            className="inline-flex items-center gap-1 px-4 py-2 rounded-xl bg-white/15 text-white text-xs font-semibold disabled:opacity-25 active:scale-95 transition cursor-pointer"
          >
            Next <ChevronRight className="w-4 h-4" />
          </button>
        </div>
      </div>
    </div>
  );
}
