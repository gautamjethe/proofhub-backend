const router = require('express').Router();
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const QRCode = require('qrcode');
const { z } = require('zod');
const config = require('../config');
const { one, query } = require('../db/pool');
const { validate } = require('../utils/validate');
const { HttpError, unauthorized, forbidden, badRequest } = require('../utils/errors');
const totp = require('../utils/totp');
const { EMAIL_PREFS, readPrefs } = require('../utils/prefs');
const { withPermissions } = require('../utils/permissions');
const { ipAllowed } = require('../utils/ip');
const { logActivity } = require('../utils/activity');
const {
  COOKIE, signToken, signSocketToken, signMfaToken, verifyMfaToken, cookieOptions, authenticate,
} = require('../middleware/auth');

const publicUser = (u) => ({
  id: u.id, company_id: u.company_id, company_name: u.company_name ?? null, full_name: u.full_name, email: u.email,
  role: u.role, title: u.title, phone: u.phone, avatar_color: u.avatar_color, timezone: u.timezone,
  date_format: u.date_format, theme: u.theme, must_change_password: !!u.must_change_password,
  two_factor_enabled: !!u.totp_enabled, google_linked: !!u.google_sub, email_prefs: readPrefs(u.email_prefs),
  role_id: u.role_id || null, role_name: u.role_name || null, is_external: u.role === 'client' || u.role === 'guest',
  permissions: u.perms ? [...u.perms] : [],
});

// Small in-memory throttle: 10 failures per key per 15 minutes (password and 2FA attempts).
const failures = new Map();
const WINDOW = 15 * 60 * 1000;
function throttled(key) {
  const f = failures.get(key);
  if (!f || Date.now() - f.first > WINDOW) return false;
  return f.count >= 10;
}
function recordFailure(key) {
  const f = failures.get(key);
  if (!f || Date.now() - f.first > WINDOW) failures.set(key, { first: Date.now(), count: 1 });
  else f.count++;
}

const USER_SQL = `SELECT u.*, c.name AS company_name, c.status AS company_status,
                         c.ip_restrict, c.ip_restrict_admins, c.ip_allowlist
                    FROM users u LEFT JOIN companies c ON c.id = u.company_id`;

function assertCanSignIn(user, req) {
  if (!user.is_active) throw forbidden('Your account has been deactivated');
  if (user.role !== 'owner' && user.company_status !== 'active') throw forbidden('Your company account is suspended');
  if (!ipAllowed(user, req.ip)) {
    logBlocked(user, req.ip);
    throw forbidden(`Sign-in from your network (${req.ip}) is not allowed by your company. Contact your admin.`);
  }
}

/** Record refused sign-ins in the company activity log (at most once per user and IP per 10 minutes). */
const blockedSeen = new Map();
function logBlocked(user, ip) {
  const key = `${user.id}|${ip}`;
  if (Date.now() - (blockedSeen.get(key) || 0) < 10 * 60 * 1000) return;
  blockedSeen.set(key, Date.now());
  if (blockedSeen.size > 5000) blockedSeen.clear();
  logActivity({ companyId: user.company_id, userId: user.id, entityType: 'user', entityId: user.id, action: 'security.ip_blocked',
    summary: `Sign-in blocked from ${ip} (not in the allowed IP list)` }).catch(() => {});
}

function startSession(res, user) {
  res.cookie(COOKIE, signToken(user), cookieOptions());
}

/* ---------------- password sign-in ---------------- */

router.get('/providers', (_req, res) => res.json({ google: !!(config.google.clientId && config.google.clientSecret) }));

router.post('/login', async (req, res) => {
  const { email, password } = validate(z.object({ email: z.string().email(), password: z.string().min(1) }), req.body);
  const key = `${email.toLowerCase()}|${req.ip}`;
  if (throttled(key)) throw new HttpError(429, 'Too many attempts. Try again in a few minutes.');

  const user = await one(`${USER_SQL} WHERE u.email = ?`, [email.toLowerCase()]);
  if (!user || !(await bcrypt.compare(password, user.password_hash))) {
    recordFailure(key);
    throw unauthorized('Incorrect email or password');
  }
  assertCanSignIn(user, req);
  failures.delete(key);

  // Second step: no session until a valid authenticator or recovery code is given.
  if (user.totp_enabled) return res.json({ mfa_required: true, mfa_token: signMfaToken(user) });
  startSession(res, user);
  res.json({ user: publicUser(await withPermissions(user)) });
});

