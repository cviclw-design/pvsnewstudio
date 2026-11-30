import 'dotenv/config';
import path from 'path';
import { fileURLToPath } from 'url';
import express, { NextFunction, Request, Response } from 'express';
import compression from 'compression';
import cookieParser from 'cookie-parser';
import session from 'express-session';
import connectPgSimple from 'connect-pg-simple';
import { createPool, isSqlConfigured } from './src/db/index.js';
import { configureNunjucks } from './src/server/templateEngine.js';
import { store } from './src/server/store.js';
import {
  getSessionSecret,
  isHttpsRequest,
  isSameOriginRequest,
  verifyAuthToken,
} from './src/server/authToken.js';
import { authRouter, consumeUserFlashes } from './src/server/routes/auth.js';
import { mainRouter } from './src/server/routes/main.js';
import { pvcRouter } from './src/server/routes/pvc.js';
import { adminRouter } from './src/server/routes/admin.js';

declare module 'express-session' {
  interface SessionData {
    userId?: number;
    flashes?: Array<[string, string]>;
  }
}

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.basename(__dirname) === 'dist' ? path.resolve(__dirname, '..') : __dirname;

const app = express();
app.set('trust proxy', 1);
app.disable('x-powered-by');

// Baseline security headers (iframe-compatible: no X-Frame-Options)
app.use((_req: Request, res: Response, next: NextFunction) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  next();
});

// Fast zero-DB endpoints (health check, favicon, blocked uploads, and cached static assets)
// Registered BEFORE session() and PostgreSQL sync so assets never incur database latency.
app.get('/healthz', (_req, res) => {
  res.json({ status: 'ok', app: 'PVC Calculation Studio' });
});

app.get('/favicon.ico', (_req, res) => {
  res.setHeader('Cache-Control', 'public, max-age=86400');
  res.status(204).end();
});

// Block unauthenticated public static access to /static/uploads; proof files are served via authenticated /admin/attachments/:attid
app.use('/static/uploads', (_req, res) => {
  res.status(403).send('Forbidden');
});

app.use(compression({ threshold: 1024 }));

// Static assets with 7-day browser caching & ETag revalidation
const staticOptions = { maxAge: '7d', etag: true, lastModified: true };
app.use('/static', express.static(path.join(ROOT_DIR, 'static'), staticOptions));
app.use('/src/assets', express.static(path.join(ROOT_DIR, 'src/assets'), staticOptions));

// Fast 404 for missing static assets so they never fall through to PostgreSQL session/data queries
app.use(['/static', '/src/assets'], (_req, res) => {
  res.status(404).send('Asset not found');
});

// Ensure all HTTPS cookies include SameSite=None; Secure; Partitioned (CHIPS)
// so cross-origin preview iframes and standalone production HTTPS domains preserve cookies cleanly.
app.use((req: Request, res: Response, next: NextFunction) => {
  if (isHttpsRequest(req)) {
    const origSetHeader = res.setHeader.bind(res);
    res.setHeader = ((name: string, value: number | string | readonly string[]) => {
      if (name.toLowerCase() === 'set-cookie') {
        const list = Array.isArray(value) ? [...value] : [String(value)];
        const patched = list.map((cookieStr) => {
          let c = String(cookieStr);
          if (!/;\s*samesite=/i.test(c)) {
            c += '; SameSite=None';
          } else {
            c = c.replace(/;\s*samesite=lax/i, '; SameSite=None');
          }
          if (!/;\s*secure\b/i.test(c)) {
            c += '; Secure';
          }
          if (!/;\s*partitioned\b/i.test(c)) {
            c += '; Partitioned';
          }
          return c;
        });
        return origSetHeader(name, patched);
      }
      return origSetHeader(name, value);
    }) as typeof res.setHeader;
  }
  next();
});

// Body & cookie parsing
app.use(express.urlencoded({ extended: true, limit: '15mb' }));
app.use(express.json({ limit: '15mb' }));
app.use(cookieParser());

