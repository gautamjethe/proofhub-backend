/** Project collaboration modules: milestones, events, discussions, notes, calendar feeds. */
const router = require('express').Router();
const { z } = require('zod');
const { query, one } = require('../db/pool');
const { validate } = require('../utils/validate');
const { forbidden, notFound, badRequest } = require('../utils/errors');
const { getVisibleProject, canManageProject, projectVisibility, projectAudienceIds, can, assertCan } = require('../middleware/access');
const { notifyMentions, mentionedIds } = require('../utils/mentions');
const { uuid } = require('../utils/ids');
const { today, placeholders } = require('../utils/format');
const { logActivity } = require('../utils/activity');
const { notify } = require('../utils/notify');
const realtime = require('../realtime');
const { maybeReceive, insertFiles, attachmentsFor, removeAttachments } = require('./files');
const { moveToTrash } = require('../utils/trash');

const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD');
const time = z.string().regex(/^\d{2}:\d{2}$/, 'Use HH:MM').nullable().optional();
const changed = (projectId, kind) => realtime.toProject(projectId, 'module:changed', { projectId, kind });
const act = (req, project, entityType, entityId, action, summary, meta) =>
  logActivity({ companyId: project.company_id, projectId: project.id, userId: req.user.id, entityType, entityId, action, summary, meta });

async function membersOf(projectId) {
  return (await query('SELECT user_id FROM project_members WHERE project_id = ?', [projectId])).map((r) => r.user_id);
}

/** Load a row of `table` by id and the visible project it belongs to. */
async function loadChild(req, table, id, label) {
  const row = await one(`SELECT * FROM ${table} WHERE id = ?`, [id]);
  if (!row) throw notFound(`${label} not found`);
  const project = await getVisibleProject(req.user, row.project_id);
  return { row, project };
}
const toTrash = (req, project, table, row, type, title, privateTo) =>
  moveToTrash({ table, ids: [row.id], type, title, companyId: project.company_id, projectId: project.id, userId: req.user.id, privateTo });
const assertOwnerOrManager = (req, project, row) => {
  if (row.created_by !== req.user.id && !canManageProject(req.user, project)) throw forbidden('Only the creator or the project manager can do this');
};

/* ---------------- Milestones ---------------- */
router.get('/projects/:projectId/milestones', async (req, res) => {
  const project = await getVisibleProject(req.user, req.params.projectId);
  const rows = await query(
    `SELECT m.*, u.full_name AS creator_name FROM milestones m LEFT JOIN users u ON u.id = m.created_by
      WHERE m.project_id = ? ORDER BY m.completed_at IS NOT NULL, m.due_date`, [project.id]);
  res.json({ milestones: rows.map((m) => ({ ...m, completed: !!m.completed_at })) });
});

router.post('/projects/:projectId/milestones', async (req, res) => {
  const project = await getVisibleProject(req.user, req.params.projectId);
  if (!canManageProject(req.user, project)) throw forbidden('Only admins or the project manager can add milestones');
  const d = validate(z.object({ title: z.string().trim().min(1).max(200), description: z.string().max(5000).nullable().optional(), due_date: date }), req.body);
  const id = uuid();
  await query('INSERT INTO milestones (id, project_id, title, description, due_date, created_by) VALUES (?,?,?,?,?,?)', [id, project.id, d.title, d.description || null, d.due_date, req.user.id]);
  await act(req, project, 'milestone', id, 'milestone.created', `Added milestone "${d.title}" due ${d.due_date}`);
  await notify(await membersOf(project.id), { type: 'milestone', title: `New milestone in ${project.title}: ${d.title}`, link: `/projects/${project.id}/calendar`, actorId: req.user.id });
  changed(project.id, 'milestones');
  res.status(201).json({ milestone: await one('SELECT * FROM milestones WHERE id = ?', [id]) });
});

