import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import crypto from 'node:crypto';
import os from 'node:os';

const execFileAsync = promisify(execFile);

const SERVER_URL = (process.env.PULSEWRAP_SERVER_URL || 'http://127.0.0.1:4580').replace(/\/$/, '');
const DEVICE_ID = process.env.PULSEWRAP_DEVICE_ID || `linux-mpris-${os.hostname()}`;
const DEVICE_NAME = process.env.PULSEWRAP_DEVICE_NAME || `Linux (${os.hostname()})`;
const POLL_INTERVAL_MS = 2000;

const PRETTY_PLAYER_NAMES: Record<string, string> = {
  amberol: 'Amberol',
  'io.bassi.Amberol': 'Amberol',
  g4music: 'Gapless',
  'com.github.neithern.g4music': 'Gapless',
  lollypop: 'Lollypop',
  strawberry: 'Strawberry',
  elisa: 'Elisa',
  rhythmbox: 'Rhythmbox',
  audacious: 'Audacious',
  mpv: 'MPV',
  vlc: 'VLC',
  spotify: 'Spotify',
  telegram: 'Telegram Desktop',
  'org.telegram.desktop': 'Telegram Desktop',
  cmus: 'cmus',
  mpd: 'MPD'
};

const BROWSER_PREFIXES = ['chromium', 'chrome', 'firefox', 'brave', 'zen', 'plasma-browser', 'edge'];

interface ActiveSession {
  uuid: string;
  playerRaw: string;
  playerPretty: string;
  trackKey: string;
  artist: string;
  title: string;
  durationSec: number;
  fileUrl: string;
  startedAt: string;
  activeSeconds: number;
  lastPositionSec: number;
  lastTickMs: number;
  unsyncedDeltaSec: number;
}

const sessions = new Map<string, ActiveSession>();
const offlineBuffer: Array<{
  uuid: string;
  artist: string;
  title: string;
  durationSec: number;
  fileUrl: string;
  playerApp: string;
  startedAt: string;
  endedAt: string;
  activeSeconds: number;
}> = [];

function formatPlayerName(raw: string): string {
  const clean = raw.split('.instance')[0];
  if (PRETTY_PLAYER_NAMES[clean]) return PRETTY_PLAYER_NAMES[clean];
  for (const [k, v] of Object.entries(PRETTY_PLAYER_NAMES)) {
    if (clean.toLowerCase().includes(k.toLowerCase())) return v;
  }
  const segs = clean.split('.');
  const last = segs[segs.length - 1] || clean;
  return last.charAt(0).toUpperCase() + last.slice(1);
}

function isBrowserPlayer(raw: string): boolean {
  const lower = raw.toLowerCase();
  return BROWSER_PREFIXES.some((b) => lower.includes(b));
}

async function runPlayerctl(args: string[]): Promise<string> {
  try {
    const { stdout } = await execFileAsync('playerctl', args, { timeout: 1500 });
    // Only strip the trailing newline: a full trim() would eat the leading tab of
    // tab-separated metadata when {{artist}} is empty, shifting every field left
    // (title became the length in µs and the PulseWrap browser guard was bypassed).
    return stdout.replace(/\r?\n+$/, '');
  } catch {
    return '';
  }
}

async function flushSessionToServer(s: ActiveSession): Promise<void> {
  if (s.activeSeconds < 3) return;
  const payload = {
    uuid: s.uuid,
    artist: s.artist,
    title: s.title,
    durationSec: s.durationSec,
    fileUrl: s.fileUrl,
    playerApp: s.playerPretty,
    startedAt: s.startedAt,
    endedAt: new Date().toISOString(),
    activeSeconds: Math.round(s.activeSeconds * 10) / 10
  };

  try {
    const res = await fetch(`${SERVER_URL}/api/mpris/session`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        device: { id: DEVICE_ID, nickname: DEVICE_NAME, platform: 'Linux MPRIS' },
        session: payload
      }),
      signal: AbortSignal.timeout(3000)
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    s.unsyncedDeltaSec = 0;

    // Also flush any buffered sessions if server was temporarily down
    while (offlineBuffer.length > 0) {
      const item = offlineBuffer[0];
      const r2 = await fetch(`${SERVER_URL}/api/mpris/session`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          device: { id: DEVICE_ID, nickname: DEVICE_NAME, platform: 'Linux MPRIS' },
          session: item
        }),
        signal: AbortSignal.timeout(3000)
      });
      if (!r2.ok) break;
      offlineBuffer.shift();
    }
  } catch {
    // Buffer locally in memory if server is restarting or on a 2nd Linux PC while main laptop sleeps
    const existingIdx = offlineBuffer.findIndex((x) => x.uuid === payload.uuid);
    if (existingIdx >= 0) {
      offlineBuffer[existingIdx] = payload;
    } else if (offlineBuffer.length < 2000) {
      offlineBuffer.push(payload);
    }
  }
}

