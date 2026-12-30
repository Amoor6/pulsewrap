import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { STAGING_DIR, loadSettings } from './config.js';
import { db } from './db.js';
import { computeFileHash, indexAudioFile, normalizeKey, resolveUniqueFilePath } from './metadata.js';
import { isS3Configured } from './s3.js';
import { extractSongNames } from './song-list-parser.js';

const execFileAsync = promisify(execFile);

export interface DetectedProxy {
  url: string;
  host: string;
  port: number;
  label: string;
}

export interface SearchResultItem {
  id: string;
  title: string;
  channel: string;
  durationSec: number;
  url: string;
  thumbnail: string | null;
  isOfficialTopic: boolean;
}

export interface DirectDownloadJob {
  id: string;
  query: string;
  url: string;
  title: string;
  artist: string;
  format: 'mp3' | 'm4a';
  status: 'queued' | 'downloading' | 'indexing' | 'done' | 'error';
  percent: number;
  trackId: number | null;
  error: string | null;
  updatedAt: string;
}

export interface BulkDownloadProgress {
  running: boolean;
  cancelled: boolean;
  total: number;
  done: number;
  skipped: number;
  failed: number;
  currentTitle: string | null;
}

export interface AnnotatedSongItem {
  query: string;
  alreadyInLibrary: boolean;
  existingQuality?: string;
}

const KNOWN_LOCAL_PROXIES: Array<{ port: number; scheme: 'http' | 'socks5'; label: string }> = [
  { port: 7897, scheme: 'http', label: 'Clash Verge / Mihomo' },
  { port: 7890, scheme: 'http', label: 'Clash / Mihomo' },
  { port: 10808, scheme: 'socks5', label: 'v2rayN / Xray SOCKS5' },
  { port: 10809, scheme: 'http', label: 'v2rayN / Xray HTTP' },
  { port: 2080, scheme: 'socks5', label: 'Nekoray / Sing-box SOCKS5' },
  { port: 2081, scheme: 'http', label: 'Nekoray / Sing-box HTTP' },
  { port: 1080, scheme: 'socks5', label: 'Local SOCKS5' },
  { port: 9050, scheme: 'socks5', label: 'Tor SOCKS5' }
];

const downloadJobs = new Map<string, DirectDownloadJob>();
const failedRetrySpecs: Array<{
  url?: string;
  query: string;
  title?: string;
  artist?: string;
  format: 'mp3' | 'm4a';
  proxyUrl?: string;
}> = [];

const bulkProgress: BulkDownloadProgress = {
  running: false,
  cancelled: false,
  total: 0,
  done: 0,
  skipped: 0,
  failed: 0,
  currentTitle: null
};

function sanitizeFilename(input: string): string {
  return input
    .replace(/[<>:"/\\|?*\x00-\x1F]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 180);
}

function checkTcpPort(host: string, port: number, timeoutMs = 350): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = new net.Socket();
    let settled = false;
    const done = (ok: boolean) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => done(true));
    socket.once('timeout', () => done(false));
    socket.once('error', () => done(false));
    socket.connect(port, host);
  });
}

export async function detectLocalProxies(): Promise<DetectedProxy[]> {
  const checks = await Promise.all(
    KNOWN_LOCAL_PROXIES.map(async (item) => {
      const open = await checkTcpPort('127.0.0.1', item.port, 350);
      if (!open) return null;
      return {
        url: `${item.scheme}://127.0.0.1:${item.port}`,
        host: '127.0.0.1',
        port: item.port,
        label: item.label
      } as DetectedProxy;
    })
  );
  return checks.filter((x): x is DetectedProxy => Boolean(x));
}

async function hasBinary(bin: string): Promise<boolean> {
  try {
    await execFileAsync('which', [bin], { timeout: 2000 });
    return true;
  } catch {
    return false;
  }
}

export async function checkDownloaderTools(): Promise<{ ytDlp: boolean; ffmpeg: boolean }> {
  const [ytDlp, ffmpeg] = await Promise.all([hasBinary('yt-dlp'), hasBinary('ffmpeg')]);
  return { ytDlp, ffmpeg };
}

