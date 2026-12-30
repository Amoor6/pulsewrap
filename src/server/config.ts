import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { DEFAULT_MPRIS_ALLOWED_PLAYERS } from './mpris-filter.js';

export interface AppSettings {
  musicDir: string;
  watchTelegramDesktopDownloads: boolean;
  httpPort: number;
  httpsPort: number;
  telegramBotToken: string;
  telegramAllowedUserId: string;
  telegramProxyUrl: string;
  enableOnlineEnrichment: boolean;
  annualWrappedMonth: number; // 1-12
  annualWrappedDay: number;   // 1-31
  mprisAllowedPlayers: string[];
  mprisIgnoreUnknownArtist: boolean;
  mprisIgnoreVideoFiles: boolean;
  disableLocalWatcher: boolean;
  s3Enabled: boolean;
  s3Endpoint: string;
  s3Region: string;
  s3Bucket: string;
  s3AccessKeyId: string;
  s3SecretAccessKey: string;
  s3ForcePathStyle: boolean;
  s3PublicBaseUrl: string;
  s3StreamMode: 'redirect' | 'proxy';
  s3ProxyCacheMaxMb: number;
  s3DeleteLocalAfterUpload: boolean;
  s3AutoBackupEnabled: boolean;
  s3LastBackupAt: string;
  authEnabled: boolean;
  authPasswordHash: string;
  authApiToken: string;
  authSessionSecret: string;
}

export const PROJECT_ROOT = path.resolve(import.meta.dirname, '../..');
export const DATA_DIR = path.join(PROJECT_ROOT, 'data');
export const COVERS_DIR = path.join(DATA_DIR, 'covers');
export const CERTS_DIR = path.join(DATA_DIR, 'certs');
export const STREAM_CACHE_DIR = path.join(DATA_DIR, 'stream-cache');
export const STAGING_DIR = path.join(DATA_DIR, 'staging');
export const SETTINGS_PATH = path.join(DATA_DIR, 'settings.json');
export const DB_PATH = path.join(DATA_DIR, 'pulsewrap.db');

for (const dir of [DATA_DIR, COVERS_DIR, CERTS_DIR, STREAM_CACHE_DIR, STAGING_DIR]) {
  fs.mkdirSync(dir, { recursive: true });
}

const DEFAULT_SETTINGS: AppSettings = {
  musicDir: process.env.MUSIC_DIR || path.join(os.homedir(), 'Music'),
  watchTelegramDesktopDownloads: true,
  httpPort: Number(process.env.HTTP_PORT || 4580),
  httpsPort: Number(process.env.HTTPS_PORT || 4583),
  telegramBotToken: process.env.TELEGRAM_BOT_TOKEN || '',
  telegramAllowedUserId: process.env.TELEGRAM_ALLOWED_USER_ID || '',
  telegramProxyUrl: process.env.TELEGRAM_PROXY_URL || '',
  enableOnlineEnrichment: true,
  annualWrappedMonth: 12,
  annualWrappedDay: 1,
  mprisAllowedPlayers: [...DEFAULT_MPRIS_ALLOWED_PLAYERS],
  mprisIgnoreUnknownArtist: true,
  mprisIgnoreVideoFiles: true,
  disableLocalWatcher: process.env.PULSEWRAP_DISABLE_WATCHER === '1',
  s3Enabled:
    process.env.S3_ENABLED === '1' ||
    Boolean(process.env.S3_BUCKET && process.env.S3_ACCESS_KEY_ID),
  s3Endpoint: process.env.S3_ENDPOINT || 'https://s3.ir-central1.arvanstorage.ir',
  s3Region: process.env.S3_REGION || 'ir-central1',
  s3Bucket: process.env.S3_BUCKET || '',
  s3AccessKeyId: process.env.S3_ACCESS_KEY_ID || '',
  s3SecretAccessKey: process.env.S3_SECRET_ACCESS_KEY || '',
  s3ForcePathStyle: process.env.S3_FORCE_PATH_STYLE !== '0',
  s3PublicBaseUrl: process.env.S3_PUBLIC_BASE_URL || '',
  s3StreamMode: process.env.S3_STREAM_MODE === 'proxy' ? 'proxy' : 'redirect',
  s3ProxyCacheMaxMb: Number(process.env.S3_PROXY_CACHE_MAX_MB ?? 512),
  s3DeleteLocalAfterUpload: process.env.S3_DELETE_LOCAL_AFTER_UPLOAD !== '0',
  s3AutoBackupEnabled: process.env.S3_AUTO_BACKUP_ENABLED !== '0',
  s3LastBackupAt: '',
  authEnabled: Boolean(process.env.PULSEWRAP_PASSWORD),
  authPasswordHash: '',
  authApiToken: process.env.PULSEWRAP_API_TOKEN || '',
  authSessionSecret: ''
};

export function loadSettings(): AppSettings {
  try {
    if (fs.existsSync(SETTINGS_PATH)) {
      const raw = JSON.parse(fs.readFileSync(SETTINGS_PATH, 'utf8'));
      return { ...DEFAULT_SETTINGS, ...raw };
    }
  } catch (err) {
    console.error('[config] Failed to read settings.json, using defaults:', err);
  }
  saveSettings(DEFAULT_SETTINGS);
  return { ...DEFAULT_SETTINGS };
}

export function saveSettings(next: Partial<AppSettings>): AppSettings {
  let current = DEFAULT_SETTINGS;
  try {
    if (fs.existsSync(SETTINGS_PATH)) {
      current = { ...DEFAULT_SETTINGS, ...JSON.parse(fs.readFileSync(SETTINGS_PATH, 'utf8')) };
    }
  } catch {
    // ignore
  }
  const merged: AppSettings = { ...current, ...next };
  fs.writeFileSync(SETTINGS_PATH, JSON.stringify(merged, null, 2), 'utf8');
  return merged;
}

export function getLanAddresses(): string[] {
  const nets = os.networkInterfaces();
  const ips: string[] = [];
  for (const entries of Object.values(nets)) {
    if (!entries) continue;
    for (const net of entries) {
      if (net.family === 'IPv4' && !net.internal) {
        // Prioritize standard LAN subnets (192.168.x.x, 10.x.x.x, 100.x.x.x Tailscale)
        if (
          net.address.startsWith('192.168.') ||
          net.address.startsWith('10.') ||
          net.address.startsWith('100.')
        ) {
          ips.unshift(net.address);
        } else if (!net.address.startsWith('172.') && !net.address.startsWith('198.18.')) {
          ips.push(net.address);
        }
      }
    }
  }
  return Array.from(new Set(ips));
}
