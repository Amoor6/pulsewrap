import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import { createServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { listenedSeconds } from '../src/client/listeningClock.ts';

const sample = (position, now, rate = 1) => ({ position, now, rate });
assert.equal(listenedSeconds(sample(10, 0), sample(24, 14000)), 14, 'throttled background timers');
assert.equal(listenedSeconds(sample(10, 0), sample(10, 14000)), 0, 'stall');
assert.equal(listenedSeconds(sample(10, 0), sample(3, 1000)), 0, 'rewind');
assert.equal(listenedSeconds(sample(10, 0), sample(40, 1000)), 0, 'forward seek');
assert.equal(listenedSeconds(sample(10, 0, 2), sample(12, 1000, 2)), 1, '2× playback');

const project = path.resolve(import.meta.dirname, '..');
const fixture = await fs.mkdtemp(path.join(os.tmpdir(), 'pulsewrap-tracking-'));
const processes = [];
const sockets = [];
let db;

async function eventually(label, check, timeout = 12000) {
  const end = Date.now() + timeout;
  do {
    const value = await check();
    if (value) return value;
    await delay(175);
  } while (Date.now() < end);
  throw new Error(`Timed out: ${label}`);
}

async function start(command, args, options) {
  const child = spawn(command, args, options);
  processes.push(child);
  let stderr = '';
  child.stderr?.on('data', (chunk) => { stderr = (stderr + chunk).slice(-6000); });
  await new Promise((resolve, reject) => {
    child.once('spawn', resolve);
    child.once('error', reject);
  });
  child.on('exit', (code) => {
    if (code) console.error(`${command} exited with ${code}\n${stderr}`);
  });
}

function wave(seconds) {
  const audio = Buffer.alloc(44 + seconds * 8000 * 2);
  audio.write('RIFF', 0);
  audio.writeUInt32LE(audio.length - 8, 4);
  audio.write('WAVEfmt ', 8);
  audio.writeUInt32LE(16, 16);
  audio.writeUInt16LE(1, 20);
  audio.writeUInt16LE(1, 22);
  audio.writeUInt32LE(8000, 24);
  audio.writeUInt32LE(16000, 28);
  audio.writeUInt16LE(2, 32);
  audio.writeUInt16LE(16, 34);
  audio.write('data', 36);
  audio.writeUInt32LE(audio.length - 44, 40);
  return audio;
}

async function connect(url) {
  const socket = new WebSocket(url);
  sockets.push(socket);
  await new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve, { once: true });
    socket.addEventListener('error', reject, { once: true });
  });
  let id = 0;
  const calls = new Map();
  socket.addEventListener('message', ({ data }) => {
    const { id, result, error } = JSON.parse(data);
    const call = calls.get(id);
    if (!call) return;
    calls.delete(id);
    if (error) call.reject(new Error(error.message));
    else call.resolve(result);
  });
  return (method, params = {}) => new Promise((resolve, reject) => {
    calls.set(++id, { resolve, reject });
    socket.send(JSON.stringify({ id, method, params }));
  });
}

