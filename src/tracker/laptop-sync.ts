import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import chokidar from 'chokidar';

const AUDIO_EXTENSIONS = new Set([
  '.mp3',
  '.flac',
  '.m4a',
  '.aac',
  '.ogg',
  '.opus',
  '.wav',
  '.webm'
]);

const SERVER_URL = (process.env.PULSEWRAP_SERVER_URL || 'http://127.0.0.1:4580').replace(/\/$/, '');
const API_TOKEN = (process.env.PULSEWRAP_API_TOKEN || '').trim();
const DEVICE_ID = process.env.PULSEWRAP_DEVICE_ID || `linux-laptop-${os.hostname()}`;
const DEVICE_NAME = process.env.PULSEWRAP_DEVICE_NAME || `Laptop (${os.hostname()})`;
const PULL_DIR = path.resolve(
  process.env.PULSEWRAP_LAPTOP_PULL_DIR || path.join(os.homedir(), 'Music', 'PulseWrap')
);

const PULL_POLL_MS = 15_000;
const INVENTORY_HEARTBEAT_MS = 5 * 60_000;

function getWatchDirs(): string[] {
  const custom = process.env.PULSEWRAP_LAPTOP_DIRS?.trim();
  if (custom) {
    return Array.from(
      new Set(
        custom
          .split(',')
          .map((d) => path.resolve(d.trim().replace(/^~(?=\/|$)/, os.homedir())))
          .filter((d) => fs.existsSync(d))
      )
    );
  }
  const defaults = [path.join(os.homedir(), 'Music')];
  const tgDesktop = path.join(os.homedir(), 'Downloads', 'Telegram Desktop');
  if (fs.existsSync(tgDesktop)) defaults.push(tgDesktop);
  return defaults.filter((d) => fs.existsSync(d));
}

function authHeaders(extra: Record<string, string> = {}): Record<string, string> {
  return API_TOKEN ? { ...extra, Authorization: `Bearer ${API_TOKEN}` } : extra;
}

function isAudioFile(filePath: string): boolean {
  const base = path.basename(filePath);
  if (base.startsWith('.') || base.endsWith('.part')) return false;
  return AUDIO_EXTENSIONS.has(path.extname(filePath).toLowerCase());
}

function sanitizeFilename(input: string): string {
  return input
    .replace(/[<>:"/\\|?*\x00-\x1F]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 180);
}

interface CachedHash {
  size: number;
  mtimeMs: number;
  hash: string;
}

const hashCache = new Map<string, CachedHash>();
const localFiles = new Map<string, string>(); // absPath -> sha256
let syncRunning = false;
let syncPending = false;
let inventoryTimer: ReturnType<typeof setTimeout> | null = null;
let lastPullRunning = false;

// Match PulseWrap server's fast dedup hash: sha256(first 2MB + String(fileSize))
async function hashFileFast(filePath: string): Promise<string> {
  const stat = await fs.promises.stat(filePath);
  const hash = crypto.createHash('sha256');
  const chunkSize = Math.min(stat.size, 2 * 1024 * 1024);
  const buf = Buffer.alloc(chunkSize);
  const fh = await fs.promises.open(filePath, 'r');
  try {
    await fh.read(buf, 0, chunkSize, 0);
    hash.update(buf);
    hash.update(String(stat.size));
    return hash.digest('hex');
  } finally {
    await fh.close();
  }
}

async function computeCachedHash(filePath: string): Promise<string | null> {
  try {
    const st = await fs.promises.stat(filePath);
    if (!st.isFile()) return null;
    const prev = hashCache.get(filePath);
    if (prev && prev.size === st.size && prev.mtimeMs === st.mtimeMs) {
      return prev.hash;
    }
    const hash = await hashFileFast(filePath);
    hashCache.set(filePath, { size: st.size, mtimeMs: st.mtimeMs, hash });
    return hash;
  } catch {
    return null;
  }
}

async function walkDir(dir: string, out: string[] = []): Promise<string[]> {
  try {
    const entries = await fs.promises.readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walkDir(full, out);
      } else if (entry.isFile() && isAudioFile(full)) {
        out.push(full);
      }
    }
  } catch {
    // ignore unreadable directory
  }
  return out;
}

async function pushLocalInventory(): Promise<void> {
  const uniqueHashes = new Map<string, string>();
  for (const [filePath, hash] of localFiles.entries()) {
    if (!uniqueHashes.has(hash)) uniqueHashes.set(hash, filePath);
  }
  const items = Array.from(uniqueHashes.entries()).map(([hash, p]) => ({
    hash,
    path: path.basename(p)
  }));
  try {
    const res = await fetch(`${SERVER_URL}/api/devices/local-inventory`, {
      method: 'POST',
      headers: authHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        device: { id: DEVICE_ID, nickname: DEVICE_NAME, platform: 'Linux Laptop' },
        hashes: items
      }),
      signal: AbortSignal.timeout(15000)
    });
    if (!res.ok) {
      console.warn(`[laptop-sync] Inventory sync failed: HTTP ${res.status}`);
    }
  } catch (err) {
    console.warn(`[laptop-sync] Inventory sync error: ${(err as Error).message}`);
  }
}

