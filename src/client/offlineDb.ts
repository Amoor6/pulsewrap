import { openDB, type IDBPDatabase } from 'idb';
import type { LibraryPayload } from './types';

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
}

export interface LocalDeviceProfile {
  id: string;
  nickname: string;
  platform: string;
}

let dbPromise: Promise<IDBPDatabase> | null = null;

function getDb() {
  if (!dbPromise) {
    dbPromise = openDB('pulsewrap-offline-v1', 1, {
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
  await db.put('catalogCache', payload, 'library');
}

export async function loadCatalogCache(): Promise<LibraryPayload | null> {
  const db = await getDb();
  return ((await db.get('catalogCache', 'library')) as LibraryPayload | undefined) || null;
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

export async function downloadTrackForOffline(trackId: number): Promise<void> {
  const db = await getDb();
  const existing = await db.get('audioBlobs', trackId);
  if (existing) return;

  const res = await fetch(`/api/stream/${trackId}`);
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
}

export async function removeTrackFromOffline(trackId: number): Promise<void> {
  const db = await getDb();
  await db.delete('audioBlobs', trackId);
}

// Offline & Online Play Session Queue (~50 bytes JSON receipt per play — NEVER re-sends audio!)
export async function saveQueuedSession(session: QueuedPlaySession): Promise<void> {
  const db = await getDb();
  await db.put('pendingSessions', session);
}

export async function getPendingSessionCount(): Promise<number> {
  const db = await getDb();
  const all = (await db.getAll('pendingSessions')) as QueuedPlaySession[];
  return all.filter((s) => s.activeSeconds >= 2).length;
}

let isFlushing = false;

export async function flushQueuedSessions(activeUuidToKeep?: string): Promise<{
  synced: number;
  remaining: number;
}> {
  if (isFlushing) return { synced: 0, remaining: await getPendingSessionCount() };
  isFlushing = true;
  try {
    const db = await getDb();
    const all = (await db.getAll('pendingSessions')) as QueuedPlaySession[];
    const eligible = all.filter((s) => s.activeSeconds >= 2);
    if (!eligible.length) return { synced: 0, remaining: 0 };

    const device = getDeviceProfile();
    const res = await fetch('/api/sessions/sync', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        device,
        sessions: eligible.map((s) => ({
          uuid: s.uuid,
          trackId: s.trackId,
          playerApp: s.playerApp,
          startedAt: s.startedAt,
          endedAt: s.endedAt,
          activeSeconds: Math.round(s.activeSeconds * 10) / 10,
          wasOffline: s.wasOffline
        }))
      })
    });

    if (!res.ok) throw new Error(`Sync HTTP ${res.status}`);

    // Delete finalized synced receipts; keep the live-playing session so future ticks keep updating it
    for (const s of eligible) {
      if (s.finalized && s.uuid !== activeUuidToKeep) {
        await db.delete('pendingSessions', s.uuid);
      }
    }
    const remaining = await getPendingSessionCount();
    return { synced: eligible.length, remaining };
  } catch {
    return { synced: 0, remaining: await getPendingSessionCount() };
  } finally {
    isFlushing = false;
  }
}