/** Second sign-in step: exchange the short-lived MFA token + a TOTP or recovery code for a session. */
router.post('/2fa/login', async (req, res) => {
  const { mfa_token, code } = validate(z.object({ mfa_token: z.string().min(1), code: z.string().trim().min(6).max(20) }), req.body);
  const userId = verifyMfaToken(mfa_token);
  if (!userId) throw unauthorized('Sign-in expired. Please start again.');
  const key = `mfa|${userId}`;
  if (throttled(key)) throw new HttpError(429, 'Too many attempts. Try again in a few minutes.');

  const user = await one(`${USER_SQL} WHERE u.id = ?`, [userId]);
  if (!user || !user.totp_enabled) throw unauthorized('Sign-in expired. Please start again.');
  assertCanSignIn(user, req);
  if (!(await checkSecondFactor(user, code))) {
    recordFailure(key);
    throw unauthorized('That code is not valid');
  }
  failures.delete(key);
  startSession(res, user);
  res.json({ user: publicUser(await withPermissions(user)) });
});

/** Accepts a 6-digit authenticator code (no replays) or an unused recovery code (consumed on use). */
async function checkSecondFactor(user, code) {
  const clean = code.replace(/\s/g, '');
  if (/^\d{6}$/.test(clean)) {
    const step = totp.verifyCode(totp.decrypt(user.totp_secret), clean, user.totp_last_step);
    if (step === null) return false;
    // Conditional update so two parallel requests can't both use the same code.
    const r = await query('UPDATE users SET totp_last_step = ? WHERE id = ? AND (totp_last_step IS NULL OR totp_last_step < ?)', [step, user.id, step]);
    return r.affectedRows === 1;
  }
  const hashes = JSON.parse(user.totp_recovery || '[]');
  const h = totp.hashCode(clean);
  if (!hashes.includes(h)) return false;
  const r = await query('UPDATE users SET totp_recovery = ? WHERE id = ? AND totp_recovery = ?', [JSON.stringify(hashes.filter((x) => x !== h)), user.id, user.totp_recovery]);
  return r.affectedRows === 1;
}

router.post('/logout', (_req, res) => {
  res.clearCookie(COOKIE, { path: '/' });
  res.json({ ok: true });
});

router.get('/me', authenticate, (req, res) => res.json({ user: publicUser(req.user) }));

// Fetched through the same-origin proxy, then sent in the Socket.io handshake.
router.get('/socket-token', authenticate, (req, res) => res.json({ token: signSocketToken(req.user) }));

router.patch('/me', authenticate, async (req, res) => {
  const prefShape = Object.fromEntries(Object.keys(EMAIL_PREFS).map((k) => [k, z.boolean().optional()]));
  const data = validate(z.object({
    full_name: z.string().trim().min(1).max(160).optional(),
    title: z.string().trim().max(120).nullable().optional(),
    phone: z.string().trim().max(40).nullable().optional(),
    timezone: z.string().max(64).optional(),
    date_format: z.enum(['DD/MM/YYYY', 'MM/DD/YYYY', 'YYYY-MM-DD']).optional(),
    theme: z.enum(['light', 'dark', 'system']).optional(),
    avatar_color: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(),
    email_prefs: z.object(prefShape).strict().optional(),
  }), req.body);
  const set = { ...data };
  if (data.email_prefs) set.email_prefs = JSON.stringify({ ...readPrefs(req.user.email_prefs), ...data.email_prefs });
  const keys = Object.keys(set);
  if (keys.length) {
    await query(`UPDATE users SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`, [...keys.map((k) => set[k]), req.user.id]);
  }
  res.json({ user: publicUser({ ...req.user, ...set }) });
});

router.get('/email-preferences', authenticate, (req, res) => {
  res.json({ options: EMAIL_PREFS, prefs: readPrefs(req.user.email_prefs), smtp_configured: !!config.smtp.host });
});

