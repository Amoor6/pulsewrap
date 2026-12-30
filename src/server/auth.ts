import crypto from 'node:crypto';
import type { Context, MiddlewareHandler } from 'hono';
import { getCookie, setCookie, deleteCookie } from 'hono/cookie';
import { loadSettings, saveSettings } from './config.js';

export const SESSION_COOKIE_NAME = 'pw_session';
const SESSION_TTL_SEC = 30 * 24 * 60 * 60; // 30 days

const PUBLIC_API_PATHS = new Set([
  '/api/health',
  '/api/auth/status',
  '/api/auth/login',
  '/api/auth/logout'
]);

const MAX_FAILURES = 10;
const WINDOW_MS = 15 * 60 * 1000;
const failedLogins = new Map<string, { count: number; resetAt: number }>();

function safeEqualString(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 64).toString('hex');
  return `scrypt:${salt}:${derived}`;
}

export function verifyPassword(password: string, storedHash: string): boolean {
  if (!password) return false;
  if (storedHash && storedHash.startsWith('scrypt:')) {
    const parts = storedHash.split(':');
    if (parts.length !== 3) return false;
    const [, salt, hex] = parts;
    try {
      const derived = crypto.scryptSync(password, salt, 64);
      const expected = Buffer.from(hex, 'hex');
      if (derived.length !== expected.length) return false;
      return crypto.timingSafeEqual(derived, expected);
    } catch {
      return false;
    }
  }
  const envPassword = process.env.PULSEWRAP_PASSWORD || '';
  if (envPassword) {
    return safeEqualString(password, envPassword);
  }
  return false;
}

export function generateToken(): string {
  return crypto.randomBytes(32).toString('hex');
}

export function ensureAuthSecrets(): void {
  const settings = loadSettings();
  const patch: Record<string, unknown> = {};
  if (!settings.authSessionSecret) {
    patch.authSessionSecret = generateToken();
  }
  if (settings.authEnabled && !settings.authApiToken) {
    patch.authApiToken = process.env.PULSEWRAP_API_TOKEN || generateToken();
  }
  if (Object.keys(patch).length > 0) {
    saveSettings(patch);
  }
}

function getSessionSecret(): string {
  const s = loadSettings();
  if (s.authSessionSecret) return s.authSessionSecret;
  const fresh = generateToken();
  saveSettings({ authSessionSecret: fresh });
  return fresh;
}

export function createSessionCookieValue(secret = getSessionSecret()): string {
  const expiresAt = Math.floor(Date.now() / 1000) + SESSION_TTL_SEC;
  const sig = crypto
    .createHmac('sha256', secret)
    .update(`pw:${expiresAt}`)
    .digest('hex');
  return `${expiresAt}.${sig}`;
}

export function verifySessionCookieValue(value: string | undefined, secret = getSessionSecret()): boolean {
  if (!value) return false;
  const parts = value.split('.');
  if (parts.length !== 2) return false;
  const expiresAt = Number(parts[0]);
  if (!Number.isFinite(expiresAt) || expiresAt < Math.floor(Date.now() / 1000)) return false;
  const expectedSig = crypto
    .createHmac('sha256', secret)
    .update(`pw:${parts[0]}`)
    .digest('hex');
  return safeEqualString(parts[1], expectedSig);
}

function isHttpsRequest(c: Context): boolean {
  const xfProto = c.req.header('x-forwarded-proto');
  if (xfProto) {
    return xfProto.split(',')[0].trim().toLowerCase() === 'https';
  }
  try {
    return new URL(c.req.url).protocol === 'https:';
  } catch {
    return false;
  }
}

export function setAuthSessionCookie(c: Context): void {
  const value = createSessionCookieValue();
  setCookie(c, SESSION_COOKIE_NAME, value, {
    httpOnly: true,
    path: '/',
    sameSite: 'Lax',
    secure: isHttpsRequest(c),
    maxAge: SESSION_TTL_SEC
  });
}

export function clearAuthSessionCookie(c: Context): void {
  deleteCookie(c, SESSION_COOKIE_NAME, {
    path: '/'
  });
}

export function getClientIp(c: Context): string {
  const xff = c.req.header('x-forwarded-for');
  if (xff) return xff.split(',')[0].trim();
  const xri = c.req.header('x-real-ip');
  if (xri) return xri.trim();
  return 'unknown';
}

export function checkLoginRateLimit(ip: string): { allowed: boolean; retryAfterSec?: number } {
  const now = Date.now();
  const entry = failedLogins.get(ip);
  if (!entry || entry.resetAt <= now) {
    return { allowed: true };
  }
  if (entry.count >= MAX_FAILURES) {
    return { allowed: false, retryAfterSec: Math.max(1, Math.ceil((entry.resetAt - now) / 1000)) };
  }
  return { allowed: true };
}

export function recordLoginFailure(ip: string): void {
  const now = Date.now();
  const entry = failedLogins.get(ip);
  if (!entry || entry.resetAt <= now) {
    failedLogins.set(ip, { count: 1, resetAt: now + WINDOW_MS });
  } else {
    entry.count++;
  }
}

export function clearLoginFailures(ip: string): void {
  failedLogins.delete(ip);
}

export function isRequestAuthenticated(c: Context): boolean {
  const settings = loadSettings();
  if (!settings.authEnabled) return true;

  // 1. Check HttpOnly session cookie (iOS Safari <audio> sends cookies automatically)
  const cookieVal = getCookie(c, SESSION_COOKIE_NAME);
  if (verifySessionCookieValue(cookieVal, settings.authSessionSecret || undefined)) {
    return true;
  }

  // 2. Check static API token for Linux MPRIS daemon / automation
  const expectedToken = (settings.authApiToken || process.env.PULSEWRAP_API_TOKEN || '').trim();
  if (expectedToken) {
    const authHeader = c.req.header('authorization') || '';
    if (authHeader.toLowerCase().startsWith('bearer ')) {
      const bearer = authHeader.slice(7).trim();
      if (bearer && safeEqualString(bearer, expectedToken)) return true;
    }
    const headerToken = (c.req.header('x-pulsewrap-token') || '').trim();
    if (headerToken && safeEqualString(headerToken, expectedToken)) return true;
  }

  return false;
}

export function createAuthMiddleware(): MiddlewareHandler {
  return async (c, next) => {
    if (c.req.method === 'OPTIONS') {
      return next();
    }
    if (PUBLIC_API_PATHS.has(c.req.path)) {
      return next();
    }
    if (isRequestAuthenticated(c)) {
      return next();
    }
    return c.json(
      { ok: false, error: 'Authentication required', authRequired: true },
      401
    );
  };
}
