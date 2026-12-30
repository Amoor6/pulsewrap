import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

// Import real TypeScript modules via tsx
import {
  buildAudioObjectKey,
  buildObjectUrl,
  configureS3Cors,
  createPresignedGetUrl,
  s3DeleteObject,
  s3GetObjectResponse,
  s3HeadObject,
  s3ListObjects,
  s3PutFile
} from '../src/server/s3.ts';
import {
  checkLoginRateLimit,
  createSessionCookieValue,
  hashPassword,
  recordLoginFailure,
  verifyPassword,
  verifySessionCookieValue
} from '../src/server/auth.ts';

const objects = new Map();
let lastCorsMd5 = null;
let lastCorsBody = null;
let lastPutSha = null;
let lastAuthHeader = null;
let lastContentLength = null;

const server = http.createServer((req, res) => {
  const url = new URL(req.url || '/', 'http://127.0.0.1');
  lastAuthHeader = req.headers.authorization || null;

  // Path-style: /test-bucket/<key>
  const stripped = url.pathname.replace(/^\/test-bucket\/?/, '');

  if (req.method === 'PUT' && url.searchParams.has('cors')) {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      lastCorsMd5 = req.headers['content-md5'] || null;
      lastCorsBody = body.toString('utf8');
      res.writeHead(200);
      res.end();
    });
    return;
  }

  if (req.method === 'PUT') {
    lastPutSha = req.headers['x-amz-content-sha256'] || null;
    lastContentLength = req.headers['content-length'] || null;
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      objects.set(stripped, {
        body,
        contentType: req.headers['content-type'] || 'application/octet-stream',
        lastModified: new Date().toISOString()
      });
      res.writeHead(200, { ETag: `"${crypto.createHash('md5').update(body).digest('hex')}"` });
      res.end();
    });
    return;
  }

  if (req.method === 'HEAD') {
    const obj = objects.get(stripped);
    if (!obj) {
      res.writeHead(404);
      res.end();
      return;
    }
    res.writeHead(200, {
      'Content-Length': String(obj.body.length),
      'Content-Type': obj.contentType
    });
    res.end();
    return;
  }

  if (req.method === 'GET' && url.searchParams.get('list-type') === '2') {
    const prefix = url.searchParams.get('prefix') || '';
    const items = [];
    for (const [k, v] of objects.entries()) {
      if (k.startsWith(prefix)) {
        items.push(`<Contents><Key>${k}</Key><Size>${v.body.length}</Size><LastModified>${v.lastModified}</LastModified></Contents>`);
      }
    }
    const xml = `<?xml version="1.0" encoding="UTF-8"?><ListBucketResult><IsTruncated>false</IsTruncated>${items.join('')}</ListBucketResult>`;
    res.writeHead(200, { 'Content-Type': 'application/xml' });
    res.end(xml);
    return;
  }

  if (req.method === 'GET') {
    const obj = objects.get(stripped);
    if (!obj) {
      res.writeHead(404);
      res.end();
      return;
    }
    const range = req.headers.range;
    if (range) {
      const m = range.match(/bytes=(\d+)-(\d*)/);
      if (m) {
        const start = Number(m[1]);
        const end = m[2] ? Math.min(Number(m[2]), obj.body.length - 1) : obj.body.length - 1;
        const slice = obj.body.subarray(start, end + 1);
        res.writeHead(206, {
          'Content-Range': `bytes ${start}-${end}/${obj.body.length}`,
          'Content-Length': String(slice.length),
          'Content-Type': obj.contentType,
          'Accept-Ranges': 'bytes'
        });
        res.end(slice);
        return;
      }
    }
    res.writeHead(200, {
      'Content-Length': String(obj.body.length),
      'Content-Type': obj.contentType,
      'Accept-Ranges': 'bytes'
    });
    res.end(obj.body);
    return;
  }

  if (req.method === 'DELETE') {
    objects.delete(stripped);
    res.writeHead(204);
    res.end();
    return;
  }

  res.writeHead(400);
  res.end();
});

await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const port = server.address().port;
const cfg = {
  s3Endpoint: `http://127.0.0.1:${port}`,
  s3Region: 'ir-central1',
  s3Bucket: 'test-bucket',
  s3AccessKeyId: 'AKIA_TEST_KEY',
  s3SecretAccessKey: 'SECRET_TEST_KEY_123456',
  s3ForcePathStyle: true
};

