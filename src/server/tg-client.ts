import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { DATA_DIR, STAGING_DIR, loadSettings } from './config.js';
import { db } from './db.js';
import { computeFileHash, indexAudioFile, resolveUniqueFilePath } from './metadata.js';
import { isS3Configured } from './s3.js';
import { normalizeMtprotoSecret, parseProxyLinks, type ParsedProxy } from './tg-proxy-parser.js';

export const MASKED_API_HASH = '••••••••';
const TG_CONFIG_PATH = path.join(DATA_DIR, 'tg-client-config.json');
const TDLIB_ROOT = path.join(DATA_DIR, 'tdlib');
const TDLIB_DB_DIR = path.join(TDLIB_ROOT, 'db');
const TDLIB_FILES_DIR = path.join(TDLIB_ROOT, 'files');

export interface SavedProxyEntry extends ParsedProxy {
  id: string;
  tdProxyId?: number;
  pingMs: number | null;
  lastError: string | null;
  lastCheckedAt: string | null;
}

export interface TgClientConfig {
  apiId: number;
  apiHash: string;
  bots: string[];
  activeBot: string;
  syncChatId: number | null;
  syncChatTitle: string;
  autoSyncEnabled: boolean;
  proxies: SavedProxyEntry[];
  activeProxyId: string | null;
}

export type TgAuthState =
  | 'unconfigured'
  | 'starting'
  | 'wait_phone'
  | 'wait_qr'
  | 'wait_code'
  | 'wait_password'
  | 'ready'
  | 'error';

export interface TgAudioItem {
  chatId: number;
  messageId: number;
  date: number;
  fileId: number;
  fileUniqueId: string;
  fileName: string;
  title: string;
  performer: string;
  durationSec: number;
  fileSize: number;
  mimeType: string;
  qualityLabel: string;
  qualityRank: number;
  isBestQuality?: boolean;
  inLibrary: boolean;
  trackId: number | null;
}

export interface TgInlineButton {
  text: string;
  dataBase64?: string;
  url?: string;
}

export interface TgMessageView {
  id: number;
  chatId: number;
  date: number;
  isOutgoing: boolean;
  text: string;
  buttons: TgInlineButton[][];
  audio: TgAudioItem | null;
}

export interface TgDownloadJob {
  id: string;
  chatId: number;
  messageId: number;
  fileId: number;
  fileUniqueId: string;
  title: string;
  performer: string;
  fileName: string;
  qualityLabel: string;
  status: 'queued' | 'downloading' | 'indexing' | 'done' | 'error';
  downloadedBytes: number;
  totalBytes: number;
  percent: number;
  trackId: number | null;
  error: string | null;
  updatedAt: string;
}

export interface TgSyncProgress {
  running: boolean;
  chatId: number | null;
  total: number;
  done: number;
  failed: number;
  currentTitle: string | null;
}

export interface TgChatSummary {
  id: number;
  title: string;
  type: 'saved' | 'channel' | 'group' | 'private' | 'bot';
  username?: string;
}

const DEFAULT_CONFIG: TgClientConfig = {
  apiId: 0,
  apiHash: '',
  bots: [],
  activeBot: '',
  syncChatId: null,
  syncChatTitle: '',
  autoSyncEnabled: false,
  proxies: [],
  activeProxyId: null
};

function loadConfig(): TgClientConfig {
  try {
    if (fs.existsSync(TG_CONFIG_PATH)) {
      const raw = JSON.parse(fs.readFileSync(TG_CONFIG_PATH, 'utf8')) as Partial<TgClientConfig>;
      return {
        ...DEFAULT_CONFIG,
        ...raw,
        bots: Array.isArray(raw.bots) ? raw.bots : [],
        proxies: Array.isArray(raw.proxies) ? raw.proxies : []
      };
    }
  } catch (err) {
    console.error('[tg-client] Failed to read config:', err);
  }
  return { ...DEFAULT_CONFIG, bots: [], proxies: [] };
}

function saveConfig(cfg: TgClientConfig): void {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(TG_CONFIG_PATH, JSON.stringify(cfg, null, 2), 'utf8');
}

