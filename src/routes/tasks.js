const router = require('express').Router();
const { z } = require('zod');
const { query, one, tx } = require('../db/pool');
const { validate } = require('../utils/validate');
const { badRequest, forbidden, notFound } = require('../utils/errors');
const {
  isOwner, isAdmin, projectVisibility, getVisibleProject, canManageProject, assertProjectMembers,
} = require('../middleware/access');
const { uuid } = require('../utils/ids');
const { placeholders, parseJson, today } = require('../utils/format');
const { logActivity } = require('../utils/activity');
const { notify } = require('../utils/notify');
const realtime = require('../realtime');
const { relativeRemindAt, recomputeForTask } = require('../utils/reminders');

const dateField = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD').nullable().optional();
const labelSchema = z.array(z.object({ name: z.string().trim().min(1).max(40), color: z.string().max(16) })).max(20);

/** Base SELECT used everywhere tasks are listed. */
const TASK_SELECT = `
  SELECT t.id, t.project_id, t.tasklist_id, t.parent_id, t.title, t.stage_id, t.progress, t.start_date, t.due_date,
         t.labels, t.position, t.completed_at, t.created_by, t.created_at, t.updated_at, t.estimated_minutes,
         s.name AS stage_name, s.color AS stage_color,
         tl.name AS tasklist_name, p.title AS project_title, p.color AS project_color,
         (SELECT COUNT(*) FROM tasks st WHERE st.parent_id = t.id) AS subtask_count,
         (SELECT COUNT(*) FROM tasks st WHERE st.parent_id = t.id AND st.completed_at IS NOT NULL) AS subtask_done
    FROM tasks t
    JOIN projects p ON p.id = t.project_id
    JOIN tasklists tl ON tl.id = t.tasklist_id
    LEFT JOIN stages s ON s.id = t.stage_id`;

async function hydrate(rows) {
  if (!rows.length) return [];
  const ids = rows.map((r) => r.id);
  const assignees = await query(
    `SELECT ta.task_id, u.id, u.full_name, u.avatar_color FROM task_assignees ta JOIN users u ON u.id = ta.user_id
      WHERE ta.task_id IN (${placeholders(ids)}) ORDER BY u.full_name`,
    ids,
  );
  const byTask = {};
  for (const a of assignees) (byTask[a.task_id] ||= []).push({ id: a.id, full_name: a.full_name, avatar_color: a.avatar_color });
  return rows.map((r) => ({
    ...r,
    labels: parseJson(r.labels, []),
    subtask_count: Number(r.subtask_count),
    subtask_done: Number(r.subtask_done),
    completed: !!r.completed_at,
    assignees: byTask[r.id] || [],
  }));
}

async function loadTask(user, taskId) {
  const task = await one('SELECT * FROM tasks WHERE id = ?', [taskId]);
  if (!task) throw notFound('Task not found');
  const project = await getVisibleProject(user, task.project_id);
  const assigneeIds = (await query('SELECT user_id FROM task_assignees WHERE task_id = ?', [task.id])).map((r) => r.user_id);
  return { task, project, assigneeIds };
}

/** Everyone who hears about a task's changes: assignees, the creator and followers. */
async function watcherIds(task, assigneeIds) {
  const followers = (await query('SELECT user_id FROM task_followers WHERE task_id = ?', [task.id])).map((r) => r.user_id);
  return [...new Set([...assigneeIds, task.created_by, ...followers].filter(Boolean))];
}

const follow = (taskId, userId) => query('INSERT IGNORE INTO task_followers (task_id, user_id) VALUES (?,?)', [taskId, userId]);

async function loadFollowers(taskId) {
  return query(
    `SELECT u.id, u.full_name, u.avatar_color FROM task_followers f JOIN users u ON u.id = f.user_id
      WHERE f.task_id = ? ORDER BY u.full_name`,
    [taskId],
  );
}

async function loadReminders(taskId, userId) {
  return query(
    'SELECT id, offset_days, remind_time, remind_at, sent_at, created_at FROM task_reminders WHERE task_id = ? AND user_id = ? ORDER BY remind_at IS NULL, remind_at',
    [taskId, userId],
  );
}

/** Managers edit anything; members edit tasks they created or are assigned to. */
function assertCanEditTask(user, project, task, assigneeIds) {
  if (canManageProject(user, project)) return;
  if (task.created_by === user.id || assigneeIds.includes(user.id)) return;
  throw forbidden('You can only update tasks assigned to you');
}

