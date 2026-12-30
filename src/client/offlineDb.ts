import { openDB, type IDBPDatabase } from 'idb';
import type { LibraryPayload, TrackLyricsPayload } from './types';
import { apiFetch } from './serverConnection';

export interface OfflineAudioEntry {
  trackId: number;
  blob: Blob;
  mimeType: string;
  size: number;
  downloadedAt: string;
}

export interface QueuedPlaySession {
  uuid: string;
  trackId: number;
  playerApp: string;
  startedAt: string;
  endedAt: string;
  activeSeconds: number;
  wasOffline: boolean;
  finalized: boolean;
  owner?: string;
  synced?: boolean;
}

export interface LocalDeviceProfile {
  id: string;
  nickname: string;
  platform: string;
}

export interface PendingUploadEntry {
  id: string;
  name: string;
  blob: Blob;
  size: number;
  addedAt: string;
}

export interface OfflineCoverEntry {
  filename: string;
  blob: Blob;
  mimeType: string;
  size: number;
  cachedAt: string;
}

export interface PendingLikeEntry {
  trackId: number;
  liked: boolean;
  updatedAt: string;
}

export interface OfflineStorageBreakdown {
  audioCount: number;
  audioBytes: number;
  coverCount: number;
  coverBytes: number;
  lyricsCount: number;
  tracks: Array<{ trackId: number; size: number; downloadedAt: string }>;
}

export interface DownloadOfflineOptions {
  coverPath?: string | null;
  artistImagePath?: string | null;
  cacheLyrics?: boolean;
}

let recoveredSessions: Promise<void> | undefined;
export const sessionOwner = `pulsewrap-player-${Date.now()}-${Math.random().toString(36).slice(2)}`;
let ownerLock: Promise<void> | undefined;

export function protectLiveSessions(): Promise<void> {
  return ownerLock ??= new Promise((resolve) => {
    if (!navigator.locks) {
      resolve();
      return;
    }
    void navigator.locks.request(sessionOwner, () => {
      resolve();
      // The browser releases this lock when the page closes.
      return new Promise<void>(() => {});
    }).catch(() => resolve());
  });
}
let dbPromise: Promise<IDBPDatabase> | null = null;

function getDb() {
  if (!dbPromise) {
    dbPromise = openDB('pulsewrap-offline-v1', 4, {
      upgrade(db) {
        if (!db.objectStoreNames.contains('audioBlobs')) {
          db.createObjectStore('audioBlobs', { keyPath: 'trackId' });
        }
        if (!db.objectStoreNames.contains('pendingSessions')) {
          db.createObjectStore('pendingSessions', { keyPath: 'uuid' });
        }
        if (!db.objectStoreNames.contains('catalogCache')) {
          db.createObjectStore('catalogCache');
        }
        if (!db.objectStoreNames.contains('lyrics')) {
          db.createObjectStore('lyrics', { keyPath: 'trackId' });
        }
        if (!db.objectStoreNames.contains('pendingUploads')) {
          db.createObjectStore('pendingUploads', { keyPath: 'id' });
        }
        if (!db.objectStoreNames.contains('coverBlobs')) {
          db.createObjectStore('coverBlobs', { keyPath: 'filename' });
        }
        if (!db.objectStoreNames.contains('pendingLikes')) {
          db.createObjectStore('pendingLikes', { keyPath: 'trackId' });
        }
      }
    });
  }
  return dbPromise;
}

function detectPlatform(): { nickname: string; platform: string } {
  const ua = navigator.userAgent || '';
  if (/iPhone/i.test(ua)) return { nickname: 'My iPhone', platform: 'iOS PWA' };
  if (/iPad/i.test(ua)) return { nickname: 'My iPad', platform: 'iPadOS PWA' };
  if (/Android/i.test(ua)) return { nickname: 'Android Phone', platform: 'Android PWA' };
  if (/Linux/i.test(ua)) return { nickname: 'Linux Web Player', platform: 'Linux Web' };
  if (/Mac/i.test(ua)) return { nickname: 'Mac Web Player', platform: 'macOS Web' };
  return { nickname: 'Web Player', platform: 'Web' };
}

export function getDeviceProfile(): LocalDeviceProfile {
  const raw = localStorage.getItem('pulsewrap_device_profile');
  if (raw) {
    try {
      return JSON.parse(raw) as LocalDeviceProfile;
    } catch {
      // ignore
    }
  }
  const detected = detectPlatform();
  const id =
    typeof crypto !== 'undefined' && crypto.randomUUID
      ? `pwa-${crypto.randomUUID().slice(0, 12)}`
      : `pwa-${Math.random().toString(36).slice(2, 12)}`;
  const profile: LocalDeviceProfile = {
    id,
    nickname: detected.nickname,
    platform: detected.platform
  };
  localStorage.setItem('pulsewrap_device_profile', JSON.stringify(profile));
  return profile;
}