function normalizeBotUsername(raw: string): string {
  return raw.trim().replace(/^https?:\/\/t\.me\//i, '').replace(/^@+/, '').split(/[/?#]/)[0].trim();
}

function sanitizeFilename(input: string): string {
  return input
    .replace(/[<>:"/\\|?*\x00-\x1F]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 180);
}

// Generic TDLib client handle (typed loosely to cleanly match TDLib 1.8.72 schema)
interface TdClientLike {
  invoke: (req: never) => Promise<unknown>;
  on: (event: string, listener: (...args: unknown[]) => void) => void;
  close: () => Promise<void>;
}

interface TdProxyObj {
  _: 'proxy';
  server: string;
  port: number;
  type:
    | { _: 'proxyTypeMtproto'; secret: string }
    | { _: 'proxyTypeSocks5'; username: string; password: string }
    | { _: 'proxyTypeHttp'; username: string; password: string; http_only: boolean };
}

function toTdProxyObj(p: ParsedProxy): TdProxyObj {
  if (p.kind === 'mtproto') {
    return {
      _: 'proxy',
      server: p.server,
      port: p.port,
      type: { _: 'proxyTypeMtproto', secret: p.secret || '' }
    };
  }
  if (p.kind === 'socks5') {
    return {
      _: 'proxy',
      server: p.server,
      port: p.port,
      type: {
        _: 'proxyTypeSocks5',
        username: p.username || '',
        password: p.password || ''
      }
    };
  }
  return {
    _: 'proxy',
    server: p.server,
    port: p.port,
    type: {
      _: 'proxyTypeHttp',
      username: p.username || '',
      password: p.password || '',
      http_only: false
    }
  };
}

async function tdInvoke<T>(client: TdClientLike, req: Record<string, unknown>): Promise<T> {
  return (await client.invoke(req as never)) as T;
}

// Runtime state
let tdConfigured = false;
let tdClient: TdClientLike | null = null;
let startPromise: Promise<void> | null = null;
let authState: TgAuthState = 'unconfigured';
let connectionState = 'Offline';
let qrLink: string | null = null;
let passwordHint: string | null = null;
let lastError: string | null = null;
let meUser: { id: number; firstName: string; username: string | null } | null = null;

const botChatIdCache = new Map<string, number>();
const messageWaiters = new Map<number, Set<() => void>>();
const downloadJobs = new Map<string, TgDownloadJob>();
const fileWaiters = new Map<
  number,
  {
    jobId: string;
    resolve: (localPath: string) => void;
    reject: (err: Error) => void;
  }
>();
const syncProgress: TgSyncProgress = {
  running: false,
  chatId: null,
  total: 0,
  done: 0,
  failed: 0,
  currentTitle: null
};

function notifyChatWaiters(chatId: number): void {
  const waiters = messageWaiters.get(chatId);
  if (!waiters || !waiters.size) return;
  for (const fn of waiters) fn();
}

function waitForChatActivity(chatId: number, maxWaitMs: number, settleMs: number): Promise<void> {
  return new Promise((resolve) => {
    let settled = false;
    let settleTimer: NodeJS.Timeout | null = null;
    let maxTimer: NodeJS.Timeout | null = null;

    const finish = () => {
      if (settled) return;
      settled = true;
      if (settleTimer) clearTimeout(settleTimer);
      if (maxTimer) clearTimeout(maxTimer);
      const set = messageWaiters.get(chatId);
      if (set) {
        set.delete(onActivity);
        if (!set.size) messageWaiters.delete(chatId);
      }
      resolve();
    };

    const onActivity = () => {
      if (settleTimer) clearTimeout(settleTimer);
      settleTimer = setTimeout(finish, settleMs);
    };

    let set = messageWaiters.get(chatId);
    if (!set) {
      set = new Set();
      messageWaiters.set(chatId, set);
    }
    set.add(onActivity);
    maxTimer = setTimeout(finish, maxWaitMs);
  });
}

function isAudioExtension(name: string): boolean {
  return /\.(mp3|flac|m4a|ogg|opus|aac|wav|webm)$/i.test(name);
}

function estimateQuality(
  fileName: string,
  mimeType: string,
  fileSize: number,
  durationSec: number
): { qualityLabel: string; qualityRank: number } {
  const ext = path.extname(fileName || '').toLowerCase().replace('.', '');
  const lowerMime = (mimeType || '').toLowerCase();

  if (ext === 'flac' || lowerMime.includes('flac')) {
    return { qualityLabel: 'FLAC', qualityRank: 100 };
  }
  if (ext === 'wav' || lowerMime.includes('wav')) {
    return { qualityLabel: 'WAV', qualityRank: 98 };
  }

  let codec = ext ? ext.toUpperCase() : 'AUDIO';
  if (ext === 'm4a' || ext === 'aac' || lowerMime.includes('aac') || lowerMime.includes('mp4')) codec = 'AAC';
  else if (ext === 'ogg' || ext === 'opus' || lowerMime.includes('opus')) codec = 'OPUS';
  else if (ext === 'mp3' || lowerMime.includes('mpeg')) codec = 'MP3';

  if (durationSec > 5 && fileSize > 0) {
    const rawKbps = Math.round((fileSize * 8) / (durationSec * 1000));
    const standards = [64, 96, 128, 160, 192, 256, 320];
    const snapped = standards.find((s) => Math.abs(s - rawKbps) <= 18) ?? Math.min(320, rawKbps);
    const rankBase = codec === 'OPUS' || codec === 'AAC' ? 12 : 0;
    return {
      qualityLabel: `${codec} ~${snapped}k`,
      qualityRank: Math.min(95, Math.round(snapped / 4) + rankBase)
    };
  }

  return { qualityLabel: codec, qualityRank: 30 };
}

function lookupImportedTrack(fileUniqueId: string): { inLibrary: boolean; trackId: number | null } {
  if (!fileUniqueId) return { inLibrary: false, trackId: null };
  const row = db
    .prepare(`
      SELECT tif.track_id, t.file_path, t.storage_key
      FROM telegram_imported_files tif
      LEFT JOIN tracks t ON t.id = tif.track_id
      WHERE tif.file_unique_id = ?
      LIMIT 1
    `)
    .get(fileUniqueId) as { track_id: number | null; file_path: string | null; storage_key: string | null } | undefined;

  if (!row) return { inLibrary: false, trackId: null };
  if (row.track_id && (row.storage_key || (row.file_path && fs.existsSync(row.file_path)))) {
    return { inLibrary: true, trackId: row.track_id };
  }
  return { inLibrary: false, trackId: row.track_id };
}

interface RawTdMessage {
  id: number;
  chat_id: number;
  date: number;
  is_outgoing?: boolean;
  content?: Record<string, unknown>;
  reply_markup?: Record<string, unknown>;
}

function extractMessageText(content?: Record<string, unknown>): string {
  if (!content) return '';
  const type = content._;
  if (type === 'messageText') {
    const t = content.text as { text?: string } | undefined;
    return t?.text || '';
  }
  const caption = content.caption as { text?: string } | undefined;
  return caption?.text || '';
}

function extractInlineButtons(markup?: Record<string, unknown>): TgInlineButton[][] {
  if (!markup || markup._ !== 'replyMarkupInlineKeyboard') return [];
  const rows = markup.rows as Array<Array<Record<string, unknown>>> | undefined;
  if (!Array.isArray(rows)) return [];
  return rows.map((row) =>
    row
      .map((btn) => {
        const text = typeof btn.text === 'string' ? btn.text : '';
        const btype = btn.type as Record<string, unknown> | undefined;
        if (!text || !btype) return null;
        if (btype._ === 'inlineKeyboardButtonTypeCallback' && typeof btype.data === 'string') {
          return { text, dataBase64: btype.data } as TgInlineButton;
        }
        if (btype._ === 'inlineKeyboardButtonTypeUrl' && typeof btype.url === 'string') {
          return { text, url: btype.url } as TgInlineButton;
        }
        return null;
      })
      .filter((b): b is TgInlineButton => Boolean(b))
  ).filter((r) => r.length > 0);
}

function extractAudioFromMessage(msg: RawTdMessage): TgAudioItem | null {
  const content = msg.content;
  if (!content) return null;
  const type = content._;

  if (type === 'messageAudio') {
    const audio = content.audio as Record<string, unknown> | undefined;
    if (!audio) return null;
    const fileObj = audio.audio as { id?: number; size?: number; expected_size?: number; remote?: { unique_id?: string } } | undefined;
    if (!fileObj?.id) return null;
    const fileUniqueId = fileObj.remote?.unique_id || '';
    const fileName = typeof audio.file_name === 'string' ? audio.file_name : '';
    const mimeType = typeof audio.mime_type === 'string' ? audio.mime_type : 'audio/mpeg';
    const title = typeof audio.title === 'string' && audio.title.trim()
      ? audio.title.trim()
      : path.basename(fileName || 'Unknown Track', path.extname(fileName || ''));
    const performer = typeof audio.performer === 'string' ? audio.performer.trim() : '';
    const durationSec = typeof audio.duration === 'number' ? audio.duration : 0;
    const fileSize = fileObj.size || fileObj.expected_size || 0;
    const { qualityLabel, qualityRank } = estimateQuality(fileName || '.mp3', mimeType, fileSize, durationSec);
    const lib = lookupImportedTrack(fileUniqueId);

    return {
      chatId: msg.chat_id,
      messageId: msg.id,
      date: msg.date,
      fileId: fileObj.id,
      fileUniqueId,
      fileName: fileName || `${performer ? `${performer} - ` : ''}${title}.mp3`,
      title,
      performer: performer || 'Unknown Artist',
      durationSec,
      fileSize,
      mimeType,
      qualityLabel,
      qualityRank,
      inLibrary: lib.inLibrary,
      trackId: lib.trackId
    };
  }

  if (type === 'messageDocument') {
    const doc = content.document as Record<string, unknown> | undefined;
    if (!doc) return null;
    const fileName = typeof doc.file_name === 'string' ? doc.file_name : '';
    const mimeType = typeof doc.mime_type === 'string' ? doc.mime_type : '';
    if (!mimeType.startsWith('audio/') && !isAudioExtension(fileName)) return null;
    const fileObj = doc.document as { id?: number; size?: number; expected_size?: number; remote?: { unique_id?: string } } | undefined;
    if (!fileObj?.id) return null;
    const fileUniqueId = fileObj.remote?.unique_id || '';
    const fileSize = fileObj.size || fileObj.expected_size || 0;
    const stem = path.basename(fileName || 'Telegram Audio', path.extname(fileName || ''));
    const parts = stem.split(/\s+[-–—]\s+/);
    const performer = parts.length >= 2 ? parts[0].trim() : 'Unknown Artist';
    const title = parts.length >= 2 ? parts.slice(1).join(' - ').trim() : stem;
    const { qualityLabel, qualityRank } = estimateQuality(fileName, mimeType, fileSize, 0);
    const lib = lookupImportedTrack(fileUniqueId);

    return {
      chatId: msg.chat_id,
      messageId: msg.id,
      date: msg.date,
      fileId: fileObj.id,
      fileUniqueId,
      fileName: fileName || `${stem}.mp3`,
      title,
      performer,
      durationSec: 0,
      fileSize,
      mimeType,
      qualityLabel,
      qualityRank,
      inLibrary: lib.inLibrary,
      trackId: lib.trackId
    };
  }

  return null;
}

function serializeMessage(msg: RawTdMessage): TgMessageView {
  return {
    id: msg.id,
    chatId: msg.chat_id,
    date: msg.date,
    isOutgoing: Boolean(msg.is_outgoing),
    text: extractMessageText(msg.content),
    buttons: extractInlineButtons(msg.reply_markup),
    audio: extractAudioFromMessage(msg)
  };
}

function markBestQuality(messages: TgMessageView[]): TgMessageView[] {
  const incomingAudio = messages.filter((m) => !m.isOutgoing && m.audio);
  if (incomingAudio.length < 2) return messages;
  const maxRank = Math.max(...incomingAudio.map((m) => m.audio!.qualityRank));
  let marked = false;
  return messages.map((m) => {
    if (!marked && !m.isOutgoing && m.audio && m.audio.qualityRank === maxRank) {
      marked = true;
      return { ...m, audio: { ...m.audio, isBestQuality: true } };
    }
    return m;
  });
}

function recordImportedFile(fileUniqueId: string, trackId: number | null, fileName: string): void {
  if (!fileUniqueId) return;
  db.prepare(`
    INSERT INTO telegram_imported_files (file_unique_id, track_id, file_name, imported_at)
    VALUES (?, ?, ?, CURRENT_TIMESTAMP)
    ON CONFLICT(file_unique_id) DO UPDATE SET
      track_id = COALESCE(excluded.track_id, telegram_imported_files.track_id),
      file_name = COALESCE(excluded.file_name, telegram_imported_files.file_name),
      imported_at = CURRENT_TIMESTAMP
  `).run(fileUniqueId, trackId, fileName);
}

function pruneDownloadJobs(): void {
  if (downloadJobs.size <= 40) return;
  const doneJobs = Array.from(downloadJobs.values())
    .filter((j) => j.status === 'done' || j.status === 'error')
    .sort((a, b) => a.updatedAt.localeCompare(b.updatedAt));
  while (downloadJobs.size > 40 && doneJobs.length > 0) {
    const oldest = doneJobs.shift()!;
    downloadJobs.delete(oldest.id);
  }
}

function handleTdUpdate(upd: Record<string, unknown>): void {
  const type = upd._;

  if (type === 'updateAuthorizationState') {
    const stateObj = upd.authorization_state as Record<string, unknown> | undefined;
    const sType = stateObj?._;
    if (sType === 'authorizationStateWaitPhoneNumber') {
      authState = 'wait_phone';
      qrLink = null;
      passwordHint = null;
    } else if (sType === 'authorizationStateWaitOtherDeviceConfirmation') {
      authState = 'wait_qr';
      qrLink = typeof stateObj?.link === 'string' ? stateObj.link : null;
    } else if (sType === 'authorizationStateWaitCode') {
      authState = 'wait_code';
      qrLink = null;
    } else if (sType === 'authorizationStateWaitPassword') {
      authState = 'wait_password';
      passwordHint = typeof stateObj?.password_hint === 'string' ? stateObj.password_hint : null;
    } else if (sType === 'authorizationStateReady') {
      authState = 'ready';
      qrLink = null;
      passwordHint = null;
      lastError = null;
      void refreshMe();
    } else if (sType === 'authorizationStateClosed') {
      authState = loadConfig().apiId > 0 && loadConfig().apiHash ? 'starting' : 'unconfigured';
      meUser = null;
    }
    return;
  }

  if (type === 'updateConnectionState') {
    const stateObj = upd.state as Record<string, unknown> | undefined;
    const raw = typeof stateObj?._ === 'string' ? stateObj._ : '';
    connectionState = raw.replace(/^connectionState/, '') || 'Offline';
    return;
  }

  if (type === 'updateFile') {
    const file = upd.file as {
      id?: number;
      size?: number;
      expected_size?: number;
      local?: {
        path?: string;
        downloaded_size?: number;
        is_downloading_completed?: boolean;
      };
    } | undefined;
    if (!file?.id) return;
    const waiter = fileWaiters.get(file.id);
    if (!waiter) return;

    const job = downloadJobs.get(waiter.jobId);
    const total = file.size || file.expected_size || job?.totalBytes || 0;
    const downloaded = file.local?.downloaded_size || 0;
    if (job) {
      job.downloadedBytes = downloaded;
      if (total > 0) job.totalBytes = total;
      job.percent = total > 0 ? Math.min(100, Math.round((downloaded / total) * 100)) : 0;
      job.updatedAt = new Date().toISOString();
    }

    if (file.local?.is_downloading_completed && file.local.path) {
      fileWaiters.delete(file.id);
      waiter.resolve(file.local.path);
    }
    return;
  }

  if (type === 'updateNewMessage') {
    const msg = upd.message as RawTdMessage | undefined;
    if (!msg) return;
    notifyChatWaiters(msg.chat_id);

    // Background Auto-Sync for Saved Messages / selected music channel
    const cfg = loadConfig();
    if (cfg.autoSyncEnabled && cfg.syncChatId && msg.chat_id === cfg.syncChatId && !msg.is_outgoing) {
      const audio = extractAudioFromMessage(msg);
      if (audio && !audio.inLibrary) {
        void queueMessageDownload(msg.chat_id, msg.id).catch(() => {});
      }
    } else if (cfg.autoSyncEnabled && cfg.syncChatId && msg.chat_id === cfg.syncChatId && meUser && msg.chat_id === meUser.id) {
      // Saved Messages messages always have is_outgoing = true
      const audio = extractAudioFromMessage(msg);
      if (audio && !audio.inLibrary) {
        void queueMessageDownload(msg.chat_id, msg.id).catch(() => {});
      }
    }
    return;
  }

  if (type === 'updateMessageContent' || type === 'updateMessageEdited' || type === 'updateMessageReplyMarkup') {
    const chatId = upd.chat_id as number | undefined;
    if (typeof chatId === 'number') {
      notifyChatWaiters(chatId);
    }
  }
}

async function refreshMe(): Promise<void> {
  if (!tdClient) return;
  try {
    const me = await tdInvoke<{ id: number; first_name?: string; usernames?: { editable_username?: string } }>(
      tdClient,
      { _: 'getMe' }
    );
    meUser = {
      id: me.id,
      firstName: me.first_name || 'Telegram User',
      username: me.usernames?.editable_username || null
    };
  } catch {
    // ignore
  }
}

async function syncProxiesToTdlib(): Promise<void> {
  if (!tdClient) return;
  const cfg = loadConfig();
  if (!cfg.proxies.length) return;

  try {
    const existing = await tdInvoke<{
      proxies?: Array<{
        id: number;
        is_enabled: boolean;
        proxy: {
          server: string;
          port: number;
          type?: { _?: string; secret?: string; username?: string };
        };
      }>;
    }>(tdClient, { _: 'getProxies' });

    const existingList = existing.proxies || [];
    let changed = false;

    const matchExisting = (p: SavedProxyEntry) => {
      if (p.tdProxyId) {
        const byId = existingList.find((e) => e.id === p.tdProxyId);
        if (byId) return byId;
      }
      const expectedType =
        p.kind === 'mtproto'
          ? 'proxyTypeMtproto'
          : p.kind === 'socks5'
            ? 'proxyTypeSocks5'
            : 'proxyTypeHttp';
      return existingList.find((e) => {
        if (e.proxy.server.toLowerCase() !== p.server.toLowerCase() || e.proxy.port !== p.port) {
          return false;
        }
        if (e.proxy.type?._ !== expectedType) return false;
        if (p.kind === 'mtproto') {
          const remoteSecret = normalizeMtprotoSecret(e.proxy.type?.secret || '');
          const localSecret = normalizeMtprotoSecret(p.secret || '');
          return Boolean(remoteSecret && localSecret && remoteSecret === localSecret);
        }
        return (e.proxy.type?.username || '') === (p.username || '');
      });
    };

    for (const p of cfg.proxies) {
      const hit = matchExisting(p);
      if (hit) {
        if (p.tdProxyId !== hit.id) {
          p.tdProxyId = hit.id;
          changed = true;
        }
      } else {
        try {
          const added = await tdInvoke<{ id: number }>(tdClient, {
            _: 'addProxy',
            proxy: toTdProxyObj(p),
            enable: false
          });
          p.tdProxyId = added.id;
          changed = true;
        } catch (err) {
          p.lastError = (err as Error).message || 'Invalid proxy';
          changed = true;
        }
      }
    }

    if (!cfg.activeProxyId && cfg.proxies[0]?.tdProxyId) {
      cfg.activeProxyId = cfg.proxies[0].id;
      changed = true;
    }

    const active = cfg.proxies.find((p) => p.id === cfg.activeProxyId);
    if (active?.tdProxyId) {
      const tdEntry = existingList.find((e) => e.id === active.tdProxyId);
      if (!tdEntry?.is_enabled) {
        await tdInvoke(tdClient, { _: 'enableProxy', proxy_id: active.tdProxyId }).catch(() => {});
      }
    }

    if (changed) saveConfig(cfg);
  } catch (err) {
    console.warn('[tg-client] Failed syncing proxies to TDLib:', err);
  }
}

export async function ensureClientStarted(): Promise<void> {
  const cfg = loadConfig();
  if (!cfg.apiId || !cfg.apiHash) {
    authState = 'unconfigured';
    return;
  }
  if (tdClient) return;
  if (startPromise) return startPromise;

  startPromise = (async () => {
    try {
      authState = 'starting';
      lastError = null;
      fs.mkdirSync(TDLIB_DB_DIR, { recursive: true });
      fs.mkdirSync(TDLIB_FILES_DIR, { recursive: true });

      const tdl = await import('tdl');
      const { getTdjson } = await import('prebuilt-tdlib');

      if (!tdConfigured) {
        tdl.configure({ tdjson: getTdjson(), verbosityLevel: 0 });
        tdConfigured = true;
      }

      const client = tdl.createClient({
        apiId: cfg.apiId,
        apiHash: cfg.apiHash,
        databaseDirectory: TDLIB_DB_DIR,
        filesDirectory: TDLIB_FILES_DIR,
        skipOldUpdates: true
      }) as unknown as TdClientLike;

      tdClient = client;

      client.on('update', (upd) => {
        if (upd && typeof upd === 'object') {
          handleTdUpdate(upd as Record<string, unknown>);
        }
      });

      client.on('error', (err) => {
        const msg = err instanceof Error ? err.message : String(err);
        lastError = msg;
        console.error('[tg-client] TDLib error:', msg);
      });

      // Push saved MTProto/SOCKS proxies into TDLib immediately so login works over proxy!
      await syncProxiesToTdlib();
    } catch (err) {
      authState = 'error';
      lastError = (err as Error).message || 'Failed starting TDLib';
      tdClient = null;
      throw err;
    } finally {
      startPromise = null;
    }
  })();

  return startPromise;
}

export async function initTgClientIfConfigured(): Promise<void> {
  const cfg = loadConfig();
  if (cfg.apiId > 0 && cfg.apiHash) {
    try {
      await ensureClientStarted();
    } catch (err) {
      console.error('[tg-client] Auto-start failed:', err);
    }
  }
}

export function getTgClientStatus() {
  const cfg = loadConfig();
  const configured = cfg.apiId > 0 && Boolean(cfg.apiHash);
  const downloads = Array.from(downloadJobs.values())
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    .slice(0, 20);

  return {
    configured,
    authState: configured ? authState : 'unconfigured',
    connectionState,
    qrLink,
    passwordHint,
    lastError,
    me: meUser,
    config: {
      apiId: cfg.apiId,
      apiHash: cfg.apiHash ? MASKED_API_HASH : '',
      apiHashSet: Boolean(cfg.apiHash),
      bots: cfg.bots,
      activeBot: cfg.activeBot,
      syncChatId: cfg.syncChatId,
      syncChatTitle: cfg.syncChatTitle,
      autoSyncEnabled: cfg.autoSyncEnabled,
      proxies: cfg.proxies,
      activeProxyId: cfg.activeProxyId
    },
    downloads,
    syncProgress: { ...syncProgress }
  };
}

export async function updateTgClientConfig(patch: Partial<TgClientConfig>): Promise<ReturnType<typeof getTgClientStatus>> {
  const cfg = loadConfig();
  const prevApiId = cfg.apiId;
  const prevApiHash = cfg.apiHash;

  if (patch.apiId !== undefined) {
    const n = Number(patch.apiId);
    if (!Number.isInteger(n) || n < 0) {
      throw new Error('API ID must be a positive integer from my.telegram.org.');
    }
    cfg.apiId = n;
  }
  if (patch.apiHash !== undefined && patch.apiHash !== MASKED_API_HASH) {
    cfg.apiHash = patch.apiHash.trim();
  }
  if (Array.isArray(patch.bots)) {
    cfg.bots = Array.from(new Set(patch.bots.map(normalizeBotUsername).filter(Boolean)));
  }
  if (patch.activeBot !== undefined) {
    const norm = normalizeBotUsername(patch.activeBot);
    cfg.activeBot = norm;
    if (norm && !cfg.bots.includes(norm)) {
      cfg.bots.push(norm);
    }
  }
  if (patch.syncChatId !== undefined) {
    cfg.syncChatId = patch.syncChatId === null ? null : Number(patch.syncChatId);
  }
  if (patch.syncChatTitle !== undefined) {
    cfg.syncChatTitle = String(patch.syncChatTitle || '');
  }
  if (patch.autoSyncEnabled !== undefined) {
    cfg.autoSyncEnabled = Boolean(patch.autoSyncEnabled);
  }

  saveConfig(cfg);

  const credsChanged = cfg.apiId !== prevApiId || cfg.apiHash !== prevApiHash;
  if (cfg.apiId > 0 && cfg.apiHash && (!tdClient || credsChanged)) {
    if (tdClient && credsChanged) {
      await tdClient.close().catch(() => {});
      tdClient = null;
    }
    await ensureClientStarted();
  }

  return getTgClientStatus();
}

export async function importProxies(
  text: string,
  opts: { replace?: boolean; activate?: boolean } = {}
): Promise<{
  added: number;
  total: number;
  activeProxyId: string | null;
  proxies: SavedProxyEntry[];
}> {
  const parsed = parseProxyLinks(text);
  if (!parsed.length) {
    throw new Error('No valid tg://proxy, t.me/proxy, or socks5:// links found.');
  }

  const cfg = loadConfig();
  const shouldReplace = Boolean(opts.replace);
  const shouldActivate = opts.activate !== false;
  let added = 0;
  let firstMatchedId: string | null = null;

  if (shouldReplace) {
    if (tdClient) {
      for (const old of cfg.proxies) {
        if (old.tdProxyId) {
          await tdInvoke(tdClient, { _: 'removeProxy', proxy_id: old.tdProxyId }).catch(() => {});
        }
      }
    }
    cfg.proxies = parsed.map((p) => ({
      ...p,
      id: crypto.randomUUID().slice(0, 8),
      pingMs: null,
      lastError: null,
      lastCheckedAt: null
    }));
    added = cfg.proxies.length;
    cfg.activeProxyId = cfg.proxies[0]?.id || null;
  } else {
    for (const p of parsed) {
      const existing = cfg.proxies.find(
        (e) =>
          e.kind === p.kind &&
          e.server.toLowerCase() === p.server.toLowerCase() &&
          e.port === p.port &&
          (e.secret || '') === (p.secret || '') &&
          (e.username || '') === (p.username || '')
      );
      if (existing) {
        if (!firstMatchedId) firstMatchedId = existing.id;
        continue;
      }
      const created: SavedProxyEntry = {
        ...p,
        id: crypto.randomUUID().slice(0, 8),
        pingMs: null,
        lastError: null,
        lastCheckedAt: null
      };
      cfg.proxies.push(created);
      if (!firstMatchedId) firstMatchedId = created.id;
      added++;
    }

    if (shouldActivate && firstMatchedId) {
      cfg.activeProxyId = firstMatchedId;
    } else if (!cfg.activeProxyId && cfg.proxies.length > 0) {
      cfg.activeProxyId = cfg.proxies[0].id;
    }
  }

  saveConfig(cfg);
  if (tdClient) {
    await syncProxiesToTdlib();
  }

  const updated = loadConfig();
  return {
    added,
    total: updated.proxies.length,
    activeProxyId: updated.activeProxyId,
    proxies: updated.proxies
  };
}

export async function updateProxy(
  id: string,
  text: string,
  activate = true
): Promise<ReturnType<typeof getTgClientStatus>> {
  const parsed = parseProxyLinks(text);
  if (!parsed.length) {
    throw new Error('Paste a valid tg://proxy, t.me/proxy, or socks5:// link.');
  }
  const next = parsed[0];
  const cfg = loadConfig();
  const target = cfg.proxies.find((p) => p.id === id);
  if (!target) {
    throw new Error('Proxy not found.');
  }

  if (tdClient && target.tdProxyId) {
    await tdInvoke(tdClient, { _: 'removeProxy', proxy_id: target.tdProxyId }).catch(() => {});
  }

  target.rawLink = next.rawLink;
  target.kind = next.kind;
  target.server = next.server;
  target.port = next.port;
  target.secret = next.secret;
  target.username = next.username;
  target.password = next.password;
  target.label = next.label;
  target.tdProxyId = undefined;
  target.pingMs = null;
  target.lastError = null;
  target.lastCheckedAt = null;

  if (activate) {
    cfg.activeProxyId = target.id;
  }

  saveConfig(cfg);
  if (tdClient) {
    await syncProxiesToTdlib();
  }

  return getTgClientStatus();
}

export async function clearDeadProxies(): Promise<{
  removed: number;
  activeProxyId: string | null;
  proxies: SavedProxyEntry[];
}> {
  const cfg = loadConfig();
  const dead = cfg.proxies.filter((p) => Boolean(p.lastError));
  if (!dead.length) {
    return { removed: 0, activeProxyId: cfg.activeProxyId, proxies: cfg.proxies };
  }

  if (tdClient) {
    for (const p of dead) {
      if (p.tdProxyId) {
        await tdInvoke(tdClient, { _: 'removeProxy', proxy_id: p.tdProxyId }).catch(() => {});
      }
    }
  }

  const deadIds = new Set(dead.map((p) => p.id));
  cfg.proxies = cfg.proxies.filter((p) => !deadIds.has(p.id));
  if (cfg.activeProxyId && deadIds.has(cfg.activeProxyId)) {
    cfg.activeProxyId = cfg.proxies[0]?.id || null;
  }

  saveConfig(cfg);
  if (tdClient && cfg.activeProxyId) {
    await syncProxiesToTdlib();
  }

  const updated = loadConfig();
  return {
    removed: dead.length,
    activeProxyId: updated.activeProxyId,
    proxies: updated.proxies
  };
}

export async function pingAllProxies(autoSelectFastest = false): Promise<{
  proxies: SavedProxyEntry[];
  activeProxyId: string | null;
}> {
  if (!tdClient) {
    const cfg = loadConfig();
    if (cfg.apiId > 0 && cfg.apiHash) {
      await ensureClientStarted();
    } else {
      throw new Error('Add your Telegram API ID & API Hash first so TDLib can test MTProto proxies.');
    }
  }

  const cfg = loadConfig();
  const client = tdClient!;
  let idx = 0;

  const pingOne = async (p: SavedProxyEntry) => {
    try {
      const res = await Promise.race([
        tdInvoke<{ seconds?: number }>(client, {
          _: 'pingProxy',
          proxy: toTdProxyObj(p)
        }),
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error('Timeout')), 7000))
      ]);
      p.pingMs = typeof res.seconds === 'number' ? Math.max(1, Math.round(res.seconds * 1000)) : null;
      p.lastError = null;
    } catch (err) {
      p.pingMs = null;
      p.lastError = (err as Error).message || 'Unreachable';
    }
    p.lastCheckedAt = new Date().toISOString();
  };

  const workers = Array.from({ length: Math.min(4, cfg.proxies.length) }, async () => {
    while (idx < cfg.proxies.length) {
      const entry = cfg.proxies[idx++];
      await pingOne(entry);
    }
  });
  await Promise.all(workers);

  if (autoSelectFastest) {
    const reachable = cfg.proxies
      .filter((p) => typeof p.pingMs === 'number')
      .sort((a, b) => (a.pingMs ?? 999999) - (b.pingMs ?? 999999));
    if (reachable[0]) {
      cfg.activeProxyId = reachable[0].id;
    }
  }

  saveConfig(cfg);
  await syncProxiesToTdlib();

  const updated = loadConfig();
  return { proxies: updated.proxies, activeProxyId: updated.activeProxyId };
}

