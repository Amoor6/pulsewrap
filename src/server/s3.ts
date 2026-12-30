import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import {
  COVERS_DIR,
  STREAM_CACHE_DIR,
  loadSettings,
  saveSettings,
  type AppSettings
} from './config.js';
import { db } from './db.js';

export interface S3Config {
  s3Enabled?: boolean;
  s3Endpoint: string;
  s3Region: string;
  s3Bucket: string;
  s3AccessKeyId: string;
  s3SecretAccessKey: string;
  s3ForcePathStyle: boolean;
  s3PublicBaseUrl?: string;
}

const MIME_BY_EXT: Record<string, string> = {
  '.mp3': 'audio/mpeg',
  '.flac': 'audio/flac',
  '.m4a': 'audio/mp4',
  '.aac': 'audio/aac',
  '.ogg': 'audio/ogg',
  '.opus': 'audio/opus',
  '.wav': 'audio/wav',
  '.webm': 'audio/webm'
};

function mimeFromExt(ext: string): string {
  const norm = ext.startsWith('.') ? ext.toLowerCase() : `.${ext.toLowerCase()}`;
  return MIME_BY_EXT[norm] || 'audio/mpeg';
}

function getS3Config(override?: Partial<S3Config>): S3Config {
  const s = loadSettings();
  return {
    s3Enabled: override?.s3Enabled ?? s.s3Enabled,
    s3Endpoint: (override?.s3Endpoint ?? s.s3Endpoint ?? '').trim().replace(/\/+$/, ''),
    s3Region: (override?.s3Region ?? s.s3Region ?? 'us-east-1').trim() || 'us-east-1',
    s3Bucket: (override?.s3Bucket ?? s.s3Bucket ?? '').trim(),
    s3AccessKeyId: (override?.s3AccessKeyId ?? s.s3AccessKeyId ?? '').trim(),
    s3SecretAccessKey: (override?.s3SecretAccessKey ?? s.s3SecretAccessKey ?? '').trim(),
    s3ForcePathStyle: override?.s3ForcePathStyle ?? s.s3ForcePathStyle ?? true,
    s3PublicBaseUrl: (override?.s3PublicBaseUrl ?? s.s3PublicBaseUrl ?? '').trim().replace(/\/+$/, '')
  };
}

export function isS3Configured(settings?: Partial<AppSettings>): boolean {
  const s = settings ?? loadSettings();
  return Boolean(
    s.s3Enabled &&
      s.s3Endpoint?.trim() &&
      s.s3Bucket?.trim() &&
      s.s3AccessKeyId?.trim() &&
      s.s3SecretAccessKey?.trim()
  );
}

export function buildAudioObjectKey(fileHash: string, ext: string): string {
  const rawExt = (ext || '.mp3').toLowerCase().trim();
  const safeExt = (rawExt.startsWith('.') ? rawExt : `.${rawExt}`).replace(/[^a-z0-9.]/g, '') || '.mp3';
  const safeHash = fileHash.toLowerCase().replace(/[^a-f0-9]/g, '');
  return `audio/${safeHash}${safeExt}`;
}

