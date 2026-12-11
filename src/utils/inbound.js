/**
 * Email-in addresses and parsing helpers.
 *   p-<token>@domain                 creates a task in the project with that inbound token
 *   r-<d|t><id>-<signature>@domain   replies to a discussion (d) or comments on a task (t)
 * Reply addresses are signed so they cannot be guessed for other discussions or tasks.
 */
const crypto = require('crypto');
const config = require('../config');

const enabled = () => !!(config.inbound.domain && config.inbound.secret);
const hmacKey = () => `${config.jwtSecret}:email-in`;
const sign = (kind, compactId) => crypto.createHmac('sha256', hmacKey()).update(`${kind}${compactId}`).digest('hex').slice(0, 16);
const compact = (uuid) => uuid.replace(/-/g, '').toLowerCase();
const expand = (hex) => `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;

function projectAddress(token) {
  return enabled() && token ? `p-${token}@${config.inbound.domain}` : null;
}

function replyAddress(kind, id) {
  if (!enabled()) return null;
  const c = compact(id);
  return `r-${kind}${c}-${sign(kind, c)}@${config.inbound.domain}`;
}

/** Notification links that can be answered by email get a matching Reply-To. */
function replyAddressForLink(link) {
  if (!enabled() || !link) return null;
  let m = /^\/projects\/[0-9a-f-]{36}\/discussions\?d=([0-9a-f-]{36})$/.exec(link);
  if (m) return replyAddress('d', m[1]);
  m = /^\/projects\/[0-9a-f-]{36}\/tasks\?task=([0-9a-f-]{36})$/.exec(link);
  if (m) return replyAddress('t', m[1]);
  return null;
}

/** Bare lowercase addresses from a header value like `"Ann" <ann@x.com>, bob@y.com`. */
function addresses(value) {
  const out = [];
  for (const part of [].concat(value || [])) {
    for (const m of String(part).matchAll(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g)) out.push(m[0].toLowerCase());
  }
  return [...new Set(out)];
}

/** Work out what an inbound address asks for: { type: 'project', token } | { type: 'reply', kind, id } | null */
function parseAddress(addr) {
  const [local, domain] = String(addr).toLowerCase().split('@');
  if (!local || domain !== config.inbound.domain) return null;
  const base = local.split('+')[0];
  let m = /^p-([a-z0-9]{12,40})$/.exec(base);
  if (m) return { type: 'project', token: m[1] };
  m = /^r-([dt])([0-9a-f]{32})-([0-9a-f]{16})$/.exec(base);
  if (m) {
    const expected = sign(m[1], m[2]);
    if (!crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(m[3]))) return null;
    return { type: 'reply', kind: m[1] === 'd' ? 'discussion' : 'task', id: expand(m[2]) };
  }
  return null;
}

/** Keep only the new part of a reply: drop quoted history and signatures. */
function stripQuoted(text) {
  const lines = String(text || '').replace(/\r\n?/g, '\n').split('\n');
  const out = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const t = line.trim();
    if (/^On .{4,200}wrote:$/i.test(t) || (/^On /i.test(t) && /wrote:$/i.test(`${t} ${(lines[i + 1] || '').trim()}`))) break;
    if (/^-{2,}\s*Original Message\s*-{2,}$/i.test(t) || /^_{10,}$/.test(t)) break;
    if (/^From:\s/i.test(t) && /^(Sent|Date|To|Subject):\s/i.test((lines[i + 1] || '').trim())) break;
    if (t === '--' || t === '-- ') break;
    if (/^Sent from my /i.test(t)) break;
    if (t.startsWith('>')) continue;
    out.push(line);
  }
  return out.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

/** Strip a leading "Re:"/"Fwd:" chain from a subject. */
const cleanSubject = (s) => String(s || '').replace(/^\s*((re|fw|fwd|aw|sv)\s*:\s*)+/i, '').trim();

/** Very small HTML → text fallback for emails without a plain-text part. */
function htmlToText(html) {
  return String(html || '')
    .replace(/<(style|script)[\s\S]*?<\/\1>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n').replace(/<\/(p|div|li|h\d|tr)>/gi, '\n')
    .replace(/<blockquote[\s\S]*?<\/blockquote>/gi, '')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/\n{3,}/g, '\n\n').trim();
}

module.exports = { enabled, projectAddress, replyAddress, replyAddressForLink, addresses, parseAddress, stripQuoted, cleanSubject, htmlToText };