function resolveProxyUrl(override?: string): string {
  const trimmed = (override ?? '').trim();
  if (trimmed) return trimmed;
  return loadSettings().telegramProxyUrl.trim();
}

export function getDownloaderStatus() {
  const jobs = Array.from(downloadJobs.values())
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    .slice(0, 30);
  return {
    configuredProxy: loadSettings().telegramProxyUrl.trim() || '',
    downloads: jobs,
    bulkProgress: { ...bulkProgress },
    failedCount: jobs.filter((j) => j.status === 'error').length
  };
}

export function exportLibraryNames(onlyLowQuality = false): {
  items: Array<{ id: number; artist: string; title: string; quality: string; line: string }>;
  text: string;
} {
  const rows = db
    .prepare(`
      SELECT t.id, a.name AS artist, t.title, COALESCE(t.audio_quality, '') AS quality
      FROM tracks t
      JOIN artists a ON a.id = t.artist_id
      WHERE (t.file_path IS NOT NULL OR t.storage_key IS NOT NULL)
      ORDER BY a.name ASC, t.title ASC
    `)
    .all() as Array<{ id: number; artist: string; title: string; quality: string }>;

  const filtered = onlyLowQuality
    ? rows.filter((r) => {
        const up = r.quality.toUpperCase();
        if (up.includes('FLAC') || up.includes('WAV') || up.includes('HI-RES')) return false;
        const m = up.match(/(\d+)K/);
        if (m && Number(m[1]) >= 256) return false;
        return true;
      })
    : rows;

  const items = filtered.map((r) => ({
    ...r,
    line: r.artist && r.artist !== 'Unknown Artist' ? `${r.artist} - ${r.title}` : r.title
  }));
  return {
    items,
    text: items.map((i) => i.line).join('\n')
  };
}

function buildLibraryLookup() {
  const rows = db
    .prepare(`
      SELECT t.title, t.normalized_title, a.name AS artist, a.normalized_name AS norm_artist,
             COALESCE(t.audio_quality, '') AS quality
      FROM tracks t
      JOIN artists a ON a.id = t.artist_id
      WHERE (t.file_path IS NOT NULL OR t.storage_key IS NOT NULL)
    `)
    .all() as Array<{
    title: string;
    normalized_title: string;
    artist: string;
    norm_artist: string;
    quality: string;
  }>;

  const byArtistTitle = new Map<string, string>();
  const byTitle = new Map<string, string>();
  for (const r of rows) {
    byArtistTitle.set(`${r.norm_artist}::${r.normalized_title}`, r.quality || 'Local');
    if (!byTitle.has(r.normalized_title)) {
      byTitle.set(r.normalized_title, r.quality || 'Local');
    }
  }

  return (query: string): { found: boolean; quality?: string } => {
    const parts = query.split(/\s+[-–—]\s+/);
    if (parts.length >= 2) {
      const na = normalizeKey(parts[0]);
      const nt = normalizeKey(parts.slice(1).join(' - '));
      const exact = byArtistTitle.get(`${na}::${nt}`);
      if (exact) return { found: true, quality: exact };
      const byT = byTitle.get(nt);
      if (byT) return { found: true, quality: byT };
      return { found: false };
    }
    const nt = normalizeKey(query);
    const byT = nt ? byTitle.get(nt) : undefined;
    return byT ? { found: true, quality: byT } : { found: false };
  };
}

export function extractAndAnnotateSongs(content: string, filename?: string): AnnotatedSongItem[] {
  const queries = extractSongNames(content, filename);
  const lookup = buildLibraryLookup();
  return queries.map((query) => {
    const hit = lookup(query);
    return {
      query,
      alreadyInLibrary: hit.found,
      existingQuality: hit.quality
    };
  });
}