router.patch('/milestones/:id', async (req, res) => {
  const { row, project } = await loadChild(req, 'milestones', req.params.id, 'Milestone');
  if (!canManageProject(req.user, project)) throw forbidden('Only admins or the project manager can change milestones');
  const d = validate(z.object({ title: z.string().trim().min(1).max(200).optional(), description: z.string().max(5000).nullable().optional(), due_date: date.optional(), completed: z.boolean().optional() }), req.body);
  const set = {};
  for (const k of ['title', 'description', 'due_date']) if (d[k] !== undefined) set[k] = d[k];
  if (d.completed !== undefined) set.completed_at = d.completed ? new Date() : null;
  if (Object.keys(set).length) await query(`UPDATE milestones SET ${Object.keys(set).map((k) => `${k} = ?`).join(', ')} WHERE id = ?`, [...Object.values(set), row.id]);
  if (d.completed !== undefined && d.completed !== !!row.completed_at) {
    await act(req, project, 'milestone', row.id, d.completed ? 'milestone.completed' : 'milestone.reopened', `${d.completed ? 'Completed' : 'Reopened'} milestone "${row.title}"`);
  } else if (Object.keys(set).length) await act(req, project, 'milestone', row.id, 'milestone.updated', `Updated milestone "${set.title || row.title}"`);
  changed(project.id, 'milestones');
  res.json({ milestone: await one('SELECT * FROM milestones WHERE id = ?', [row.id]) });
});

router.delete('/milestones/:id', async (req, res) => {
  const { row, project } = await loadChild(req, 'milestones', req.params.id, 'Milestone');
  if (!canManageProject(req.user, project)) throw forbidden();
  const trashId = await toTrash(req, project, 'milestones', row, 'milestone', row.title);
  await act(req, project, 'milestone', row.id, 'milestone.deleted', `Deleted milestone "${row.title}"`);
  changed(project.id, 'milestones');
  res.json({ ok: true, trash_id: trashId });
});

/* ---------------- Events ---------------- */
const eventSchema = z.object({
  title: z.string().trim().min(1).max(200), description: z.string().max(5000).nullable().optional(),
  event_date: date, start_time: time, end_time: time,
});
function checkTimes(d) {
  if (d.start_time && d.end_time && d.start_time > d.end_time) throw badRequest('End time must be after start time');
}

router.post('/projects/:projectId/events', async (req, res) => {
  assertCan(req.user, 'events.create');
  const project = await getVisibleProject(req.user, req.params.projectId);
  const d = validate(eventSchema, req.body);
  checkTimes(d);
  const id = uuid();
  await query('INSERT INTO events (id, project_id, title, description, event_date, start_time, end_time, created_by) VALUES (?,?,?,?,?,?,?,?)',
    [id, project.id, d.title, d.description || null, d.event_date, d.start_time || null, d.end_time || null, req.user.id]);
  await act(req, project, 'event', id, 'event.created', `Scheduled "${d.title}" on ${d.event_date}`);
  await notify(await membersOf(project.id), { type: 'event', title: `${req.user.full_name} scheduled "${d.title}" (${d.event_date})`, link: `/projects/${project.id}/calendar`, actorId: req.user.id });
  changed(project.id, 'events');
  res.status(201).json({ event: await one('SELECT * FROM events WHERE id = ?', [id]) });
});

router.patch('/events/:id', async (req, res) => {
  const { row, project } = await loadChild(req, 'events', req.params.id, 'Event');
  assertOwnerOrManager(req, project, row);
  const d = validate(eventSchema.partial(), req.body);
  checkTimes({ start_time: d.start_time ?? row.start_time, end_time: d.end_time ?? row.end_time });
  const keys = Object.keys(d);
  if (keys.length) await query(`UPDATE events SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`, [...keys.map((k) => d[k] ?? null), row.id]);
  changed(project.id, 'events');
  res.json({ event: await one('SELECT * FROM events WHERE id = ?', [row.id]) });
});

router.delete('/events/:id', async (req, res) => {
  const { row, project } = await loadChild(req, 'events', req.params.id, 'Event');
  assertOwnerOrManager(req, project, row);
  const trashId = await toTrash(req, project, 'events', row, 'event', row.title);
  await act(req, project, 'event', row.id, 'event.deleted', `Cancelled "${row.title}"`);
  changed(project.id, 'events');
  res.json({ ok: true, trash_id: trashId });
});

