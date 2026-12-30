import React, { useCallback, useEffect, useState } from 'react';
import {
  Check,
  Cloud,
  Copy,
  Database,
  HardDrive,
  Loader2,
  Lock,
  LogOut,
  Play,
  RefreshCw,
  ShieldCheck,
  Square,
  Trash2,
  UploadCloud
} from 'lucide-react';
import type { StorageOverview } from '../types';
import { apiFetch } from '../serverConnection';

interface S3Preset {
  id: string;
  label: string;
  endpoint: string;
  region: string;
  forcePathStyle: boolean;
}

const S3_PRESETS: S3Preset[] = [
  {
    id: 'arvan',
    label: 'ArvanCloud (ir-central1)',
    endpoint: 'https://s3.ir-central1.arvanstorage.ir',
    region: 'ir-central1',
    forcePathStyle: true
  },
  {
    id: 'arvan-legacy',
    label: 'ArvanCloud (ir-thr-at1)',
    endpoint: 'https://s3.ir-thr-at1.arvanstorage.ir',
    region: 'ir-thr-at1',
    forcePathStyle: true
  },
  {
    id: 'parspack',
    label: 'Parspack S3',
    endpoint: 'https://c.parspack.net',
    region: 'us-east-1',
    forcePathStyle: true
  },
  {
    id: 'r2',
    label: 'Cloudflare R2',
    endpoint: 'https://<ACCOUNT_ID>.r2.cloudflarestorage.com',
    region: 'auto',
    forcePathStyle: true
  },
  {
    id: 'custom',
    label: 'Custom S3',
    endpoint: '',
    region: 'us-east-1',
    forcePathStyle: true
  }
];

interface MigrationStatus {
  running: boolean;
  total: number;
  completed: number;
  skipped: number;
  failed: number;
  bytesUploaded: number;
  currentTrack: string | null;
  lastError: string | null;
}

interface S3BackupItem {
  key: string;
  size: number;
  lastModified: string;
}