export function encodeS3PathSegment(segment: string): string {
  return encodeURIComponent(segment).replace(/[!'()*]/g, (ch) =>
    `%${ch.charCodeAt(0).toString(16).toUpperCase()}`
  );
}

function encodeS3Key(key: string): string {
  return key
    .replace(/^\/+/, '')
    .split('/')
    .map(encodeS3PathSegment)
    .join('/');
}

function sha256Hex(data: string | Buffer): string {
  return crypto.createHash('sha256').update(data).digest('hex');
}

function hmacSha256(key: string | Buffer, data: string): Buffer {
  return crypto.createHmac('sha256', key).update(data, 'utf8').digest();
}

function toAmzDate(date: Date): { amzDate: string; dateStamp: string } {
  const iso = date.toISOString().replace(/[:-]|\.\d{3}/g, '');
  return {
    amzDate: iso,
    dateStamp: iso.slice(0, 8)
  };
}

function deriveSigningKey(secretAccessKey: string, dateStamp: string, region: string): Buffer {
  const kDate = hmacSha256(`AWS4${secretAccessKey}`, dateStamp);
  const kRegion = hmacSha256(kDate, region);
  const kService = hmacSha256(kRegion, 's3');
  return hmacSha256(kService, 'aws4_request');
}

function canonicalQueryString(params: Array<[string, string]>): string {
  return params
    .map(([k, v]) => [encodeS3PathSegment(k), encodeS3PathSegment(v)] as const)
    .sort((a, b) => (a[0] === b[0] ? a[1].localeCompare(b[1]) : a[0].localeCompare(b[0])))
    .map(([k, v]) => `${k}=${v}`)
    .join('&');
}

export function buildObjectUrl(
  cfg: S3Config,
  key: string,
  query?: Record<string, string | undefined>
): URL {
  const baseEndpoint = cfg.s3Endpoint.replace(/\/+$/, '');
  const endpointUrl = new URL(baseEndpoint);
  const basePath = endpointUrl.pathname.replace(/\/+$/, '');
  const encodedKey = encodeS3Key(key);
  const bucket = cfg.s3Bucket.trim();

  if (cfg.s3ForcePathStyle) {
    const parts = [basePath, encodeS3PathSegment(bucket)];
    if (encodedKey) parts.push(encodedKey);
    endpointUrl.pathname = parts.join('/').replace(/\/{2,}/g, '/') || '/';
  } else {
    endpointUrl.hostname = `${bucket}.${endpointUrl.hostname}`;
    endpointUrl.pathname = encodedKey ? `${basePath}/${encodedKey}`.replace(/\/{2,}/g, '/') : basePath || '/';
  }

  if (query) {
    for (const [k, v] of Object.entries(query)) {
      if (v !== undefined) endpointUrl.searchParams.set(k, v);
    }
  }
  return endpointUrl;
}

export function signS3Headers(opts: {
  method: string;
  url: URL;
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
  payloadHash: string;
  extraHeaders?: Record<string, string>;
  now?: Date;
}): Record<string, string> {
  const { amzDate, dateStamp } = toAmzDate(opts.now ?? new Date());
  const headers: Record<string, string> = {
    host: opts.url.host,
    'x-amz-date': amzDate,
    'x-amz-content-sha256': opts.payloadHash
  };
  if (opts.extraHeaders) {
    for (const [k, v] of Object.entries(opts.extraHeaders)) {
      if (v !== undefined && v !== '') {
        headers[k.toLowerCase()] = v.trim();
      }
    }
  }

  const sortedHeaderKeys = Object.keys(headers).sort();
  const canonicalHeaders = sortedHeaderKeys
    .map((k) => `${k}:${headers[k].replace(/\s+/g, ' ').trim()}\n`)
    .join('');
  const signedHeaders = sortedHeaderKeys.join(';');

  const queryPairs: Array<[string, string]> = [];
  opts.url.searchParams.forEach((v, k) => queryPairs.push([k, v]));
  const canonicalUri = opts.url.pathname || '/';
  const canonicalRequest = [
    opts.method.toUpperCase(),
    canonicalUri,
    canonicalQueryString(queryPairs),
    canonicalHeaders,
    signedHeaders,
    opts.payloadHash
  ].join('\n');

  const scope = `${dateStamp}/${opts.region}/s3/aws4_request`;
  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    scope,
    sha256Hex(canonicalRequest)
  ].join('\n');

  const signingKey = deriveSigningKey(opts.secretAccessKey, dateStamp, opts.region);
  const signature = crypto
    .createHmac('sha256', signingKey)
    .update(stringToSign, 'utf8')
    .digest('hex');

  const out: Record<string, string> = {
    ...headers,
    authorization: `AWS4-HMAC-SHA256 Credential=${opts.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`
  };
  delete out.host;
  return out;
}

export function createPresignedGetUrl(
  cfgInput: Partial<S3Config>,
  key: string,
  expiresSec = 3600,
  now?: Date
): string {
  const cfg = getS3Config(cfgInput);
  const url = buildObjectUrl(cfg, key);
  const { amzDate, dateStamp } = toAmzDate(now ?? new Date());
  const scope = `${dateStamp}/${cfg.s3Region}/s3/aws4_request`;
  const clampedExpires = Math.max(60, Math.min(604800, Math.floor(expiresSec)));

  const queryPairs: Array<[string, string]> = [
    ['X-Amz-Algorithm', 'AWS4-HMAC-SHA256'],
    ['X-Amz-Credential', `${cfg.s3AccessKeyId}/${scope}`],
    ['X-Amz-Date', amzDate],
    ['X-Amz-Expires', String(clampedExpires)],
    ['X-Amz-SignedHeaders', 'host']
  ];
  const canonicalQs = canonicalQueryString(queryPairs);
  const canonicalHeaders = `host:${url.host}\n`;
  const canonicalRequest = [
    'GET',
    url.pathname || '/',
    canonicalQs,
    canonicalHeaders,
    'host',
    'UNSIGNED-PAYLOAD'
  ].join('\n');

  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    scope,
    sha256Hex(canonicalRequest)
  ].join('\n');

  const signingKey = deriveSigningKey(cfg.s3SecretAccessKey, dateStamp, cfg.s3Region);
  const signature = crypto
    .createHmac('sha256', signingKey)
    .update(stringToSign, 'utf8')
    .digest('hex');

  return `${url.origin}${url.pathname}?${canonicalQs}&X-Amz-Signature=${signature}`;
}

