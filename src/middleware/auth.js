const jwt = require('jsonwebtoken');
const config = require('../config');
const { one } = require('../db/pool');
const { unauthorized, forbidden } = require('../utils/errors');
const { withPermissions } = require('../utils/permissions');
const { ipAllowed } = require('../utils/ip');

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

const IP_BLOCKED = 'Access from your network is not allowed by your company. Contact your admin.';

/**
 * Load the session user, rejecting deactivated users, users of suspended/archived companies and requests from
 * outside the company's allowed IP ranges. The user gets `perms` (a Set) and `role_name`.
 */
async function loadSessionUser(token, { purpose, ip } = {}) {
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
            u.date_format, u.theme, u.is_active, u.must_change_password, u.totp_enabled, u.google_sub, u.email_prefs, u.role_id,
            c.name AS company_name, c.status AS company_status, c.ip_restrict, c.ip_restrict_admins, c.ip_allowlist
       FROM users u LEFT JOIN companies c ON c.id = u.company_id
      WHERE u.id = ?`,
    [payload.sub],
  );
  if (!user || !user.is_active) throw unauthorized('Account is deactivated');
  if (user.role !== 'owner' && user.company_status !== 'active') throw forbidden('Your company account is suspended');
  if (ip !== undefined && !ipAllowed(user, ip)) throw unauthorized(IP_BLOCKED);
  const { ip_allowlist, ...rest } = user; // eslint-disable-line no-unused-vars
  return withPermissions(rest);
}

async function authenticate(req, _res, next) {
  req.user = await loadSessionUser(readToken(req), { ip: req.ip });
  next();
}

const requireRole = (...roles) => (req, _res, next) => {
  if (!roles.includes(req.user.role)) throw forbidden();
  next();
};

module.exports = { IP_BLOCKED, COOKIE, signToken, signSocketToken, signMfaToken, verifyMfaToken, cookieOptions, readToken, loadSessionUser, authenticate, requireRole };
