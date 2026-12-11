const router = require('express').Router();
const { z } = require('zod');
const { query, one, tx, pool } = require('../db/pool');
const { validate } = require('../utils/validate');
const { badRequest, forbidden, notFound } = require('../utils/errors');
const {
  isOwner, isAdmin, projectVisibility, getVisibleProject, canManageProject, assertProjectMembers, projectAudienceIds, can, assertCan, isExternal,
} = require('../middleware/access');
const { uuid } = require('../utils/ids');
const { placeholders, parseJson, today } = require('../utils/format');
const { logActivity } = require('../utils/activity');
const { notify } = require('../utils/notify');
const { moveToTrash } = require('../utils/trash');
const realtime = require('../realtime');
const { relativeRemindAt, recomputeForTask } = require('../utils/reminders');
const cf = require('../utils/customFields');
const tpl = require('../utils/templates');
const sched = require('../utils/schedule');
const { notifyMentions } = require('../utils/mentions');
const { maybeReceive, insertFiles, attachmentsFor, removeAttachments } = require('./files');

const dateField = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD').nullable().optional();
const recurrenceSchema = z.object({
  freq: z.enum(['daily', 'weekly', 'monthly']),
  interval: z.number().int().min(1).max(99).default(1),
  weekdays: z.array(z.number().int().min(0).max(6)).max(7).optional(),
  end_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
}).nullable().optional();
const customValuesSchema = z.record(z.string(), z.union([z.string().max(1000), z.number(), z.null()])).optional();
const labelSchema = z.array(z.object({ name: z.string().trim().min(1).max(40), color: z.string().max(16) })).max(20);

/** Base SELECT used everywhere tasks are listed. */
const TASK_SELECT = `
  SELECT t.id, t.project_id, t.tasklist_id, t.parent_id, t.title, t.stage_id, t.progress, t.start_date, t.due_date,
         t.labels, t.position, t.completed_at, t.created_by, t.created_at, t.updated_at, t.estimated_minutes, t.recurrence,
         (SELECT COUNT(*) FROM task_dependencies d JOIN tasks pt ON pt.id = d.predecessor_id
           WHERE d.successor_id = t.id AND pt.completed_at IS NULL) AS blocked_by,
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
  const custom = await cf.valuesFor(ids);
  return rows.map((r) => ({
    ...r,
    recurrence: parseJson(r.recurrence, null),
    recurrence_label: r.recurrence ? sched.describeRecurrence(parseJson(r.recurrence, null)) : null,
    blocked_by: Number(r.blocked_by || 0),
    custom: custom[r.id] || {},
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
  if (canManageProject(user, project) || can(user, 'tasks.edit_any')) return;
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
  assertCan(req.user, 'tasks.create');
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
    recurrence: recurrenceSchema,
    custom_fields: customValuesSchema,
    template_id: z.string().optional(),
  }), req.body);
  // A task template fills in what the form left out, and adds its subtasks.
  let template = null;
  if (data.template_id) {
    if (isExternal(req.user)) throw forbidden('Templates are only available to your team');
    if (data.parent_id) throw badRequest('Templates make top-level tasks, not subtasks');
    template = await tpl.loadTemplate(data.template_id, project.company_id, 'task');
    if (!template) throw badRequest('Template not found');
    const t = template.data;
    if (data.description === undefined || data.description === null || data.description === '') data.description = t.description || null;
    if (!data.labels?.length) data.labels = t.labels || [];
    if (data.estimated_minutes === undefined) data.estimated_minutes = t.estimated_minutes || 0;
    const byName = tpl.valuesById(t.custom, await cf.projectFields(project.id));
    if (Object.keys(byName).length) data.custom_fields = { ...byName, ...(data.custom_fields || {}) };
  }
  if (data.start_date && data.due_date && data.start_date > data.due_date) throw badRequest('Due date must be after start date');
  if (data.recurrence && !data.due_date) throw badRequest('A repeating task needs a due date');
  if (data.recurrence && data.parent_id) throw badRequest('Subtasks cannot repeat on their own; make the parent task repeat');
  const fields = data.custom_fields ? await cf.projectFields(project.id) : [];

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
      `INSERT INTO tasks (id, project_id, tasklist_id, parent_id, title, description, stage_id, progress, start_date, due_date, labels, estimated_minutes, position, completed_at, created_by, recurrence)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [id, project.id, list.id, data.parent_id || null, data.title, data.description || null, stage?.id || null, progress,
        data.start_date || null, data.due_date || null, JSON.stringify(data.labels || []), data.estimated_minutes || 0, pos,
        progress === 100 ? new Date() : null, req.user.id, data.recurrence ? JSON.stringify(data.recurrence) : null],
    );
    for (const uid of assignees) await db.query('INSERT INTO task_assignees (task_id, user_id) VALUES (?,?)', [id, uid]);
    await db.query('INSERT IGNORE INTO task_followers (task_id, user_id) VALUES (?,?)', [id, req.user.id]);
    if (data.custom_fields) await cf.saveValues(db, id, fields, data.custom_fields);
    if (template) await tpl.applyTaskSubtasks(db, { task: { id, project_id: project.id, tasklist_id: list.id }, data: template.data, userId: req.user.id });
  });
  await logActivity({ companyId: project.company_id, projectId: project.id, userId: req.user.id, entityType: 'task', entityId: id, action: data.parent_id ? 'subtask.created' : 'task.created', summary: `${data.parent_id ? 'Added subtask' : 'Created task'} "${data.title}" in ${list.name}` });
  await notify(assignees, { type: 'task.assigned', title: `You were assigned "${data.title}" in ${project.title}`, link: `/projects/${project.id}/tasks?task=${id}`, actorId: req.user.id });
  const [task] = await hydrate(await query(`${TASK_SELECT} WHERE t.id = ?`, [id]));
  realtime.toProject(project.id, 'task:changed', { projectId: project.id, taskId: id });
  res.status(201).json({ task });
});

