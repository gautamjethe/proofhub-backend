const jwt = require('jsonwebtoken');
const config = require('../config');
const { one } = require('../db/pool');
const { unauthorized, forbidden } = require('../utils/errors');

const COOKIE = 'wh_token';

function signToken(user) {
  return jwt.sign({ sub: user.id, role: user.role }, config.jwtSecret, { expiresIn: config.jwtExpiresIn });
}

/** Short-lived token used only to open the realtime socket (the browser may connect to a different domain than the cookie's). */
function signSocketToken(user) {
  return jwt.sign({ sub: user.id, purpose: 'socket' }, config.jwtSecret, { expiresIn: '2m' });
}

/** Proves the password (or Google) step passed; only exchangeable for a session with a valid 2FA code. */
function signMfaToken(user) {
  return jwt.sign({ sub: user.id, purpose: 'mfa' }, config.jwtSecret, { expiresIn: '5m' });
}
function verifyMfaToken(token) {
  try {
    const p = jwt.verify(token, config.jwtSecret);
    return p.purpose === 'mfa' ? p.sub : null;
  } catch { return null; }
}

function cookieOptions() {
  return { httpOnly: true, sameSite: 'lax', secure: config.isProd, path: '/', maxAge: 7 * 24 * 3600 * 1000 };
}

function readToken(req) {
  const header = req.headers.authorization || '';
  if (header.startsWith('Bearer ')) return header.slice(7);
  return req.cookies?.[COOKIE] || null;
}

/** Load the session user, rejecting deactivated users and users of suspended/archived companies. */
async function loadSessionUser(token, { purpose } = {}) {
  if (!token) throw unauthorized();
  let payload;
  try {
    payload = jwt.verify(token, config.jwtSecret);
  } catch {
    throw unauthorized('Session expired, please sign in again');
  }
  // Session tokens have no purpose; socket tokens only open sockets and are refused by the API.
  if ((payload.purpose || undefined) !== purpose) throw unauthorized();
  const user = await one(
    `SELECT u.id, u.company_id, u.full_name, u.email, u.role, u.title, u.phone, u.avatar_color, u.timezone,
            u.date_format, u.theme, u.is_active, u.must_change_password, u.totp_enabled, u.google_sub, u.email_prefs,
            c.name AS company_name, c.status AS company_status
       FROM users u LEFT JOIN companies c ON c.id = u.company_id
      WHERE u.id = ?`,
    [payload.sub],
  );
  if (!user || !user.is_active) throw unauthorized('Account is deactivated');
  if (user.role !== 'owner' && user.company_status !== 'active') throw forbidden('Your company account is suspended');
  return user;
}

async function authenticate(req, _res, next) {
  req.user = await loadSessionUser(readToken(req));
  next();
}

const requireRole = (...roles) => (req, _res, next) => {
  if (!roles.includes(req.user.role)) throw forbidden();
  next();
};

module.exports = { COOKIE, signToken, signSocketToken, signMfaToken, verifyMfaToken, cookieOptions, readToken, loadSessionUser, authenticate, requireRole };