router.post('/change-password', authenticate, async (req, res) => {
  const { current_password, new_password } = validate(z.object({
    current_password: z.string().min(1),
    new_password: z.string().min(8, 'Use at least 8 characters').max(128),
  }), req.body);
  const row = await one('SELECT password_hash FROM users WHERE id = ?', [req.user.id]);
  if (!(await bcrypt.compare(current_password, row.password_hash))) throw badRequest('Current password is incorrect');
  if (current_password === new_password) throw badRequest('Choose a password different from the current one');
  await query('UPDATE users SET password_hash = ?, must_change_password = 0 WHERE id = ?', [await bcrypt.hash(new_password, 10), req.user.id]);
  res.json({ ok: true });
});

/* ---------------- two-factor setup ---------------- */

/** Start (or restart) setup: a new secret is stored but not active until a code confirms it. */
router.post('/2fa/setup', authenticate, async (req, res) => {
  if (req.user.totp_enabled) throw badRequest('Two-factor authentication is already on');
  const secret = totp.generateSecret();
  await query('UPDATE users SET totp_secret = ?, totp_last_step = NULL WHERE id = ?', [totp.encrypt(secret), req.user.id]);
  const url = totp.otpauthUrl(secret, req.user.email);
  res.json({ secret, otpauth_url: url, qr: await QRCode.toDataURL(url, { margin: 1, width: 220 }) });
});

router.post('/2fa/enable', authenticate, async (req, res) => {
  const { code } = validate(z.object({ code: z.string().trim().min(6).max(10) }), req.body);
  const row = await one('SELECT totp_secret, totp_enabled FROM users WHERE id = ?', [req.user.id]);
  if (row.totp_enabled) throw badRequest('Two-factor authentication is already on');
  if (!row.totp_secret) throw badRequest('Start setup first');
  const step = totp.verifyCode(totp.decrypt(row.totp_secret), code);
  if (step === null) throw badRequest('That code is not valid. Check the time on your phone and try again.');
  const codes = totp.generateRecoveryCodes();
  await query('UPDATE users SET totp_enabled = 1, totp_last_step = ?, totp_recovery = ? WHERE id = ?', [step, JSON.stringify(codes.map(totp.hashCode)), req.user.id]);
  res.json({ recovery_codes: codes });
});

/** Turning 2FA off (or new recovery codes) needs the password and a current code. */
async function confirmIdentity(user, password, code) {
  const row = await one('SELECT * FROM users WHERE id = ?', [user.id]);
  if (!(await bcrypt.compare(password, row.password_hash))) throw badRequest('Password is incorrect');
  if (!(await checkSecondFactor(row, code))) throw badRequest('That code is not valid');
}

router.post('/2fa/disable', authenticate, async (req, res) => {
  const { password, code } = validate(z.object({ password: z.string().min(1), code: z.string().trim().min(6).max(20) }), req.body);
  if (!req.user.totp_enabled) throw badRequest('Two-factor authentication is not on');
  await confirmIdentity(req.user, password, code);
  await query('UPDATE users SET totp_enabled = 0, totp_secret = NULL, totp_recovery = NULL, totp_last_step = NULL WHERE id = ?', [req.user.id]);
  res.json({ ok: true });
});

router.post('/2fa/recovery-codes', authenticate, async (req, res) => {
  const { password, code } = validate(z.object({ password: z.string().min(1), code: z.string().trim().min(6).max(20) }), req.body);
  if (!req.user.totp_enabled) throw badRequest('Two-factor authentication is not on');
  await confirmIdentity(req.user, password, code);
  const codes = totp.generateRecoveryCodes();
  await query('UPDATE users SET totp_recovery = ? WHERE id = ?', [JSON.stringify(codes.map(totp.hashCode)), req.user.id]);
  res.json({ recovery_codes: codes });
});

/* ---------------- Google sign-in (OpenID Connect, authorization code flow) ---------------- */

const STATE_COOKIE = 'wh_oauth';
const redirectUri = () => `${config.clientOrigin}/api/auth/google/callback`;
const googleEnabled = () => !!(config.google.clientId && config.google.clientSecret);
const fail = (res, code) => res.redirect(`/login?error=${code}`);