export async function activateProxy(id: string): Promise<void> {
  const cfg = loadConfig();
  const target = cfg.proxies.find((p) => p.id === id);
  if (!target) throw new Error('Proxy not found');
  cfg.activeProxyId = target.id;
  saveConfig(cfg);
  if (tdClient) {
    await syncProxiesToTdlib();
  }
}

export async function deleteProxy(id: string): Promise<void> {
  const cfg = loadConfig();
  const target = cfg.proxies.find((p) => p.id === id);
  if (!target) return;
  if (tdClient && target.tdProxyId) {
    await tdInvoke(tdClient, { _: 'removeProxy', proxy_id: target.tdProxyId }).catch(() => {});
  }
  cfg.proxies = cfg.proxies.filter((p) => p.id !== id);
  if (cfg.activeProxyId === id) {
    cfg.activeProxyId = cfg.proxies[0]?.id || null;
  }
  saveConfig(cfg);
  if (tdClient && cfg.activeProxyId) {
    await syncProxiesToTdlib();
  }
}

// Auth actions
export async function requestQrLogin(): Promise<void> {
  await ensureClientStarted();
  if (!tdClient) throw new Error('Telegram client not started.');
  await tdInvoke(tdClient, { _: 'requestQrCodeAuthentication', other_user_ids: [] });
}

