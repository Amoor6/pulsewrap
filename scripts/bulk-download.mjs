#!/usr/bin/env node
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { execFileSync, spawnSync } from 'node:child_process';
import { extractSongNames } from '../src/server/song-list-parser.ts';
import { parseSpotifyCsv } from '../src/server/spotify-parser.ts';

const args = process.argv.slice(2);

function getFlag(name) {
  return args.includes(name);
}

function getOption(name) {
  const idx = args.indexOf(name);
  if (idx >= 0 && idx + 1 < args.length) return args[idx + 1];
  return null;
}

if (getFlag('--help') || getFlag('-h')) {
  console.log(`
PulseWrap Bulk Music Extractor & Proxy Downloader (no Telegram login required!)

Usage:
  node scripts/bulk-download.mjs [options]

Options:
  --export-library           Print all playable songs in PulseWrap (Artist - Title)
  --low-quality              Print only lower-quality songs (<256k, non-FLAC)
  --from-telegram <file>     Extract song names from Telegram Desktop export (result.json or messages.html)
  --from-spotify-csv <file>  Extract Artist - Song (or track URLs with --spotify-urls) from Exportify CSV
  --spotify-urls             With --from-spotify-csv, print exact Spotify track URLs instead of Artist - Song
  --list <file>              Read song names from a plain text or M3U/M3U8 file
  --download                 Actually download extracted/listed songs via yt-dlp + ffmpeg
  --proxy <url>              HTTP or SOCKS5 proxy URL (auto-detects local 7897/7890/10808/1080 if omitted)
  --format <mp3|m4a>         Output format (default: mp3, iOS-safe)
  --out <dir>                Output folder (default: ~/Music/Downloads)
  -h, --help                 Show this help message

Examples:
  node scripts/bulk-download.mjs --export-library > songs.txt
  node scripts/bulk-download.mjs --low-quality > upgrade.txt
  node scripts/bulk-download.mjs --from-telegram ~/Downloads/ChatExport/result.json --download
  node scripts/bulk-download.mjs --list songs.txt --proxy http://127.0.0.1:7897 --download
`);
  process.exit(0);
}

const KNOWN_PORTS = [
  { port: 7897, scheme: 'http' },
  { port: 7890, scheme: 'http' },
  { port: 10808, scheme: 'socks5' },
  { port: 10809, scheme: 'http' },
  { port: 2080, scheme: 'socks5' },
  { port: 2081, scheme: 'http' },
  { port: 1080, scheme: 'socks5' },
  { port: 9050, scheme: 'socks5' }
];

function checkPort(port) {
  return new Promise((resolve) => {
    const s = new net.Socket();
    let done = false;
    const finish = (ok) => {
      if (done) return;
      done = true;
      s.destroy();
      resolve(ok);
    };
    s.setTimeout(300);
    s.once('connect', () => finish(true));
    s.once('timeout', () => finish(false));
    s.once('error', () => finish(false));
    s.connect(port, '127.0.0.1');
  });
}

async function autoDetectProxy() {
  for (const item of KNOWN_PORTS) {
    if (await checkPort(item.port)) {
      return `${item.scheme}://127.0.0.1:${item.port}`;
    }
  }
  return '';
}

function readLibraryTracks(onlyLowQuality) {
  const dbPath = path.resolve(import.meta.dirname, '../data/pulsewrap.db');
  if (!fs.existsSync(dbPath)) {
    throw new Error(`Database not found at ${dbPath}`);
  }
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const rows = db.prepare(`
      SELECT a.name AS artist, t.title, COALESCE(t.audio_quality, '') AS quality
      FROM tracks t
      JOIN artists a ON a.id = t.artist_id
      WHERE t.file_path IS NOT NULL
      ORDER BY a.name ASC, t.title ASC
    `).all();
    return rows
      .filter((r) => {
        if (!onlyLowQuality) return true;
        const up = r.quality.toUpperCase();
        if (up.includes('FLAC') || up.includes('WAV') || up.includes('HI-RES')) return false;
        const m = up.match(/(\d+)K/);
        return !(m && Number(m[1]) >= 256);
      })
      .map((r) => (r.artist && r.artist !== 'Unknown Artist' ? `${r.artist} - ${r.title}` : r.title));
  } finally {
    db.close();
  }
}

async function main() {
  const exportLib = getFlag('--export-library');
  const lowQuality = getFlag('--low-quality');
  const tgFile = getOption('--from-telegram');
  const spotifyCsv = getOption('--from-spotify-csv');
  const spotifyUrls = getFlag('--spotify-urls');
  const listFile = getOption('--list');
  const shouldDownload = getFlag('--download');
  const format = getOption('--format') === 'm4a' ? 'm4a' : 'mp3';
  const outDir = path.resolve(getOption('--out') || path.join(os.homedir(), 'Music', 'Downloads'));

  let songs = [];
  if (exportLib || lowQuality) {
    songs = readLibraryTracks(lowQuality);
  } else if (spotifyCsv) {
    const resolved = path.resolve(spotifyCsv);
    const parsed = parseSpotifyCsv(fs.readFileSync(resolved, 'utf8'), path.basename(resolved));
    songs = parsed.tracks.map((t) => (spotifyUrls && t.spotifyUrl ? t.spotifyUrl : t.query));
  } else if (tgFile) {
    const resolved = path.resolve(tgFile);
    songs = extractSongNames(fs.readFileSync(resolved, 'utf8'), path.basename(resolved));
  } else if (listFile) {
    const resolved = path.resolve(listFile);
    songs = extractSongNames(fs.readFileSync(resolved, 'utf8'), path.basename(resolved));
  } else {
    console.error('Specify --export-library, --low-quality, --from-telegram <file>, or --list <file>. Use --help for details.');
    process.exit(1);
  }

  if (!shouldDownload) {
    for (const s of songs) console.log(s);
    console.error(`\nTotal: ${songs.length} songs.`);
    return;
  }

  const proxy = getOption('--proxy') || (await autoDetectProxy());
  console.log(`Downloading ${songs.length} songs -> ${outDir}`);
  console.log(`Format: ${format.toUpperCase()} | Proxy: ${proxy || 'direct (no proxy detected)'}\n`);
  fs.mkdirSync(outDir, { recursive: true });

  let ok = 0;
  let failed = 0;
  for (let i = 0; i < songs.length; i++) {
    const query = songs[i];
    console.log(`[${i + 1}/${songs.length}] ${query}`);
    const target = /^https?:\/\//i.test(query) ? query : `ytsearch1:${query} official audio`;
    const ytdlpArgs = [
      '--no-playlist',
      '--no-warnings',
      ...(proxy ? ['--proxy', proxy] : []),
      '-f', 'bestaudio/best',
      '-x',
      '--audio-format', format,
      '--audio-quality', '0',
      '--embed-thumbnail',
      '--add-metadata',
      '-o', path.join(outDir, '%(artist,uploader)s - %(title)s.%(ext)s'),
      target
    ];
    const res = spawnSync('yt-dlp', ytdlpArgs, { stdio: 'inherit' });
    if (res.status === 0) ok++;
    else failed++;
  }

  console.log(`\nFinished! Downloaded: ${ok}, Failed: ${failed}. PulseWrap will auto-index ${outDir}.`);
  try {
    execFileSync('curl', ['-sf', '-X', 'POST', 'http://127.0.0.1:4580/api/library/rescan'], { timeout: 5000 });
  } catch {
    // non-fatal if server not running
  }
}

void main();
