/** Planning tools: custom task fields, Gantt data with dependencies/critical path/baselines, and workload. */
const router = require('express').Router();
const { z } = require('zod');
const { query, one, tx } = require('../db/pool');
const { validate } = require('../utils/validate');
const { badRequest, notFound, forbidden } = require('../utils/errors');
const {
  isOwner, projectVisibility, getVisibleProject, assertManageProject, seesCompany, isExternal,
} = require('../middleware/access');
const { uuid } = require('../utils/ids');
const { placeholders, today } = require('../utils/format');
const { logActivity } = require('../utils/activity');
const cf = require('../utils/customFields');
const sched = require('../utils/schedule');
const realtime = require('../realtime');
const { TASK_SELECT, hydrate } = require('./tasks');

/* ---------------- custom fields ---------------- */

const fieldShape = {
  name: z.string().trim().min(1).max(80),
  type: z.enum(cf.FIELD_TYPES),
  options: z.array(z.string().trim().min(1).max(80)).max(50).optional(),
};

async function loadField(user, id) {
  const field = await one('SELECT * FROM custom_fields WHERE id = ?', [id]);
  if (!field) throw notFound('Field not found');
  const project = await getVisibleProject(user, field.project_id);
  assertManageProject(user, project);
  return { field, project };
}

router.get('/projects/:id/custom-fields', async (req, res) => {
  const project = await getVisibleProject(req.user, req.params.id);
  res.json({ fields: await cf.projectFields(project.id) });
});

router.post('/projects/:id/custom-fields', async (req, res) => {
  const project = await getVisibleProject(req.user, req.params.id);
  assertManageProject(req.user, project);
  const data = validate(z.object(fieldShape), req.body);
  const options = data.type === 'dropdown' ? [...new Set(data.options || [])] : [];
  if (data.type === 'dropdown' && !options.length) throw badRequest('Add at least one option');
  const count = await one('SELECT COUNT(*) AS n, COALESCE(MAX(position), -1) + 1 AS pos FROM custom_fields WHERE project_id = ?', [project.id]);
  if (Number(count.n) >= 25) throw badRequest('A project can have up to 25 custom fields');
  if (await one('SELECT 1 AS x FROM custom_fields WHERE project_id = ? AND name = ?', [project.id, data.name])) throw badRequest('A field with that name already exists');
  const id = uuid();
  await query('INSERT INTO custom_fields (id, project_id, name, type, options, position) VALUES (?,?,?,?,?,?)', [id, project.id, data.name, data.type, JSON.stringify(options), count.pos]);
  await logActivity({ companyId: project.company_id, projectId: project.id, userId: req.user.id, entityType: 'project', entityId: project.id, action: 'field.created', summary: `Added the custom field "${data.name}"` });
  realtime.toProject(project.id, 'project:updated', { projectId: project.id });
  res.status(201).json({ fields: await cf.projectFields(project.id) });
});

router.patch('/custom-fields/:id', async (req, res) => {
  const { field, project } = await loadField(req.user, req.params.id);
  const data = validate(z.object({ name: fieldShape.name.optional(), options: fieldShape.options, position: z.number().int().min(0).optional() }), req.body);
  const set = {};
  if (data.name && data.name !== field.name) {
    if (await one('SELECT 1 AS x FROM custom_fields WHERE project_id = ? AND name = ? AND id <> ?', [project.id, data.name, field.id])) throw badRequest('A field with that name already exists');
    set.name = data.name;
  }
  if (data.options) {
    if (field.type !== 'dropdown') throw badRequest('Only dropdown fields have options');
    const options = [...new Set(data.options)];
    if (!options.length) throw badRequest('Add at least one option');
    set.options = JSON.stringify(options);
    // Values whose option was removed are cleared.
    await query(`DELETE FROM task_field_values WHERE field_id = ? AND value NOT IN (${placeholders(options)})`, [field.id, ...options]);
  }
  if (data.position !== undefined) set.position = data.position;
  const keys = Object.keys(set);
  if (keys.length) await query(`UPDATE custom_fields SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`, [...keys.map((k) => set[k]), field.id]);
  realtime.toProject(project.id, 'project:updated', { projectId: project.id });
  res.json({ fields: await cf.projectFields(project.id) });
});

router.delete('/custom-fields/:id', async (req, res) => {
  const { field, project } = await loadField(req.user, req.params.id);
  await query('DELETE FROM custom_fields WHERE id = ?', [field.id]);
  await logActivity({ companyId: project.company_id, projectId: project.id, userId: req.user.id, entityType: 'project', entityId: project.id, action: 'field.deleted', summary: `Removed the custom field "${field.name}"` });
  realtime.toProject(project.id, 'project:updated', { projectId: project.id });
  res.json({ fields: await cf.projectFields(project.id) });
});

