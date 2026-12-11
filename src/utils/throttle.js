/** Small in-memory fixed-window rate limiter for public endpoints (per process). */
const buckets = new Map();

/** Returns true when `key` has used up `max` hits within `windowMs`. Counts this hit. */
function hit(key, max, windowMs) {
  const now = Date.now();
  let b = buckets.get(key);
  if (!b || now - b.start > windowMs) { b = { start: now, n: 0 }; buckets.set(key, b); }
  b.n += 1;
  if (buckets.size > 10000) for (const [k, v] of buckets) if (now - v.start > windowMs) buckets.delete(k);
  return b.n > max;
}

module.exports = { hit };
