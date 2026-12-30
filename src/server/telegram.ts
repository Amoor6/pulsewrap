import fs from 'node:fs';
import path from 'node:path';
import https from 'node:https';
import type { Agent } from 'node:http';
import { DATA_DIR, STAGING_DIR, loadSettings } from './config.js';
import { computeFileHash, indexAudioFile, resolveUniqueFilePath } from './metadata.js';
import { createProxyAgent } from './net.js';
import { isS3Configured } from './s3.js';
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

const TELEGRAM_STATE_PATH = path.join(DATA_DIR, 'telegram-state.json');

function loadUpdateOffset(): number {
  try {
    if (fs.existsSync(TELEGRAM_STATE_PATH)) {
      const raw = JSON.parse(fs.readFileSync(TELEGRAM_STATE_PATH, 'utf8')) as {
        updateOffset?: unknown;
      };
      if (typeof raw.updateOffset === 'number' && Number.isInteger(raw.updateOffset) && raw.updateOffset >= 0) {
        return raw.updateOffset;
      }
    }
  } catch {
    // ignore corrupt state file
  }
  return 0;
}

function saveUpdateOffset(offset: number): void {
  try {
    fs.writeFileSync(TELEGRAM_STATE_PATH, JSON.stringify({ updateOffset: offset }), 'utf8');
  } catch {
    // ignore write errors
  }
}

let pollGeneration = 0;
let updateOffset = loadUpdateOffset();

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
  tmpPath: string,
  agent?: Agent
): Promise<void> {
  return new Promise((resolve, reject) => {
    let settled = false;
    let out: fs.WriteStream | null = null;
    const cleanup = () => {
      try {
        out?.destroy();
      } catch {
        // ignore
      }
      try {
        fs.rmSync(tmpPath, { force: true });
      } catch {
        // ignore
      }
    };
    const fail = (err: unknown) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };
    const succeed = () => {
      if (settled) return;
      settled = true;
      resolve();
    };

    const req = https.get(
      {
        hostname: 'api.telegram.org',
        path: `/file/bot${token}/${remoteFilePath}`,
        agent,
        timeout: 120000
      },
      (res) => {
        if (res.statusCode !== 200) {
          res.resume();
          fail(new Error(`Download HTTP ${res.statusCode}`));
          return;
        }
        out = fs.createWriteStream(tmpPath);
        out.on('finish', () => {
          out?.close(() => succeed());
        });
        out.on('error', fail);
        res.on('error', fail);
        res.on('aborted', () => fail(new Error('File download aborted')));
        res.pipe(out);
      }
    );
    req.on('timeout', () => req.destroy(new Error('File download timeout')));
    req.on('error', fail);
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
  msg: NonNullable<TgUpdate['message']>,
  isChannelPost: boolean
): Promise<void> {
  const settings = loadSettings();
  const senderId = String(msg.from?.id || msg.chat.id);
  const allowedIds = settings.telegramAllowedUserId
    .split(',')
    .map((id) => id.trim())
    .filter(Boolean);

  if (allowedIds.length > 0 && !allowedIds.includes(senderId)) {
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
    if (isChannelPost) return;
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

  const useS3Staging = isS3Configured(settings) && settings.s3DeleteLocalAfterUpload;
  const tgDir = useS3Staging ? STAGING_DIR : path.join(settings.musicDir, 'Telegram');
  fs.mkdirSync(tgDir, { recursive: true });
  let desiredName = sanitizeFilename(baseName) || `Telegram_${media.file_unique_id}${extFromRemote}`;
  if (!path.extname(desiredName)) {
    desiredName += extFromRemote;
  }

  // Hidden temp file so chokidar ignores it while downloading
  const tmpPath = path.join(tgDir, `.tg-${sanitizeFilename(media.file_unique_id)}-${Date.now()}.part`);
  await downloadTelegramFile(token, fileInfo.file_path, tmpPath, agent);

  let trackId: number | null = null;
  let savedLabel = desiredName;
  try {
    const { hash } = computeFileHash(tmpPath);
    const existing = db
      .prepare('SELECT id, file_path, storage_key FROM tracks WHERE file_hash = ? LIMIT 1')
      .get(hash) as { id: number; file_path: string | null; storage_key: string | null } | undefined;

    if (existing && (existing.storage_key || (existing.file_path && fs.existsSync(existing.file_path)))) {
      fs.rmSync(tmpPath, { force: true });
      trackId = existing.id;
      savedLabel = existing.file_path ? path.basename(existing.file_path) : desiredName;
    } else {
      const destPath = resolveUniqueFilePath(tgDir, desiredName);
      fs.renameSync(tmpPath, destPath);
      trackId = await indexAudioFile(destPath, 'telegram', { allowS3Offload: isS3Configured(settings) });
      savedLabel = path.basename(destPath);
    }
  } catch (err) {
    fs.rmSync(tmpPath, { force: true });
    throw err;
  }

  state.downloadedCount++;

  let summary = savedLabel;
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
          saveUpdateOffset(updateOffset);
          const isChannelPost = !upd.message && Boolean(upd.channel_post);
          const msg = upd.message || (upd.channel_post as TgUpdate['message']);
          if (msg) {
            await handleIncomingMessage(activeToken, agent, msg, isChannelPost).catch((err) => {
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