/* ---------------- Gantt ---------------- */

/** Everything the Gantt draws, shared with the Excel export. */
async function ganttData(user, projectId, baselineId) {
  const project = await getVisibleProject(user, projectId);
  const [tasks, deps, baselines] = await Promise.all([
    query(`${TASK_SELECT} WHERE t.project_id = ? ORDER BY t.position, t.created_at`, [project.id]).then(hydrate),
    query(
      `SELECT d.predecessor_id, d.successor_id, d.lag_days FROM task_dependencies d JOIN tasks t ON t.id = d.successor_id WHERE t.project_id = ?`,
      [project.id],
    ),
    query(
      `SELECT b.id, b.name, b.created_at, u.full_name AS created_by_name FROM gantt_baselines b LEFT JOIN users u ON u.id = b.created_by
        WHERE b.project_id = ? ORDER BY b.created_at DESC`,
      [project.id],
    ),
  ]);
  const cp = sched.criticalPath(tasks.filter((t) => !t.parent_id), deps);
  let baseline = null;
  if (baselineId) {
    const b = baselines.find((x) => x.id === baselineId);
    if (b) {
      const rows = await query('SELECT task_id, start_date, due_date FROM gantt_baseline_tasks WHERE baseline_id = ?', [b.id]);
      baseline = { ...b, tasks: Object.fromEntries(rows.map((r) => [r.task_id, { start_date: r.start_date, due_date: r.due_date }])) };
    }
  }
  return { project, tasks, dependencies: deps, critical: cp.critical, float: cp.float, end: cp.end, baselines, baseline };
}

router.get('/projects/:id/gantt', async (req, res) => {
  const { project, ...data } = await ganttData(req.user, req.params.id, req.query.baseline);
  res.json({ ...data, project_id: project.id });
});

router.post('/projects/:id/baselines', async (req, res) => {
  const project = await getVisibleProject(req.user, req.params.id);
  assertManageProject(req.user, project);
  const { name } = validate(z.object({ name: z.string().trim().min(1).max(120) }), req.body);
  const n = await one('SELECT COUNT(*) AS n FROM gantt_baselines WHERE project_id = ?', [project.id]);
  if (Number(n.n) >= 20) throw badRequest('A project can keep up to 20 baselines. Delete an old one first.');
  const id = uuid();
  await tx(async (db) => {
    await db.query('INSERT INTO gantt_baselines (id, project_id, name, created_by) VALUES (?,?,?,?)', [id, project.id, name, req.user.id]);
    await db.query(
      `INSERT INTO gantt_baseline_tasks (baseline_id, task_id, start_date, due_date)
       SELECT ?, id, start_date, due_date FROM tasks WHERE project_id = ? AND (start_date IS NOT NULL OR due_date IS NOT NULL)`,
      [id, project.id],
    );
  });
  await logActivity({ companyId: project.company_id, projectId: project.id, userId: req.user.id, entityType: 'project', entityId: project.id, action: 'baseline.created', summary: `Saved the Gantt baseline "${name}"` });
  res.status(201).json({ id });
});

router.delete('/baselines/:id', async (req, res) => {
  const b = await one('SELECT * FROM gantt_baselines WHERE id = ?', [req.params.id]);
  if (!b) throw notFound('Baseline not found');
  const project = await getVisibleProject(req.user, b.project_id);
  assertManageProject(req.user, project);
  await query('DELETE FROM gantt_baselines WHERE id = ?', [b.id]);
  res.json({ ok: true });
});

/* ---------------- workload ---------------- */

const isWeekday = (iso) => { const d = sched.dow(iso); return d !== 0 && d !== 6; };

/**
 * Estimated hours (split evenly across assignees and across the working days of each task's span)
 * and active task counts, per person per week, across every project the viewer can see.
 */
