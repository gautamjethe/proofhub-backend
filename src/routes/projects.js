const router = require('express').Router();
const { z } = require('zod');
const { query, one, tx } = require('../db/pool');
const { validate } = require('../utils/validate');
const { badRequest, forbidden, notFound } = require('../utils/errors');
const {
  isOwner, isAdmin, resolveCompany, projectVisibility, getVisibleProject,
  canManageProject, assertManageProject, assertCompanyUsers, can, isExternal,
} = require('../middleware/access');
const { uuid } = require('../utils/ids');
const { placeholders } = require('../utils/format');
const { logActivity } = require('../utils/activity');
const { notify } = require('../utils/notify');
const { moveToTrash } = require('../utils/trash');
const realtime = require('../realtime');
const tpl = require('../utils/templates');
const sched = require('../utils/schedule');
const { today } = require('../utils/format');

const DEFAULT_STAGES = [
  { name: 'To-Do', color: '#475569', is_done: 0 },
  { name: 'In Progress', color: '#2563eb', is_done: 0 },
  { name: 'Review', color: '#d97706', is_done: 0 },
  { name: 'Done', color: '#16a34a', is_done: 1 },
];
const PROJECT_COLORS = ['#6366f1', '#0ea5e9', '#10b981', '#f59e0b', '#ef4444', '#8b5cf6', '#ec4899', '#14b8a6'];

const dateField = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD').nullable().optional();
const projectFields = {
  title: z.string().trim().min(1).max(200),
  description: z.string().max(10000).nullable().optional(),
  category: z.string().trim().min(1).max(80).optional(),
  start_date: dateField,
  end_date: dateField,
  status: z.enum(['active', 'on_hold', 'under_review', 'closed']).optional(),
  manager_id: z.string().nullable().optional(),
  estimated_hours: z.number().min(0).max(100000).optional(),
};
const canCreateProjects = (u) => isOwner(u) || isAdmin(u) || (!isExternal(u) && can(u, 'projects.create'));

/** Project managers must be on the team: clients and guests can't manage projects. */
async function assertManagerAllowed(managerId) {
  if (!managerId) return;
  const m = await one('SELECT role FROM users WHERE id = ?', [managerId]);
  if (m && (m.role === 'client' || m.role === 'guest')) throw badRequest('Clients and guests can\'t be project managers');
}

function checkDates(d) {
  if (d.start_date && d.end_date && d.start_date > d.end_date) throw badRequest('End date must be after start date');
}

async function membersFor(projectIds) {
  if (!projectIds.length) return {};
  const rows = await query(
    `SELECT pm.project_id, u.id, u.full_name, u.avatar_color, u.title
       FROM project_members pm JOIN users u ON u.id = pm.user_id
      WHERE pm.project_id IN (${placeholders(projectIds)}) AND u.is_active = 1 ORDER BY u.full_name`,
    projectIds,
  );
  const map = {};
  for (const r of rows) (map[r.project_id] ||= []).push({ id: r.id, full_name: r.full_name, avatar_color: r.avatar_color, title: r.title });
  return map;
}