/** List tasks of a project (top-level + subtasks; client nests them). */
router.get('/projects/:projectId/tasks', async (req, res) => {
  const project = await getVisibleProject(req.user, req.params.projectId);
  const where = ['t.project_id = ?'];
  const params = [project.id];
  if (req.query.tasklist_id) { where.push('t.tasklist_id = ?'); params.push(req.query.tasklist_id); }
  if (req.query.q) { where.push('t.title LIKE ?'); params.push(`%${req.query.q}%`); }
  if (req.query.assignee === 'me') { where.push('EXISTS (SELECT 1 FROM task_assignees ta WHERE ta.task_id = t.id AND ta.user_id = ?)'); params.push(req.user.id); }
  if (req.query.stage_id) { where.push('t.stage_id = ?'); params.push(req.query.stage_id); }
  if (req.query.hide_completed === '1') where.push('t.completed_at IS NULL');
  const rows = await query(`${TASK_SELECT} WHERE ${where.join(' AND ')} ORDER BY t.position, t.created_at`, params);
  res.json({ tasks: await hydrate(rows) });
});

/** "Everything" view: tasks across all visible projects. */
router.get('/tasks', async (req, res) => {
  const vis = projectVisibility(req.user);
  const where = [vis.sql, 'p.archived_at IS NULL', 't.parent_id IS NULL'];
  const params = [...vis.params];
  if (req.query.company_id && isOwner(req.user)) { where.push('p.company_id = ?'); params.push(req.query.company_id); }
  if (req.query.project_id) { where.push('t.project_id = ?'); params.push(req.query.project_id); }
  if (req.query.assignee_id) { where.push('EXISTS (SELECT 1 FROM task_assignees ta WHERE ta.task_id = t.id AND ta.user_id = ?)'); params.push(req.query.assignee_id === 'me' ? req.user.id : req.query.assignee_id); }
  if (req.query.q) { where.push('t.title LIKE ?'); params.push(`%${req.query.q}%`); }
  const status = req.query.status || 'open';
  if (status === 'open') where.push('t.completed_at IS NULL');
  if (status === 'completed') where.push('t.completed_at IS NOT NULL');
  const due = req.query.due;
  if (due === 'overdue') { where.push('t.due_date < ? AND t.completed_at IS NULL'); params.push(today(req.user.timezone)); }
  if (due === 'today') { where.push('t.due_date = ?'); params.push(today(req.user.timezone)); }
  if (due === 'upcoming') { where.push('t.due_date > ?'); params.push(today(req.user.timezone)); }
  if (due === 'none') where.push('t.due_date IS NULL');
  const limit = Math.min(Number(req.query.limit) || 300, 1000);
  const rows = await query(
    `${TASK_SELECT} WHERE ${where.join(' AND ')} ORDER BY t.due_date IS NULL, t.due_date, p.title, t.position LIMIT ${limit}`,
    params,
  );
  res.json({ tasks: await hydrate(rows) });
});

