const router = require('express').Router();
const { z } = require('zod');
const { query, one, tx } = require('../db/pool');
const { validate } = require('../utils/validate');
const { badRequest, forbidden, notFound } = require('../utils/errors');
const { projectVisibility, getVisibleProject, canManageProject, can, assertCan } = require('../middleware/access');
const { uuid } = require('../utils/ids');
const { today } = require('../utils/format');
const { logActivity } = require('../utils/activity');
const realtime = require('../realtime');

const dateRe = /^\d{4}-\d{2}-\d{2}$/;
const fmt = (m) => { const h = Math.floor(m / 60); const mm = m % 60; return h && mm ? `${h}h ${mm}m` : h ? `${h}h` : `${mm}m`; };

/** Regular users only ever see their own time (RBAC); managers see the whole project. */
const seesAllProjectTime = (user, project) => canManageProject(user, project) || can(user, 'time.view_all');

/** Projects you can log time against ("timesheets"), with running totals. */
router.get('/time/timesheets', async (req, res) => {
  const vis = projectVisibility(req.user);
  const rows = await query(
    `SELECT p.id, p.title, p.color, p.company_id,
            (SELECT COALESCE(SUM(t.duration_minutes),0) FROM time_logs t WHERE t.project_id = p.id) AS logged_minutes
       FROM projects p WHERE ${vis.sql} AND p.archived_at IS NULL AND p.status <> 'closed' ORDER BY p.title`,
    vis.params,
  );
  res.json({ timesheets: rows.map((r) => ({ ...r, logged_minutes: Number(r.logged_minutes) })) });
});

async function projectLedger(reqUser, projectId, q, { limit = 2000 } = {}) {
  const req = { user: reqUser, query: q };
  const project = await getVisibleProject(req.user, projectId);
  const all = seesAllProjectTime(req.user, project);
  const where = ['t.project_id = ?'];
  const params = [project.id];
  if (!all) { where.push('t.user_id = ?'); params.push(req.user.id); } else if (req.query.user_id) { where.push('t.user_id = ?'); params.push(req.query.user_id); }
  if (dateRe.test(req.query.from || '')) { where.push('t.log_date >= ?'); params.push(req.query.from); }
  if (dateRe.test(req.query.to || '')) { where.push('t.log_date <= ?'); params.push(req.query.to); }
  if (req.query.billing_status) { where.push('t.billing_status = ?'); params.push(req.query.billing_status); }

  const logs = await query(
    `SELECT t.*, u.full_name, u.avatar_color, tk.title AS task_title, tl.name AS tasklist_name
       FROM time_logs t
       JOIN users u ON u.id = t.user_id
       LEFT JOIN tasks tk ON tk.id = t.task_id
       LEFT JOIN tasklists tl ON tl.id = tk.tasklist_id
      WHERE ${where.join(' AND ')}
      ORDER BY t.log_date DESC, t.created_at DESC
      LIMIT ${Number(limit)}`,
    params,
  );
  const summary = await one(
    `SELECT COALESCE(SUM(duration_minutes),0) AS total,
            COALESCE(SUM(CASE WHEN billing_status='billable' THEN duration_minutes END),0) AS billable,
            COALESCE(SUM(CASE WHEN billing_status='non_billable' THEN duration_minutes END),0) AS non_billable,
            COALESCE(SUM(CASE WHEN billing_status='billed' THEN duration_minutes END),0) AS billed
       FROM time_logs t WHERE ${where.join(' AND ')}`,
    params,
  );
  return {
    project,
    scope: all ? 'project' : 'own',
    summary: {
      estimated_minutes: project.estimated_minutes,
      total_minutes: Number(summary.total),
      billable_minutes: Number(summary.billable),
      non_billable_minutes: Number(summary.non_billable),
      billed_minutes: Number(summary.billed),
    },
    logs: logs.map((l) => ({ ...l, synced_to_task: !!l.synced_to_task })),
  };
}

router.get('/projects/:projectId/time', async (req, res) => {
  const { project, ...rest } = await projectLedger(req.user, req.params.projectId, req.query); // eslint-disable-line no-unused-vars
  res.json(rest);
});

/** Personal ledger across projects. */
router.get('/time/me', async (req, res) => {
  const where = ['t.user_id = ?'];
  const params = [req.user.id];
  if (dateRe.test(req.query.from || '')) { where.push('t.log_date >= ?'); params.push(req.query.from); }
  if (dateRe.test(req.query.to || '')) { where.push('t.log_date <= ?'); params.push(req.query.to); }
  const logs = await query(
    `SELECT t.*, p.title AS project_title, p.color AS project_color, tk.title AS task_title, tl.name AS tasklist_name
       FROM time_logs t JOIN projects p ON p.id = t.project_id
       LEFT JOIN tasks tk ON tk.id = t.task_id LEFT JOIN tasklists tl ON tl.id = tk.tasklist_id
      WHERE ${where.join(' AND ')} ORDER BY t.log_date DESC, t.created_at DESC LIMIT 1000`,
    params,
  );
  res.json({ logs });
});