export async function submitPhone(phoneNumber: string): Promise<void> {
  await ensureClientStarted();
  if (!tdClient) throw new Error('Telegram client not started.');
  await tdInvoke(tdClient, { _: 'setAuthenticationPhoneNumber', phone_number: phoneNumber.trim() });
}

export async function submitCode(code: string): Promise<void> {
  if (!tdClient) throw new Error('Telegram client not started.');
  await tdInvoke(tdClient, { _: 'checkAuthenticationCode', code: code.trim() });
}

export async function submitPassword(password: string): Promise<void> {
  if (!tdClient) throw new Error('Telegram client not started.');
  await tdInvoke(tdClient, { _: 'checkAuthenticationPassword', password });
}

export async function logoutTgClient(): Promise<void> {
  if (tdClient) {
    try {
      await tdInvoke(tdClient, { _: 'logOut' });
    } catch {
      // ignore
    }
    try {
      await tdClient.close();
    } catch {
      // ignore
    }
    tdClient = null;
  }
  meUser = null;
  qrLink = null;
  passwordHint = null;
  lastError = null;
  botChatIdCache.clear();
  fs.rmSync(TDLIB_ROOT, { recursive: true, force: true });
  const cfg = loadConfig();
  cfg.proxies = cfg.proxies.map((p) => ({ ...p, tdProxyId: undefined }));
  saveConfig(cfg);
  authState = cfg.apiId > 0 && cfg.apiHash ? 'starting' : 'unconfigured';
}

