const router = require('express').Router();
const bcrypt = require('bcryptjs');
const { z } = require('zod');
const { one, query } = require('../db/pool');
const { validate } = require('../utils/validate');
const { HttpError, unauthorized, forbidden, badRequest } = require('../utils/errors');
const { COOKIE, signToken, signSocketToken, cookieOptions, authenticate } = require('../middleware/auth');

const publicUser = (u) => ({
  id: u.id, company_id: u.company_id, company_name: u.company_name ?? null, full_name: u.full_name, email: u.email,
  role: u.role, title: u.title, phone: u.phone, avatar_color: u.avatar_color, timezone: u.timezone,
  date_format: u.date_format, theme: u.theme, must_change_password: !!u.must_change_password,
});

// Very small in-memory login throttle: 10 failures per email+IP per 15 minutes.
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

router.post('/login', async (req, res) => {
  const { email, password } = validate(z.object({ email: z.string().email(), password: z.string().min(1) }), req.body);
  const key = `${email.toLowerCase()}|${req.ip}`;
  if (throttled(key)) throw new HttpError(429, 'Too many attempts. Try again in a few minutes.');

  const user = await one(
    `SELECT u.*, c.name AS company_name, c.status AS company_status
       FROM users u LEFT JOIN companies c ON c.id = u.company_id WHERE u.email = ?`,
    [email.toLowerCase()],
  );
  if (!user || !(await bcrypt.compare(password, user.password_hash))) {
    recordFailure(key);
    throw unauthorized('Incorrect email or password');
  }
  if (!user.is_active) throw forbidden('Your account has been deactivated');
  if (user.role !== 'owner' && user.company_status !== 'active') throw forbidden('Your company account is suspended');

  failures.delete(key);
  const token = signToken(user);
  res.cookie(COOKIE, token, cookieOptions());
  res.json({ user: publicUser(user), token });
});

router.post('/logout', (_req, res) => {
  res.clearCookie(COOKIE, { path: '/' });
  res.json({ ok: true });
});

router.get('/me', authenticate, (req, res) => res.json({ user: publicUser(req.user) }));

// Fetched through the same-origin proxy, then sent in the Socket.io handshake.
router.get('/socket-token', authenticate, (req, res) => res.json({ token: signSocketToken(req.user) }));

router.patch('/me', authenticate, async (req, res) => {
  const data = validate(z.object({
    full_name: z.string().trim().min(1).max(160).optional(),
    title: z.string().trim().max(120).nullable().optional(),
    phone: z.string().trim().max(40).nullable().optional(),
    timezone: z.string().max(64).optional(),
    date_format: z.enum(['DD/MM/YYYY', 'MM/DD/YYYY', 'YYYY-MM-DD']).optional(),
    theme: z.enum(['light', 'dark', 'system']).optional(),
    avatar_color: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(),
  }), req.body);
  const keys = Object.keys(data);
  if (keys.length) {
    await query(`UPDATE users SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`, [...keys.map((k) => data[k]), req.user.id]);
  }
  res.json({ user: publicUser({ ...req.user, ...data }) });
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

module.exports = router;
module.exports.publicUser = publicUser;