const logSchema = z.object({
  project_id: z.string(),
  task_id: z.string().nullable().optional(),
  log_date: z.string().regex(dateRe, 'Use YYYY-MM-DD'),
  hours: z.number().int().min(0).max(24),
  minutes: z.number().int().min(0).max(59),
  description: z.string().max(10000).nullable().optional(),
  billing_status: z.enum(['none', 'billable', 'non_billable', 'billed']).default('none'),
  sync_to_task: z.boolean().default(false),
});

router.post('/time', async (req, res) => {
  assertCan(req.user, 'time.log');
  const data = validate(logSchema, req.body);
  const duration = data.hours * 60 + data.minutes;
  if (duration <= 0) throw badRequest('Enter hours or minutes', { hours: 'Enter a duration greater than zero' });
  if (duration > 24 * 60) throw badRequest('A single entry cannot exceed 24 hours');
  if (data.log_date > today(req.user.timezone)) throw badRequest('You cannot log time in the future', { log_date: 'Date is in the future' });
  const project = await getVisibleProject(req.user, data.project_id);
  if (project.archived_at || project.status === 'closed') throw badRequest('This project is closed for time logging');
  let task = null;
  if (data.task_id) {
    task = await one('SELECT id, title FROM tasks WHERE id = ? AND project_id = ?', [data.task_id, project.id]);
    if (!task) throw badRequest('Task not found in this project');
  }
  if (data.sync_to_task && !task) throw badRequest('Pick a task to add time details to it');

  const id = uuid();
  await tx(async (db) => {
    await db.query(
      `INSERT INTO time_logs (id, company_id, project_id, task_id, user_id, log_date, duration_minutes, description, billing_status, synced_to_task)
       VALUES (?,?,?,?,?,?,?,?,?,?)`,
      [id, project.company_id, project.id, task?.id || null, req.user.id, data.log_date, duration, data.description || null, data.billing_status, data.sync_to_task ? 1 : 0],
    );
    if (data.sync_to_task && task) {
      await db.query('INSERT INTO task_comments (id, task_id, user_id, body) VALUES (?,?,?,?)', [
        uuid(), task.id, req.user.id, `⏱ Logged ${fmt(duration)} on ${data.log_date}${data.description ? `\n\n${data.description}` : ''}`,
      ]);
    }
  });
  await logActivity({
    companyId: project.company_id, projectId: project.id, userId: req.user.id, entityType: 'time', entityId: task?.id || id,
    action: 'time.logged', summary: `Logged time in ${project.title}`,
    meta: { minutes: duration, description: data.description || null, task: task?.title || null, log_date: data.log_date },
  });
  realtime.toProject(project.id, 'time:changed', { projectId: project.id });
  res.status(201).json({ log: await one('SELECT * FROM time_logs WHERE id = ?', [id]) });
});

async function loadLog(user, id) {
  const log = await one('SELECT * FROM time_logs WHERE id = ?', [id]);
  if (!log) throw notFound('Time entry not found');
  const project = await getVisibleProject(user, log.project_id);
  if (log.user_id !== user.id && !canManageProject(user, project)) throw forbidden('You can only change your own time entries');
  return { log, project };
}

router.patch('/time/:id', async (req, res) => {
  const { log, project } = await loadLog(req.user, req.params.id);
  const data = validate(logSchema.partial().omit({ project_id: true, sync_to_task: true }), req.body);
  const hours = data.hours ?? Math.floor(log.duration_minutes / 60);
  const minutes = data.minutes ?? log.duration_minutes % 60;
  const duration = hours * 60 + minutes;
  if (duration <= 0 || duration > 24 * 60) throw badRequest('Duration must be between 1 minute and 24 hours');
  if (data.log_date && data.log_date > today(req.user.timezone)) throw badRequest('You cannot log time in the future');
  if (data.task_id) {
    const task = await one('SELECT id FROM tasks WHERE id = ? AND project_id = ?', [data.task_id, project.id]);
    if (!task) throw badRequest('Task not found in this project');
  }
  const set = { duration_minutes: duration };
  for (const k of ['task_id', 'log_date', 'description', 'billing_status']) if (data[k] !== undefined) set[k] = data[k];
  await query(`UPDATE time_logs SET ${Object.keys(set).map((k) => `${k} = ?`).join(', ')} WHERE id = ?`, [...Object.values(set), log.id]);
  await logActivity({ companyId: project.company_id, projectId: project.id, userId: req.user.id, entityType: 'time', entityId: log.id, action: 'time.updated', summary: `Edited a time entry in ${project.title}`, meta: { minutes: duration } });
  realtime.toProject(project.id, 'time:changed', { projectId: project.id });
  res.json({ log: await one('SELECT * FROM time_logs WHERE id = ?', [log.id]) });
});

router.delete('/time/:id', async (req, res) => {
  const { log, project } = await loadLog(req.user, req.params.id);
  await query('DELETE FROM time_logs WHERE id = ?', [log.id]);
  await logActivity({ companyId: project.company_id, projectId: project.id, userId: req.user.id, entityType: 'time', entityId: log.id, action: 'time.deleted', summary: `Deleted ${fmt(log.duration_minutes)} time entry in ${project.title}` });
  realtime.toProject(project.id, 'time:changed', { projectId: project.id });
  res.json({ ok: true });
});

module.exports = router;
module.exports.projectLedger = projectLedger;