/* ---------------- Calendar feeds ---------------- */
const rangeOf = (q) => {
  const from = /^\d{4}-\d{2}-\d{2}$/.test(q.from || '') ? q.from : today();
  const to = /^\d{4}-\d{2}-\d{2}$/.test(q.to || '') ? q.to : from;
  if (to < from) throw badRequest('Invalid range');
  return { from, to };
};

async function calendarFeed({ projectIds, from, to, userId, onlyMine }) {
  if (!projectIds.length) return { tasks: [], milestones: [], events: [] };
  const ph = placeholders(projectIds);
  const mineSql = onlyMine ? 'AND EXISTS (SELECT 1 FROM task_assignees ta WHERE ta.task_id = t.id AND ta.user_id = ?)' : '';
  const [tasks, milestones, events] = await Promise.all([
    query(
      `SELECT t.id, t.title, t.project_id, t.start_date, t.due_date, t.completed_at, t.progress, p.title AS project_title, p.color AS project_color
         FROM tasks t JOIN projects p ON p.id = t.project_id
        WHERE t.project_id IN (${ph}) AND t.parent_id IS NULL
          AND COALESCE(t.start_date, t.due_date) <= ? AND COALESCE(t.due_date, t.start_date) >= ? ${mineSql}
        ORDER BY t.due_date`,
      [...projectIds, to, from, ...(onlyMine ? [userId] : [])]),
    query(
      `SELECT m.id, m.title, m.project_id, m.due_date, m.completed_at, p.title AS project_title, p.color AS project_color
         FROM milestones m JOIN projects p ON p.id = m.project_id WHERE m.project_id IN (${ph}) AND m.due_date BETWEEN ? AND ? ORDER BY m.due_date`,
      [...projectIds, from, to]),
    query(
      `SELECT e.id, e.title, e.description, e.project_id, e.event_date, e.start_time, e.end_time, e.created_by, p.title AS project_title, p.color AS project_color
         FROM events e JOIN projects p ON p.id = e.project_id WHERE e.project_id IN (${ph}) AND e.event_date BETWEEN ? AND ? ORDER BY e.event_date, e.start_time`,
      [...projectIds, from, to]),
  ]);
  return {
    tasks: tasks.map((t) => ({ ...t, completed: !!t.completed_at })),
    milestones: milestones.map((m) => ({ ...m, completed: !!m.completed_at })),
    events: events.map((e) => ({ ...e, start_time: e.start_time?.slice(0, 5) || null, end_time: e.end_time?.slice(0, 5) || null })),
  };
}

router.get('/projects/:projectId/calendar', async (req, res) => {
  const project = await getVisibleProject(req.user, req.params.projectId);
  const { from, to } = rangeOf(req.query);
  res.json(await calendarFeed({ projectIds: [project.id], from, to }));
});

/** "My events & milestones": my tasks plus milestones/events from my projects. */
router.get('/calendar', async (req, res) => {
  const { from, to } = rangeOf(req.query);
  const vis = projectVisibility(req.user);
  let ids = (await query(`SELECT p.id FROM projects p WHERE ${vis.sql} AND p.archived_at IS NULL`, vis.params)).map((r) => r.id);
  {
    // Limit milestones & events to projects they belong to or manage, so the feed stays personal (admins see every project).
    const mine = (await query('SELECT project_id AS id FROM project_members WHERE user_id = ? UNION SELECT id FROM projects WHERE manager_id = ?', [req.user.id, req.user.id])).map((r) => r.id);
    ids = ids.filter((id) => mine.includes(id));
  }
  res.json(await calendarFeed({ projectIds: ids, from, to, userId: req.user.id, onlyMine: true }));
});

/* ---------------- Discussions ---------------- */
router.get('/projects/:projectId/discussions', async (req, res) => {
  const project = await getVisibleProject(req.user, req.params.projectId);
  const rows = await query(
    `SELECT d.id, d.title, d.body, d.pinned, d.created_by, d.created_at, d.last_reply_at, u.full_name, u.avatar_color,
            (SELECT COUNT(*) FROM discussion_comments c WHERE c.discussion_id = d.id) AS reply_count
       FROM discussions d LEFT JOIN users u ON u.id = d.created_by
      WHERE d.project_id = ? ORDER BY d.pinned DESC, COALESCE(d.last_reply_at, d.created_at) DESC`, [project.id]);
  res.json({ discussions: rows.map((r) => ({ ...r, pinned: !!r.pinned, reply_count: Number(r.reply_count) })) });
});

