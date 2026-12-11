const router = require('express').Router();
const { query, one } = require('../db/pool');
const { isOwner, resolveCompany, getVisibleProject, canManageProject, can, seesCompany } = require('../middleware/access');
const { today, parseJson } = require('../utils/format');
const { membersFor } = require('./projects');

const DAY = 86400000;
const iso = (d) => new Date(d).toISOString().slice(0, 10);
const dateRe = /^\d{4}-\d{2}-\d{2}$/;

/** Evenly spaced buckets (daily / weekly / monthly) between two dates, at most ~24 points. */
function buckets(from, to) {
  const start = new Date(`${iso(from)}T00:00:00Z`).getTime();
  const end = new Date(`${iso(to)}T00:00:00Z`).getTime();
  const span = Math.max(1, Math.round((end - start) / DAY));
  const step = span <= 21 ? 1 : span <= 24 * 7 ? 7 : 30;
  const out = [];
  for (let t = start; t < end; t += step * DAY) out.push(iso(t));
  out.push(iso(end));
  return out;
}

/** Cumulative series of tasks added and completed, used by burn-up and progress charts. */
function taskSeries(tasks, from, to) {
  return buckets(from, to).map((date) => {
    const cutoff = `${date}T23:59:59Z`;
    const added = tasks.filter((t) => new Date(t.created_at).toISOString() <= cutoff).length;
    const completed = tasks.filter((t) => t.completed_at && new Date(t.completed_at).toISOString() <= cutoff).length;
    return { date, added, completed };
  });
}

async function projectTasks(projectId) {
  return query(
    `SELECT t.id, t.created_at, t.completed_at, t.due_date, t.stage_id, s.name AS stage_name, s.color AS stage_color
       FROM tasks t LEFT JOIN stages s ON s.id = t.stage_id WHERE t.project_id = ? AND t.parent_id IS NULL`,
    [projectId],
  );
}

function seriesRange(project, tasks) {
  const firstTask = tasks.reduce((m, t) => (!m || t.created_at < m ? t.created_at : m), null);
  const candidates = [project.start_date, firstTask, project.created_at].filter(Boolean).map((d) => new Date(d).getTime());
  const from = new Date(Math.min(...candidates));
  return { from, to: new Date() };
}

async function projectReport(reqUser, projectId) {
  const req = { user: reqUser };
  const project = await getVisibleProject(req.user, projectId);
  const seeAllTime = canManageProject(req.user, project) || can(req.user, 'time.view_all');
  const tasks = await projectTasks(project.id);
  const total = tasks.length;
  const done = tasks.filter((t) => t.completed_at).length;
  const { from, to } = seriesRange(project, tasks);

  const [time, timeByUser, byResource, manager, creator, members] = await Promise.all([
    one(`SELECT COALESCE(SUM(duration_minutes),0) AS m FROM time_logs WHERE project_id = ? ${seeAllTime ? '' : 'AND user_id = ?'}`, seeAllTime ? [project.id] : [project.id, req.user.id]),
    query(
      `SELECT u.id, u.full_name, u.avatar_color, SUM(t.duration_minutes) AS minutes
         FROM time_logs t JOIN users u ON u.id = t.user_id
        WHERE t.project_id = ? ${seeAllTime ? '' : 'AND t.user_id = ?'}
        GROUP BY u.id, u.full_name, u.avatar_color ORDER BY minutes DESC`,
      seeAllTime ? [project.id] : [project.id, req.user.id],
    ),
    query(
      `SELECT u.id, u.full_name, u.avatar_color, COUNT(*) AS assigned,
              SUM(CASE WHEN t.completed_at IS NOT NULL THEN 1 ELSE 0 END) AS completed,
              SUM(CASE WHEN t.completed_at IS NULL AND t.due_date < ? THEN 1 ELSE 0 END) AS overdue
         FROM task_assignees ta JOIN tasks t ON t.id = ta.task_id JOIN users u ON u.id = ta.user_id
        WHERE t.project_id = ? AND t.parent_id IS NULL
        GROUP BY u.id, u.full_name, u.avatar_color ORDER BY assigned DESC`,
      [today(req.user.timezone), project.id],
    ),
    project.manager_id ? one('SELECT id, full_name, avatar_color FROM users WHERE id = ?', [project.manager_id]) : null,
    project.created_by ? one('SELECT id, full_name, avatar_color FROM users WHERE id = ?', [project.created_by]) : null,
    membersFor([project.id]),
  ]);

  const milestones = await one(
    'SELECT COUNT(*) AS total, SUM(CASE WHEN completed_at IS NULL THEN 1 ELSE 0 END) AS open FROM milestones WHERE project_id = ?', [project.id]);
  return {
    project: { ...project, manager, creator, can_manage: seeAllTime },
    time_scope: seeAllTime ? 'project' : 'own',
    kpis: {
      percent_complete: total ? Math.round((done / total) * 100) : 0,
      tasks_open: total - done,
      tasks_total: total,
      milestones_open: Number(milestones.open || 0),
      milestones_total: Number(milestones.total || 0),
      people_assigned: (members[project.id] || []).length,
      logged_minutes: Number(time.m),
      estimated_minutes: project.estimated_minutes,
    },
    burnup: taskSeries(tasks, from, to),
    time_by_user: timeByUser.map((r) => ({ ...r, minutes: Number(r.minutes) })),
    tasks_by_resource: byResource.map((r) => ({ ...r, assigned: Number(r.assigned), completed: Number(r.completed), overdue: Number(r.overdue) })),
  };
}

