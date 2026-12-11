const { query } = require('../db/pool');
const { placeholders, parseJson } = require('./format');
const { badRequest } = require('./errors');

const FIELD_TYPES = ['text', 'number', 'dropdown', 'date'];

async function projectFields(projectId) {
  const rows = await query('SELECT id, name, type, options, position FROM custom_fields WHERE project_id = ? ORDER BY position, created_at', [projectId]);
  return rows.map((f) => ({ ...f, options: parseJson(f.options, []) }));
}

/** { taskId: { fieldId: value } } for many tasks at once. */
async function valuesFor(taskIds) {
  if (!taskIds.length) return {};
  const rows = await query(`SELECT task_id, field_id, value FROM task_field_values WHERE task_id IN (${placeholders(taskIds)})`, taskIds);
  const out = {};
  for (const r of rows) (out[r.task_id] ||= {})[r.field_id] = r.value;
  return out;
}

/** Check and normalise one value for its field type. Empty → null (clears the value). */
function normalise(field, raw) {
  if (raw === null || raw === undefined || String(raw).trim() === '') return null;
  const v = String(raw).trim();
  if (field.type === 'number') {
    const n = Number(v.replace(/,/g, ''));
    if (!Number.isFinite(n)) throw badRequest(`${field.name} must be a number`);
    return String(n);
  }
  if (field.type === 'date') {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(v)) throw badRequest(`${field.name} must be a date (YYYY-MM-DD)`);
    return v;
  }
  if (field.type === 'dropdown') {
    const opt = field.options.find((o) => o.toLowerCase() === v.toLowerCase());
    if (!opt) throw badRequest(`${field.name} must be one of: ${field.options.join(', ')}`);
    return opt;
  }
  return v.slice(0, 1000);
}

/** Apply { fieldId: value|null } to a task, using `db` (a transaction connection) or the pool. */
async function saveValues(db, taskId, fields, values) {
  for (const [fieldId, raw] of Object.entries(values || {})) {
    const field = fields.find((f) => f.id === fieldId);
    if (!field) throw badRequest('Unknown custom field');
    const v = normalise(field, raw);
    if (v === null) await db.query('DELETE FROM task_field_values WHERE task_id = ? AND field_id = ?', [taskId, fieldId]);
    else await db.query('INSERT INTO task_field_values (task_id, field_id, value) VALUES (?,?,?) ON DUPLICATE KEY UPDATE value = VALUES(value)', [taskId, fieldId, v]);
  }
}

/** Map values from one project's fields to another's by name and type (for copy/move). */
function mapValues(values, fromFields, toFields) {
  const out = {};
  for (const [fieldId, value] of Object.entries(values || {})) {
    const src = fromFields.find((f) => f.id === fieldId);
    const dst = src && toFields.find((f) => f.name.toLowerCase() === src.name.toLowerCase() && f.type === src.type);
    if (!dst) continue;
    if (dst.type === 'dropdown' && !dst.options.includes(value)) continue;
    out[dst.id] = value;
  }
  return out;
}

module.exports = { FIELD_TYPES, projectFields, valuesFor, normalise, saveValues, mapValues };