router.post('/projects/:projectId/discussions', async (req, res) => {
  assertCan(req.user, 'discussions.create');
  const project = await getVisibleProject(req.user, req.params.projectId);
  const files = await maybeReceive(req, res);
  const d = validate(z.object({ title: z.string().trim().min(1).max(200), body: z.string().max(20000).optional() }), req.body || {});
  const id = uuid();
  await query('INSERT INTO discussions (id, project_id, title, body, created_by) VALUES (?,?,?,?,?)', [id, project.id, d.title, d.body || null, req.user.id]);
  if (files.length) await insertFiles(files, { company_id: project.company_id, project_id: project.id, discussion_id: id, uploaded_by: req.user.id });
  await act(req, project, 'discussion', id, 'discussion.created', `Started discussion "${d.title}"`);
  const mentioned = await notifyMentions({ body: d.body, allowedIds: await projectAudienceIds(project), actor: req.user, where: `the discussion "${d.title}"`, link: `/projects/${project.id}/discussions?d=${id}` });
  await notify((await membersOf(project.id)).filter((uid) => !mentioned.includes(uid)), { type: 'discussion', title: `${req.user.full_name} started "${d.title}" in ${project.title}`, link: `/projects/${project.id}/discussions?d=${id}`, actorId: req.user.id });
  changed(project.id, 'discussions');
  res.status(201).json({ discussion: { id } });
});

router.get('/discussions/:id', async (req, res) => {
  const { row, project } = await loadChild(req, 'discussions', req.params.id, 'Discussion');
  const author = row.created_by ? await one('SELECT id, full_name, avatar_color FROM users WHERE id = ?', [row.created_by]) : null;
  const comments = await query(
    `SELECT c.id, c.body, c.created_at, c.user_id, u.full_name, u.avatar_color FROM discussion_comments c JOIN users u ON u.id = c.user_id
      WHERE c.discussion_id = ? ORDER BY c.created_at`, [row.id]);
  const [own, replies] = await Promise.all([attachmentsFor('discussion_id', [row.id]), attachmentsFor('discussion_comment_id', comments.map((c) => c.id))]);
  for (const c of comments) c.attachments = replies[c.id] || [];
  res.json({
    discussion: { ...row, pinned: !!row.pinned, author, attachments: own[row.id] || [], can_edit: row.created_by === req.user.id || canManageProject(req.user, project), can_pin: canManageProject(req.user, project) },
    comments,
  });
});

router.patch('/discussions/:id', async (req, res) => {
  const { row, project } = await loadChild(req, 'discussions', req.params.id, 'Discussion');
  const d = validate(z.object({ title: z.string().trim().min(1).max(200).optional(), body: z.string().max(20000).nullable().optional(), pinned: z.boolean().optional() }), req.body);
  if (d.pinned !== undefined && !canManageProject(req.user, project)) throw forbidden('Only the project manager can pin discussions');
  if ((d.title !== undefined || d.body !== undefined)) assertOwnerOrManager(req, project, row);
  // Only people newly mentioned by an edit are notified.
  if (d.body) {
    const before = new Set(mentionedIds(row.body));
    const fresh = mentionedIds(d.body).filter((uid) => !before.has(uid));
    if (fresh.length) {
      const freshTokens = d.body.match(/@\[[^\]\n]{1,160}\]\([0-9a-f-]{36}\)/g).filter((t) => fresh.some((uid) => t.includes(uid))).join(' ');
      await notifyMentions({ body: freshTokens, allowedIds: await projectAudienceIds(project), actor: req.user, where: `the discussion "${d.title || row.title}"`, link: `/projects/${project.id}/discussions?d=${row.id}` });
    }
  }
  const keys = Object.keys(d);
  if (keys.length) await query(`UPDATE discussions SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`, [...keys.map((k) => (typeof d[k] === 'boolean' ? Number(d[k]) : d[k])), row.id]);
  changed(project.id, 'discussions');
  res.json({ ok: true });
});