function scoreResult(entry: { title?: string; channel?: string; duration?: number }): {
  isOfficialTopic: boolean;
  score: number;
} {
  const ch = (entry.channel || '').toLowerCase();
  const title = (entry.title || '').toLowerCase();
  const dur = entry.duration || 0;
  const isOfficialTopic =
    ch.endsWith('- topic') ||
    title.includes('official audio') ||
    title.includes('official lyric');
  let score = 0;
  if (ch.endsWith('- topic')) score += 50;
  if (title.includes('official audio')) score += 40;
  if (title.includes('official')) score += 15;
  if (title.includes('live') || title.includes('cover') || title.includes('slowed') || title.includes('remix')) {
    score -= 10;
  }
  if (dur >= 60 && dur <= 600) score += 20;
  else if (dur > 900) score -= 25;
  return { isOfficialTopic, score };
}

export async function searchMusic(
  query: string,
  proxyUrl?: string,
  limit = 6
): Promise<SearchResultItem[]> {
  const trimmed = query.trim();
  if (!trimmed) throw new Error('Enter a song name or URL to search.');

  const isUrl = /^https?:\/\//i.test(trimmed);
  const target = isUrl ? trimmed : `ytsearch${limit}:${trimmed}`;
  const proxy = resolveProxyUrl(proxyUrl);

  const args = [
    '--flat-playlist',
    '--dump-single-json',
    '--no-warnings',
    '--no-playlist',
    ...(proxy ? ['--proxy', proxy] : []),
    target
  ];

  const { stdout } = await execFileAsync('yt-dlp', args, {
    timeout: 30000,
    maxBuffer: 10 * 1024 * 1024
  });

  const data = JSON.parse(stdout) as {
    id?: string;
    title?: string;
    channel?: string;
    uploader?: string;
    duration?: number;
    url?: string;
    webpage_url?: string;
    thumbnail?: string;
    entries?: Array<{
      id?: string;
      title?: string;
      channel?: string;
      uploader?: string;
      duration?: number;
      url?: string;
      webpage_url?: string;
      thumbnails?: Array<{ url?: string }>;
    }>;
  };

  const rawEntries = Array.isArray(data.entries) && data.entries.length > 0 ? data.entries : [data];

  const mapped = rawEntries
    .filter((e) => e && (e.webpage_url || e.url || e.id))
    .map((e) => {
      const channel = e.channel || e.uploader || '';
      const rawUrl = e.webpage_url || e.url || (e.id ? `https://www.youtube.com/watch?v=${e.id}` : '');
      const url = rawUrl.startsWith('http')
        ? rawUrl
        : `https://www.youtube.com/watch?v=${e.id || rawUrl}`;
      const thumbList = 'thumbnails' in e && Array.isArray(e.thumbnails) ? e.thumbnails : [];
      const thumbnail =
        thumbList[thumbList.length - 1]?.url || ('thumbnail' in e ? e.thumbnail || null : null);
      const { isOfficialTopic, score } = scoreResult({
        title: e.title,
        channel,
        duration: e.duration
      });
      return {
        item: {
          id: e.id || crypto.randomUUID().slice(0, 8),
          title: e.title || trimmed,
          channel,
          durationSec: Math.round(e.duration || 0),
          url,
          thumbnail,
          isOfficialTopic
        } as SearchResultItem,
        score
      };
    });

  mapped.sort((a, b) => b.score - a.score);
  return mapped.map((m) => m.item);
}

function pruneJobs(): void {
  if (downloadJobs.size <= 60) return;
  const old = Array.from(downloadJobs.values())
    .filter((j) => j.status === 'done' || j.status === 'error')
    .sort((a, b) => a.updatedAt.localeCompare(b.updatedAt));
  while (downloadJobs.size > 60 && old.length > 0) {
    downloadJobs.delete(old.shift()!.id);
  }
}

export interface DownloadRequest {
  url?: string;
  query?: string;
  title?: string;
  artist?: string;
  format?: 'mp3' | 'm4a';
  proxyUrl?: string;
}