function decodeXmlEntities(text: string): string {
  return text
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

function escapeXml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function extractXmlTag(xml: string, tag: string): string | null {
  const m = xml.match(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`, 'i'));
  return m ? decodeXmlEntities(m[1].trim()) : null;
}

export async function testS3Connection(override?: Partial<S3Config>): Promise<{
  ok: boolean;
  latencyMs: number;
  endpoint: string;
  bucket: string;
  region: string;
  error?: string;
}> {
  const cfg = getS3Config(override);
  const started = Date.now();
  if (!cfg.s3Endpoint || !cfg.s3Bucket || !cfg.s3AccessKeyId || !cfg.s3SecretAccessKey) {
    return {
      ok: false,
      latencyMs: 0,
      endpoint: cfg.s3Endpoint,
      bucket: cfg.s3Bucket,
      region: cfg.s3Region,
      error: 'Endpoint, bucket, access key, and secret key are all required.'
    };
  }

  try {
    const url = buildObjectUrl(cfg, '', { 'list-type': '2', 'max-keys': '1' });
    const headers = signS3Headers({
      method: 'GET',
      url,
      region: cfg.s3Region,
      accessKeyId: cfg.s3AccessKeyId,
      secretAccessKey: cfg.s3SecretAccessKey,
      payloadHash: sha256Hex('')
    });
    const res = await fetch(url, {
      method: 'GET',
      headers,
      signal: AbortSignal.timeout(12000)
    });
    const latencyMs = Date.now() - started;

    if (res.ok) {
      return {
        ok: true,
        latencyMs,
        endpoint: cfg.s3Endpoint,
        bucket: cfg.s3Bucket,
        region: cfg.s3Region
      };
    }

    const bodyText = await res.text().catch(() => '');
    const code = extractXmlTag(bodyText, 'Code');
    const msg = extractXmlTag(bodyText, 'Message');
    let friendly = msg || code || `HTTP ${res.status}`;
    if (res.status === 403) {
      friendly = `Access denied (403): check Access Key, Secret Key, bucket policy, or region (${code || 'Forbidden'}).`;
    } else if (res.status === 404) {
      friendly = `Bucket "${cfg.s3Bucket}" not found (404) at ${cfg.s3Endpoint}.`;
    }
    return {
      ok: false,
      latencyMs,
      endpoint: cfg.s3Endpoint,
      bucket: cfg.s3Bucket,
      region: cfg.s3Region,
      error: friendly
    };
  } catch (err) {
    return {
      ok: false,
      latencyMs: Date.now() - started,
      endpoint: cfg.s3Endpoint,
      bucket: cfg.s3Bucket,
      region: cfg.s3Region,
      error: (err as Error).message || 'Connection failed'
    };
  }
}

export async function configureS3Cors(
  allowedOrigins: string[],
  override?: Partial<S3Config>
): Promise<{ ok: boolean; error?: string; status?: number }> {
  const cfg = getS3Config(override);
  const origins = Array.from(
    new Set(allowedOrigins.map((o) => o.trim()).filter(Boolean))
  );
  if (!origins.length) origins.push('*');

  const originXml = origins.map((o) => `    <AllowedOrigin>${escapeXml(o)}</AllowedOrigin>`).join('\n');
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<CORSConfiguration>
  <CORSRule>
${originXml}
    <AllowedMethod>GET</AllowedMethod>
    <AllowedMethod>HEAD</AllowedMethod>
    <AllowedMethod>PUT</AllowedMethod>
    <AllowedHeader>*</AllowedHeader>
    <ExposeHeader>Content-Range</ExposeHeader>
    <ExposeHeader>Content-Length</ExposeHeader>
    <ExposeHeader>Accept-Ranges</ExposeHeader>
    <ExposeHeader>ETag</ExposeHeader>
    <ExposeHeader>Content-Type</ExposeHeader>
    <MaxAgeSeconds>86400</MaxAgeSeconds>
  </CORSRule>
</CORSConfiguration>`;

  const body = Buffer.from(xml, 'utf8');
  const contentMd5 = crypto.createHash('md5').update(body).digest('base64');
  const url = buildObjectUrl(cfg, '', { cors: '' });
  const headers = signS3Headers({
    method: 'PUT',
    url,
    region: cfg.s3Region,
    accessKeyId: cfg.s3AccessKeyId,
    secretAccessKey: cfg.s3SecretAccessKey,
    payloadHash: sha256Hex(body),
    extraHeaders: {
      'content-type': 'application/xml',
      'content-md5': contentMd5
    }
  });

  try {
    const res = await fetch(url, {
      method: 'PUT',
      headers,
      body,
      signal: AbortSignal.timeout(12000)
    });
    if (res.ok) {
      return { ok: true, status: res.status };
    }
    const text = await res.text().catch(() => '');
    return {
      ok: false,
      status: res.status,
      error: extractXmlTag(text, 'Message') || extractXmlTag(text, 'Code') || `HTTP ${res.status}`
    };
  } catch (err) {
    return { ok: false, error: (err as Error).message };
  }
}

export async function s3HeadObject(
  key: string,
  override?: Partial<S3Config>
): Promise<{ exists: boolean; size?: number; contentType?: string }> {
  const cfg = getS3Config(override);
  const url = buildObjectUrl(cfg, key);
  const headers = signS3Headers({
    method: 'HEAD',
    url,
    region: cfg.s3Region,
    accessKeyId: cfg.s3AccessKeyId,
    secretAccessKey: cfg.s3SecretAccessKey,
    payloadHash: sha256Hex('')
  });
  const res = await fetch(url, {
    method: 'HEAD',
    headers,
    signal: AbortSignal.timeout(12000)
  });
  if (res.status === 404) return { exists: false };
  if (!res.ok) {
    throw new Error(`S3 HEAD ${key} failed: HTTP ${res.status}`);
  }
  const len = Number(res.headers.get('content-length') || 0);
  return {
    exists: true,
    size: Number.isFinite(len) ? len : undefined,
    contentType: res.headers.get('content-type') || undefined
  };
}

export async function s3PutFile(
  key: string,
  filePath: string,
  contentType: string,
  sha256HexHash: string,
  override?: Partial<S3Config>
): Promise<void> {
  const cfg = getS3Config(override);
  const stat = fs.statSync(filePath);
  const url = buildObjectUrl(cfg, key);
  const headers = signS3Headers({
    method: 'PUT',
    url,
    region: cfg.s3Region,
    accessKeyId: cfg.s3AccessKeyId,
    secretAccessKey: cfg.s3SecretAccessKey,
    payloadHash: sha256HexHash,
    extraHeaders: {
      'content-type': contentType,
      'content-length': String(stat.size)
    }
  });

  const stream = fs.createReadStream(filePath);
  const res = await fetch(url, {
    method: 'PUT',
    headers,
    body: Readable.toWeb(stream) as BodyInit,
    // Required by Node/Undici when streaming request bodies
    duplex: 'half'
  } as RequestInit);

  if (!res.ok) {
    const bodyText = await res.text().catch(() => '');
    const msg = extractXmlTag(bodyText, 'Message') || extractXmlTag(bodyText, 'Code') || `HTTP ${res.status}`;
    throw new Error(`S3 PUT ${key} failed: ${msg}`);
  }
}

export async function s3PutBuffer(
  key: string,
  buffer: Buffer,
  contentType: string,
  override?: Partial<S3Config>
): Promise<void> {
  const cfg = getS3Config(override);
  const url = buildObjectUrl(cfg, key);
  const headers = signS3Headers({
    method: 'PUT',
    url,
    region: cfg.s3Region,
    accessKeyId: cfg.s3AccessKeyId,
    secretAccessKey: cfg.s3SecretAccessKey,
    payloadHash: sha256Hex(buffer),
    extraHeaders: {
      'content-type': contentType,
      'content-length': String(buffer.length)
    }
  });
  const res = await fetch(url, {
    method: 'PUT',
    headers,
    body: new Uint8Array(buffer),
    signal: AbortSignal.timeout(60000)
  });
  if (!res.ok) {
    const bodyText = await res.text().catch(() => '');
    const msg = extractXmlTag(bodyText, 'Message') || extractXmlTag(bodyText, 'Code') || `HTTP ${res.status}`;
    throw new Error(`S3 PUT ${key} failed: ${msg}`);
  }
}

export async function s3GetObjectResponse(
  key: string,
  rangeHeader?: string,
  override?: Partial<S3Config>
): Promise<Response> {
  const cfg = getS3Config(override);
  const url = buildObjectUrl(cfg, key);
  const extraHeaders: Record<string, string> = {};
  if (rangeHeader) extraHeaders.range = rangeHeader;
  const headers = signS3Headers({
    method: 'GET',
    url,
    region: cfg.s3Region,
    accessKeyId: cfg.s3AccessKeyId,
    secretAccessKey: cfg.s3SecretAccessKey,
    payloadHash: sha256Hex(''),
    extraHeaders
  });
  return fetch(url, {
    method: 'GET',
    headers
  });
}

export async function s3DeleteObject(
  key: string,
  override?: Partial<S3Config>
): Promise<void> {
  const cfg = getS3Config(override);
  const url = buildObjectUrl(cfg, key);
  const headers = signS3Headers({
    method: 'DELETE',
    url,
    region: cfg.s3Region,
    accessKeyId: cfg.s3AccessKeyId,
    secretAccessKey: cfg.s3SecretAccessKey,
    payloadHash: sha256Hex('')
  });
  const res = await fetch(url, {
    method: 'DELETE',
    headers,
    signal: AbortSignal.timeout(12000)
  });
  if (!res.ok && res.status !== 404 && res.status !== 204) {
    const bodyText = await res.text().catch(() => '');
    throw new Error(`S3 DELETE ${key} failed: ${extractXmlTag(bodyText, 'Message') || `HTTP ${res.status}`}`);
  }
}

export interface S3ObjectSummary {
  key: string;
  size: number;
  lastModified: string;
}

export async function s3ListObjects(
  prefix: string,
  maxKeys = 1000,
  override?: Partial<S3Config>
): Promise<S3ObjectSummary[]> {
  const cfg = getS3Config(override);
  const results: S3ObjectSummary[] = [];
  let continuationToken: string | undefined;
  let pages = 0;

  while (pages < 20) {
    pages++;
    const url = buildObjectUrl(cfg, '', {
      'list-type': '2',
      prefix,
      'max-keys': String(Math.min(1000, Math.max(1, maxKeys))),
      'continuation-token': continuationToken
    });
    const headers = signS3Headers({
      method: 'GET',
      url,
      region: cfg.s3Region,
      accessKeyId: cfg.s3AccessKeyId,
      secretAccessKey: cfg.s3SecretAccessKey,
      payloadHash: sha256Hex('')
    });
    const res = await fetch(url, {
      method: 'GET',
      headers,
      signal: AbortSignal.timeout(15000)
    });
    if (!res.ok) {
      const bodyText = await res.text().catch(() => '');
      throw new Error(`S3 LIST failed: ${extractXmlTag(bodyText, 'Message') || `HTTP ${res.status}`}`);
    }
    const xml = await res.text();
    const contentBlocks = xml.match(/<Contents>[\s\S]*?<\/Contents>/gi) || [];
    for (const block of contentBlocks) {
      const key = extractXmlTag(block, 'Key');
      const size = Number(extractXmlTag(block, 'Size') || 0);
      const lastModified = extractXmlTag(block, 'LastModified') || '';
      if (key) results.push({ key, size: Number.isFinite(size) ? size : 0, lastModified });
    }
    const truncated = extractXmlTag(xml, 'IsTruncated')?.toLowerCase() === 'true';
    const nextToken = extractXmlTag(xml, 'NextContinuationToken') || undefined;
    if (!truncated || !nextToken || results.length >= maxKeys) break;
    continuationToken = nextToken;
  }

  return results;
}

// Compute SHA-256 hex digest of a file via streaming (low RAM)
export function hashFileSha256(filePath: string): Promise<{ hash: string; size: number }> {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stat = fs.statSync(filePath);
    const rs = fs.createReadStream(filePath);
    rs.on('data', (chunk) => hash.update(chunk));
    rs.on('error', reject);
    rs.on('end', () => resolve({ hash: hash.digest('hex'), size: stat.size }));
  });
}