// Persistent PostgreSQL-backed session store (lazy, zero startup probes or background timers)
// Wrapped with a short 30s in-memory read cache so authenticated page navigations avoid
// repeated cross-region Cloud SQL round-trips while still persisting every write/logout to PostgreSQL.
const PgSessionStore = connectPgSimple(session);
const sessionStore = isSqlConfigured()
  ? new PgSessionStore({
      pool: createPool(),
      tableName: 'user_sessions',
      createTableIfMissing: false,
      pruneSessionInterval: false,
    })
  : undefined;

if (sessionStore) {
  const SESSION_CACHE_TTL_MS = 30_000;
  const MAX_SESSION_CACHE_ENTRIES = 500;
  const sessionReadCache = new Map<string, { data: session.SessionData | null; expiresAt: number }>();

  const origGet = sessionStore.get.bind(sessionStore);
  const origSet = sessionStore.set.bind(sessionStore);
  const origDestroy = sessionStore.destroy.bind(sessionStore);

  sessionStore.get = (sid: string, callback: (err: unknown, session?: session.SessionData | null) => void) => {
    const cached = sessionReadCache.get(sid);
    if (cached && cached.expiresAt > Date.now()) {
      const cloned = cached.data ? (JSON.parse(JSON.stringify(cached.data)) as session.SessionData) : null;
      callback(null, cloned);
      return;
    }
    origGet(sid, (err, sess) => {
      if (!err) {
        if (sessionReadCache.size >= MAX_SESSION_CACHE_ENTRIES) {
          sessionReadCache.clear();
        }
        sessionReadCache.set(sid, {
          data: sess ? (JSON.parse(JSON.stringify(sess)) as session.SessionData) : null,
          expiresAt: Date.now() + SESSION_CACHE_TTL_MS,
        });
      }
      callback(err, sess);
    });
  };

  sessionStore.set = (sid: string, sess: session.SessionData, callback?: (err?: unknown) => void) => {
    origSet(sid, sess, (err) => {
      if (!err) {
        if (sessionReadCache.size >= MAX_SESSION_CACHE_ENTRIES) {
          sessionReadCache.clear();
        }
        sessionReadCache.set(sid, {
          data: JSON.parse(JSON.stringify(sess)) as session.SessionData,
          expiresAt: Date.now() + SESSION_CACHE_TTL_MS,
        });
      } else {
        sessionReadCache.delete(sid);
      }
      if (callback) callback(err);
    });
  };

  sessionStore.destroy = (sid: string, callback?: (err?: unknown) => void) => {
    sessionReadCache.delete(sid);
    origDestroy(sid, callback);
  };
}

app.use(
  session({
    name: 'pvc_session',
    secret: getSessionSecret(),
    store: sessionStore,
    resave: false,
    saveUninitialized: false,
    proxy: true,
    cookie: {
      httpOnly: true,
      maxAge: 1000 * 60 * 60 * 12,
      sameSite: 'lax',
      secure: false,
    },
  })
);

app.use((req, _res, next) => {
  const isHttps = isHttpsRequest(req);
  if (req.session && req.session.cookie) {
    req.session.cookie.sameSite = isHttps ? 'none' : 'lax';
    req.session.cookie.secure = isHttps;
  }
  next();
});

// Configure Nunjucks template engine
configureNunjucks(app, path.join(ROOT_DIR, 'templates'));

// Same-origin CSRF verification on all cookie-authenticated state-changing requests
app.use((req: Request, res: Response, next: NextFunction) => {
  if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') {
    next();
    return;
  }
  if (!isSameOriginRequest(req)) {
    if (req.headers['x-pvc-ajax'] === '1' || req.path.startsWith('/api/') || req.path.startsWith('/auth/')) {
      res.status(403).json({ ok: false, error: 'Cross-site request blocked.' });
    } else {
      res.status(403).send('Cross-site request blocked.');
    }
    return;
  }
  next();
});