/** Projects directory. view = all | assigned | starred | archived */
router.get('/', async (req, res) => {
  const view = req.query.view || 'all';
  const vis = projectVisibility(req.user);
  const where = [vis.sql];
  const params = [...vis.params];
  if (isOwner(req.user) && req.query.company_id) { where.push('p.company_id = ?'); params.push(req.query.company_id); }
  where.push(view === 'archived' ? 'p.archived_at IS NOT NULL' : 'p.archived_at IS NULL');
  if (view === 'assigned') {
    where.push('(p.manager_id = ? OR EXISTS (SELECT 1 FROM project_members pm2 WHERE pm2.project_id = p.id AND pm2.user_id = ?))');
    params.push(req.user.id, req.user.id);
  }
  if (view === 'starred') { where.push('ps.user_id IS NOT NULL'); }
  if (req.query.status) { where.push('p.status = ?'); params.push(req.query.status); }
  if (req.query.category) { where.push('p.category = ?'); params.push(req.query.category); }
  if (req.query.manager_id) { where.push('p.manager_id = ?'); params.push(req.query.manager_id); }

  const rows = await query(
    `SELECT p.id, p.company_id, p.title, p.category, p.start_date, p.end_date, p.status, p.color, p.archived_at,
            p.manager_id, m.full_name AS manager_name, m.avatar_color AS manager_color, c.name AS company_name,
            (ps.user_id IS NOT NULL) AS starred,
            GREATEST(p.updated_at, COALESCE((SELECT MAX(a.created_at) FROM activity_logs a WHERE a.project_id = p.id), p.updated_at)) AS last_activity_at,
            pv.viewed_at
       FROM projects p
       JOIN companies c ON c.id = p.company_id
       LEFT JOIN users m ON m.id = p.manager_id
       LEFT JOIN project_stars ps ON ps.project_id = p.id AND ps.user_id = ?
       LEFT JOIN project_views pv ON pv.project_id = p.id AND pv.user_id = ?
      WHERE ${where.join(' AND ')}
      ORDER BY p.category, p.title`,
    [req.user.id, req.user.id, ...params],
  );
  const members = await membersFor(rows.map((r) => r.id));
  res.json({
    projects: rows.map((r) => ({ ...r, starred: !!r.starred, members: members[r.id] || [] })),
  });
});

router.post('/', async (req, res) => {
  if (!canCreateProjects(req.user)) throw forbidden('Your role doesn\'t allow creating projects');
  const data = validate(z.object({
    ...projectFields,
    company_id: z.string().optional(),
    member_ids: z.array(z.string()).max(500).optional(),
    template_id: z.string().optional(),
  }), req.body);
  const project = await createProject(req.user, data);
  res.status(201).json({ project });
});