router.get('/tasks/:id', async (req, res) => {
  const { task, project } = await loadTask(req.user, req.params.id);
  const [[full], subtasks, comments, time, activity, followers, reminders, predecessors, successors, customFields] = await Promise.all([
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
    query(
      `SELECT t.id, t.title, t.start_date, t.due_date, (t.completed_at IS NOT NULL) AS completed, d.lag_days
         FROM task_dependencies d JOIN tasks t ON t.id = d.predecessor_id WHERE d.successor_id = ? ORDER BY t.due_date, t.title`,
      [task.id],
    ),
    query(
      `SELECT t.id, t.title, t.start_date, t.due_date, (t.completed_at IS NOT NULL) AS completed, d.lag_days
         FROM task_dependencies d JOIN tasks t ON t.id = d.successor_id WHERE d.predecessor_id = ? ORDER BY t.start_date, t.title`,
      [task.id],
    ),
    cf.projectFields(project.id),
  ]);
  const depOut = (rows) => rows.map((r) => ({ ...r, completed: !!r.completed }));
  const attachments = await attachmentsFor('task_comment_id', comments.map((c) => c.id));
  for (const c of comments) c.attachments = attachments[c.id] || [];
  const creator = task.created_by ? await one('SELECT id, full_name FROM users WHERE id = ?', [task.created_by]) : null;
  const assigneeIds = full.assignees.map((a) => a.id);
  let canEdit = true;
  try { assertCanEditTask(req.user, project, task, assigneeIds); } catch { canEdit = false; }
  res.json({
    task: { ...full, description: task.description, creator, logged_minutes: Number(time.minutes), can_edit: canEdit, can_manage: canManageProject(req.user, project),
      followers, following: followers.some((f) => f.id === req.user.id), reminders,
      predecessors: depOut(predecessors), successors: depOut(successors), custom_fields: customFields },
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
    recurrence: recurrenceSchema,
    custom_fields: customValuesSchema,
  }), req.body);

  const isManager = canManageProject(req.user, project);
  if (data.assignee_ids && !isManager && !can(req.user, 'tasks.edit_any') && task.created_by !== req.user.id) throw forbidden('Only the project manager can reassign this task');

  const stages = await query('SELECT * FROM stages WHERE project_id = ? ORDER BY position', [project.id]);
  const doneStage = stages.find((s) => s.is_done);
  const firstOpen = stages.find((s) => !s.is_done);
  const set = {};
  for (const k of ['title', 'description', 'start_date', 'due_date', 'position', 'estimated_minutes']) if (data[k] !== undefined) set[k] = data[k];
  if (data.labels) set.labels = JSON.stringify(data.labels);
  const start = set.start_date !== undefined ? set.start_date : task.start_date;
  const due = set.due_date !== undefined ? set.due_date : task.due_date;
  if (start && due && start > due) throw badRequest('Due date must be after start date');
  if (data.recurrence !== undefined) {
    if (data.recurrence && task.parent_id) throw badRequest('Subtasks cannot repeat on their own; make the parent task repeat');
    if (data.recurrence && !due) throw badRequest('A repeating task needs a due date');
    set.recurrence = data.recurrence ? JSON.stringify(data.recurrence) : null;
  }
  const fields = data.custom_fields ? await cf.projectFields(project.id) : [];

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
    if (data.custom_fields) await cf.saveValues(db, task.id, fields, data.custom_fields);
  });
  const datesChanged = (set.start_date !== undefined && set.start_date !== task.start_date) || (set.due_date !== undefined && set.due_date !== task.due_date);
  const shifted = datesChanged ? await sched.cascadeDependents(pool, project.id, task.id) : [];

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
  if (set.recurrence !== undefined && set.recurrence !== task.recurrence) {
    await logActivity({ ...base, action: 'task.recurrence', summary: set.recurrence ? `Set "${set.title || task.title}" to repeat ${sched.describeRecurrence(data.recurrence).toLowerCase()}` : `Stopped "${set.title || task.title}" repeating` });
  }
  if (data.custom_fields) await logActivity({ ...base, action: 'task.fields', summary: `Updated custom fields on "${set.title || task.title}"` });
  for (const m of shifted) {
    await recomputeForTask(m.id, m.due_date);
    await logActivity({ ...base, entityId: m.id, action: 'task.rescheduled', summary: `Moved "${m.title}" ${m.shift} day${m.shift === 1 ? '' : 's'} later because "${set.title || task.title}" now ends later` });
  }
  let nextOccurrence = null;
  if (set.completed_at) {
    nextOccurrence = await spawnNextOccurrence(task.id, req.user);
    await notifyUnblocked(task, project, req.user);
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
  res.json({ task: updated, shifted, next_occurrence: nextOccurrence });
});

