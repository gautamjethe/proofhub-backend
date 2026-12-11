/**
 * Project and task templates, and saved views (named filter sets).
 *
 * Templates belong to a company and are visible to its team (not to clients or guests).
 *   - Saving a project as a template: its project manager or an admin.
 *   - Saving a task as a template: anyone on the team who can create tasks and see the task.
 *   - Renaming, editing and deleting: whoever made the template, or an admin.
 * Saved views belong to a person. A project manager can share a task-list view with the whole project.
 */
const router = require('express').Router();
const { z } = require('zod');
const { query, one } = require('../db/pool');
const { validate } = require('../utils/validate');
const { badRequest, forbidden, notFound, conflict } = require('../utils/errors');
const {
  isOwner, isAdmin, isExternal, can, resolveCompany, getVisibleProject, canManageProject,
} = require('../middleware/access');
const { uuid } = require('../utils/ids');
const { parseJson } = require('../utils/format');
const { logActivity } = require('../utils/activity');
const tpl = require('../utils/templates');

const isAdminish = (u) => isOwner(u) || isAdmin(u);

function assertTeam(user) {
  if (isExternal(user)) throw forbidden('Templates are only available to your team');
}

const listOut = (t, user) => ({
  id: t.id, kind: t.kind, name: t.name, description: t.description, item_count: t.item_count,
  created_by: t.created_by ? { id: t.created_by, full_name: t.creator_name, avatar_color: t.creator_color } : null,
  created_at: t.created_at, updated_at: t.updated_at,
  can_edit: isAdminish(user) || t.created_by === user.id,
});

const LIST_SQL = `SELECT t.id, t.company_id, t.kind, t.name, t.description, t.item_count, t.created_by, t.created_at, t.updated_at,
  u.full_name AS creator_name, u.avatar_color AS creator_color
  FROM templates t LEFT JOIN users u ON u.id = t.created_by`;

router.get('/templates', async (req, res) => {
  if (isExternal(req.user)) return res.json({ templates: [] });
  const q = validate(z.object({ kind: z.enum(['project', 'task']).optional(), company_id: z.string().optional() }), req.query);
  const companyId = resolveCompany(req.user, q.company_id);
  if (!companyId) return res.json({ templates: [] });
  const rows = await query(`${LIST_SQL} WHERE t.company_id = ? ${q.kind ? 'AND t.kind = ?' : ''} ORDER BY t.name`, q.kind ? [companyId, q.kind] : [companyId]);
  res.json({ templates: rows.map((t) => listOut(t, req.user)) });
});

async function loadForUser(req) {
  assertTeam(req.user);
  const t = await one(`${LIST_SQL} WHERE t.id = ?`, [req.params.id]);
  if (!t || (!isOwner(req.user) && t.company_id !== req.user.company_id)) throw notFound('Template not found');
  return t;
}

router.get('/templates/:id', async (req, res) => {
  const t = await loadForUser(req);
  const full = await one('SELECT data FROM templates WHERE id = ?', [t.id]);
  const data = parseJson(full.data, {});
  res.json({ template: { ...listOut(t, req.user), summary: tpl.summarize(t.kind, data), ...(t.kind === 'task' ? { data } : {}) } });
});

/** Save a template, or replace the one with the same name when `replace` is set (and you may edit it). */
async function store(user, { companyId, kind, name, description, data, count, replace }) {
  const existing = await one('SELECT id, created_by FROM templates WHERE company_id = ? AND kind = ? AND name = ?', [companyId, kind, name]);
  if (existing && !replace) throw conflict(`A ${kind} template called "${name}" already exists`);
  if (existing && !isAdminish(user) && existing.created_by !== user.id) throw forbidden('Only its creator or an admin can replace that template');
  const json = JSON.stringify(data);
  if (json.length > 8 * 1024 * 1024) throw badRequest('This is too large for a template');
  if (existing) {
    await query('UPDATE templates SET description = ?, data = ?, item_count = ? WHERE id = ?', [description || null, json, count, existing.id]);
    return existing.id;
  }
  const id = uuid();
  await query('INSERT INTO templates (id, company_id, kind, name, description, data, item_count, created_by) VALUES (?,?,?,?,?,?,?,?)',
    [id, companyId, kind, name, description || null, json, count, user.id]);
  return id;
}

const saveSchema = z.object({
  name: z.string().trim().min(1).max(120),
  description: z.string().trim().max(500).nullable().optional(),
  include_team: z.boolean().default(false),
  replace: z.boolean().default(false),
});

