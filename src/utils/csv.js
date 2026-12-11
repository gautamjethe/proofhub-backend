/** RFC 4180 CSV parser (quoted fields, escaped quotes, CRLF/LF, BOM). Returns an array of string arrays. */
function parseCsv(text) {
  const s = String(text || '').replace(/^﻿/, '');
  // Excel in some locales saves with semicolons; pick whichever delimiter the header line uses most.
  const firstLine = s.split(/\r?\n/, 1)[0] || '';
  const delim = (firstLine.match(/;/g) || []).length > (firstLine.match(/,/g) || []).length ? ';' : ',';
  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (quoted) {
      if (ch === '"') {
        if (s[i + 1] === '"') { field += '"'; i++; } else quoted = false;
      } else field += ch;
    } else if (ch === '"' && field === '') quoted = true;
    else if (ch === delim) { row.push(field); field = ''; }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && s[i + 1] === '\n') i++;
      row.push(field); field = '';
      rows.push(row); row = [];
    } else field += ch;
  }
  if (field !== '' || row.length) { row.push(field); rows.push(row); }
  return rows.filter((r) => r.some((c) => c.trim() !== ''));
}

/** Turn rows into objects keyed by normalised header, using `aliases` ({ key: ['title', 'task name'] }). */
function mapRows(rows, aliases) {
  if (!rows.length) return { headers: [], records: [], unknown: [] };
  const norm = (h) => h.trim().toLowerCase().replace(/[\s_-]+/g, ' ');
  const headers = rows[0].map(norm);
  const keyFor = {};
  const unknown = [];
  headers.forEach((h, i) => {
    const key = Object.keys(aliases).find((k) => aliases[k].includes(h));
    if (key) keyFor[i] = key; else unknown.push({ index: i, header: rows[0][i].trim() });
  });
  const records = rows.slice(1).map((r, n) => {
    const rec = { _line: n + 2, _extra: {} };
    r.forEach((v, i) => {
      if (keyFor[i]) rec[keyFor[i]] = v.trim();
      else if (rows[0][i] !== undefined) rec._extra[rows[0][i].trim()] = v.trim();
    });
    return rec;
  });
  return { headers, records, unknown };
}

/** Dates as YYYY-MM-DD, or with slashes/dots in the user's preferred order. Returns null if invalid. */
function parseDateCell(v, dateFormat = 'DD/MM/YYYY') {
  if (!v) return null;
  let y; let m; let d;
  let match = v.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
  if (match) [, y, m, d] = match;
  else if ((match = v.match(/^(\d{1,2})[/.](\d{1,2})[/.](\d{4})$/))) {
    if (dateFormat === 'MM/DD/YYYY') [, m, d, y] = match; else [, d, m, y] = match;
  } else return null;
  const dt = new Date(Date.UTC(+y, +m - 1, +d));
  if (dt.getUTCFullYear() !== +y || dt.getUTCMonth() !== +m - 1 || dt.getUTCDate() !== +d) return null;
  return dt.toISOString().slice(0, 10);
}

const splitList = (v) => String(v || '').split(/[;,|\n]/).map((x) => x.trim()).filter(Boolean);

module.exports = { parseCsv, mapRows, parseDateCell, splitList };
