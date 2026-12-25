import fs from 'node:fs';
import path from 'node:path';
import https from 'node:https';
import type { Agent } from 'node:http';
import { SocksProxyAgent } from 'socks-proxy-agent';
import { HttpsProxyAgent } from 'https-proxy-agent';
import { loadSettings } from './config.js';
import { indexAudioFile } from './metadata.js';
import { db } from './db.js';

export interface TelegramStatus {
  enabled: boolean;
  connected: boolean;
  botUsername: string | null;
  usingProxy: string | null;
  lastError: string | null;
  downloadedCount: number;
}

const state: TelegramStatus = {
  enabled: false,
  connected: false,
  botUsername: null,
  usingProxy: null,
  lastError: null,
  downloadedCount: 0
};

let pollGeneration = 0;
let updateOffset = 0;

function createProxyAgent(proxyUrl: string): Agent | undefined {
  const trimmed = proxyUrl.trim();
  if (!trimmed) return undefined;
  if (trimmed.startsWith('socks')) {
    return new SocksProxyAgent(trimmed);
  }
  return new HttpsProxyAgent(trimmed);
}

function tgApiRequest<T>(
  token: string,
  method: string,
  params: Record<string, unknown> = {},
  agent?: Agent,
  timeoutMs = 35000
): Promise<T> {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify(params);
    const req = https.request(
      {
        hostname: 'api.telegram.org',
        path: `/bot${token}/${method}`,
        method: 'POST',
        agent,
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(body)
        },
        timeout: timeoutMs
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          try {
            const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
              ok: boolean;
              result?: T;
              description?: string;
            };
            if (!parsed.ok) {
              reject(new Error(parsed.description || `Telegram API error on ${method}`));
            } else {
              resolve(parsed.result as T);
            }
          } catch (err) {
            reject(err);
          }
        });
      }
    );
    req.on('timeout', () => {
      req.destroy(new Error('Telegram request timeout'));
    });
    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

function downloadTelegramFile(
  token: string,
  remoteFilePath: string,
  destPath: string,
  agent?: Agent
): Promise<void> {
  return new Promise((resolve, reject) => {
    const req = https.get(
      {
        hostname: 'api.telegram.org',
        path: `/file/bot${token}/${remoteFilePath}`,
        agent,
        timeout: 60000
      },
      (res) => {
        if (res.statusCode !== 200) {
          reject(new Error(`Download HTTP ${res.statusCode}`));
          return;
        }
        const tmpPath = `${destPath}.part`;
        const out = fs.createWriteStream(tmpPath);
        res.pipe(out);
        out.on('finish', () => {
          out.close();
          fs.renameSync(tmpPath, destPath);
          resolve();
        });
        out.on('error', (err) => {
          fs.rmSync(tmpPath, { force: true });
          reject(err);
        });
      }
    );
    req.on('timeout', () => req.destroy(new Error('File download timeout')));
    req.on('error', reject);
  });
}

interface TgAudioLike {
  file_id: string;
  file_unique_id: string;
  file_name?: string;
  mime_type?: string;
  file_size?: number;
  performer?: string;
  title?: string;
}

interface TgUpdate {
  update_id: number;
  message?: {
    message_id: number;
    from?: { id: number; username?: string };
    chat: { id: number };
    audio?: TgAudioLike;
    voice?: TgAudioLike;
    document?: TgAudioLike;
  };
  channel_post?: {
    message_id: number;
    chat: { id: number };
    audio?: TgAudioLike;
    document?: TgAudioLike;
  };
}

