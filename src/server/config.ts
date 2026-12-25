import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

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
}

export const PROJECT_ROOT = path.resolve(import.meta.dirname, '../..');
export const DATA_DIR = path.join(PROJECT_ROOT, 'data');
export const COVERS_DIR = path.join(DATA_DIR, 'covers');
export const CERTS_DIR = path.join(DATA_DIR, 'certs');
export const SETTINGS_PATH = path.join(DATA_DIR, 'settings.json');
export const DB_PATH = path.join(DATA_DIR, 'pulsewrap.db');

for (const dir of [DATA_DIR, COVERS_DIR, CERTS_DIR]) {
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
  annualWrappedDay: 1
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