function requireReadyClient(): TdClientLike {
  if (!tdClient || authState !== 'ready') {
    throw new Error('Log in to your Telegram account first.');
  }
  return tdClient;
}

async function resolveBotChatId(botUsername: string): Promise<number> {
  const client = requireReadyClient();
  const norm = normalizeBotUsername(botUsername);
  if (!norm) throw new Error('Enter a valid bot username (e.g. @DeezerMusicBot).');
  const cached = botChatIdCache.get(norm.toLowerCase());
  if (cached) return cached;

  const chat = await tdInvoke<{ id: number }>(client, {
    _: 'searchPublicChat',
    username: norm
  });
  botChatIdCache.set(norm.toLowerCase(), chat.id);
  await tdInvoke(client, { _: 'openChat', chat_id: chat.id }).catch(() => {});
  return chat.id;
}

export async function getBotMessages(botUsername: string, limit = 25): Promise<{
  chatId: number;
  botUsername: string;
  messages: TgMessageView[];
}> {
  const client = requireReadyClient();
  const norm = normalizeBotUsername(botUsername);
  const chatId = await resolveBotChatId(norm);

  const hist = await tdInvoke<{ messages?: RawTdMessage[] }>(client, {
    _: 'getChatHistory',
    chat_id: chatId,
    from_message_id: 0,
    offset: 0,
    limit,
    only_local: false
  });

  const serialized = (hist.messages || []).map(serializeMessage);
  return {
    chatId,
    botUsername: norm,
    messages: markBestQuality(serialized)
  };
}