export async function offloadTrackToS3(
  trackId: number,
  filePath: string,
  fileHash: string,
  ext: string,
  mime: string,
  deleteLocal: boolean
): Promise<{ storageKey: string; uploaded: boolean }> {
  const key = buildAudioObjectKey(fileHash, ext);
  const { hash: contentSha256, size } = await hashFileSha256(filePath);
  const head = await s3HeadObject(key);
  let uploaded = false;
  if (!head.exists || (head.size !== undefined && head.size !== size)) {
    await s3PutFile(key, filePath, mime, contentSha256);
    uploaded = true;
  }

  if (deleteLocal) {
    db.prepare(`
      UPDATE tracks
      SET storage_provider = 's3', storage_key = ?, storage_mime = ?, file_size = ?, file_path = NULL
      WHERE id = ?
    `).run(key, mime, size, trackId);
    try {
      if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
    } catch (err) {
      console.warn(`[s3] Could not unlink local file after offload (${filePath}):`, err);
    }
  } else {
    db.prepare(`
      UPDATE tracks
      SET storage_provider = 's3', storage_key = ?, storage_mime = ?, file_size = ?
      WHERE id = ?
    `).run(key, mime, size, trackId);
  }

  return { storageKey: key, uploaded };
}

export async function deleteS3ObjectIfUnreferenced(storageKey: string | null | undefined): Promise<boolean> {
  if (!storageKey) return false;
  const { c } = db
    .prepare('SELECT COUNT(*) AS c FROM tracks WHERE storage_key = ?')
    .get(storageKey) as { c: number };
  if (c > 0) return false;

  // Remove any local proxy stream cache file
  try {
    const cacheFile = streamCachePath(storageKey);
    if (fs.existsSync(cacheFile)) fs.unlinkSync(cacheFile);
  } catch {
    // ignore
  }

  if (!isS3Configured()) return false;
  try {
    await s3DeleteObject(storageKey);
    return true;
  } catch (err) {
    console.warn(`[s3] Could not delete object ${storageKey}:`, err);
    return false;
  }
}

