require('dotenv').config();

function required(name, fallback) {
  const v = process.env[name] ?? fallback;
  if (v === undefined || v === '') throw new Error(`Missing env var ${name}`);
  return v;
}

const config = {
  port: Number(process.env.PORT || 4000),
  clientOrigin: process.env.CLIENT_ORIGIN || 'http://localhost:3000',
  isProd: process.env.NODE_ENV === 'production',
  // How many proxies sit in front of the API (used to find the client's IP for IP restrictions and throttling).
  // 1 = the Next.js app calls the API directly (Railway private networking). Add one per extra proxy.
  trustProxy: Number(process.env.TRUST_PROXY ?? 1),
  db: {
    host: process.env.DB_HOST || '127.0.0.1',
    port: Number(process.env.DB_PORT || 3306),
    user: process.env.DB_USER || 'root',
    password: process.env.DB_PASSWORD || '',
    database: process.env.DB_NAME || 'proofhub',
  },
  jwtSecret: required('JWT_SECRET'),
  uploadDir: require('path').resolve(__dirname, '..', process.env.UPLOAD_DIR || 'uploads'),
  maxUploadBytes: Number(process.env.MAX_UPLOAD_MB || 25) * 1024 * 1024,
  jwtExpiresIn: process.env.JWT_EXPIRES_IN || '7d',
  // Google sign-in (optional). Redirect URI to register: <CLIENT_ORIGIN>/api/auth/google/callback
  google: {
    clientId: process.env.GOOGLE_CLIENT_ID || '',
    clientSecret: process.env.GOOGLE_CLIENT_SECRET || '',
  },
  // Optional email-in: an inbound-email provider (Mailgun, SendGrid, Postmark…) posts received mail to
  // <API>/api/inbound/email?secret=INBOUND_EMAIL_SECRET for addresses at INBOUND_EMAIL_DOMAIN.
  inbound: {
    domain: (process.env.INBOUND_EMAIL_DOMAIN || '').trim().toLowerCase(),
    secret: process.env.INBOUND_EMAIL_SECRET || '',
  },
  smtp: {
    host: process.env.SMTP_HOST || '',
    port: Number(process.env.SMTP_PORT || 587),
    user: process.env.SMTP_USER || '',
    pass: process.env.SMTP_PASS || '',
    from: process.env.MAIL_FROM || 'Workhub <no-reply@example.com>',
  },
};

if (config.isProd && config.jwtSecret === 'change-me') {
  throw new Error('JWT_SECRET must be set in production');
}

module.exports = config;