function scheduleInventoryPush(): void {
  if (inventoryTimer) clearTimeout(inventoryTimer);
  inventoryTimer = setTimeout(() => {
    inventoryTimer = null;
    void pushLocalInventory();
  }, 1500);
}

async function checkExistingHashes(hashes: string[]): Promise<Set<string>> {
  const existing = new Set<string>();
  const chunkSize = 500;
  for (let i = 0; i < hashes.length; i += chunkSize) {
    const chunk = hashes.slice(i, i + chunkSize);
    const res = await fetch(`${SERVER_URL}/api/library/check-hashes`, {
      method: 'POST',
      headers: authHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ hashes: chunk }),
      signal: AbortSignal.timeout(15000)
    });
    if (!res.ok) throw new Error(`check-hashes HTTP ${res.status}`);
    const data = (await res.json()) as { existing?: Record<string, number> };
    if (data.existing) {
      for (const h of Object.keys(data.existing)) existing.add(h);
    }
  }
  return existing;
}

const MIME_BY_EXT: Record<string, string> = {
  '.mp3': 'audio/mpeg',
  '.flac': 'audio/flac',
  '.m4a': 'audio/mp4',
  '.aac': 'audio/aac',
  '.ogg': 'audio/ogg',
  '.opus': 'audio/opus',
  '.wav': 'audio/wav',
  '.webm': 'audio/webm'
};

async function uploadSingleFile(filePath: string): Promise<boolean> {
  if (!fs.existsSync(filePath)) return false;
  const ext = path.extname(filePath).toLowerCase();
  const mime = MIME_BY_EXT[ext] || 'audio/mpeg';
  const name = path.basename(filePath);
  // Node Blob backed by disk keeps memory usage tiny when uploading FLACs
  const blob = await fs.openAsBlob(filePath, { type: mime });
  const form = new FormData();
  form.append('files', blob, name);

  const res = await fetch(`${SERVER_URL}/api/library/upload`, {
    method: 'POST',
    headers: authHeaders(),
    body: form,
    signal: AbortSignal.timeout(180_000)
  });
  if (!res.ok) {
    throw new Error(`Upload HTTP ${res.status}`);
  }
  return true;
}

async function runSyncCycle(targetFiles?: string[]): Promise<void> {
  if (syncRunning) {
    syncPending = true;
    return;
  }
  syncRunning = true;
  try {
    const dirs = getWatchDirs();
    const filesToCheck = targetFiles ?? (await Promise.all(dirs.map((d) => walkDir(d)))).flat();
    if (!targetFiles) {
      const alive = new Set(filesToCheck);
      for (const k of Array.from(localFiles.keys())) {
        if (!alive.has(k)) localFiles.delete(k);
      }
    }

    const hashByFile = new Map<string, string>();
    for (const fp of filesToCheck) {
      const h = await computeCachedHash(fp);
      if (h) {
        localFiles.set(fp, h);
        hashByFile.set(fp, h);
      }
    }

    const uniqueHashes = Array.from(new Set(hashByFile.values()));
    if (uniqueHashes.length > 0) {
      let existing: Set<string>;
      try {
        existing = await checkExistingHashes(uniqueHashes);
      } catch (err) {
        console.warn(`[laptop-sync] Server unreachable for hash check: ${(err as Error).message}`);
        return;
      }

      const missingEntries: Array<{ fp: string; hash: string }> = [];
      const seenMissing = new Set<string>();
      for (const [fp, hash] of hashByFile.entries()) {
        if (!existing.has(hash) && !seenMissing.has(hash)) {
          seenMissing.add(hash);
          missingEntries.push({ fp, hash });
        }
      }

      if (missingEntries.length > 0) {
        console.log(`[laptop-sync] Uploading ${missingEntries.length} new track(s) to ${SERVER_URL}...`);
        for (const item of missingEntries) {
          try {
            await uploadSingleFile(item.fp);
            console.log(`[laptop-sync] Uploaded: ${path.basename(item.fp)}`);
          } catch (err) {
            console.warn(
              `[laptop-sync] Failed uploading ${path.basename(item.fp)}: ${(err as Error).message}`
            );
          }
        }
      }
    }

    await pushLocalInventory();
  } finally {
    syncRunning = false;
    if (syncPending) {
      syncPending = false;
      void runSyncCycle();
    }
  }
}

interface PullQueueItem {
  id: number;
  trackId: number;
  title: string;
  artist: string;
  fileHash: string | null;
  fileSize: number;
  ext: string;
  downloadUrl: string;
}

