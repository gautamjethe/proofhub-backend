/** Parse JSON stored in TEXT columns. */
const parseJson = (v, fallback) => {
  if (v == null || v === '') return fallback;
  if (typeof v !== 'string') return v;
  try { return JSON.parse(v); } catch { return fallback; }
};

/** Today's date as YYYY-MM-DD in the given IANA timezone (defaults to UTC). */
const today = (timeZone) => {
  if (timeZone) {
    try {
      return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
    } catch { /* unknown zone: fall back to UTC */ }
  }
  return new Date().toISOString().slice(0, 10);
};

/** Build "?, ?, ?" for IN clauses. Returns "NULL" for an empty list so SQL stays valid. */
const placeholders = (arr) => (arr.length ? arr.map(() => '?').join(',') : 'NULL');

module.exports = { parseJson, today, placeholders };