export function updateDeviceNickname(nickname: string): LocalDeviceProfile {
  const current = getDeviceProfile();
  const updated = { ...current, nickname: nickname.trim() || current.nickname };
  localStorage.setItem('pulsewrap_device_profile', JSON.stringify(updated));
  return updated;
}

// Catalog Snapshot Cache (so app cold-boots 100% offline in Airplane Mode)
export async function saveCatalogCache(payload: LibraryPayload): Promise<void> {
  const db = await getDb();
  const tx = db.transaction(['catalogCache', 'pendingSessions'], 'readwrite');
  const receipts = tx.objectStore('pendingSessions');
  await tx.objectStore('catalogCache').put(payload, 'library');
  for (const uuid of payload.countedReceiptIds ?? []) {
    const receipt = await receipts.get(uuid) as QueuedPlaySession | undefined;
    if (receipt?.synced) await receipts.delete(uuid);
  }
  await tx.done;
}

export async function loadCatalogCache(): Promise<LibraryPayload | null> {
  const db = await getDb();
  return ((await db.get('catalogCache', 'library')) as LibraryPayload | undefined) || null;
}

export async function loadLyricsCache(trackId: number): Promise<TrackLyricsPayload | undefined> {
  const db = await getDb();
  return db.get('lyrics', trackId);
}

export async function saveLyricsCache(lyrics: TrackLyricsPayload): Promise<void> {
  const db = await getDb();
  if (lyrics.plainLyrics || lyrics.syncedLyrics) {
    await db.put('lyrics', lyrics);
  } else {
    await db.delete('lyrics', lyrics.trackId);
  }
}

// Offline Cover Art Cache (IndexedDB Blobs + In-Memory Object URL Memoization)
const coverUrlCache = new Map<string, string>();
const coverFetchInFlight = new Map<string, Promise<string | null>>();

export function getSyncCachedCoverUrl(filename: string | null | undefined): string | null {
  if (!filename) return null;
  return coverUrlCache.get(filename) ?? null;
}

export async function getCachedCoverUrl(filename: string): Promise<string | null> {
  if (!filename) return null;
  const memo = coverUrlCache.get(filename);
  if (memo) return memo;
  try {
    const db = await getDb();
    const entry = (await db.get('coverBlobs', filename)) as OfflineCoverEntry | undefined;
    if (!entry?.blob) return null;
    const url = URL.createObjectURL(entry.blob);
    coverUrlCache.set(filename, url);
    return url;
  } catch {
    return null;
  }
}

export async function cacheCoverBlob(filename: string): Promise<string | null> {
  if (!filename) return null;
  const existingUrl = await getCachedCoverUrl(filename);
  if (existingUrl) return existingUrl;
  if (!navigator.onLine) return null;

  const inflight = coverFetchInFlight.get(filename);
  if (inflight) return inflight;

  const task = (async () => {
    try {
      const res = await apiFetch(`/api/covers/${encodeURIComponent(filename)}`, {
        signal: AbortSignal.timeout(8000)
      });
      if (!res.ok) return null;
      const blob = await res.blob();
      if (!blob.size) return null;
      const db = await getDb();
      const entry: OfflineCoverEntry = {
        filename,
        blob,
        mimeType: blob.type || 'image/jpeg',
        size: blob.size,
        cachedAt: new Date().toISOString()
      };
      await db.put('coverBlobs', entry);
      const url = URL.createObjectURL(blob);
      coverUrlCache.set(filename, url);
      return url;
    } catch {
      return null;
    } finally {
      coverFetchInFlight.delete(filename);
    }
  })();

  coverFetchInFlight.set(filename, task);
  return task;
}

let isSyncingCovers = false;

export async function syncAllCatalogCovers(
  filenames: Array<string | null | undefined>,
  concurrency = 4
): Promise<number> {
  if (isSyncingCovers || !navigator.onLine) return 0;
  const unique = Array.from(new Set(filenames.filter((f): f is string => Boolean(f && f.trim()))));
  if (!unique.length) return 0;

  isSyncingCovers = true;
  try {
    const db = await getDb();
    const existingKeys = new Set((await db.getAllKeys('coverBlobs')) as string[]);
    const missing = unique.filter((name) => !existingKeys.has(name));
    if (!missing.length) return 0;

    let cached = 0;
    let cursor = 0;
    const worker = async () => {
      while (cursor < missing.length && navigator.onLine) {
        const name = missing[cursor++];
        const url = await cacheCoverBlob(name);
        if (url) cached++;
      }
    };
    const workerCount = Math.min(concurrency, missing.length);
    await Promise.all(Array.from({ length: workerCount }, () => worker()));
    return cached;
  } finally {
    isSyncingCovers = false;
  }
}

