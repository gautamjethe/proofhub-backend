/**
 * Project and task templates.
 *
 * A project template is a JSON outline of a project: its stages, custom fields, tasklists with their tasks
 * and subtasks, dependencies, milestones and (optionally) its team. Dates are stored as day offsets from the
 * project's start (or its earliest date), so a new project can start on any day.
 * A task template is one task with its subtasks.
 */
const { query, one } = require('../db/pool');
const { uuid } = require('./ids');
const { parseJson } = require('./format');
const cf = require('./customFields');
const sched = require('./schedule');
const { badRequest } = require('./errors');

const MAX_TASKS = 3000;

const offset = (anchor, date) => (anchor && date ? sched.daysBetween(anchor, date) : null);
const dateAt = (anchor, off) => (anchor && off !== null && off !== undefined ? sched.addDays(anchor, off) : null);

/** Recurrence without its absolute end date, which wouldn't make sense in a new project. */
function portableRule(raw) {
  const rule = parseJson(raw, null);
  if (!rule) return null;
  const rest = { ...rule };
  delete rest.end_date;
  return rest;
}

/** Custom field values of a task keyed by field name. */
function valuesByName(values, fields) {
  const out = {};
  for (const [fieldId, v] of Object.entries(values || {})) {
    const f = fields.find((x) => x.id === fieldId);
    if (f) out[f.name] = v;
  }
  return out;
}

/** Map { fieldName: value } onto a project's fields; values that no longer fit are dropped. */
function valuesById(byName, fields) {
  const out = {};
  for (const [name, v] of Object.entries(byName || {})) {
    const f = fields.find((x) => x.name.toLowerCase() === name.toLowerCase());
    if (!f) continue;
    try { const n = cf.normalise(f, v); if (n !== null) out[f.id] = n; } catch { /* skip */ }
  }
  return out;
}

/* ---------------------------------- project templates ---------------------------------- */

/** Build the template outline of a project. */
async function captureProject(project, { includeTeam }) {
  const [stages, lists, tasks, fields, milestones, members] = await Promise.all([
    query('SELECT * FROM stages WHERE project_id = ? ORDER BY position', [project.id]),
    query('SELECT * FROM tasklists WHERE project_id = ? ORDER BY position, created_at', [project.id]),
    query('SELECT * FROM tasks WHERE project_id = ? ORDER BY position, created_at', [project.id]),
    cf.projectFields(project.id),
    query('SELECT * FROM milestones WHERE project_id = ? ORDER BY due_date', [project.id]),
    query('SELECT user_id FROM project_members WHERE project_id = ?', [project.id]),
  ]);
  if (tasks.length > MAX_TASKS) throw badRequest(`A template can hold up to ${MAX_TASKS} tasks`);
  const ids = tasks.map((t) => t.id);
  const [assignees, values, deps] = await Promise.all([
    ids.length ? query('SELECT task_id, user_id FROM task_assignees WHERE task_id IN (?)', [ids]) : [],
    cf.valuesFor(ids),
    ids.length ? query('SELECT * FROM task_dependencies WHERE predecessor_id IN (?) AND successor_id IN (?)', [ids, ids]) : [],
  ]);

  // Anchor: the project's start, else its earliest date.
  const dates = [...tasks.flatMap((t) => [t.start_date, t.due_date]), ...milestones.map((m) => m.due_date)].filter(Boolean).sort();
  const anchor = project.start_date || dates[0] || null;
  const stageName = new Map(stages.map((s) => [s.id, s.name]));
  const keyOf = new Map(tasks.map((t, i) => [t.id, `t${i + 1}`]));
  const assigneesOf = new Map();
  for (const a of assignees) (assigneesOf.get(a.task_id) || assigneesOf.set(a.task_id, []).get(a.task_id)).push(a.user_id);

  const outline = (t) => ({
    key: keyOf.get(t.id),
    title: t.title,
    description: t.description || null,
    labels: parseJson(t.labels, []),
    estimated_minutes: t.estimated_minutes || 0,
    start: offset(anchor, t.start_date),
    due: offset(anchor, t.due_date),
    stage: stageName.get(t.stage_id) || null,
    assignee_ids: includeTeam ? assigneesOf.get(t.id) || [] : [],
    recurrence: t.parent_id ? null : portableRule(t.recurrence),
    custom: valuesByName(values[t.id], fields),
  });
  const subsOf = new Map();
  for (const t of tasks) if (t.parent_id) (subsOf.get(t.parent_id) || subsOf.set(t.parent_id, []).get(t.parent_id)).push(t);

  const data = {
    version: 1,
    project: {
      description: project.description || null,
      category: project.category,
      estimated_minutes: project.estimated_minutes || 0,
      duration_days: project.start_date && project.end_date ? sched.daysBetween(project.start_date, project.end_date) : null,
    },
    stages: stages.map((s) => ({ name: s.name, color: s.color, is_done: !!s.is_done })),
    custom_fields: fields.map((f) => ({ name: f.name, type: f.type, options: f.options })),
    tasklists: lists.map((l) => ({
      name: l.name,
      tasks: tasks.filter((t) => t.tasklist_id === l.id && !t.parent_id).map((t) => ({ ...outline(t), subtasks: (subsOf.get(t.id) || []).map(outline) })),
    })),
    dependencies: deps.map((d) => ({ from: keyOf.get(d.predecessor_id), to: keyOf.get(d.successor_id), lag_days: d.lag_days })),
    milestones: milestones.map((m) => ({ title: m.title, description: m.description || null, due: offset(anchor, m.due_date) })),
    team: includeTeam ? { member_ids: members.map((m) => m.user_id), manager_id: project.manager_id || null } : null,
  };
  return { data, count: tasks.filter((t) => !t.parent_id).length };
}

