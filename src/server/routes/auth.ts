import crypto from 'crypto';
import express, { NextFunction, Request, Response } from 'express';
import bcrypt from 'bcryptjs';
import { adminAuth } from '../../lib/firebase-admin.js';
import { isSqlConfigured } from '../../db/index.js';
import { getOrCreateFirebaseUser } from '../../db/users.js';
import { createRateLimiter } from '../../middleware/rateLimit.js';
import { store } from '../store.js';
import { buildCookieHeader, isHttpsRequest, signAuthToken } from '../authToken.js';

export const authRouter = express.Router();

const userFlashQueue = new Map<number, Array<[string, string]>>();

const loginRateLimit = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  maxAttempts: 20,
  keyPrefix: 'login',
  message: 'Too many sign-in attempts. Please wait a few minutes before trying again.',
});

const registerRateLimit = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  maxAttempts: 10,
  keyPrefix: 'register',
  message: 'Too many registration attempts. Please try again later.',
});

export function flashMessage(req: Request, message: string, category = 'info'): void {
  if (req.session) {
    if (!req.session.flashes) req.session.flashes = [];
    req.session.flashes.push([category, message]);
  }
  const uid = req.session?.userId ?? (req.res?.locals?.current_user?.id as number | undefined);
  if (uid && Number.isFinite(uid)) {
    const existing = userFlashQueue.get(uid) || [];
    existing.push([category, message]);
    userFlashQueue.set(uid, existing);
  }
}

export function consumeUserFlashes(userId: number | null | undefined): Array<[string, string]> {
  if (!userId || !Number.isFinite(userId)) return [];
  const items = userFlashQueue.get(userId) || [];
  userFlashQueue.delete(userId);
  return items;
}

export function requireLogin(req: Request, res: Response, next: NextFunction): void {
  if (!res.locals.current_user?.is_authenticated) {
    if (req.headers['x-pvc-ajax'] === '1' || req.path.startsWith('/api/')) {
      res.status(401).json({ ok: false, error: 'Authentication required.' });
      return;
    }
    const nextUrl = encodeURIComponent(req.originalUrl || '/');
    res.redirect(`/login?next=${nextUrl}`);
    return;
  }
  next();
}

export function requireAdmin(req: Request, res: Response, next: NextFunction): void {
  if (!res.locals.current_user?.is_authenticated || !res.locals.current_user?.is_admin) {
    if (req.headers['x-pvc-ajax'] === '1' || req.path.startsWith('/api/')) {
      res.status(403).json({ ok: false, error: 'Administrator privileges required.' });
      return;
    }
    flashMessage(req, 'Admin access required.', 'danger');
    res.redirect('/');
    return;
  }
  next();
}

function sanitizeNextPath(raw: unknown): string {
  const s = String(raw || '').trim();
  if (s.startsWith('/') && !s.startsWith('//') && !s.startsWith('/\\')) {
    return s;
  }
  return '/';
}

authRouter.get('/login', (req, res) => {
  if (res.locals.current_user?.is_authenticated) {
    res.redirect('/');
    return;
  }
  res.locals.request.endpoint = 'auth.login';
  const nextUrl = sanitizeNextPath(req.query.next);
  res.render('login.html', {
    next_url: nextUrl !== '/' ? nextUrl : '',
    needs_admin_setup: !store.hasAdmin(),
  });
});

authRouter.post('/login', loginRateLimit, (req, res) => {
  res.locals.request.endpoint = 'auth.login';
  const username = String(req.body.username || '').trim();
  const passwordRaw = String(req.body.password || '');
  const passwordTrimmed = passwordRaw.trim();
  const safeNext = sanitizeNextPath(req.query.next || req.body.next);

  const user = store.getUserByUsername(username);
  const passwordValid =
    Boolean(user) &&
    (bcrypt.compareSync(passwordRaw, user!.password_hash) ||
      (passwordTrimmed !== passwordRaw && bcrypt.compareSync(passwordTrimmed, user!.password_hash)));

  if (!user || !passwordValid) {
    res.status(401).render('login.html', {
      login_error: 'Invalid username or password.',
      entered_username: username,
      next_url: safeNext !== '/' ? safeNext : '',
      needs_admin_setup: !store.hasAdmin(),
    });
    return;
  }

  // Auto-promote to admin only if zero admins exist yet
  if (!user.is_admin && !store.hasAdmin()) {
    store.updateUser(user.id, { is_admin: true }, user.id);
  }

  req.session.userId = user.id;

  const token = signAuthToken(user.id);
  const isHttps = isHttpsRequest(req);
  const maxAgeSec = 60 * 60 * 24 * 7;

  res.append('Set-Cookie', buildCookieHeader('pvc_auth', token, { maxAgeSec, httpOnly: true, isHttps }));

  req.session.save(() => {
    res.redirect(safeNext);
  });
});

