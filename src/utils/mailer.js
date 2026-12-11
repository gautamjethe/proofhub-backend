const nodemailer = require('nodemailer');
const config = require('../config');

let transport = null;
if (config.smtp.host) {
  transport = nodemailer.createTransport({
    host: config.smtp.host,
    port: config.smtp.port,
    secure: config.smtp.port === 465,
    auth: config.smtp.user ? { user: config.smtp.user, pass: config.smtp.pass } : undefined,
  });
}

/** Send an email, or print it to the console when SMTP is not configured (local dev). */
async function sendMail({ to, subject, text, html, replyTo }) {
  if (!transport) {
    console.log(`\n--- email (SMTP not configured) ---\nTo: ${to}\n${replyTo ? `Reply-To: ${replyTo}\n` : ''}Subject: ${subject}\n\n${text}\n----------------------------------\n`);
    return { delivered: false };
  }
  await transport.sendMail({ from: config.smtp.from, to, subject, text, html, replyTo: replyTo || undefined });
  return { delivered: true };
}

/** Fire-and-forget: never let a mail failure break the request that triggered it. */
function queueMail(mail) {
  setImmediate(() => sendMail(mail).catch((err) => console.error('email failed:', err.message)));
}

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/** Simple branded layout used by every notification email. */
function layout({ heading, body, ctaLabel, ctaUrl, footer }) {
  return `<!doctype html><html><body style="margin:0;background:#f4f5f7;font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;color:#1f2430">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="padding:24px 12px"><tr><td align="center">
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:520px;background:#fff;border:1px solid #e3e6eb;border-radius:10px">
      <tr><td style="padding:18px 24px;border-bottom:1px solid #eef0f3;font-weight:600;font-size:15px">Workhub</td></tr>
      <tr><td style="padding:24px">
        <h1 style="margin:0 0 10px;font-size:17px;line-height:1.4">${esc(heading)}</h1>
        ${body ? `<p style="margin:0 0 18px;font-size:14px;line-height:1.6;color:#4b5263;white-space:pre-wrap">${esc(body)}</p>` : ''}
        ${ctaUrl ? `<a href="${esc(ctaUrl)}" style="display:inline-block;background:#2563eb;color:#fff;text-decoration:none;padding:10px 16px;border-radius:6px;font-size:14px;font-weight:600">${esc(ctaLabel || 'Open in Workhub')}</a>` : ''}
      </td></tr>
      <tr><td style="padding:14px 24px;border-top:1px solid #eef0f3;font-size:12px;color:#8a91a0">${esc(footer || 'You can change which emails you get in Settings → Email preferences.')}</td></tr>
    </table>
  </td></tr></table></body></html>`;
}

function notificationEmail({ to, subject, heading, body, link, replyTo }) {
  const url = link ? `${config.clientOrigin}${link}` : `${config.clientOrigin}/me`;
  const replyHint = replyTo ? 'Reply to this email to post your reply in Workhub.' : '';
  return {
    to,
    subject,
    replyTo,
    text: `${heading}\n\n${body ? `${body}\n\n` : ''}Open: ${url}\n${replyHint ? `\n${replyHint}\n` : ''}\nChange which emails you get: ${config.clientOrigin}/settings?tab=email\n`,
    html: layout({ heading, body, ctaLabel: 'Open in Workhub', ctaUrl: url, footer: replyHint ? `${replyHint} You can change which emails you get in Settings → Email preferences.` : undefined }),
  };
}

function inviteEmail({ name, email, password, companyName, role }) {
  const loginUrl = `${config.clientOrigin}/login`;
  const roleText = role === 'admin' ? 'Company Admin' : role === 'client' ? 'a client' : role === 'guest' ? 'a guest' : 'a team member';
  const text = `Hi ${name},\n\nYou've been added to ${companyName} as ${roleText}.\n\nSign in: ${loginUrl}\nEmail: ${email}\nTemporary password: ${password}\n\nYou'll be asked to choose a new password after signing in.\n`;
  return {
    to: email,
    subject: `You've been invited to ${companyName} on Workhub`,
    text,
    html: layout({
      heading: `You've been invited to ${companyName}`,
      body: `Hi ${name},\n\nYou've been added as ${roleText}.\n\nEmail: ${email}\nTemporary password: ${password}\n\nYou'll be asked to choose a new password after signing in.`,
      ctaLabel: 'Sign in', ctaUrl: loginUrl, footer: 'If you weren’t expecting this, you can ignore this email.',
    }),
  };
}

module.exports = { sendMail, queueMail, inviteEmail, notificationEmail, layout };