export async function clearOfflineCovers(): Promise<void> {
  const db = await getDb();
  await db.clear('coverBlobs');
  for (const url of coverUrlCache.values()) {
    URL.revokeObjectURL(url);
  }
  coverUrlCache.clear();
}

export async function clearOfflineAudio(): Promise<void> {
  const db = await getDb();
  await db.clear('audioBlobs');
}

export async function getOfflineStorageBreakdown(): Promise<OfflineStorageBreakdown> {
  const db = await getDb();
  const [audioAll, coverAll, lyricsCount] = await Promise.all([
    db.getAll('audioBlobs') as Promise<OfflineAudioEntry[]>,
    db.getAll('coverBlobs') as Promise<OfflineCoverEntry[]>,
    db.count('lyrics')
  ]);
  let audioBytes = 0;
  const tracks = audioAll
    .map((item) => {
      audioBytes += item.size || 0;
      return {
        trackId: item.trackId,
        size: item.size || 0,
        downloadedAt: item.downloadedAt
      };
    })
    .sort((a, b) => b.size - a.size);

  let coverBytes = 0;
  for (const c of coverAll) coverBytes += c.size || 0;

  return {
    audioCount: audioAll.length,
    audioBytes,
    coverCount: coverAll.length,
    coverBytes,
    lyricsCount,
    tracks
  };
}

let lastStorageReportMs = 0;

export async function reportDeviceStorageToServer(force = false): Promise<void> {
  if (!navigator.onLine) return;
  const now = Date.now();
  if (!force && now - lastStorageReportMs < 30_000) return;
  lastStorageReportMs = now;
  try {
    const breakdown = await getOfflineStorageBreakdown();
    const res = await apiFetch('/api/devices/storage', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(4000),
      body: JSON.stringify({
        device: getDeviceProfile(),
        storage: {
          audioCount: breakdown.audioCount,
          audioBytes: breakdown.audioBytes,
          coverBytes: breakdown.coverBytes,
          lyricsCount: breakdown.lyricsCount
        }
      })
    });
    if (!res.ok) lastStorageReportMs = 0;
  } catch {
    lastStorageReportMs = 0;
  }
}

// Offline Song Storage (IndexedDB Blobs — Zero internet needed once cached)
export async function getOfflineTrackIds(): Promise<Set<number>> {
  const db = await getDb();
  const keys = (await db.getAllKeys('audioBlobs')) as number[];
  return new Set(keys);
}

export async function getOfflineStorageSummary(): Promise<{ count: number; totalBytes: number }> {
  const db = await getDb();
  const all = (await db.getAll('audioBlobs')) as OfflineAudioEntry[];
  let totalBytes = 0;
  for (const item of all) totalBytes += item.size || 0;
  return { count: all.length, totalBytes };
}

export async function getOfflineAudioEntry(trackId: number): Promise<OfflineAudioEntry | undefined> {
  const db = await getDb();
  return (await db.get('audioBlobs', trackId)) as OfflineAudioEntry | undefined;
}

const OFFLINE_CACHE_CAP_KEY = 'pulsewrap_offline_cache_cap_mb';

export function getOfflineCacheCapMb(): number {
  try {
    const raw = localStorage.getItem(OFFLINE_CACHE_CAP_KEY);
    const num = Number(raw || 0);
    return Number.isFinite(num) && num >= 0 ? Math.round(num) : 0;
  } catch {
    return 0;
  }
}

export async function enforceOfflineCacheCap(
  protectTrackId?: number
): Promise<{ evictedCount: number; freedBytes: number }> {
  const capMb = getOfflineCacheCapMb();
  if (capMb <= 0) return { evictedCount: 0, freedBytes: 0 };
  const capBytes = capMb * 1024 * 1024;
  const db = await getDb();
  const all = (await db.getAll('audioBlobs')) as OfflineAudioEntry[];
  let total = all.reduce((sum, item) => sum + (item.size || 0), 0);
  if (total <= capBytes) return { evictedCount: 0, freedBytes: 0 };

  const candidates = all
    .filter((item) => item.trackId !== protectTrackId)
    .sort((a, b) => (a.downloadedAt || '').localeCompare(b.downloadedAt || ''));

  let evictedCount = 0;
  let freedBytes = 0;
  for (const item of candidates) {
    if (total <= capBytes) break;
    await db.delete('audioBlobs', item.trackId);
    total -= item.size || 0;
    freedBytes += item.size || 0;
    evictedCount++;
  }
  return { evictedCount, freedBytes };
}