try {
  // 1. URL building (path-style vs virtual-hosted-style)
  const pathUrl = buildObjectUrl(cfg, 'audio/abc.mp3');
  assert.equal(pathUrl.pathname, '/test-bucket/audio/abc.mp3');
  const vhostUrl = buildObjectUrl({ ...cfg, s3ForcePathStyle: false, s3Endpoint: 'https://s3.ir-central1.arvanstorage.ir' }, 'audio/abc.mp3');
  assert.equal(vhostUrl.hostname, 'test-bucket.s3.ir-central1.arvanstorage.ir');
  assert.equal(vhostUrl.pathname, '/audio/abc.mp3');

  // 2. Presigned URL validation
  const signed = createPresignedGetUrl(cfg, 'audio/abc.mp3', 3600);
  const parsed = new URL(signed);
  assert.equal(parsed.searchParams.get('X-Amz-Algorithm'), 'AWS4-HMAC-SHA256');
  assert.equal(parsed.searchParams.get('X-Amz-SignedHeaders'), 'host');
  assert.match(parsed.searchParams.get('X-Amz-Credential') || '', /^AKIA_TEST_KEY\/\d{8}\/ir-central1\/s3\/aws4_request$/);
  assert.match(parsed.searchParams.get('X-Amz-Signature') || '', /^[0-9a-f]{64}$/);

  // 3. Streaming PUT + HEAD + Range GET + LIST + DELETE
  const tmpFile = path.join(os.tmpdir(), `pw-s3-test-${Date.now()}.mp3`);
  const payload = Buffer.from('ID3-PULSEWRAP-MOCK-AUDIO-DATA-0123456789ABCDEF');
  fs.writeFileSync(tmpFile, payload);
  const sha = crypto.createHash('sha256').update(payload).digest('hex');
  const key = buildAudioObjectKey(sha, '.mp3');

  await s3PutFile(key, tmpFile, 'audio/mpeg', sha, cfg);
  fs.unlinkSync(tmpFile);
  assert.equal(lastPutSha, sha, 'PUT must send exact x-amz-content-sha256');
  assert.equal(lastContentLength, String(payload.length), 'PUT must preserve content-length');
  assert.match(lastAuthHeader || '', /^AWS4-HMAC-SHA256 Credential=AKIA_TEST_KEY\//);

  const head = await s3HeadObject(key, cfg);
  assert.equal(head.exists, true);
  assert.equal(head.size, payload.length);

  const rangeRes = await s3GetObjectResponse(key, 'bytes=0-15', cfg);
  assert.equal(rangeRes.status, 206);
  const rangeBuf = Buffer.from(await rangeRes.arrayBuffer());
  assert.equal(rangeBuf.toString('utf8'), payload.subarray(0, 16).toString('utf8'));

  const list = await s3ListObjects('audio/', 100, cfg);
  assert.equal(list.length, 1);
  assert.equal(list[0].key, key);

  // 4. CORS PUT includes valid Content-MD5 for Ceph RGW (ArvanCloud / Parspack)
  const corsRes = await configureS3Cors(['https://music.example.com'], cfg);
  assert.equal(corsRes.ok, true);
  assert.ok(lastCorsMd5, 'PutBucketCors must include Content-MD5');
  assert.equal(lastCorsMd5, crypto.createHash('md5').update(lastCorsBody).digest('base64'));
  assert.match(lastCorsBody, /https:\/\/music\.example\.com/);
  assert.match(lastCorsBody, /<ExposeHeader>Content-Range<\/ExposeHeader>/);

  await s3DeleteObject(key, cfg);
  const headAfter = await s3HeadObject(key, cfg);
  assert.equal(headAfter.exists, false);

  // 5. Auth password hashing, cookie signing & rate limiter
  const hashed = hashPassword('MySecretPass!99');
  assert.match(hashed, /^scrypt:/);
  assert.equal(verifyPassword('MySecretPass!99', hashed), true);
  assert.equal(verifyPassword('WrongPass', hashed), false);

  const cookie = createSessionCookieValue('unit-test-secret');
  assert.equal(verifySessionCookieValue(cookie, 'unit-test-secret'), true);
  assert.equal(verifySessionCookieValue(cookie, 'other-secret'), false);
  const expired = `${Math.floor(Date.now() / 1000) - 10}.deadbeef`;
  assert.equal(verifySessionCookieValue(expired, 'unit-test-secret'), false);

  const testIp = '203.0.113.42';
  for (let i = 0; i < 10; i++) recordLoginFailure(testIp);
  assert.equal(checkLoginRateLimit(testIp).allowed, false);

  console.log('PASS: All S3 SigV4, Range Streaming, CORS Content-MD5, and Auth checks succeeded!');
} finally {
  server.close();
}