async function reportPullStatus(id: number, status: 'downloading' | 'done' | 'failed', error?: string): Promise<void> {
  try {
    await fetch(`${SERVER_URL}/api/laptop/pull-queue/${id}/status`, {
      method: 'POST',
      headers: authHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ status, error }),
      signal: AbortSignal.timeout(5000)
    });
  } catch {
    // ignore transient status update errors
  }
}

function resolveUniqueDest(dir: string, desiredName: string): string {
  const ext = path.extname(desiredName);
  const base = path.basename(desiredName, ext);
  let candidate = path.join(dir, desiredName);
  let n = 2;
  while (fs.existsSync(candidate)) {
    candidate = path.join(dir, `${base} (${n})${ext}`);
    n++;
  }
  return candidate;
}

async function pollPullQueue(): Promise<void> {
  if (lastPullRunning) return;
  lastPullRunning = true;
  try {
    const res = await fetch(`${SERVER_URL}/api/laptop/pull-queue`, {
      headers: authHeaders(),
      signal: AbortSignal.timeout(10000)
    });
    if (!res.ok) return;
    const data = (await res.json()) as { items?: PullQueueItem[] };
    const items = data.items || [];
    if (!items.length) return;

    const existingHashes = new Set(localFiles.values());
    fs.mkdirSync(PULL_DIR, { recursive: true });

    for (const item of items) {
      if (item.fileHash && existingHashes.has(item.fileHash)) {
        await reportPullStatus(item.id, 'done');
        continue;
      }

      await reportPullStatus(item.id, 'downloading');
      const rawUrl = item.downloadUrl.startsWith('http')
        ? item.downloadUrl
        : `${SERVER_URL}${item.downloadUrl.startsWith('/') ? '' : '/'}${item.downloadUrl}`;
      const isDirectS3 = rawUrl.startsWith('http') && !rawUrl.startsWith(SERVER_URL);
      const ext = item.ext?.startsWith('.') ? item.ext : `.${item.ext || 'mp3'}`;
      const desired = sanitizeFilename(
        item.artist && item.artist !== 'Unknown Artist'
          ? `${item.artist} - ${item.title}${ext}`
          : `${item.title}${ext}`
      ) || `track-${item.trackId}${ext}`;
      const destPath = resolveUniqueDest(PULL_DIR, desired);
      const tmpPath = path.join(PULL_DIR, `.pull-${item.id}-${Date.now()}.part`);

      try {
        const dlRes = await fetch(rawUrl, {
          headers: isDirectS3 ? undefined : authHeaders(),
          signal: AbortSignal.timeout(180_000)
        });
        if (!dlRes.ok || !dlRes.body) {
          throw new Error(`Download HTTP ${dlRes.status}`);
        }
        const out = fs.createWriteStream(tmpPath);
        await new Promise<void>((resolve, reject) => {
          out.on('finish', () => resolve());
          out.on('error', reject);
          const readable = Readable.fromWeb(dlRes.body as Parameters<typeof Readable.fromWeb>[0]);
          readable.on('error', reject);
          readable.pipe(out);
        });
        fs.renameSync(tmpPath, destPath);
        const h = await computeCachedHash(destPath);
        if (h) {
          localFiles.set(destPath, h);
          existingHashes.add(h);
        }
        await reportPullStatus(item.id, 'done');
        await pushLocalInventory();
        console.log(`[laptop-sync] Saved from cloud: ${path.basename(destPath)}`);
      } catch (err) {
        try {
          if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
        } catch {
          // ignore
        }
        await reportPullStatus(item.id, 'failed', (err as Error).message);
        console.warn(`[laptop-sync] Failed pulling "${item.title}": ${(err as Error).message}`);
      }
    }
  } catch {
    // silent retry on next poll
  } finally {
    lastPullRunning = false;
  }
}

async function main(): Promise<void> {
  const dirs = getWatchDirs();
  console.log(`[laptop-sync] Companion active -> ${SERVER_URL}`);
  console.log(`[laptop-sync] Watching: ${dirs.join(', ')}`);
  console.log(`[laptop-sync] Cloud pull dir: ${PULL_DIR}`);

  await runSyncCycle();
  await pollPullQueue();

  const watcher = chokidar.watch(dirs, {
    ignoreInitial: true,
    persistent: true,
    ignored: /(^|[/\\])\.|\.part$/,
    awaitWriteFinish: {
      stabilityThreshold: 1500,
      pollInterval: 300
    }
  });

  watcher.on('add', (filePath) => {
    if (isAudioFile(filePath)) {
      void runSyncCycle([filePath]);
    }
  });
  watcher.on('unlink', (filePath) => {
    if (localFiles.delete(filePath)) {
      hashCache.delete(filePath);
      scheduleInventoryPush();
    }
  });
  watcher.on('unlinkDir', () => {
    void runSyncCycle();
  });

  setInterval(() => void pollPullQueue(), PULL_POLL_MS).unref();
  setInterval(() => void pushLocalInventory(), INVENTORY_HEARTBEAT_MS).unref();
}

void main();
