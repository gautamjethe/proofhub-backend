/** IP allowlists: single addresses or CIDR ranges, IPv4 and IPv6. */
const net = require('net');

/** "::ffff:1.2.3.4" -> "1.2.3.4"; strips IPv6 zone ids. */
function normalize(ip) {
  let s = String(ip || '').trim();
  if (s.startsWith('::ffff:') && net.isIPv4(s.slice(7))) s = s.slice(7);
  const zone = s.indexOf('%');
  if (zone > 0) s = s.slice(0, zone);
  return s;
}

/** Parse "1.2.3.4", "10.0.0.0/8" or "2001:db8::/32". Returns { address, prefix, family } or null. */
function parseRule(text) {
  const [addrRaw, prefixRaw, extra] = String(text || '').trim().split('/');
  if (extra !== undefined) return null;
  const address = normalize(addrRaw);
  const family = net.isIPv4(address) ? 'ipv4' : net.isIPv6(address) ? 'ipv6' : null;
  if (!family) return null;
  const max = family === 'ipv4' ? 32 : 128;
  if (prefixRaw === undefined) return { address, prefix: max, family };
  if (!/^\d{1,3}$/.test(prefixRaw)) return null;
  const prefix = Number(prefixRaw);
  if (prefix < 0 || prefix > max) return null;
  return { address, prefix, family };
}

const lists = new Map(); // cache: allowlist JSON -> BlockList
function blockList(rules) {
  const key = JSON.stringify(rules);
  let list = lists.get(key);
  if (!list) {
    list = new net.BlockList();
    for (const r of rules) {
      const p = parseRule(r.cidr);
      if (!p) continue;
      if (p.prefix === (p.family === 'ipv4' ? 32 : 128)) list.addAddress(p.address, p.family);
      else list.addSubnet(p.address, p.prefix, p.family);
    }
    if (lists.size > 200) lists.clear();
    lists.set(key, list);
  }
  return list;
}

function readRules(text) {
  try {
    const v = JSON.parse(text || '[]');
    return Array.isArray(v) ? v.filter((r) => r && typeof r.cidr === 'string') : [];
  } catch { return []; }
}

/** Is `ip` inside any of the rules? */
function matches(rules, ip) {
  const addr = normalize(ip);
  const family = net.isIPv4(addr) ? 'ipv4' : net.isIPv6(addr) ? 'ipv6' : null;
  if (!family) return false;
  return blockList(rules).check(addr, family);
}

/**
 * Does the company's IP restriction let this user in from `ip`?
 * `user` carries role and the company's ip_restrict, ip_restrict_admins and ip_allowlist.
 */
function ipAllowed(user, ip) {
  if (user.role === 'owner' || !Number(user.ip_restrict)) return true;
  if (user.role === 'admin' && !Number(user.ip_restrict_admins)) return true;
  return matches(readRules(user.ip_allowlist), ip);
}

/** The client address the way Express computes req.ip with `trust proxy` = hops (for socket handshakes). */
function clientIp(remoteAddress, forwardedFor, hops) {
  const chain = [remoteAddress, ...String(forwardedFor || '').split(',').map((s) => s.trim()).filter(Boolean).reverse()];
  return normalize(chain[Math.min(Math.max(hops, 0), chain.length - 1)]);
}

module.exports = { normalize, parseRule, readRules, matches, ipAllowed, clientIp };