export async function searchBot(botUsername: string, query: string): Promise<{
  chatId: number;
  botUsername: string;
  messages: TgMessageView[];
}> {
  const client = requireReadyClient();
  const norm = normalizeBotUsername(botUsername);
  const trimmed = query.trim();
  if (!trimmed) throw new Error('Enter a song name or artist to search.');

  // Persist bot in quick-switch list
  const cfg = loadConfig();
  if (!cfg.bots.some((b) => b.toLowerCase() === norm.toLowerCase())) {
    cfg.bots.push(norm);
  }
  cfg.activeBot = norm;
  saveConfig(cfg);

  const chatId = await resolveBotChatId(norm);
  const waitPromise = waitForChatActivity(chatId, 6000, 1300);

  await tdInvoke(client, {
    _: 'sendMessage',
    chat_id: chatId,
    input_message_content: {
      _: 'inputMessageText',
      text: {
        _: 'formattedText',
        text: trimmed,
        entities: []
      }
    }
  });

  await waitPromise;
  return getBotMessages(norm, 25);
}

export async function clickBotButton(
  chatId: number,
  messageId: number,
  dataBase64: string
): Promise<{
  alertText: string | null;
  messages: TgMessageView[];
}> {
  const client = requireReadyClient();
  const waitPromise = waitForChatActivity(chatId, 3500, 1400);

  let alertText: string | null = null;
  try {
    const answer = await tdInvoke<{ text?: string }>(client, {
      _: 'getCallbackQueryAnswer',
      chat_id: chatId,
      message_id: messageId,
      payload: {
        _: 'callbackQueryPayloadData',
        data: dataBase64
      }
    });
    alertText = answer.text?.trim() || null;
  } catch (err) {
    // Some bots answer slowly or return 502 while still sending the audio message
    alertText = (err as Error).message || null;
  }

  await waitPromise;
  const hist = await tdInvoke<{ messages?: RawTdMessage[] }>(client, {
    _: 'getChatHistory',
    chat_id: chatId,
    from_message_id: 0,
    offset: 0,
    limit: 25,
    only_local: false
  });
  return {
    alertText,
    messages: markBestQuality((hist.messages || []).map(serializeMessage))
  };
}

