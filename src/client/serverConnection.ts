const LEARNED_ENDPOINTS_KEY = 'pulsewrap_learned_endpoints';
const CUSTOM_ENDPOINTS_KEY = 'pulsewrap_custom_endpoints';
const ACTIVE_ENDPOINT_KEY = 'pulsewrap_active_endpoint';

interface HealthProbePayload {
  ok?: boolean;
  hostname?: string;
  lanIps?: string[];
  certIps?: string[];
  endpoints?: string[];
  httpPort?: number;
  httpsPort?: number;
}

export interface ServerConnectionInfo {
  reachable: boolean;
  /** Empty string when connected to window.location.origin, otherwise full origin like https://10.42.0.1:4583 */
  activeOrigin: string;
  /** Human-readable URL of the active server */
  activeUrl: string;
  /** Short network label for the status pill */
  label: string;
}

function normalizeOrigin(raw: string): string | null {
  const trimmed = raw.trim().replace(/\/+$/, '');
  if (!trimmed) return null;
  const withProto = /^https?:\/\//i.test(trimmed)
    ? trimmed
    : `${window.location.protocol}//${trimmed}`;
  try {
    const parsed = new URL(withProto);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    // Prevent Mixed Content blocks when PWA is loaded over HTTPS
    if (window.location.protocol === 'https:' && parsed.protocol !== 'https:') {
      return null;
    }
    return parsed.origin;
  } catch {
    return null;
  }
}

function isLocalhostPage(): boolean {
  const h = window.location.hostname;
  return h === '127.0.0.1' || h === 'localhost' || h === '::1';
}

export function isPublicDomainHost(hostname: string = window.location.hostname): boolean {
  const h = hostname.trim().toLowerCase();
  if (!h || h === 'localhost' || h === '127.0.0.1' || h === '::1' || h.endsWith('.local')) {
    return false;
  }
  const ipv4 = h.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4) {
    const a = Number(ipv4[1]);
    const b = Number(ipv4[2]);
    if (
      a === 127 ||
      a === 10 ||
      a === 100 ||
      (a === 192 && b === 168) ||
      (a === 172 && b >= 16 && b <= 31)
    ) {
      return false;
    }
  }
  return true;
}

function readUrlList(key: string): string[] {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return [];
    const arr = JSON.parse(raw);
    if (!Array.isArray(arr)) return [];
    return arr
      .map((item) => (typeof item === 'string' ? normalizeOrigin(item) : null))
      .filter((u): u is string => Boolean(u));
  } catch {
    return [];
  }
}

function writeUrlList(key: string, urls: string[]): void {
  try {
    localStorage.setItem(key, JSON.stringify(Array.from(new Set(urls))));
  } catch {
    // ignore storage errors
  }
}

export function describeOrigin(originUrl: string): string {
  try {
    const host = new URL(originUrl).hostname;
    if (host === '10.42.0.1' || host.startsWith('10.42.') || host.startsWith('172.20.10.')) {
      return 'Hotspot';
    }
    if (host === '127.0.0.1' || host === 'localhost' || host === '::1') {
      return 'Local';
    }
    if (host.startsWith('100.')) {
      return 'Tailscale';
    }
    if (isPublicDomainHost(host)) {
      return 'Cloud';
    }
    if (originUrl === window.location.origin) {
      return 'Home Wi-Fi';
    }
    return 'LAN Wi-Fi';
  } catch {
    return 'Home Wi-Fi';
  }
}

let activeOrigin = '';
let activeLabel = describeOrigin(window.location.origin);

// Restore last working origin on startup so first requests hit the right interface immediately
(() => {
  if (isLocalhostPage()) return;
  try {
    const saved = localStorage.getItem(ACTIVE_ENDPOINT_KEY);
    if (saved) {
      const norm = normalizeOrigin(saved);
      if (norm && norm !== window.location.origin) {
        activeOrigin = norm;
        activeLabel = describeOrigin(norm);
      }
    }
  } catch {
    // ignore
  }
})();

export function getActiveServerOrigin(): string {
  return activeOrigin;
}

export function getActiveServerUrl(): string {
  return activeOrigin || window.location.origin;
}

export function getActiveConnectionLabel(): string {
  return activeLabel;
}

