import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  Bot,
  Check,
  CheckCircle2,
  ChevronDown,
  CloudDownload,
  Disc3,
  Download,
  ExternalLink,
  FolderSync,
  ListPlus,
  Loader2,
  LogOut,
  Pencil,
  Plus,
  QrCode,
  RefreshCw,
  Search,
  Send,
  Shield,
  Smartphone,
  Sparkles,
  Trash2,
  Wifi,
  Zap
} from 'lucide-react';
import { apiFetch, apiUrl } from '../serverConnection';
import { DirectDownloaderPanel } from './DirectDownloaderPanel';
import { SpotifyToTelegramCard } from './SpotifyToTelegramCard';

interface SavedProxyEntry {
  id: string;
  rawLink: string;
  kind: 'mtproto' | 'socks5' | 'http';
  server: string;
  port: number;
  label: string;
  pingMs: number | null;
  lastError: string | null;
  lastCheckedAt: string | null;
}

interface TgAudioItem {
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

interface TgInlineButton {
  text: string;
  dataBase64?: string;
  url?: string;
}

interface TgMessageView {
  id: number;
  chatId: number;
  date: number;
  isOutgoing: boolean;
  text: string;
  buttons: TgInlineButton[][];
  audio: TgAudioItem | null;
}

interface TgDownloadJob {
  id: string;
  chatId: number;
  messageId: number;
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

interface TgSyncProgress {
  running: boolean;
  chatId: number | null;
  total: number;
  done: number;
  failed: number;
  currentTitle: string | null;
}

interface TgChatSummary {
  id: number;
  title: string;
  type: 'saved' | 'channel' | 'group' | 'private' | 'bot';
}

interface TgStatusPayload {
  configured: boolean;
  authState:
    | 'unconfigured'
    | 'starting'
    | 'wait_phone'
    | 'wait_qr'
    | 'wait_code'
    | 'wait_password'
    | 'ready'
    | 'error';
  connectionState: string;
  qrLink: string | null;
  passwordHint: string | null;
  lastError: string | null;
  me: { id: number; firstName: string; username: string | null } | null;
  config: {
    apiId: number;
    apiHash: string;
    apiHashSet: boolean;
    bots: string[];
    activeBot: string;
    syncChatId: number | null;
    syncChatTitle: string;
    autoSyncEnabled: boolean;
    proxies: SavedProxyEntry[];
    activeProxyId: string | null;
  };
  downloads: TgDownloadJob[];
  syncProgress: TgSyncProgress;
}

function formatBytes(bytes: number): string {
  if (!bytes) return '0 MB';
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatDuration(sec: number): string {
  if (!sec || sec <= 0) return '';
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${m}:${String(s).padStart(2, '0')}`;
}

function qualityClass(label: string, isBest?: boolean): string {
  const up = label.toUpperCase();
  if (up.includes('FLAC') || up.includes('WAV')) {
    return 'bg-amber-500/20 text-amber-300 border-amber-500/40';
  }
  if (isBest) {
    return 'bg-emerald-500/20 text-emerald-300 border-emerald-500/40';
  }
  if (up.includes('320') || up.includes('256') || up.includes('OPUS') || up.includes('AAC')) {
    return 'bg-indigo-500/20 text-indigo-300 border-indigo-500/35';
  }
  return 'bg-zinc-800 text-zinc-300 border-zinc-700';
}

function isHighQualityButton(text: string): boolean {
  return /\b(flac|lossless|hi-?res|wav|320\s*k?|hq)\b/i.test(text);
}

const BATCH_QUEUE_KEY = 'pulsewrap_tg_batch_queue';

export function TelegramView({
  onLibraryChanged,
  onNotify
}: {
  onLibraryChanged: () => void;
  onNotify: (kind: 'success' | 'error' | 'info', text: string) => void;
}) {
  const [status, setStatus] = useState<TgStatusPayload | null>(null);
  const [hubMode, setHubMode] = useState<'spotify' | 'direct' | 'telegram'>('spotify');
  const hubModeAutoSetRef = useRef(false);
  const [setupOpen, setSetupOpen] = useState(true);
  const [subTab, setSubTab] = useState<'bot' | 'sync'>('bot');

  // API Credentials
  const [apiIdInput, setApiIdInput] = useState('');
  const [apiHashInput, setApiHashInput] = useState('');
  const [savingCreds, setSavingCreds] = useState(false);

  // Proxy Manager
  const [proxyText, setProxyText] = useState('');
  const [quickProxyInput, setQuickProxyInput] = useState('');
  const [switchingQuickProxy, setSwitchingQuickProxy] = useState(false);
  const [importingProxies, setImportingProxies] = useState(false);
  const [pingingProxies, setPingingProxies] = useState(false);
  const [clearingDead, setClearingDead] = useState(false);
  const [editingProxyId, setEditingProxyId] = useState<string | null>(null);
  const [editingProxyDraft, setEditingProxyDraft] = useState('');
  const [savingProxyEdit, setSavingProxyEdit] = useState(false);

  // Login
  const [loginMode, setLoginMode] = useState<'qr' | 'phone'>('qr');
  const [phoneInput, setPhoneInput] = useState('');
  const [codeInput, setCodeInput] = useState('');
  const [passwordInput, setPasswordInput] = useState('');
  const [authBusy, setAuthBusy] = useState(false);

  // Bot Search
  const [activeBot, setActiveBot] = useState('');
  const [newBotInput, setNewBotInput] = useState('');
  const [showAddBot, setShowAddBot] = useState(false);
  const [queryInput, setQueryInput] = useState('');
  const [botMessages, setBotMessages] = useState<TgMessageView[]>([]);
  const [botChatId, setBotChatId] = useState<number | null>(null);
  const [botBusy, setBotBusy] = useState(false);
  const [clickingKey, setClickingKey] = useState<string | null>(null);

  // Batch song queue
  const [showBatchQueue, setShowBatchQueue] = useState(false);
  const [batchDraft, setBatchDraft] = useState('');
  const [batchQueue, setBatchQueue] = useState<string[]>(() => {
    try {
      const saved = JSON.parse(localStorage.getItem(BATCH_QUEUE_KEY) || '[]');
      return Array.isArray(saved) ? saved.filter((x): x is string => typeof x === 'string') : [];
    } catch {
      return [];
    }
  });

  // Vault Sync
  const [chats, setChats] = useState<TgChatSummary[]>([]);
  const [loadingChats, setLoadingChats] = useState(false);
  const [selectedChatId, setSelectedChatId] = useState<number | null>(null);
  const [previewItems, setPreviewItems] = useState<TgAudioItem[]>([]);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [syncLimit, setSyncLimit] = useState(100);

  const prevDoneCountRef = useRef(0);
  const autoCollapsedRef = useRef(false);

  const fetchStatus = useCallback(async () => {
    try {
      const res = await apiFetch('/api/tg/status', { cache: 'no-store' });
      if (!res.ok) return;
      const json = (await res.json()) as TgStatusPayload;
      setStatus(json);

      if (!apiIdInput && json.config.apiId > 0) {
        setApiIdInput(String(json.config.apiId));
      }
      if (!apiHashInput && json.config.apiHash) {
        setApiHashInput(json.config.apiHash);
      }
      if (!activeBot && json.config.activeBot) {
        setActiveBot(json.config.activeBot);
      }
      if (selectedChatId === null && json.config.syncChatId !== null) {
        setSelectedChatId(json.config.syncChatId);
      }
      if (json.authState === 'ready' && !autoCollapsedRef.current) {
        autoCollapsedRef.current = true;
        setSetupOpen(false);
        if (!hubModeAutoSetRef.current) {
          hubModeAutoSetRef.current = true;
          setHubMode('telegram');
        }
      }

      const doneCount = json.downloads.filter((j) => j.status === 'done').length;
      if (doneCount > prevDoneCountRef.current) {
        prevDoneCountRef.current = doneCount;
        onLibraryChanged();
        setPreviewItems((prev) =>
          prev.map((item) => {
            const match = json.downloads.find(
              (d) => d.chatId === item.chatId && d.messageId === item.messageId && d.status === 'done'
            );
            return match ? { ...item, inLibrary: true, trackId: match.trackId } : item;
          })
        );
        setBotMessages((prev) =>
          prev.map((m) => {
            if (!m.audio) return m;
            const match = json.downloads.find(
              (d) => d.chatId === m.chatId && d.messageId === m.id && d.status === 'done'
            );
            return match ? { ...m, audio: { ...m.audio, inLibrary: true, trackId: match.trackId } } : m;
          })
        );
      }
    } catch {
      // offline
    }
  }, [activeBot, apiHashInput, apiIdInput, onLibraryChanged, selectedChatId]);

  useEffect(() => {
    void fetchStatus();
  }, [fetchStatus]);

  // Poll status faster during auth/downloads/sync
  useEffect(() => {
    const busy =
      status?.authState === 'wait_qr' ||
      status?.authState === 'starting' ||
      status?.syncProgress.running ||
      status?.downloads.some((d) => d.status === 'queued' || d.status === 'downloading' || d.status === 'indexing');
    const interval = setInterval(() => void fetchStatus(), busy ? 1500 : 5000);
    return () => clearInterval(interval);
  }, [fetchStatus, status?.authState, status?.downloads, status?.syncProgress.running]);

  useEffect(() => {
    localStorage.setItem(BATCH_QUEUE_KEY, JSON.stringify(batchQueue));
  }, [batchQueue]);

  const loadChats = useCallback(async () => {
    if (status?.authState !== 'ready') return;
    setLoadingChats(true);
    try {
      const res = await apiFetch('/api/tg/chats');
      const json = (await res.json()) as { ok?: boolean; chats?: TgChatSummary[]; error?: string };
      if (json.ok && Array.isArray(json.chats)) {
        setChats(json.chats);
        if (selectedChatId === null && json.chats[0]) {
          setSelectedChatId(json.chats[0].id);
        }
      }
    } catch {
      // ignore
    } finally {
      setLoadingChats(false);
    }
  }, [selectedChatId, status?.authState]);

  useEffect(() => {
    if (subTab === 'sync' && status?.authState === 'ready' && chats.length === 0) {
      void loadChats();
    }
  }, [chats.length, loadChats, status?.authState, subTab]);

  const loadBotHistory = useCallback(
    async (botName?: string) => {
      const target = (botName ?? activeBot).trim();
      if (!target || status?.authState !== 'ready') return;
      setBotBusy(true);
      try {
        const res = await apiFetch(`/api/tg/bot/messages?bot=${encodeURIComponent(target)}&limit=25`);
        const json = (await res.json()) as {
          ok?: boolean;
          chatId?: number;
          botUsername?: string;
          messages?: TgMessageView[];
          error?: string;
        };
        if (!json.ok) {
          onNotify('error', json.error || 'Could not load bot chat.');
          return;
        }
        setBotChatId(json.chatId ?? null);
        setBotMessages(json.messages || []);
      } catch {
        onNotify('error', 'Failed reaching server.');
      } finally {
        setBotBusy(false);
      }
    },
    [activeBot, onNotify, status?.authState]
  );

  useEffect(() => {
    if (status?.authState === 'ready' && activeBot && botMessages.length === 0 && subTab === 'bot') {
      void loadBotHistory(activeBot);
    }
  }, [activeBot, botMessages.length, loadBotHistory, status?.authState, subTab]);

  const handleSaveCreds = async (e: React.FormEvent) => {
    e.preventDefault();
    const numId = Number(apiIdInput.trim());
    if (!Number.isInteger(numId) || numId <= 0 || !apiHashInput.trim()) {
      onNotify('error', 'Enter a valid numeric API ID and API Hash from my.telegram.org.');
      return;
    }
    setSavingCreds(true);
    try {
      const res = await apiFetch('/api/tg/config', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ apiId: numId, apiHash: apiHashInput.trim() })
      });
      const json = (await res.json()) as TgStatusPayload & { ok?: boolean; error?: string };
      if (!res.ok || !json.ok) {
        onNotify('error', json.error || 'Failed saving API credentials.');
        return;
      }
      setStatus(json);
      onNotify('success', 'Telegram API credentials saved & TDLib started!');
    } catch {
      onNotify('error', 'Server unreachable.');
    } finally {
      setSavingCreds(false);
    }
  };

  const handleImportProxies = async (replace = false) => {
    if (!proxyText.trim()) return;
    setImportingProxies(true);
    try {
      const res = await apiFetch('/api/tg/proxies/import', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: proxyText, replace, activate: true })
      });
      const json = (await res.json()) as { added?: number; total?: number; ok?: boolean; error?: string };
      if (!res.ok || !json.ok) {
        onNotify('error', json.error || 'Could not parse proxy links.');
        return;
      }
      setProxyText('');
      await fetchStatus();
      if (replace) {
        onNotify('success', `Replaced proxy list with ${json.total ?? 0} ${json.total === 1 ? 'proxy' : 'proxies'} and activated!`);
      } else if ((json.added ?? 0) > 0) {
        onNotify('success', `Added ${json.added} ${json.added === 1 ? 'proxy' : 'proxies'} & switched to the new one!`);
      } else {
        onNotify('success', 'Switched to that proxy.');
      }
    } catch {
      onNotify('error', 'Failed importing proxies.');
    } finally {
      setImportingProxies(false);
    }
  };

  const handleQuickSwitchProxy = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!quickProxyInput.trim()) return;
    setSwitchingQuickProxy(true);
    try {
      const res = await apiFetch('/api/tg/proxies/import', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: quickProxyInput.trim(), activate: true })
      });
      const json = (await res.json()) as { ok?: boolean; error?: string };
      if (!res.ok || !json.ok) {
        onNotify('error', json.error || 'Paste a valid tg://proxy or t.me/proxy link.');
        return;
      }
      setQuickProxyInput('');
      await fetchStatus();
      onNotify('success', 'Proxy updated & switched immediately!');
    } catch {
      onNotify('error', 'Could not update proxy.');
    } finally {
      setSwitchingQuickProxy(false);
    }
  };

  const handleSaveProxyEdit = async (id: string) => {
    if (!editingProxyDraft.trim()) return;
    setSavingProxyEdit(true);
    try {
      const res = await apiFetch(`/api/tg/proxies/${encodeURIComponent(id)}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: editingProxyDraft.trim(), activate: true })
      });
      const json = (await res.json()) as { ok?: boolean; error?: string };
      if (!res.ok || !json.ok) {
        onNotify('error', json.error || 'Could not update proxy link.');
        return;
      }
      setEditingProxyId(null);
      setEditingProxyDraft('');
      await fetchStatus();
      onNotify('success', 'Proxy link updated & activated!');
    } catch {
      onNotify('error', 'Failed updating proxy.');
    } finally {
      setSavingProxyEdit(false);
    }
  };

  const handleClearDeadProxies = async () => {
    setClearingDead(true);
    try {
      const res = await apiFetch('/api/tg/proxies/clear-dead', { method: 'POST' });
      const json = (await res.json()) as { ok?: boolean; removed?: number };
      await fetchStatus();
      onNotify('info', `Removed ${json.removed ?? 0} unreachable ${json.removed === 1 ? 'proxy' : 'proxies'}.`);
    } catch {
      onNotify('error', 'Failed clearing dead proxies.');
    } finally {
      setClearingDead(false);
    }
  };

  const handlePingProxies = async (autoSelectFastest: boolean) => {
    setPingingProxies(true);
    try {
      const res = await apiFetch('/api/tg/proxies/ping', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ autoSelectFastest })
      });
      const json = (await res.json()) as { ok?: boolean; error?: string };
      if (!res.ok || !json.ok) {
        onNotify('error', json.error || 'Could not ping proxies.');
        return;
      }
      await fetchStatus();
      onNotify('success', autoSelectFastest ? 'Pinged proxies & activated the fastest!' : 'Proxy pings updated.');
    } catch {
      onNotify('error', 'Proxy ping failed.');
    } finally {
      setPingingProxies(false);
    }
  };

  const handleActivateProxy = async (id: string) => {
    try {
      const res = await apiFetch(`/api/tg/proxies/${encodeURIComponent(id)}/activate`, {
        method: 'POST'
      });
      if (res.ok) {
        await fetchStatus();
        onNotify('success', 'Switched active MTProto proxy.');
      }
    } catch {
      onNotify('error', 'Could not switch proxy.');
    }
  };

  const handleDeleteProxy = async (id: string) => {
    try {
      await apiFetch(`/api/tg/proxies/${encodeURIComponent(id)}`, { method: 'DELETE' });
      await fetchStatus();
    } catch {
      onNotify('error', 'Could not delete proxy.');
    }
  };

  const handleQrAuth = async () => {
    setAuthBusy(true);
    try {
      const res = await apiFetch('/api/tg/auth/qr', { method: 'POST' });
      const json = (await res.json()) as { ok?: boolean; error?: string };
      if (!res.ok || !json.ok) onNotify('error', json.error || 'Could not start QR login.');
      setTimeout(() => void fetchStatus(), 600);
    } finally {
      setAuthBusy(false);
    }
  };

  const handlePhoneSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!phoneInput.trim()) return;
    setAuthBusy(true);
    try {
      const res = await apiFetch('/api/tg/auth/phone', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ phoneNumber: phoneInput.trim() })
      });
      const json = (await res.json()) as { ok?: boolean; error?: string };
      if (!res.ok || !json.ok) onNotify('error', json.error || 'Could not send login code.');
      setTimeout(() => void fetchStatus(), 600);
    } finally {
      setAuthBusy(false);
    }
  };

  const handleCodeSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!codeInput.trim()) return;
    setAuthBusy(true);
    try {
      const res = await apiFetch('/api/tg/auth/code', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: codeInput.trim() })
      });
      const json = (await res.json()) as { ok?: boolean; error?: string };
      if (!res.ok || !json.ok) onNotify('error', json.error || 'Invalid login code.');
      setCodeInput('');
      setTimeout(() => void fetchStatus(), 600);
    } finally {
      setAuthBusy(false);
    }
  };

  const handlePasswordSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!passwordInput) return;
    setAuthBusy(true);
    try {
      const res = await apiFetch('/api/tg/auth/password', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: passwordInput })
      });
      const json = (await res.json()) as { ok?: boolean; error?: string };
      if (!res.ok || !json.ok) onNotify('error', json.error || 'Wrong 2FA password.');
      setPasswordInput('');
      setTimeout(() => void fetchStatus(), 600);
    } finally {
      setAuthBusy(false);
    }
  };

  const handleLogout = async () => {
    await apiFetch('/api/tg/auth/logout', { method: 'POST' });
    setBotMessages([]);
    setChats([]);
    setPreviewItems([]);
    autoCollapsedRef.current = false;
    setSetupOpen(true);
    await fetchStatus();
    onNotify('info', 'Logged out of Telegram.');
  };

  const handleAddBot = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleaned = newBotInput.trim().replace(/^@+/, '');
    if (!cleaned) return;
    const nextBots = Array.from(new Set([...(status?.config.bots || []), cleaned]));
    await apiFetch('/api/tg/config', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ bots: nextBots, activeBot: cleaned })
    });
    setActiveBot(cleaned);
    setNewBotInput('');
    setShowAddBot(false);
    await fetchStatus();
    if (status?.authState === 'ready') {
      void loadBotHistory(cleaned);
    }
  };

  const handleSearchBot = async (overrideQuery?: string) => {
    const q = (overrideQuery ?? queryInput).trim();
    const bot = activeBot.trim();
    if (!bot) {
      onNotify('error', 'Add or select your music bot username first.');
      setShowAddBot(true);
      return;
    }
    if (!q) return;
    setBotBusy(true);
    try {
      const res = await apiFetch('/api/tg/bot/search', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ bot, query: q })
      });
      const json = (await res.json()) as {
        ok?: boolean;
        chatId?: number;
        messages?: TgMessageView[];
        error?: string;
      };
      if (!res.ok || !json.ok) {
        onNotify('error', json.error || 'Bot search failed.');
        return;
      }
      setBotChatId(json.chatId ?? null);
      setBotMessages(json.messages || []);
      await fetchStatus();
    } catch {
      onNotify('error', 'Bot search request failed.');
    } finally {
      setBotBusy(false);
    }
  };

  const handleClickButton = async (msg: TgMessageView, btn: TgInlineButton) => {
    if (btn.url) {
      window.open(btn.url, '_blank', 'noopener,noreferrer');
      return;
    }
    if (!btn.dataBase64) return;
    const key = `${msg.id}:${btn.dataBase64}`;
    setClickingKey(key);
    try {
      const res = await apiFetch('/api/tg/bot/click', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chatId: msg.chatId,
          messageId: msg.id,
          dataBase64: btn.dataBase64
        })
      });
      const json = (await res.json()) as {
        ok?: boolean;
        alertText?: string | null;
        messages?: TgMessageView[];
        error?: string;
      };
      if (!res.ok || !json.ok) {
        onNotify('error', json.error || 'Button click failed.');
        return;
      }
      if (json.alertText) onNotify('info', json.alertText);
      if (Array.isArray(json.messages)) setBotMessages(json.messages);
    } catch {
      onNotify('error', 'Could not send button click.');
    } finally {
      setClickingKey(null);
    }
  };

  const handleQueueDownload = async (chatId: number, messageId: number) => {
    try {
      const res = await apiFetch('/api/tg/download', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chatId, messageId })
      });
      const json = (await res.json()) as { ok?: boolean; error?: string };
      if (!res.ok || !json.ok) {
        onNotify('error', json.error || 'Could not queue download.');
        return;
      }
      onNotify('info', 'Downloading directly into PulseWrap library...');
      await fetchStatus();
    } catch {
      onNotify('error', 'Failed queueing download.');
    }
  };

  const handleAddBatchLines = () => {
    const lines = batchDraft
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    if (!lines.length) return;
    setBatchQueue((prev) => [...prev, ...lines]);
    setBatchDraft('');
    onNotify('success', `Added ${lines.length} songs to batch queue.`);
  };

  const handleSearchNextInQueue = async () => {
    if (!batchQueue.length) return;
    const [nextSong, ...rest] = batchQueue;
    setBatchQueue(rest);
    setQueryInput(nextSong);
    await handleSearchBot(nextSong);
  };

  const handlePreviewSync = async () => {
    if (!selectedChatId) return;
    setPreviewLoading(true);
    try {
      const res = await apiFetch(`/api/tg/sync/preview?chatId=${selectedChatId}&limit=${syncLimit}`);
      const json = (await res.json()) as { ok?: boolean; items?: TgAudioItem[]; error?: string };
      if (!res.ok || !json.ok) {
        onNotify('error', json.error || 'Could not scan chat.');
        return;
      }
      setPreviewItems(json.items || []);
    } catch {
      onNotify('error', 'Failed scanning chat.');
    } finally {
      setPreviewLoading(false);
    }
  };

  const handleToggleAutoSync = async (next: boolean) => {
    const chatObj = chats.find((c) => c.id === selectedChatId);
    await apiFetch('/api/tg/config', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        syncChatId: selectedChatId,
        syncChatTitle: chatObj?.title || status?.config.syncChatTitle || '',
        autoSyncEnabled: next
      })
    });
    await fetchStatus();
    onNotify('success', next ? 'Auto-sync enabled for this chat!' : 'Auto-sync turned off.');
  };

  const handleBulkSync = async () => {
    if (!selectedChatId) return;
    const res = await apiFetch('/api/tg/sync/run', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chatId: selectedChatId, limit: syncLimit })
    });
    const json = (await res.json()) as { ok?: boolean; error?: string };
    if (!res.ok || !json.ok) {
      onNotify('error', json.error || 'Could not start bulk sync.');
      return;
    }
    onNotify('success', 'Bulk download started!');
    await fetchStatus();
  };

  const activeProxy = useMemo(
    () => status?.config.proxies.find((p) => p.id === status.config.activeProxyId) || null,
    [status?.config.activeProxyId, status?.config.proxies]
  );

  const jobByMsgKey = useMemo(() => {
    const map = new Map<string, TgDownloadJob>();
    for (const j of status?.downloads || []) {
      map.set(`${j.chatId}:${j.messageId}`, j);
    }
    return map;
  }, [status?.downloads]);

  const activeDownloads = useMemo(
    () =>
      (status?.downloads || []).filter(
        (j) => j.status === 'queued' || j.status === 'downloading' || j.status === 'indexing'
      ),
    [status?.downloads]
  );

  const isReady = status?.authState === 'ready';
  const missingPreviewCount = previewItems.filter((i) => !i.inLibrary).length;

  return (
    <div className="animate-fade-up space-y-4 pb-8 max-w-4xl min-w-0">
      {/* Top-Level Hub Mode Switcher */}
      <div className="flex flex-wrap items-center justify-between gap-2.5">
        <div className="inline-flex flex-wrap items-center gap-1 bg-zinc-900/90 p-1 rounded-2xl border border-zinc-800/90">
          <button
            type="button"
            onClick={() => {
              hubModeAutoSetRef.current = true;
              setHubMode('spotify');
            }}
            className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-semibold transition cursor-pointer ${
              hubMode === 'spotify'
                ? 'bg-emerald-500/20 text-emerald-300 border border-emerald-500/35'
                : 'text-zinc-400 hover:text-white border border-transparent'
            }`}
          >
            <Disc3 className="w-3.5 h-3.5" />
            <span>Spotify → Telegram</span>
          </button>
          <button
            type="button"
            onClick={() => {
              hubModeAutoSetRef.current = true;
              setHubMode('direct');
            }}
            className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-semibold transition cursor-pointer ${
              hubMode === 'direct'
                ? 'bg-indigo-500/20 text-indigo-300 border border-indigo-500/35'
                : 'text-zinc-400 hover:text-white border border-transparent'
            }`}
          >
            <CloudDownload className="w-3.5 h-3.5" />
            <span>Direct Download</span>
          </button>
          <button
            type="button"
            onClick={() => {
              hubModeAutoSetRef.current = true;
              setHubMode('telegram');
            }}
            className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-semibold transition cursor-pointer ${
              hubMode === 'telegram'
                ? 'bg-sky-500/20 text-sky-300 border border-sky-500/35'
                : 'text-zinc-400 hover:text-white border border-transparent'
            }`}
          >
            <Send className="w-3.5 h-3.5" />
            <span>Telegram MTProto</span>
          </button>
        </div>
        <span className="text-[11px] text-zinc-500">
          {hubMode === 'spotify'
            ? 'Extract Spotify playlist → grab in Telegram bot → auto-sync playlist'
            : hubMode === 'direct'
              ? 'YouTube / SoundCloud via HTTP/SOCKS proxy'
              : 'Uses mobile tg://proxy Fake-TLS links'}
        </span>
      </div>

      {hubMode === 'spotify' ? (
        <SpotifyToTelegramCard
          onLibraryChanged={onLibraryChanged}
          onSendToTelegramQueue={(items) => {
            setBatchQueue((prev) => [...prev, ...items]);
            setShowBatchQueue(true);
            hubModeAutoSetRef.current = true;
            setHubMode('telegram');
          }}
          onNotify={onNotify}
        />
      ) : hubMode === 'direct' ? (
        <DirectDownloaderPanel onLibraryChanged={onLibraryChanged} onNotify={onNotify} />
      ) : (
        <>
      {/* Header & Connection Status Bar */}
      <div className="rounded-2xl bg-zinc-900/85 border border-zinc-800/90 p-4 sm:p-5 space-y-3 min-w-0">
        <div className="flex flex-wrap items-center justify-between gap-2.5">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="w-9 h-9 rounded-xl bg-sky-500/15 border border-sky-500/30 flex items-center justify-center shrink-0">
              <Send className="w-4 h-4 text-sky-400" />
            </div>
            <div className="min-w-0">
              <h2 className="text-sm sm:text-base font-bold text-white truncate">
                Telegram Music Hub
              </h2>
              <p className="text-[11px] text-zinc-400 truncate">
                Direct MTProto Fake-TLS proxy support • No VPN • No 20 MB limit
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2 flex-wrap">
            {status && (
              <span
                className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[11px] font-semibold border ${
                  isReady && status.connectionState === 'Ready'
                    ? 'bg-emerald-500/15 border-emerald-500/30 text-emerald-300'
                    : status.authState === 'error'
                      ? 'bg-rose-500/15 border-rose-500/30 text-rose-300'
                      : 'bg-amber-500/15 border-amber-500/30 text-amber-300'
                }`}
              >
                <span
                  className={`w-1.5 h-1.5 rounded-full ${
                    isReady && status.connectionState === 'Ready'
                      ? 'bg-emerald-400'
                      : status.authState === 'error'
                        ? 'bg-rose-400'
                        : 'bg-amber-400'
                  }`}
                />
                {isReady
                  ? `${status.me?.username ? `@${status.me.username}` : status.me?.firstName || 'Connected'} • ${status.connectionState}`
                  : status.authState === 'unconfigured'
                    ? 'Setup Needed'
                    : status.connectionState}
              </span>
            )}
            {activeProxy && (
              <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full bg-zinc-950 border border-zinc-800 text-[11px] text-zinc-300 font-mono">
                <Shield className="w-3 h-3 text-sky-400" />
                {activeProxy.pingMs ? `${activeProxy.pingMs}ms` : activeProxy.kind.toUpperCase()}
              </span>
            )}
            <button
              type="button"
              onClick={() => setSetupOpen((s) => !s)}
              className="inline-flex items-center gap-1 px-2.5 py-1 rounded-xl bg-zinc-950 border border-zinc-800 text-[11px] font-semibold text-zinc-300 hover:text-white cursor-pointer"
            >
              <span>{setupOpen ? 'Hide Setup' : 'Proxy & Account'}</span>
              <ChevronDown
                className={`w-3.5 h-3.5 transition-transform duration-200 ${setupOpen ? 'rotate-180' : ''}`}
              />
            </button>
          </div>
        </div>

        {status?.lastError && (
          <div className="flex items-start gap-2 px-3 py-2 rounded-xl bg-rose-500/10 border border-rose-500/25 text-xs text-rose-200">
            <AlertCircle className="w-4 h-4 text-rose-400 shrink-0 mt-0.5" />
            <span className="break-words">{status.lastError}</span>
          </div>
        )}

        {/* Always-Accessible Quick Proxy Update Bar (works even when Setup is collapsed) */}
        <form
          onSubmit={(e) => void handleQuickSwitchProxy(e)}
          className={`flex items-center gap-2 p-2 rounded-xl border transition ${
            isReady && status && status.connectionState !== 'Ready'
              ? 'bg-amber-500/10 border-amber-500/40'
              : 'bg-zinc-950/70 border-zinc-800/80'
          }`}
        >
          <Shield className="w-4 h-4 text-sky-400 shrink-0 ml-1" />
          <input
            value={quickProxyInput}
            onChange={(e) => setQuickProxyInput(e.target.value)}
            placeholder="Paste fresh tg://proxy?... link to update & switch now"
            className="flex-1 min-w-0 bg-transparent text-[16px] sm:text-xs text-white placeholder-zinc-500 focus:outline-none py-1"
          />
          <button
            type="submit"
            disabled={switchingQuickProxy || !quickProxyInput.trim()}
            className="px-3 py-1.5 rounded-lg bg-sky-500 text-zinc-950 font-semibold text-xs hover:bg-sky-400 disabled:opacity-40 cursor-pointer shrink-0"
          >
            {switchingQuickProxy ? 'Switching...' : 'Switch Proxy'}
          </button>
          {(status?.config.proxies.length || 0) > 1 && (
            <button
              type="button"
              disabled={pingingProxies}
              onClick={() => void handlePingProxies(true)}
              title="Ping saved proxies & pick fastest"
              className="p-1.5 rounded-lg bg-zinc-900 border border-zinc-700 text-sky-300 hover:bg-zinc-800 disabled:opacity-50 cursor-pointer shrink-0"
            >
              {pingingProxies ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Zap className="w-3.5 h-3.5" />}
            </button>
          )}
        </form>

        {/* Collapsible Proxy + API + Login Panel */}
        {setupOpen && (
          <div className="pt-3 border-t border-zinc-800/80 space-y-4">
            {/* 1. MTProto Proxy Manager */}
            <div className="rounded-xl bg-zinc-950/70 border border-zinc-800/80 p-3.5 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2 text-xs font-semibold text-white">
                  <Wifi className="w-3.5 h-3.5 text-sky-400" />
                  <span>MTProto / SOCKS Proxies ({status?.config.proxies.length || 0})</span>
                </div>
                {(status?.config.proxies.length || 0) > 0 && (
                  <div className="flex items-center gap-1.5 flex-wrap">
                    {status!.config.proxies.some((p) => Boolean(p.lastError)) && (
                      <button
                        type="button"
                        disabled={clearingDead}
                        onClick={() => void handleClearDeadProxies()}
                        className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-rose-500/10 border border-rose-500/25 text-[11px] font-semibold text-rose-300 hover:bg-rose-500/20 disabled:opacity-50 cursor-pointer"
                      >
                        <Trash2 className="w-3 h-3" />
                        Clear Dead
                      </button>
                    )}
                    <button
                      type="button"
                      disabled={pingingProxies}
                      onClick={() => void handlePingProxies(true)}
                      className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-sky-500/15 border border-sky-500/30 text-[11px] font-semibold text-sky-300 hover:bg-sky-500/25 disabled:opacity-50 cursor-pointer"
                    >
                      {pingingProxies ? (
                        <Loader2 className="w-3 h-3 animate-spin" />
                      ) : (
                        <Zap className="w-3 h-3" />
                      )}
                      Ping &amp; Pick Fastest
                    </button>
                  </div>
                )}
              </div>

              <div className="flex flex-col sm:flex-row gap-2">
                <textarea
                  value={proxyText}
                  onChange={(e) => setProxyText(e.target.value)}
                  rows={2}
                  placeholder="Paste one or many tg://proxy?... or https://t.me/proxy?... links from mobile Telegram (even a whole channel post!)"
                  className="flex-1 min-w-0 px-3 py-2 rounded-xl bg-zinc-900 border border-zinc-800 text-[16px] sm:text-xs text-white focus:outline-none focus:border-sky-500 resize-none"
                />
                <div className="flex sm:flex-col gap-1.5 shrink-0">
                  <button
                    type="button"
                    disabled={importingProxies || !proxyText.trim()}
                    onClick={() => void handleImportProxies(false)}
                    className="flex-1 px-3.5 py-2 rounded-xl bg-sky-500 text-zinc-950 font-semibold text-xs hover:bg-sky-400 disabled:opacity-50 cursor-pointer"
                  >
                    {importingProxies ? 'Saving...' : 'Add & Activate'}
                  </button>
                  {(status?.config.proxies.length || 0) > 0 && (
                    <button
                      type="button"
                      disabled={importingProxies || !proxyText.trim()}
                      onClick={() => void handleImportProxies(true)}
                      className="flex-1 px-3.5 py-1.5 rounded-xl bg-zinc-800 hover:bg-zinc-700 text-zinc-200 font-semibold text-[11px] disabled:opacity-50 cursor-pointer"
                    >
                      Replace All
                    </button>
                  )}
                </div>
              </div>

              {(status?.config.proxies.length || 0) > 0 && (
                <div className="space-y-1.5 max-h-56 overflow-y-auto pr-0.5">
                  {status!.config.proxies.map((p) => {
                    const isActive = p.id === status!.config.activeProxyId;
                    const isEditing = editingProxyId === p.id;
                    return (
                      <div
                        key={p.id}
                        className={`px-3 py-2 rounded-xl border text-xs min-w-0 ${
                          isActive
                            ? 'bg-sky-500/10 border-sky-500/35 text-white'
                            : 'bg-zinc-900/70 border-zinc-800 text-zinc-300'
                        }`}
                      >
                        {isEditing ? (
                          <div className="flex flex-col sm:flex-row gap-2">
                            <input
                              value={editingProxyDraft}
                              onChange={(e) => setEditingProxyDraft(e.target.value)}
                              placeholder="tg://proxy?server=...&port=...&secret=..."
                              autoFocus
                              className="flex-1 min-w-0 px-2.5 py-1.5 rounded-lg bg-zinc-950 border border-sky-500/50 text-[16px] sm:text-xs font-mono text-white focus:outline-none"
                            />
                            <div className="flex items-center gap-1.5 shrink-0">
                              <button
                                type="button"
                                disabled={savingProxyEdit || !editingProxyDraft.trim()}
                                onClick={() => void handleSaveProxyEdit(p.id)}
                                className="px-2.5 py-1.5 rounded-lg bg-sky-500 text-zinc-950 text-[11px] font-semibold disabled:opacity-50 cursor-pointer"
                              >
                                {savingProxyEdit ? 'Saving...' : 'Save'}
                              </button>
                              <button
                                type="button"
                                onClick={() => {
                                  setEditingProxyId(null);
                                  setEditingProxyDraft('');
                                }}
                                className="px-2.5 py-1.5 rounded-lg bg-zinc-800 text-zinc-300 text-[11px] font-medium cursor-pointer"
                              >
                                Cancel
                              </button>
                            </div>
                          </div>
                        ) : (
                          <div className="flex items-center justify-between gap-2 min-w-0">
                            <div className="min-w-0 flex-1">
                              <div className="font-mono text-[11px] truncate">{p.label}</div>
                              <div className="text-[10px] text-zinc-500 flex items-center gap-2">
                                {typeof p.pingMs === 'number' ? (
                                  <span className="text-emerald-400 font-semibold">{p.pingMs} ms</span>
                                ) : p.lastError ? (
                                  <span className="text-rose-400 truncate">{p.lastError}</span>
                                ) : (
                                  <span>Not tested</span>
                                )}
                              </div>
                            </div>
                            <div className="flex items-center gap-1.5 shrink-0">
                              {isActive ? (
                                <span className="px-2 py-0.5 rounded-lg bg-sky-500/20 text-sky-300 text-[10px] font-bold">
                                  Active
                                </span>
                              ) : (
                                <button
                                  type="button"
                                  onClick={() => void handleActivateProxy(p.id)}
                                  className="px-2 py-1 rounded-lg bg-zinc-800 hover:bg-zinc-700 text-[10px] font-semibold text-zinc-200 cursor-pointer"
                                >
                                  Use
                                </button>
                              )}
                              <button
                                type="button"
                                onClick={() => {
                                  setEditingProxyId(p.id);
                                  setEditingProxyDraft(p.rawLink || '');
                                }}
                                className="p-1 text-zinc-400 hover:text-sky-300 cursor-pointer"
                                title="Edit proxy link"
                              >
                                <Pencil className="w-3.5 h-3.5" />
                              </button>
                              <button
                                type="button"
                                onClick={() => void handleDeleteProxy(p.id)}
                                className="p-1 text-zinc-500 hover:text-rose-400 cursor-pointer"
                                title="Delete proxy"
                              >
                                <Trash2 className="w-3.5 h-3.5" />
                              </button>
                            </div>
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>

            {/* 2. API ID / Hash Setup */}
            {!isReady && (
              <form
                onSubmit={(e) => void handleSaveCreds(e)}
                className="rounded-xl bg-zinc-950/70 border border-zinc-800/80 p-3.5 space-y-3"
              >
                <div className="text-xs font-semibold text-white">
                  1. One-Time Telegram App Credentials
                </div>
                <p className="text-[11px] text-zinc-400 leading-relaxed">
                  Visit{' '}
                  <a
                    href="https://my.telegram.org"
                    target="_blank"
                    rel="noreferrer"
                    className="text-sky-400 hover:underline inline-flex items-center gap-0.5"
                  >
                    my.telegram.org <ExternalLink className="w-3 h-3" />
                  </a>{' '}
                  → API development tools to copy your free <strong>api_id</strong> and{' '}
                  <strong>api_hash</strong>. Stored only on your laptop.
                </p>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                  <input
                    inputMode="numeric"
                    value={apiIdInput}
                    onChange={(e) => setApiIdInput(e.target.value)}
                    placeholder="API ID (e.g. 12345678)"
                    className="w-full px-3 py-2 rounded-xl bg-zinc-900 border border-zinc-800 text-[16px] sm:text-sm text-white focus:outline-none focus:border-sky-500"
                  />
                  <input
                    type="password"
                    value={apiHashInput}
                    onChange={(e) => setApiHashInput(e.target.value)}
                    placeholder="API Hash"
                    className="w-full px-3 py-2 rounded-xl bg-zinc-900 border border-zinc-800 text-[16px] sm:text-sm text-white focus:outline-none focus:border-sky-500"
                  />
                </div>
                <button
                  type="submit"
                  disabled={savingCreds}
                  className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-emerald-500 text-zinc-950 font-semibold text-xs hover:bg-emerald-400 disabled:opacity-50 cursor-pointer"
                >
                  {savingCreds ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Check className="w-3.5 h-3.5" />}
                  Save &amp; Connect TDLib
                </button>
              </form>
            )}

            {/* 3. Login Panel */}
            {status?.configured && !isReady && (
              <div className="rounded-xl bg-zinc-950/70 border border-zinc-800/80 p-3.5 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="text-xs font-semibold text-white">2. Log In to Telegram</div>
                  <div className="flex items-center gap-1 bg-zinc-900 p-0.5 rounded-lg border border-zinc-800">
                    <button
                      type="button"
                      onClick={() => setLoginMode('qr')}
                      className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-md text-[11px] font-semibold cursor-pointer ${
                        loginMode === 'qr' ? 'bg-zinc-800 text-white' : 'text-zinc-400'
                      }`}
                    >
                      <QrCode className="w-3 h-3" /> QR Code
                    </button>
                    <button
                      type="button"
                      onClick={() => setLoginMode('phone')}
                      className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-md text-[11px] font-semibold cursor-pointer ${
                        loginMode === 'phone' ? 'bg-zinc-800 text-white' : 'text-zinc-400'
                      }`}
                    >
                      <Smartphone className="w-3 h-3" /> Phone
                    </button>
                  </div>
                </div>

                {status.authState === 'wait_code' ? (
                  <form onSubmit={(e) => void handleCodeSubmit(e)} className="flex gap-2">
                    <input
                      inputMode="numeric"
                      value={codeInput}
                      onChange={(e) => setCodeInput(e.target.value)}
                      placeholder="Enter login code from Telegram..."
                      className="flex-1 min-w-0 px-3 py-2 rounded-xl bg-zinc-900 border border-zinc-800 text-[16px] sm:text-sm text-white"
                    />
                    <button
                      type="submit"
                      disabled={authBusy}
                      className="px-4 py-2 rounded-xl bg-sky-500 text-zinc-950 font-semibold text-xs cursor-pointer shrink-0"
                    >
                      Verify
                    </button>
                  </form>
                ) : status.authState === 'wait_password' ? (
                  <form onSubmit={(e) => void handlePasswordSubmit(e)} className="space-y-2">
                    {status.passwordHint && (
                      <div className="text-[11px] text-zinc-400">2FA Hint: {status.passwordHint}</div>
                    )}
                    <div className="flex gap-2">
                      <input
                        type="password"
                        value={passwordInput}
                        onChange={(e) => setPasswordInput(e.target.value)}
                        placeholder="Enter Telegram 2FA Password..."
                        className="flex-1 min-w-0 px-3 py-2 rounded-xl bg-zinc-900 border border-zinc-800 text-[16px] sm:text-sm text-white"
                      />
                      <button
                        type="submit"
                        disabled={authBusy}
                        className="px-4 py-2 rounded-xl bg-sky-500 text-zinc-950 font-semibold text-xs cursor-pointer shrink-0"
                      >
                        Unlock
                      </button>
                    </div>
                  </form>
                ) : loginMode === 'qr' ? (
                  <div className="flex flex-col sm:flex-row items-center gap-4">
                    {status.qrLink ? (
                      <img
                        src={apiUrl(`/api/qr?text=${encodeURIComponent(status.qrLink)}`)}
                        alt="Telegram Login QR"
                        className="w-40 h-40 rounded-2xl bg-white p-2 shrink-0"
                      />
                    ) : (
                      <div className="w-40 h-40 rounded-2xl bg-zinc-900 border border-zinc-800 flex items-center justify-center shrink-0">
                        <QrCode className="w-10 h-10 text-zinc-600" />
                      </div>
                    )}
                    <div className="space-y-2 text-center sm:text-left">
                      <p className="text-xs text-zinc-300">
                        Open Telegram on your phone → <strong>Settings → Devices → Link Desktop Device</strong> and scan this QR code.
                      </p>
                      <button
                        type="button"
                        disabled={authBusy}
                        onClick={() => void handleQrAuth()}
                        className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-sky-500 text-zinc-950 font-semibold text-xs hover:bg-sky-400 cursor-pointer"
                      >
                        {authBusy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <QrCode className="w-3.5 h-3.5" />}
                        {status.qrLink ? 'Refresh QR Code' : 'Generate Login QR'}
                      </button>
                    </div>
                  </div>
                ) : (
                  <form onSubmit={(e) => void handlePhoneSubmit(e)} className="flex gap-2">
                    <input
                      value={phoneInput}
                      onChange={(e) => setPhoneInput(e.target.value)}
                      placeholder="+989123456789"
                      className="flex-1 min-w-0 px-3 py-2 rounded-xl bg-zinc-900 border border-zinc-800 text-[16px] sm:text-sm text-white"
                    />
                    <button
                      type="submit"
                      disabled={authBusy}
                      className="px-4 py-2 rounded-xl bg-sky-500 text-zinc-950 font-semibold text-xs cursor-pointer shrink-0"
                    >
                      Send Code
                    </button>
                  </form>
                )}
              </div>
            )}

            {/* Logout when connected */}
            {isReady && (
              <div className="flex items-center justify-between gap-2 text-xs text-zinc-400 pt-1">
                <span>
                  Logged in as <strong className="text-white">{status?.me?.firstName}</strong>
                  {status?.me?.username ? ` (@${status.me.username})` : ''}
                </span>
                <button
                  type="button"
                  onClick={() => void handleLogout()}
                  className="inline-flex items-center gap-1 px-3 py-1.5 rounded-xl bg-rose-500/10 border border-rose-500/25 text-rose-300 hover:bg-rose-500/20 text-[11px] font-semibold cursor-pointer"
                >
                  <LogOut className="w-3 h-3" /> Log Out
                </button>
              </div>
            )}
          </div>
        )}
      </div>

      {/* Active Downloads Strip */}
      {activeDownloads.length > 0 && (
        <div className="rounded-2xl bg-sky-500/10 border border-sky-500/25 p-3 space-y-2">
          <div className="text-[11px] font-semibold text-sky-300 flex items-center gap-1.5">
            <Loader2 className="w-3.5 h-3.5 animate-spin" />
            <span>Downloading {activeDownloads.length} {activeDownloads.length === 1 ? 'track' : 'tracks'} to ~/Music/Telegram</span>
          </div>
          {activeDownloads.map((job) => (
            <div key={job.id} className="space-y-1">
              <div className="flex items-center justify-between text-[11px] text-zinc-200 gap-2">
                <span className="truncate">
                  {job.performer} — {job.title}
                </span>
                <span className="font-mono text-sky-300 shrink-0">
                  {job.status === 'indexing' ? 'Indexing...' : `${job.percent}%`}
                </span>
              </div>
              <div className="h-1.5 rounded-full bg-zinc-900 overflow-hidden">
                <div
                  className="h-full bg-sky-400 transition-all duration-300"
                  style={{ width: `${job.status === 'indexing' ? 100 : job.percent}%` }}
                />
              </div>
            </div>
          ))}
        </div>
      )}

      {/* Main Workspace (visible once logged in) */}
      {isReady && (
        <div className="space-y-4">
          {/* Sub-Tab Switcher */}
          <div className="flex items-center gap-1.5 bg-zinc-900/90 p-1 rounded-2xl border border-zinc-800 w-fit">
            <button
              type="button"
              onClick={() => setSubTab('bot')}
              className={`inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-xl text-xs font-semibold transition cursor-pointer ${
                subTab === 'bot' ? 'bg-zinc-800 text-white' : 'text-zinc-400 hover:text-white'
              }`}
            >
              <Bot className="w-3.5 h-3.5 text-sky-400" />
              Bot Search
            </button>
            <button
              type="button"
              onClick={() => setSubTab('sync')}
              className={`inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-xl text-xs font-semibold transition cursor-pointer ${
                subTab === 'sync' ? 'bg-zinc-800 text-white' : 'text-zinc-400 hover:text-white'
              }`}
            >
              <FolderSync className="w-3.5 h-3.5 text-emerald-400" />
              Vault Sync
            </button>
          </div>

          {subTab === 'bot' ? (
            <div className="space-y-3.5">
              {/* Saved Bots Switcher + Search Bar */}
              <div className="rounded-2xl bg-zinc-900/80 border border-zinc-800/90 p-4 space-y-3">
                <div className="flex flex-wrap items-center gap-2">
                  {(status?.config.bots || []).map((b) => (
                    <button
                      key={b}
                      type="button"
                      onClick={() => {
                        setActiveBot(b);
                        void loadBotHistory(b);
                      }}
                      className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-semibold border cursor-pointer ${
                        activeBot.toLowerCase() === b.toLowerCase()
                          ? 'bg-sky-500/20 border-sky-500/40 text-sky-200'
                          : 'bg-zinc-950 border-zinc-800 text-zinc-400 hover:text-white'
                      }`}
                    >
                      <Bot className="w-3 h-3" />@{b}
                    </button>
                  ))}

                  {showAddBot ? (
                    <form onSubmit={(e) => void handleAddBot(e)} className="inline-flex items-center gap-1.5">
                      <input
                        value={newBotInput}
                        onChange={(e) => setNewBotInput(e.target.value)}
                        placeholder="@MusicBot"
                        autoFocus
                        className="w-36 px-2.5 py-1 rounded-xl bg-zinc-950 border border-zinc-700 text-[16px] sm:text-xs text-white focus:outline-none focus:border-sky-500"
                      />
                      <button
                        type="submit"
                        className="px-2.5 py-1 rounded-xl bg-sky-500 text-zinc-950 text-xs font-semibold cursor-pointer"
                      >
                        Add
                      </button>
                    </form>
                  ) : (
                    <button
                      type="button"
                      onClick={() => setShowAddBot(true)}
                      className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-xl bg-zinc-950 border border-dashed border-zinc-700 text-xs text-zinc-400 hover:text-white cursor-pointer"
                    >
                      <Plus className="w-3 h-3" /> Add @bot
                    </button>
                  )}

                  <div className="flex-1" />

                  <button
                    type="button"
                    onClick={() => setShowBatchQueue((s) => !s)}
                    className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-semibold border cursor-pointer ${
                      batchQueue.length > 0 || showBatchQueue
                        ? 'bg-emerald-500/15 border-emerald-500/35 text-emerald-300'
                        : 'bg-zinc-950 border-zinc-800 text-zinc-400 hover:text-white'
                    }`}
                  >
                    <ListPlus className="w-3.5 h-3.5" />
                    Batch Queue {batchQueue.length > 0 ? `(${batchQueue.length})` : ''}
                  </button>
                </div>

                {/* Collapsible Batch Song List Queue */}
                {showBatchQueue && (
                  <div className="rounded-xl bg-zinc-950/70 border border-zinc-800 p-3 space-y-2.5">
                    <div className="text-[11px] text-zinc-400">
                      Paste songs one per line, then tap <strong>Search Next Song</strong> to step through each one and pick the highest-quality version.
                    </div>
                    <div className="flex flex-col sm:flex-row gap-2">
                      <textarea
                        value={batchDraft}
                        onChange={(e) => setBatchDraft(e.target.value)}
                        rows={3}
                        placeholder={'Artist - Song 1\nArtist - Song 2\nArtist - Song 3'}
                        className="flex-1 min-w-0 px-3 py-2 rounded-xl bg-zinc-900 border border-zinc-800 text-[16px] sm:text-xs text-white focus:outline-none focus:border-emerald-500 resize-none"
                      />
                      <div className="flex sm:flex-col gap-2 shrink-0">
                        <button
                          type="button"
                          onClick={handleAddBatchLines}
                          className="px-3 py-2 rounded-xl bg-zinc-800 hover:bg-zinc-700 text-xs font-semibold text-white cursor-pointer"
                        >
                          Add Lines
                        </button>
                        {batchQueue.length > 0 && (
                          <button
                            type="button"
                            onClick={() => setBatchQueue([])}
                            className="px-3 py-2 rounded-xl bg-rose-500/10 text-rose-300 text-xs font-semibold cursor-pointer"
                          >
                            Clear
                          </button>
                        )}
                      </div>
                    </div>
                    {batchQueue.length > 0 && (
                      <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                        <span className="text-[11px] text-zinc-400 truncate">
                          Next: <strong className="text-white">{batchQueue[0]}</strong>
                        </span>
                        <button
                          type="button"
                          disabled={botBusy}
                          onClick={() => void handleSearchNextInQueue()}
                          className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-emerald-500 text-zinc-950 font-bold text-xs hover:bg-emerald-400 cursor-pointer shrink-0"
                        >
                          <Search className="w-3 h-3" /> Search Next Song ({batchQueue.length} left)
                        </button>
                      </div>
                    )}
                  </div>
                )}

                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    void handleSearchBot();
                  }}
                  className="flex gap-2"
                >
                  <input
                    value={queryInput}
                    onChange={(e) => setQueryInput(e.target.value)}
                    placeholder={
                      activeBot ? `Search song on @${activeBot}...` : 'Add a @bot above, then search...'
                    }
                    className="flex-1 min-w-0 px-3.5 py-2.5 rounded-xl bg-zinc-950 border border-zinc-800 text-[16px] sm:text-sm text-white focus:outline-none focus:border-sky-500"
                  />
                  <button
                    type="submit"
                    disabled={botBusy || !queryInput.trim()}
                    className="inline-flex items-center gap-1.5 px-4 py-2.5 rounded-xl bg-sky-500 text-zinc-950 font-bold text-xs hover:bg-sky-400 disabled:opacity-50 cursor-pointer shrink-0"
                  >
                    {botBusy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Search className="w-3.5 h-3.5" />}
                    <span>Search</span>
                  </button>
                  <button
                    type="button"
                    disabled={botBusy || !activeBot}
                    onClick={() => void loadBotHistory()}
                    title="Refresh bot chat"
                    className="p-2.5 rounded-xl bg-zinc-950 border border-zinc-800 text-zinc-400 hover:text-white cursor-pointer shrink-0"
                  >
                    <RefreshCw className={`w-4 h-4 ${botBusy ? 'animate-spin' : ''}`} />
                  </button>
                </form>
              </div>

              {/* Bot Chat Results */}
              <div className="space-y-2.5">
                {botMessages.length === 0 ? (
                  <div className="rounded-2xl bg-zinc-900/50 border border-zinc-800/70 p-8 text-center text-xs text-zinc-400">
                    {activeBot
                      ? `Search a song above to talk directly to @${activeBot} from PulseWrap.`
                      : 'Tap "+ Add @bot" to add your music bots and start downloading without leaving PulseWrap.'}
                  </div>
                ) : (
                  botMessages.map((msg) => {
                    const job = msg.audio ? jobByMsgKey.get(`${msg.chatId}:${msg.id}`) : undefined;
                    return (
                      <div
                        key={msg.id}
                        className={`rounded-2xl border p-3.5 space-y-2.5 ${
                          msg.isOutgoing
                            ? 'bg-sky-500/10 border-sky-500/20 ml-6 sm:ml-16'
                            : 'bg-zinc-900/85 border-zinc-800/90 mr-2 sm:mr-6'
                        }`}
                      >
                        {msg.audio && (
                          <div
                            className={`flex flex-col sm:flex-row sm:items-center justify-between gap-2.5 rounded-xl p-3 border ${
                              msg.audio.isBestQuality
                                ? 'bg-emerald-500/10 border-emerald-500/35'
                                : 'bg-zinc-950/70 border-zinc-800'
                            }`}
                          >
                            <div className="min-w-0 space-y-1">
                              <div className="flex items-center gap-1.5 flex-wrap">
                                <span className="text-sm font-semibold text-white truncate">
                                  {msg.audio.title}
                                </span>
                                <span
                                  className={`px-2 py-0.5 rounded-md text-[10px] font-bold border ${qualityClass(
                                    msg.audio.qualityLabel,
                                    msg.audio.isBestQuality
                                  )}`}
                                >
                                  {msg.audio.qualityLabel}
                                </span>
                                {msg.audio.isBestQuality && (
                                  <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-emerald-500/20 border border-emerald-500/35 text-[10px] font-bold text-emerald-300">
                                    <Sparkles className="w-2.5 h-2.5" /> Best Quality
                                  </span>
                                )}
                              </div>
                              <div className="text-[11px] text-zinc-400 truncate">
                                {msg.audio.performer}
                                {msg.audio.durationSec > 0 ? ` • ${formatDuration(msg.audio.durationSec)}` : ''}
                                {msg.audio.fileSize > 0 ? ` • ${formatBytes(msg.audio.fileSize)}` : ''}
                              </div>
                            </div>

                            {msg.audio.inLibrary ? (
                              <span className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-emerald-500/15 text-emerald-300 text-xs font-semibold shrink-0">
                                <CheckCircle2 className="w-3.5 h-3.5" /> In Library
                              </span>
                            ) : job && (job.status === 'downloading' || job.status === 'indexing' || job.status === 'queued') ? (
                              <span className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-sky-500/20 text-sky-200 text-xs font-semibold shrink-0">
                                <Loader2 className="w-3.5 h-3.5 animate-spin" />
                                {job.status === 'indexing' ? 'Indexing...' : `${job.percent}%`}
                              </span>
                            ) : (
                              <button
                                type="button"
                                onClick={() => void handleQueueDownload(msg.chatId, msg.id)}
                                className="inline-flex items-center justify-center gap-1.5 px-3.5 py-2 rounded-xl bg-emerald-500 text-zinc-950 text-xs font-bold hover:bg-emerald-400 active:scale-95 transition cursor-pointer shrink-0"
                              >
                                <Download className="w-3.5 h-3.5" /> Save to Library
                              </button>
                            )}
                          </div>
                        )}

                        {msg.text && (
                          <div className="text-xs text-zinc-200 whitespace-pre-wrap break-words leading-relaxed">
                            {msg.text}
                          </div>
                        )}

                        {msg.buttons.length > 0 && (
                          <div className="space-y-1.5 pt-1">
                            {msg.buttons.map((row, rIdx) => (
                              <div key={rIdx} className="flex flex-wrap gap-1.5">
                                {row.map((btn, bIdx) => {
                                  const key = `${msg.id}:${btn.dataBase64 || bIdx}`;
                                  const isHq = isHighQualityButton(btn.text);
                                  const busy = clickingKey === key;
                                  return (
                                    <button
                                      key={key}
                                      type="button"
                                      disabled={busy}
                                      onClick={() => void handleClickButton(msg, btn)}
                                      className={`flex-1 min-w-[120px] inline-flex items-center justify-center gap-1.5 px-3 py-2 rounded-xl text-[11px] font-semibold border transition cursor-pointer ${
                                        isHq
                                          ? 'bg-amber-500/15 border-amber-500/35 text-amber-200 hover:bg-amber-500/25'
                                          : 'bg-zinc-950 border-zinc-700/80 text-zinc-200 hover:bg-zinc-800 hover:text-white'
                                      }`}
                                    >
                                      {busy && <Loader2 className="w-3 h-3 animate-spin" />}
                                      <span className="truncate">{btn.text}</span>
                                    </button>
                                  );
                                })}
                              </div>
                            ))}
                          </div>
                        )}
                      </div>
                    );
                  })
                )}
              </div>
              {botChatId && botMessages.length > 0 && (
                <div className="text-[11px] text-zinc-500 text-center">
                  Showing latest {botMessages.length} messages in chat #{botChatId}
                </div>
              )}
            </div>
          ) : (
            /* Vault Sync Sub-Tab */
            <div className="rounded-2xl bg-zinc-900/80 border border-zinc-800/90 p-4 sm:p-5 space-y-4">
              <div className="space-y-1">
                <h3 className="text-sm font-semibold text-white">
                  Sync Saved Messages or Music Channel
                </h3>
                <p className="text-xs text-zinc-400">
                  Forward songs on your phone to Saved Messages or a private channel, and PulseWrap pulls them straight into <code className="text-zinc-300">~/Music/Telegram</code>.
                </p>
              </div>

              <div className="flex flex-col sm:flex-row gap-2.5">
                <select
                  value={selectedChatId ?? ''}
                  onChange={(e) => setSelectedChatId(Number(e.target.value) || null)}
                  className="flex-1 min-w-0 px-3 py-2.5 rounded-xl bg-zinc-950 border border-zinc-800 text-[16px] sm:text-sm text-white"
                >
                  {chats.length === 0 && <option value="">Loading chats...</option>}
                  {chats.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.title} ({c.type})
                    </option>
                  ))}
                </select>
                <select
                  value={syncLimit}
                  onChange={(e) => setSyncLimit(Number(e.target.value))}
                  className="sm:w-36 px-3 py-2.5 rounded-xl bg-zinc-950 border border-zinc-800 text-[16px] sm:text-sm text-white"
                >
                  <option value={50}>Last 50 msgs</option>
                  <option value={100}>Last 100 msgs</option>
                  <option value={200}>Last 200 msgs</option>
                </select>
                <button
                  type="button"
                  disabled={loadingChats}
                  onClick={() => void loadChats()}
                  className="inline-flex items-center justify-center gap-1.5 px-3 py-2.5 rounded-xl bg-zinc-950 border border-zinc-800 text-xs font-semibold text-zinc-300 hover:text-white cursor-pointer shrink-0"
                >
                  <RefreshCw className={`w-3.5 h-3.5 ${loadingChats ? 'animate-spin' : ''}`} />
                  Chats
                </button>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
                <label className="flex items-center gap-2 text-xs text-zinc-200 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={Boolean(status?.config.autoSyncEnabled && status.config.syncChatId === selectedChatId)}
                    onChange={(e) => void handleToggleAutoSync(e.target.checked)}
                    className="rounded accent-emerald-500"
                  />
                  <span>Auto-download new audio forwarded to this chat</span>
                </label>

                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    disabled={previewLoading || !selectedChatId}
                    onClick={() => void handlePreviewSync()}
                    className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-zinc-800 hover:bg-zinc-700 text-xs font-semibold text-white cursor-pointer"
                  >
                    {previewLoading ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Search className="w-3.5 h-3.5" />}
                    Scan Chat
                  </button>
                  <button
                    type="button"
                    disabled={Boolean(status?.syncProgress.running) || !selectedChatId}
                    onClick={() => void handleBulkSync()}
                    className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-emerald-500 text-zinc-950 font-bold text-xs hover:bg-emerald-400 disabled:opacity-50 cursor-pointer"
                  >
                    <Download className="w-3.5 h-3.5" />
                    Bulk Download All New{missingPreviewCount > 0 ? ` (${missingPreviewCount})` : ''}
                  </button>
                </div>
              </div>

              {status?.syncProgress.running && (
                <div className="rounded-xl bg-emerald-500/10 border border-emerald-500/25 p-3 space-y-1.5 text-xs">
                  <div className="flex items-center justify-between text-emerald-200">
                    <span className="truncate">
                      Syncing: <strong>{status.syncProgress.currentTitle || '...'}</strong>
                    </span>
                    <span className="font-mono shrink-0">
                      {status.syncProgress.done}/{status.syncProgress.total}
                    </span>
                  </div>
                  <div className="h-1.5 rounded-full bg-zinc-900 overflow-hidden">
                    <div
                      className="h-full bg-emerald-400 transition-all"
                      style={{
                        width: `${status.syncProgress.total > 0 ? Math.round(((status.syncProgress.done + status.syncProgress.failed) / status.syncProgress.total) * 100) : 0}%`
                      }}
                    />
                  </div>
                </div>
              )}

              {previewItems.length > 0 && (
                <div className="space-y-1.5 max-h-96 overflow-y-auto pr-0.5">
                  {previewItems.map((item) => (
                    <div
                      key={`${item.chatId}:${item.messageId}`}
                      className="flex items-center justify-between gap-2 px-3 py-2 rounded-xl bg-zinc-950/70 border border-zinc-800/80 text-xs min-w-0"
                    >
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-1.5 min-w-0">
                          <span className="text-white font-medium truncate">{item.title}</span>
                          <span className={`px-1.5 py-0.5 rounded text-[10px] font-bold border shrink-0 ${qualityClass(item.qualityLabel)}`}>
                            {item.qualityLabel}
                          </span>
                        </div>
                        <div className="text-[11px] text-zinc-500 truncate">
                          {item.performer} • {formatBytes(item.fileSize)}
                        </div>
                      </div>
                      {item.inLibrary ? (
                        <span className="text-[11px] font-semibold text-emerald-400 shrink-0">
                          Saved ✓
                        </span>
                      ) : (
                        <button
                          type="button"
                          onClick={() => void handleQueueDownload(item.chatId, item.messageId)}
                          className="px-2.5 py-1 rounded-lg bg-emerald-500/20 text-emerald-300 border border-emerald-500/30 text-[11px] font-semibold hover:bg-emerald-500/30 cursor-pointer shrink-0"
                        >
                          Download
                        </button>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
      )}
        </>
      )}
    </div>
  );
}