// ==========================================
// Bounded LRU Stream Cache (for Proxy mode)
// ==========================================

function streamCachePath(storageKey: string): string {
  return path.join(STREAM_CACHE_DIR, storageKey.replace(/[^a-zA-Z0-9._-]/g, '_'));
}

export function getCachedAudioPath(storageKey: string): string | null {
  try {
    const p = streamCachePath(storageKey);
    if (fs.existsSync(p) && fs.statSync(p).isFile()) {
      const now = new Date();
      fs.utimes(p, now, now, () => {});
      return p;
    }
  } catch {
    // ignore
  }
  return null;
}

const warmingKeys = new Set<string>();

function evictStreamCacheIfNeeded(maxBytes: number): void {
  try {
    if (!fs.existsSync(STREAM_CACHE_DIR)) return;
    const files = fs
      .readdirSync(STREAM_CACHE_DIR)
      .filter((name) => !name.endsWith('.part'))
      .map((name) => {
        const full = path.join(STREAM_CACHE_DIR, name);
        try {
          const st = fs.statSync(full);
          return st.isFile() ? { full, size: st.size, mtimeMs: st.mtimeMs } : null;
        } catch {
          return null;
        }
      })
      .filter((x): x is { full: string; size: number; mtimeMs: number } => Boolean(x));

    let total = files.reduce((acc, f) => acc + f.size, 0);
    if (total <= maxBytes) return;

    files.sort((a, b) => a.mtimeMs - b.mtimeMs);
    for (const f of files) {
      if (total <= maxBytes) break;
      try {
        fs.unlinkSync(f.full);
        total -= f.size;
      } catch {
        // ignore
      }
    }
  } catch {
    // ignore
  }
}