router.delete('/discussions/:id', async (req, res) => {
  const { row, project } = await loadChild(req, 'discussions', req.params.id, 'Discussion');
  assertOwnerOrManager(req, project, row);
  const trashId = await toTrash(req, project, 'discussions', row, 'discussion', row.title);
  await act(req, project, 'discussion', row.id, 'discussion.deleted', `Deleted discussion "${row.title}"`);
  changed(project.id, 'discussions');
  res.json({ ok: true, trash_id: trashId });
});

router.post('/discussions/:id/comments', async (req, res) => {
  assertCan(req.user, 'comments.post');
  const { row, project } = await loadChild(req, 'discussions', req.params.id, 'Discussion');
  const files = await maybeReceive(req, res);
  const { body } = validate(z.object({ body: z.string().trim().max(20000).default('') }), req.body || {});
  if (!body && !files.length) throw badRequest('Write a reply or attach a file');
  const id = uuid();
  await query('INSERT INTO discussion_comments (id, discussion_id, user_id, body) VALUES (?,?,?,?)', [id, row.id, req.user.id, body]);
  if (files.length) await insertFiles(files, { company_id: project.company_id, project_id: project.id, discussion_comment_id: id, uploaded_by: req.user.id });
  await query('UPDATE discussions SET last_reply_at = NOW() WHERE id = ?', [row.id]);
  await act(req, project, 'discussion', row.id, 'discussion.replied', `Replied to "${row.title}"`);
  const participants = (await query('SELECT DISTINCT user_id FROM discussion_comments WHERE discussion_id = ?', [row.id])).map((r) => r.user_id);
  const mentioned = await notifyMentions({ body, allowedIds: await projectAudienceIds(project), actor: req.user, where: `a reply to "${row.title}"`, link: `/projects/${project.id}/discussions?d=${row.id}` });
  await notify([row.created_by, ...participants].filter((uid) => !mentioned.includes(uid)), { type: 'discussion', title: `${req.user.full_name} replied to "${row.title}"`, link: `/projects/${project.id}/discussions?d=${row.id}`, actorId: req.user.id });
  realtime.toProject(project.id, 'discussion:comment', { projectId: project.id, discussionId: row.id });
  changed(project.id, 'discussions');
  res.status(201).json({ comment: { id, body, created_at: new Date().toISOString(), user_id: req.user.id, full_name: req.user.full_name, avatar_color: req.user.avatar_color,
    attachments: (await attachmentsFor('discussion_comment_id', [id]))[id] || [] } });
});

router.delete('/discussion-comments/:id', async (req, res) => {
  const c = await one('SELECT c.*, d.project_id FROM discussion_comments c JOIN discussions d ON d.id = c.discussion_id WHERE c.id = ?', [req.params.id]);
  if (!c) throw notFound('Comment not found');
  const project = await getVisibleProject(req.user, c.project_id);
  if (c.user_id !== req.user.id && !canManageProject(req.user, project)) throw forbidden();
  await removeAttachments('discussion_comment_id', [c.id]);
  await query('DELETE FROM discussion_comments WHERE id = ?', [c.id]);
  realtime.toProject(project.id, 'discussion:comment', { projectId: project.id, discussionId: c.discussion_id });
  res.json({ ok: true });
});

/* ---------------- Notes (collaborative; private notes are visible to their creator only) ---------------- */
async function loadNote(req, id) {
  const { row, project } = await loadChild(req, 'notes', id, 'Note');
  if (row.is_private && row.created_by !== req.user.id) throw notFound('Note not found');
  return { row, project };
}
const noteOut = (row) => ({ ...row, is_private: !!row.is_private });

