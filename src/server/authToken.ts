import crypto from 'crypto';
import type { Request } from 'express';

const EPHEMERAL_FALLBACK_SECRET = crypto.randomBytes(32).toString('hex');
let warnedMissingSecret = false;

export function getSessionSecret(): string {
  const envSecret = String(process.env.SECRET_KEY || '').trim();
  if (envSecret.length >= 16) {
    return envSecret;
  }
  if (process.env.REQUIRE_SECRET_KEY === 'true') {
    throw new Error(
      'SECRET_KEY environment variable must be at least 16 characters when REQUIRE_SECRET_KEY=true.'
    );
  }
  if (!warnedMissingSecret) {
    warnedMissingSecret = true;
    const logFn = process.env.NODE_ENV === 'production' ? console.error : console.warn;
    logFn(
      '[Security] SECRET_KEY is unset or shorter than 16 characters. Using an ephemeral runtime key; set SECRET_KEY (and optionally REQUIRE_SECRET_KEY=true) in production settings so sessions survive restarts.'
    );
  }
  return EPHEMERAL_FALLBACK_SECRET;
}

const TOKEN_TTL_MS = 1000 * 60 * 60 * 24 * 7; // 7 days

export function signAuthToken(userId: number): string {
  const exp = Date.now() + TOKEN_TTL_MS;
  const payload = `${userId}.${exp}`;
  const sig = crypto.createHmac('sha256', getSessionSecret()).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}

export function verifyAuthToken(token: string | undefined | null): number | null {
  if (!token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [uidStr, expStr, sig] = parts;
  const payload = `${uidStr}.${expStr}`;
  const expected = crypto.createHmac('sha256', getSessionSecret()).update(payload).digest('base64url');
  const sigBuf = Buffer.from(sig);
  const expBuf = Buffer.from(expected);
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    return null;
  }
  const exp = Number(expStr);
  if (!Number.isFinite(exp) || Date.now() > exp) return null;
  const uid = parseInt(uidStr, 10);
  return Number.isFinite(uid) && uid > 0 ? uid : null;
}

export function isHttpsRequest(req: { secure?: boolean; headers?: Record<string, unknown> }): boolean {
  const proto = String(req.headers?.['x-forwarded-proto'] || '').toLowerCase();
  return Boolean(req.secure || proto.includes('https'));
}

export function buildCookieHeader(
  name: string,
  value: string,
  opts: { maxAgeSec?: number; httpOnly?: boolean; isHttps: boolean }
): string {
  const parts = [`${name}=${encodeURIComponent(value)}`, 'Path=/'];
  if (opts.maxAgeSec !== undefined) {
    parts.push(`Max-Age=${opts.maxAgeSec}`);
  }
  if (opts.httpOnly) {
    parts.push('HttpOnly');
  }
  if (opts.isHttps) {
    parts.push('SameSite=None', 'Secure', 'Partitioned');
  } else {
    parts.push('SameSite=Lax');
  }
  return parts.join('; ');
}

/**
 * Verifies same-origin request headers (Origin / Referer vs X-Forwarded-Host / Host)
 * to protect cookie-authenticated state-changing routes from cross-site form forgery.
 */
export function isSameOriginRequest(req: Request): boolean {
  const expectedHost = String(req.headers['x-forwarded-host'] || req.headers.host || '')
    .split(',')[0]
    .trim()
    .toLowerCase();

  if (!expectedHost) return true;

  const origin = String(req.headers.origin || '').trim();
  if (origin && origin !== 'null') {
    try {
      const originHost = new URL(origin).host.toLowerCase();
      return originHost === expectedHost;
    } catch {
      return false;
    }
  }

  const referer = String(req.headers.referer || '').trim();
  if (referer) {
    try {
      const refHost = new URL(referer).host.toLowerCase();
      return refHost === expectedHost;
    } catch {
      return false;
    }
  }

  // Non-browser API clients or direct same-origin form posts without Origin/Referer
  // (e.g., server-to-server or privacy-stripped browsers) are allowed only if no cross-site header is set.
  const secFetchSite = String(req.headers['sec-fetch-site'] || '').toLowerCase();
  if (secFetchSite && secFetchSite !== 'same-origin' && secFetchSite !== 'same-site' && secFetchSite !== 'none') {
    return false;
  }
  return true;
}