router.delete('/tasks/:id', async (req, res) => {
  const { task, project } = await loadTask(req.user, req.params.id);
  if (!canManageProject(req.user, project) && task.created_by !== req.user.id) throw forbidden('Only the project manager or the task creator can delete this task');
  const trashId = await moveToTrash({ table: 'tasks', ids: [task.id], type: 'task', title: task.title, companyId: project.company_id, projectId: project.id, userId: req.user.id });
  await logActivity({ companyId: project.company_id, projectId: project.id, userId: req.user.id, entityType: 'task', entityId: task.id, action: 'task.deleted', summary: `Deleted "${task.title}"` });
  realtime.toProject(project.id, 'task:changed', { projectId: project.id, taskId: task.id });
  res.json({ ok: true, trash_id: trashId });
});

router.post('/tasks/:id/comments', async (req, res) => {
  assertCan(req.user, 'comments.post');
  const { task, project, assigneeIds } = await loadTask(req.user, req.params.id);
  const files = await maybeReceive(req, res);
  const { body } = validate(z.object({ body: z.string().trim().max(10000).default('') }), req.body || {});
  if (!body && !files.length) throw badRequest('Write a comment or attach a file');
  const id = uuid();
  await query('INSERT INTO task_comments (id, task_id, user_id, body) VALUES (?,?,?,?)', [id, task.id, req.user.id, body]);
  if (files.length) await insertFiles(files, { company_id: project.company_id, project_id: project.id, task_comment_id: id, uploaded_by: req.user.id });
  await logActivity({ companyId: project.company_id, projectId: project.id, userId: req.user.id, entityType: 'task', entityId: task.id, action: 'task.commented', summary: `Commented on "${task.title}"` });
  await follow(task.id, req.user.id);
  const link = `/projects/${project.id}/tasks?task=${task.id}`;
  const mentioned = await notifyMentions({ body, allowedIds: await projectAudienceIds(project), actor: req.user, where: `a comment on "${task.title}"`, link });
  for (const uid of mentioned) await follow(task.id, uid);
  await notify((await watcherIds(task, assigneeIds)).filter((id) => !mentioned.includes(id)), { type: 'task.comment', title: `${req.user.full_name} commented on "${task.title}"`, link: `/projects/${project.id}/tasks?task=${task.id}`, actorId: req.user.id });
  realtime.toProject(project.id, 'task:changed', { projectId: project.id, taskId: task.id });
  res.status(201).json({
    comment: { id, body, created_at: new Date().toISOString(), user_id: req.user.id, full_name: req.user.full_name, avatar_color: req.user.avatar_color,
      attachments: (await attachmentsFor('task_comment_id', [id]))[id] || [] },
  });
});