/** Short description shown in the template picker. */
function summarize(kind, data) {
  if (kind === 'task') return { title: data.title, subtasks: (data.subtasks || []).map((s) => s.title) };
  const tasks = (data.tasklists || []).reduce((n, l) => n + l.tasks.length, 0);
  return {
    stages: (data.stages || []).map((s) => s.name),
    tasklists: (data.tasklists || []).map((l) => ({ name: l.name, tasks: l.tasks.length })),
    tasks,
    custom_fields: (data.custom_fields || []).map((f) => f.name),
    milestones: (data.milestones || []).length,
    has_dates: (data.tasklists || []).some((l) => l.tasks.some((t) => t.start !== null || t.due !== null)) || (data.milestones || []).length > 0,
    duration_days: data.project?.duration_days ?? null,
    category: data.project?.category || null,
    description: data.project?.description || null,
    estimated_minutes: data.project?.estimated_minutes || 0,
    team: data.team ? { member_ids: data.team.member_ids, manager_id: data.team.manager_id } : null,
  };
}

/**
 * Fill a new, empty project (inside a transaction) from a template outline.
 * `anchor` is the new start date; `memberIds` the final team (assignees outside it are dropped).
 */
async function applyProject(db, { projectId, data, anchor, memberIds, userId }) {
  const members = new Set(memberIds);
  const stages = [];
  const srcStages = data.stages?.length ? data.stages : null;
  for (const [i, s] of (srcStages || []).entries()) {
    const row = { id: uuid(), name: s.name, is_done: s.is_done ? 1 : 0 };
    await db.query('INSERT INTO stages (id, project_id, name, color, position, is_done) VALUES (?,?,?,?,?,?)', [row.id, projectId, s.name.slice(0, 60), s.color || '#64748b', i, row.is_done]);
    stages.push(row);
  }
  const openStage = stages.find((s) => !s.is_done) || stages[0] || null;
  const stageFor = (name) => {
    const s = name && stages.find((x) => x.name.toLowerCase() === name.toLowerCase());
    return s && !s.is_done ? s : openStage; // new projects start with everything open
  };

  const fields = [];
  for (const [i, f] of (data.custom_fields || []).entries()) {
    const id = uuid();
    await db.query('INSERT INTO custom_fields (id, project_id, name, type, options, position) VALUES (?,?,?,?,?,?)',
      [id, projectId, f.name.slice(0, 80), f.type, f.type === 'dropdown' ? JSON.stringify(f.options || []) : null, i]);
    fields.push({ id, name: f.name, type: f.type, options: f.options || [] });
  }

  const idOf = new Map();
  const insertTask = async (t, listId, parentId, position) => {
    const id = uuid();
    if (t.key) idOf.set(t.key, id);
    const start = dateAt(anchor, t.start);
    const due = dateAt(anchor, t.due);
    const rule = !parentId && due && t.recurrence ? JSON.stringify(t.recurrence) : null;
    await db.query(
      `INSERT INTO tasks (id, project_id, tasklist_id, parent_id, title, description, stage_id, progress, start_date, due_date, labels, estimated_minutes, position, created_by, recurrence)
       VALUES (?,?,?,?,?,?,?,0,?,?,?,?,?,?,?)`,
      [id, projectId, listId, parentId, String(t.title).slice(0, 300), t.description || null, stageFor(t.stage)?.id || null,
        start && due && start > due ? due : start, due, JSON.stringify(t.labels || []), t.estimated_minutes || 0, position, userId, rule],
    );
    for (const uid of t.assignee_ids || []) if (members.has(uid)) await db.query('INSERT IGNORE INTO task_assignees (task_id, user_id) VALUES (?,?)', [id, uid]);
    const values = valuesById(t.custom, fields);
    for (const [fieldId, v] of Object.entries(values)) await db.query('INSERT INTO task_field_values (task_id, field_id, value) VALUES (?,?,?)', [id, fieldId, v]);
    return id;
  };

  const lists = data.tasklists?.length ? data.tasklists : [{ name: 'To-Do', tasks: [] }];
  let count = 0;
  for (const [i, l] of lists.entries()) {
    const listId = uuid();
    await db.query('INSERT INTO tasklists (id, project_id, name, position, created_by) VALUES (?,?,?,?,?)', [listId, projectId, String(l.name).slice(0, 160), i, userId]);
    for (const [p, t] of (l.tasks || []).entries()) {
      if (++count > MAX_TASKS) break;
      const id = await insertTask(t, listId, null, p);
      for (const [sp, st] of (t.subtasks || []).entries()) { count++; await insertTask(st, listId, id, sp); }
    }
  }
  for (const d of data.dependencies || []) {
    const a = idOf.get(d.from); const b = idOf.get(d.to);
    if (a && b && a !== b) await db.query('INSERT IGNORE INTO task_dependencies (predecessor_id, successor_id, lag_days, created_by) VALUES (?,?,?,?)', [a, b, d.lag_days || 0, userId]);
  }
  for (const m of data.milestones || []) {
    const due = dateAt(anchor, m.due);
    if (due) await db.query('INSERT INTO milestones (id, project_id, title, description, due_date, created_by) VALUES (?,?,?,?,?,?)', [uuid(), projectId, String(m.title).slice(0, 200), m.description || null, due, userId]);
  }
  return { stages: stages.length, tasks: count };
}