router.get('/projects/:projectId/report', async (req, res) => res.json(await projectReport(req.user, req.params.projectId)));

router.get('/projects/:projectId/overview', async (req, res) => {
  const project = await getVisibleProject(req.user, req.params.projectId);
  const tasks = await projectTasks(project.id);
  const mine = new Set((await query(
    'SELECT ta.task_id FROM task_assignees ta JOIN tasks t ON t.id = ta.task_id WHERE t.project_id = ? AND ta.user_id = ?',
    [project.id, req.user.id],
  )).map((r) => r.task_id));
  const t0 = today(req.user.timezone);
  const open = tasks.filter((t) => !t.completed_at);
  const bucket = (t) => (!t.due_date ? 'no_date' : t.due_date < t0 ? 'overdue' : t.due_date === t0 ? 'today' : 'upcoming');
  const breakdown = { overdue: { my: 0, all: 0 }, today: { my: 0, all: 0 }, upcoming: { my: 0, all: 0 }, no_date: { my: 0, all: 0 } };
  for (const t of open) {
    const b = bucket(t);
    breakdown[b].all++;
    if (mine.has(t.id)) breakdown[b].my++;
  }
  const stages = await query('SELECT id, name, color FROM stages WHERE project_id = ? ORDER BY position', [project.id]);
  const byStage = stages.map((s) => ({ ...s, count: tasks.filter((t) => t.stage_id === s.id).length }));
  const unstaged = tasks.filter((t) => !t.stage_id).length;
  if (unstaged) byStage.push({ id: null, name: 'No stage', color: '#94a3b8', count: unstaged });

  const { from } = seriesRange(project, tasks);
  const to = project.end_date && project.end_date > t0 ? new Date(project.end_date) : new Date();
  const progress = taskSeries(tasks, from, to).map((p) => (p.date > t0 ? { ...p, completed: null, added: null } : p));

  const [manager, creator, members] = await Promise.all([
    project.manager_id ? one('SELECT id, full_name, avatar_color FROM users WHERE id = ?', [project.manager_id]) : null,
    project.created_by ? one('SELECT id, full_name, avatar_color FROM users WHERE id = ?', [project.created_by]) : null,
    membersFor([project.id]),
  ]);
  const [ms, evs] = await Promise.all([
    query('SELECT due_date AS d FROM milestones WHERE project_id = ? AND completed_at IS NULL', [project.id]),
    query('SELECT event_date AS d FROM events WHERE project_id = ? AND event_date >= ?', [project.id, t0]),
  ]);
  const matrix = (rows) => {
    const m = { overdue: 0, today: 0, upcoming: 0 };
    for (const r of rows) m[r.d < t0 ? 'overdue' : r.d === t0 ? 'today' : 'upcoming']++;
    return m;
  };
  res.json({
    milestones: matrix(ms),
    events: matrix(evs),
    project: { ...project, manager, creator, members: members[project.id] || [], can_manage: canManageProject(req.user, project) },
    tasks_breakdown: breakdown,
    stage_distribution: byStage,
    totals: { total: tasks.length, completed: tasks.length - open.length },
    progress,
    deadline: project.end_date,
  });
});