function fmtBytes(bytes: number): string {
  if (!bytes) return '0 MB';
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  if (bytes >= 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function CloudStorageCard({
  storageOverview,
  onReloadOverview,
  onNotify,
  onSignedOut,
  mode = 'all'
}: {
  storageOverview: StorageOverview | null;
  onReloadOverview: () => void;
  onNotify: (kind: 'success' | 'error' | 'info', text: string) => void;
  onSignedOut?: () => void;
  mode?: 'all' | 'cloud' | 'security';
}) {
  // S3 settings state
  const [s3Enabled, setS3Enabled] = useState(false);
  const [s3Endpoint, setS3Endpoint] = useState('https://s3.ir-central1.arvanstorage.ir');
  const [s3Region, setS3Region] = useState('ir-central1');
  const [s3Bucket, setS3Bucket] = useState('');
  const [s3AccessKeyId, setS3AccessKeyId] = useState('');
  const [s3SecretAccessKey, setS3SecretAccessKey] = useState('');
  const [s3SecretSet, setS3SecretSet] = useState(false);
  const [s3ForcePathStyle, setS3ForcePathStyle] = useState(true);
  const [s3StreamMode, setS3StreamMode] = useState<'redirect' | 'proxy'>('redirect');
  const [s3ProxyCacheMaxMb, setS3ProxyCacheMaxMb] = useState(512);
  const [s3DeleteLocalAfterUpload, setS3DeleteLocalAfterUpload] = useState(true);
  const [s3AutoBackupEnabled, setS3AutoBackupEnabled] = useState(true);
  const [s3LastBackupAt, setS3LastBackupAt] = useState('');
  const [disableLocalWatcher, setDisableLocalWatcher] = useState(false);

  const [savingS3, setSavingS3] = useState(false);
  const [testingS3, setTestingS3] = useState(false);
  const [testResult, setTestResult] = useState<{ ok: boolean; message: string } | null>(null);
  const [settingCors, setSettingCors] = useState(false);

  // Migration state
  const [deleteLocalOnMigrate, setDeleteLocalOnMigrate] = useState(true);
  const [migration, setMigration] = useState<MigrationStatus | null>(null);

  // Backups & Cache state
  const [backingUp, setBackingUp] = useState(false);
  const [backups, setBackups] = useState<S3BackupItem[]>([]);
  const [clearingCache, setClearingCache] = useState(false);

  // VPS Auth state
  const [authEnabled, setAuthEnabled] = useState(false);
  const [hasPassword, setHasPassword] = useState(false);
  const [apiToken, setApiToken] = useState('');
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [savingAuth, setSavingAuth] = useState(false);
  const [copiedSnippet, setCopiedSnippet] = useState(false);

  const loadConfig = useCallback(async () => {
    try {
      const [sRes, aRes, mRes] = await Promise.all([
        apiFetch('/api/settings', { cache: 'no-store' }),
        apiFetch('/api/auth/config', { cache: 'no-store' }),
        apiFetch('/api/storage/s3/migrate/status', { cache: 'no-store' })
      ]);
      if (sRes.ok) {
        const json = (await sRes.json()) as {
          settings: Record<string, unknown>;
          s3SecretAccessKeySet?: boolean;
        };
        const s = json.settings || {};
        setS3Enabled(Boolean(s.s3Enabled));
        setS3Endpoint(String(s.s3Endpoint || 'https://s3.ir-central1.arvanstorage.ir'));
        setS3Region(String(s.s3Region || 'ir-central1'));
        setS3Bucket(String(s.s3Bucket || ''));
        setS3AccessKeyId(String(s.s3AccessKeyId || ''));
        setS3SecretAccessKey(String(s.s3SecretAccessKey || ''));
        setS3SecretSet(Boolean(json.s3SecretAccessKeySet));
        setS3ForcePathStyle(s.s3ForcePathStyle !== false);
        setS3StreamMode(s.s3StreamMode === 'proxy' ? 'proxy' : 'redirect');
        setS3ProxyCacheMaxMb(Number(s.s3ProxyCacheMaxMb ?? 512));
        setS3DeleteLocalAfterUpload(s.s3DeleteLocalAfterUpload !== false);
        setS3AutoBackupEnabled(s.s3AutoBackupEnabled !== false);
        setS3LastBackupAt(String(s.s3LastBackupAt || ''));
        setDisableLocalWatcher(Boolean(s.disableLocalWatcher));
      }
      if (aRes.ok) {
        const aj = (await aRes.json()) as {
          authEnabled?: boolean;
          hasPassword?: boolean;
          apiToken?: string;
        };
        setAuthEnabled(Boolean(aj.authEnabled));
        setHasPassword(Boolean(aj.hasPassword));
        setApiToken(String(aj.apiToken || ''));
      }
      if (mRes.ok) {
        const mj = (await mRes.json()) as { status?: MigrationStatus };
        if (mj.status) setMigration(mj.status);
      }
    } catch {
      // offline
    }
  }, []);

  const loadBackups = useCallback(async () => {
    try {
      const res = await apiFetch('/api/storage/s3/backups', { cache: 'no-store' });
      if (res.ok) {
        const json = (await res.json()) as { backups?: S3BackupItem[] };
        setBackups(json.backups || []);
      }
    } catch {
      // ignore
    }
  }, []);

  useEffect(() => {
    void loadConfig();
  }, [loadConfig]);

  useEffect(() => {
    if (s3Enabled && s3Bucket) {
      void loadBackups();
    }
  }, [s3Enabled, s3Bucket, loadBackups]);

  useEffect(() => {
    if (!migration?.running) return;
    const timer = setInterval(() => {
      void apiFetch('/api/storage/s3/migrate/status', { cache: 'no-store' })
        .then((r) => (r.ok ? r.json() : null))
        .then((j: { status?: MigrationStatus } | null) => {
          if (j?.status) {
            setMigration(j.status);
            if (!j.status.running) {
              onReloadOverview();
              onNotify(
                j.status.failed > 0 ? 'info' : 'success',
                `Migration finished: ${j.status.completed} uploaded, ${j.status.skipped} skipped, ${j.status.failed} failed.`
              );
            }
          }
        })
        .catch(() => {});
    }, 1500);
    return () => clearInterval(timer);
  }, [migration?.running, onNotify, onReloadOverview]);

  const applyPreset = (p: S3Preset) => {
    if (p.endpoint) setS3Endpoint(p.endpoint);
    setS3Region(p.region);
    setS3ForcePathStyle(p.forcePathStyle);
    setTestResult(null);
  };

  const s3FormBody = () => ({
    s3Enabled,
    s3Endpoint: s3Endpoint.trim(),
    s3Region: s3Region.trim(),
    s3Bucket: s3Bucket.trim(),
    s3AccessKeyId: s3AccessKeyId.trim(),
    s3SecretAccessKey,
    s3ForcePathStyle,
    s3StreamMode,
    s3ProxyCacheMaxMb: Math.max(0, Math.round(Number(s3ProxyCacheMaxMb) || 0)),
    s3DeleteLocalAfterUpload,
    s3AutoBackupEnabled,
    disableLocalWatcher
  });

  const handleSaveS3 = async () => {
    setSavingS3(true);
    try {
      const res = await apiFetch('/api/settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(s3FormBody())
      });
      const json = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        error?: string;
        s3SecretAccessKeySet?: boolean;
      };
      if (!res.ok || !json.ok) {
        throw new Error(json.error || 'Failed to save S3 settings');
      }
      setS3SecretSet(Boolean(json.s3SecretAccessKeySet));
      onReloadOverview();
      onNotify('success', 'Saved S3 cloud storage settings!');
      if (s3Enabled && s3Bucket) void loadBackups();
    } catch (err) {
      onNotify('error', (err as Error).message);
    } finally {
      setSavingS3(false);
    }
  };

  const handleTestS3 = async () => {
    setTestingS3(true);
    setTestResult(null);
    try {
      const res = await apiFetch('/api/storage/s3/test', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(s3FormBody())
      });
      const json = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        latencyMs?: number;
        error?: string;
      };
      if (res.ok && json.ok) {
        setTestResult({ ok: true, message: `Connected in ${json.latencyMs}ms!` });
        onNotify('success', `S3 bucket reachable (${json.latencyMs}ms)!`);
      } else {
        setTestResult({ ok: false, message: json.error || 'Connection failed.' });
        onNotify('error', json.error || 'S3 connection failed.');
      }
    } catch (err) {
      setTestResult({ ok: false, message: (err as Error).message });
    } finally {
      setTestingS3(false);
    }
  };

  const handleConfigureCors = async () => {
    setSettingCors(true);
    try {
      const res = await apiFetch('/api/storage/s3/cors', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...s3FormBody(),
          origins: [window.location.origin]
        })
      });
      const json = (await res.json().catch(() => ({}))) as { ok?: boolean; error?: string };
      if (!res.ok || !json.ok) {
        throw new Error(json.error || 'Could not configure CORS');
      }
      onNotify('success', `CORS configured for ${window.location.origin}!`);
    } catch (err) {
      onNotify('error', (err as Error).message);
    } finally {
      setSettingCors(false);
    }
  };

  const handleStartMigration = async () => {
    try {
      const res = await apiFetch('/api/storage/s3/migrate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ deleteLocal: deleteLocalOnMigrate })
      });
      const json = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        error?: string;
        status?: MigrationStatus;
      };
      if (!res.ok || !json.ok) throw new Error(json.error || 'Failed to start migration');
      if (json.status) setMigration(json.status);
      onNotify('info', 'Started migrating local tracks to S3...');
    } catch (err) {
      onNotify('error', (err as Error).message);
    }
  };

  const handleStopMigration = async () => {
    const res = await apiFetch('/api/storage/s3/migrate/stop', { method: 'POST' });
    if (res.ok) {
      const json = (await res.json()) as { status?: MigrationStatus };
      if (json.status) setMigration(json.status);
      onNotify('info', 'Stopping migration after current track...');
    }
  };

  const handleBackupNow = async () => {
    setBackingUp(true);
    try {
      const res = await apiFetch('/api/storage/s3/backup', { method: 'POST' });
      const json = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        error?: string;
        dbBytes?: number;
        coversUploaded?: number;
        backupAt?: string;
      };
      if (!res.ok || !json.ok) throw new Error(json.error || 'Backup failed');
      if (json.backupAt) setS3LastBackupAt(json.backupAt);
      onReloadOverview();
      void loadBackups();
      onNotify(
        'success',
        `Backed up DB (${fmtBytes(json.dbBytes || 0)}) + ${json.coversUploaded || 0} new covers to S3!`
      );
    } catch (err) {
      onNotify('error', (err as Error).message);
    } finally {
      setBackingUp(false);
    }
  };

  const handleClearCache = async () => {
    setClearingCache(true);
    try {
      const res = await apiFetch('/api/storage/s3/cache/clear', { method: 'POST' });
      const json = (await res.json().catch(() => ({}))) as { freedBytes?: number; removed?: number };
      onReloadOverview();
      onNotify('success', `Cleared ${json.removed || 0} cached files (${fmtBytes(json.freedBytes || 0)} freed).`);
    } finally {
      setClearingCache(false);
    }
  };

  const handleSaveAuth = async (nextEnabled?: boolean, regenerateApiToken = false) => {
    setSavingAuth(true);
    try {
      const payload: Record<string, unknown> = {
        authEnabled: nextEnabled ?? authEnabled,
        currentPassword: currentPassword || undefined,
        newPassword: newPassword || undefined,
        regenerateApiToken
      };
      const res = await apiFetch('/api/auth/config', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
      const json = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        error?: string;
        authEnabled?: boolean;
        hasPassword?: boolean;
        apiToken?: string;
      };
      if (!res.ok || !json.ok) throw new Error(json.error || 'Could not update lock settings');
      setAuthEnabled(Boolean(json.authEnabled));
      setHasPassword(Boolean(json.hasPassword));
      setApiToken(String(json.apiToken || ''));
      setCurrentPassword('');
      setNewPassword('');
      onNotify(
        'success',
        regenerateApiToken
          ? 'Generated new MPRIS API token!'
          : json.authEnabled
            ? 'Passcode Lock enabled!'
            : 'Passcode Lock disabled.'
      );
    } catch (err) {
      onNotify('error', (err as Error).message);
    } finally {
      setSavingAuth(false);
    }
  };

  const handleSignOut = async () => {
    await apiFetch('/api/auth/logout', { method: 'POST' }).catch(() => {});
    onSignedOut?.();
  };

  const mprisSnippet = `PULSEWRAP_SERVER_URL=${window.location.origin} PULSEWRAP_API_TOKEN=${apiToken || '<token>'} npm run tracker`;
  const laptopSyncSnippet = `PULSEWRAP_SERVER_URL=${window.location.origin} PULSEWRAP_API_TOKEN=${apiToken || '<token>'} npm run sync:laptop`;
  const copyMprisSnippet = async () => {
    try {
      await navigator.clipboard.writeText(mprisSnippet);
      setCopiedSnippet(true);
      setTimeout(() => setCopiedSnippet(false), 2000);
      onNotify('success', 'Copied MPRIS daemon command!');
    } catch {
      onNotify('error', 'Could not copy to clipboard.');
    }
  };

  const localCount = storageOverview?.server.localCount ?? 0;
  const migrationPct =
    migration && migration.total > 0
      ? Math.round(((migration.completed + migration.skipped + migration.failed) / migration.total) * 100)
      : 0;

  const showCloud = mode === 'all' || mode === 'cloud';
  const showSecurity = mode === 'all' || mode === 'security';

  return (
    <div className="space-y-4">
      {/* Cloud Object Storage (ArvanCloud / Parspack / R2 / S3) */}
      {showCloud && (
      <div className="rounded-2xl bg-zinc-900/80 border border-zinc-800/90 p-4 sm:p-5 space-y-4 min-w-0">
        <div className="flex items-center justify-between gap-2 min-w-0">
          <div className="flex items-center gap-2.5 min-w-0">
            <Cloud className="w-4 h-4 text-sky-400 shrink-0" />
            <h3 className="text-sm sm:text-base font-semibold text-white truncate">
              Cloud Object Storage (ArvanCloud / S3)
            </h3>
          </div>
          <label className="inline-flex items-center gap-2 text-xs text-zinc-300 cursor-pointer shrink-0">
            <input
              type="checkbox"
              checked={s3Enabled}
              onChange={(e) => setS3Enabled(e.target.checked)}
              className="rounded accent-sky-500"
            />
            <span>Enabled</span>
          </label>
        </div>

        <p className="text-xs text-zinc-400">
          Store audio files in cheap S3 object storage (ArvanCloud, Parspack HDD, Cloudflare R2) so your VPS only keeps the tiny SQLite DB and covers (~45 MB RAM).
        </p>

        {/* Presets */}
        <div className="flex flex-wrap gap-1.5">
          {S3_PRESETS.map((p) => (
            <button
              key={p.id}
              type="button"
              onClick={() => applyPreset(p)}
              className={`px-2.5 py-1 rounded-lg text-[11px] font-medium border transition cursor-pointer ${
                s3Endpoint === p.endpoint && p.endpoint
                  ? 'bg-sky-500/20 border-sky-500/40 text-sky-200'
                  : 'bg-zinc-950/70 border-zinc-800 text-zinc-300 hover:border-zinc-700'
              }`}
            >
              {p.label}
            </button>
          ))}
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <div className="sm:col-span-2">
            <label className="block text-xs text-zinc-400 mb-1">S3 Endpoint URL</label>
            <input
              type="text"
              value={s3Endpoint}
              onChange={(e) => setS3Endpoint(e.target.value)}
              placeholder="https://s3.ir-central1.arvanstorage.ir"
              className="w-full px-3 py-2.5 rounded-xl bg-zinc-950 border border-zinc-800 text-[16px] sm:text-sm text-white"
            />
          </div>
          <div>
            <label className="block text-xs text-zinc-400 mb-1">Region</label>
            <input
              type="text"
              value={s3Region}
              onChange={(e) => setS3Region(e.target.value)}
              placeholder="ir-central1"
              className="w-full px-3 py-2.5 rounded-xl bg-zinc-950 border border-zinc-800 text-[16px] sm:text-sm text-white"
            />
          </div>
          <div>
            <label className="block text-xs text-zinc-400 mb-1">Bucket Name</label>
            <input
              type="text"
              value={s3Bucket}
              onChange={(e) => setS3Bucket(e.target.value)}
              placeholder="my-pulsewrap-music"
              className="w-full px-3 py-2.5 rounded-xl bg-zinc-950 border border-zinc-800 text-[16px] sm:text-sm text-white"
            />
          </div>
          <div>
            <label className="block text-xs text-zinc-400 mb-1">Access Key ID</label>
            <input
              type="text"
              value={s3AccessKeyId}
              onChange={(e) => setS3AccessKeyId(e.target.value)}
              placeholder="Access Key"
              autoComplete="off"
              className="w-full px-3 py-2.5 rounded-xl bg-zinc-950 border border-zinc-800 text-[16px] sm:text-sm text-white"
            />
          </div>
          <div>
            <label className="block text-xs text-zinc-400 mb-1">
              Secret Access Key {s3SecretSet && <span className="text-emerald-400">(saved)</span>}
            </label>
            <input
              type="password"
              value={s3SecretAccessKey}
              onChange={(e) => setS3SecretAccessKey(e.target.value)}
              placeholder={s3SecretSet ? 'Saved (leave unchanged)' : 'Secret Key'}
              autoComplete="new-password"
              className="w-full px-3 py-2.5 rounded-xl bg-zinc-950 border border-zinc-800 text-[16px] sm:text-sm text-white"
            />
          </div>
          <div>
            <label className="block text-xs text-zinc-400 mb-1">Streaming Mode</label>
            <select
              value={s3StreamMode}
              onChange={(e) => setS3StreamMode(e.target.value === 'proxy' ? 'proxy' : 'redirect')}
              className="w-full px-3 py-2.5 rounded-xl bg-zinc-950 border border-zinc-800 text-[16px] sm:text-sm text-white"
            >
              <option value="redirect">Direct Redirect (0 VPS bandwidth, needs CORS)</option>
              <option value="proxy">Proxy via VPS + LRU Cache (no CORS needed)</option>
            </select>
          </div>
          <div>
            <label className="block text-xs text-zinc-400 mb-1">VPS Proxy Cache Cap (MB, 0 = off)</label>
            <input
              type="number"
              min={0}
              max={51200}
              value={s3ProxyCacheMaxMb}
              onChange={(e) => setS3ProxyCacheMaxMb(Number(e.target.value))}
              className="w-full px-3 py-2.5 rounded-xl bg-zinc-950 border border-zinc-800 text-[16px] sm:text-sm text-white"
            />
          </div>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 text-xs text-zinc-300">
          <label className="inline-flex items-center gap-2 cursor-pointer">
            <input
              type="checkbox"
              checked={s3ForcePathStyle}
              onChange={(e) => setS3ForcePathStyle(e.target.checked)}
              className="rounded accent-sky-500"
            />
            <span>Force Path-Style (recommended for ArvanCloud/Parspack)</span>
          </label>
          <label className="inline-flex items-center gap-2 cursor-pointer">
            <input
              type="checkbox"
              checked={s3DeleteLocalAfterUpload}
              onChange={(e) => setS3DeleteLocalAfterUpload(e.target.checked)}
              className="rounded accent-sky-500"
            />
            <span>Delete local copy after S3 offload</span>
          </label>
          <label className="inline-flex items-center gap-2 cursor-pointer">
            <input
              type="checkbox"
              checked={s3AutoBackupEnabled}
              onChange={(e) => setS3AutoBackupEnabled(e.target.checked)}
              className="rounded accent-sky-500"
            />
            <span>Auto daily backup (SQLite DB + covers)</span>
          </label>
          <label className="inline-flex items-center gap-2 cursor-pointer">
            <input
              type="checkbox"
              checked={disableLocalWatcher}
              onChange={(e) => setDisableLocalWatcher(e.target.checked)}
              className="rounded accent-sky-500"
            />
            <span>Disable local folder watcher (VPS low-RAM mode)</span>
          </label>
        </div>

        {testResult && (
          <div
            className={`text-xs px-3 py-2 rounded-xl border ${
              testResult.ok
                ? 'bg-emerald-500/10 border-emerald-500/30 text-emerald-300'
                : 'bg-rose-500/10 border-rose-500/30 text-rose-300'
            }`}
          >
            {testResult.message}
          </div>
        )}

        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            onClick={() => void handleSaveS3()}
            disabled={savingS3}
            className="px-4 py-2 rounded-xl bg-sky-500 hover:bg-sky-400 disabled:opacity-50 text-white text-xs font-semibold flex items-center gap-1.5 cursor-pointer"
          >
            {savingS3 && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
            Save S3 Settings
          </button>
          <button
            type="button"
            onClick={() => void handleTestS3()}
            disabled={testingS3}
            className="px-3.5 py-2 rounded-xl bg-zinc-800 hover:bg-zinc-700 disabled:opacity-50 text-zinc-100 text-xs font-medium flex items-center gap-1.5 cursor-pointer"
          >
            {testingS3 ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <RefreshCw className="w-3.5 h-3.5" />}
            Test Connection
          </button>
          <button
            type="button"
            onClick={() => void handleConfigureCors()}
            disabled={settingCors}
            className="px-3.5 py-2 rounded-xl bg-zinc-800 hover:bg-zinc-700 disabled:opacity-50 text-zinc-100 text-xs font-medium flex items-center gap-1.5 cursor-pointer"
          >
            {settingCors ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <ShieldCheck className="w-3.5 h-3.5" />}
            Auto-Configure CORS
          </button>
        </div>

        {/* Migrate Local -> S3 */}
        <div className="rounded-xl bg-zinc-950/70 border border-zinc-800/80 p-3.5 space-y-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <UploadCloud className="w-4 h-4 text-sky-400 shrink-0" />
              <span className="text-xs font-semibold text-white">
                Migrate Local Library → S3 ({localCount} local tracks)
              </span>
            </div>
            {migration?.running ? (
              <button
                type="button"
                onClick={() => void handleStopMigration()}
                className="px-3 py-1.5 rounded-lg bg-rose-500/20 border border-rose-500/40 text-rose-300 text-[11px] font-medium flex items-center gap-1 cursor-pointer"
              >
                <Square className="w-3 h-3" /> Stop
              </button>
            ) : (
              <button
                type="button"
                onClick={() => void handleStartMigration()}
                disabled={!storageOverview?.server.s3Enabled || localCount === 0}
                className="px-3 py-1.5 rounded-lg bg-sky-500/20 border border-sky-500/40 text-sky-200 disabled:opacity-40 text-[11px] font-medium flex items-center gap-1 cursor-pointer"
              >
                <Play className="w-3 h-3" /> Migrate Now
              </button>
            )}
          </div>
          <label className="inline-flex items-center gap-2 text-[11px] text-zinc-400 cursor-pointer">
            <input
              type="checkbox"
              checked={deleteLocalOnMigrate}
              onChange={(e) => setDeleteLocalOnMigrate(e.target.checked)}
              className="rounded accent-sky-500"
            />
            <span>Delete local audio file after verified S3 upload (keeps stats, playlists & lyrics)</span>
          </label>
          {migration && (migration.running || migration.total > 0) && (
            <div className="space-y-1.5">
              <div className="h-1.5 w-full rounded-full bg-zinc-800 overflow-hidden">
                <div
                  className="h-full bg-sky-400 transition-all"
                  style={{ width: `${migrationPct}%` }}
                />
              </div>
              <div className="text-[11px] text-zinc-400 flex flex-wrap justify-between gap-2">
                <span>
                  {migration.completed} uploaded • {migration.skipped} skipped • {migration.failed} failed
                  {migration.currentTrack ? ` — ${migration.currentTrack}` : ''}
                </span>
                <span className="tabular-nums">{fmtBytes(migration.bytesUploaded)}</span>
              </div>
              {migration.lastError && (
                <div className="text-[11px] text-rose-400 truncate">{migration.lastError}</div>
              )}
            </div>
          )}
        </div>

        {/* S3 Backups & Stream Cache */}
        <div className="rounded-xl bg-zinc-950/70 border border-zinc-800/80 p-3.5 space-y-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Database className="w-4 h-4 text-emerald-400 shrink-0" />
              <div className="min-w-0">
                <div className="text-xs font-semibold text-white">S3 Vault Backups & Stream Cache</div>
                <div className="text-[11px] text-zinc-400">
                  Last backup: {s3LastBackupAt ? new Date(s3LastBackupAt).toLocaleString() : 'Never'}
                  {' • '}Cache: {fmtBytes(storageOverview?.server.proxyCacheBytes || 0)} ({storageOverview?.server.proxyCacheCount || 0} files)
                </div>
              </div>
            </div>
            <div className="flex flex-wrap gap-1.5">
              <button
                type="button"
                onClick={() => void handleBackupNow()}
                disabled={backingUp || !storageOverview?.server.s3Enabled}
                className="px-3 py-1.5 rounded-lg bg-emerald-500/20 border border-emerald-500/40 text-emerald-200 disabled:opacity-40 text-[11px] font-medium flex items-center gap-1 cursor-pointer"
              >
                {backingUp && <Loader2 className="w-3 h-3 animate-spin" />}
                Backup Now
              </button>
              <button
                type="button"
                onClick={() => void handleClearCache()}
                disabled={clearingCache || !(storageOverview?.server.proxyCacheCount || 0)}
                className="px-3 py-1.5 rounded-lg bg-zinc-800 hover:bg-zinc-700 disabled:opacity-40 text-zinc-200 text-[11px] font-medium flex items-center gap-1 cursor-pointer"
              >
                <Trash2 className="w-3 h-3" /> Clear Cache
              </button>
            </div>
          </div>
          {backups.length > 0 && (
            <div className="space-y-1 max-h-28 overflow-y-auto pt-1 border-t border-zinc-800/70">
              {backups.slice(0, 8).map((b) => (
                <div key={b.key} className="flex items-center justify-between text-[11px] text-zinc-400 gap-2">
                  <span className="truncate font-mono">{b.key.replace('backups/', '')}</span>
                  <span className="tabular-nums shrink-0">{fmtBytes(b.size)}</span>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
      )}

      {/* VPS Security & Passcode Lock */}
      {showSecurity && (
      <div className="rounded-2xl bg-zinc-900/80 border border-zinc-800/90 p-4 sm:p-5 space-y-3.5 min-w-0">
        <div className="flex items-center justify-between gap-2 min-w-0">
          <div className="flex items-center gap-2.5 min-w-0">
            <Lock className="w-4 h-4 text-amber-400 shrink-0" />
            <h3 className="text-sm sm:text-base font-semibold text-white truncate">
              VPS Security & Passcode Lock
            </h3>
          </div>
          <span
            className={`text-[11px] font-medium px-2 py-0.5 rounded-full ${
              authEnabled
                ? 'bg-emerald-500/15 text-emerald-300 border border-emerald-500/30'
                : 'bg-zinc-800 text-zinc-400'
            }`}
          >
            {authEnabled ? 'Locked' : 'Open (LAN)'}
          </span>
        </div>
        <p className="text-xs text-zinc-400">
          Required when hosting PulseWrap on a public domain. Uses an HttpOnly session cookie so iOS Safari audio streaming works seamlessly.
        </p>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          {authEnabled && hasPassword && (
            <div>
              <label className="block text-xs text-zinc-400 mb-1">Current Password</label>
              <input
                type="password"
                value={currentPassword}
                onChange={(e) => setCurrentPassword(e.target.value)}
                placeholder="Current password"
                autoComplete="current-password"
                className="w-full px-3 py-2.5 rounded-xl bg-zinc-950 border border-zinc-800 text-[16px] sm:text-sm text-white"
              />
            </div>
          )}
          <div>
            <label className="block text-xs text-zinc-400 mb-1">
              {hasPassword ? 'New Password (optional)' : 'Set Password (min 4 chars)'}
            </label>
            <input
              type="password"
              value={newPassword}
              onChange={(e) => setNewPassword(e.target.value)}
              placeholder="Choose a strong passcode"
              autoComplete="new-password"
              className="w-full px-3 py-2.5 rounded-xl bg-zinc-950 border border-zinc-800 text-[16px] sm:text-sm text-white"
            />
          </div>
        </div>

        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            onClick={() => void handleSaveAuth(true)}
            disabled={savingAuth}
            className="px-4 py-2 rounded-xl bg-amber-500 hover:bg-amber-400 disabled:opacity-50 text-zinc-950 text-xs font-semibold flex items-center gap-1.5 cursor-pointer"
          >
            {savingAuth && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
            {authEnabled ? 'Update Password' : 'Enable Passcode Lock'}
          </button>
          {authEnabled && (
            <>
              <button
                type="button"
                onClick={() => void handleSaveAuth(false)}
                disabled={savingAuth}
                className="px-3.5 py-2 rounded-xl bg-zinc-800 hover:bg-zinc-700 text-zinc-200 text-xs font-medium cursor-pointer"
              >
                Disable Lock
              </button>
              <button
                type="button"
                onClick={() => void handleSignOut()}
                className="px-3.5 py-2 rounded-xl bg-zinc-800 hover:bg-zinc-700 text-zinc-200 text-xs font-medium flex items-center gap-1.5 cursor-pointer"
              >
                <LogOut className="w-3.5 h-3.5" /> Sign Out
              </button>
            </>
          )}
        </div>

        {/* Linux MPRIS Remote Token */}
        <div className="rounded-xl bg-zinc-950/70 border border-zinc-800/80 p-3 space-y-2">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-1.5 text-xs font-semibold text-white">
              <HardDrive className="w-3.5 h-3.5 text-indigo-400" />
              <span>Linux MPRIS Remote Token</span>
            </div>
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => void copyMprisSnippet()}
                className="px-2.5 py-1 rounded-lg bg-zinc-800 hover:bg-zinc-700 text-[11px] text-zinc-200 flex items-center gap-1 cursor-pointer"
              >
                {copiedSnippet ? <Check className="w-3 h-3 text-emerald-400" /> : <Copy className="w-3 h-3" />}
                Copy Command
              </button>
              <button
                type="button"
                onClick={() => void handleSaveAuth(authEnabled, true)}
                className="px-2.5 py-1 rounded-lg bg-zinc-800 hover:bg-zinc-700 text-[11px] text-zinc-200 cursor-pointer"
              >
                Regenerate
              </button>
            </div>
          </div>
          <code className="block text-[11px] text-zinc-400 bg-zinc-900/90 rounded-lg px-2.5 py-2 break-all">
            {mprisSnippet}
          </code>
          <div className="pt-1 flex items-center justify-between gap-2">
            <span className="text-[11px] font-semibold text-zinc-300">Laptop Auto-Sync Daemon</span>
            <button
              type="button"
              onClick={() => {
                void navigator.clipboard.writeText(laptopSyncSnippet).then(
                  () => onNotify('success', 'Copied laptop auto-sync command!'),
                  () => onNotify('error', 'Could not copy to clipboard.')
                );
              }}
              className="px-2 py-0.5 rounded-md bg-zinc-800 hover:bg-zinc-700 text-[10px] text-zinc-200 flex items-center gap-1 cursor-pointer"
            >
              <Copy className="w-2.5 h-2.5" /> Copy
            </button>
          </div>
          <code className="block text-[11px] text-zinc-400 bg-zinc-900/90 rounded-lg px-2.5 py-2 break-all">
            {laptopSyncSnippet}
          </code>
        </div>
      </div>
      )}
    </div>
  );
}