export async function warmStreamCacheInBackground(storageKey: string): Promise<void> {
  const settings = loadSettings();
  const maxMb = Number(settings.s3ProxyCacheMaxMb || 0);
  if (maxMb <= 0 || !isS3Configured(settings)) return;
  if (warmingKeys.has(storageKey)) return;
  const dest = streamCachePath(storageKey);
  if (fs.existsSync(dest)) return;

  warmingKeys.add(storageKey);
  const tmpPath = `${dest}.${crypto.randomUUID()}.part`;
  try {
    fs.mkdirSync(STREAM_CACHE_DIR, { recursive: true });
    const res = await s3GetObjectResponse(storageKey);
    if (!res.ok || !res.body) return;
    const out = fs.createWriteStream(tmpPath);
    await new Promise<void>((resolve, reject) => {
      out.on('finish', () => resolve());
      out.on('error', reject);
      const nodeReadable = Readable.fromWeb(res.body as Parameters<typeof Readable.fromWeb>[0]);
      nodeReadable.on('error', reject);
      nodeReadable.pipe(out);
    });
    fs.renameSync(tmpPath, dest);
    evictStreamCacheIfNeeded(maxMb * 1024 * 1024);
  } catch {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // ignore
    }
  } finally {
    warmingKeys.delete(storageKey);
  }
}