function waitForFileDownload(fileId: number, jobId: string, timeoutMs = 10 * 60_000): Promise<string> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      fileWaiters.delete(fileId);
      reject(new Error('Download timed out'));
    }, timeoutMs);

    fileWaiters.set(fileId, {
      jobId,
      resolve: (localPath) => {
        clearTimeout(timer);
        resolve(localPath);
      },
      reject: (err) => {
        clearTimeout(timer);
        reject(err);
      }
    });
  });
}

export async function queueMessageDownload(chatId: number, messageId: number): Promise<TgDownloadJob> {
  const client = requireReadyClient();
  const msg = await tdInvoke<RawTdMessage>(client, {
    _: 'getMessage',
    chat_id: chatId,
    message_id: messageId
  });
  const audio = extractAudioFromMessage(msg);
  if (!audio) {
    throw new Error('Selected message does not contain an audio file.');
  }

  const jobId = `${chatId}:${messageId}`;
  const existing = downloadJobs.get(jobId);
  if (existing && (existing.status === 'queued' || existing.status === 'downloading' || existing.status === 'indexing')) {
    return existing;
  }

  const job: TgDownloadJob = {
    id: jobId,
    chatId,
    messageId,
    fileId: audio.fileId,
    fileUniqueId: audio.fileUniqueId,
    title: audio.title,
    performer: audio.performer,
    fileName: audio.fileName,
    qualityLabel: audio.qualityLabel,
    status: 'downloading',
    downloadedBytes: 0,
    totalBytes: audio.fileSize,
    percent: 0,
    trackId: audio.trackId,
    error: null,
    updatedAt: new Date().toISOString()
  };
  downloadJobs.set(jobId, job);
  pruneDownloadJobs();

  void (async () => {
    try {
      // Check if TDLib already has this file downloaded locally
      const initialFile = await tdInvoke<{
        local?: { path?: string; is_downloading_completed?: boolean };
      }>(client, {
        _: 'downloadFile',
        file_id: audio.fileId,
        priority: 32,
        offset: 0,
        limit: 0,
        synchronous: false
      });

      const localPath =
        initialFile.local?.is_downloading_completed && initialFile.local.path
          ? initialFile.local.path
          : await waitForFileDownload(audio.fileId, jobId);

      job.status = 'indexing';
      job.percent = 100;
      job.updatedAt = new Date().toISOString();

      const settings = loadSettings();
      const useS3Staging = isS3Configured(settings) && settings.s3DeleteLocalAfterUpload;
      const tgDir = useS3Staging ? STAGING_DIR : path.join(settings.musicDir, 'Telegram');
      fs.mkdirSync(tgDir, { recursive: true });

      const { hash } = computeFileHash(localPath);
      const dup = db
        .prepare('SELECT id, file_path, storage_key FROM tracks WHERE file_hash = ? LIMIT 1')
        .get(hash) as { id: number; file_path: string | null; storage_key: string | null } | undefined;

      let trackId: number | null = null;
      if (dup && (dup.storage_key || (dup.file_path && fs.existsSync(dup.file_path)))) {
        trackId = dup.id;
        recordImportedFile(audio.fileUniqueId, trackId, dup.file_path ? path.basename(dup.file_path) : (audio.fileName || audio.title));
      } else {
        const ext = path.extname(audio.fileName || localPath) || '.mp3';
        const baseName =
          audio.performer && audio.performer !== 'Unknown Artist' && audio.title
            ? `${audio.performer} - ${audio.title}${ext}`
            : audio.fileName || `${audio.title}${ext}`;
        let desiredName = sanitizeFilename(baseName) || `Telegram_${audio.fileUniqueId}${ext}`;
        if (!path.extname(desiredName)) desiredName += ext;

        const destPath = resolveUniqueFilePath(tgDir, desiredName);
        const tmpPath = path.join(tgDir, `.td-${sanitizeFilename(audio.fileUniqueId || String(audio.fileId))}-${Date.now()}.part`);
        try {
          fs.copyFileSync(localPath, tmpPath);
          fs.renameSync(tmpPath, destPath);
          trackId = await indexAudioFile(destPath, 'telegram', { allowS3Offload: isS3Configured(settings) });
          recordImportedFile(audio.fileUniqueId, trackId, path.basename(destPath));
        } catch (err) {
          fs.rmSync(tmpPath, { force: true });
          throw err;
        }
      }

      // Free TDLib's internal cache copy so disk usage isn't doubled
      await tdInvoke(client, { _: 'deleteFile', file_id: audio.fileId }).catch(() => {});

      job.trackId = trackId;
      job.status = 'done';
      job.updatedAt = new Date().toISOString();
    } catch (err) {
      fileWaiters.delete(audio.fileId);
      job.status = 'error';
      job.error = (err as Error).message || 'Download failed';
      job.updatedAt = new Date().toISOString();
    }
  })();

  return job;
}