// Always-connected Cloud SQL (PostgreSQL) request lifecycle middleware with per-request isolated write queue:
// 1. Isolates pending DB mutations inside AsyncLocalStorage so concurrent requests never collide.
// 2. Lazily loads latest authoritative data from PostgreSQL on each request (no startup probes).
// 3. Commits all queued Drizzle mutations inside a single PostgreSQL transaction BEFORE sending response.
app.use((req: Request, res: Response, next: NextFunction) => {
  if (req.path === '/healthz') {
    next();
    return;
  }

  store.runWithRequestScope(() => {
    store
      .syncFromDatabase()
      .then(() => {
        if (req.method !== 'GET' && req.method !== 'HEAD') {
          const origRedirect = res.redirect.bind(res);
          const origJson = res.json.bind(res);
          const origSend = res.send.bind(res);
          let flushed = false;

          const commitThen = (proceed: () => unknown): Response => {
            if (flushed || !store.hasPendingDbOps()) {
              flushed = true;
              proceed();
              return res;
            }
            flushed = true;
            store
              .flushDbWrites()
              .then(() => {
                proceed();
              })
              .catch((err) => {
                console.error('[PostgreSQL Commit Error]', err);
                if (!res.headersSent) {
                  if (req.headers['x-pvc-ajax'] === '1' || req.path.startsWith('/api/')) {
                    origJson.call(res.status(500), { ok: false, error: 'Failed to save changes. Please try again.' });
                  } else {
                    origSend.call(
                      res.status(500),
                      'Failed to save changes to the database. Please go back and try again.'
                    );
                  }
                }
              });
            return res;
          };

          res.redirect = ((arg1: number | string, arg2?: number | string) => {
            commitThen(() => {
              if (typeof arg1 === 'number') {
                origRedirect(arg1, String(arg2 || '/'));
              } else if (typeof arg2 === 'number') {
                origRedirect(arg2, arg1);
              } else {
                origRedirect(arg1);
              }
            });
          }) as unknown as typeof res.redirect;

          res.json = ((body?: unknown) => commitThen(() => origJson(body))) as typeof res.json;

          res.send = ((body?: unknown) => commitThen(() => origSend(body))) as typeof res.send;
        }
        next();
      })
      .catch((err) => {
        console.error('[PostgreSQL Load Error]', err);
        if (req.headers['x-pvc-ajax'] === '1' || req.path.startsWith('/api/')) {
          res.status(503).json({ ok: false, error: 'Database is temporarily unavailable. Please try again.' });
        } else {
          res.status(503).send('Database is temporarily unavailable. Please refresh and try again.');
        }
      });
  });
});

// Inject template locals & resolve authenticated user (PostgreSQL session -> signed HttpOnly cookie)
app.use((req: Request, res: Response, next: NextFunction) => {
  let userId: number | undefined = req.session?.userId;

  if (!userId && req.cookies?.pvc_auth) {
    const uidFromCookie = verifyAuthToken(String(req.cookies.pvc_auth));
    if (uidFromCookie) {
      userId = uidFromCookie;
      if (req.session) req.session.userId = uidFromCookie;
    }
  }

  const user = userId ? store.getUserById(userId) : undefined;

  res.locals.current_user = user
    ? { ...user, is_authenticated: true }
    : { id: null, username: 'Guest', is_admin: false, is_authenticated: false };

  res.locals.allow_public_registration =
    process.env.ALLOW_PUBLIC_REGISTRATION === 'true' || !store.hasAdmin();

  res.locals.request = {
    endpoint: '',
    path: req.path,
  };

  res.locals.get_flashed_messages = (_withCategories = true) => {
    const sessionFlashes = req.session?.flashes && req.session.flashes.length > 0 ? [...req.session.flashes] : [];
    if (req.session && sessionFlashes.length > 0) {
      req.session.flashes = [];
    }
    const userFlashes = consumeUserFlashes(user?.id);
    if (sessionFlashes.length > 0) return sessionFlashes;
    return userFlashes;
  };

  next();
});

// Register routes
app.use('/', authRouter);
app.use('/', mainRouter);
app.use('/pvc', pvcRouter);
app.use('/admin', adminRouter);

// 404 handler
app.use((_req, res) => {
  res.status(404).send('Page not found');
});

// 500 error handler
app.use((err: Error, _req: Request, res: Response, _next: NextFunction) => {
  console.error('[Server Error]', err);
  res.status(500).send('Internal server error');
});

const PORT = Number(process.env.PORT) || 3000;
app.listen(PORT, '0.0.0.0', () => {
  console.log(`PVC Calculation Studio listening on http://0.0.0.0:${PORT}`);
});