async function activityFeed(user, { where, params, before, limit }) {
  const w = [...where];
  const p = [...params];
  if (before) { w.push('a.created_at < ?'); p.push(new Date(before)); }
  const rows = await query(
    `SELECT a.id, a.project_id, a.user_id, a.entity_type, a.entity_id, a.action, a.summary, a.meta, a.created_at,
            u.full_name, u.avatar_color, pr.title AS project_title
       FROM activity_logs a LEFT JOIN users u ON u.id = a.user_id LEFT JOIN projects pr ON pr.id = a.project_id
      WHERE ${w.join(' AND ')} ORDER BY a.created_at DESC LIMIT ${Math.min(Number(limit) || 50, 200)}`,
    p,
  );
  return rows.map((r) => {
    const meta = parseJson(r.meta, null);
    // Members only see the details of their own time entries.
    const hide = r.entity_type === 'time' && !seesCompany(user) && !can(user, 'time.view_all') && r.user_id !== user.id;
    return { ...r, meta: hide ? null : meta };
  });
}

router.get('/projects/:projectId/activity', async (req, res) => {
  const project = await getVisibleProject(req.user, req.params.projectId);
  const where = ['a.project_id = ?'];
  const params = [project.id];
  if (!seesCompany(req.user) && !canManageProject(req.user, project) && !can(req.user, 'time.view_all')) {
    where.push("(a.entity_type <> 'time' OR a.user_id = ?)");
    params.push(req.user.id);
  }
  res.json({ activity: await activityFeed(req.user, { where, params, before: req.query.before, limit: req.query.limit }) });
});

/** Company-wide (admin) or platform-wide (owner) audit stream; members get their own actions. */
router.get('/activity', async (req, res) => {
  const where = [];
  const params = [];
  if (isOwner(req.user)) {
    if (req.query.company_id) { where.push('a.company_id = ?'); params.push(req.query.company_id); } else where.push('1=1');
  } else if (seesCompany(req.user)) {
    where.push('a.company_id = ?'); params.push(req.user.company_id);
  } else {
    where.push('a.user_id = ?'); params.push(req.user.id);
  }
  if (req.query.user_id && seesCompany(req.user)) { where.push('a.user_id = ?'); params.push(req.query.user_id); }
  res.json({ activity: await activityFeed(req.user, { where, params, before: req.query.before, limit: req.query.limit }) });
});

/**
 * Time report. Owner: any company; admin: own company; member: own entries only.
 * Query: from, to (YYYY-MM-DD, default current month), company_id, project_id, user_id, billing_status
 */
