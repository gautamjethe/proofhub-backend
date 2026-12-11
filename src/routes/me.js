/** Personal "Me" dashboard, announcements, stickies, notifications and global search. */
const router = require('express').Router();
const { z } = require('zod');
const { query, one } = require('../db/pool');
const { validate } = require('../utils/validate');
const { forbidden, notFound, badRequest } = require('../utils/errors');
const { projectVisibility, isOwner, isExternal, can, peopleVisibility } = require('../middleware/access');
const { uuid } = require('../utils/ids');
const { today } = require('../utils/format');
const { TASK_SELECT, hydrate } = require('./tasks');
const realtime = require('../realtime');

router.get('/me/dashboard', async (req, res) => {
  const u = req.user;
  const vis = projectVisibility(u);
  const t0 = today(u.timezone);
  const myOpen = `EXISTS (SELECT 1 FROM task_assignees ta WHERE ta.task_id = t.id AND ta.user_id = ?) AND t.completed_at IS NULL AND p.archived_at IS NULL`;

  const [counts, recent, starred, agendaRows, myTaskRows, myTime] = await Promise.all([
    one(
      `SELECT
         (SELECT COUNT(*) FROM tasks t JOIN projects p ON p.id = t.project_id WHERE ${myOpen}) AS my_tasks,
         (SELECT COUNT(*) FROM tasks t JOIN projects p ON p.id = t.project_id WHERE ${myOpen} AND t.due_date = ?) AS today,
         (SELECT COUNT(*) FROM tasks t JOIN projects p ON p.id = t.project_id WHERE ${myOpen} AND t.due_date < ?) AS overdue,
         (SELECT COUNT(*) FROM tasks t JOIN projects p ON p.id = t.project_id WHERE ${myOpen} AND t.due_date > ?) AS upcoming,
         (SELECT COUNT(*) FROM stickies s WHERE s.user_id = ?) AS stickies,
         (SELECT COUNT(*) FROM project_stars ps WHERE ps.user_id = ?) AS bookmarks`,
      [u.id, u.id, t0, u.id, t0, u.id, t0, u.id, u.id],
    ),
    query(
      `SELECT p.id, p.title, p.start_date, p.end_date, p.color, (ps.user_id IS NOT NULL) AS starred,
              GREATEST(COALESCE(pv.viewed_at, p.updated_at), p.updated_at) AS touched_at
         FROM projects p LEFT JOIN project_views pv ON pv.project_id = p.id AND pv.user_id = ?
         LEFT JOIN project_stars ps ON ps.project_id = p.id AND ps.user_id = ?
        WHERE ${vis.sql} AND p.archived_at IS NULL ORDER BY touched_at DESC LIMIT 15`,
      [u.id, u.id, ...vis.params],
    ),
    query(
      `SELECT p.id, p.title, p.start_date, p.end_date, p.color, 1 AS starred, ps.created_at AS touched_at
         FROM project_stars ps JOIN projects p ON p.id = ps.project_id
        WHERE ps.user_id = ? AND ${vis.sql} AND p.archived_at IS NULL ORDER BY ps.created_at DESC`,
      [u.id, ...vis.params],
    ),
    query(`${TASK_SELECT} WHERE ${myOpen} AND t.due_date IS NOT NULL ORDER BY t.due_date LIMIT 300`, [u.id]),
    query(`${TASK_SELECT} WHERE ${myOpen} ORDER BY t.due_date IS NULL DESC, t.due_date LIMIT 100`, [u.id]),
    query(
      `SELECT t.id, t.log_date, t.duration_minutes, t.description, p.id AS project_id, p.title AS project_title, p.color AS project_color
         FROM time_logs t JOIN projects p ON p.id = t.project_id WHERE t.user_id = ? ORDER BY t.log_date DESC, t.created_at DESC LIMIT 30`,
      [u.id],
    ),
  ]);
  const agenda = await hydrate(agendaRows);
  res.json({
    counts: Object.fromEntries(Object.entries(counts).map(([k, v]) => [k, Number(v)])),
    projects: { recent: recent.map((p) => ({ ...p, starred: !!p.starred })), starred: starred.map((p) => ({ ...p, starred: true })) },
    agenda: {
      overdue: agenda.filter((t) => t.due_date < t0),
      today: agenda.filter((t) => t.due_date === t0),
      upcoming: agenda.filter((t) => t.due_date > t0).slice(0, 50),
    },
    my_tasks: await hydrate(myTaskRows),
    my_time: myTime,
  });
});

/* ---------- announcements ---------- */
const companyOf = (req) => {
  const id = isOwner(req.user) ? req.query.company_id || req.body?.company_id : req.user.company_id;
  if (!id) throw badRequest('company_id is required');
  return id;
};

router.get('/announcements', async (req, res) => {
  if ((isOwner(req.user) && !req.query.company_id) || isExternal(req.user)) return res.json({ announcements: [] });
  const rows = await query(
    `SELECT a.*, u.full_name, u.avatar_color FROM announcements a JOIN users u ON u.id = a.user_id
      WHERE a.company_id = ? ORDER BY a.pinned DESC, a.created_at DESC LIMIT 30`,
    [companyOf(req)],
  );
  res.json({ announcements: rows.map((r) => ({ ...r, pinned: !!r.pinned })) });
});

