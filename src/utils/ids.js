const crypto = require('crypto');

const uuid = () => crypto.randomUUID();

const AVATAR_COLORS = ['#6366f1', '#0ea5e9', '#10b981', '#f59e0b', '#ef4444', '#8b5cf6', '#ec4899', '#14b8a6', '#84cc16', '#f97316'];
const pickColor = (seed = '') => {
  let h = 0;
  for (const c of seed) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return AVATAR_COLORS[h % AVATAR_COLORS.length];
};

/** Readable temporary password for invitations. */
const tempPassword = () => crypto.randomBytes(9).toString('base64url');

module.exports = { uuid, pickColor, tempPassword };