async function sendNowPlayingHeartbeat(
  playerPretty: string,
  status: 'Playing' | 'Paused' | 'Stopped',
  info?: { artist: string; title: string; durationSec: number; positionSec: number; fileUrl: string }
): Promise<void> {
  try {
    await fetch(`${SERVER_URL}/api/mpris/now-playing`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        device: { id: DEVICE_ID, nickname: DEVICE_NAME },
        playerApp: playerPretty,
        status,
        ...(info || {})
      }),
      signal: AbortSignal.timeout(2000)
    });
  } catch {
    // non-fatal live indicator heartbeat
  }
}

async function pollPlayers(): Promise<void> {
  const listOut = await runPlayerctl(['-l']);
  const activePlayers = listOut ? listOut.split('\n').map((s) => s.trim()).filter(Boolean) : [];
  const seenPlayers = new Set<string>();
  const nowMs = Date.now();

  for (const player of activePlayers) {
    seenPlayers.add(player);
    const status = (await runPlayerctl(['-p', player, 'status'])).trim();
    if (status !== 'Playing') {
      const prev = sessions.get(player);
      if (prev) {
        prev.lastTickMs = nowMs;
        if (prev.unsyncedDeltaSec >= 2) {
          await flushSessionToServer(prev);
        }
        void sendNowPlayingHeartbeat(prev.playerPretty, 'Paused');
      }
      continue;
    }

    const metaRaw = await runPlayerctl([
      '-p',
      player,
      'metadata',
      '--format',
      '{{artist}}\t{{title}}\t{{mpris:length}}\t{{xesam:url}}\t{{album}}'
    ]);
    if (!metaRaw) continue;

    const [artist = '', title = '', lengthUsStr = '0', fileUrl = '', album = ''] = metaRaw.split('\t');
    if (!title.trim() && !fileUrl.trim()) continue;

    // Anti-Double-Count Guard: Ignore browser tabs playing inside our own PulseWrap Web Player
    if (isBrowserPlayer(player)) {
      if (
        album.includes('PulseWrap') ||
        title.includes('PulseWrap') ||
        fileUrl.includes(':4580') ||
        fileUrl.includes(':4583')
      ) {
        continue;
      }
    }

    const posStr = await runPlayerctl(['-p', player, 'position']);
    const posSec = parseFloat(posStr) || 0;
    const durationSec = Math.round((parseInt(lengthUsStr, 10) || 0) / 1_000_000);
    const trackKey = `${artist.trim().toLowerCase()}::${title.trim().toLowerCase()}::${fileUrl.trim()}`;

    const current = sessions.get(player);

    // Detect either a new song OR a song repeat/loop (position rewound near 0 after >= 30s played)
    const isLoopedRestart =
      current &&
      current.trackKey === trackKey &&
      current.activeSeconds >= 30 &&
      current.lastPositionSec > 25 &&
      posSec >= 0 &&
      posSec < 6 &&
      current.lastPositionSec - posSec > 20;

    if (!current || current.trackKey !== trackKey || isLoopedRestart) {
      if (current) {
        await flushSessionToServer(current);
      }
      sessions.set(player, {
        uuid: crypto.randomUUID(),
        playerRaw: player,
        playerPretty: formatPlayerName(player),
        trackKey,
        artist: artist.trim() || 'Unknown Artist',
        title: title.trim() || 'Unknown Track',
        durationSec,
        fileUrl: fileUrl.trim(),
        startedAt: new Date().toISOString(),
        activeSeconds: 0,
        lastPositionSec: posSec,
        lastTickMs: nowMs,
        unsyncedDeltaSec: 0
      });
      continue;
    }

    const elapsedSec = Math.min((nowMs - current.lastTickMs) / 1000, (POLL_INTERVAL_MS / 1000) * 2.5);
    if (elapsedSec > 0) {
      current.activeSeconds += elapsedSec;
      current.unsyncedDeltaSec += elapsedSec;
    }
    current.lastTickMs = nowMs;
    current.lastPositionSec = posSec;

    // Send lightweight live Now Playing heartbeat for cross-device Monitor & Handoff
    void sendNowPlayingHeartbeat(current.playerPretty, 'Playing', {
      artist: current.artist,
      title: current.title,
      durationSec: current.durationSec,
      positionSec: posSec,
      fileUrl: current.fileUrl
    });

    // Live sync every ~10 seconds so the Live Dashboard updates in real-time
    if (current.unsyncedDeltaSec >= 10) {
      await flushSessionToServer(current);
    }
  }

  // Finalize closed players
  for (const [player, sess] of sessions.entries()) {
    if (!seenPlayers.has(player)) {
      await flushSessionToServer(sess);
      void sendNowPlayingHeartbeat(sess.playerPretty, 'Stopped');
      sessions.delete(player);
    }
  }
}

console.log(`[PulseWrap MPRIS] Watching native Linux music players for "${DEVICE_NAME}" -> ${SERVER_URL}`);
setInterval(() => {
  void pollPlayers();
}, POLL_INTERVAL_MS);
void pollPlayers();