/** mode=link (from Settings, signed in) connects Google to the current account; otherwise signs in. */
router.get('/google', (req, res) => {
  if (!googleEnabled()) return fail(res, 'google_disabled');
  const state = crypto.randomBytes(24).toString('base64url');
  const mode = req.query.mode === 'link' ? 'link' : 'login';
  res.cookie(STATE_COOKIE, JSON.stringify({ state, mode }), { httpOnly: true, sameSite: 'lax', secure: config.isProd, path: '/', maxAge: 10 * 60 * 1000 });
  const params = new URLSearchParams({
    client_id: config.google.clientId, redirect_uri: redirectUri(), response_type: 'code',
    scope: 'openid email profile', state, prompt: 'select_account',
  });
  res.redirect(`https://accounts.google.com/o/oauth2/v2/auth?${params}`);
});

router.get('/google/callback', async (req, res) => {
  let saved = null;
  try { saved = JSON.parse(req.cookies?.[STATE_COOKIE] || 'null'); } catch { saved = null; }
  res.clearCookie(STATE_COOKIE, { path: '/' });
  const back = saved?.mode === 'link' ? '/settings?tab=password&google=' : '/login?error=';
  if (!googleEnabled()) return fail(res, 'google_disabled');
  if (req.query.error) return res.redirect(`${back}cancelled`);
  if (!saved?.state || typeof req.query.state !== 'string' || req.query.state.length !== saved.state.length
    || !crypto.timingSafeEqual(Buffer.from(req.query.state), Buffer.from(saved.state))) {
    return res.redirect(`${back}state`);
  }

  // Exchange the code. The ID token comes straight from Google's token endpoint over TLS, which
  // OpenID Connect Core §3.1.3.7 accepts in place of signature validation; we still check iss/aud/exp.
  let claims;
  try {
    const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        code: String(req.query.code || ''), client_id: config.google.clientId, client_secret: config.google.clientSecret,
        redirect_uri: redirectUri(), grant_type: 'authorization_code',
      }),
    });
    const tokens = await tokenRes.json();
    if (!tokenRes.ok || !tokens.id_token) throw new Error(tokens.error_description || tokens.error || 'token exchange failed');
    claims = JSON.parse(Buffer.from(tokens.id_token.split('.')[1], 'base64url').toString('utf8'));
  } catch (err) {
    console.error('Google sign-in failed:', err.message);
    return res.redirect(`${back}google_failed`);
  }
  const issOk = ['https://accounts.google.com', 'accounts.google.com'].includes(claims.iss);
  if (!issOk || claims.aud !== config.google.clientId || claims.exp * 1000 < Date.now() || !claims.sub) return res.redirect(`${back}google_failed`);
  if (!claims.email || claims.email_verified !== true) return res.redirect(`${back}email_unverified`);

  // Link mode: attach this Google account to the signed-in user.
  if (saved.mode === 'link') {
    const token = req.cookies?.[COOKIE];
    let current;
    try { current = await require('../middleware/auth').loadSessionUser(token); } catch { return fail(res, 'session'); }
    const taken = await one('SELECT id FROM users WHERE google_sub = ? AND id <> ?', [claims.sub, current.id]);
    if (taken) return res.redirect('/settings?tab=password&google=in_use');
    await query('UPDATE users SET google_sub = ? WHERE id = ?', [claims.sub, current.id]);
    return res.redirect('/settings?tab=password&google=linked');
  }

  // Sign-in: invite-only, so the person must already have an account (matched by Google ID, then email).
  let user = await one(`${USER_SQL} WHERE u.google_sub = ?`, [claims.sub]);
  if (!user) {
    user = await one(`${USER_SQL} WHERE u.email = ?`, [claims.email.toLowerCase()]);
    if (!user) return fail(res, 'no_account');
    if (user.google_sub && user.google_sub !== claims.sub) return fail(res, 'google_mismatch');
    await query('UPDATE users SET google_sub = ? WHERE id = ?', [claims.sub, user.id]);
  }
  if (!user.is_active) return fail(res, 'deactivated');
  if (user.role !== 'owner' && user.company_status !== 'active') return fail(res, 'suspended');
  if (!ipAllowed(user, req.ip)) { logBlocked(user, req.ip); return fail(res, 'ip_blocked'); }
  if (user.totp_enabled) return res.redirect(`/login?mfa=${encodeURIComponent(signMfaToken(user))}`);
  startSession(res, user);
  res.redirect('/me');
});

router.post('/google/unlink', authenticate, async (req, res) => {
  await query('UPDATE users SET google_sub = NULL WHERE id = ?', [req.user.id]);
  res.json({ ok: true });
});

module.exports = router;
module.exports.publicUser = publicUser;