async function timeReport(reqUser, q, { entriesLimit = 500 } = {}) {
  const req = { user: reqUser, query: q };
  const now = new Date();
  const from = dateRe.test(req.query.from || '') ? req.query.from : iso(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  const to = dateRe.test(req.query.to || '') ? req.query.to : today(req.user.timezone);
  const where = ['t.log_date BETWEEN ? AND ?'];
  const params = [from, to];
  const companyId = resolveCompany(req.user, req.query.company_id);
  if (companyId) { where.push('t.company_id = ?'); params.push(companyId); }
  if (!seesCompany(req.user)) { where.push('t.user_id = ?'); params.push(req.user.id); } else if (req.query.user_id) { where.push('t.user_id = ?'); params.push(req.query.user_id); }
  if (req.query.project_id) { where.push('t.project_id = ?'); params.push(req.query.project_id); }
  if (req.query.billing_status) { where.push('t.billing_status = ?'); params.push(req.query.billing_status); }
  const W = where.join(' AND ');

  const [totals, byUser, byProject, byDay, byCompany, entries] = await Promise.all([
    one(
      `SELECT COALESCE(SUM(duration_minutes),0) AS total,
              COALESCE(SUM(CASE WHEN billing_status IN ('billable','billed') THEN duration_minutes END),0) AS billable,
              COUNT(DISTINCT user_id) AS users, COUNT(DISTINCT project_id) AS projects, COUNT(*) AS entries
         FROM time_logs t WHERE ${W}`, params),
    query(
      `SELECT u.id, u.full_name, u.avatar_color, c.name AS company_name, SUM(t.duration_minutes) AS minutes, COUNT(DISTINCT t.project_id) AS projects,
              COUNT(DISTINCT t.log_date) AS days
         FROM time_logs t JOIN users u ON u.id = t.user_id JOIN companies c ON c.id = t.company_id
        WHERE ${W} GROUP BY u.id, u.full_name, u.avatar_color, c.name ORDER BY minutes DESC`, params),
    query(
      `SELECT p.id, p.title, p.color, c.name AS company_name, SUM(t.duration_minutes) AS minutes, COUNT(DISTINCT t.user_id) AS users
         FROM time_logs t JOIN projects p ON p.id = t.project_id JOIN companies c ON c.id = t.company_id
        WHERE ${W} GROUP BY p.id, p.title, p.color, c.name ORDER BY minutes DESC`, params),
    query(`SELECT t.log_date AS date, SUM(t.duration_minutes) AS minutes FROM time_logs t WHERE ${W} GROUP BY t.log_date ORDER BY t.log_date`, params),
    isOwner(req.user)
      ? query(`SELECT c.id, c.name, SUM(t.duration_minutes) AS minutes FROM time_logs t JOIN companies c ON c.id = t.company_id WHERE ${W} GROUP BY c.id, c.name ORDER BY minutes DESC`, params)
      : Promise.resolve([]),
    query(
      `SELECT t.id, t.log_date, t.duration_minutes, t.description, t.billing_status, u.full_name, u.avatar_color,
              p.title AS project_title, p.id AS project_id, tk.title AS task_title
         FROM time_logs t JOIN users u ON u.id = t.user_id JOIN projects p ON p.id = t.project_id LEFT JOIN tasks tk ON tk.id = t.task_id
        WHERE ${W} ORDER BY t.log_date DESC, t.created_at DESC LIMIT ${Number(entriesLimit)}`, params),
  ]);

  // Fill gaps so the daily chart has a continuous axis.
  const dayMap = Object.fromEntries(byDay.map((d) => [d.date, Number(d.minutes)]));
  const days = [];
  for (let t = new Date(`${from}T00:00:00Z`).getTime(); t <= new Date(`${to}T00:00:00Z`).getTime() && days.length < 400; t += DAY) {
    days.push({ date: iso(t), minutes: dayMap[iso(t)] || 0 });
  }
  const num = (rows, keys) => rows.map((r) => ({ ...r, ...Object.fromEntries(keys.map((k) => [k, Number(r[k])])) }));
  return {
    range: { from, to },
    scope: !seesCompany(req.user) ? 'own' : companyId ? 'company' : 'platform',
    totals: { total_minutes: Number(totals.total), billable_minutes: Number(totals.billable), users: Number(totals.users), projects: Number(totals.projects), entries: Number(totals.entries) },
    by_user: num(byUser, ['minutes', 'projects', 'days']),
    by_project: num(byProject, ['minutes', 'users']),
    by_company: num(byCompany, ['minutes']),
    by_day: days,
    entries,
  };
}

router.get('/reports/time', async (req, res) => res.json(await timeReport(req.user, req.query)));

module.exports = router;
module.exports.projectReport = projectReport;
module.exports.timeReport = timeReport;
