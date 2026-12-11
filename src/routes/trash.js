/**
 * Trash: list, restore and permanently delete items that were deleted in the last 30 days.
 *   Admins: everything in their company (owner: every company), including deleted projects.
 *   Project managers: everything deleted from projects they manage.
 *   Everyone else: what they deleted themselves, in projects they can still open.
 * Private notes are only ever shown to their creator.
 */
const router = require('express').Router();
const { z } = require('zod');
const { query, one } = require('../db/pool');
const { validate } = require('../utils/validate');
const { forbidden, notFound } = require('../utils/errors');
const { isOwner, isAdmin, projectVisibility, canManageProject, resolveCompany } = require('../middleware/access');
const { logActivity } = require('../utils/activity');
const trash = require('../utils/trash');
const realtime = require('../realtime');

const LIST_COLUMNS = `t.id, t.company_id, t.project_id, t.entity_type, t.entity_id, t.title, t.private_to, t.deleted_by, t.deleted_at, t.row_count,
  u.full_name AS deleted_by_name, u.avatar_color AS deleted_by_color, p.title AS project_title, p.color AS project_color`;

/** What this user may do with an entry: null (hidden), or { restore, purge }. */
function rights(user, entry, projects) {
  if (entry.private_to && entry.private_to !== user.id) return null;
  if (isOwner(user)) return { restore: true, purge: true };
  if (entry.company_id !== user.company_id) return null;
  if (isAdmin(user)) return { restore: true, purge: true };
  if (entry.entity_type === 'project') return null;
  const project = projects.get(entry.project_id);
  if (!project) return null;
  if (canManageProject(user, project)) return { restore: true, purge: true };
  if (entry.deleted_by === user.id) return { restore: true, purge: !!entry.private_to };
  return null;
}

async function visibleProjects(user, ids) {
  const list = [...new Set(ids.filter(Boolean))];
  if (!list.length) return new Map();
  const vis = projectVisibility(user);
  const rows = await query(`SELECT p.* FROM projects p WHERE p.id IN (?) AND ${vis.sql}`, [list, ...vis.params]);
  return new Map(rows.map((p) => [p.id, p]));
}

const out = (e, r) => ({
  id: e.id, entity_type: e.entity_type, entity_id: e.entity_id, title: e.title, project_id: e.project_id,
  project_title: e.entity_type === 'project' ? null : e.project_title, project_color: e.project_color,
  deleted_by: e.deleted_by ? { id: e.deleted_by, full_name: e.deleted_by_name, avatar_color: e.deleted_by_color } : null,
  deleted_at: e.deleted_at, purge_at: new Date(new Date(e.deleted_at).getTime() + trash.RETENTION_DAYS * 86400000).toISOString(),
  item_count: e.row_count, is_private: !!e.private_to, can_purge: r.purge,
});

router.get('/trash', async (req, res) => {
  const q = validate(z.object({ project_id: z.string().optional(), type: z.string().max(30).optional(), company_id: z.string().optional() }), req.query);
  const where = [];
  const params = [];
  const companyId = isOwner(req.user) ? q.company_id : req.user.company_id;
  if (companyId) { where.push('t.company_id = ?'); params.push(companyId); }
  if (q.project_id) { where.push('t.project_id = ?'); params.push(q.project_id); }
  if (q.type) { where.push('t.entity_type = ?'); params.push(q.type); }
  if (!isOwner(req.user) && !isAdmin(req.user)) where.push("t.entity_type <> 'project'");
  const rows = await query(
    `SELECT ${LIST_COLUMNS} FROM trash t LEFT JOIN users u ON u.id = t.deleted_by LEFT JOIN projects p ON p.id = t.project_id
      ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY t.deleted_at DESC LIMIT 500`, params);
  const projects = await visibleProjects(req.user, rows.map((r) => r.project_id));
  const items = [];
  for (const e of rows) {
    const r = rights(req.user, e, projects);
    if (r) items.push(out(e, r));
  }
  res.json({ items, retention_days: trash.RETENTION_DAYS, can_empty: isOwner(req.user) || isAdmin(req.user) });
});

async function loadEntry(req) {
  const e = await one(`SELECT ${LIST_COLUMNS} FROM trash t LEFT JOIN users u ON u.id = t.deleted_by LEFT JOIN projects p ON p.id = t.project_id WHERE t.id = ?`, [req.params.id]);
  if (!e) throw notFound('This item is no longer in the trash');
  const projects = await visibleProjects(req.user, [e.project_id]);
  const r = rights(req.user, e, projects);
  if (!r) throw notFound('This item is no longer in the trash');
  return { entry: e, rights: r };
}

const MODULE_KIND = { discussion: 'discussions', note: 'notes', file: 'files', proof: 'proofs', form: 'forms', milestone: 'milestones', event: 'events' };

router.post('/trash/:id/restore', async (req, res) => {
  const { entry } = await loadEntry(req);
  const result = await trash.restore(entry.id);
  const projectId = entry.entity_type === 'project' ? entry.entity_id : entry.project_id;
  await logActivity({
    companyId: entry.company_id, projectId, userId: req.user.id, entityType: entry.entity_type, entityId: entry.entity_id,
    action: `${entry.entity_type}.restored`, summary: `Restored ${entry.entity_type} "${entry.title}" from the trash`,
  });
  if (projectId) {
    if (['task', 'tasklist'].includes(entry.entity_type)) realtime.toProject(projectId, 'task:changed', { projectId, taskId: entry.entity_id });
    if (MODULE_KIND[entry.entity_type]) realtime.toProject(projectId, 'module:changed', { projectId, kind: MODULE_KIND[entry.entity_type] });
    realtime.toProject(projectId, 'project:updated', { projectId });
  }
  res.json({ ok: true, entity_type: entry.entity_type, entity_id: entry.entity_id, project_id: projectId, skipped: result.skipped });
});

router.delete('/trash/:id', async (req, res) => {
  const { entry, rights: r } = await loadEntry(req);
  if (!r.purge) throw forbidden('Only the project manager or an admin can delete this permanently');
  await trash.purge([entry.id]);
  res.json({ ok: true });
});

/** Admins: permanently delete everything in the company's trash (or one project's). */
router.post('/trash/empty', async (req, res) => {
  if (!isOwner(req.user) && !isAdmin(req.user)) throw forbidden('Only admins can empty the trash');
  const d = validate(z.object({ project_id: z.string().optional(), company_id: z.string().optional() }), req.body || {});
  const companyId = resolveCompany(req.user, d.company_id);
  const where = [];
  const params = [];
  if (companyId) { where.push('company_id = ?'); params.push(companyId); }
  if (d.project_id) { where.push('project_id = ?'); params.push(d.project_id); }
  if (!where.length) throw forbidden('Choose a company');
  const ids = (await query(`SELECT id FROM trash WHERE ${where.join(' AND ')}`, params)).map((r) => r.id);
  const n = await trash.purge(ids);
  if (n) {
    await logActivity({ companyId, projectId: d.project_id || null, userId: req.user.id, entityType: 'trash', entityId: null, action: 'trash.emptied', summary: `Emptied the trash (${n} item${n === 1 ? '' : 's'})` });
  }
  res.json({ ok: true, removed: n });
});

module.exports = router;