router.delete('/task-comments/:id', async (req, res) => {
  const c = await one('SELECT * FROM task_comments WHERE id = ?', [req.params.id]);
  if (!c) throw notFound('Comment not found');
  const { project } = await loadTask(req.user, c.task_id);
  if (c.user_id !== req.user.id && !canManageProject(req.user, project)) throw forbidden('Only the author or project manager can delete this comment');
  await removeAttachments('task_comment_id', [c.id]);
  await query('DELETE FROM task_comments WHERE id = ?', [c.id]);
  realtime.toProject(project.id, 'task:changed', { projectId: project.id, taskId: c.task_id });
  res.json({ ok: true });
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

/* ---------------- recurrence ---------------- */

/** First stage that isn't a "done" stage, matched by name in another project when possible. */
function openStageFor(stages, name) {
  const byName = name && stages.find((x) => x.name.toLowerCase() === name.toLowerCase() && !x.is_done);
  return byName || stages.find((x) => !x.is_done) || stages[0] || null;
}

/**
 * When a repeating task is completed, create its next occurrence (with assignees, followers, custom
 * fields, open copies of its subtasks and the same relative reminders) and move the rule onto it.
 * The conditional UPDATE makes this safe against double completion.
 */
async function spawnNextOccurrence(taskId, actor) {
  const task = await one('SELECT * FROM tasks WHERE id = ?', [taskId]);
  if (!task?.recurrence || task.parent_id) return null;
  const rule = parseJson(task.recurrence, null);
  const anchor = task.due_date || task.start_date;
  const nextDue = rule && anchor && sched.nextOccurrence(anchor, rule);
  const claimed = await query('UPDATE tasks SET recurrence = NULL WHERE id = ? AND recurrence IS NOT NULL', [task.id]);
  if (claimed.affectedRows !== 1 || !nextDue) return null;

  const shift = sched.daysBetween(anchor, nextDue);
  const move = (d) => (d ? sched.addDays(d, shift) : null);
  const stages = await query('SELECT * FROM stages WHERE project_id = ? ORDER BY position', [task.project_id]);
  const stage = openStageFor(stages);
  const subtasks = await query('SELECT * FROM tasks WHERE parent_id = ? ORDER BY position, created_at', [task.id]);
  const id = uuid();
  await tx(async (db) => {
    await db.query(
      `INSERT INTO tasks (id, project_id, tasklist_id, parent_id, title, description, stage_id, progress, start_date, due_date, labels, estimated_minutes, position, created_by, recurrence)
       VALUES (?,?,?,NULL,?,?,?,0,?,?,?,?,?,?,?)`,
      [id, task.project_id, task.tasklist_id, task.title, task.description, stage?.id || null, move(task.start_date), move(task.due_date),
        task.labels, task.estimated_minutes, task.position, task.created_by, task.recurrence],
    );
    await db.query('INSERT INTO task_assignees (task_id, user_id) SELECT ?, user_id FROM task_assignees WHERE task_id = ?', [id, task.id]);
    await db.query('INSERT INTO task_followers (task_id, user_id) SELECT ?, user_id FROM task_followers WHERE task_id = ?', [id, task.id]);
    await db.query('INSERT INTO task_field_values (task_id, field_id, value) SELECT ?, field_id, value FROM task_field_values WHERE task_id = ?', [id, task.id]);
    for (const st of subtasks) {
      const sid = uuid();
      await db.query(
        `INSERT INTO tasks (id, project_id, tasklist_id, parent_id, title, description, stage_id, progress, start_date, due_date, labels, estimated_minutes, position, created_by)
         VALUES (?,?,?,?,?,?,?,0,?,?,?,?,?,?)`,
        [sid, st.project_id, st.tasklist_id, id, st.title, st.description, stage?.id || null, move(st.start_date), move(st.due_date), st.labels, st.estimated_minutes, st.position, st.created_by],
      );
      await db.query('INSERT INTO task_assignees (task_id, user_id) SELECT ?, user_id FROM task_assignees WHERE task_id = ?', [sid, st.id]);
    }
  });
  // Same "N days before at HH:MM" reminders, for whoever had set them.
  const reminders = await query(
    `SELECT DISTINCT r.user_id, r.offset_days, r.remind_time, u.timezone FROM task_reminders r JOIN users u ON u.id = r.user_id
      WHERE r.task_id = ? AND r.offset_days IS NOT NULL`,
    [task.id],
  );
  for (const r of reminders) {
    const at = relativeRemindAt(move(task.due_date), r.offset_days, r.remind_time, r.timezone);
    if (at && at.getTime() > Date.now()) {
      await query('INSERT INTO task_reminders (id, task_id, user_id, offset_days, remind_time, remind_at) VALUES (?,?,?,?,?,?)', [uuid(), id, r.user_id, r.offset_days, r.remind_time, at]);
    }
  }
  const project = await one('SELECT id, company_id, title FROM projects WHERE id = ?', [task.project_id]);
  await logActivity({ companyId: project.company_id, projectId: project.id, userId: actor.id, entityType: 'task', entityId: id, action: 'task.recurred', summary: `Created the next "${task.title}" (due ${move(task.due_date)})` });
  const assignees = (await query('SELECT user_id FROM task_assignees WHERE task_id = ?', [id])).map((r) => r.user_id);
  await notify(assignees, { type: 'task.assigned', title: `Next "${task.title}" is due ${move(task.due_date)} in ${project.title}`, link: `/projects/${project.id}/tasks?task=${id}`, actorId: actor.id });
  return { id, due_date: move(task.due_date) };
}

/** Tell the people on successor tasks when their last open predecessor is done. */
async function notifyUnblocked(task, project, actor) {
  const ready = await query(
    `SELECT t.id, t.title, t.created_by FROM task_dependencies d JOIN tasks t ON t.id = d.successor_id
      WHERE d.predecessor_id = ? AND t.completed_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM task_dependencies d2 JOIN tasks p2 ON p2.id = d2.predecessor_id
                         WHERE d2.successor_id = t.id AND p2.completed_at IS NULL)`,
    [task.id],
  );
  for (const t of ready) {
    const assignees = (await query('SELECT user_id FROM task_assignees WHERE task_id = ?', [t.id])).map((r) => r.user_id);
    await notify(assignees.length ? assignees : [t.created_by], {
      type: 'task.unblocked', title: `"${t.title}" is ready to start: "${task.title}" was completed`,
      link: `/projects/${project.id}/tasks?task=${t.id}`, actorId: actor.id,
    });
  }
}

/* ---------------- dependencies ---------------- */

async function projectDeps(projectId) {
  return query(
    `SELECT d.predecessor_id, d.successor_id, d.lag_days FROM task_dependencies d JOIN tasks t ON t.id = d.successor_id WHERE t.project_id = ?`,
    [projectId],
  );
}

/** Link two tasks: { predecessor_id } makes this task wait for that one; { successor_id } the reverse. */
router.post('/tasks/:id/dependencies', async (req, res) => {
  const { task, project } = await loadTask(req.user, req.params.id);
  const data = validate(z.object({
    predecessor_id: z.string().optional(),
    successor_id: z.string().optional(),
    lag_days: z.number().int().min(-365).max(365).default(0),
  }).refine((d) => !!d.predecessor_id !== !!d.successor_id, 'Give either predecessor_id or successor_id'), req.body);
  const otherId = data.predecessor_id || data.successor_id;
  const other = await one('SELECT * FROM tasks WHERE id = ? AND project_id = ?', [otherId, project.id]);
  if (!other) throw badRequest('Both tasks must be in the same project');
  const [predId, succId] = data.predecessor_id ? [other.id, task.id] : [task.id, other.id];
  const successor = succId === task.id ? task : other;
  const succAssignees = (await query('SELECT user_id FROM task_assignees WHERE task_id = ?', [successor.id])).map((r) => r.user_id);
  assertCanEditTask(req.user, project, successor, succAssignees);
  if (task.parent_id === other.id || other.parent_id === task.id) throw badRequest('A task and its own subtask cannot depend on each other');
  const deps = (await projectDeps(project.id)).filter((d) => !(d.predecessor_id === predId && d.successor_id === succId));
  if (sched.wouldCycle(deps, predId, succId)) throw badRequest('That link would create a loop: these tasks already depend on each other');
  await query(
    `INSERT INTO task_dependencies (predecessor_id, successor_id, lag_days, created_by) VALUES (?,?,?,?)
     ON DUPLICATE KEY UPDATE lag_days = VALUES(lag_days)`,
    [predId, succId, data.lag_days, req.user.id],
  );
  const shifted = await sched.cascadeDependents(pool, project.id, predId);
  for (const m of shifted) await recomputeForTask(m.id, m.due_date);
  const predTitle = predId === task.id ? task.title : other.title;
  const succTitle = succId === task.id ? task.title : other.title;
  await logActivity({ companyId: project.company_id, projectId: project.id, userId: req.user.id, entityType: 'task', entityId: succId, action: 'task.dependency', summary: `"${succTitle}" now waits for "${predTitle}"${shifted.length ? ` (moved ${shifted.length} task${shifted.length > 1 ? 's' : ''} later)` : ''}` });
  realtime.toProject(project.id, 'task:changed', { projectId: project.id, taskId: succId });
  res.status(201).json({ ok: true, shifted });
});

router.delete('/tasks/:id/dependencies/:predecessorId', async (req, res) => {
  const { task, project, assigneeIds } = await loadTask(req.user, req.params.id);
  assertCanEditTask(req.user, project, task, assigneeIds);
  const r = await query('DELETE FROM task_dependencies WHERE successor_id = ? AND predecessor_id = ?', [task.id, req.params.predecessorId]);
  if (!r.affectedRows) throw notFound('Link not found');
  await logActivity({ companyId: project.company_id, projectId: project.id, userId: req.user.id, entityType: 'task', entityId: task.id, action: 'task.dependency_removed', summary: `Removed a dependency from "${task.title}"` });
  realtime.toProject(project.id, 'task:changed', { projectId: project.id, taskId: task.id });
  res.json({ ok: true });
});

/* ---------------- copy and move between projects ---------------- */

const transferSchema = z.object({
  task_ids: z.array(z.string()).min(1).max(200),
  project_id: z.string(),
  tasklist_id: z.string().optional(),
  include_subtasks: z.boolean().default(true),
  keep_assignees: z.boolean().default(true),
  keep_dates: z.boolean().default(true),
});

async function transferTarget(user, data) {
  const target = await getVisibleProject(user, data.project_id);
  if (target.archived_at) throw badRequest('That project is archived');
  const list = data.tasklist_id
    ? await one('SELECT * FROM tasklists WHERE id = ? AND project_id = ?', [data.tasklist_id, target.id])
    : await one('SELECT * FROM tasklists WHERE project_id = ? ORDER BY position LIMIT 1', [target.id]);
  if (!list) throw badRequest('Choose a tasklist in the target project');
  const [stages, members, fields] = await Promise.all([
    query('SELECT * FROM stages WHERE project_id = ? ORDER BY position', [target.id]),
    query('SELECT user_id FROM project_members WHERE project_id = ?', [target.id]).then((r) => new Set(r.map((x) => x.user_id))),
    cf.projectFields(target.id),
  ]);
  return { target, list, stages, members, fields };
}

/** Stage in the target project: same name if it exists, else done/open by the task's state. */
function mapStage(stages, srcStageName, completed) {
  const same = srcStageName && stages.find((x) => x.name.toLowerCase() === srcStageName.toLowerCase());
  if (same) return same;
  return completed ? (stages.find((x) => x.is_done) || stages[0] || null) : openStageFor(stages);
}

router.post('/tasks/copy', async (req, res) => {
  assertCan(req.user, 'tasks.create');
  const data = validate(transferSchema, req.body);
  const { target, list, stages, members, fields } = await transferTarget(req.user, data);
  const idMap = new Map();
  let pos = (await one('SELECT COALESCE(MAX(position), -1) + 1 AS p FROM tasks WHERE tasklist_id = ?', [list.id])).p;
  const sources = [];
  for (const taskId of [...new Set(data.task_ids)]) sources.push(await loadTask(req.user, taskId));

  await tx(async (db) => {
    const copyOne = async (src, srcProject, parentId, srcFields) => {
      const id = uuid();
      idMap.set(src.id, id);
      const srcStage = src.stage_id ? await db.one('SELECT name FROM stages WHERE id = ?', [src.stage_id]) : null;
      const stage = mapStage(stages, srcStage?.name, false);
      await db.query(
        `INSERT INTO tasks (id, project_id, tasklist_id, parent_id, title, description, stage_id, progress, start_date, due_date, labels, estimated_minutes, position, created_by, recurrence)
         VALUES (?,?,?,?,?,?,?,0,?,?,?,?,?,?,?)`,
        [id, target.id, list.id, parentId, src.title, src.description, stage?.id || null,
          data.keep_dates ? src.start_date : null, data.keep_dates ? src.due_date : null, src.labels, src.estimated_minutes,
          parentId ? src.position : pos++, req.user.id, parentId || !data.keep_dates ? null : src.recurrence],
      );
      if (data.keep_assignees) {
        const rows = await db.query('SELECT user_id FROM task_assignees WHERE task_id = ?', [src.id]);
        for (const a of rows) if (members.has(a.user_id)) await db.query('INSERT INTO task_assignees (task_id, user_id) VALUES (?,?)', [id, a.user_id]);
      }
      const values = (await cf.valuesFor([src.id]))[src.id];
      await cf.saveValues(db, id, fields, cf.mapValues(values, srcFields, fields));
      if (!parentId) await db.query('INSERT IGNORE INTO task_followers (task_id, user_id) VALUES (?,?)', [id, req.user.id]);
      return id;
    };
    for (const { task, project } of sources) {
      const srcFields = await cf.projectFields(project.id);
      const newId = await copyOne(task, project, null, srcFields);
      if (data.include_subtasks && !task.parent_id) {
        const subs = await db.query('SELECT * FROM tasks WHERE parent_id = ? ORDER BY position, created_at', [task.id]);
        for (const st of subs) await copyOne(st, project, newId, srcFields);
      }
    }
    // Keep links between tasks that were copied together.
    const ids = [...idMap.keys()];
    if (ids.length > 1) {
      const links = await db.query(`SELECT * FROM task_dependencies WHERE predecessor_id IN (${placeholders(ids)}) AND successor_id IN (${placeholders(ids)})`, [...ids, ...ids]);
      for (const l of links) await db.query('INSERT IGNORE INTO task_dependencies (predecessor_id, successor_id, lag_days, created_by) VALUES (?,?,?,?)', [idMap.get(l.predecessor_id), idMap.get(l.successor_id), l.lag_days, req.user.id]);
    }
  });
  const n = sources.length;
  await logActivity({ companyId: target.company_id, projectId: target.id, userId: req.user.id, entityType: 'tasklist', entityId: list.id, action: 'task.copied', summary: n === 1 ? `Copied "${sources[0].task.title}" into ${list.name}` : `Copied ${n} tasks into ${list.name}` });
  realtime.toProject(target.id, 'task:changed', { projectId: target.id });
  res.status(201).json({ copied: n, task_ids: sources.map((x) => idMap.get(x.task.id)), project_id: target.id });
});

router.post('/tasks/move', async (req, res) => {
  assertCan(req.user, 'tasks.create');
  const data = validate(transferSchema.omit({ include_subtasks: true, keep_dates: true }), req.body);
  const { target, list, stages, members, fields } = await transferTarget(req.user, data);
  const sources = [];
  for (const taskId of [...new Set(data.task_ids)]) {
    const s = await loadTask(req.user, taskId);
    if (s.task.parent_id) throw badRequest(`"${s.task.title}" is a subtask; move its parent task instead`);
    if (!canManageProject(req.user, s.project) && s.task.created_by !== req.user.id) throw forbidden(`Only the project manager or the creator can move "${s.task.title}"`);
    sources.push(s);
  }
  const movingIds = new Set();
  for (const { task } of sources) {
    movingIds.add(task.id);
    for (const r of await query('SELECT id FROM tasks WHERE parent_id = ?', [task.id])) movingIds.add(r.id);
  }
  const all = [...movingIds];
  let pos = (await one('SELECT COALESCE(MAX(position), -1) + 1 AS p FROM tasks WHERE tasklist_id = ?', [list.id])).p;

  await tx(async (db) => {
    for (const { task, project } of sources) {
      const crossProject = project.id !== target.id;
      const family = await db.query(`SELECT t.id, t.parent_id, t.completed_at, s.name AS stage_name FROM tasks t LEFT JOIN stages s ON s.id = t.stage_id WHERE t.id = ? OR t.parent_id = ?`, [task.id, task.id]);
      const srcFields = crossProject ? await cf.projectFields(project.id) : fields;
      for (const t of family) {
        const stage = crossProject ? mapStage(stages, t.stage_name, !!t.completed_at) : null;
        await db.query(
          `UPDATE tasks SET project_id = ?, tasklist_id = ?${crossProject ? ', stage_id = ?' : ''}${t.parent_id ? '' : ', position = ?'} WHERE id = ?`,
          [target.id, list.id, ...(crossProject ? [stage?.id || null] : []), ...(t.parent_id ? [] : [pos++]), t.id],
        );
        if (!crossProject) continue;
        // People who aren't in the target project lose their place on the task.
        const ids = [...members];
        const notIn = ids.length ? `AND user_id NOT IN (${placeholders(ids)})` : '';
        await db.query(`DELETE FROM task_assignees WHERE task_id = ? ${notIn}`, [t.id, ...ids]);
        await db.query(`DELETE FROM task_followers WHERE task_id = ? ${notIn}`, [t.id, ...ids]);
        await db.query(`DELETE FROM task_reminders WHERE task_id = ? ${notIn}`, [t.id, ...ids]);
        const values = (await cf.valuesFor([t.id]))[t.id];
        await db.query('DELETE FROM task_field_values WHERE task_id = ?', [t.id]);
        await cf.saveValues(db, t.id, fields, cf.mapValues(values, srcFields, fields));
        await db.query('UPDATE time_logs SET project_id = ? WHERE task_id = ?', [target.id, t.id]);
        await db.query('DELETE FROM gantt_baseline_tasks WHERE task_id = ?', [t.id]);
      }
      if (crossProject) {
        // Links can't cross projects: drop those to tasks that stay behind.
        await db.query(
          `DELETE FROM task_dependencies WHERE (predecessor_id IN (${placeholders(all)}) AND successor_id NOT IN (${placeholders(all)}))
              OR (successor_id IN (${placeholders(all)}) AND predecessor_id NOT IN (${placeholders(all)}))`,
          [...all, ...all, ...all, ...all],
        );
      }
    }
  });
  for (const { task, project } of sources) {
    const cross = project.id !== target.id;
    await logActivity({ companyId: project.company_id, projectId: project.id, userId: req.user.id, entityType: 'task', entityId: task.id, action: 'task.moved', summary: cross ? `Moved "${task.title}" to ${target.title}` : `Moved "${task.title}" to ${list.name}` });
    if (cross) await logActivity({ companyId: target.company_id, projectId: target.id, userId: req.user.id, entityType: 'task', entityId: task.id, action: 'task.moved_in', summary: `Moved "${task.title}" here from ${project.title}` });
    realtime.toProject(project.id, 'task:changed', { projectId: project.id, taskId: task.id });
  }
  realtime.toProject(target.id, 'task:changed', { projectId: target.id });
  res.json({ moved: sources.length, project_id: target.id });
});

module.exports = router;
module.exports.TASK_SELECT = TASK_SELECT;
module.exports.hydrate = hydrate;
