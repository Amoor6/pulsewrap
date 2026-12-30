import http, { type Agent } from 'node:http';
import https from 'node:https';
import { SocksProxyAgent } from 'socks-proxy-agent';
import { HttpsProxyAgent } from 'https-proxy-agent';
import { loadSettings } from './config.js';

export interface ProxyFetchOptions {
  timeoutMs?: number;
  headers?: Record<string, string>;
  useProxy?: boolean;
  proxyUrl?: string;
}

export interface ProxyFetchResult {
  ok: boolean;
  status: number;
  headers: Record<string, string | string[] | undefined>;
  buffer: Buffer;
}

export function createProxyAgent(proxyUrl?: string): Agent | undefined {
  const trimmed = (proxyUrl || '').trim();
  if (!trimmed) return undefined;
  if (trimmed.startsWith('socks')) {
    return new SocksProxyAgent(trimmed);
  }
  return new HttpsProxyAgent(trimmed);
}

export function getConfiguredProxyAgent(): Agent | undefined {
  try {
    const settings = loadSettings();
    return createProxyAgent(settings.telegramProxyUrl);
  } catch {
    return undefined;
  }
}

function requestWithAgent(
  urlStr: string,
  agent: Agent,
  timeoutMs: number,
  headers: Record<string, string>,
  redirectsLeft = 3
): Promise<ProxyFetchResult> {
  return new Promise((resolve, reject) => {
    let parsed: URL;
    try {
      parsed = new URL(urlStr);
    } catch (err) {
      reject(err);
      return;
    }

    const client = parsed.protocol === 'http:' ? http : https;
    let settled = false;
    const finishResolve = (val: ProxyFetchResult) => {
      if (settled) return;
      settled = true;
      resolve(val);
    };
    const finishReject = (err: unknown) => {
      if (settled) return;
      settled = true;
      reject(err);
    };

    const req = client.get(
      {
        hostname: parsed.hostname,
        port: parsed.port || (parsed.protocol === 'http:' ? 80 : 443),
        path: `${parsed.pathname}${parsed.search}`,
        headers,
        agent,
        timeout: timeoutMs
      },
      (res) => {
        const status = res.statusCode || 0;
        const location = res.headers.location;
        if (
          redirectsLeft > 0 &&
          location &&
          (status === 301 || status === 302 || status === 303 || status === 307 || status === 308)
        ) {
          res.resume();
          const nextUrl = new URL(location, parsed).toString();
          requestWithAgent(nextUrl, agent, timeoutMs, headers, redirectsLeft - 1).then(
            finishResolve,
            finishReject
          );
          return;
        }

        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          finishResolve({
            ok: status >= 200 && status < 300,
            status,
            headers: res.headers as Record<string, string | string[] | undefined>,
            buffer: Buffer.concat(chunks)
          });
        });
        res.on('error', finishReject);
        res.on('aborted', () => finishReject(new Error('Response aborted')));
      }
    );

    req.on('timeout', () => {
      req.destroy(new Error('Proxy request timeout'));
    });
    req.on('error', finishReject);
  });
}

async function directFetchBuffer(
  url: string,
  timeoutMs: number,
  headers: Record<string, string>
): Promise<ProxyFetchResult> {
  const res = await fetch(url, {
    headers,
    signal: AbortSignal.timeout(timeoutMs)
  });
  const ab = await res.arrayBuffer();
  const hdrs: Record<string, string | string[] | undefined> = {};
  res.headers.forEach((v, k) => {
    hdrs[k.toLowerCase()] = v;
  });
  return {
    ok: res.ok,
    status: res.status,
    headers: hdrs,
    buffer: Buffer.from(ab)
  };
}

export async function proxyFetchBuffer(
  url: string,
  opts: ProxyFetchOptions = {}
): Promise<ProxyFetchResult> {
  const timeoutMs = opts.timeoutMs ?? 5000;
  const headers = opts.headers ?? {};
  const useProxy = opts.useProxy !== false;

  if (useProxy) {
    let agent: Agent | undefined;
    if (opts.proxyUrl?.trim()) {
      try {
        agent = createProxyAgent(opts.proxyUrl);
      } catch {
        agent = undefined;
      }
    } else {
      agent = getConfiguredProxyAgent();
    }
    if (agent) {
      try {
        return await requestWithAgent(url, agent, timeoutMs, headers);
      } catch {
        // Fallback once to direct fetch if proxy is temporarily unavailable
        return directFetchBuffer(url, timeoutMs, headers);
      }
    }
  }

  return directFetchBuffer(url, timeoutMs, headers);
}

export async function proxyFetchJson<T>(
  url: string,
  opts: ProxyFetchOptions = {}
): Promise<{ ok: boolean; status: number; data: T | null }> {
  const res = await proxyFetchBuffer(url, opts);
  if (!res.ok) {
    return { ok: false, status: res.status, data: null };
  }
  const text = res.buffer.toString('utf8');
  const data = JSON.parse(text) as T;
  return { ok: true, status: res.status, data };
}