export async function setOfflineCacheCapMb(
  mb: number
): Promise<{ evictedCount: number; freedBytes: number }> {
  const safe = Math.max(0, Math.round(Number(mb) || 0));
  try {
    localStorage.setItem(OFFLINE_CACHE_CAP_KEY, String(safe));
  } catch {
    // ignore storage errors
  }
  return enforceOfflineCacheCap();
}

export async function downloadTrackForOffline(
  trackId: number,
  opts?: DownloadOfflineOptions
): Promise<void> {
  const db = await getDb();
  const existing = await db.get('audioBlobs', trackId);
  if (!existing) {
    const res = await apiFetch(`/api/stream/${trackId}`);
    if (!res.ok) throw new Error(`Download failed (${res.status})`);
    const blob = await res.blob();

    const entry: OfflineAudioEntry = {
      trackId,
      blob,
      mimeType: blob.type || 'audio/mpeg',
      size: blob.size,
      downloadedAt: new Date().toISOString()
    };
    await db.put('audioBlobs', entry);
    await enforceOfflineCacheCap(trackId);
  }

  // Best-effort companion caching: cover art, artist portrait, and lyrics
  const sideTasks: Promise<unknown>[] = [];
  if (opts?.coverPath) {
    sideTasks.push(cacheCoverBlob(opts.coverPath));
  }
  if (opts?.artistImagePath) {
    sideTasks.push(cacheCoverBlob(opts.artistImagePath));
  }
  if (opts?.cacheLyrics !== false && navigator.onLine) {
    sideTasks.push(
      (async () => {
        try {
          const cachedLyrics = await loadLyricsCache(trackId);
          if (cachedLyrics?.plainLyrics || cachedLyrics?.syncedLyrics) return;
          const res = await apiFetch(`/api/tracks/${trackId}/lyrics?auto=1`, {
            signal: AbortSignal.timeout(4500)
          });
          if (!res.ok) return;
          const data = (await res.json()) as TrackLyricsPayload;
          if (data.plainLyrics || data.syncedLyrics) {
            await saveLyricsCache(data);
          }
        } catch {
          // Lyrics prefetch is best-effort and must never fail audio caching
        }
      })()
    );
  }
  if (sideTasks.length) {
    await Promise.allSettled(sideTasks);
  }
}

export async function removeTrackFromOffline(trackId: number): Promise<void> {
  const db = await getDb();
  await db.delete('audioBlobs', trackId);
}

// Offline-First Liked Songs Queue (hearting works in Airplane Mode & syncs on Wi-Fi)
export async function queueLikeChange(trackId: number, liked: boolean): Promise<PendingLikeEntry> {
  const db = await getDb();
  const entry: PendingLikeEntry = {
    trackId,
    liked,
    updatedAt: new Date().toISOString()
  };
  await db.put('pendingLikes', entry);
  return entry;
}

export async function getPendingLikes(): Promise<PendingLikeEntry[]> {
  const db = await getDb();
  return db.getAll('pendingLikes');
}

export async function flushPendingLikes(): Promise<number> {
  if (!navigator.onLine) return 0;
  const db = await getDb();
  const pending = (await db.getAll('pendingLikes')) as PendingLikeEntry[];
  if (!pending.length) return 0;

  try {
    const res = await apiFetch('/api/likes/sync', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(4500),
      body: JSON.stringify({ changes: pending })
    });
    if (!res.ok) return 0;
    const tx = db.transaction('pendingLikes', 'readwrite');
    for (const item of pending) {
      const current = (await tx.store.get(item.trackId)) as PendingLikeEntry | undefined;
      if (current && current.updatedAt === item.updatedAt) {
        await tx.store.delete(item.trackId);
      }
    }
    await tx.done;
    return pending.length;
  } catch {
    return 0;
  }
}