/* ----------------------------------- task templates ----------------------------------- */

async function captureTask(task) {
  const fields = await cf.projectFields(task.project_id);
  const subs = await query('SELECT * FROM tasks WHERE parent_id = ? ORDER BY position, created_at', [task.id]);
  const values = await cf.valuesFor([task.id, ...subs.map((s) => s.id)]);
  const data = {
    version: 1,
    title: task.title,
    description: task.description || null,
    labels: parseJson(task.labels, []),
    estimated_minutes: task.estimated_minutes || 0,
    duration_days: task.start_date && task.due_date ? sched.daysBetween(task.start_date, task.due_date) : null,
    recurrence: portableRule(task.recurrence),
    custom: valuesByName(values[task.id], fields),
    subtasks: subs.map((s) => ({ title: s.title, description: s.description || null, estimated_minutes: s.estimated_minutes || 0, labels: parseJson(s.labels, []) })),
  };
  return { data, count: subs.length };
}

/** Add a task template's subtasks under a freshly created task (inside a transaction). */
async function applyTaskSubtasks(db, { task, data, userId }) {
  const stage = await db.one('SELECT id FROM stages WHERE project_id = ? AND is_done = 0 ORDER BY position LIMIT 1', [task.project_id]);
  for (const [i, s] of (data.subtasks || []).slice(0, 200).entries()) {
    await db.query(
      `INSERT INTO tasks (id, project_id, tasklist_id, parent_id, title, description, stage_id, labels, estimated_minutes, position, created_by)
       VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
      [uuid(), task.project_id, task.tasklist_id, task.id, String(s.title).slice(0, 300), s.description || null, stage?.id || null,
        JSON.stringify(s.labels || []), s.estimated_minutes || 0, i, userId],
    );
  }
}

async function loadTemplate(id, companyId, kind) {
  const t = await one('SELECT * FROM templates WHERE id = ? AND company_id = ? AND kind = ?', [id, companyId, kind]);
  return t ? { ...t, data: parseJson(t.data, {}) } : null;
}

module.exports = { captureProject, applyProject, captureTask, applyTaskSubtasks, summarize, valuesById, loadTemplate, MAX_TASKS };