function sanitizeFilename(input: string): string {
  return input
    .replace(/[<>:"/\\|?*\x00-\x1F]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 180);
}

async function handleIncomingMessage(
  token: string,
  agent: Agent | undefined,
  msg: NonNullable<TgUpdate['message']>
): Promise<void> {
  const settings = loadSettings();
  const senderId = String(msg.from?.id || msg.chat.id);
  const allowed = settings.telegramAllowedUserId.trim();

  if (allowed && senderId !== allowed) {
    return;
  }

  let media: TgAudioLike | undefined = msg.audio || msg.voice;
  if (!media && msg.document) {
    const mime = msg.document.mime_type || '';
    const fname = (msg.document.file_name || '').toLowerCase();
    if (
      mime.startsWith('audio/') ||
      /\.(mp3|m4a|flac|ogg|opus|aac|wav)$/.test(fname)
    ) {
      media = msg.document;
    }
  }

  if (!media) {
    await tgApiRequest(
      token,
      'sendMessage',
      {
        chat_id: msg.chat.id,
        text: `Forward any audio file (<20 MB) here to save it permanently to your PulseWrap library.\nYour Telegram User ID: ${senderId}`
      },
      agent,
      10000
    ).catch(() => {});
    return;
  }

  if (media.file_size && media.file_size > 20 * 1024 * 1024) {
    await tgApiRequest(
      token,
      'sendMessage',
      {
        chat_id: msg.chat.id,
        reply_to_message_id: msg.message_id,
        text: 'File is larger than Telegram Bot API 20 MB limit. Please upload large FLACs via the PulseWrap Local Wi-Fi Upload button.'
      },
      agent,
      10000
    ).catch(() => {});
    return;
  }

  const fileInfo = await tgApiRequest<{ file_path?: string }>(
    token,
    'getFile',
    { file_id: media.file_id },
    agent,
    15000
  );
  if (!fileInfo.file_path) return;

  const extFromRemote = path.extname(fileInfo.file_path) || '.mp3';
  let baseName = '';
  if (media.performer && media.title) {
    baseName = `${media.performer} - ${media.title}${extFromRemote}`;
  } else if (media.file_name) {
    baseName = media.file_name;
  } else if (media.title) {
    baseName = `${media.title}${extFromRemote}`;
  } else {
    baseName = `Telegram_${media.file_unique_id}${extFromRemote}`;
  }

  const tgDir = path.join(settings.musicDir, 'Telegram');
  fs.mkdirSync(tgDir, { recursive: true });
  let destPath = path.join(tgDir, sanitizeFilename(baseName));
  if (!path.extname(destPath)) {
    destPath += extFromRemote;
  }

  if (!fs.existsSync(destPath)) {
    await downloadTelegramFile(token, fileInfo.file_path, destPath, agent);
  }

  const trackId = await indexAudioFile(destPath, 'telegram');
  state.downloadedCount++;

  let summary = path.basename(destPath);
  if (trackId) {
    const row = db
      .prepare(
        'SELECT t.title, a.name as artist FROM tracks t JOIN artists a ON a.id = t.artist_id WHERE t.id = ?'
      )
      .get(trackId) as { title: string; artist: string } | undefined;
    if (row) summary = `${row.artist} — ${row.title}`;
  }

  await tgApiRequest(
    token,
    'sendMessage',
    {
      chat_id: msg.chat.id,
      reply_to_message_id: msg.message_id,
      text: `Saved permanently to PulseWrap:\n${summary}\n\n(Safe to clear Telegram cache anytime!)`
    },
    agent,
    10000
  ).catch(() => {});
}

export function getTelegramStatus(): TelegramStatus {
  return { ...state };
}

export function restartTelegramBot(): void {
  const gen = ++pollGeneration;
  const settings = loadSettings();
  const token = settings.telegramBotToken.trim();

  if (!token) {
    state.enabled = false;
    state.connected = false;
    state.botUsername = null;
    state.usingProxy = null;
    state.lastError = null;
    return;
  }

  state.enabled = true;
  state.connected = false;
  state.usingProxy = settings.telegramProxyUrl.trim() || null;
  state.lastError = null;

  void (async () => {
    let backoffMs = 3000;
    while (gen === pollGeneration) {
      const currentSettings = loadSettings();
      const activeToken = currentSettings.telegramBotToken.trim();
      if (!activeToken) break;

      let agent: Agent | undefined;
      try {
        agent = createProxyAgent(currentSettings.telegramProxyUrl);
      } catch (err) {
        state.lastError = `Invalid proxy URL: ${(err as Error).message}`;
        await new Promise((r) => setTimeout(r, 10000));
        continue;
      }

      try {
        if (!state.connected) {
          const me = await tgApiRequest<{ username?: string }>(
            activeToken,
            'getMe',
            {},
            agent,
            12000
          );
          if (gen !== pollGeneration) break;
          state.connected = true;
          state.botUsername = me.username || null;
          state.lastError = null;
          backoffMs = 3000;
        }

        const updates = await tgApiRequest<TgUpdate[]>(
          activeToken,
          'getUpdates',
          {
            offset: updateOffset,
            timeout: 25,
            allowed_updates: ['message', 'channel_post']
          },
          agent,
          35000
        );

        if (gen !== pollGeneration) break;

        for (const upd of updates) {
          updateOffset = upd.update_id + 1;
          const msg = upd.message || (upd.channel_post as TgUpdate['message']);
          if (msg) {
            await handleIncomingMessage(activeToken, agent, msg).catch((err) => {
              console.error('[telegram] Failed processing message:', err);
            });
          }
        }
      } catch (err) {
        if (gen !== pollGeneration) break;
        state.connected = false;
        state.lastError = (err as Error).message || 'Network/Proxy unreachable';
        await new Promise((r) => setTimeout(r, backoffMs));
        backoffMs = Math.min(backoffMs * 1.5, 30000);
      }
    }
  })();
}