authRouter.post('/auth/google', loginRateLimit, async (req, res) => {
  const idToken = String(req.body?.idToken || '').trim();
  if (!idToken) {
    res.status(400).json({ ok: false, error: 'Missing Google ID token.' });
    return;
  }

  try {
    const decoded = await adminAuth.verifyIdToken(idToken);
    if (!decoded.email || decoded.email_verified !== true) {
      res.status(401).json({ ok: false, error: 'Verified Google email is required.' });
      return;
    }
    const emailLower = decoded.email.trim().toLowerCase();
    const isOwnerAdmin = emailLower === 'cviclw@gmail.com';
    const displayName = typeof decoded.name === 'string' ? decoded.name : undefined;

    let userId: number;
    let username: string;
    let isAdmin: boolean;

    if (isSqlConfigured()) {
      const dbUser = await getOrCreateFirebaseUser(decoded.uid, emailLower, displayName, isOwnerAdmin);
      await store.syncFromDatabase();
      userId = dbUser.id;
      username = dbUser.username;
      isAdmin = dbUser.isAdmin;
    } else {
      let user = store.getUserByEmail(emailLower);
      if (!user && isOwnerAdmin) {
        user = store.getUserByUsername('admin');
        if (user) {
          store.updateUser(user.id, { email: emailLower, is_admin: true }, user.id);
        }
      }
      if (!user) {
        const baseUsername = emailLower.split('@')[0].replace(/[^a-z0-9_.-]/gi, '') || 'google_user';
        let candidate = baseUsername;
        let suffix = 1;
        while (store.getUserByUsername(candidate)) {
          candidate = `${baseUsername}${suffix++}`;
        }
        user = store.createUser({
          username: candidate,
          email: emailLower,
          full_name: displayName || candidate,
          contact_no: null,
          designation: isOwnerAdmin ? 'Principal Consultant' : 'Analyst',
          control_no: null,
          password_hash: bcrypt.hashSync(crypto.randomBytes(24).toString('hex'), 10),
          is_admin: isOwnerAdmin || !store.hasAdmin(),
        });
      } else if (isOwnerAdmin && !user.is_admin) {
        store.updateUser(user.id, { is_admin: true }, user.id);
      }
      userId = user.id;
      username = user.username;
      isAdmin = user.is_admin;
    }

    req.session.userId = userId;
    const token = signAuthToken(userId);
    const isHttps = isHttpsRequest(req);
    const maxAgeSec = 60 * 60 * 24 * 7;

    res.append('Set-Cookie', buildCookieHeader('pvc_auth', token, { maxAgeSec, httpOnly: true, isHttps }));

    const safeNext = sanitizeNextPath(req.body?.next);

    req.session.save(() => {
      res.json({
        ok: true,
        redirect: safeNext,
        redirectUrl: safeNext,
        user: { id: userId, username, is_admin: isAdmin },
      });
    });
  } catch (err) {
    console.error('[Google Auth Error]', err);
    res.status(401).json({
      ok: false,
      error: 'Google sign-in verification failed. Please try again.',
    });
  }
});

authRouter.get('/register', (req, res) => {
  res.locals.request.endpoint = 'auth.register';
  const allowRegistration = process.env.ALLOW_PUBLIC_REGISTRATION === 'true' || !store.hasAdmin();
  if (!allowRegistration) {
    flashMessage(req, 'Self-registration is disabled. Sign in with Google or ask an administrator to create an account.', 'info');
    res.redirect('/login');
    return;
  }
  res.render('register.html', { is_first_admin_setup: !store.hasAdmin() });
});

authRouter.post('/register', registerRateLimit, (req, res) => {
  res.locals.request.endpoint = 'auth.register';
  const isFirstAdminSetup = !store.hasAdmin();
  const allowRegistration = process.env.ALLOW_PUBLIC_REGISTRATION === 'true' || isFirstAdminSetup;
  if (!allowRegistration) {
    flashMessage(req, 'Self-registration is disabled. Contact an administrator.', 'danger');
    res.redirect('/login');
    return;
  }

  const username = String(req.body.username || '').trim();
  const password = String(req.body.password || '');
  const email = String(req.body.email || '').trim();
  const fullName = String(req.body.fullname || '').trim();
  const contactNo = String(req.body.contactno || '').trim();
  const designation = String(req.body.designation || '').trim();
  const controlNo = String(req.body.controlno || '').trim();

  if (!username || !password) {
    flashMessage(req, 'Username and password are required.', 'danger');
    res.redirect('/register');
    return;
  }
  if (password.length < 8) {
    flashMessage(req, 'Password must be at least 8 characters long.', 'danger');
    res.redirect('/register');
    return;
  }
  if (store.getUserByUsername(username)) {
    flashMessage(req, 'Username already taken.', 'danger');
    res.redirect('/register');
    return;
  }

  store.createUser({
    username,
    email: email || null,
    full_name: fullName || null,
    contact_no: contactNo || null,
    designation: designation || null,
    control_no: controlNo || null,
    password_hash: bcrypt.hashSync(password, 10),
    is_admin: isFirstAdminSetup,
  });

  flashMessage(
    req,
    isFirstAdminSetup ? 'Admin account created. Please sign in.' : 'Account created. Please sign in.',
    'success'
  );
  res.redirect('/login');
});

authRouter.get('/logout', (req, res) => {
  const isHttps = isHttpsRequest(req);
  const finish = () => {
    res.append('Set-Cookie', buildCookieHeader('pvc_auth', '', { maxAgeSec: 0, httpOnly: true, isHttps }));
    res.append('Set-Cookie', buildCookieHeader('pvc_session', '', { maxAgeSec: 0, httpOnly: true, isHttps }));
    res.redirect('/login');
  };
  if (req.session) {
    req.session.destroy(() => finish());
  } else {
    finish();
  }
});