router.post('/projects/:projectId/tasks', async (req, res) => {
  const project = await getVisibleProject(req.user, req.params.projectId);
  if (project.archived_at) throw badRequest('Project is archived');
  const data = validate(z.object({
    title: z.string().trim().min(1).max(300),
    description: z.string().max(20000).nullable().optional(),
    tasklist_id: z.string().optional(),
    parent_id: z.string().nullable().optional(),
    stage_id: z.string().nullable().optional(),
    assignee_ids: z.array(z.string()).max(50).optional(),
    start_date: dateField,
    due_date: dateField,
    labels: labelSchema.optional(),
    progress: z.number().int().min(0).max(100).optional(),
    estimated_minutes: z.number().int().min(0).max(1000000).optional(),
  }), req.body);
  if (data.start_date && data.due_date && data.start_date > data.due_date) throw badRequest('Due date must be after start date');

  let tasklistId = data.tasklist_id;
  if (data.parent_id) {
    const parent = await one('SELECT * FROM tasks WHERE id = ? AND project_id = ?', [data.parent_id, project.id]);
    if (!parent) throw badRequest('Parent task not found in this project');
    if (parent.parent_id) throw badRequest('Subtasks cannot have their own subtasks');
    tasklistId = parent.tasklist_id;
  }
  if (!tasklistId) tasklistId = (await one('SELECT id FROM tasklists WHERE project_id = ? ORDER BY position LIMIT 1', [project.id]))?.id;
  const list = await one('SELECT * FROM tasklists WHERE id = ? AND project_id = ?', [tasklistId, project.id]);
  if (!list) throw badRequest('Tasklist not found in this project');

  const stages = await query('SELECT * FROM stages WHERE project_id = ? ORDER BY position', [project.id]);
  let stage = data.stage_id ? stages.find((s) => s.id === data.stage_id) : stages[0];
  if (data.stage_id && !stage) throw badRequest('Stage not found in this project');
  const assignees = await assertProjectMembers(project.id, data.assignee_ids);

  let progress = data.progress ?? 0;
  if (stage?.is_done) progress = 100;
  if (progress === 100 && stage && !stage.is_done) stage = stages.find((s) => s.is_done) || stage;
  const id = uuid();
  const pos = (await one('SELECT COALESCE(MAX(position), -1) + 1 AS p FROM tasks WHERE tasklist_id = ?', [list.id])).p;
  await tx(async (db) => {
    await db.query(
      `INSERT INTO tasks (id, project_id, tasklist_id, parent_id, title, description, stage_id, progress, start_date, due_date, labels, estimated_minutes, position, completed_at, created_by)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [id, project.id, list.id, data.parent_id || null, data.title, data.description || null, stage?.id || null, progress,
        data.start_date || null, data.due_date || null, JSON.stringify(data.labels || []), data.estimated_minutes || 0, pos,
        progress === 100 ? new Date() : null, req.user.id],
    );
    for (const uid of assignees) await db.query('INSERT INTO task_assignees (task_id, user_id) VALUES (?,?)', [id, uid]);
    await db.query('INSERT IGNORE INTO task_followers (task_id, user_id) VALUES (?,?)', [id, req.user.id]);
  });
  await logActivity({ companyId: project.company_id, projectId: project.id, userId: req.user.id, entityType: 'task', entityId: id, action: data.parent_id ? 'subtask.created' : 'task.created', summary: `${data.parent_id ? 'Added subtask' : 'Created task'} "${data.title}" in ${list.name}` });
  await notify(assignees, { type: 'task.assigned', title: `You were assigned "${data.title}" in ${project.title}`, link: `/projects/${project.id}/tasks?task=${id}`, actorId: req.user.id });
  const [task] = await hydrate(await query(`${TASK_SELECT} WHERE t.id = ?`, [id]));
  realtime.toProject(project.id, 'task:changed', { projectId: project.id, taskId: id });
  res.status(201).json({ task });
});

router.get('/tasks/:id', async (req, res) => {
  const { task, project } = await loadTask(req.user, req.params.id);
  const [[full], subtasks, comments, time, activity, followers, reminders] = await Promise.all([
    query(`${TASK_SELECT} WHERE t.id = ?`, [task.id]).then(hydrate),
    query(`${TASK_SELECT} WHERE t.parent_id = ? ORDER BY t.position, t.created_at`, [task.id]).then(hydrate),
    query(
      `SELECT c.id, c.body, c.created_at, u.id AS user_id, u.full_name, u.avatar_color
         FROM task_comments c JOIN users u ON u.id = c.user_id WHERE c.task_id = ? ORDER BY c.created_at`,
      [task.id],
    ),
    one('SELECT COALESCE(SUM(duration_minutes),0) AS minutes FROM time_logs WHERE task_id = ?', [task.id]),
    query(
      `SELECT a.id, a.action, a.summary, a.created_at, u.full_name, u.avatar_color
         FROM activity_logs a LEFT JOIN users u ON u.id = a.user_id WHERE a.entity_id = ? ORDER BY a.created_at DESC LIMIT 50`,
      [task.id],
    ),
    loadFollowers(task.id),
    loadReminders(task.id, req.user.id),
  ]);
  const creator = task.created_by ? await one('SELECT id, full_name FROM users WHERE id = ?', [task.created_by]) : null;
  const assigneeIds = full.assignees.map((a) => a.id);
  let canEdit = true;
  try { assertCanEditTask(req.user, project, task, assigneeIds); } catch { canEdit = false; }
  res.json({
    task: { ...full, description: task.description, creator, logged_minutes: Number(time.minutes), can_edit: canEdit, can_manage: canManageProject(req.user, project),
      followers, following: followers.some((f) => f.id === req.user.id), reminders },
    subtasks,
    comments,
    activity,
  });
});

router.patch('/tasks/:id', async (req, res) => {
  const { task, project, assigneeIds } = await loadTask(req.user, req.params.id);
  assertCanEditTask(req.user, project, task, assigneeIds);
  const data = validate(z.object({
    title: z.string().trim().min(1).max(300).optional(),
    description: z.string().max(20000).nullable().optional(),
    tasklist_id: z.string().optional(),
    stage_id: z.string().nullable().optional(),
    progress: z.number().int().min(0).max(100).optional(),
    completed: z.boolean().optional(),
    start_date: dateField,
    due_date: dateField,
    labels: labelSchema.optional(),
    assignee_ids: z.array(z.string()).max(50).optional(),
    position: z.number().int().min(0).optional(),
    estimated_minutes: z.number().int().min(0).max(1000000).optional(),
  }), req.body);

  const isManager = canManageProject(req.user, project);
  if (data.assignee_ids && !isManager && task.created_by !== req.user.id) throw forbidden('Only the project manager can reassign this task');

  const stages = await query('SELECT * FROM stages WHERE project_id = ? ORDER BY position', [project.id]);
  const doneStage = stages.find((s) => s.is_done);
  const firstOpen = stages.find((s) => !s.is_done);
  const set = {};
  for (const k of ['title', 'description', 'start_date', 'due_date', 'position', 'estimated_minutes']) if (data[k] !== undefined) set[k] = data[k];
  if (data.labels) set.labels = JSON.stringify(data.labels);
  const start = set.start_date !== undefined ? set.start_date : task.start_date;
  const due = set.due_date !== undefined ? set.due_date : task.due_date;
  if (start && due && start > due) throw badRequest('Due date must be after start date');

  if (data.tasklist_id && data.tasklist_id !== task.tasklist_id) {
    if (task.parent_id) throw badRequest('Move the parent task instead');
    const list = await one('SELECT id FROM tasklists WHERE id = ? AND project_id = ?', [data.tasklist_id, project.id]);
    if (!list) throw badRequest('Tasklist not found in this project');
    set.tasklist_id = list.id;
  }

  // Keep stage, progress and completion consistent with each other.
  let stageId = task.stage_id;
  let progress = task.progress;
  if (data.stage_id !== undefined) {
    const stage = stages.find((s) => s.id === data.stage_id);
    if (data.stage_id && !stage) throw badRequest('Stage not found in this project');
    stageId = data.stage_id;
    if (stage?.is_done) progress = 100;
    else if (progress === 100) progress = 0;
  }
  if (data.progress !== undefined) {
    progress = data.progress;
    if (progress === 100 && doneStage && data.stage_id === undefined) stageId = doneStage.id;
    if (progress < 100 && stages.find((s) => s.id === stageId)?.is_done && data.stage_id === undefined) stageId = firstOpen?.id ?? stageId;
  }
  if (data.completed !== undefined) {
    progress = data.completed ? 100 : (task.progress === 100 ? 0 : task.progress);
    if (data.completed && doneStage) stageId = doneStage.id;
    if (!data.completed && stages.find((s) => s.id === stageId)?.is_done) stageId = firstOpen?.id ?? stageId;
  }
  const nowCompleted = progress === 100;
  if (stageId !== task.stage_id) set.stage_id = stageId;
  if (progress !== task.progress) set.progress = progress;
  if (nowCompleted !== !!task.completed_at) set.completed_at = nowCompleted ? new Date() : null;

  let newAssignees = null;
  if (data.assignee_ids) newAssignees = await assertProjectMembers(project.id, data.assignee_ids);

  await tx(async (db) => {
    const keys = Object.keys(set);
    if (keys.length) await db.query(`UPDATE tasks SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`, [...keys.map((k) => set[k]), task.id]);
    if (newAssignees) {
      await db.query('DELETE FROM task_assignees WHERE task_id = ?', [task.id]);
      for (const uid of newAssignees) await db.query('INSERT INTO task_assignees (task_id, user_id) VALUES (?,?)', [task.id, uid]);
    }
  });

  // Audit trail: one entry per meaningful change.
  const base = { companyId: project.company_id, projectId: project.id, userId: req.user.id, entityType: 'task', entityId: task.id };
  const listName = (await one('SELECT name FROM tasklists WHERE id = ?', [set.tasklist_id || task.tasklist_id]))?.name;
  if (set.completed_at !== undefined) {
    await logActivity({ ...base, action: nowCompleted ? 'task.completed' : 'task.reopened', summary: `${nowCompleted ? 'Completed' : 'Reopened'} "${set.title || task.title}"`, meta: { progress } });
  } else if (set.progress !== undefined) {
    await logActivity({ ...base, action: 'task.progress', summary: `Marked progress on the task in ${listName}`, meta: { title: set.title || task.title, progress } });
  }
  if (set.stage_id !== undefined && set.completed_at === undefined) {
    const s = stages.find((x) => x.id === set.stage_id);
    await logActivity({ ...base, action: 'task.stage', summary: `Moved "${set.title || task.title}" to ${s?.name || 'no stage'}` });
  }
  if (newAssignees) {
    const added = newAssignees.filter((id) => !assigneeIds.includes(id));
    if (added.length) {
      await logActivity({ ...base, action: 'task.assigned', summary: `Updated assignees on "${set.title || task.title}"` });
      await notify(added, { type: 'task.assigned', title: `You were assigned "${set.title || task.title}" in ${project.title}`, link: `/projects/${project.id}/tasks?task=${task.id}`, actorId: req.user.id });
    }
  }
  if (set.title || set.due_date !== undefined || set.start_date !== undefined || set.description !== undefined) {
    await logActivity({ ...base, action: 'task.updated', summary: `Updated "${set.title || task.title}"` });
  }
  if (set.due_date !== undefined && set.due_date !== task.due_date) await recomputeForTask(task.id, set.due_date);

  // Tell watchers about changes that matter (newly added assignees already got their own notice).
  const title = set.title || task.title;
  let change = null;
  if (set.completed_at !== undefined) change = nowCompleted ? `${req.user.full_name} completed "${title}"` : `${req.user.full_name} reopened "${title}"`;
  else if (set.stage_id !== undefined) change = `${req.user.full_name} moved "${title}" to ${stages.find((x) => x.id === set.stage_id)?.name || 'no stage'}`;
  else if (set.due_date !== undefined && set.due_date !== task.due_date) change = set.due_date ? `${req.user.full_name} changed the due date of "${title}" to ${set.due_date}` : `${req.user.full_name} removed the due date of "${title}"`;
  if (change) {
    const skip = newAssignees ? newAssignees.filter((id) => !assigneeIds.includes(id)) : [];
    const watchers = (await watcherIds(task, newAssignees || assigneeIds)).filter((id) => !skip.includes(id));
    await notify(watchers, { type: 'task.updated', title: change, link: `/projects/${project.id}/tasks?task=${task.id}`, actorId: req.user.id });
  }

  const [updated] = await hydrate(await query(`${TASK_SELECT} WHERE t.id = ?`, [task.id]));
  realtime.toProject(project.id, 'task:changed', { projectId: project.id, taskId: task.id });
  res.json({ task: updated });
});

router.delete('/tasks/:id', async (req, res) => {
  const { task, project } = await loadTask(req.user, req.params.id);
  if (!canManageProject(req.user, project) && task.created_by !== req.user.id) throw forbidden('Only the project manager or the task creator can delete this task');
  await query('DELETE FROM tasks WHERE id = ?', [task.id]);
  await logActivity({ companyId: project.company_id, projectId: project.id, userId: req.user.id, entityType: 'task', entityId: task.id, action: 'task.deleted', summary: `Deleted "${task.title}"` });
  realtime.toProject(project.id, 'task:changed', { projectId: project.id, taskId: task.id });
  res.json({ ok: true });
});

router.post('/tasks/:id/comments', async (req, res) => {
  const { task, project, assigneeIds } = await loadTask(req.user, req.params.id);
  const { body } = validate(z.object({ body: z.string().trim().min(1).max(10000) }), req.body);
  const id = uuid();
  await query('INSERT INTO task_comments (id, task_id, user_id, body) VALUES (?,?,?,?)', [id, task.id, req.user.id, body]);
  await logActivity({ companyId: project.company_id, projectId: project.id, userId: req.user.id, entityType: 'task', entityId: task.id, action: 'task.commented', summary: `Commented on "${task.title}"` });
  await follow(task.id, req.user.id);
  await notify(await watcherIds(task, assigneeIds), { type: 'task.comment', title: `${req.user.full_name} commented on "${task.title}"`, link: `/projects/${project.id}/tasks?task=${task.id}`, actorId: req.user.id });
  realtime.toProject(project.id, 'task:changed', { projectId: project.id, taskId: task.id });
  res.status(201).json({
    comment: { id, body, created_at: new Date().toISOString(), user_id: req.user.id, full_name: req.user.full_name, avatar_color: req.user.avatar_color },
  });
});

/* ---------------- followers ---------------- */

router.post('/tasks/:id/follow', async (req, res) => {
  const { task } = await loadTask(req.user, req.params.id);
  await follow(task.id, req.user.id);
  res.json({ followers: await loadFollowers(task.id), following: true });
});

router.delete('/tasks/:id/follow', async (req, res) => {
  const { task } = await loadTask(req.user, req.params.id);
  await query('DELETE FROM task_followers WHERE task_id = ? AND user_id = ?', [task.id, req.user.id]);
  res.json({ followers: await loadFollowers(task.id), following: false });
});

/** Replace the follower list (people who can edit the task; followers must be project members). */
router.put('/tasks/:id/followers', async (req, res) => {
  const { task, project, assigneeIds } = await loadTask(req.user, req.params.id);
  assertCanEditTask(req.user, project, task, assigneeIds);
  const { user_ids } = validate(z.object({ user_ids: z.array(z.string()).max(100) }), req.body);
  const ids = await assertProjectMembers(project.id, user_ids);
  const before = (await query('SELECT user_id FROM task_followers WHERE task_id = ?', [task.id])).map((r) => r.user_id);
  await tx(async (db) => {
    await db.query('DELETE FROM task_followers WHERE task_id = ?', [task.id]);
    for (const uid of ids) await db.query('INSERT INTO task_followers (task_id, user_id) VALUES (?,?)', [task.id, uid]);
  });
  const added = ids.filter((id) => !before.includes(id));
  await notify(added, { type: 'task.updated', title: `${req.user.full_name} added you as a follower of "${task.title}"`, link: `/projects/${project.id}/tasks?task=${task.id}`, actorId: req.user.id });
  realtime.toProject(project.id, 'task:changed', { projectId: project.id, taskId: task.id });
  const followers = await loadFollowers(task.id);
  res.json({ followers, following: followers.some((f) => f.id === req.user.id) });
});

/* ---------------- personal reminders ---------------- */

router.get('/tasks/:id/reminders', async (req, res) => {
  const { task } = await loadTask(req.user, req.params.id);
  res.json({ reminders: await loadReminders(task.id, req.user.id) });
});

/** Either relative to the due date (offset_days + time, in your timezone) or at an exact moment (remind_at). */
router.post('/tasks/:id/reminders', async (req, res) => {
  const { task } = await loadTask(req.user, req.params.id);
  const data = validate(z.union([
    z.object({ offset_days: z.number().int().min(0).max(60), time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Use HH:MM') }),
    z.object({ remind_at: z.string().datetime({ offset: true }) }),
  ]), req.body);
  const count = await one('SELECT COUNT(*) AS n FROM task_reminders WHERE task_id = ? AND user_id = ? AND sent_at IS NULL', [task.id, req.user.id]);
  if (Number(count.n) >= 10) throw badRequest('You can have up to 10 reminders on a task');

  let row;
  if ('remind_at' in data) {
    const at = new Date(data.remind_at);
    if (at.getTime() < Date.now() - 60 * 1000) throw badRequest('Pick a time in the future');
    row = { offset_days: null, remind_time: null, remind_at: at };
  } else {
    if (!task.due_date) throw badRequest('Set a due date first, or pick an exact date and time');
    const at = relativeRemindAt(task.due_date, data.offset_days, data.time, req.user.timezone);
    if (at.getTime() < Date.now()) throw badRequest('That reminder time has already passed');
    row = { offset_days: data.offset_days, remind_time: data.time, remind_at: at };
  }
  await query('INSERT INTO task_reminders (id, task_id, user_id, offset_days, remind_time, remind_at) VALUES (?,?,?,?,?,?)',
    [uuid(), task.id, req.user.id, row.offset_days, row.remind_time, row.remind_at]);
  res.status(201).json({ reminders: await loadReminders(task.id, req.user.id) });
});

router.delete('/reminders/:id', async (req, res) => {
  const r = await one('SELECT task_id FROM task_reminders WHERE id = ? AND user_id = ?', [req.params.id, req.user.id]);
  if (!r) throw notFound('Reminder not found');
  await query('DELETE FROM task_reminders WHERE id = ?', [req.params.id]);
  res.json({ reminders: await loadReminders(r.task_id, req.user.id) });
});

module.exports = router;
module.exports.TASK_SELECT = TASK_SELECT;
module.exports.hydrate = hydrate;
