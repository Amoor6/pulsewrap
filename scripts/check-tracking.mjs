import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import { createServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { listenedSeconds } from '../src/client/listeningClock.ts';
import { normalizeMtprotoSecret, parseProxyLinks } from '../src/server/tg-proxy-parser.ts';
import { extractSongNames } from '../src/server/song-list-parser.ts';
import { parseSpotifyCsv, parseSpotifyEmbedHtml } from '../src/server/spotify-parser.ts';
import {
  DEFAULT_MPRIS_ALLOWED_PLAYERS,
  shouldTrackMprisPlayback
} from '../src/server/mpris-filter.ts';

// MPRIS strict allowlist & video/untagged filter unit checks
const mprisCfg = {
  allowedPlayers: DEFAULT_MPRIS_ALLOWED_PLAYERS,
  ignoreUnknownArtist: true,
  ignoreVideoFiles: true
};
assert.equal(shouldTrackMprisPlayback({ playerRaw: 'spotify', artist: 'The Weeknd', title: 'Starboy', config: mprisCfg }).allowed, true);
assert.equal(shouldTrackMprisPlayback({ playerRaw: 'io.bassi.Amberol', artist: 'Future', title: 'Mask Off', config: mprisCfg }).allowed, true);
assert.equal(shouldTrackMprisPlayback({ playerRaw: 'org.telegram.desktop', artist: 'The Weeknd', title: 'Reminder', config: mprisCfg }).allowed, true);
assert.equal(shouldTrackMprisPlayback({ playerRaw: 'org.telegram.desktop', artist: 'Unknown Artist', title: 'Voice message', config: mprisCfg }).allowed, false);
assert.equal(shouldTrackMprisPlayback({ playerRaw: 'omaview', artist: 'Unknown Artist', title: '5. Setting Up MySQL.mp4', config: mprisCfg }).allowed, false);
assert.equal(shouldTrackMprisPlayback({ playerRaw: 'Mpris_b81eae69d2bb4b2eb96e2edbbfa6b0b0', artist: 'Unknown Artist', title: 'Streamtape.mp4', config: mprisCfg }).allowed, false);
assert.equal(shouldTrackMprisPlayback({ playerRaw: 'chromium.instance123', artist: 'Hoodadk4', title: 'K4 $HIT', config: mprisCfg }).allowed, false);
assert.equal(shouldTrackMprisPlayback({ playerRaw: 'chromium.instance123', artist: 'PulseWrap', title: 'Song', album: 'Album • PulseWrap', config: { ...mprisCfg, allowedPlayers: ['chromium'] } }).allowed, false);
assert.equal(shouldTrackMprisPlayback({ playerRaw: 'chromium.instance123', artist: 'Avi Grondin', title: 'Video #Shorts', config: { ...mprisCfg, allowedPlayers: ['chromium'] } }).allowed, false);
assert.equal(shouldTrackMprisPlayback({ playerRaw: 'vlc', artist: 'Artist', title: 'clip.mp4', config: { ...mprisCfg, allowedPlayers: ['vlc'] } }).allowed, false);

// Spotify playlist parser unit checks (embed __NEXT_DATA__ HTML + Exportify CSV)
const spotifyEmbedHtml = `<html><head><script id="__NEXT_DATA__" type="application/json">${JSON.stringify({
  props: {
    pageProps: {
      state: {
        data: {
          entity: {
            name: 'Late Night Drive',
            trackList: [
              { title: 'Nightcall', subtitle: 'Kavinsky', uri: 'spotify:track:0U0ldCRmgCqhVvD6ksG63j', duration: 258000 },
              { title: 'Instant Crush', subtitle: 'Daft Punk, Julian Casablancas', uri: 'spotify:track:2cGxRwrMyEAp8dEbuZaVv6', duration: 337000 }
            ]
          }
        }
      }
    }
  }
})}</script></head></html>`;
const embedParsed = parseSpotifyEmbedHtml(spotifyEmbedHtml);
assert.equal(embedParsed.playlistName, 'Late Night Drive');
assert.equal(embedParsed.tracks.length, 2);
assert.equal(embedParsed.tracks[0].query, 'Kavinsky - Nightcall');
assert.equal(embedParsed.tracks[0].spotifyUrl, 'https://open.spotify.com/track/0U0ldCRmgCqhVvD6ksG63j');
assert.equal(embedParsed.tracks[1].query, 'Daft Punk - Instant Crush');

const spotifyCsvSample = [
  'Track URI,Track Name,Artist Name(s),Duration (ms)',
  'spotify:track:1111111111111111111111,"Alpha","Test Artist",33000',
  'spotify:track:2222222222222222222222,"Hello, World","Artist A; Artist B",210000'
].join('\n');
const csvParsed = parseSpotifyCsv(spotifyCsvSample, 'late_night_drive.csv');
assert.equal(csvParsed.playlistName, 'Late Night Drive');
assert.equal(csvParsed.tracks[0].query, 'Test Artist - Alpha');
assert.equal(csvParsed.tracks[1].query, 'Artist A - Hello, World');
assert.equal(csvParsed.tracks[1].spotifyUrl, 'https://open.spotify.com/track/2222222222222222222222');

// Song list extractor unit checks (Telegram JSON/HTML, M3U, plain text)
const tgJsonSample = JSON.stringify({
  messages: [
    { media_type: 'audio_file', performer: 'Daft Punk', title: 'Instant Crush' },
    { media_type: 'audio_file', file: 'files/Radiohead - Creep.mp3' },
    { text: 'Not a song line' },
    { media_type: 'audio_file', performer: 'Daft Punk', title: 'Instant Crush' }
  ]
});
assert.deepEqual(extractSongNames(tgJsonSample, 'result.json'), [
  'Daft Punk - Instant Crush',
  'Radiohead - Creep'
]);
const tgHtmlSample = `
  <div class="media_wrap"><a href="files/Pink Floyd - Time.flac"></a></div>
  <div class="title bold">Coldplay - Yellow (Official Audio)</div>
`;
const htmlParsed = extractSongNames(tgHtmlSample, 'messages.html');
assert.ok(htmlParsed.includes('Pink Floyd - Time') && htmlParsed.includes('Coldplay - Yellow'));
const m3uSample = '#EXTM3U\n#EXTINF:200,Arctic Monkeys - Do I Wanna Know\n/music/track.mp3\n';
assert.deepEqual(extractSongNames(m3uSample, 'favs.m3u8'), ['Arctic Monkeys - Do I Wanna Know']);
assert.deepEqual(
  extractSongNames('1. Test Artist - Alpha.mp3\n- Muse - Starlight @MusicChannel\n'),
  ['Test Artist - Alpha', 'Muse - Starlight']
);

// MTProto / SOCKS proxy parser unit checks
const hexSecret = 'ee00000000000000000000000000000000676f6f676c652e636f6d';
assert.equal(normalizeMtprotoSecret(hexSecret.toUpperCase()), hexSecret);
const b64Secret = '7gAAAAAAAAAAAAAAAAAAAABnb29nbGUuY29t';
assert.ok(normalizeMtprotoSecret(b64Secret)?.startsWith('ee'), 'base64url Fake-TLS decodes to ee hex');
const multiProxies = parseProxyLinks(`
  Server 1: tg://proxy?server=1.2.3.4&port=443&secret=${hexSecret}
  Server 2: https://t.me/proxy?server=5.6.7.8&port=8443&secret=${b64Secret}
  Dup 1: tg://proxy?server=1.2.3.4&port=443&secret=${hexSecret}
  Socks: socks5://user:pass@127.0.0.1:1080
`);
assert.equal(multiProxies.length, 3, 'multi-link parse deduplicates and keeps mtproto + socks5');
assert.equal(multiProxies[0].kind, 'mtproto');
assert.equal(multiProxies[1].kind, 'mtproto');
assert.equal(multiProxies[1].secret?.startsWith('ee'), true);
assert.equal(multiProxies[2].kind, 'socks5');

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

  // Regression tests: upload filename collision & dedup, settings masking & validation, delete preserves play stats
  const wavA = wave(5);
  const wavB = wave(6);
  const uploadCollision = async (buf) => {
    const fd = new FormData();
    fd.append('files', new Blob([buf], { type: 'audio/wav' }), 'collision.wav');
    const res = await fetch(`${origin}/api/library/upload`, { method: 'POST', body: fd });
    assert.equal(res.status, 200, 'upload collision.wav HTTP 200');
    return res.json();
  };
  const up1 = await uploadCollision(wavA);
  const up2 = await uploadCollision(wavB);
  const up3 = await uploadCollision(wavA);
  assert.equal(up1.trackIds.length, 1);
  assert.equal(up2.trackIds.length, 1);
  assert.notEqual(up1.trackIds[0], up2.trackIds[0], 'distinct files sharing filename must not overwrite');
  assert.equal(up3.trackIds[0], up1.trackIds[0], 're-uploading identical content must deduplicate');

  const maskedPlaceholder = '••••••••';
  const savedWithToken = await api('/api/settings', { telegramBotToken: '123456:DUMMY_TEST_TOKEN' }, 'PUT');
  assert.equal(savedWithToken.settings.telegramBotToken, maskedPlaceholder);
  assert.equal(savedWithToken.telegramBotTokenSet, true);
  const readSettings = await api('/api/settings');
  assert.equal(readSettings.settings.telegramBotToken, maskedPlaceholder);
  assert.equal(readSettings.telegramBotTokenSet, true);
  const preservedToken = await api('/api/settings', {
    telegramBotToken: maskedPlaceholder,
    annualWrappedDay: 2
  }, 'PUT');
  assert.equal(preservedToken.settings.telegramBotToken, maskedPlaceholder);
  assert.equal(preservedToken.telegramBotTokenSet, true);
  assert.equal(preservedToken.settings.annualWrappedDay, 2);
  const badDirRes = await fetch(`${origin}/api/settings`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ musicDir: '/' })
  });
  assert.equal(badDirRes.status, 400, 'musicDir "/" must be rejected');
  const clearedToken = await api('/api/settings', { telegramBotToken: '' }, 'PUT');
  assert.equal(clearedToken.settings.telegramBotToken, '');
  assert.equal(clearedToken.telegramBotTokenSet, false);

  const playsBeforeDelete = (await api('/api/stats?range=all')).summary.rangePlays;
  const delTrackRes = await api(`/api/tracks/${bravo}`, undefined, 'DELETE');
  assert.equal(delTrackRes.preservedHistory, true, 'deleting played track must preserve history');
  const libAfterDelete = await api('/api/library');
  const bravoAfter = libAfterDelete.tracks.find(({ id }) => id === bravo);
  assert.ok(bravoAfter, 'played track row retained for stats');
  assert.equal(bravoAfter.playable, 0, 'deleted played track marked non-playable');
  assert.equal(
    (await api('/api/stats?range=all')).summary.rangePlays,
    playsBeforeDelete,
    'Wrapped/Monitor play count must remain intact after track delete'
  );
  console.log('Passed upload collision/dedup, settings token masking & validation, and history-preserving track delete.');

  // Telegram Music Hub API smoke checks (without starting TDLib login)
  const tgInitial = await api('/api/tg/status');
  assert.equal(tgInitial.configured, false);
  assert.equal(tgInitial.authState, 'unconfigured');
  const importedTg = await api('/api/tg/proxies/import', {
    text: `tg://proxy?server=1.2.3.4&port=443&secret=${hexSecret}\nhttps://t.me/proxy?server=5.6.7.8&port=8443&secret=${b64Secret}`,
    activate: true
  });
  assert.equal(importedTg.added, 2);
  assert.equal(importedTg.activeProxyId, importedTg.proxies[0].id, 'import activates first proxy');
  const tgAfterProxies = await api('/api/tg/status');
  assert.equal(tgAfterProxies.config.proxies.length, 2);
  // Import existing second proxy with activate: true switches activeProxyId
  const switchedTg = await api('/api/tg/proxies/import', {
    text: `https://t.me/proxy?server=5.6.7.8&port=8443&secret=${b64Secret}`,
    activate: true
  });
  assert.equal(switchedTg.activeProxyId, tgAfterProxies.config.proxies[1].id, 're-importing switches active proxy');
  // Update first proxy link in place
  const updatedTg = await api(`/api/tg/proxies/${tgAfterProxies.config.proxies[0].id}`, {
    text: `tg://proxy?server=9.9.9.9&port=9443&secret=${hexSecret}`,
    activate: true
  }, 'PUT');
  const editedProxy = updatedTg.config.proxies.find((p) => p.id === tgAfterProxies.config.proxies[0].id);
  assert.equal(editedProxy.server, '9.9.9.9');
  assert.equal(editedProxy.port, 9443);
  assert.equal(updatedTg.config.activeProxyId, editedProxy.id);
  // Replace all replaces old list cleanly
  const replacedTg = await api('/api/tg/proxies/import', {
    text: `tg://proxy?server=10.20.30.40&port=443&secret=${hexSecret}`,
    replace: true
  });
  assert.equal(replacedTg.total, 1);
  assert.equal(replacedTg.proxies[0].server, '10.20.30.40');
  assert.equal(replacedTg.activeProxyId, replacedTg.proxies[0].id);
  const tgMasked = await api('/api/tg/config', { apiId: 0, apiHash: 'secret_hash_value' }, 'PUT');
  assert.equal(tgMasked.config.apiHash, '••••••••');
  assert.equal(tgMasked.config.apiHashSet, true);
  assert.equal(tgMasked.configured, false, 'apiId=0 keeps TDLib unstarted in test fixture');
  console.log('Passed Telegram Music Hub proxy parsing/import/update/replace and API hash masking.');

  // Direct Proxy Downloader API smoke tests
  const dlStatus = await api('/api/downloader/status');
  assert.equal(dlStatus.ok, true);
  assert.ok(Array.isArray(dlStatus.detectedProxies));
  const exported = await api('/api/downloader/export-names');
  assert.equal(exported.ok, true);
  assert.ok(exported.items.length >= 1, 'exported library names include playable tracks');
  const extractedRes = await api('/api/downloader/extract', {
    content: 'Test Artist - Alpha\nBrand New Artist - Missing Song',
    filename: 'songs.txt'
  });
  assert.equal(extractedRes.total, 2);
  assert.equal(extractedRes.items[0].alreadyInLibrary, true);
  assert.equal(extractedRes.items[1].alreadyInLibrary, false);
  console.log('Passed Direct Proxy Downloader status, library export, and song-list extraction.');

  // Spotify Playlist -> Telegram extract & auto-sync playlist API tests
  const spExtracted = await api('/api/spotify/extract', {
    csv: [
      'Track URI,Track Name,Artist Name(s)',
      'spotify:track:1111111111111111111111,Alpha,Test Artist',
      'spotify:track:3333333333333333333333,Missing Track,Other Artist'
    ].join('\n'),
    filename: 'late_night_drive.csv'
  });
  assert.equal(spExtracted.playlistName, 'Late Night Drive');
  assert.equal(spExtracted.total, 2);
  assert.equal(spExtracted.inLibraryCount, 1);
  assert.equal(spExtracted.missingCount, 1);
  assert.equal(spExtracted.tracks[0].alreadyInLibrary, true);
  assert.equal(spExtracted.tracks[1].alreadyInLibrary, false);
  const spSynced = await api('/api/spotify/sync-playlist', {
    name: spExtracted.playlistName,
    tracks: spExtracted.tracks
  });
  assert.equal(spSynced.matched, 1);
  assert.equal(spSynced.missing, 1);
  console.log('Passed Spotify playlist extractor (embed HTML + Exportify CSV) and PulseWrap playlist sync.');

  // Multi-artist splitting unit check inside isolated fixture (uses fixture/data/pulsewrap.db)
  const { execFileSync } = await import('node:child_process');
  const splitOut = execFileSync(
    process.execPath,
    ['--import', 'tsx', '--input-type=module', '-e', `
      import assert from 'node:assert/strict';
      import { splitArtistNames } from './src/server/metadata.ts';
      assert.deepEqual(splitArtistNames('Future, Metro Boomin'), ['Future', 'Metro Boomin']);
      assert.deepEqual(splitArtistNames('The Weeknd & Daft Punk'), ['The Weeknd', 'Daft Punk']);
      assert.deepEqual(splitArtistNames('Future/ Metro Boomin'), ['Future', 'Metro Boomin']);
      assert.deepEqual(splitArtistNames('Drake feat. Travis Scott'), ['Drake', 'Travis Scott']);
      assert.deepEqual(splitArtistNames('Razmik Amyan, Razmik Amyan, Razmik Amyan'), ['Razmik Amyan']);
      assert.deepEqual(splitArtistNames('Tyler, The Creator'), ['Tyler, The Creator']);
      assert.deepEqual(splitArtistNames('AC/DC'), ['AC/DC']);
      assert.deepEqual(splitArtistNames('Simon & Garfunkel'), ['Simon & Garfunkel']);
      assert.deepEqual(splitArtistNames('XXXTentacion'), ['XXXTentacion']);
      assert.deepEqual(splitArtistNames('Lil Nas X'), ['Lil Nas X']);
      console.log('OK');
    `],
    { cwd: fixture, encoding: 'utf8' }
  );
  assert.ok(splitOut.includes('OK'), 'splitArtistNames unit checks passed');

  // Multi-artist track credit, bulk PATCH /api/albums, ghost artist playable_track_count, MPRIS filter & storage overview
  await api(`/api/tracks/${alpha}`, {
    artistName: 'Test Artist, Second Artist',
    album: 'Joint Test Album',
    albumArtist: 'Test Artist, Second Artist'
  }, 'PATCH');
  const libMulti = await api('/api/library');
  const alphaMulti = libMulti.tracks.find(({ id }) => id === alpha);
  assert.equal(alphaMulti.artists.length, 2, 'multi-artist track links 2 artists');
  assert.equal(alphaMulti.album_artists.length, 2, 'joint album links 2 album artists');

  const statsBeforeCollab = await api('/api/stats?range=all');
  const playsBeforeCollab = statsBeforeCollab.summary.rangePlays;
  const firstArtistBefore = statsBeforeCollab.topArtists.find((a) => a.name === 'Test Artist')?.plays || 0;
  const secondArtistBefore = statsBeforeCollab.topArtists.find((a) => a.name === 'Second Artist')?.plays || 0;

  await api('/api/sessions/sync', {
    device: { id: 'collab-test-dev', nickname: 'Collab Phone', platform: 'iOS PWA' },
    sessions: [{
      uuid: 'collab-single-play-1',
      trackId: alpha,
      startedAt: new Date().toISOString(),
      endedAt: new Date().toISOString(),
      activeSeconds: 45,
      wasOffline: false
    }]
  });
  const statsAfterCollab = await api('/api/stats?range=all');
  assert.equal(statsAfterCollab.summary.rangePlays, playsBeforeCollab + 1, 'overall total counts collab play ONCE');
  assert.equal(statsAfterCollab.topArtists.find((a) => a.name === 'Test Artist').plays, firstArtistBefore + 1, 'first artist gets full +1 play');
  assert.equal(statsAfterCollab.topArtists.find((a) => a.name === 'Second Artist').plays, secondArtistBefore + 1, 'second artist gets full +1 play');

  const wrappedCollab = await api('/api/wrapped?period=all-time');
  assert.equal(wrappedCollab.totals.totalPlays, playsBeforeCollab + 1, 'wrapped total counts collab play ONCE');
  assert.equal(wrappedCollab.topArtists.find((a) => a.name === 'Second Artist')?.plays, secondArtistBefore + 1, 'wrapped credits second artist');

  // Bulk Edit Album: move album owner to Test Artist only while keeping track credits
  const albumPatch = await api('/api/albums', {
    trackIds: [alpha],
    album: 'Joint Test Album',
    albumArtistNames: ['Test Artist'],
    releaseYear: 2025,
    updateTrackArtists: false
  }, 'PATCH');
  assert.equal(albumPatch.updated, 1);
  const libAfterAlbumPatch = await api('/api/library');
  const alphaAfterAlbum = libAfterAlbumPatch.tracks.find(({ id }) => id === alpha);
  assert.equal(alphaAfterAlbum.album_artist, 'Test Artist');
  assert.equal(alphaAfterAlbum.album_artists.length, 1);
  assert.equal(alphaAfterAlbum.artists.length, 2, 'guest/co-artist track credit preserved when updateTrackArtists=false');

  // Verify deleted played track (alpha) preserves history-only artist with playable_track_count === 0
  const libForGhost = await api('/api/library');
  assert.ok(typeof libForGhost.artists[0].playable_track_count === 'number');
  const delAlpha = await api(`/api/tracks/${alpha}`, undefined, 'DELETE');
  assert.equal(delAlpha.preservedHistory, true, 'deleting played multi-artist track preserves history');
  const libGhostCheck = await api('/api/library');
  const ghostSecond = libGhostCheck.artists.find((a) => a.name === 'Second Artist');
  assert.ok(ghostSecond, 'history-only co-artist row retained');
  assert.equal(ghostSecond.playable_track_count, 0, 'removed artist has playable_track_count=0');
  assert.ok((await api('/api/stats?range=all')).topArtists.some((a) => a.name === 'Second Artist'), 'removed artist history preserved in Monitor');

  // MPRIS server-side filtering
  const blockedMpris = await api('/api/mpris/session', {
    device: { id: 'mpris-test', nickname: 'Linux Test', platform: 'Linux MPRIS' },
    session: { uuid: 'mpris-bad-1', artist: 'Unknown Artist', title: '1. Course.mp4', playerApp: 'Omaview', startedAt: new Date().toISOString(), endedAt: new Date().toISOString(), activeSeconds: 60 }
  });
  assert.equal(blockedMpris.ignored, true, 'Omaview video session ignored server-side');
  const allowedMpris = await api('/api/mpris/session', {
    device: { id: 'mpris-test', nickname: 'Linux Test', platform: 'Linux MPRIS' },
    session: { uuid: 'mpris-good-1', artist: 'Test Artist', title: 'Alpha', playerApp: 'Spotify', startedAt: new Date().toISOString(), endedAt: new Date().toISOString(), activeSeconds: 60 }
  });
  assert.ok(!allowedMpris.ignored, 'Spotify music session accepted server-side');

  // Device storage reporting & server vault overview
  await api('/api/devices/storage', {
    device: { id: 'iphone-test', nickname: 'Test iPhone', platform: 'iOS PWA' },
    storage: { audioCount: 2, audioBytes: 1234567, coverBytes: 45678, lyricsCount: 1 }
  });
  const storageOverview = await api('/api/storage/overview');
  assert.equal(storageOverview.ok, true);
  assert.ok(storageOverview.server.totalAudioBytes > 0, 'server reports master vault audio bytes');
  assert.ok(Array.isArray(storageOverview.server.formats) && storageOverview.server.formats.length >= 1);
  const reportedPhone = storageOverview.devices.find((d) => d.id === 'iphone-test');
  assert.equal(reportedPhone.offline_track_count, 2);
  assert.equal(reportedPhone.offline_audio_bytes, 1234567);
  console.log('Passed multi-artist splitting/stats, bulk album edit, ghost artist hiding, MPRIS filter, and cross-device storage overview.');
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