router.post('/announcements', async (req, res) => {
  if (!can(req.user, 'announcements.post')) throw forbidden('Your role doesn\'t allow posting announcements');
  const data = validate(z.object({ title: z.string().trim().min(1).max(200), body: z.string().max(5000).optional(), company_id: z.string().optional() }), req.body);
  const companyId = companyOf(req);
  const id = uuid();
  await query('INSERT INTO announcements (id, company_id, user_id, title, body) VALUES (?,?,?,?,?)', [id, companyId, req.user.id, data.title, data.body || null]);
  realtime.toCompany(companyId, 'announcement:new', { id });
  res.status(201).json({ announcement: await one('SELECT * FROM announcements WHERE id = ?', [id]) });
});

async function loadAnnouncement(req) {
  if (!can(req.user, 'announcements.post')) throw forbidden();
  const a = await one('SELECT * FROM announcements WHERE id = ?', [req.params.id]);
  if (!a || (!isOwner(req.user) && a.company_id !== req.user.company_id)) throw notFound();
  return a;
}
router.patch('/announcements/:id', async (req, res) => {
  const a = await loadAnnouncement(req);
  const { pinned } = validate(z.object({ pinned: z.boolean() }), req.body);
  await query('UPDATE announcements SET pinned = ? WHERE id = ?', [pinned ? 1 : 0, a.id]);
  res.json({ ok: true });
});
router.delete('/announcements/:id', async (req, res) => {
  const a = await loadAnnouncement(req);
  await query('DELETE FROM announcements WHERE id = ?', [a.id]);
  res.json({ ok: true });
});

/* ---------- stickies (private) ---------- */
router.get('/stickies', async (req, res) => {
  res.json({ stickies: await query('SELECT * FROM stickies WHERE user_id = ? ORDER BY updated_at DESC', [req.user.id]) });
});
const stickySchema = z.object({ body: z.string().max(5000), color: z.enum(['yellow', 'green', 'blue', 'pink', 'purple']).optional() });
router.post('/stickies', async (req, res) => {
  const data = validate(stickySchema, req.body);
  const id = uuid();
  await query('INSERT INTO stickies (id, user_id, body, color) VALUES (?,?,?,?)', [id, req.user.id, data.body, data.color || 'yellow']);
  res.status(201).json({ sticky: await one('SELECT * FROM stickies WHERE id = ?', [id]) });
});
router.patch('/stickies/:id', async (req, res) => {
  const data = validate(stickySchema.partial(), req.body);
  const keys = Object.keys(data);
  if (keys.length) await query(`UPDATE stickies SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ? AND user_id = ?`, [...keys.map((k) => data[k]), req.params.id, req.user.id]);
  res.json({ sticky: await one('SELECT * FROM stickies WHERE id = ? AND user_id = ?', [req.params.id, req.user.id]) });
});
router.delete('/stickies/:id', async (req, res) => {
  await query('DELETE FROM stickies WHERE id = ? AND user_id = ?', [req.params.id, req.user.id]);
  res.json({ ok: true });
});

/* ---------- notifications ---------- */
router.get('/notifications', async (req, res) => {
  const rows = await query('SELECT * FROM notifications WHERE user_id = ? ORDER BY created_at DESC LIMIT 50', [req.user.id]);
  const unread = await one('SELECT COUNT(*) AS n FROM notifications WHERE user_id = ? AND read_at IS NULL', [req.user.id]);
  res.json({ notifications: rows, unread: Number(unread.n) });
});
router.post('/notifications/read', async (req, res) => {
  const { ids } = validate(z.object({ ids: z.array(z.string()).optional() }), req.body);
  if (ids?.length) await query(`UPDATE notifications SET read_at = NOW() WHERE user_id = ? AND id IN (${ids.map(() => '?').join(',')})`, [req.user.id, ...ids]);
  else await query('UPDATE notifications SET read_at = NOW() WHERE user_id = ? AND read_at IS NULL', [req.user.id]);
  res.json({ ok: true });
});

/* ---------- global search (⌘J) ---------- */
router.get('/search', async (req, res) => {
  const q = String(req.query.q || '').trim();
  const vis = projectVisibility(req.user);
  const like = `%${q}%`;
  if (!q) {
    const recent = await query(
      `SELECT p.id, p.title, p.color FROM project_views pv JOIN projects p ON p.id = pv.project_id
        WHERE pv.user_id = ? AND ${vis.sql} AND p.archived_at IS NULL ORDER BY pv.viewed_at DESC LIMIT 8`,
      [req.user.id, ...vis.params],
    );
    return res.json({ projects: recent, people: [], tasks: [] });
  }
  const people = peopleVisibility(req.user);
  const [projects, peopleRows, tasks] = await Promise.all([
    query(`SELECT p.id, p.title, p.color FROM projects p WHERE ${vis.sql} AND p.archived_at IS NULL AND p.title LIKE ? ORDER BY p.title LIMIT 8`, [...vis.params, like]),
    query(
      `SELECT u.id, u.full_name, u.email, u.avatar_color, u.title FROM users u
        WHERE ${people.sql} AND u.is_active = 1 AND (u.full_name LIKE ? OR u.email LIKE ?) ORDER BY u.full_name LIMIT 8`,
      [...people.params, like, like],
    ),
    query(
      `SELECT t.id, t.title, t.project_id, p.title AS project_title, p.color AS project_color, t.completed_at
         FROM tasks t JOIN projects p ON p.id = t.project_id
        WHERE ${vis.sql} AND p.archived_at IS NULL AND t.title LIKE ? ORDER BY t.completed_at IS NOT NULL, t.updated_at DESC LIMIT 10`,
      [...vis.params, like],
    ),
  ]);
  res.json({ projects, people: peopleRows, tasks });
});

module.exports = router;