export function getStreamCacheStats(): { count: number; bytes: number } {
  let count = 0;
  let bytes = 0;
  try {
    if (!fs.existsSync(STREAM_CACHE_DIR)) return { count: 0, bytes: 0 };
    for (const name of fs.readdirSync(STREAM_CACHE_DIR)) {
      if (name.endsWith('.part')) continue;
      try {
        const st = fs.statSync(path.join(STREAM_CACHE_DIR, name));
        if (st.isFile()) {
          count++;
          bytes += st.size;
        }
      } catch {
        // ignore
      }
    }
  } catch {
    // ignore
  }
  return { count, bytes };
}

export function clearStreamCache(): { removed: number; freedBytes: number } {
  let removed = 0;
  let freedBytes = 0;
  try {
    if (!fs.existsSync(STREAM_CACHE_DIR)) return { removed: 0, freedBytes: 0 };
    for (const name of fs.readdirSync(STREAM_CACHE_DIR)) {
      const full = path.join(STREAM_CACHE_DIR, name);
      try {
        const st = fs.statSync(full);
        if (st.isFile()) {
          fs.unlinkSync(full);
          removed++;
          freedBytes += st.size;
        }
      } catch {
        // ignore
      }
    }
  } catch {
    // ignore
  }
  return { removed, freedBytes };
}

// ==========================================
// 1-Click Local -> S3 Migration Job
// ==========================================

export interface MigrationStatus {
  running: boolean;
  stopRequested: boolean;
  total: number;
  completed: number;
  skipped: number;
  failed: number;
  bytesUploaded: number;
  currentTrack: string | null;
  lastError: string | null;
  startedAt: string | null;
  finishedAt: string | null;
}

const migrationState: MigrationStatus = {
  running: false,
  stopRequested: false,
  total: 0,
  completed: 0,
  skipped: 0,
  failed: 0,
  bytesUploaded: 0,
  currentTrack: null,
  lastError: null,
  startedAt: null,
  finishedAt: null
};

export function getMigrationStatus(): MigrationStatus {
  return { ...migrationState };
}

export function stopLocalToS3Migration(): MigrationStatus {
  if (migrationState.running) {
    migrationState.stopRequested = true;
  }
  return getMigrationStatus();
}

export function startLocalToS3Migration(opts?: { deleteLocal?: boolean }): MigrationStatus {
  if (migrationState.running) return getMigrationStatus();
  if (!isS3Configured()) {
    throw new Error('Configure and enable S3 storage before migrating.');
  }

  const deleteLocal = opts?.deleteLocal ?? true;
  const rows = db
    .prepare(`
      SELECT id, title, file_path, file_hash, file_size
      FROM tracks
      WHERE file_path IS NOT NULL AND (storage_provider != 's3' OR storage_key IS NULL)
      ORDER BY id ASC
    `)
    .all() as Array<{
    id: number;
    title: string;
    file_path: string;
    file_hash: string | null;
    file_size: number;
  }>;

  migrationState.running = true;
  migrationState.stopRequested = false;
  migrationState.total = rows.length;
  migrationState.completed = 0;
  migrationState.skipped = 0;
  migrationState.failed = 0;
  migrationState.bytesUploaded = 0;
  migrationState.currentTrack = null;
  migrationState.lastError = null;
  migrationState.startedAt = new Date().toISOString();
  migrationState.finishedAt = null;

  void (async () => {
    try {
      for (const row of rows) {
        if (migrationState.stopRequested) break;
        migrationState.currentTrack = row.title;

        if (!row.file_path || !fs.existsSync(row.file_path)) {
          migrationState.skipped++;
          continue;
        }
        try {
          let fileHash = row.file_hash;
          let fileSize = row.file_size;
          if (!fileHash) {
            const hashed = await hashFileSha256(row.file_path);
            fileHash = hashed.hash;
            fileSize = hashed.size;
            db.prepare('UPDATE tracks SET file_hash = ?, file_size = ? WHERE id = ?').run(
              fileHash,
              fileSize,
              row.id
            );
          } else {
            try {
              fileSize = fs.statSync(row.file_path).size;
            } catch {
              // keep db size
            }
          }
          const ext = path.extname(row.file_path).toLowerCase() || '.mp3';
          const mime = mimeFromExt(ext);
          const result = await offloadTrackToS3(row.id, row.file_path, fileHash, ext, mime, deleteLocal);
          if (result.uploaded) {
            migrationState.bytesUploaded += fileSize || 0;
            migrationState.completed++;
          } else {
            migrationState.skipped++;
          }
        } catch (err) {
          migrationState.failed++;
          migrationState.lastError = `${row.title}: ${(err as Error).message}`;
        }
      }
    } finally {
      migrationState.running = false;
      migrationState.currentTrack = null;
      migrationState.finishedAt = new Date().toISOString();
    }
  })();

  return getMigrationStatus();
}