/** Shared by the form and CSV import: validates, creates default stages + tasklist, adds members, notifies. */
async function createProject(user, data) {
  const companyId = resolveCompany(user, data.company_id);
  if (!companyId) throw badRequest('company_id is required');
  const company = await one("SELECT id FROM companies WHERE id = ? AND status = 'active'", [companyId]);
  if (!company) throw badRequest('Company not found or not active');

  // From a template: its outline fills the project, and its dates count from the start date (today by default).
  let template = null;
  if (data.template_id) {
    if (isExternal(user)) throw forbidden('Templates are only available to your team');
    template = await tpl.loadTemplate(data.template_id, companyId, 'project');
    if (!template) throw badRequest('Template not found');
    const t = template.data.project || {};
    const summary = tpl.summarize('project', template.data);
    data = {
      ...data,
      description: data.description ?? t.description ?? null,
      category: data.category || t.category,
      estimated_hours: data.estimated_hours ?? (t.estimated_minutes ? t.estimated_minutes / 60 : undefined),
    };
    if (!data.start_date && (summary.has_dates || t.duration_days !== null)) data.start_date = today(user.timezone);
    if (!data.end_date && data.start_date && t.duration_days !== null && t.duration_days !== undefined) data.end_date = sched.addDays(data.start_date, t.duration_days);
  }
  checkDates(data);

  await assertManagerAllowed(data.manager_id);
  // Someone who isn't an admin keeps access to the project they create.
  const creatorIds = !isOwner(user) && !isAdmin(user) && user.company_id === companyId ? [user.id] : [];
  const memberIds = await assertCompanyUsers(companyId, [...(data.member_ids || []), ...(data.manager_id ? [data.manager_id] : []), ...creatorIds]);
  const id = uuid();
  const count = (await one('SELECT COUNT(*) AS n FROM projects WHERE company_id = ?', [companyId])).n;
  await tx(async (db) => {
    await db.query(
      `INSERT INTO projects (id, company_id, title, description, category, start_date, end_date, status, manager_id, estimated_minutes, color, created_by)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
      [id, companyId, data.title, data.description || null, data.category || 'General', data.start_date || null, data.end_date || null,
        data.status || 'active', data.manager_id || null, Math.round((data.estimated_hours || 0) * 60), PROJECT_COLORS[Number(count) % PROJECT_COLORS.length], user.id],
    );
    for (const uid of memberIds) await db.query('INSERT INTO project_members (project_id, user_id) VALUES (?,?)', [id, uid]);
    if (template) {
      const outline = { ...template.data, stages: template.data.stages?.length ? template.data.stages : DEFAULT_STAGES };
      await tpl.applyProject(db, { projectId: id, data: outline, anchor: data.start_date || null, memberIds, userId: user.id });
      return;
    }
    for (const [i, s] of DEFAULT_STAGES.entries()) {
      await db.query('INSERT INTO stages (id, project_id, name, color, position, is_done) VALUES (?,?,?,?,?,?)', [uuid(), id, s.name, s.color, i, s.is_done]);
    }
    const lists = data.tasklists?.length ? data.tasklists : ['To-Do'];
    for (const [i, name] of lists.entries()) await db.query('INSERT INTO tasklists (id, project_id, name, position, created_by) VALUES (?,?,?,?,?)', [uuid(), id, name, i, user.id]);
  });
  await logActivity({ companyId, projectId: id, userId: user.id, entityType: 'project', entityId: id, action: 'project.created', summary: template ? `Created project ${data.title} from the template "${template.name}"` : `Created project ${data.title}` });
  await notify(memberIds, { type: 'project.assigned', title: `You were added to ${data.title}`, link: `/projects/${id}/tasks`, actorId: user.id });
  return one('SELECT * FROM projects WHERE id = ?', [id]);
}

/** Categories in use, for the create/edit form. */
router.get('/categories', async (req, res) => {
  const vis = projectVisibility(req.user);
  const rows = await query(`SELECT DISTINCT p.category FROM projects p WHERE ${vis.sql} ORDER BY p.category`, vis.params);
  const defaults = ['AMC', 'End to End', 'Retainer', 'Internal R&D'];
  res.json({ categories: [...new Set([...defaults, ...rows.map((r) => r.category)])] });
});

router.post('/bulk', async (req, res) => {
  if (!isOwner(req.user) && !isAdmin(req.user)) throw forbidden('Only admins can change projects in bulk');
  const data = validate(z.object({
    ids: z.array(z.string()).min(1).max(200),
    action: z.enum(['archive', 'unarchive', 'status', 'delete']),
    status: z.enum(['active', 'on_hold', 'under_review', 'closed']).optional(),
  }), req.body);
  const vis = projectVisibility(req.user);
  const rows = await query(`SELECT p.id, p.company_id, p.title FROM projects p WHERE p.id IN (${placeholders(data.ids)}) AND ${vis.sql}`, [...data.ids, ...vis.params]);
  const ids = rows.map((r) => r.id);
  if (!ids.length) throw notFound('No matching projects');
  if (data.action === 'archive') await query(`UPDATE projects SET archived_at = NOW() WHERE id IN (${placeholders(ids)})`, ids);
  if (data.action === 'unarchive') await query(`UPDATE projects SET archived_at = NULL WHERE id IN (${placeholders(ids)})`, ids);
  if (data.action === 'status') {
    if (!data.status) throw badRequest('status is required');
    await query(`UPDATE projects SET status = ? WHERE id IN (${placeholders(ids)})`, [data.status, ...ids]);
  }
  for (const r of rows) {
    if (data.action === 'delete') {
      await moveToTrash({ table: 'projects', ids: [r.id], type: 'project', title: r.title, companyId: r.company_id, projectId: r.id, userId: req.user.id });
      await logActivity({ companyId: r.company_id, userId: req.user.id, entityType: 'project', entityId: r.id, action: 'project.deleted', summary: `Moved project ${r.title} to the trash` });
    } else {
      await logActivity({ companyId: r.company_id, projectId: r.id, userId: req.user.id, entityType: 'project', entityId: r.id, action: `project.${data.action}`, summary: `${data.action === 'status' ? `Changed status to ${data.status} for` : `${data.action[0].toUpperCase()}${data.action.slice(1)}d`} ${r.title}` });
    }
  }
  res.json({ updated: ids.length });
});

router.get('/:id', async (req, res) => {
  const project = await getVisibleProject(req.user, req.params.id);
  const [stages, tasklists, members, manager, creator, star, company] = await Promise.all([
    query('SELECT * FROM stages WHERE project_id = ? ORDER BY position', [project.id]),
    query(
      `SELECT tl.*, 
              (SELECT COUNT(*) FROM tasks t WHERE t.tasklist_id = tl.id AND t.parent_id IS NULL) AS task_count,
              (SELECT COUNT(*) FROM tasks t WHERE t.tasklist_id = tl.id AND t.parent_id IS NULL AND t.completed_at IS NOT NULL) AS done_count
         FROM tasklists tl WHERE tl.project_id = ? ORDER BY tl.position, tl.created_at`,
      [project.id],
    ),
    membersFor([project.id]),
    project.manager_id ? one('SELECT id, full_name, avatar_color FROM users WHERE id = ?', [project.manager_id]) : null,
    project.created_by ? one('SELECT id, full_name, avatar_color FROM users WHERE id = ?', [project.created_by]) : null,
    one('SELECT 1 AS s FROM project_stars WHERE user_id = ? AND project_id = ?', [req.user.id, project.id]),
    one('SELECT name FROM companies WHERE id = ?', [project.company_id]),
  ]);
  const customFields = await require('../utils/customFields').projectFields(project.id);
  await query(
    'INSERT INTO project_views (user_id, project_id, viewed_at) VALUES (?,?,NOW()) ON DUPLICATE KEY UPDATE viewed_at = NOW()',
    [req.user.id, project.id],
  );
  res.json({
    project: {
      ...project,
      company_name: company?.name,
      starred: !!star,
      manager,
      creator,
      members: members[project.id] || [],
      can_manage: canManageProject(req.user, project),
    },
    stages: stages.map((s) => ({ ...s, is_done: !!s.is_done })),
    tasklists: tasklists.map((t) => ({ ...t, task_count: Number(t.task_count), done_count: Number(t.done_count) })),
    custom_fields: customFields,
  });
});

router.patch('/:id', async (req, res) => {
  const project = await getVisibleProject(req.user, req.params.id);
  assertManageProject(req.user, project);
  const data = validate(z.object({
    ...Object.fromEntries(Object.entries(projectFields).map(([k, v]) => [k, v.optional()])),
    member_ids: z.array(z.string()).max(500).optional(),
  }), req.body);
  checkDates({ start_date: data.start_date ?? project.start_date, end_date: data.end_date ?? project.end_date });
  if (data.manager_id) await assertCompanyUsers(project.company_id, [data.manager_id]);
  await assertManagerAllowed(data.manager_id);

  const cols = ['title', 'description', 'category', 'start_date', 'end_date', 'status', 'manager_id'].filter((k) => data[k] !== undefined);
  const values = cols.map((k) => data[k]);
  if (data.estimated_hours !== undefined) { cols.push('estimated_minutes'); values.push(Math.round(data.estimated_hours * 60)); }
  if (cols.length) await query(`UPDATE projects SET ${cols.map((c) => `${c} = ?`).join(', ')} WHERE id = ?`, [...values, project.id]);

  if (data.member_ids) await setMembers(req, project, [...data.member_ids, ...(data.manager_id ? [data.manager_id] : [])]);
  else if (data.manager_id) await query('INSERT IGNORE INTO project_members (project_id, user_id) VALUES (?,?)', [project.id, data.manager_id]);

  if (data.status && data.status !== project.status) {
    await logActivity({ companyId: project.company_id, projectId: project.id, userId: req.user.id, entityType: 'project', entityId: project.id, action: 'project.status', summary: `Changed project status to ${data.status.replace('_', ' ')}` });
  } else if (cols.length) {
    await logActivity({ companyId: project.company_id, projectId: project.id, userId: req.user.id, entityType: 'project', entityId: project.id, action: 'project.updated', summary: 'Updated project details' });
  }
  realtime.toProject(project.id, 'project:updated', { projectId: project.id });
  res.json({ project: await one('SELECT * FROM projects WHERE id = ?', [project.id]) });
});

async function setMembers(req, project, userIds) {
  const ids = await assertCompanyUsers(project.company_id, userIds);
  const before = (await query('SELECT user_id FROM project_members WHERE project_id = ?', [project.id])).map((r) => r.user_id);
  const added = ids.filter((id) => !before.includes(id));
  const removed = before.filter((id) => !ids.includes(id));
  await tx(async (db) => {
    if (removed.length) {
      await db.query(`DELETE FROM project_members WHERE project_id = ? AND user_id IN (${placeholders(removed)})`, [project.id, ...removed]);
      // Removed members lose their task assignments in this project.
      await db.query(
        `DELETE ta FROM task_assignees ta JOIN tasks t ON t.id = ta.task_id WHERE t.project_id = ? AND ta.user_id IN (${placeholders(removed)})`,
        [project.id, ...removed],
      );
    }
    for (const id of added) await db.query('INSERT IGNORE INTO project_members (project_id, user_id) VALUES (?,?)', [project.id, id]);
  });
  if (added.length || removed.length) {
    const names = await query(`SELECT id, full_name FROM users WHERE id IN (${placeholders([...added, ...removed])})`, [...added, ...removed]);
    const nameOf = (id) => names.find((n) => n.id === id)?.full_name || 'someone';
    if (added.length) await logActivity({ companyId: project.company_id, projectId: project.id, userId: req.user.id, entityType: 'project', entityId: project.id, action: 'project.members_added', summary: `Added ${added.map(nameOf).join(', ')} to the project` });
    if (removed.length) await logActivity({ companyId: project.company_id, projectId: project.id, userId: req.user.id, entityType: 'project', entityId: project.id, action: 'project.members_removed', summary: `Removed ${removed.map(nameOf).join(', ')} from the project` });
    await notify(added, { type: 'project.assigned', title: `You were added to ${project.title}`, link: `/projects/${project.id}/tasks`, actorId: req.user.id });
  }
}

router.put('/:id/members', async (req, res) => {
  const project = await getVisibleProject(req.user, req.params.id);
  assertManageProject(req.user, project);
  const { user_ids } = validate(z.object({ user_ids: z.array(z.string()).max(500) }), req.body);
  const withManager = project.manager_id ? [...user_ids, project.manager_id] : user_ids;
  await setMembers(req, project, withManager);
  res.json({ members: (await membersFor([project.id]))[project.id] || [] });
});

router.post('/:id/star', async (req, res) => {
  const project = await getVisibleProject(req.user, req.params.id);
  await query('INSERT IGNORE INTO project_stars (user_id, project_id) VALUES (?,?)', [req.user.id, project.id]);
  res.json({ starred: true });
});
router.delete('/:id/star', async (req, res) => {
  await query('DELETE FROM project_stars WHERE user_id = ? AND project_id = ?', [req.user.id, req.params.id]);
  res.json({ starred: false });
});

router.delete('/:id', async (req, res) => {
  const project = await getVisibleProject(req.user, req.params.id);
  if (!isOwner(req.user) && !isAdmin(req.user)) throw forbidden('Only admins can delete projects');
  const trashId = await moveToTrash({ table: 'projects', ids: [project.id], type: 'project', title: project.title, companyId: project.company_id, projectId: project.id, userId: req.user.id });
  await logActivity({ companyId: project.company_id, userId: req.user.id, entityType: 'project', entityId: project.id, action: 'project.deleted', summary: `Moved project ${project.title} to the trash` });
  res.json({ ok: true, trash_id: trashId });
});

/* ---------- stages ---------- */
router.post('/:id/stages', async (req, res) => {
  const project = await getVisibleProject(req.user, req.params.id);
  assertManageProject(req.user, project);
  const data = validate(z.object({ name: z.string().trim().min(1).max(60), color: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(), is_done: z.boolean().optional() }), req.body);
  const pos = (await one('SELECT COALESCE(MAX(position), -1) + 1 AS p FROM stages WHERE project_id = ?', [project.id])).p;
  const id = uuid();
  await query('INSERT INTO stages (id, project_id, name, color, position, is_done) VALUES (?,?,?,?,?,?)', [id, project.id, data.name, data.color || '#64748b', pos, data.is_done ? 1 : 0]);
  realtime.toProject(project.id, 'project:updated', { projectId: project.id });
  res.status(201).json({ stage: await one('SELECT * FROM stages WHERE id = ?', [id]) });
});

async function loadStage(req) {
  const stage = await one('SELECT * FROM stages WHERE id = ?', [req.params.stageId]);
  if (!stage) throw notFound('Stage not found');
  const project = await getVisibleProject(req.user, stage.project_id);
  assertManageProject(req.user, project);
  return { stage, project };
}

router.patch('/stages/:stageId', async (req, res) => {
  const { stage, project } = await loadStage(req);
  const data = validate(z.object({ name: z.string().trim().min(1).max(60).optional(), color: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(), position: z.number().int().min(0).optional(), is_done: z.boolean().optional() }), req.body);
  const keys = Object.keys(data);
  if (keys.length) await query(`UPDATE stages SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`, [...keys.map((k) => (typeof data[k] === 'boolean' ? Number(data[k]) : data[k])), stage.id]);
  realtime.toProject(project.id, 'project:updated', { projectId: project.id });
  res.json({ stage: await one('SELECT * FROM stages WHERE id = ?', [stage.id]) });
});

router.delete('/stages/:stageId', async (req, res) => {
  const { stage, project } = await loadStage(req);
  const remaining = await query('SELECT id FROM stages WHERE project_id = ? AND id <> ? ORDER BY position', [project.id, stage.id]);
  if (!remaining.length) throw badRequest('A project needs at least one stage');
  await query('UPDATE tasks SET stage_id = ? WHERE stage_id = ?', [remaining[0].id, stage.id]);
  await query('DELETE FROM stages WHERE id = ?', [stage.id]);
  realtime.toProject(project.id, 'project:updated', { projectId: project.id });
  res.json({ ok: true });
});

/* ---------- tasklists ---------- */
router.post('/:id/tasklists', async (req, res) => {
  const project = await getVisibleProject(req.user, req.params.id);
  assertManageProject(req.user, project);
  const { name } = validate(z.object({ name: z.string().trim().min(1).max(160) }), req.body);
  const pos = (await one('SELECT COALESCE(MAX(position), -1) + 1 AS p FROM tasklists WHERE project_id = ?', [project.id])).p;
  const id = uuid();
  await query('INSERT INTO tasklists (id, project_id, name, position, created_by) VALUES (?,?,?,?,?)', [id, project.id, name, pos, req.user.id]);
  await logActivity({ companyId: project.company_id, projectId: project.id, userId: req.user.id, entityType: 'tasklist', entityId: id, action: 'tasklist.created', summary: `Created tasklist ${name}` });
  realtime.toProject(project.id, 'project:updated', { projectId: project.id });
  res.status(201).json({ tasklist: await one('SELECT * FROM tasklists WHERE id = ?', [id]) });
});

async function loadTasklist(req) {
  const list = await one('SELECT * FROM tasklists WHERE id = ?', [req.params.listId]);
  if (!list) throw notFound('Tasklist not found');
  const project = await getVisibleProject(req.user, list.project_id);
  assertManageProject(req.user, project);
  return { list, project };
}

router.patch('/tasklists/:listId', async (req, res) => {
  const { list, project } = await loadTasklist(req);
  const data = validate(z.object({ name: z.string().trim().min(1).max(160).optional(), position: z.number().int().min(0).optional() }), req.body);
  const keys = Object.keys(data);
  if (keys.length) await query(`UPDATE tasklists SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`, [...keys.map((k) => data[k]), list.id]);
  realtime.toProject(project.id, 'project:updated', { projectId: project.id });
  res.json({ tasklist: await one('SELECT * FROM tasklists WHERE id = ?', [list.id]) });
});

router.delete('/tasklists/:listId', async (req, res) => {
  const { list, project } = await loadTasklist(req);
  const trashId = await moveToTrash({ table: 'tasklists', ids: [list.id], type: 'tasklist', title: list.name, companyId: project.company_id, projectId: project.id, userId: req.user.id });
  await logActivity({ companyId: project.company_id, projectId: project.id, userId: req.user.id, entityType: 'tasklist', entityId: list.id, action: 'tasklist.deleted', summary: `Deleted tasklist ${list.name}` });
  realtime.toProject(project.id, 'project:updated', { projectId: project.id });
  res.json({ ok: true, trash_id: trashId });
});

module.exports = router;
module.exports.createProject = createProject;
module.exports.canCreateProjects = canCreateProjects;
module.exports.PROJECT_STATUSES = ['active', 'on_hold', 'under_review', 'closed'];
module.exports.membersFor = membersFor;
