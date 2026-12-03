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
  });
  await logActivity({ companyId: project.company_id, projectId: project.id, userId: req.user.id, entityType: 'task', entityId: id, action: data.parent_id ? 'subtask.created' : 'task.created', summary: `${data.parent_id ? 'Added subtask' : 'Created task'} "${data.title}" in ${list.name}` });
  await notify(assignees, { type: 'task.assigned', title: `You were assigned "${data.title}" in ${project.title}`, link: `/projects/${project.id}/tasks?task=${id}`, actorId: req.user.id });
  const [task] = await hydrate(await query(`${TASK_SELECT} WHERE t.id = ?`, [id]));
  realtime.toProject(project.id, 'task:changed', { projectId: project.id, taskId: id });
  res.status(201).json({ task });
});

router.get('/tasks/:id', async (req, res) => {
  const { task, project } = await loadTask(req.user, req.params.id);
  const [[full], subtasks, comments, time, activity] = await Promise.all([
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
  ]);
  const creator = task.created_by ? await one('SELECT id, full_name FROM users WHERE id = ?', [task.created_by]) : null;
  const assigneeIds = full.assignees.map((a) => a.id);
  let canEdit = true;
  try { assertCanEditTask(req.user, project, task, assigneeIds); } catch { canEdit = false; }
  res.json({
    task: { ...full, description: task.description, creator, logged_minutes: Number(time.minutes), can_edit: canEdit, can_manage: canManageProject(req.user, project) },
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
  await notify([...assigneeIds, task.created_by], { type: 'task.comment', title: `${req.user.full_name} commented on "${task.title}"`, link: `/projects/${project.id}/tasks?task=${task.id}`, actorId: req.user.id });
  realtime.toProject(project.id, 'task:changed', { projectId: project.id, taskId: task.id });
  res.status(201).json({
    comment: { id, body, created_at: new Date().toISOString(), user_id: req.user.id, full_name: req.user.full_name, avatar_color: req.user.avatar_color },
  });
});

module.exports = router;
module.exports.TASK_SELECT = TASK_SELECT;
module.exports.hydrate = hydrate;
