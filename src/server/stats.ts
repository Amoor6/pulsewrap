import { db } from './db.js';
import { loadSettings } from './config.js';
import { getTrackArtistMap } from './metadata.js';

export type StatsRange = 'today' | '7d' | '30d' | 'year' | 'all';

function rangeStartIso(range: StatsRange): string | null {
  const now = new Date();
  if (range === 'today') {
    const start = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    return start.toISOString();
  }
  if (range === '7d') {
    return new Date(now.getTime() - 7 * 86400_000).toISOString();
  }
  if (range === '30d') {
    return new Date(now.getTime() - 30 * 86400_000).toISOString();
  }
  if (range === 'year') {
    return new Date(now.getFullYear(), 0, 1).toISOString();
  }
  return null;
}

export function computeStreaks(dayStrings: string[]): {
  currentStreakDays: number;
  longestStreakDays: number;
  longestStart: string | null;
  longestEnd: string | null;
} {
  if (!dayStrings.length) {
    return { currentStreakDays: 0, longestStreakDays: 0, longestStart: null, longestEnd: null };
  }
  const sorted = Array.from(new Set(dayStrings)).sort();
  let longest = 1;
  let longestStart = sorted[0];
  let longestEnd = sorted[0];

  let cur = 1;
  let curStart = sorted[0];

  for (let i = 1; i < sorted.length; i++) {
    const prevDate = new Date(`${sorted[i - 1]}T00:00:00Z`);
    const nextDate = new Date(`${sorted[i]}T00:00:00Z`);
    const diffDays = Math.round((nextDate.getTime() - prevDate.getTime()) / 86400_000);
    if (diffDays === 1) {
      cur++;
      if (cur > longest) {
        longest = cur;
        longestStart = curStart;
        longestEnd = sorted[i];
      }
    } else {
      cur = 1;
      curStart = sorted[i];
    }
  }

  const todayLocal = new Date();
  const fmt = (d: Date) =>
    `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  const todayStr = fmt(todayLocal);
  const yestStr = fmt(new Date(todayLocal.getTime() - 86400_000));

  const lastDay = sorted[sorted.length - 1];
  let currentStreakDays = 0;
  if (lastDay === todayStr || lastDay === yestStr) {
    currentStreakDays = 1;
    for (let i = sorted.length - 1; i > 0; i--) {
      const d1 = new Date(`${sorted[i - 1]}T00:00:00Z`);
      const d2 = new Date(`${sorted[i]}T00:00:00Z`);
      if (Math.round((d2.getTime() - d1.getTime()) / 86400_000) === 1) {
        currentStreakDays++;
      } else {
        break;
      }
    }
  }

  return {
    currentStreakDays,
    longestStreakDays: longest,
    longestStart,
    longestEnd
  };
}

export function getDashboardStats(range: StatsRange = '30d') {
  const since = rangeStartIso(range);
  const todaySince = rangeStartIso('today')!;

  const whereClause = since ? 'WHERE ps.started_at >= ?' : '';
  const params = since ? [since] : [];

  const totals = db
    .prepare(`
      SELECT
        COALESCE(SUM(ps.active_seconds), 0) AS total_sec,
        COALESCE(SUM(ps.counted_as_play), 0) AS total_plays,
        COUNT(DISTINCT ps.track_id) AS unique_tracks,
        COALESCE(SUM(CASE WHEN ps.was_offline = 1 THEN ps.active_seconds ELSE 0 END), 0) AS offline_sec
      FROM play_sessions ps
      JOIN tracks t ON t.id = ps.track_id
      ${whereClause}
    `)
    .get(...params) as {
    total_sec: number;
    total_plays: number;
    unique_tracks: number;
    offline_sec: number;
  };

  const uniqueArtistsRow = db
    .prepare(`
      SELECT COUNT(DISTINCT ta.artist_id) AS unique_artists
      FROM play_sessions ps
      JOIN track_artists ta ON ta.track_id = ps.track_id
      ${whereClause}
    `)
    .get(...params) as { unique_artists: number };

  const todayTotals = db
    .prepare(`
      SELECT
        COALESCE(SUM(active_seconds), 0) AS today_sec,
        COALESCE(SUM(counted_as_play), 0) AS today_plays
      FROM play_sessions
      WHERE started_at >= ?
    `)
    .get(todaySince) as { today_sec: number; today_plays: number };

  const allActiveDays = (
    db
      .prepare(`
        SELECT DISTINCT substr(datetime(started_at, 'localtime'), 1, 10) AS day
        FROM play_sessions
        WHERE active_seconds >= 10
        ORDER BY day ASC
      `)
      .all() as Array<{ day: string }>
  ).map((r) => r.day);

  const streaks = computeStreaks(allActiveDays);

  // Last 30 days daily chart
  const thirtyDaysAgo = new Date(Date.now() - 29 * 86400_000);
  const rawDaily = db
    .prepare(`
      SELECT
        substr(datetime(started_at, 'localtime'), 1, 10) AS day,
        ROUND(SUM(active_seconds) / 60.0, 1) AS minutes,
        SUM(counted_as_play) AS plays
      FROM play_sessions
      WHERE started_at >= ?
      GROUP BY day
      ORDER BY day ASC
    `)
    .all(thirtyDaysAgo.toISOString()) as Array<{ day: string; minutes: number; plays: number }>;

  const dailyMap = new Map(rawDaily.map((d) => [d.day, d]));
  const dailyActivity: Array<{ day: string; minutes: number; plays: number }> = [];
  for (let i = 29; i >= 0; i--) {
    const d = new Date(Date.now() - i * 86400_000);
    const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    const hit = dailyMap.get(key);
    dailyActivity.push({
      day: key,
      minutes: hit?.minutes || 0,
      plays: hit?.plays || 0
    });
  }

  const topArtists = db
    .prepare(`
      SELECT
        a.id,
        a.name,
        a.image_path,
        SUM(ps.counted_as_play) AS plays,
        ROUND(SUM(ps.active_seconds) / 60.0, 1) AS minutes,
        COUNT(DISTINCT ps.track_id) AS track_count
      FROM play_sessions ps
      JOIN track_artists ta ON ta.track_id = ps.track_id
      JOIN artists a ON a.id = ta.artist_id
      ${whereClause}
      GROUP BY a.id
      HAVING SUM(ps.active_seconds) > 0
      ORDER BY plays DESC, minutes DESC
      LIMIT 15
    `)
    .all(...params);

  const rawTopTracks = db
    .prepare(`
      SELECT
        t.id,
        t.title,
        a.name AS artist_name,
        t.cover_path,
        t.duration_sec,
        (t.file_path IS NOT NULL OR t.storage_key IS NOT NULL) AS has_file,
        SUM(ps.counted_as_play) AS plays,
        ROUND(SUM(ps.active_seconds) / 60.0, 1) AS minutes
      FROM play_sessions ps
      JOIN tracks t ON t.id = ps.track_id
      JOIN artists a ON a.id = t.artist_id
      ${whereClause}
      GROUP BY t.id
      HAVING SUM(ps.active_seconds) > 0
      ORDER BY plays DESC, minutes DESC
      LIMIT 15
    `)
    .all(...params) as Array<{
    id: number;
    title: string;
    artist_name: string;
    cover_path: string | null;
    duration_sec: number;
    has_file: number;
    plays: number;
    minutes: number;
  }>;

  const topGenres = db
    .prepare(`
      SELECT
        COALESCE(NULLIF(t.genre, ''), 'Uncategorized') AS genre,
        SUM(ps.counted_as_play) AS plays,
        ROUND(SUM(ps.active_seconds) / 60.0, 1) AS minutes
      FROM play_sessions ps
      JOIN tracks t ON t.id = ps.track_id
      ${whereClause}
      GROUP BY genre
      ORDER BY minutes DESC
      LIMIT 8
    `)
    .all(...params);

  const deviceBreakdown = db
    .prepare(`
      SELECT
        MAX(d.id) AS id,
        MAX(d.nickname) AS nickname,
        MAX(d.platform) AS platform,
        ps.player_app,
        SUM(ps.counted_as_play) AS plays,
        ROUND(SUM(ps.active_seconds) / 60.0, 1) AS minutes
      FROM play_sessions ps
      JOIN devices d ON d.id = ps.device_id
      ${whereClause}
      GROUP BY LOWER(TRIM(d.nickname)), LOWER(TRIM(d.platform)), ps.player_app
      ORDER BY minutes DESC
    `)
    .all(...params);

  const rawRecentSessions = db
    .prepare(`
      SELECT
        ps.uuid,
        ps.track_id,
        t.title,
        a.name AS artist_name,
        t.cover_path,
        d.nickname AS device_nickname,
        ps.player_app,
        ps.started_at,
        ROUND(ps.active_seconds) AS active_seconds,
        ps.counted_as_play,
        ps.was_offline
      FROM play_sessions ps
      JOIN tracks t ON t.id = ps.track_id
      JOIN artists a ON a.id = t.artist_id
      JOIN devices d ON d.id = ps.device_id
      ORDER BY ps.started_at DESC
      LIMIT 25
    `)
    .all() as Array<{
    uuid: string;
    track_id: number;
    title: string;
    artist_name: string;
    cover_path: string | null;
    device_nickname: string;
    player_app: string;
    started_at: string;
    active_seconds: number;
    counted_as_play: number;
    was_offline: number;
  }>;

  const trackIdsForNames = Array.from(
    new Set([...rawTopTracks.map((t) => t.id), ...rawRecentSessions.map((s) => s.track_id)])
  );
  const trackArtistMap = trackIdsForNames.length ? getTrackArtistMap(trackIdsForNames) : new Map();

  const topTracks = rawTopTracks.map((t) => {
    const refs = trackArtistMap.get(t.id);
    return {
      ...t,
      artist_name: refs?.length ? refs.map((r: { name: string }) => r.name).join(', ') : t.artist_name
    };
  });

  const recentSessions = rawRecentSessions.map((s) => {
    const refs = trackArtistMap.get(s.track_id);
    return {
      ...s,
      artist_name: refs?.length ? refs.map((r: { name: string }) => r.name).join(', ') : s.artist_name
    };
  });

  const rawHourly = db
    .prepare(`
      SELECT
        CAST(strftime('%H', datetime(ps.started_at, 'localtime')) AS INTEGER) AS hour,
        ROUND(SUM(ps.active_seconds) / 60.0, 1) AS minutes
      FROM play_sessions ps
      ${whereClause}
      GROUP BY hour
    `)
    .all(...params) as Array<{ hour: number; minutes: number }>;
  const hourlyMap = new Map(rawHourly.map((r) => [r.hour, r.minutes]));
  const hourlyClock = Array.from({ length: 24 }, (_, hour) => ({
    hour,
    minutes: hourlyMap.get(hour) || 0
  }));

  const rawWeekdays = db
    .prepare(`
      SELECT
        CAST(strftime('%w', datetime(ps.started_at, 'localtime')) AS INTEGER) AS weekday,
        ROUND(SUM(ps.active_seconds) / 60.0, 1) AS minutes,
        SUM(ps.counted_as_play) AS plays
      FROM play_sessions ps
      ${whereClause}
      GROUP BY weekday
    `)
    .all(...params) as Array<{ weekday: number; minutes: number; plays: number }>;
  const wdMap = new Map(rawWeekdays.map((r) => [r.weekday, r]));
  const wdLabels = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const weekdayActivity = wdLabels.map((label, weekday) => ({
    weekday,
    label,
    minutes: wdMap.get(weekday)?.minutes || 0,
    plays: wdMap.get(weekday)?.plays || 0
  }));

  return {
    range,
    summary: {
      todayMinutes: Math.round((todayTotals.today_sec / 60) * 10) / 10,
      todayPlays: todayTotals.today_plays,
      rangeMinutes: Math.round((totals.total_sec / 60) * 10) / 10,
      rangeHours: Math.round((totals.total_sec / 3600) * 10) / 10,
      rangePlays: totals.total_plays,
      uniqueArtists: uniqueArtistsRow.unique_artists,
      uniqueTracks: totals.unique_tracks,
      offlinePercent:
        totals.total_sec > 0 ? Math.round((totals.offline_sec / totals.total_sec) * 100) : 0,
      currentStreakDays: streaks.currentStreakDays,
      longestStreakDays: streaks.longestStreakDays
    },
    dailyActivity,
    hourlyClock,
    weekdayActivity,
    topArtists,
    topTracks,
    topGenres,
    deviceBreakdown,
    recentSessions
  };
}

export function listWrappedPeriods() {
  const months = db
    .prepare(`
      SELECT
        substr(datetime(started_at, 'localtime'), 1, 7) AS ym,
        COUNT(*) AS sessions,
        ROUND(SUM(active_seconds) / 60.0, 1) AS minutes
      FROM play_sessions
      GROUP BY ym
      ORDER BY ym DESC
    `)
    .all() as Array<{ ym: string; sessions: number; minutes: number }>;

  const years = db
    .prepare(`
      SELECT
        substr(datetime(started_at, 'localtime'), 1, 4) AS yr,
        COUNT(*) AS sessions,
        ROUND(SUM(active_seconds) / 60.0, 1) AS minutes
      FROM play_sessions
      GROUP BY yr
      ORDER BY yr DESC
    `)
    .all() as Array<{ yr: string; sessions: number; minutes: number }>;

  const settings = loadSettings();
  const now = new Date();
  const currentYear = now.getFullYear();
  const currentMonth = now.getMonth() + 1; // 1-12
  const currentYm = `${currentYear}-${String(currentMonth).padStart(2, '0')}`;
  const daysInCurrentMonth = new Date(currentYear, currentMonth, 0).getDate();
  const daysLeftInMonth = Math.max(0, daysInCurrentMonth - now.getDate());

  const isAnnualSeason =
    currentMonth > settings.annualWrappedMonth ||
    (currentMonth === settings.annualWrappedMonth && now.getDate() >= settings.annualWrappedDay);

  // Monthly Wrapped unlocks on the last 2 days of the month or once the month completes
  const isMonthEndWindow = daysLeftInMonth <= 1;

  const monthNames = [
    'January', 'February', 'March', 'April', 'May', 'June',
    'July', 'August', 'September', 'October', 'November', 'December'
  ];

  const periods: Array<{
    key: string;
    label: string;
    kind: 'annual' | 'monthly';
    minutes: number;
    unlocked: boolean;
  }> = [];

  for (const y of years) {
    if (!y.yr || y.minutes <= 0) continue;
    const yrNum = Number(y.yr);
    const unlocked = yrNum < currentYear || (yrNum === currentYear && isAnnualSeason);
    if (unlocked) {
      periods.push({
        key: `year-${y.yr}`,
        label: `${y.yr} Annual Wrapped`,
        kind: 'annual',
        minutes: y.minutes,
        unlocked: true
      });
    }
  }

  for (const m of months) {
    if (!m.ym || m.minutes <= 0) continue;
    const isPastMonth = m.ym < currentYm;
    const unlocked = isPastMonth || (m.ym === currentYm && isMonthEndWindow);
    if (unlocked) {
      const [yr, mo] = m.ym.split('-');
      const label = `${monthNames[Number(mo) - 1] || mo} ${yr} Wrapped`;
      periods.push({
        key: `month-${m.ym}`,
        label,
        kind: 'monthly',
        minutes: m.minutes,
        unlocked: true
      });
    }
  }

  // Compute next upcoming monthly & annual unlock countdown
  const nextMonthDate = new Date(currentYear, currentMonth, 1);
  const nextMonthDays = Math.max(
    1,
    Math.ceil((nextMonthDate.getTime() - now.getTime()) / 86400_000)
  );
  const nextMonthlyLabel = `${monthNames[currentMonth - 1]} ${currentYear} Wrapped`;

  let nextAnnualDate = new Date(currentYear, settings.annualWrappedMonth - 1, settings.annualWrappedDay);
  if (nextAnnualDate.getTime() <= now.getTime()) {
    nextAnnualDate = new Date(currentYear + 1, settings.annualWrappedMonth - 1, settings.annualWrappedDay);
  }
  const nextAnnualDays = Math.max(
    1,
    Math.ceil((nextAnnualDate.getTime() - now.getTime()) / 86400_000)
  );

  // Ready milestone: prefer newly unlocked annual if in annual season, else most recent completed month
  const readyPeriod = periods[0] || null;

  return {
    isWrappedSeason: isAnnualSeason,
    annualWrappedMonth: settings.annualWrappedMonth,
    annualWrappedDay: settings.annualWrappedDay,
    readyPeriod,
    nextMonthly: {
      label: nextMonthlyLabel,
      daysRemaining: nextMonthDays,
      unlockDate: `${nextMonthDate.getFullYear()}-${String(nextMonthDate.getMonth() + 1).padStart(2, '0')}-01`
    },
    nextAnnual: {
      label: `${nextAnnualDate.getFullYear()} Annual Wrapped`,
      daysRemaining: nextAnnualDays,
      unlockDate: `${nextAnnualDate.getFullYear()}-${String(nextAnnualDate.getMonth() + 1).padStart(2, '0')}-${String(nextAnnualDate.getDate()).padStart(2, '0')}`
    },
    periods
  };
}

export function getWrappedReport(periodKey = 'all-time') {
  let whereSql = '';
  const params: string[] = [];
  let periodTitle = 'All-Time Wrapped';

  if (periodKey.startsWith('year-')) {
    const yr = periodKey.slice(5);
    whereSql = "WHERE substr(datetime(ps.started_at, 'localtime'), 1, 4) = ?";
    params.push(yr);
    periodTitle = `${yr} Wrapped`;
  } else if (periodKey.startsWith('month-')) {
    const ym = periodKey.slice(6);
    whereSql = "WHERE substr(datetime(ps.started_at, 'localtime'), 1, 7) = ?";
    params.push(ym);
    const [yr, mo] = ym.split('-');
    const monthNames = [
      'January', 'February', 'March', 'April', 'May', 'June',
      'July', 'August', 'September', 'October', 'November', 'December'
    ];
    periodTitle = `${monthNames[Number(mo) - 1] || mo} ${yr} Wrapped`;
  }

  const totals = db
    .prepare(`
      SELECT
        COALESCE(SUM(ps.active_seconds), 0) AS total_sec,
        COALESCE(SUM(ps.counted_as_play), 0) AS total_plays,
        COUNT(DISTINCT ps.track_id) AS unique_tracks,
        COUNT(DISTINCT substr(datetime(ps.started_at, 'localtime'), 1, 10)) AS days_listened,
        COALESCE(SUM(CASE WHEN ps.was_offline = 1 THEN ps.active_seconds ELSE 0 END), 0) AS offline_sec
      FROM play_sessions ps
      JOIN tracks t ON t.id = ps.track_id
      ${whereSql}
    `)
    .get(...params) as {
    total_sec: number;
    total_plays: number;
    unique_tracks: number;
    days_listened: number;
    offline_sec: number;
  };

  const uniqueArtistsRow = db
    .prepare(`
      SELECT COUNT(DISTINCT ta.artist_id) AS unique_artists
      FROM play_sessions ps
      JOIN track_artists ta ON ta.track_id = ps.track_id
      ${whereSql}
    `)
    .get(...params) as { unique_artists: number };

  const peakDay = db
    .prepare(`
      SELECT
        substr(datetime(ps.started_at, 'localtime'), 1, 10) AS day,
        ROUND(SUM(ps.active_seconds) / 60.0, 1) AS minutes,
        SUM(ps.counted_as_play) AS plays
      FROM play_sessions ps
      ${whereSql}
      GROUP BY day
      ORDER BY minutes DESC
      LIMIT 1
    `)
    .get(...params) as { day: string; minutes: number; plays: number } | undefined;

  const topArtists = db
    .prepare(`
      SELECT
        a.id,
        a.name,
        a.image_path,
        SUM(ps.counted_as_play) AS plays,
        ROUND(SUM(ps.active_seconds) / 60.0, 1) AS minutes,
        MIN(substr(datetime(ps.started_at, 'localtime'), 1, 10)) AS first_listened_day
      FROM play_sessions ps
      JOIN track_artists ta ON ta.track_id = ps.track_id
      JOIN artists a ON a.id = ta.artist_id
      ${whereSql}
      GROUP BY a.id
      HAVING SUM(ps.active_seconds) > 0
      ORDER BY plays DESC, minutes DESC
      LIMIT 5
    `)
    .all(...params) as Array<{
    id: number;
    name: string;
    image_path: string | null;
    plays: number;
    minutes: number;
    first_listened_day: string;
  }>;

  let topArtistFavoriteTrack: { title: string; plays: number } | null = null;
  if (topArtists[0]) {
    const artistWhere = whereSql ? `${whereSql} AND ta.artist_id = ?` : 'WHERE ta.artist_id = ?';
    topArtistFavoriteTrack = (db
      .prepare(`
        SELECT t.title, SUM(ps.counted_as_play) AS plays
        FROM play_sessions ps
        JOIN tracks t ON t.id = ps.track_id
        JOIN track_artists ta ON ta.track_id = t.id
        ${artistWhere}
        GROUP BY t.id
        ORDER BY plays DESC, SUM(ps.active_seconds) DESC
        LIMIT 1
      `)
      .get(...params, topArtists[0].id) as { title: string; plays: number } | undefined) || null;
  }

  const rawTopTracks = db
    .prepare(`
      SELECT
        t.id,
        t.title,
        a.name AS artist_name,
        t.cover_path,
        t.duration_sec,
        (t.file_path IS NOT NULL OR t.storage_key IS NOT NULL) AS has_file,
        SUM(ps.counted_as_play) AS plays,
        ROUND(SUM(ps.active_seconds) / 60.0, 1) AS minutes
      FROM play_sessions ps
      JOIN tracks t ON t.id = ps.track_id
      JOIN artists a ON a.id = t.artist_id
      ${whereSql}
      GROUP BY t.id
      HAVING SUM(ps.active_seconds) > 0
      ORDER BY plays DESC, minutes DESC
      LIMIT 25
    `)
    .all(...params) as Array<{
    id: number;
    title: string;
    artist_name: string;
    cover_path: string | null;
    duration_sec: number;
    has_file: number;
    plays: number;
    minutes: number;
  }>;

  const rawSingleDayObsession = db
    .prepare(`
      SELECT
        t.id AS track_id,
        t.title,
        a.name AS artist_name,
        t.cover_path,
        substr(datetime(ps.started_at, 'localtime'), 1, 10) AS day,
        SUM(ps.counted_as_play) AS plays_in_day,
        ROUND(SUM(ps.active_seconds) / 60.0, 1) AS minutes_in_day
      FROM play_sessions ps
      JOIN tracks t ON t.id = ps.track_id
      JOIN artists a ON a.id = t.artist_id
      ${whereSql}
      GROUP BY t.id, day
      HAVING plays_in_day > 0
      ORDER BY plays_in_day DESC, minutes_in_day DESC
      LIMIT 1
    `)
    .get(...params) as
    | {
        track_id: number;
        title: string;
        artist_name: string;
        cover_path: string | null;
        day: string;
        plays_in_day: number;
        minutes_in_day: number;
      }
    | undefined;

  const wrappedTrackIds = Array.from(
    new Set([
      ...rawTopTracks.map((t) => t.id),
      ...(rawSingleDayObsession ? [rawSingleDayObsession.track_id] : [])
    ])
  );
  const wrappedArtistMap = wrappedTrackIds.length ? getTrackArtistMap(wrappedTrackIds) : new Map();

  const topTracks = rawTopTracks.map((t) => {
    const refs = wrappedArtistMap.get(t.id);
    return {
      ...t,
      artist_name: refs?.length ? refs.map((r: { name: string }) => r.name).join(', ') : t.artist_name
    };
  });

  const singleDayObsession = rawSingleDayObsession
    ? {
        ...rawSingleDayObsession,
        artist_name: wrappedArtistMap.get(rawSingleDayObsession.track_id)?.length
          ? wrappedArtistMap.get(rawSingleDayObsession.track_id)!.map((r: { name: string }) => r.name).join(', ')
          : rawSingleDayObsession.artist_name
      }
    : undefined;

  const topGenres = db
    .prepare(`
      SELECT
        COALESCE(NULLIF(t.genre, ''), 'Indie / Local Mix') AS genre,
        SUM(ps.counted_as_play) AS plays,
        ROUND(SUM(ps.active_seconds) / 60.0, 1) AS minutes
      FROM play_sessions ps
      JOIN tracks t ON t.id = ps.track_id
      ${whereSql}
      GROUP BY genre
      ORDER BY minutes DESC
      LIMIT 5
    `)
    .all(...params) as Array<{ genre: string; plays: number; minutes: number }>;

  // 24-hour listening clock
  const rawHours = db
    .prepare(`
      SELECT
        CAST(substr(datetime(ps.started_at, 'localtime'), 12, 2) AS INTEGER) AS hr,
        ROUND(SUM(ps.active_seconds) / 60.0, 1) AS minutes
      FROM play_sessions ps
      ${whereSql}
      GROUP BY hr
    `)
    .all(...params) as Array<{ hr: number; minutes: number }>;

  const hourlyClock = Array.from({ length: 24 }, (_, hr) => ({
    hour: hr,
    minutes: rawHours.find((r) => r.hr === hr)?.minutes || 0
  }));

  // Compute listening persona from peak 6-hour quadrant
  const nightMin = [22, 23, 0, 1, 2, 3, 4].reduce((s, h) => s + hourlyClock[h].minutes, 0);
  const morningMin = [5, 6, 7, 8, 9, 10, 11].reduce((s, h) => s + hourlyClock[h].minutes, 0);
  const afternoonMin = [12, 13, 14, 15, 16, 17].reduce((s, h) => s + hourlyClock[h].minutes, 0);
  const eveningMin = [18, 19, 20, 21].reduce((s, h) => s + hourlyClock[h].minutes, 0);
  const maxBucket = Math.max(nightMin, morningMin, afternoonMin, eveningMin);

  let persona = { title: 'Midnight Sonic Voyager', subtitle: 'Your headphones come alive after dark.' };
  if (maxBucket === morningMin && morningMin > 0) {
    persona = { title: 'Sunrise Rhythm Setter', subtitle: 'You power up your mornings with music first.' };
  } else if (maxBucket === afternoonMin && afternoonMin > 0) {
    persona = { title: 'Daylight Flow Architect', subtitle: 'Music fuels your afternoon focus sessions.' };
  } else if (maxBucket === eveningMin && eveningMin > 0) {
    persona = { title: 'Golden Hour Listener', subtitle: 'Evenings are your peak soundtrack window.' };
  }

  const periodDays = (
    db
      .prepare(`
        SELECT DISTINCT substr(datetime(ps.started_at, 'localtime'), 1, 10) AS day
        FROM play_sessions ps
        ${whereSql}
        ORDER BY day ASC
      `)
      .all(...params) as Array<{ day: string }>
  ).map((r) => r.day);
  const streaks = computeStreaks(periodDays);

  const devices = db
    .prepare(`
      SELECT
        MAX(d.nickname) AS nickname,
        MAX(d.platform) AS platform,
        ps.player_app,
        SUM(ps.counted_as_play) AS plays,
        ROUND(SUM(ps.active_seconds) / 60.0, 1) AS minutes
      FROM play_sessions ps
      JOIN devices d ON d.id = ps.device_id
      ${whereSql}
      GROUP BY LOWER(TRIM(d.nickname)), LOWER(TRIM(d.platform)), ps.player_app
      ORDER BY minutes DESC
    `)
    .all(...params) as Array<{
    nickname: string;
    platform: string;
    player_app: string;
    plays: number;
    minutes: number;
  }>;

  const totalMinutes = Math.round((totals.total_sec / 60) * 10) / 10;
  const offlineMinutes = Math.round((totals.offline_sec / 60) * 10) / 10;

  return {
    periodKey,
    periodTitle,
    totals: {
      totalMinutes,
      totalHours: Math.round((totals.total_sec / 3600) * 10) / 10,
      totalPlays: totals.total_plays,
      uniqueArtists: uniqueArtistsRow.unique_artists,
      uniqueTracks: totals.unique_tracks,
      daysListened: totals.days_listened,
      offlineMinutes,
      onlineMinutes: Math.max(0, Math.round((totalMinutes - offlineMinutes) * 10) / 10),
      offlinePercent:
        totals.total_sec > 0 ? Math.round((totals.offline_sec / totals.total_sec) * 100) : 0
    },
    peakDay: peakDay || null,
    topArtists: topArtists.map((a, idx) => ({
      ...a,
      favoriteTrack: idx === 0 ? topArtistFavoriteTrack : null
    })),
    topTracks: topTracks.slice(0, 5),
    playlistTrackIds: topTracks.map((t) => t.id),
    singleDayObsession: singleDayObsession || null,
    topGenres,
    hourlyClock,
    persona,
    streaks,
    devices
  };
}