// Offline Bulk Upload Queue (saves files on phone while away, auto-uploads on Home Wi-Fi)
export async function queueFilesForUpload(files: File[]): Promise<number> {
  const db = await getDb();
  let queued = 0;
  for (const file of files) {
    const id =
      typeof crypto !== 'undefined' && crypto.randomUUID
        ? crypto.randomUUID()
        : `up-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const entry: PendingUploadEntry = {
      id,
      name: file.name,
      blob: file,
      size: file.size,
      addedAt: new Date().toISOString()
    };
    await db.put('pendingUploads', entry);
    queued++;
  }
  return queued;
}

export async function getPendingUploadCount(): Promise<number> {
  const db = await getDb();
  return db.count('pendingUploads');
}

let isFlushingUploads = false;

export async function flushPendingUploads(
  onProgress?: (done: number, total: number) => void
): Promise<{ uploaded: number; remaining: number }> {
  if (isFlushingUploads) return { uploaded: 0, remaining: await getPendingUploadCount() };
  isFlushingUploads = true;
  try {
    const db = await getDb();
    const all = (await db.getAll('pendingUploads')) as PendingUploadEntry[];
    if (!all.length) return { uploaded: 0, remaining: 0 };

    let uploaded = 0;
    for (let i = 0; i < all.length; i++) {
      const item = all[i];
      onProgress?.(i, all.length);
      try {
        const fd = new FormData();
        fd.append('files', new File([item.blob], item.name, { type: item.blob.type || 'audio/mpeg' }));
        const res = await apiFetch('/api/library/upload', { method: 'POST', body: fd });
        if (!res.ok) break; // stop if server unreachable
        const json = (await res.json()) as { trackIds?: number[] };
        if (Array.isArray(json.trackIds)) {
          for (const tid of json.trackIds) {
            try {
              await downloadTrackForOffline(tid);
            } catch {
              // ignore
            }
          }
        }
        await db.delete('pendingUploads', item.id);
        uploaded++;
      } catch {
        break;
      }
    }
    onProgress?.(all.length, all.length);
    return { uploaded, remaining: await getPendingUploadCount() };
  } finally {
    isFlushingUploads = false;
  }
}

// Offline & Online Play Session Queue (~50 bytes JSON receipt per play — NEVER re-sends audio!)
export async function saveQueuedSession(session: QueuedPlaySession): Promise<void> {
  const db = await getDb();
  await db.put('pendingSessions', session);
}

export async function deleteQueuedSession(uuid: string): Promise<void> {
  const db = await getDb();
  await db.delete('pendingSessions', uuid);
}

export function recoverOrphanedSessions(): Promise<void> {
  return recoveredSessions ??= recoverStoredSessions();
}

async function recoverStoredSessions(): Promise<void> {
  await protectLiveSessions();
  const db = await getDb();
  const all = await getQueuedSessions();
  for (const session of all) {
    if (session.finalized || session.owner === sessionOwner) continue;
    const recover = async () => {
      const tx = db.transaction('pendingSessions', 'readwrite');
      const current = await tx.store.get(session.uuid) as QueuedPlaySession | undefined;
      if (current && !current.finalized) {
        if (current.activeSeconds < 1) {
          await tx.store.delete(current.uuid);
        } else {
          await tx.store.put({ ...current, finalized: true });
        }
      }
      await tx.done;
    };
    if (session.owner && navigator.locks) {
      await navigator.locks.request(session.owner, { ifAvailable: true }, async (lock) => {
        if (lock) await recover();
      });
    } else {
      await recover();
    }
  }
}

export async function getQueuedSessions(): Promise<QueuedPlaySession[]> {
  const db = await getDb();
  return db.getAll('pendingSessions');
}

export async function getPendingSessionCount(): Promise<number> {
  return (await getQueuedSessions()).filter((session) => session.activeSeconds >= 1).length;
}

export async function flushQueuedSessions(): Promise<number> {
  if (!navigator.onLine) return 0;
  const eligible = (await getQueuedSessions()).filter((session) => session.activeSeconds >= 1 && !session.synced);
  if (!eligible.length) return 0;

  try {
    const res = await apiFetch('/api/sessions/sync', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(4500),
      body: JSON.stringify({ device: getDeviceProfile(), sessions: eligible })
    });
    if (!res.ok) return 0;
    const { accepted, missingReceiptIds } = await res.json() as {
      accepted: number;
      missingReceiptIds?: string[];
    };
    const missing = new Set(missingReceiptIds);
    const db = await getDb();
    const tx = db.transaction('pendingSessions', 'readwrite');
    for (const session of eligible) {
      // Keep qualifying plays until a catalog snapshot includes them in its totals.
      if (!session.finalized) continue;
      if (session.activeSeconds < 30 || missing.has(session.uuid)) {
        await tx.store.delete(session.uuid);
      } else {
        const current = await tx.store.get(session.uuid) as QueuedPlaySession | undefined;
        if (current) await tx.store.put({ ...current, synced: true });
      }
    }
    await tx.done;
    return accepted;
  } catch {
    return 0;
  }
}
