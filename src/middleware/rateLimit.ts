import type { NextFunction, Request, Response } from 'express';

interface WindowEntry {
  timestamps: number[];
}

export interface RateLimitOptions {
  windowMs: number;
  maxAttempts: number;
  message?: string;
  keyPrefix?: string;
}

export function createRateLimiter(options: RateLimitOptions) {
  const buckets = new Map<string, WindowEntry>();
  const { windowMs, maxAttempts, message = 'Too many attempts. Please wait a few minutes and try again.', keyPrefix = 'rl' } = options;

  return (req: Request, res: Response, next: NextFunction): void => {
    const forwarded = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
    const clientIp = forwarded || req.ip || req.socket.remoteAddress || 'unknown';
    const key = `${keyPrefix}:${clientIp}`;
    const now = Date.now();
    const cutoff = now - windowMs;

    // Periodic pruning to prevent unbounded memory growth
    if (buckets.size > 1000) {
      for (const [k, v] of buckets.entries()) {
        if (!v.timestamps.length || v.timestamps[v.timestamps.length - 1] < cutoff) {
          buckets.delete(k);
        }
      }
    }

    const entry = buckets.get(key) || { timestamps: [] };
    entry.timestamps = entry.timestamps.filter((ts) => ts >= cutoff);

    if (entry.timestamps.length >= maxAttempts) {
      const retryAfterSec = Math.max(1, Math.ceil((entry.timestamps[0] + windowMs - now) / 1000));
      res.setHeader('Retry-After', String(retryAfterSec));
      if (req.is('application/json') || req.headers.accept?.includes('application/json') || req.path.startsWith('/auth/')) {
        res.status(429).json({ ok: false, error: message });
      } else {
        res.status(429).render('login.html', { login_error: message });
      }
      return;
    }

    entry.timestamps.push(now);
    buckets.set(key, entry);
    next();
  };
}
