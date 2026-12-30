export interface ParsedProxy {
  rawLink: string;
  kind: 'mtproto' | 'socks5' | 'http';
  server: string;
  port: number;
  secret?: string;
  username?: string;
  password?: string;
  label: string;
}

/**
 * Normalizes a Telegram MTProto proxy secret (hex or base64/base64url)
 * to lowercase hexadecimal required by TDLib `proxyTypeMtproto`.
 */
export function normalizeMtprotoSecret(rawSecret: string): string | null {
  const cleaned = rawSecret.trim().replace(/^['"<>()[\]]+|['"<>()[\],.;]+$/g, '');
  if (!cleaned) return null;

  if (/^[0-9a-fA-F]+$/.test(cleaned) && cleaned.length >= 32 && cleaned.length % 2 === 0) {
    return cleaned.toLowerCase();
  }

  // Decode base64 / base64url (used by many t.me/proxy Fake-TLS links)
  const b64 = cleaned.replace(/-/g, '+').replace(/_/g, '/');
  if (!/^[A-Za-z0-9+/=]+$/.test(b64)) return null;
  const padded = b64 + '='.repeat((4 - (b64.length % 4)) % 4);
  try {
    const buf = Buffer.from(padded, 'base64');
    if (buf.length < 16) return null;
    return buf.toString('hex').toLowerCase();
  } catch {
    return null;
  }
}

function parsePort(raw: string | null): number | null {
  if (!raw) return null;
  const n = Number(raw.trim());
  if (!Number.isInteger(n) || n < 1 || n > 65535) return null;
  return n;
}

function makeLabel(kind: ParsedProxy['kind'], server: string, port: number, secret?: string): string {
  if (kind === 'mtproto') {
    const mode = secret?.startsWith('ee') ? 'Fake-TLS' : secret?.startsWith('dd') ? 'MTProto-dd' : 'MTProto';
    return `${mode} ${server}:${port}`;
  }
  return `${kind.toUpperCase()} ${server}:${port}`;
}

/**
 * Extracts and deduplicates MTProto (`tg://proxy`, `t.me/proxy`),
 * Telegram SOCKS (`tg://socks`, `t.me/socks`), and standard `socks5://` / `http(s)://` proxy links
 * from a single link or free-form multi-line text (e.g. a proxy channel post).
 */
export function parseProxyLinks(input: string): ParsedProxy[] {
  if (!input || !input.trim()) return [];
  const results: ParsedProxy[] = [];
  const seen = new Set<string>();

  const pushUnique = (entry: ParsedProxy) => {
    const key = `${entry.kind}:${entry.server.toLowerCase()}:${entry.port}:${entry.secret || entry.username || ''}`;
    if (seen.has(key)) return;
    seen.add(key);
    results.push(entry);
  };

  const stripTrailing = (s: string) => s.replace(/[),.;\]"'>]+$/, '');

  // 1. MTProto links: tg://proxy?... or https://t.me/proxy?... or t.me/proxy?...
  const mtprotoRe = /(?:tg:\/\/proxy|(?:https?:\/\/)?(?:www\.)?(?:t\.me|telegram\.me)\/proxy)\?[^\s<>"')]+/gi;
  for (const match of input.matchAll(mtprotoRe)) {
    const raw = stripTrailing(match[0]);
    const qIdx = raw.indexOf('?');
    if (qIdx < 0) continue;
    const params = new URLSearchParams(raw.slice(qIdx + 1));
    const server = (params.get('server') || '').trim();
    const port = parsePort(params.get('port'));
    const secretRaw = params.get('secret') || '';
    const secret = normalizeMtprotoSecret(secretRaw);
    if (!server || !port || !secret) continue;
    pushUnique({
      rawLink: raw,
      kind: 'mtproto',
      server,
      port,
      secret,
      label: makeLabel('mtproto', server, port, secret)
    });
  }

  // 2. Telegram SOCKS links: tg://socks?... or https://t.me/socks?...
  const tgSocksRe = /(?:tg:\/\/socks|(?:https?:\/\/)?(?:www\.)?(?:t\.me|telegram\.me)\/socks)\?[^\s<>"')]+/gi;
  for (const match of input.matchAll(tgSocksRe)) {
    const raw = stripTrailing(match[0]);
    const qIdx = raw.indexOf('?');
    if (qIdx < 0) continue;
    const params = new URLSearchParams(raw.slice(qIdx + 1));
    const server = (params.get('server') || '').trim();
    const port = parsePort(params.get('port'));
    const username = (params.get('user') || '').trim() || undefined;
    const password = (params.get('pass') || '').trim() || undefined;
    if (!server || !port) continue;
    pushUnique({
      rawLink: raw,
      kind: 'socks5',
      server,
      port,
      username,
      password,
      label: makeLabel('socks5', server, port)
    });
  }

  // 3. Standard proxy URLs: socks5://..., socks5h://..., http://..., https://...
  const urlRe = /\b(?:socks5h?|https?):\/\/[^\s<>"')]+/gi;
  for (const match of input.matchAll(urlRe)) {
    const raw = stripTrailing(match[0]);
    try {
      const parsed = new URL(raw);
      // Skip t.me/proxy or t.me/socks already handled above
      if (
        (parsed.hostname === 't.me' ||
          parsed.hostname === 'www.t.me' ||
          parsed.hostname === 'telegram.me') &&
        (parsed.pathname === '/proxy' || parsed.pathname === '/socks')
      ) {
        continue;
      }
      const isSocks = parsed.protocol.startsWith('socks');
      const server = parsed.hostname;
      const defaultPort = isSocks ? 1080 : parsed.protocol === 'https:' ? 443 : 8080;
      const port = parsed.port ? parsePort(parsed.port) : defaultPort;
      if (!server || !port) continue;
      const kind: ParsedProxy['kind'] = isSocks ? 'socks5' : 'http';
      const username = parsed.username ? decodeURIComponent(parsed.username) : undefined;
      const password = parsed.password ? decodeURIComponent(parsed.password) : undefined;
      pushUnique({
        rawLink: raw,
        kind,
        server,
        port,
        username,
        password,
        label: makeLabel(kind, server, port)
      });
    } catch {
      // ignore invalid URL
    }
  }

  return results;
}