router.get('/projects/:projectId/notes', async (req, res) => {
  const project = await getVisibleProject(req.user, req.params.projectId);
  const rows = await query(
    `SELECT n.id, n.title, LEFT(n.body, 200) AS excerpt, n.created_by, n.updated_at, n.is_private, u.full_name AS updated_by_name,
            (SELECT COUNT(*) FROM note_versions v WHERE v.note_id = n.id) AS version_count
       FROM notes n LEFT JOIN users u ON u.id = n.updated_by
      WHERE n.project_id = ? AND (n.is_private = 0 OR n.created_by = ?) ORDER BY n.updated_at DESC`, [project.id, req.user.id]);
  res.json({ notes: rows.map((r) => ({ ...noteOut(r), version_count: Number(r.version_count) })) });
});

router.post('/projects/:projectId/notes', async (req, res) => {
  assertCan(req.user, 'notes.create');
  const project = await getVisibleProject(req.user, req.params.projectId);
  const d = validate(z.object({ title: z.string().trim().min(1).max(200), body: z.string().max(500000).optional(), is_private: z.boolean().optional() }), req.body);
  const id = uuid();
  await query('INSERT INTO notes (id, project_id, title, body, created_by, updated_by, is_private) VALUES (?,?,?,?,?,?,?)',
    [id, project.id, d.title, d.body || '', req.user.id, req.user.id, d.is_private ? 1 : 0]);
  if (!d.is_private) await act(req, project, 'note', id, 'note.created', `Created note "${d.title}"`);
  changed(project.id, 'notes');
  res.status(201).json({ note: noteOut(await one('SELECT * FROM notes WHERE id = ?', [id])) });
});

router.get('/notes/:id', async (req, res) => {
  const { row, project } = await loadNote(req, req.params.id);
  const by = row.updated_by ? await one('SELECT full_name FROM users WHERE id = ?', [row.updated_by]) : null;
  const versions = await one('SELECT COUNT(*) AS n FROM note_versions WHERE note_id = ?', [row.id]);
  res.json({ note: { ...noteOut(row), updated_by_name: by?.full_name || null, version_count: Number(versions.n),
    can_delete: row.created_by === req.user.id || canManageProject(req.user, project), can_set_private: row.created_by === req.user.id } });
});

const VERSION_GAP_MS = 10 * 60 * 1000;
const MAX_VERSIONS = 200;

/**
 * Keep the content being replaced as a version: once per editing session (a different editor,
 * or the last snapshot is over 10 minutes old), and never twice in a row with the same content.
 */
async function snapshotNote(row, { force = false } = {}) {
  const last = await one('SELECT title, body, saved_by, created_at FROM note_versions WHERE note_id = ? ORDER BY created_at DESC, saved_at DESC LIMIT 1', [row.id]);
  if (last && last.title === row.title && (last.body || '') === (row.body || '')) return;
  if (!force && last && last.saved_by === row.updated_by && Date.now() - new Date(last.created_at).getTime() < VERSION_GAP_MS
      && Date.now() - new Date(row.updated_at).getTime() < VERSION_GAP_MS) return;
  await query('INSERT INTO note_versions (id, note_id, title, body, saved_by, created_at) VALUES (?,?,?,?,?,?)',
    [uuid(), row.id, row.title, row.body || '', row.updated_by, row.updated_at]);
  await query(
    `DELETE FROM note_versions WHERE note_id = ? AND id NOT IN (
       SELECT id FROM (SELECT id FROM note_versions WHERE note_id = ? ORDER BY created_at DESC, saved_at DESC LIMIT ${MAX_VERSIONS}) keep)`, [row.id, row.id]);
}

