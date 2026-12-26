import React, { useEffect, useState } from 'react';
import {
  Activity,
  Calendar,
  Clock,
  Disc3,
  Flame,
  Laptop,
  Play,
  RefreshCw,
  Smartphone,
  Sparkles,
  Trash2,
  TrendingUp,
  WifiOff
} from 'lucide-react';
import type { DashboardStats, LiveNowPlayingItem, StatsRange, WrappedPeriodsResponse } from '../types';
import { apiFetch } from '../serverConnection';
import { CoverArt } from './CoverArt';

const RANGES: Array<{ key: StatsRange; label: string }> = [
  { key: 'today', label: 'Today' },
  { key: '7d', label: '7D' },
  { key: '30d', label: '30D' },
  { key: 'year', label: 'Year' },
  { key: 'all', label: 'All' }
];

export function DashboardView({
  onPlayTrackId,
  onContinueFromLinux,
  onOpenWrapped,
  onSessionDeleted,
  onNotify,
  refreshTrigger
}: {
  onPlayTrackId: (trackId: number) => void;
  onContinueFromLinux?: (trackId: number, positionSec: number) => void;
  onOpenWrapped: (periodKey?: string) => void;
  onSessionDeleted: () => void;
  onNotify: (kind: 'success' | 'error' | 'info', text: string) => void;
  refreshTrigger: number;
}) {
  const [range, setRange] = useState<StatsRange>('30d');
  const [metric, setMetric] = useState<'plays' | 'minutes'>('plays');
  const [stats, setStats] = useState<DashboardStats | null>(null);
  const [wrappedPeriods, setWrappedPeriods] = useState<WrappedPeriodsResponse | null>(null);
  const [liveItems, setLiveItems] = useState<LiveNowPlayingItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [selectedBar, setSelectedBar] = useState<{ day: string; minutes: number; plays: number } | null>(null);
  const [confirmDeleteUuid, setConfirmDeleteUuid] = useState<string | null>(null);
  const [deletingUuid, setDeletingUuid] = useState<string | null>(null);

  const handleDeleteSession = async (uuid: string, title: string) => {
    setDeletingUuid(uuid);
    try {
      const res = await apiFetch(`/api/sessions/${encodeURIComponent(uuid)}`, { method: 'DELETE' });
      if (!res.ok) {
        onNotify('error', 'Could not delete session — check home Wi-Fi connection.');
        return;
      }
      setConfirmDeleteUuid(null);
      onNotify('info', `Removed play session for "${title}"`);
      onSessionDeleted();
      await loadStats(range);
    } catch {
      onNotify('error', 'Connect to home Wi-Fi to delete sessions.');
    } finally {
      setDeletingUuid(null);
    }
  };

  const loadStats = async (selectedRange = range) => {
    setLoading(true);
    try {
      const [statsRes, wrappedRes] = await Promise.all([
        apiFetch(`/api/stats?range=${selectedRange}`),
        apiFetch('/api/wrapped/periods')
      ]);
      if (statsRes.ok) {
        setStats((await statsRes.json()) as DashboardStats);
      }
      if (wrappedRes.ok) {
        setWrappedPeriods((await wrappedRes.json()) as WrappedPeriodsResponse);
      }
    } catch {
      // Offline mode uses cached Service Worker response
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadStats(range);
  }, [range, refreshTrigger]);

  // Poll live Linux MPRIS Now-Playing status for real-time cross-device handoff
  useEffect(() => {
    let cancelled = false;
    const poll = async () => {
      if (!navigator.onLine) return;
      try {
        const res = await apiFetch('/api/now-playing/live', { cache: 'no-store' });
        if (!res.ok || cancelled) return;
        const json = (await res.json()) as { items?: LiveNowPlayingItem[] };
        if (!cancelled) setLiveItems(json.items || []);
      } catch {
        // ignore offline
      }
    };
    void poll();
    const id = setInterval(() => void poll(), 5000);
    return () => {
      cancelled = true;
      clearInterval(id);
    };
  }, []);

  const maxDailyMin = Math.max(1, ...(stats?.dailyActivity.map((d) => d.minutes) || [1]));

  return (
    <div className="animate-fade-up space-y-5 pb-6 min-w-0">
      {/* Calm Live Monitoring Header */}
      <div className="flex items-center justify-between gap-3 min-w-0">
        <div className="min-w-0">
          <div className="inline-flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-emerald-400">
            <Activity className="w-3.5 h-3.5 shrink-0" /> Live Monitoring
          </div>
          <h2 className="text-lg sm:text-xl font-bold text-white leading-tight mt-0.5">
            Your Listening Vault
          </h2>
        </div>
      </div>

      {/* Live "Playing on Linux" Cross-Device Handoff Card */}
      {liveItems.length > 0 && (
        <div className="space-y-2">
          {liveItems.map((item) => {
            const posM = Math.floor(item.positionSec / 60);
            const posS = String(item.positionSec % 60).padStart(2, '0');
            return (
              <div
                key={item.key}
                className="rounded-2xl bg-emerald-500/10 border border-emerald-500/35 p-3.5 flex items-center justify-between gap-3 min-w-0"
              >
                <div className="flex items-center gap-3 min-w-0">
                  <div className="relative shrink-0">
                    <CoverArt
                      coverPath={item.coverPath}
                      title={item.title}
                      className="w-11 h-11 rounded-xl"
                    />
                    <span className="absolute -top-1 -right-1 w-3 h-3 rounded-full bg-emerald-400 ring-2 ring-zinc-950 animate-pulse" />
                  </div>
                  <div className="min-w-0">
                    <div className="inline-flex items-center gap-1.5 text-[10px] font-bold uppercase tracking-wider text-emerald-300">
                      <Laptop className="w-3 h-3 shrink-0" />
                      <span className="truncate">
                        Playing on {item.deviceName} ({item.playerApp}) • {posM}:{posS}
                      </span>
                    </div>
                    <div className="text-sm font-bold text-white truncate">{item.title}</div>
                    <div className="text-xs text-zinc-400 truncate">{item.artist}</div>
                  </div>
                </div>
                {item.playable && item.trackId && onContinueFromLinux && (
                  <button
                    type="button"
                    onClick={() => onContinueFromLinux(item.trackId!, item.positionSec)}
                    className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl bg-emerald-500 text-zinc-950 text-xs font-bold hover:bg-emerald-400 active:scale-95 transition shrink-0 cursor-pointer"
                  >
                    <Play className="w-3.5 h-3.5 fill-current" />
                    <span>Continue Here</span>
                  </button>
                )}
              </div>
            );
          })}
        </div>
      )}

      {/* Compact Mobile-First Filter Row */}
      <div className="flex items-center justify-between gap-2 min-w-0">
        <div className="flex items-center gap-1 bg-zinc-900/90 p-1 rounded-2xl border border-zinc-800/90 overflow-x-auto no-scrollbar min-w-0">
          {RANGES.map((r) => (
            <button
              key={r.key}
              onClick={() => setRange(r.key)}
              className={`px-3 py-1.5 rounded-xl text-xs font-semibold transition-all duration-200 cursor-pointer whitespace-nowrap ${
                range === r.key
                  ? 'bg-emerald-500 text-zinc-950 shadow-sm'
                  : 'text-zinc-400 hover:text-zinc-100'
              }`}
            >
              {r.label}
            </button>
          ))}
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          <div className="flex items-center bg-zinc-900/90 p-1 rounded-xl border border-zinc-800/90 text-xs">
            <button
              onClick={() => setMetric('plays')}
              className={`px-2.5 py-1 rounded-lg transition cursor-pointer ${
                metric === 'plays' ? 'bg-zinc-800 text-white font-semibold' : 'text-zinc-400'
              }`}
            >
              Plays
            </button>
            <button
              onClick={() => setMetric('minutes')}
              className={`px-2.5 py-1 rounded-lg transition cursor-pointer ${
                metric === 'minutes' ? 'bg-zinc-800 text-white font-semibold' : 'text-zinc-400'
              }`}
            >
              Time
            </button>
          </div>
          <button
            onClick={() => void loadStats(range)}
            className="p-2 rounded-xl bg-zinc-900 border border-zinc-800/90 text-zinc-400 hover:text-white active:scale-95 transition cursor-pointer"
            title="Refresh stats"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
          </button>
        </div>
      </div>

      {/* KPI Grid — Crisp Tabular Numbers, Never Overflows */}
      <div className="grid grid-cols-2 lg:grid-cols-5 gap-2.5 sm:gap-3">
        <div className="rounded-2xl bg-zinc-900/75 border border-zinc-800/80 p-3.5 sm:p-4 min-w-0">
          <div className="flex items-center justify-between text-zinc-400 text-xs">
            <span className="truncate">Today</span>
            <Clock className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
          </div>
          <div className="text-xl sm:text-2xl font-bold text-white mt-1.5 tabular-nums truncate">
            {stats?.summary.todayMinutes ?? 0}
            <span className="text-xs font-normal text-zinc-400 ml-1">min</span>
          </div>
          <div className="text-[11px] text-zinc-500 mt-0.5 truncate">
            {stats?.summary.todayPlays ?? 0} plays today
          </div>
        </div>

        <div className="rounded-2xl bg-zinc-900/75 border border-zinc-800/80 p-3.5 sm:p-4 min-w-0">
          <div className="flex items-center justify-between text-zinc-400 text-xs">
            <span className="truncate">Total Time</span>
            <TrendingUp className="w-3.5 h-3.5 text-indigo-400 shrink-0" />
          </div>
          <div className="text-xl sm:text-2xl font-bold text-white mt-1.5 tabular-nums truncate">
            {(stats?.summary.rangeMinutes ?? 0) >= 120
              ? `${stats?.summary.rangeHours ?? 0}h`
              : `${stats?.summary.rangeMinutes ?? 0}m`}
          </div>
          <div className="text-[11px] text-zinc-500 mt-0.5 truncate">
            {stats?.summary.rangeMinutes ?? 0} min listened
          </div>
        </div>

        <div className="rounded-2xl bg-zinc-900/75 border border-zinc-800/80 p-3.5 sm:p-4 min-w-0">
          <div className="flex items-center justify-between text-zinc-400 text-xs">
            <span className="truncate">Plays (30s+)</span>
            <Disc3 className="w-3.5 h-3.5 text-pink-400 shrink-0" />
          </div>
          <div className="text-xl sm:text-2xl font-bold text-white mt-1.5 tabular-nums truncate">
            {stats?.summary.rangePlays ?? 0}
          </div>
          <div className="text-[11px] text-zinc-500 mt-0.5 truncate">
            {stats?.summary.uniqueTracks ?? 0} songs • {stats?.summary.uniqueArtists ?? 0} artists
          </div>
        </div>

        <div className="rounded-2xl bg-zinc-900/75 border border-zinc-800/80 p-3.5 sm:p-4 min-w-0">
          <div className="flex items-center justify-between text-zinc-400 text-xs">
            <span className="truncate">Streak</span>
            <Flame className="w-3.5 h-3.5 text-amber-400 shrink-0" />
          </div>
          <div className="text-xl sm:text-2xl font-bold text-white mt-1.5 tabular-nums truncate">
            {stats?.summary.currentStreakDays ?? 0}
            <span className="text-xs font-normal text-zinc-400 ml-1">days</span>
          </div>
          <div className="text-[11px] text-zinc-500 mt-0.5 truncate">
            Best: {stats?.summary.longestStreakDays ?? 0}d
          </div>
        </div>

        <div className="col-span-2 lg:col-span-1 rounded-2xl bg-zinc-900/75 border border-zinc-800/80 p-3.5 sm:p-4 min-w-0">
          <div className="flex items-center justify-between text-zinc-400 text-xs">
            <span className="truncate">Offline Share</span>
            <WifiOff className="w-3.5 h-3.5 text-cyan-400 shrink-0" />
          </div>
          <div className="text-xl sm:text-2xl font-bold text-white mt-1.5 tabular-nums truncate">
            {stats?.summary.offlinePercent ?? 0}%
          </div>
          <div className="text-[11px] text-zinc-500 mt-0.5 truncate">Played from local device cache</div>
        </div>
      </div>

      {/* 30-Day Activity Chart (Tap-Friendly on Touch Screens!) */}
      <div className="rounded-2xl bg-zinc-900/75 border border-zinc-800/80 p-4 sm:p-5 min-w-0">
        <div className="flex items-center justify-between gap-2 mb-3 min-w-0">
          <div className="min-w-0">
            <h3 className="text-sm font-semibold text-white truncate">Last 30 Days</h3>
            <p className="text-xs text-zinc-400 truncate">
              {selectedBar
                ? `${selectedBar.day}: ${selectedBar.minutes} min • ${selectedBar.plays} plays`
                : 'Tap any bar to inspect daily totals'}
            </p>
          </div>
        </div>
        <div className="flex items-end gap-1 sm:gap-1.5 h-32 pt-2">
          {(stats?.dailyActivity || []).map((d) => {
            const pct = Math.max(d.minutes > 0 ? 10 : 4, Math.round((d.minutes / maxDailyMin) * 100));
            const isSelected = selectedBar?.day === d.day;
            return (
              <button
                type="button"
                key={d.day}
                onClick={() => setSelectedBar(d)}
                className="flex-1 flex flex-col items-center justify-end h-full cursor-pointer focus:outline-none"
                title={`${d.day}: ${d.minutes} min (${d.plays} plays)`}
              >
                <div
                  style={{ height: `${pct}%` }}
                  className={`w-full rounded-t transition-all duration-300 ${
                    isSelected
                      ? 'bg-indigo-400 scale-y-105'
                      : d.minutes > 0
                        ? 'bg-gradient-to-t from-emerald-600 to-emerald-400 hover:brightness-110'
                        : 'bg-zinc-800/70'
                  }`}
                />
              </button>
            );
          })}
        </div>
        <div className="flex justify-between text-[11px] text-zinc-500 mt-2 tabular-nums">
          <span>{stats?.dailyActivity[0]?.day.slice(5)}</span>
          <span>Today</span>
        </div>
      </div>

      {/* When You Listen: 24-Hour Clock & Weekday Rhythm */}
      {(stats?.hourlyClock?.some((h) => h.minutes > 0) ||
        stats?.weekdayActivity?.some((w) => w.minutes > 0)) && (() => {
        const hourly = stats?.hourlyClock || [];
        const weekdays = stats?.weekdayActivity || [];
        const maxHour = Math.max(1, ...hourly.map((h) => h.minutes));
        const maxWd = Math.max(1, ...weekdays.map((w) => w.minutes));
        const peakHour = hourly.reduce((best, h) => (h.minutes > best.minutes ? h : best), { hour: 0, minutes: 0 });
        const peakWd = weekdays.reduce(
          (best, w) => (w.minutes > best.minutes ? w : best),
          { weekday: 0, label: '—', minutes: 0, plays: 0 }
        );
        return (
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4 min-w-0">
            <div className="rounded-2xl bg-zinc-900/75 border border-zinc-800/80 p-4 sm:p-5 min-w-0">
              <div className="flex items-center justify-between gap-2 mb-3">
                <h3 className="text-sm font-semibold text-white">24-Hour Listening Clock</h3>
                <span className="text-[11px] text-emerald-300 font-semibold tabular-nums">
                  Peak: {String(peakHour.hour).padStart(2, '0')}:00
                </span>
              </div>
              <div className="flex items-end gap-1 h-24 pt-1">
                {hourly.map((h) => {
                  const pct = Math.max(h.minutes > 0 ? 12 : 4, Math.round((h.minutes / maxHour) * 100));
                  return (
                    <div
                      key={h.hour}
                      className="flex-1 h-full flex items-end"
                      title={`${String(h.hour).padStart(2, '0')}:00 — ${h.minutes} min`}
                    >
                      <div
                        style={{ height: `${pct}%` }}
                        className={`w-full rounded-t transition-all ${
                          h.minutes > 0
                            ? h.hour === peakHour.hour
                              ? 'bg-emerald-400'
                              : 'bg-indigo-500/75'
                            : 'bg-zinc-800/70'
                        }`}
                      />
                    </div>
                  );
                })}
              </div>
              <div className="flex justify-between text-[10px] text-zinc-500 mt-1.5 tabular-nums">
                <span>00:00</span>
                <span>06:00</span>
                <span>12:00</span>
                <span>18:00</span>
                <span>23:00</span>
              </div>
            </div>

            <div className="rounded-2xl bg-zinc-900/75 border border-zinc-800/80 p-4 sm:p-5 min-w-0">
              <div className="flex items-center justify-between gap-2 mb-3">
                <h3 className="text-sm font-semibold text-white">Weekly Rhythm</h3>
                <span className="text-[11px] text-indigo-300 font-semibold">
                  Top day: {peakWd.label} ({peakWd.minutes}m)
                </span>
              </div>
              <div className="flex items-end gap-2 h-24 pt-1">
                {weekdays.map((w) => {
                  const pct = Math.max(w.minutes > 0 ? 14 : 6, Math.round((w.minutes / maxWd) * 100));
                  return (
                    <div
                      key={w.weekday}
                      className="flex-1 h-full flex flex-col items-center justify-end gap-1"
                      title={`${w.label}: ${w.minutes} min (${w.plays} plays)`}
                    >
                      <div
                        style={{ height: `${pct}%` }}
                        className={`w-full rounded-t-md transition-all ${
                          w.minutes > 0
                            ? w.weekday === peakWd.weekday
                              ? 'bg-emerald-400'
                              : 'bg-emerald-600/70'
                            : 'bg-zinc-800/70'
                        }`}
                      />
                    </div>
                  );
                })}
              </div>
              <div className="flex justify-between text-[11px] text-zinc-400 mt-1.5">
                {weekdays.map((w) => (
                  <span key={w.weekday} className="flex-1 text-center">
                    {w.label}
                  </span>
                ))}
              </div>
            </div>
          </div>
        );
      })()}

      {/* Top Artists & Top Songs */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4 min-w-0">
        <div className="rounded-2xl bg-zinc-900/75 border border-zinc-800/80 p-4 sm:p-5 min-w-0">
          <h3 className="text-sm font-semibold text-white mb-3">Top Artists</h3>
          {!stats?.topArtists.length ? (
            <p className="text-xs text-zinc-500 py-6 text-center">
              Play a track in PulseWrap or your Linux music player to populate artist rankings.
            </p>
          ) : (
            <div className="space-y-2">
              {[...stats.topArtists]
                .sort((a, b) => (metric === 'plays' ? b.plays - a.plays : b.minutes - a.minutes))
                .slice(0, 8)
                .map((artist, idx) => (
                  <div
                    key={artist.id}
                    className="flex items-center gap-2.5 p-2 rounded-xl hover:bg-zinc-800/45 transition min-w-0"
                  >
                    <span className="w-5 text-xs font-bold text-zinc-500 text-center tabular-nums shrink-0">
                      {idx + 1}
                    </span>
                    <CoverArt
                      coverPath={artist.image_path}
                      title={artist.name}
                      className="w-9 h-9 rounded-full"
                    />
                    <div className="flex-1 min-w-0">
                      <div className="text-sm font-medium text-white truncate">{artist.name}</div>
                      <div className="text-[11px] text-zinc-500 truncate">
                        {artist.track_count} {artist.track_count === 1 ? 'song' : 'songs'}
                      </div>
                    </div>
                    <div className="text-right shrink-0 tabular-nums">
                      <div className="text-xs font-semibold text-emerald-400">
                        {metric === 'plays' ? `${artist.plays} plays` : `${artist.minutes}m`}
                      </div>
                      <div className="text-[11px] text-zinc-500">
                        {metric === 'plays' ? `${artist.minutes}m` : `${artist.plays} plays`}
                      </div>
                    </div>
                  </div>
                ))}
            </div>
          )}
        </div>

        <div className="rounded-2xl bg-zinc-900/75 border border-zinc-800/80 p-4 sm:p-5 min-w-0">
          <h3 className="text-sm font-semibold text-white mb-3">Top Songs</h3>
          {!stats?.topTracks.length ? (
            <p className="text-xs text-zinc-500 py-6 text-center">
              Your most-played tracks and exact minutes will appear here.
            </p>
          ) : (
            <div className="space-y-2">
              {[...stats.topTracks]
                .sort((a, b) => (metric === 'plays' ? b.plays - a.plays : b.minutes - a.minutes))
                .slice(0, 8)
                .map((track, idx) => (
                  <div
                    key={track.id}
                    onClick={() => track.has_file && onPlayTrackId(track.id)}
                    className={`flex items-center gap-2.5 p-2 rounded-xl transition min-w-0 ${
                      track.has_file
                        ? 'hover:bg-zinc-800/60 active:scale-[0.99] cursor-pointer group'
                        : 'opacity-80'
                    }`}
                  >
                    <span className="w-5 text-xs font-bold text-zinc-500 text-center tabular-nums shrink-0">
                      {idx + 1}
                    </span>
                    <div className="relative shrink-0">
                      <CoverArt coverPath={track.cover_path} title={track.title} className="w-9 h-9 rounded-xl" />
                      {Boolean(track.has_file) && (
                        <div className="hidden group-hover:flex absolute inset-0 bg-black/60 rounded-xl items-center justify-center">
                          <Play className="w-3.5 h-3.5 text-white fill-white" />
                        </div>
                      )}
                    </div>
                    <div className="flex-1 min-w-0">
                      <div className="text-sm font-medium text-white truncate">{track.title}</div>
                      <div className="text-[11px] text-zinc-400 truncate">{track.artist_name}</div>
                    </div>
                    <div className="text-right shrink-0 tabular-nums">
                      <div className="text-xs font-semibold text-indigo-400">
                        {metric === 'plays' ? `${track.plays} plays` : `${track.minutes}m`}
                      </div>
                      <div className="text-[11px] text-zinc-500">
                        {metric === 'plays' ? `${track.minutes}m` : `${track.plays} plays`}
                      </div>
                    </div>
                  </div>
                ))}
            </div>
          )}
        </div>
      </div>

      {/* Devices & Recent Sessions */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4 min-w-0">
        <div className="rounded-2xl bg-zinc-900/75 border border-zinc-800/80 p-4 sm:p-5 min-w-0">
          <h3 className="text-sm font-semibold text-white mb-3">Devices &amp; Players</h3>
          {!stats?.deviceBreakdown.length ? (
            <p className="text-xs text-zinc-500 py-4 text-center">No device sessions logged yet.</p>
          ) : (
            <div className="space-y-2.5">
              {stats.deviceBreakdown.map((dev, i) => (
                <div
                  key={`${dev.id}-${dev.player_app}-${i}`}
                  className="flex items-center justify-between gap-3 p-3 rounded-xl bg-zinc-950/60 border border-zinc-800/70 min-w-0"
                >
                  <div className="flex items-center gap-2.5 min-w-0">
                    {dev.platform.toLowerCase().includes('ios') ||
                    dev.platform.toLowerCase().includes('android') ? (
                      <Smartphone className="w-4 h-4 text-pink-400 shrink-0" />
                    ) : (
                      <Laptop className="w-4 h-4 text-emerald-400 shrink-0" />
                    )}
                    <div className="min-w-0">
                      <div className="text-sm font-medium text-white truncate">{dev.nickname}</div>
                      <div className="text-[11px] text-zinc-400 truncate">{dev.player_app}</div>
                    </div>
                  </div>
                  <div className="text-right shrink-0 tabular-nums">
                    <div className="text-xs font-semibold text-white">{dev.minutes} min</div>
                    <div className="text-[11px] text-zinc-500">{dev.plays} plays</div>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>

        <div className="rounded-2xl bg-zinc-900/75 border border-zinc-800/80 p-4 sm:p-5 min-w-0">
          <h3 className="text-sm font-semibold text-white mb-3">Recent Sessions</h3>
          {!stats?.recentSessions.length ? (
            <p className="text-xs text-zinc-500 py-4 text-center">Recent plays will stream here.</p>
          ) : (
            <div className="space-y-2 max-h-72 overflow-y-auto pr-0.5 min-w-0">
              {stats.recentSessions.map((s) => (
                <div
                  key={s.uuid}
                  className="flex items-center gap-2.5 p-2 rounded-xl bg-zinc-950/40 border border-zinc-800/50 text-xs min-w-0"
                >
                  <CoverArt coverPath={s.cover_path} title={s.title} className="w-8 h-8 rounded-lg" />
                  <div className="flex-1 min-w-0">
                    <div className="text-zinc-100 font-medium truncate">{s.title}</div>
                    <div className="text-zinc-500 text-[11px] truncate">
                      {s.artist_name} • {s.device_nickname}
                    </div>
                  </div>
                  <div className="text-right shrink-0 space-y-0.5 tabular-nums">
                    <div className="font-semibold text-zinc-200">{s.active_seconds}s</div>
                    <div className="flex items-center justify-end gap-1">
                      {Boolean(s.was_offline) && (
                        <span className="px-1.5 py-0.5 rounded bg-cyan-500/15 text-cyan-300 text-[10px]">
                          Offline
                        </span>
                      )}
                      {Boolean(s.counted_as_play) ? (
                        <span className="px-1.5 py-0.5 rounded bg-emerald-500/15 text-emerald-300 text-[10px]">
                          +1
                        </span>
                      ) : (
                        <span className="px-1.5 py-0.5 rounded bg-zinc-800 text-zinc-400 text-[10px]">
                          &lt;30s
                        </span>
                      )}
                    </div>
                  </div>
                  <div className="shrink-0">
                    {confirmDeleteUuid === s.uuid ? (
                      <div className="flex items-center gap-1">
                        <button
                          type="button"
                          disabled={deletingUuid === s.uuid}
                          onClick={() => void handleDeleteSession(s.uuid, s.title)}
                          className="px-2 py-1 rounded-lg bg-rose-500 text-white text-[10px] font-semibold hover:bg-rose-400 cursor-pointer"
                        >
                          {deletingUuid === s.uuid ? '...' : 'Delete'}
                        </button>
                        <button
                          type="button"
                          onClick={() => setConfirmDeleteUuid(null)}
                          className="px-1.5 py-1 rounded-lg bg-zinc-800 text-zinc-300 text-[10px] cursor-pointer"
                        >
                          Cancel
                        </button>
                      </div>
                    ) : (
                      <button
                        type="button"
                        aria-label={`Delete play session for ${s.title}`}
                        onClick={() => setConfirmDeleteUuid(s.uuid)}
                        className="p-1.5 rounded-lg text-zinc-600 hover:text-rose-400 transition cursor-pointer"
                        title="Delete play session"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    )}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>

      {/* Rewarding Monthly & Annual Wrapped Milestone Card (Quiet & Scheduled) */}
      {wrappedPeriods && (
        <div className="rounded-2xl bg-zinc-900/75 border border-zinc-800/80 p-4 sm:p-5 min-w-0">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 min-w-0">
            <div className="flex items-start gap-3 min-w-0">
              <div className="w-9 h-9 rounded-xl bg-zinc-800/90 border border-zinc-700/70 flex items-center justify-center shrink-0 mt-0.5">
                {wrappedPeriods.readyPeriod ? (
                  <Sparkles className="w-4 h-4 text-emerald-400" />
                ) : (
                  <Calendar className="w-4 h-4 text-zinc-400" />
                )}
              </div>
              <div className="min-w-0">
                <h3 className="text-sm font-semibold text-white">
                  {wrappedPeriods.readyPeriod
                    ? `${wrappedPeriods.readyPeriod.label} Ready`
                    : 'Monthly & Annual Wrapped'}
                </h3>
                <p className="text-xs text-zinc-400 mt-0.5 leading-relaxed">
                  {wrappedPeriods.readyPeriod ? (
                    <>
                      Your completed milestone recap is unlocked. Next:{' '}
                      <span className="text-zinc-300">
                        {wrappedPeriods.nextMonthly.label} in {wrappedPeriods.nextMonthly.daysRemaining}d
                      </span>
                      .
                    </>
                  ) : (
                    <>
                      {wrappedPeriods.nextMonthly.label} unlocks in{' '}
                      <strong className="text-zinc-200">
                        {wrappedPeriods.nextMonthly.daysRemaining}{' '}
                        {wrappedPeriods.nextMonthly.daysRemaining === 1 ? 'day' : 'days'}
                      </strong>{' '}
                      • {wrappedPeriods.nextAnnual.label} in {wrappedPeriods.nextAnnual.daysRemaining}d.
                    </>
                  )}
                </p>
              </div>
            </div>

            {wrappedPeriods.periods.length > 0 && (
              <div className="flex flex-wrap items-center gap-2 shrink-0">
                <button
                  onClick={() => onOpenWrapped(wrappedPeriods.readyPeriod?.key)}
                  className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-emerald-500/15 border border-emerald-500/35 text-emerald-300 text-xs font-semibold hover:bg-emerald-500/25 active:scale-[0.98] transition cursor-pointer"
                >
                  <Sparkles className="w-3.5 h-3.5" />
                  View Recap
                </button>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