export async function listSyncableChats(): Promise<TgChatSummary[]> {
  const client = requireReadyClient();
  const out: TgChatSummary[] = [];

  if (!meUser) await refreshMe();
  if (meUser) {
    out.push({
      id: meUser.id,
      title: 'Saved Messages',
      type: 'saved'
    });
  }

  try {
    const res = await tdInvoke<{ chat_ids?: number[] }>(client, {
      _: 'getChats',
      limit: 40
    });
    for (const chatId of res.chat_ids || []) {
      if (meUser && chatId === meUser.id) continue;
      try {
        const chat = await tdInvoke<{
          id: number;
          title?: string;
          type?: { _?: string };
        }>(client, { _: 'getChat', chat_id: chatId });
        const rawType = chat.type?._ || '';
        let type: TgChatSummary['type'] = 'private';
        if (rawType === 'chatTypeSupergroup') type = 'channel';
        else if (rawType === 'chatTypeBasicGroup') type = 'group';
        out.push({
          id: chat.id,
          title: chat.title || `Chat ${chat.id}`,
          type
        });
      } catch {
        // skip inaccessible chat
      }
    }
  } catch {
    // ignore
  }

  return out;
}

export async function previewChatAudio(chatId: number, limit = 100): Promise<TgAudioItem[]> {
  const client = requireReadyClient();
  const items: TgAudioItem[] = [];
  let fromMessageId = 0;
  let scanned = 0;

  while (scanned < limit) {
    const batchSize = Math.min(50, limit - scanned);
    const hist = await tdInvoke<{ messages?: RawTdMessage[] }>(client, {
      _: 'getChatHistory',
      chat_id: chatId,
      from_message_id: fromMessageId,
      offset: 0,
      limit: batchSize,
      only_local: false
    });
    const batch = hist.messages || [];
    if (!batch.length) break;
    for (const msg of batch) {
      const audio = extractAudioFromMessage(msg);
      if (audio) items.push(audio);
    }
    scanned += batch.length;
    fromMessageId = batch[batch.length - 1].id;
    if (batch.length < batchSize) break;
  }

  return items;
}

export async function syncChatAudio(chatId: number, limit = 100): Promise<TgSyncProgress> {
  if (syncProgress.running) {
    return { ...syncProgress };
  }

  const audioItems = await previewChatAudio(chatId, limit);
  const missing = audioItems.filter((item) => !item.inLibrary);

  syncProgress.running = true;
  syncProgress.chatId = chatId;
  syncProgress.total = missing.length;
  syncProgress.done = 0;
  syncProgress.failed = 0;
  syncProgress.currentTitle = missing[0]?.title || null;

  void (async () => {
    try {
      const concurrency = 2;
      let cursor = 0;
      const runOne = async () => {
        while (cursor < missing.length) {
          const item = missing[cursor++];
          syncProgress.currentTitle = item.title;
          try {
            const job = await queueMessageDownload(item.chatId, item.messageId);
            // Poll completion so sync stays paced at concurrency 2
            while (job.status === 'queued' || job.status === 'downloading' || job.status === 'indexing') {
              await new Promise((r) => setTimeout(r, 400));
            }
            if (job.status === 'done') syncProgress.done++;
            else syncProgress.failed++;
          } catch {
            syncProgress.failed++;
          }
        }
      };
      await Promise.all(
        Array.from({ length: Math.min(concurrency, missing.length) }, () => runOne())
      );
    } finally {
      syncProgress.running = false;
      syncProgress.currentTitle = null;
    }
  })();

  return { ...syncProgress };
}