router.get('/workload', async (req, res) => {
  if (isExternal(req.user)) throw forbidden('The workload view is for your team only');
  const q = validate(z.object({
    from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    weeks: z.coerce.number().int().min(1).max(26).default(8),
    capacity: z.coerce.number().min(1).max(24).default(8),
    company_id: z.string().optional(),
    project_id: z.string().optional(),
  }), req.query);
  const t0 = today(req.user.timezone);
  const from = (() => { const f = q.from || t0; return sched.addDays(f, -((sched.dow(f) + 6) % 7)); })(); // Monday
  const to = sched.addDays(from, q.weeks * 7 - 1);
  const weeks = Array.from({ length: q.weeks }, (_, i) => sched.addDays(from, i * 7));

  const vis = projectVisibility(req.user);
  const where = [vis.sql, 'p.archived_at IS NULL', "p.status <> 'closed'"];
  const params = [...vis.params];
  const companyId = isOwner(req.user) ? q.company_id : req.user.company_id;
  if (companyId) { where.push('p.company_id = ?'); params.push(companyId); }
  if (q.project_id) { where.push('p.id = ?'); params.push(q.project_id); }

  // People: admins (and roles with company reports) see the whole company; members see the people in their projects.
  let people;
  if (seesCompany(req.user)) {
    people = await query(
      `SELECT u.id, u.full_name, u.avatar_color, u.title FROM users u WHERE u.is_active = 1 AND u.role <> 'owner'
        ${companyId ? 'AND u.company_id = ?' : ''} ${q.project_id ? 'AND EXISTS (SELECT 1 FROM project_members pm WHERE pm.user_id = u.id AND pm.project_id = ?)' : ''}
        ORDER BY u.full_name`,
      [...(companyId ? [companyId] : []), ...(q.project_id ? [q.project_id] : [])],
    );
  } else {
    people = await query(
      `SELECT DISTINCT u.id, u.full_name, u.avatar_color, u.title FROM users u
         JOIN project_members pm ON pm.user_id = u.id JOIN projects p ON p.id = pm.project_id
        WHERE u.is_active = 1 AND ${where.join(' AND ')} ORDER BY u.full_name`,
      params,
    );
  }

  const rows = await query(
    `SELECT t.id, t.title, t.project_id, t.parent_id, t.start_date, t.due_date, t.estimated_minutes, ta.user_id,
            p.title AS project_title, p.color AS project_color
       FROM tasks t JOIN projects p ON p.id = t.project_id JOIN task_assignees ta ON ta.task_id = t.id
      WHERE ${where.join(' AND ')} AND t.completed_at IS NULL`,
    params,
  );
  const byTask = new Map();
  for (const r of rows) {
    if (!byTask.has(r.id)) byTask.set(r.id, { ...r, user_ids: [] });
    byTask.get(r.id).user_ids.push(r.user_id);
  }

  const peopleIds = new Set(people.map((p) => p.id));
  const stats = Object.fromEntries(people.map((p) => [p.id, {
    weeks: weeks.map(() => ({ minutes: 0, tasks: 0 })), overdue: 0, unscheduled: 0, unestimated: 0,
  }]));
  const tasksOut = [];
  for (const t of byTask.values()) {
    const s = sched.span(t);
    const users = t.user_ids.filter((id) => peopleIds.has(id));
    if (!users.length) continue;
    if (!s) { for (const u of users) stats[u].unscheduled++; continue; }
    if (t.due_date && t.due_date < t0) for (const u of users) stats[u].overdue++;
    if (s.end < from || s.start > to) continue;
    // Work days in the task's span (a weekend-only task keeps its days).
    const days = [];
    for (let d = s.start; d <= s.end && days.length < 800; d = sched.addDays(d, 1)) days.push(d);
    const work = days.filter(isWeekday).length ? days.filter(isWeekday) : days;
    const perDay = t.estimated_minutes / users.length / work.length;
    const perWeek = weeks.map(() => 0);
    for (const d of work) {
      if (d < from || d > to) continue;
      perWeek[Math.floor(sched.daysBetween(from, d) / 7)] += perDay;
    }
    const touched = weeks.map((w) => s.start <= sched.addDays(w, 6) && s.end >= w); // task is active that week
    for (const u of users) {
      if (!t.estimated_minutes) stats[u].unestimated++;
      weeks.forEach((_, i) => {
        if (!touched[i]) return;
        stats[u].weeks[i].minutes += perWeek[i];
        stats[u].weeks[i].tasks++;
      });
    }
    tasksOut.push({
      id: t.id, title: t.title, project_id: t.project_id, project_title: t.project_title, project_color: t.project_color,
      parent_id: t.parent_id, start_date: s.start, due_date: s.end, estimated_minutes: t.estimated_minutes, user_ids: users,
      week_minutes: perWeek.map((m) => Math.round(m)), // per assignee
    });
  }
  res.json({
    from, to, weeks, today: t0,
    capacity_minutes: q.capacity * 60 * 5,
    people: people.map((p) => ({
      ...p, ...stats[p.id],
      weeks: stats[p.id].weeks.map((w) => ({ minutes: Math.round(w.minutes), tasks: w.tasks })),
    })),
    tasks: tasksOut,
  });
});

module.exports = router;
module.exports.ganttData = ganttData;