// ==========================================
// Automated & Manual S3 Vault Backup
// ==========================================

export async function runS3VaultBackup(): Promise<{
  ok: boolean;
  dbKey: string;
  dbBytes: number;
  coversUploaded: number;
  prunedBackups: number;
  backupAt: string;
}> {
  if (!isS3Configured()) {
    throw new Error('S3 storage is not configured.');
  }

  const now = new Date();
  const dateStr = now.toISOString().slice(0, 10);
  const tmpPath = path.join(os.tmpdir(), `pulsewrap-s3-backup-${crypto.randomUUID()}.db`);
  let dbBytes = 0;

  try {
    db.prepare('VACUUM INTO ?').run(tmpPath);
    const { hash, size } = await hashFileSha256(tmpPath);
    dbBytes = size;
    await s3PutFile('backups/pulsewrap-latest.db', tmpPath, 'application/vnd.sqlite3', hash);
    await s3PutFile(`backups/pulsewrap-${dateStr}.db`, tmpPath, 'application/vnd.sqlite3', hash);
  } finally {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // ignore
    }
  }

  // Sync missing cover files to backups/covers/
  let coversUploaded = 0;
  try {
    const existingCoverKeys = new Set(
      (await s3ListObjects('backups/covers/', 1000)).map((o) => o.key)
    );
    if (fs.existsSync(COVERS_DIR)) {
      for (const fileName of fs.readdirSync(COVERS_DIR)) {
        const key = `backups/covers/${fileName}`;
        if (existingCoverKeys.has(key)) continue;
        const full = path.join(COVERS_DIR, fileName);
        try {
          const st = fs.statSync(full);
          if (!st.isFile()) continue;
          const { hash } = await hashFileSha256(full);
          const ext = path.extname(fileName).toLowerCase();
          const mime = ext === '.png' ? 'image/png' : ext === '.webp' ? 'image/webp' : 'image/jpeg';
          await s3PutFile(key, full, mime, hash);
          coversUploaded++;
        } catch {
          // continue syncing remaining covers
        }
      }
    }
  } catch (err) {
    console.warn('[s3] Cover backup sync warning:', (err as Error).message);
  }

  // Prune dated DB snapshots older than newest 7
  let prunedBackups = 0;
  try {
    const dbBackups = (await s3ListObjects('backups/pulsewrap-', 100)).filter((o) =>
      /^backups\/pulsewrap-\d{4}-\d{2}-\d{2}\.db$/.test(o.key)
    );
    dbBackups.sort((a, b) => b.key.localeCompare(a.key));
    for (const old of dbBackups.slice(7)) {
      await s3DeleteObject(old.key);
      prunedBackups++;
    }
  } catch {
    // ignore prune errors
  }

  const backupAt = now.toISOString();
  saveSettings({ s3LastBackupAt: backupAt });

  return {
    ok: true,
    dbKey: `backups/pulsewrap-${dateStr}.db`,
    dbBytes,
    coversUploaded,
    prunedBackups,
    backupAt
  };
}

export async function listS3Backups(): Promise<S3ObjectSummary[]> {
  if (!isS3Configured()) return [];
  const all = await s3ListObjects('backups/pulsewrap-', 100);
  return all
    .filter((o) => o.key.endsWith('.db'))
    .sort((a, b) => b.lastModified.localeCompare(a.lastModified));
}

let backupTimer: ReturnType<typeof setInterval> | null = null;

export function startS3BackupScheduler(): void {
  if (backupTimer) return;
  const SIX_HOURS_MS = 6 * 60 * 60 * 1000;
  const TWENTY_FOUR_HOURS_MS = 24 * 60 * 60 * 1000;

  backupTimer = setInterval(() => {
    const settings = loadSettings();
    if (!isS3Configured(settings) || !settings.s3AutoBackupEnabled) return;
    const lastMs = settings.s3LastBackupAt ? Date.parse(settings.s3LastBackupAt) : 0;
    if (Number.isFinite(lastMs) && Date.now() - lastMs < TWENTY_FOUR_HOURS_MS) return;
    void runS3VaultBackup().catch((err) => {
      console.warn('[s3] Scheduled vault backup failed:', (err as Error).message);
    });
  }, SIX_HOURS_MS);
  backupTimer.unref();
}