export function apiUrl(path: string): string {
  if (/^https?:\/\//i.test(path)) return path;
  const normalizedPath = path.startsWith('/') ? path : `/${path}`;
  return activeOrigin ? `${activeOrigin}${normalizedPath}` : normalizedPath;
}

const authRequiredListeners = new Set<() => void>();

export function onAuthRequired(cb: () => void): () => void {
  authRequiredListeners.add(cb);
  return () => {
    authRequiredListeners.delete(cb);
  };
}

export function notifyAuthRequired(): void {
  for (const cb of authRequiredListeners) cb();
}

export function apiFetch(path: string, init?: RequestInit): Promise<Response> {
  return fetch(apiUrl(path), { credentials: 'include', ...init }).then((res) => {
    if (res.status === 401 && !path.startsWith('/api/auth/')) {
      void res
        .clone()
        .json()
        .then((j) => {
          if (j && j.authRequired) notifyAuthRequired();
        })
        .catch(() => {});
    }
    return res;
  });
}

export function getLearnedEndpoints(): string[] {
  return readUrlList(LEARNED_ENDPOINTS_KEY);
}

export function getCustomEndpoints(): string[] {
  return readUrlList(CUSTOM_ENDPOINTS_KEY);
}

export function addCustomEndpoint(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  // Auto-append default port if user enters just an IP or hostname (e.g. "10.42.0.1" or "192.168.1.50")
  let candidate = trimmed;
  if (!/^https?:\/\//i.test(candidate)) {
    const proto = window.location.protocol;
    const defaultPort = window.location.port || (proto === 'https:' ? '4583' : '4580');
    candidate = candidate.includes(':') ? `${proto}//${candidate}` : `${proto}//${candidate}:${defaultPort}`;
  }
  const normalized = normalizeOrigin(candidate);
  if (!normalized) return null;
  const current = getCustomEndpoints();
  if (!current.includes(normalized)) {
    writeUrlList(CUSTOM_ENDPOINTS_KEY, [...current, normalized]);
  }
  return normalized;
}

export function removeCustomEndpoint(url: string): void {
  const next = getCustomEndpoints().filter((u) => u !== url);
  writeUrlList(CUSTOM_ENDPOINTS_KEY, next);
}

function learnEndpointsFromHealth(health: HealthProbePayload): void {
  if (isLocalhostPage() || isPublicDomainHost(window.location.hostname)) return;
  const candidates: string[] = [...getLearnedEndpoints()];
  const isHttps = window.location.protocol === 'https:';
  const port = isHttps ? (health.httpsPort || 4583) : (health.httpPort || 4580);
  const proto = isHttps ? 'https:' : 'http:';

  if (Array.isArray(health.endpoints)) {
    for (const ep of health.endpoints) {
      const norm = normalizeOrigin(ep);
      if (norm) candidates.push(norm);
    }
  }
  const ips = [...(health.lanIps || []), ...(health.certIps || [])];
  for (const ip of ips) {
    if (!ip || ip.startsWith('127.')) continue;
    const norm = normalizeOrigin(`${proto}//${ip}:${port}`);
    if (norm) candidates.push(norm);
  }
  if (health.hostname) {
    const norm = normalizeOrigin(`${proto}//${health.hostname}.local:${port}`);
    if (norm) candidates.push(norm);
  }
  // Always keep default Omarchy/Linux hotspot gateway in learned list
  const hotspot = normalizeOrigin(`${proto}//10.42.0.1:${port}`);
  if (hotspot) candidates.push(hotspot);

  writeUrlList(LEARNED_ENDPOINTS_KEY, candidates);
}

function setActiveEndpoint(originUrl: string): void {
  activeOrigin = originUrl === window.location.origin ? '' : originUrl;
  activeLabel = describeOrigin(originUrl);
  try {
    if (activeOrigin) {
      localStorage.setItem(ACTIVE_ENDPOINT_KEY, activeOrigin);
    } else {
      localStorage.removeItem(ACTIVE_ENDPOINT_KEY);
    }
  } catch {
    // ignore
  }
}

async function probeOrigin(originUrl: string, timeoutMs: number): Promise<{ origin: string; health: HealthProbePayload }> {
  const res = await fetch(`${originUrl}/api/health?t=${Date.now()}`, {
    cache: 'no-store',
    credentials: 'include',
    signal: AbortSignal.timeout(timeoutMs)
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const health = (await res.json()) as HealthProbePayload;
  if (!health?.ok || typeof health.httpPort !== 'number') {
    throw new Error('Not a PulseWrap server');
  }
  return { origin: originUrl, health };
}

function buildCandidateOrigins(): string[] {
  const list: string[] = [];
  const push = (raw: string | null) => {
    if (!raw) return;
    const norm = normalizeOrigin(raw);
    if (norm && !list.includes(norm)) list.push(norm);
  };

  push(getActiveServerUrl());
  push(window.location.origin);

  // On localhost / E2E test servers, never fail over to another machine/port unless user explicitly added one
  if (isLocalhostPage()) {
    for (const custom of getCustomEndpoints()) push(custom);
    return list;
  }

  for (const custom of getCustomEndpoints()) push(custom);
  for (const learned of getLearnedEndpoints()) push(learned);

  const proto = window.location.protocol;
  const port = window.location.port || (proto === 'https:' ? '4583' : '4580');
  push(`${proto}//10.42.0.1:${port}`);
  return list;
}

let lastSubnetScanMs = 0;

function extractLanPrefixes(): string[] {
  const prefixes = new Set<string>();
  const sources = [
    window.location.hostname,
    ...getCustomEndpoints().map((u) => {
      try {
        return new URL(u).hostname;
      } catch {
        return '';
      }
    }),
    ...getLearnedEndpoints().map((u) => {
      try {
        return new URL(u).hostname;
      } catch {
        return '';
      }
    })
  ];

  for (const host of sources) {
    const m = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.\d{1,3}$/);
    if (!m) continue;
    const prefix = `${m[1]}.${m[2]}.${m[3]}.`;
    // Skip loopback and hotspot gateway (already probed directly)
    if (prefix.startsWith('127.') || prefix === '10.42.0.') continue;
    const a = Number(m[1]);
    const b = Number(m[2]);
    const isPrivate =
      a === 10 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31);
    if (isPrivate) {
      prefixes.add(prefix);
      if (prefixes.size >= 2) break;
    }
  }
  return Array.from(prefixes);
}

async function discoverOnKnownSubnets(
  alreadyTried: Set<string>
): Promise<{ origin: string; health: HealthProbePayload } | null> {
  const now = Date.now();
  if (now - lastSubnetScanMs < 30_000) return null;
  lastSubnetScanMs = now;

  const prefixes = extractLanPrefixes();
  if (!prefixes.length) return null;

  const proto = window.location.protocol;
  const port = window.location.port || (proto === 'https:' ? '4583' : '4580');

  const targets: string[] = [];
  for (const prefix of prefixes) {
    for (let last = 2; last <= 254; last++) {
      const origin = normalizeOrigin(`${proto}//${prefix}${last}:${port}`);
      if (origin && !alreadyTried.has(origin)) {
        targets.push(origin);
      }
    }
  }

  let found: { origin: string; health: HealthProbePayload } | null = null;
  const batchSize = 24;
  for (let i = 0; i < targets.length && !found && navigator.onLine; i += batchSize) {
    const batch = targets.slice(i, i + batchSize);
    try {
      found = await Promise.any(batch.map((originUrl) => probeOrigin(originUrl, 850)));
    } catch {
      // continue to next batch
    }
  }
  return found;
}

export async function discoverServerConnection(): Promise<ServerConnectionInfo> {
  if (!navigator.onLine) {
    return {
      reachable: false,
      activeOrigin,
      activeUrl: getActiveServerUrl(),
      label: activeLabel
    };
  }

  const candidates = buildCandidateOrigins();
  const primary = candidates[0];

  // Fast path: public domain (e.g. https://music.strawdev.xyz) — generous timeout, 1 retry, no LAN sweep
  if (isPublicDomainHost(window.location.hostname)) {
    const origin = window.location.origin;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const hit = await probeOrigin(origin, 6000);
        if (navigator.onLine) {
          setActiveEndpoint(hit.origin);
          return {
            reachable: true,
            activeOrigin,
            activeUrl: hit.origin,
            label: activeLabel
          };
        }
      } catch {
        // retry once on transient cellular/network hiccup
      }
    }
    return {
      reachable: false,
      activeOrigin: '',
      activeUrl: origin,
      label: 'Cloud'
    };
  }

  // Fast path: check currently active endpoint first
  if (primary) {
    try {
      const hit = await probeOrigin(primary, 1800);
      if (navigator.onLine) {
        setActiveEndpoint(hit.origin);
        learnEndpointsFromHealth(hit.health);
        return {
          reachable: true,
          activeOrigin,
          activeUrl: hit.origin,
          label: activeLabel
        };
      }
    } catch {
      // Fall through to parallel failover across all other known endpoints
    }
  }

  const fallbacks = candidates.slice(1);
  if (fallbacks.length > 0 && navigator.onLine) {
    try {
      const hit = await Promise.any(fallbacks.map((originUrl) => probeOrigin(originUrl, 2800)));
      if (navigator.onLine) {
        setActiveEndpoint(hit.origin);
        learnEndpointsFromHealth(hit.health);
        return {
          reachable: true,
          activeOrigin,
          activeUrl: hit.origin,
          label: activeLabel
        };
      }
    } catch {
      // No known endpoint is currently reachable
    }
  }

  // Last-resort /24 LAN subnet sweep to survive router DHCP IP changes
  if (!isLocalhostPage() && navigator.onLine) {
    const hit = await discoverOnKnownSubnets(new Set(candidates));
    if (hit && navigator.onLine) {
      setActiveEndpoint(hit.origin);
      learnEndpointsFromHealth(hit.health);
      return {
        reachable: true,
        activeOrigin,
        activeUrl: hit.origin,
        label: activeLabel
      };
    }
  }

  return {
    reachable: false,
    activeOrigin,
    activeUrl: getActiveServerUrl(),
    label: activeLabel
  };
}