router.post('/projects/:id/save-as-template', async (req, res) => {
  assertTeam(req.user);
  const project = await getVisibleProject(req.user, req.params.id);
  if (!canManageProject(req.user, project)) throw forbidden('Only the project manager or an admin can save this project as a template');
  const body = validate(saveSchema, req.body);
  const { data, count } = await tpl.captureProject(project, { includeTeam: body.include_team });
  const id = await store(req.user, { companyId: project.company_id, kind: 'project', name: body.name, description: body.description, data, count, replace: body.replace });
  await logActivity({ companyId: project.company_id, projectId: project.id, userId: req.user.id, entityType: 'project', entityId: project.id, action: 'template.saved', summary: `Saved ${project.title} as the template "${body.name}"` });
  res.status(201).json({ id, item_count: count });
});

router.post('/tasks/:id/save-as-template', async (req, res) => {
  assertTeam(req.user);
  if (!can(req.user, 'tasks.create')) throw forbidden('Your role doesn\'t allow creating tasks');
  const task = await one('SELECT * FROM tasks WHERE id = ?', [req.params.id]);
  if (!task) throw notFound('Task not found');
  const project = await getVisibleProject(req.user, task.project_id);
  const body = validate(saveSchema.omit({ include_team: true }), req.body);
  const { data, count } = await tpl.captureTask(task);
  const id = await store(req.user, { companyId: project.company_id, kind: 'task', name: body.name, description: body.description, data, count, replace: body.replace });
  res.status(201).json({ id, item_count: count });
});

const taskData = z.object({
  title: z.string().trim().min(1).max(300),
  description: z.string().max(20000).nullable().optional(),
  estimated_minutes: z.number().int().min(0).max(1000000).default(0),
  labels: z.array(z.object({ name: z.string().trim().min(1).max(40), color: z.string().max(16) })).max(20).default([]),
  duration_days: z.number().int().min(0).max(3650).nullable().optional(),
  recurrence: z.any().optional(),
  custom: z.record(z.string(), z.union([z.string().max(1000), z.number(), z.null()])).optional(),
  subtasks: z.array(z.object({
    title: z.string().trim().min(1).max(300),
    description: z.string().max(20000).nullable().optional(),
    estimated_minutes: z.number().int().min(0).max(1000000).default(0),
    labels: z.array(z.object({ name: z.string(), color: z.string() })).max(20).default([]),
  })).max(200).default([]),
});

/** Write a task template from scratch (Templates page). */
router.post('/templates', async (req, res) => {
  assertTeam(req.user);
  if (!can(req.user, 'tasks.create')) throw forbidden('Your role doesn\'t allow creating tasks');
  const body = validate(z.object({
    kind: z.literal('task'), name: z.string().trim().min(1).max(120), description: z.string().trim().max(500).nullable().optional(),
    company_id: z.string().optional(), data: taskData,
  }), req.body);
  const companyId = resolveCompany(req.user, body.company_id);
  if (!companyId) throw badRequest('company_id is required');
  const id = await store(req.user, { companyId, kind: 'task', name: body.name, description: body.description, data: { version: 1, ...body.data }, count: body.data.subtasks.length });
  res.status(201).json({ id });
});

router.patch('/templates/:id', async (req, res) => {
  const t = await loadForUser(req);
  if (!(isAdminish(req.user) || t.created_by === req.user.id)) throw forbidden('Only its creator or an admin can change this template');
  const body = validate(z.object({
    name: z.string().trim().min(1).max(120).optional(),
    description: z.string().trim().max(500).nullable().optional(),
    data: taskData.optional(),
  }), req.body);
  if (body.data && t.kind !== 'task') throw badRequest('Project templates are updated by saving the project again');
  if (body.name && body.name !== t.name && await one('SELECT 1 FROM templates WHERE company_id = ? AND kind = ? AND name = ? AND id <> ?', [t.company_id, t.kind, body.name, t.id])) {
    throw conflict(`A ${t.kind} template called "${body.name}" already exists`);
  }
  const sets = []; const params = [];
  if (body.name !== undefined) { sets.push('name = ?'); params.push(body.name); }
  if (body.description !== undefined) { sets.push('description = ?'); params.push(body.description || null); }
  if (body.data) { sets.push('data = ?', 'item_count = ?'); params.push(JSON.stringify({ version: 1, ...body.data }), body.data.subtasks.length); }
  if (sets.length) await query(`UPDATE templates SET ${sets.join(', ')} WHERE id = ?`, [...params, t.id]);
  res.json({ ok: true });
});

router.delete('/templates/:id', async (req, res) => {
  const t = await loadForUser(req);
  if (!(isAdminish(req.user) || t.created_by === req.user.id)) throw forbidden('Only its creator or an admin can delete this template');
  await query('DELETE FROM templates WHERE id = ?', [t.id]);
  res.json({ ok: true });
});

/* ------------------------------------ saved views ------------------------------------ */

const filtersSchema = z.record(z.string(), z.unknown()).refine((f) => JSON.stringify(f).length <= 8000, 'Too many filters');

