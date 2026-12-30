import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import chokidar, { type FSWatcher } from 'chokidar';
import { loadSettings } from './config.js';
import { db } from './db.js';
import { cleanupOrphanArtists, computeFileQuality, indexAudioFile } from './metadata.js';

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

let watcher: FSWatcher | null = null;
let currentWatchKey = '';
let isScanning = false;

export function isAudioFile(filePath: string): boolean {
  return AUDIO_EXTENSIONS.has(path.extname(filePath).toLowerCase());
}

export function getWatchedDirectories(): string[] {
  const settings = loadSettings();
  const dirs = [settings.musicDir];
  if (settings.watchTelegramDesktopDownloads) {
    const tgDesktopDir = path.join(os.homedir(), 'Downloads', 'Telegram Desktop');
    if (fs.existsSync(tgDesktopDir)) {
      dirs.push(tgDesktopDir);
    }
  }
  return Array.from(new Set(dirs));
}

function isInsideWatchedDirs(filePath: string, watchedDirs: string[]): boolean {
  const normalized = path.resolve(filePath);
  return watchedDirs.some((dir) => {
    const base = path.resolve(dir);
    return normalized === base || normalized.startsWith(base + path.sep);
  });
}

/**
 * Removes or detaches tracks whose audio files were deleted/moved from disk,
 * or belong to a folder no longer watched (e.g. if Telegram Desktop watching was unchecked).
 * - Tracks with 0 play sessions are deleted cleanly so ghost entries disappear.
 * - Tracks with past play sessions keep their historical stats row with file_path = NULL
 *   so Monitor & Wrapped totals stay intact while disappearing from the playable song list.
 */
export function pruneMissingFiles(): number {
  const watchedDirs = getWatchedDirectories();
  const rows = db
    .prepare('SELECT id, file_path, storage_key FROM tracks WHERE file_path IS NOT NULL')
    .all() as Array<{ id: number; file_path: string; storage_key: string | null }>;

  const countSessions = db.prepare('SELECT COUNT(*) AS c FROM play_sessions WHERE track_id = ?');
  const detachFile = db.prepare('UPDATE tracks SET file_path = NULL, file_size = 0 WHERE id = ?');
  const clearLocalOnly = db.prepare('UPDATE tracks SET file_path = NULL WHERE id = ?');
  const deleteTrack = db.prepare('DELETE FROM tracks WHERE id = ?');

  let pruned = 0;
  for (const row of rows) {
    const missingOnDisk = !fs.existsSync(row.file_path);
    const outsideWatched = !isInsideWatchedDirs(row.file_path, watchedDirs);
    if (missingOnDisk || outsideWatched) {
      if (row.storage_key) {
        // Track is backed by S3; only clear stale local path, keep playable & file_size intact
        clearLocalOnly.run(row.id);
        continue;
      }
      const { c } = countSessions.get(row.id) as { c: number };
      if (c > 0) {
        detachFile.run(row.id);
      } else {
        deleteTrack.run(row.id);
      }
      pruned++;
    }
  }

  if (pruned > 0) {
    cleanupOrphanArtists();
  }
  return pruned;
}

export async function pruneMissingFilesAsync(): Promise<number> {
  const watchedDirs = getWatchedDirectories();
  const rows = db
    .prepare('SELECT id, file_path, storage_key FROM tracks WHERE file_path IS NOT NULL')
    .all() as Array<{ id: number; file_path: string; storage_key: string | null }>;

  const countSessions = db.prepare('SELECT COUNT(*) AS c FROM play_sessions WHERE track_id = ?');
  const detachFile = db.prepare('UPDATE tracks SET file_path = NULL, file_size = 0 WHERE id = ?');
  const clearLocalOnly = db.prepare('UPDATE tracks SET file_path = NULL WHERE id = ?');
  const deleteTrack = db.prepare('DELETE FROM tracks WHERE id = ?');

  const toPrune: Array<{ id: number; storage_key: string | null }> = [];
  const checkConcurrency = 16;
  let idx = 0;
  const worker = async () => {
    while (idx < rows.length) {
      const row = rows[idx++];
      if (!isInsideWatchedDirs(row.file_path, watchedDirs)) {
        toPrune.push({ id: row.id, storage_key: row.storage_key });
        continue;
      }
      try {
        await fs.promises.access(row.file_path);
      } catch {
        toPrune.push({ id: row.id, storage_key: row.storage_key });
      }
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(checkConcurrency, rows.length) }, () => worker())
  );

  let pruned = 0;
  for (const item of toPrune) {
    if (item.storage_key) {
      clearLocalOnly.run(item.id);
      continue;
    }
    const { c } = countSessions.get(item.id) as { c: number };
    if (c > 0) {
      detachFile.run(item.id);
    } else {
      deleteTrack.run(item.id);
    }
    pruned++;
  }

  if (pruned > 0) {
    cleanupOrphanArtists();
  }
  return pruned;
}