try {
  await fs.access(path.join(project, 'dist/client/sw.js'));
  await fs.cp(path.join(project, 'src/server'), path.join(fixture, 'src/server'), { recursive: true });
  await fs.symlink(path.join(project, 'node_modules'), path.join(fixture, 'node_modules'));
  await fs.symlink(path.join(project, 'dist'), path.join(fixture, 'dist'));
  await fs.writeFile(path.join(fixture, 'package.json'), '{"type":"module"}');
  const musicDir = path.join(fixture, 'music');
  await fs.mkdir(musicDir);
  await fs.mkdir(path.join(fixture, 'data'));
  await fs.writeFile(path.join(musicDir, 'Test Artist - Alpha.wav'), wave(33));
  await fs.writeFile(path.join(musicDir, 'Test Artist - Bravo.wav'), wave(32));

  const listener = createServer();
  await new Promise((resolve) => listener.listen(0, '127.0.0.1', resolve));
  const httpPort = listener.address().port;
  await new Promise((resolve) => listener.close(resolve));
  await fs.writeFile(path.join(fixture, 'data/settings.json'), JSON.stringify({
    musicDir, httpPort, watchTelegramDesktopDownloads: false, enableOnlineEnrichment: false,
    telegramBotToken: '', telegramAllowedUserId: '', telegramProxyUrl: ''
  }));
  const origin = `http://127.0.0.1:${httpPort}`;
  const api = async (endpoint, body, method = body === undefined ? 'GET' : 'POST') => {
    const response = await fetch(origin + endpoint, {
      method,
      headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body)
    });
    assert.ok(response.ok, `${endpoint}: HTTP ${response.status}`);
    return response.json();
  };
  await start(process.execPath, ['--import', 'tsx', 'src/server/index.ts'], {
    cwd: fixture, stdio: ['ignore', 'ignore', 'pipe']
  });
  const library = await eventually('isolated library scan', async () => {
    const result = await api('/api/library').catch(() => null);
    return result?.tracks.length === 2 && result;
  });
  const alpha = library.tracks.find(({ title }) => title === 'Alpha').id;
  const bravo = library.tracks.find(({ title }) => title === 'Bravo').id;
  const createdPl = await api('/api/playlists', { name: 'Test Playlist', trackIds: [bravo, alpha] });
  const tinyPng = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
    'base64'
  );
  const coverForm = new FormData();
  coverForm.append('file', new Blob([tinyPng], { type: 'image/png' }), 'cover.png');
  const coverUploadRes = await fetch(`${origin}/api/playlists/${createdPl.playlistId}/cover`, {
    method: 'POST',
    body: coverForm
  });
  assert.ok(coverUploadRes.ok, 'playlist cover upload succeeded');
  await api(`/api/tracks/${bravo}/lyrics`, { plainLyrics: 'Offline lyrics test fixture.', source: 'manual' }, 'PUT');
  const range = await fetch(`${origin}/api/stream/${alpha}`, { headers: { Range: 'bytes=0-31' } });
  assert.equal(range.status, 206);
  assert.equal(range.headers.get('accept-ranges'), 'bytes');

  const profile = path.join(fixture, 'browser');
  await start(process.env.CHROMIUM || 'chromium', [
    '--headless', '--disable-gpu', '--disable-dev-shm-usage', '--no-first-run',
    '--disable-background-networking', '--autoplay-policy=no-user-gesture-required',
    '--remote-debugging-port=0', `--user-data-dir=${profile}`, 'about:blank'
  ], { stdio: ['ignore', 'ignore', 'pipe'] });
  const activePort = await eventually('Chromium debugging socket', () =>
    fs.readFile(path.join(profile, 'DevToolsActivePort'), 'utf8').catch(() => null)
  );
  const [port, browserPath] = activePort.trim().split('\n');
  const browser = await connect(`ws://127.0.0.1:${port}${browserPath}`);

  async function openPage(offline) {
    const { targetId } = await browser('Target.createTarget', { url: 'about:blank' });
    const target = await eventually('page target', async () =>
      (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()).find(({ id }) => id === targetId)
    );
    const call = await connect(target.webSocketDebuggerUrl);
    const evaluate = async (expression) => {
      const result = await call('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
      if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? expression);
      return result.result.value;
    };
    const network = (offline) => call('Network.emulateNetworkConditions', {
      offline, latency: 0, downloadThroughput: -1, uploadThroughput: -1
    });
    await call('Network.enable');
    await network(offline);
    await call('Page.navigate', { url: origin });
    await eventually('songs rendered', async () => (await evaluate('document.body?.textContent'))?.includes('Alpha'));
    return { targetId, evaluate, network, call };
  }

  let page = await openPage(false);
  const evaluate = (expression) => page.evaluate(expression);
  const click = (text) => evaluate(`Array.from(document.querySelectorAll('button')).find(
    button => button.textContent.trim() === ${JSON.stringify(text)}
  )?.click()`);
  const row = (title) => `Array.from(document.querySelectorAll('.group')).find(
    row => row.querySelector('img')?.alt === ${JSON.stringify(title)} || row.textContent.includes(${JSON.stringify(title)})
  )`;
  const play = (title) => evaluate(`${row(title)}.click()`);
  const badge = (title, count) => evaluate(`${row(title)}.textContent.includes('${count}x')`);
  const audio = (expression) => evaluate(`(audio => ${expression})(document.querySelector('audio'))`);
  await eventually('service worker activated', () => evaluate('Boolean(navigator.serviceWorker.controller)'));

  await evaluate(`document.querySelector('button[aria-label="Test Playlist"]').click()`);
  await eventually('playlist selected', () => evaluate(
    `document.querySelector('[aria-label="Sort songs"]').options[0].textContent === 'Playlist order'`
  ));
  await evaluate(`(() => {
    const sort = document.querySelector('[aria-label="Sort songs"]');
    sort.value = 'title';
    sort.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  await eventually('playlist sorted alphabetically', () => evaluate(
    `Array.from(document.querySelectorAll('.group')).find(row => /Alpha|Bravo/.test(row.textContent))?.textContent.includes('Alpha')`
  ));
  async function gesture(selector, dx, dy, hold = 0) {
    const { x, y } = await evaluate(`(() => {
      const row = ${selector};
      row.scrollIntoView({ block: 'center' });
      const rect = row.getBoundingClientRect();
      return { x: Math.round(rect.left + rect.width * 0.4), y: Math.round(rect.top + rect.height / 2) };
    })()`);
    const touch = (type, points) => page.call('Input.dispatchTouchEvent', { type, touchPoints: points });
    await touch('touchStart', [{ x, y }]);
    if (hold) await delay(hold);
    if (dx || dy) {
      await touch('touchMove', [{ x: x + dx / 2, y: y + dy / 2 }]);
      await touch('touchMove', [{ x: x + dx, y: y + dy }]);
    }
    await touch('touchEnd', []);
  }

  await gesture(row('Bravo'), 0, 0, 550);
  await eventually('long press opens song options', () => evaluate(`Boolean(document.querySelector('[aria-label="Song options"]'))`));
  await click('Play Next');
  await eventually('Play Next menu action queued', () => evaluate(
    `document.querySelector('[aria-label="Up Next"]').textContent.includes('(1)')`
  ));
  await evaluate(`document.querySelector('button[aria-label="Up Next"]').click()`);
  await evaluate(`document.querySelector('[aria-label="Remove Bravo from Up Next"]').click()`);
  await evaluate(`document.querySelector('[aria-label="Close Up Next"]').click()`);
  await gesture(row('Bravo'), 75, 0);
  await eventually('right swipe queued Bravo', () => evaluate(
    `document.querySelector('[aria-label="Up Next"]').textContent.includes('(1)')`
  ));
  await gesture(row('Alpha'), -75, 0);
  await eventually('left swipe opens playlist picker', () => evaluate(`Boolean(document.querySelector('[aria-label="Add to playlist"]'))`));
  await gesture(`document.querySelector('[aria-label="Close song options"]')`, 0, 58);
  await eventually('down swipe dismisses song sheet', () => evaluate(`!document.querySelector('[aria-label="Add to playlist"]')`));
  console.log('Passed playlist sorting, long press, Play Next, both song swipes and sheet dismissal.');
  await click('Save Offline');
  await eventually('tracks downloaded', () => evaluate(
    `Array.from(document.querySelectorAll('button[title="Saved offline"]')).length === 2`
  ));
  await play('Alpha');
  await eventually('online playback', () => audio('audio.currentTime >= 2'));
  await audio('audio.pause()');
  const pausedAt = await audio('audio.currentTime');
  await delay(1700);
  assert.equal(await audio('audio.currentTime'), pausedAt);
  await audio('(audio.currentTime = 31, audio.play())');
  await eventually('queued Bravo played after Alpha', () =>
    evaluate('document.title.startsWith("Bravo") && !document.querySelector("audio").paused')
  );
  assert.equal(await badge('Alpha', 1), false, 'paused time and a seek do not qualify');

  // Open the existing Now Playing UI and fetch the fixture lyrics once.
  await evaluate(`document.querySelector('[title="Open Now Playing"]')?.click()`);
  await eventually('Now Playing open', () => evaluate(
    `Array.from(document.querySelectorAll('button')).some(button => button.textContent.trim() === 'Lyrics')`
  ));
  await click('Lyrics');
  await eventually('lyrics fetched', () => evaluate('document.body.textContent.includes("Offline lyrics test fixture.")'));
  await click('Player');
  await evaluate(`document.querySelector('[aria-label="Repeat mode"]')?.click()`);
  await evaluate(`document.querySelector('[aria-label="Repeat mode"]')?.click()`);
  await page.network(true);
  await eventually('offline state', () => evaluate('!navigator.onLine'));
  await eventually('offline play count displayed', () => badge('Bravo', 1), 36000);
  assert.equal(await badge('Bravo', 2), false);
  await eventually('repeat one starts a fresh pass', () => audio('audio.currentTime < 4 && !audio.paused'));
  await click('Lyrics');
  await eventually('lyrics visible offline', () => evaluate('document.body.textContent.includes("Offline lyrics test fixture.")'));
  const source = await audio('audio.currentSrc');
  const checkpoint = await audio('audio.currentTime');
  await page.network(false);
  await evaluate(`navigator.serviceWorker.dispatchEvent(new Event('controllerchange'))`);
  await eventually('pending play uploaded', async () => (await api('/api/stats?range=all')).summary.rangePlays === 1);
  assert.equal(await audio('audio.currentSrc'), source, 'reconnect preserves the current Blob URL');
  assert.ok(await audio('audio.currentTime') >= checkpoint, 'reconnect preserves playback position');
  await eventually('repeat play counted once again', () => badge('Bravo', 2), 36000);
  await eventually('repeat synced', async () => (await api('/api/stats?range=all')).summary.rangePlays === 2);
  console.log('Passed pause/seek, queue, offline lyrics, live badges, reconnect continuity and repeat-one.');

  await page.network(true);
  await evaluate(`document.querySelector('[aria-label="Close Now Playing"]')?.click()`);
  await play('Alpha');
  await eventually('Alpha offline badge before closing', () => badge('Alpha', 1), 36000);
  await browser('Target.closeTarget', { targetId: page.targetId });
  page = await openPage(true);
  await eventually('persisted Alpha badge after offline reopen', () => badge('Alpha', 1));
  await eventually('playback persistence restores Alpha paused on offline reopen', () => evaluate(
    `Boolean(document.querySelector('[title="Open Now Playing"]')?.textContent?.includes('Alpha')) && document.querySelector('audio')?.paused === true`
  ));
  await eventually('offline playlist cover art rendered from IndexedDB blob URL', () => evaluate(
    `Boolean(document.querySelector('button[aria-label="Test Playlist"] img')?.src?.startsWith('blob:'))`
  ));
  assert.equal(await evaluate('document.querySelector(\'[aria-label="Sort songs"]\').value'), 'manual');
  await evaluate(`document.querySelector('button[aria-label="Test Playlist"]').click()`);
  await eventually('playlist sort preference restored', () =>
    evaluate(`document.querySelector('[aria-label="Sort songs"]').value === 'title'`)
  );
  await page.network(false);

  db = new DatabaseSync(path.join(fixture, 'data/pulsewrap.db'), { readOnly: true });
  const sessions = (id) => db.prepare('SELECT * FROM play_sessions WHERE track_id = ? ORDER BY started_at').all(id);
  await eventually('orphaned offline receipt synced after close', () =>
    sessions(alpha).some(({ counted_as_play, was_offline }) => counted_as_play === 1 && was_offline === 1)
  );
  const saved = sessions(alpha).find(({ counted_as_play }) => counted_as_play === 1);
  const replay = {
    uuid: saved.uuid, trackId: alpha, startedAt: saved.started_at, endedAt: saved.started_at,
    activeSeconds: 2, wasOffline: false
  };
  const device = { id: saved.device_id, nickname: 'Fixture browser', platform: 'Linux Web' };
  await api('/api/sessions/sync', { device, sessions: [replay, replay] });
  const stored = sessions(alpha).find(({ uuid }) => uuid === saved.uuid);
  assert.equal(stored.active_seconds, saved.active_seconds);
  assert.equal(stored.ended_at, saved.ended_at);
  assert.equal(stored.was_offline, 1);
  assert.equal(sessions(bravo).filter(({ counted_as_play }) => counted_as_play).length, 2);
  assert.equal((await api('/api/stats?range=all')).summary.rangePlays, 3);
  assert.equal((await api('/api/library')).tracks.find(({ id }) => id === alpha).play_count, 1);
  await eventually('client totals reconciled', () => badge('Alpha', 1));
  assert.equal(await badge('Alpha', 2), false);
  console.log('Passed offline close/reopen, sort persistence, recovery, idempotent retries and dashboard/catalog totals.');

  const threshold = {
    uuid: 'fixture-exact-threshold', trackId: alpha, startedAt: new Date().toISOString(),
    activeSeconds: 29.99, wasOffline: false
  };
  await api('/api/sessions/sync', { device, sessions: [threshold] });
  assert.equal((await api('/api/stats?range=all')).summary.rangePlays, 3);
  await api('/api/sessions/sync', { device, sessions: [{ ...threshold, activeSeconds: 30, wasOffline: true }] });
  await evaluate(`document.querySelector('[aria-label="Refresh play counts"]').click()`);
  await eventually('manual refresh pulls the exact-threshold play', () => badge('Alpha', 2));
  assert.equal(sessions(alpha).find(({ uuid }) => uuid === threshold.uuid).was_offline, 1);
  assert.equal((await api('/api/stats?range=all')).summary.rangePlays, 4);
  console.log('Passed exact 30-second threshold, offline flag update and manual refresh.');

  // Offline-first Liked Songs toggle + sync back to SQLite on reconnect
  await evaluate(`document.querySelector('button[aria-label="Test Playlist"]').click()`);
  await page.network(true);
  await eventually('offline before liking', () => evaluate('!navigator.onLine'));
  await evaluate(`document.querySelector('[aria-label="Like Alpha"]').click()`);
  await eventually('Liked Songs pill shows 1 offline', () => evaluate(
    `document.querySelector('button[aria-label="Liked Songs"]')?.textContent?.includes('(1)')`
  ));
  await evaluate(`document.querySelector('button[aria-label="Liked Songs"]').click()`);
  await eventually('Liked Songs view filters to Alpha only', () => evaluate(
    `Array.from(document.querySelectorAll('.group')).filter(r => r.textContent.includes('Alpha')).length === 1 && !Array.from(document.querySelectorAll('.group')).some(r => r.textContent.includes('Bravo'))`
  ));
  await page.network(false);
  await evaluate(`document.querySelector('[aria-label="Refresh play counts"]').click()`);
  await eventually('offline like synced to SQLite', async () =>
    (await api('/api/library')).tracks.find(({ id }) => id === alpha)?.is_liked === 1
  );
  console.log('Passed offline cover art caching, playback persistence, and offline-first Liked Songs sync.');

  // Vault Backup (.db + .json) & Listening Session Deletion
  const sqliteBackupRes = await fetch(`${origin}/api/backup/sqlite`);
  assert.equal(sqliteBackupRes.status, 200);
  const sqliteBuf = Buffer.from(await sqliteBackupRes.arrayBuffer());
  assert.equal(sqliteBuf.subarray(0, 16).toString('utf8'), 'SQLite format 3\0');

  const jsonBackup = await api('/api/backup/json');
  assert.equal(jsonBackup.tracks.length, 2);
  assert.equal(jsonBackup.tracks.find(({ id }) => id === alpha)?.is_liked, 1);
  assert.ok(jsonBackup.play_sessions.length >= 4);

  const delRes = await fetch(`${origin}/api/sessions/${threshold.uuid}`, { method: 'DELETE' });
  assert.equal(delRes.status, 200);
  assert.equal((await api('/api/stats?range=all')).summary.rangePlays, 3);
  console.log('Passed SQLite/JSON Vault Backup and session deletion cleanup.');

  // Wave 2 APIs: Track cover upload, M3U export/import, JSON restore, Live Linux MPRIS handoff, track delete
  const trackCoverForm = new FormData();
  trackCoverForm.append('file', new Blob([tinyPng], { type: 'image/png' }), 'song.png');
  const trackCoverRes = await fetch(`${origin}/api/tracks/${alpha}/cover`, {
    method: 'POST',
    body: trackCoverForm
  });
  assert.equal(trackCoverRes.status, 200);
  const trackCoverJson = await trackCoverRes.json();
  assert.ok(trackCoverJson.cover_path?.startsWith('track-'));

  const m3uRes = await fetch(`${origin}/api/playlists/${createdPl.playlistId}/m3u`);
  assert.equal(m3uRes.status, 200);
  const m3uText = await m3uRes.text();
  assert.ok(m3uText.startsWith('#EXTM3U') && m3uText.includes('Alpha') && m3uText.includes('Bravo'));

  const importedM3u = await api('/api/playlists/import-m3u', {
    name: 'Imported Mix',
    content: m3uText
  });
  assert.equal(importedM3u.matched, 2);

  // Restore deleted session from earlier JSON backup snapshot (idempotent merge)
  const restored = await api('/api/backup/restore-json', jsonBackup);
  assert.equal(restored.restoredSessions, 1);
  assert.equal((await api('/api/stats?range=all')).summary.rangePlays, 4);

  // Live Linux MPRIS Now-Playing heartbeat & clear
  await api('/api/mpris/now-playing', {
    device: { id: 'linux-mpris-test', nickname: 'Test Linux' },
    playerApp: 'Amberol',
    status: 'Playing',
    artist: 'Test Artist',
    title: 'Alpha',
    durationSec: 33,
    positionSec: 12
  });
  const liveNow = await api('/api/now-playing/live');
  assert.equal(liveNow.items.length, 1);
  assert.equal(liveNow.items[0].trackId, alpha);
  assert.equal(liveNow.items[0].positionSec, 12);
  await api('/api/mpris/now-playing', {
    device: { id: 'linux-mpris-test', nickname: 'Test Linux' },
    playerApp: 'Amberol',
    status: 'Stopped'
  });
  assert.equal((await api('/api/now-playing/live')).items.length, 0);
  console.log('Passed Wave 2 track cover, M3U export/import, JSON Vault restore, and live Linux handoff.');

  // Wave 3 APIs & PC scroll guard: lyrics offset, 24h clock & weekday stats, ArrowDown not hijacked
  const offsetRes = await api(`/api/tracks/${bravo}/lyrics/offset`, { offsetMs: 1500 }, 'PATCH');
  assert.equal(offsetRes.offsetMs, 1500);
  const lyricsWithOffset = await api(`/api/tracks/${bravo}/lyrics`);
  assert.equal(lyricsWithOffset.offsetMs, 1500);

  const fullStats = await api('/api/stats?range=all');
  assert.equal(fullStats.hourlyClock.length, 24);
  assert.equal(fullStats.weekdayActivity.length, 7);

  const arrowDownPrevented = await evaluate(`(() => {
    const ev = new KeyboardEvent('keydown', { key: 'ArrowDown', cancelable: true, bubbles: true });
    window.dispatchEvent(ev);
    return ev.defaultPrevented;
  })()`);
  assert.equal(arrowDownPrevented, false, 'Plain ArrowDown must not be hijacked on PC');
  console.log('Passed Wave 3 lyrics sync offset, 24h/weekday Monitor stats, and PC ArrowDown scrolling.');
} finally {
  db?.close();
  for (const socket of sockets) socket.close();
  await Promise.all(processes.map(async (child) => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    await new Promise((resolve) => {
      child.once('exit', resolve);
      child.kill();
    });
  }));
  await fs.rm(fixture, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