function runYtDlpDownload(
  args: string[],
  onPercent: (pct: number) => void
): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn('yt-dlp', args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stderrTail = '';
    const parseChunk = (chunk: Buffer) => {
      const txt = chunk.toString('utf8');
      const m = txt.match(/\[download\]\s+(\d+(?:\.\d+)?)%/);
      if (m) {
        onPercent(Math.min(99, Math.round(Number(m[1]))));
      }
      stderrTail = (stderrTail + txt).slice(-1500);
    };
    child.stdout.on('data', parseChunk);
    child.stderr.on('data', parseChunk);
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(stderrTail.trim().split('\n').pop() || `yt-dlp exited with code ${code}`));
    });
  });
}

async function executeDownloadJob(job: DirectDownloadJob, req: DownloadRequest): Promise<void> {
  const settings = loadSettings();
  const downloadsDir = path.join(settings.musicDir, 'Downloads');
  fs.mkdirSync(downloadsDir, { recursive: true });
  const tmpDir = path.join(downloadsDir, `.dl-${job.id}`);
  fs.mkdirSync(tmpDir, { recursive: true });

  try {
    job.status = 'downloading';
    job.percent = 0;
    job.error = null;
    job.updatedAt = new Date().toISOString();

    const proxy = resolveProxyUrl(req.proxyUrl);
    let targetUrl = req.url?.trim() || '';
    if (!targetUrl && req.query?.trim()) {
      const results = await searchMusic(`${req.query.trim()} official audio`, proxy, 3);
      if (!results.length) {
        throw new Error(`No results found for "${req.query.trim()}".`);
      }
      targetUrl = results[0].url;
      job.url = targetUrl;
      if (!req.title) job.title = results[0].title;
      if (!req.artist && results[0].channel) job.artist = results[0].channel.replace(/\s*-\s*Topic$/i, '');
    }
    if (!targetUrl) throw new Error('Missing song URL or search query.');

    const outputTpl = path.join(tmpDir, '%(artist,uploader)s - %(title)s.%(ext)s');
    const args = [
      '--no-playlist',
      '--no-warnings',
      '--newline',
      ...(proxy ? ['--proxy', proxy] : []),
      '-f',
      'bestaudio/best',
      '-x',
      '--audio-format',
      job.format,
      '--audio-quality',
      '0',
      '--embed-thumbnail',
      '--add-metadata',
      '-o',
      outputTpl,
      targetUrl
    ];

    await runYtDlpDownload(args, (pct) => {
      job.percent = pct;
      job.updatedAt = new Date().toISOString();
    });

    const files = fs.readdirSync(tmpDir).filter((f) => f.toLowerCase().endsWith(`.${job.format}`));
    if (!files.length) {
      const anyAudio = fs
        .readdirSync(tmpDir)
        .filter((f) => /\.(mp3|m4a|opus|ogg|webm|aac|flac|wav)$/i.test(f));
      if (!anyAudio.length) throw new Error('No audio output produced by yt-dlp.');
      files.push(anyAudio[0]);
    }

    job.status = 'indexing';
    job.percent = 100;
    job.updatedAt = new Date().toISOString();

    const srcFile = path.join(tmpDir, files[0]);
    const { hash } = computeFileHash(srcFile);
    const existing = db
      .prepare('SELECT id, file_path, storage_key FROM tracks WHERE file_hash = ? LIMIT 1')
      .get(hash) as { id: number; file_path: string | null; storage_key: string | null } | undefined;

    let trackId: number | null = null;
    if (existing && (existing.storage_key || (existing.file_path && fs.existsSync(existing.file_path)))) {
      trackId = existing.id;
    } else {
      const settings = loadSettings();
      const useS3Staging = isS3Configured(settings) && settings.s3DeleteLocalAfterUpload;
      const targetDir = useS3Staging ? STAGING_DIR : downloadsDir;
      fs.mkdirSync(targetDir, { recursive: true });
      const ext = path.extname(srcFile) || `.${job.format}`;
      const desiredBase =
        req.artist && req.title
          ? sanitizeFilename(`${req.artist} - ${req.title}${ext}`)
          : sanitizeFilename(path.basename(srcFile));
      const finalName = desiredBase || `download-${job.id}${ext}`;
      const destPath = resolveUniqueFilePath(targetDir, finalName);
      fs.renameSync(srcFile, destPath);
      trackId = await indexAudioFile(destPath, 'local', { allowS3Offload: isS3Configured(settings) });
    }

    job.trackId = trackId;
    job.status = 'done';
    job.updatedAt = new Date().toISOString();
  } catch (err) {
    job.status = 'error';
    job.error = (err as Error).message || 'Download failed';
    job.updatedAt = new Date().toISOString();
    failedRetrySpecs.push({
      url: job.url || req.url,
      query: job.query,
      title: req.title || job.title,
      artist: req.artist || job.artist,
      format: job.format,
      proxyUrl: req.proxyUrl
    });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

export function queueDirectDownload(req: DownloadRequest): DirectDownloadJob {
  const format: 'mp3' | 'm4a' = req.format === 'm4a' ? 'm4a' : 'mp3';
  const id = crypto.randomUUID().slice(0, 8);
  const job: DirectDownloadJob = {
    id,
    query: req.query?.trim() || req.title?.trim() || req.url?.trim() || 'Track',
    url: req.url?.trim() || '',
    title: req.title?.trim() || req.query?.trim() || 'Downloading...',
    artist: req.artist?.trim() || '',
    format,
    status: 'queued',
    percent: 0,
    trackId: null,
    error: null,
    updatedAt: new Date().toISOString()
  };
  downloadJobs.set(id, job);
  pruneJobs();
  void executeDownloadJob(job, req);
  return job;
}

export function startBulkDownload(opts: {
  queries: string[];
  format?: 'mp3' | 'm4a';
  skipExisting?: boolean;
  proxyUrl?: string;
}): BulkDownloadProgress {
  if (bulkProgress.running) return { ...bulkProgress };

  const cleaned = opts.queries.map((q) => q.trim()).filter(Boolean);
  const format: 'mp3' | 'm4a' = opts.format === 'm4a' ? 'm4a' : 'mp3';
  const lookup = buildLibraryLookup();
  const skipExisting = opts.skipExisting !== false;

  const todo: string[] = [];
  let skipped = 0;
  for (const q of cleaned) {
    if (skipExisting && lookup(q).found) {
      skipped++;
      continue;
    }
    todo.push(q);
  }

  bulkProgress.running = true;
  bulkProgress.cancelled = false;
  bulkProgress.total = todo.length;
  bulkProgress.done = 0;
  bulkProgress.skipped = skipped;
  bulkProgress.failed = 0;
  bulkProgress.currentTitle = todo[0] || null;

  void (async () => {
    try {
      const concurrency = 2;
      let cursor = 0;
      const worker = async () => {
        while (cursor < todo.length && !bulkProgress.cancelled) {
          const q = todo[cursor++];
          bulkProgress.currentTitle = q;
          const job = queueDirectDownload({ query: q, format, proxyUrl: opts.proxyUrl });
          while (job.status === 'queued' || job.status === 'downloading' || job.status === 'indexing') {
            await new Promise((r) => setTimeout(r, 350));
          }
          if (job.status === 'done') bulkProgress.done++;
          else bulkProgress.failed++;
        }
      };
      await Promise.all(
        Array.from({ length: Math.min(concurrency, todo.length) }, () => worker())
      );
    } finally {
      bulkProgress.running = false;
      bulkProgress.currentTitle = null;
    }
  })();

  return { ...bulkProgress };
}

export function stopBulkDownload(): BulkDownloadProgress {
  bulkProgress.cancelled = true;
  return { ...bulkProgress };
}

export function retryFailedDownloads(proxyUrl?: string): { retried: number } {
  const specs = failedRetrySpecs.splice(0, failedRetrySpecs.length);
  for (const spec of specs) {
    queueDirectDownload({ ...spec, proxyUrl: proxyUrl || spec.proxyUrl });
  }
  return { retried: specs.length };
}