router.patch('/notes/:id', async (req, res) => {
  const { row, project } = await loadNote(req, req.params.id);
  if (row.created_by !== req.user.id) assertCan(req.user, 'notes.create', 'Your role doesn\'t allow editing notes');
  const d = validate(z.object({
    title: z.string().trim().min(1).max(200).optional(), body: z.string().max(500000).optional(),
    is_private: z.boolean().optional(), base_updated_at: z.string().optional(),
  }), req.body);
  if (d.is_private !== undefined && row.created_by !== req.user.id) throw forbidden('Only the note’s creator can change who sees it');
  // Optimistic concurrency: refuse to overwrite someone else's newer save.
  if (d.base_updated_at && new Date(d.base_updated_at).getTime() < new Date(row.updated_at).getTime() - 999 && row.updated_by !== req.user.id) {
    const by = await one('SELECT full_name FROM users WHERE id = ?', [row.updated_by]);
    return res.status(409).json({ error: `${by?.full_name || 'Someone'} edited this note since you opened it. Reload to see their changes.` });
  }
  const contentChanges = (d.title !== undefined && d.title !== row.title) || (d.body !== undefined && d.body !== (row.body || ''));
  const set = {};
  if (contentChanges) {
    // A different editor always starts a new version.
    await snapshotNote(row, { force: row.updated_by !== req.user.id });
    set.updated_by = req.user.id;
    if (d.title !== undefined) set.title = d.title;
    if (d.body !== undefined) set.body = d.body;
  }
  if (d.is_private !== undefined) set.is_private = d.is_private ? 1 : 0;
  if (Object.keys(set).length) {
    await query(`UPDATE notes SET ${Object.keys(set).map((k) => `${k} = ?`).join(', ')} WHERE id = ?`, [...Object.values(set), row.id]);
  }
  // One audit entry per editing session (not per autosave); private notes stay out of the shared log.
  const isPrivate = d.is_private ?? !!row.is_private;
  if (contentChanges && !isPrivate) {
    const recent = await one("SELECT id FROM activity_logs WHERE entity_id = ? AND user_id = ? AND action = 'note.updated' AND created_at > NOW() - INTERVAL 30 MINUTE", [row.id, req.user.id]);
    if (!recent) await act(req, project, 'note', row.id, 'note.updated', `Edited note "${set.title || row.title}"`);
  }
  changed(project.id, 'notes');
  res.json({ note: noteOut(await one('SELECT * FROM notes WHERE id = ?', [row.id])) });
});

router.get('/notes/:id/versions', async (req, res) => {
  const { row } = await loadNote(req, req.params.id);
  const versions = await query(
    `SELECT v.id, v.title, v.created_at, v.saved_by, u.full_name, u.avatar_color, CHAR_LENGTH(v.body) AS length
       FROM note_versions v LEFT JOIN users u ON u.id = v.saved_by WHERE v.note_id = ? ORDER BY v.created_at DESC, v.saved_at DESC`, [row.id]);
  res.json({ versions: versions.map((v) => ({ ...v, length: Number(v.length) })) });
});

router.get('/note-versions/:id', async (req, res) => {
  const v = await one('SELECT * FROM note_versions WHERE id = ?', [req.params.id]);
  if (!v) throw notFound('Version not found');
  await loadNote(req, v.note_id);
  const by = v.saved_by ? await one('SELECT full_name FROM users WHERE id = ?', [v.saved_by]) : null;
  res.json({ version: { ...v, full_name: by?.full_name || null } });
});

/** Restore an older version; the content it replaces is kept as a version first. */
router.post('/note-versions/:id/restore', async (req, res) => {
  assertCan(req.user, 'notes.create', 'Your role doesn\'t allow editing notes');
  const v = await one('SELECT * FROM note_versions WHERE id = ?', [req.params.id]);
  if (!v) throw notFound('Version not found');
  const { row, project } = await loadNote(req, v.note_id);
  await snapshotNote(row, { force: true });
  await query('UPDATE notes SET title = ?, body = ?, updated_by = ? WHERE id = ?', [v.title, v.body, req.user.id, row.id]);
  if (!row.is_private) await act(req, project, 'note', row.id, 'note.restored', `Restored an earlier version of "${v.title}"`);
  changed(project.id, 'notes');
  res.json({ note: noteOut(await one('SELECT * FROM notes WHERE id = ?', [row.id])) });
});

router.delete('/notes/:id', async (req, res) => {
  const { row, project } = await loadNote(req, req.params.id);
  assertOwnerOrManager(req, project, row);
  const trashId = await toTrash(req, project, 'notes', row, 'note', row.title, row.is_private ? row.created_by : null);
  if (!row.is_private) await act(req, project, 'note', row.id, 'note.deleted', `Deleted note "${row.title}"`);
  changed(project.id, 'notes');
  res.json({ ok: true, trash_id: trashId });
});

module.exports = router;