const viewOut = (v, user, project) => ({
  id: v.id, name: v.name, page: v.page, project_id: v.project_id, filters: parseJson(v.filters, {}), shared: !!v.shared,
  owner: { id: v.user_id, full_name: v.owner_name },
  can_edit: v.user_id === user.id || (!!v.shared && !!project && canManageProject(user, project)),
});

router.get('/views', async (req, res) => {
  const q = validate(z.object({ page: z.enum(['tasks', 'everything']), project_id: z.string().optional() }), req.query);
  let project = null;
  let rows;
  if (q.page === 'tasks') {
    if (!q.project_id) throw badRequest('project_id is required');
    project = await getVisibleProject(req.user, q.project_id);
    rows = await query(
      `SELECT v.*, u.full_name AS owner_name FROM saved_views v JOIN users u ON u.id = v.user_id
        WHERE v.page = 'tasks' AND v.project_id = ? AND (v.user_id = ? OR v.shared = 1) ORDER BY v.shared DESC, v.name`,
      [project.id, req.user.id]);
  } else {
    rows = await query(
      `SELECT v.*, u.full_name AS owner_name FROM saved_views v JOIN users u ON u.id = v.user_id
        WHERE v.page = 'everything' AND v.user_id = ? ORDER BY v.name`, [req.user.id]);
  }
  res.json({ views: rows.map((v) => viewOut(v, req.user, project)), can_share: !!project && canManageProject(req.user, project) });
});

router.post('/views', async (req, res) => {
  const body = validate(z.object({
    page: z.enum(['tasks', 'everything']),
    project_id: z.string().optional(),
    name: z.string().trim().min(1).max(80),
    filters: filtersSchema,
    shared: z.boolean().default(false),
  }), req.body);
  let project = null;
  if (body.page === 'tasks') {
    if (!body.project_id) throw badRequest('project_id is required');
    project = await getVisibleProject(req.user, body.project_id);
  }
  if (body.shared && !(project && canManageProject(req.user, project))) throw forbidden('Only the project manager can share views with the project');
  const n = (await one('SELECT COUNT(*) AS n FROM saved_views WHERE user_id = ?', [req.user.id])).n;
  if (n >= 200) throw badRequest('You have reached the limit of 200 saved views');
  const id = uuid();
  await query('INSERT INTO saved_views (id, user_id, company_id, project_id, page, name, filters, shared) VALUES (?,?,?,?,?,?,?,?)',
    [id, req.user.id, project?.company_id || req.user.company_id || null, project?.id || null, body.page, body.name, JSON.stringify(body.filters), body.shared ? 1 : 0]);
  const v = await one('SELECT v.*, u.full_name AS owner_name FROM saved_views v JOIN users u ON u.id = v.user_id WHERE v.id = ?', [id]);
  res.status(201).json({ view: viewOut(v, req.user, project) });
});

async function loadView(req) {
  const v = await one('SELECT v.*, u.full_name AS owner_name FROM saved_views v JOIN users u ON u.id = v.user_id WHERE v.id = ?', [req.params.id]);
  if (!v) throw notFound('View not found');
  let project = null;
  if (v.project_id) {
    try { project = await getVisibleProject(req.user, v.project_id); } catch { throw notFound('View not found'); }
  }
  if (v.user_id !== req.user.id && !v.shared) throw notFound('View not found');
  const out = viewOut(v, req.user, project);
  if (!out.can_edit) throw forbidden('Only the person who saved this view, or the project manager, can change it');
  return { v, project };
}

router.patch('/views/:id', async (req, res) => {
  const { v, project } = await loadView(req);
  const body = validate(z.object({
    name: z.string().trim().min(1).max(80).optional(),
    filters: filtersSchema.optional(),
    shared: z.boolean().optional(),
  }), req.body);
  if (body.shared !== undefined && body.shared !== !!v.shared && !(project && canManageProject(req.user, project))) {
    throw forbidden('Only the project manager can share views with the project');
  }
  const sets = []; const params = [];
  if (body.name !== undefined) { sets.push('name = ?'); params.push(body.name); }
  if (body.filters !== undefined) { sets.push('filters = ?'); params.push(JSON.stringify(body.filters)); }
  if (body.shared !== undefined) { sets.push('shared = ?'); params.push(body.shared ? 1 : 0); }
  if (sets.length) await query(`UPDATE saved_views SET ${sets.join(', ')} WHERE id = ?`, [...params, v.id]);
  const fresh = await one('SELECT v.*, u.full_name AS owner_name FROM saved_views v JOIN users u ON u.id = v.user_id WHERE v.id = ?', [v.id]);
  res.json({ view: viewOut(fresh, req.user, project) });
});

router.delete('/views/:id', async (req, res) => {
  const { v } = await loadView(req);
  await query('DELETE FROM saved_views WHERE id = ?', [v.id]);
  res.json({ ok: true });
});

module.exports = router;