export function detectOrigin(filePath: string, musicDir: string): 'local' | 'telegram' | 'upload' {
  const lower = filePath.toLowerCase();
  if (lower.includes('telegram desktop') || lower.includes('telegramexport')) {
    return 'telegram';
  }
  const rel = path.relative(musicDir, filePath).split(path.sep)[0]?.toLowerCase();
  if (rel === 'telegram') return 'telegram';
  if (rel === 'uploads') return 'upload';
  return 'local';
}

export function reconcileTrackOrigins(): number {
  const settings = loadSettings();
  const rows = db
    .prepare('SELECT id, file_path, source_origin FROM tracks WHERE file_path IS NOT NULL')
    .all() as Array<{ id: number; file_path: string; source_origin: string }>;

  const updateOrigin = db.prepare('UPDATE tracks SET source_origin = ? WHERE id = ?');
  let updated = 0;
  for (const row of rows) {
    const expected = detectOrigin(row.file_path, settings.musicDir);
    if (row.source_origin !== expected) {
      updateOrigin.run(expected, row.id);
      updated++;
    }
  }
  return updated;
}

async function walkDirectory(dir: string, files: string[] = []): Promise<string[]> {
  if (!fs.existsSync(dir)) return files;
  const entries = await fs.promises.readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      await walkDirectory(full, files);
    } else if (entry.isFile() && isAudioFile(full)) {
      files.push(full);
    }
  }
  return files;
}

export async function backfillAudioQuality(): Promise<number> {
  const rows = db
    .prepare('SELECT id, file_path FROM tracks WHERE file_path IS NOT NULL AND (audio_quality IS NULL OR audio_quality = \'\')')
    .all() as Array<{ id: number; file_path: string }>;
  const upd = db.prepare('UPDATE tracks SET audio_quality = ? WHERE id = ?');
  let count = 0;
  for (const row of rows) {
    const q = await computeFileQuality(row.file_path);
    if (q) {
      upd.run(q, row.id);
      count++;
    }
  }
  return count;
}

export async function scanLibraryNow(): Promise<{
  scanned: number;
  indexed: number;
  pruned: number;
  watchedDirs: string[];
}> {
  const prunedFirst = pruneMissingFiles();
  if (isScanning) {
    return { scanned: 0, indexed: 0, pruned: prunedFirst, watchedDirs: getWatchedDirectories() };
  }
  isScanning = true;
  try {
    const settings = loadSettings();
    fs.mkdirSync(settings.musicDir, { recursive: true });
    fs.mkdirSync(path.join(settings.musicDir, 'Uploads'), { recursive: true });

    const dirs = getWatchedDirectories();
    const audioFiles: string[] = [];
    for (const dir of dirs) {
      await walkDirectory(dir, audioFiles);
    }

    let indexed = 0;
    for (const file of audioFiles) {
      const id = await indexAudioFile(file, detectOrigin(file, settings.musicDir));
      if (id) indexed++;
    }
    const prunedAfter = pruneMissingFiles();
    reconcileTrackOrigins();
    await backfillAudioQuality();
    return {
      scanned: audioFiles.length,
      indexed,
      pruned: prunedFirst + prunedAfter,
      watchedDirs: dirs
    };
  } finally {
    isScanning = false;
  }
}

export async function startLibraryWatcher(): Promise<void> {
  const settings = loadSettings();
  if (settings.disableLocalWatcher) {
    if (watcher) {
      await watcher.close();
      watcher = null;
      currentWatchKey = '';
    }
    pruneMissingFiles();
    return;
  }
  const dirs = getWatchedDirectories();
  const key = dirs.join('::');

  if (watcher && currentWatchKey === key) {
    pruneMissingFiles();
    reconcileTrackOrigins();
    return;
  }
  if (watcher) {
    await watcher.close();
    watcher = null;
  }

  fs.mkdirSync(settings.musicDir, { recursive: true });
  fs.mkdirSync(path.join(settings.musicDir, 'Uploads'), { recursive: true });
  currentWatchKey = key;

  await scanLibraryNow();

  watcher = chokidar.watch(dirs, {
    ignoreInitial: true,
    persistent: true,
    ignored: /(^|[/\\])\../,
    awaitWriteFinish: {
      stabilityThreshold: 1200,
      pollInterval: 250
    }
  });

  watcher.on('add', (filePath) => {
    if (isAudioFile(filePath)) {
      void indexAudioFile(filePath, detectOrigin(filePath, settings.musicDir)).catch((err) => {
        console.error('[scanner] Error indexing added file:', err);
      });
    }
  });

  watcher.on('unlink', () => {
    void pruneMissingFilesAsync();
  });

  watcher.on('unlinkDir', () => {
    void pruneMissingFilesAsync();
  });
}
