/**
 * CSV import of tasks (into a project) and of projects. Every import can run as a dry run first:
 * the response lists each row with its errors and warnings, and nothing is written.
 */
const router = require('express').Router();
const { z } = require('zod');
const { query, one, tx } = require('../db/pool');
const { validate } = require('../utils/validate');
const { badRequest, forbidden } = require('../utils/errors');
const { isOwner, resolveCompany, getVisibleProject, assertManageProject } = require('../middleware/access');
const { uuid } = require('../utils/ids');
const { logActivity } = require('../utils/activity');
const { notify } = require('../utils/notify');
const { parseCsv, mapRows, parseDateCell, splitList } = require('../utils/csv');
const cf = require('../utils/customFields');
const realtime = require('../realtime');
const { createProject, canCreateProjects } = require('./projects');

const MAX_ROWS = 2000;
const bodySchema = z.object({ csv: z.string().min(1).max(2 * 1024 * 1024, 'The file is larger than 2 MB'), dry_run: z.boolean().default(true), company_id: z.string().optional() });

function readCsv(text, aliases) {
  const rows = parseCsv(text);
  if (rows.length < 2) throw badRequest('The file has no data rows. The first row must be the column headers.');
  if (rows.length - 1 > MAX_ROWS) throw badRequest(`Import up to ${MAX_ROWS} rows at a time`);
  return mapRows(rows, aliases);
}

/** Match people by email or full name (case-insensitive). */
function matchPeople(names, people) {
  const found = [];
  const missing = [];
  for (const n of names) {
    const k = n.toLowerCase();
    const u = people.find((p) => p.email.toLowerCase() === k || p.full_name.toLowerCase() === k);
    if (u) found.push(u.id); else missing.push(n);
  }
  return { found: [...new Set(found)], missing };
}

/* ---------------- tasks ---------------- */

const TASK_ALIASES = {
  title: ['title', 'task', 'task name', 'name', 'task title', 'summary'],
  description: ['description', 'details', 'notes'],
  tasklist: ['tasklist', 'task list', 'list'],
  stage: ['stage', 'status', 'workflow stage'],
  assignees: ['assignees', 'assignee', 'assigned to', 'owner', 'owners'],
  start_date: ['start', 'start date'],
  due_date: ['due', 'due date', 'deadline', 'end', 'end date'],
  labels: ['labels', 'label', 'tags', 'tag'],
  estimate: ['estimate', 'estimated hours', 'estimate hours', 'hours', 'estimated time'],
  progress: ['progress', 'percent complete', '% complete', 'progress %'],
  parent: ['parent', 'parent task'],
};
const LABEL_COLORS = ['#ef4444', '#f59e0b', '#10b981', '#0ea5e9', '#6366f1', '#ec4899', '#64748b'];

router.post('/projects/:id/import/tasks', async (req, res) => {
  const project = await getVisibleProject(req.user, req.params.id);
  assertManageProject(req.user, project);
  if (project.archived_at) throw badRequest('Project is archived');
  const { csv, dry_run } = validate(bodySchema, req.body);
  const { records, unknown } = readCsv(csv, TASK_ALIASES);
  if (!records.some((r) => r.title !== undefined)) throw badRequest('Add a "Title" column (the task name)');

  const [lists, stages, members, companyUsers, fields, existingTop] = await Promise.all([
    query('SELECT id, name FROM tasklists WHERE project_id = ? ORDER BY position', [project.id]),
    query('SELECT * FROM stages WHERE project_id = ? ORDER BY position', [project.id]),
    query('SELECT u.id, u.email, u.full_name FROM project_members pm JOIN users u ON u.id = pm.user_id WHERE pm.project_id = ? AND u.is_active = 1', [project.id]),
    query('SELECT id, email, full_name FROM users WHERE company_id = ? AND is_active = 1', [project.company_id]),
    cf.projectFields(project.id),
    query('SELECT id, title, tasklist_id FROM tasks WHERE project_id = ? AND parent_id IS NULL', [project.id]),
  ]);
  const fieldFor = (header) => fields.find((f) => f.name.toLowerCase() === header.toLowerCase());
  const ignored = unknown.map((u) => u.header).filter((h) => !fieldFor(h));
  const newLists = new Map();
  const seenTitles = new Map(); // title (lower) → row index, for parent references within the file

  const rows = records.map((r, i) => {
    const errors = [];
    const warnings = [];
    const title = (r.title || '').trim();
    if (!title) errors.push('Title is empty');
    if (title.length > 300) errors.push('Title is longer than 300 characters');
    const listName = r.tasklist || '';
    let list = listName ? lists.find((l) => l.name.toLowerCase() === listName.toLowerCase()) : lists[0];
    if (!list && listName) {
      const key = listName.toLowerCase();
      if (!newLists.has(key)) newLists.set(key, { id: uuid(), name: listName.slice(0, 120) });
      list = { ...newLists.get(key), isNew: true };
    }
    let stage = stages[0];
    if (r.stage) {
      const st = stages.find((s) => s.name.toLowerCase() === r.stage.toLowerCase());
      if (st) stage = st; else warnings.push(`Stage "${r.stage}" not found; using ${stages[0]?.name}`);
    }
    const { found: assigneeIds, missing } = matchPeople(splitList(r.assignees), members);
    for (const m of missing) {
      warnings.push(matchPeople([m], companyUsers).found.length ? `${m} is not a member of this project; not assigned` : `No one called "${m}"; not assigned`);
    }
    const start = parseDateCell(r.start_date, req.user.date_format);
    const due = parseDateCell(r.due_date, req.user.date_format);
    if (r.start_date && !start) errors.push(`Start date "${r.start_date}" is not a valid date`);
    if (r.due_date && !due) errors.push(`Due date "${r.due_date}" is not a valid date`);
    if (start && due && start > due) errors.push('Due date is before the start date');
    let estimate = 0;
    if (r.estimate) {
      const h = Number(r.estimate.replace(/h(ours?)?$/i, '').trim());
      if (Number.isFinite(h) && h >= 0) estimate = Math.round(h * 60); else errors.push(`Estimate "${r.estimate}" is not a number of hours`);
    }
    let progress = 0;
    if (r.progress) {
      const p = Number(r.progress.replace('%', '').trim());
      if (Number.isFinite(p) && p >= 0 && p <= 100) progress = Math.round(p); else errors.push(`Progress "${r.progress}" must be 0-100`);
    }
    if (stage?.is_done) progress = 100;
    const custom = {};
    for (const [header, value] of Object.entries(r._extra)) {
      const f = fieldFor(header);
      if (!f || value === '') continue;
      try {
        const v = f.type === 'date' ? parseDateCell(value, req.user.date_format) : value;
        if (f.type === 'date' && !v) throw new Error(`${f.name} "${value}" is not a valid date`);
        custom[f.id] = cf.normalise(f, v);
      } catch (e) { warnings.push(e.message); }
    }
    let parent = null;
    if (r.parent) {
      const inFile = seenTitles.get(r.parent.toLowerCase());
      const existing = existingTop.find((t) => t.title.toLowerCase() === r.parent.toLowerCase());
      if (inFile !== undefined) parent = { row: inFile };
      else if (existing) parent = { id: existing.id, tasklist_id: existing.tasklist_id };
      else errors.push(`Parent task "${r.parent}" not found (it must be in this project or earlier in the file)`);
    }
    if (!r.parent && title) seenTitles.set(title.toLowerCase(), i);
    return {
      line: r._line, title, description: r.description || null, list, stage, assigneeIds, start, due, estimate, progress,
      labels: splitList(r.labels).slice(0, 20).map((name, j) => ({ name: name.slice(0, 40), color: LABEL_COLORS[j % LABEL_COLORS.length] })),
      custom, parent, errors, warnings,
    };
  });
  // A subtask whose parent row failed can't be imported either.
  for (const row of rows) if (row.parent?.row !== undefined && rows[row.parent.row].errors.length) row.errors.push('Its parent task row has errors');

  const valid = rows.filter((r) => !r.errors.length);
  const preview = {
    rows: rows.map((r) => ({
      line: r.line, title: r.title, tasklist: r.list?.name || null, new_tasklist: !!r.list?.isNew, stage: r.stage?.name || null,
      assignees: r.assigneeIds.length, start_date: r.start, due_date: r.due, subtask_of: r.parent ? (r.parent.row !== undefined ? rows[r.parent.row].title : 'existing task') : null,
      errors: r.errors, warnings: r.warnings,
    })),
    valid: valid.length, invalid: rows.length - valid.length,
    new_tasklists: [...newLists.values()].map((l) => l.name), ignored_columns: ignored,
    custom_columns: unknown.map((u) => u.header).filter((h) => fieldFor(h)),
  };
  if (dry_run) return res.json(preview);
  if (!valid.length) throw badRequest('No rows can be imported. Fix the errors and try again.');

  const doneStage = stages.find((s) => s.is_done);
  const idOfRow = new Map();
  const assignedCount = new Map();
  await tx(async (db) => {
    const usedLists = new Set(valid.map((r) => r.list.id));
    let lp = (await db.one('SELECT COALESCE(MAX(position), -1) + 1 AS p FROM tasklists WHERE project_id = ?', [project.id])).p;
    for (const l of newLists.values()) {
      if (!usedLists.has(l.id)) continue;
      await db.query('INSERT INTO tasklists (id, project_id, name, position, created_by) VALUES (?,?,?,?,?)', [l.id, project.id, l.name, lp++, req.user.id]);
    }
    const pos = {};
    for (const r of rows) {
      if (r.errors.length) continue;
      const id = uuid();
      idOfRow.set(rows.indexOf(r), id);
      let parentId = null;
      let listId = r.list.id;
      if (r.parent) {
        parentId = r.parent.row !== undefined ? idOfRow.get(r.parent.row) : r.parent.id;
        listId = r.parent.row !== undefined ? rows[r.parent.row].list.id : r.parent.tasklist_id;
      }
      if (pos[listId] === undefined) pos[listId] = (await db.one('SELECT COALESCE(MAX(position), -1) + 1 AS p FROM tasks WHERE tasklist_id = ?', [listId])).p;
      const stage = r.progress === 100 && !r.stage?.is_done ? (doneStage || r.stage) : r.stage;
      await db.query(
        `INSERT INTO tasks (id, project_id, tasklist_id, parent_id, title, description, stage_id, progress, start_date, due_date, labels, estimated_minutes, position, completed_at, created_by)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        [id, project.id, listId, parentId, r.title, r.description, stage?.id || null, r.progress, r.start, r.due, JSON.stringify(r.labels),
          r.estimate, pos[listId]++, r.progress === 100 ? new Date() : null, req.user.id],
      );
      for (const uid of r.assigneeIds) {
        await db.query('INSERT INTO task_assignees (task_id, user_id) VALUES (?,?)', [id, uid]);
        assignedCount.set(uid, (assignedCount.get(uid) || 0) + 1);
      }
      if (!parentId) await db.query('INSERT IGNORE INTO task_followers (task_id, user_id) VALUES (?,?)', [id, req.user.id]);
      await cf.saveValues(db, id, fields, r.custom);
    }
  });
  await logActivity({ companyId: project.company_id, projectId: project.id, userId: req.user.id, entityType: 'project', entityId: project.id, action: 'task.imported', summary: `Imported ${valid.length} task${valid.length === 1 ? '' : 's'} from a CSV file` });
  for (const [uid, n] of assignedCount) {
    await notify([uid], { type: 'task.assigned', title: `${req.user.full_name} assigned you ${n} imported task${n === 1 ? '' : 's'} in ${project.title}`, link: `/projects/${project.id}/tasks`, actorId: req.user.id });
  }
  realtime.toProject(project.id, 'task:changed', { projectId: project.id });
  realtime.toProject(project.id, 'project:updated', { projectId: project.id });
  res.status(201).json({ ...preview, imported: valid.length });
});

/* ---------------- projects ---------------- */

const PROJECT_ALIASES = {
  title: ['title', 'project', 'project name', 'name'],
  description: ['description', 'details', 'notes'],
  category: ['category', 'type', 'project type'],
  start_date: ['start', 'start date'],
  end_date: ['end', 'end date', 'deadline', 'due date', 'due'],
  status: ['status'],
  manager: ['manager', 'project manager', 'owner'],
  members: ['members', 'team', 'people'],
  estimated_hours: ['estimated hours', 'estimate', 'hours', 'budget hours'],
  tasklists: ['tasklists', 'task lists', 'lists'],
  company: ['company', 'client company'],
};
const STATUS_MAP = { active: 'active', 'on hold': 'on_hold', on_hold: 'on_hold', 'under review': 'under_review', under_review: 'under_review', closed: 'closed', completed: 'closed' };

router.post('/projects/import', async (req, res) => {
  if (!canCreateProjects(req.user)) throw forbidden('Your role doesn\'t allow creating projects');
  const { csv, dry_run, company_id } = validate(bodySchema, req.body);
  const { records, unknown } = readCsv(csv, PROJECT_ALIASES);
  if (!records.some((r) => r.title !== undefined)) throw badRequest('Add a "Title" column (the project name)');

  const companies = isOwner(req.user) ? await query("SELECT id, name FROM companies WHERE status = 'active'") : [];
  const defaultCompany = resolveCompany(req.user, company_id);
  const usersByCompany = {};
  const peopleOf = async (cid) => (usersByCompany[cid] ||= await query('SELECT id, email, full_name FROM users WHERE company_id = ? AND is_active = 1', [cid]));

  const rows = [];
  for (const r of records) {
    const errors = [];
    const warnings = [];
    const title = (r.title || '').trim();
    if (!title) errors.push('Title is empty');
    if (title.length > 200) errors.push('Title is longer than 200 characters');
    let companyIdForRow = defaultCompany;
    if (isOwner(req.user) && r.company) {
      const c = companies.find((x) => x.name.toLowerCase() === r.company.toLowerCase());
      if (c) companyIdForRow = c.id; else errors.push(`Company "${r.company}" not found`);
    }
    if (!companyIdForRow && !errors.length) errors.push('Add a "Company" column or choose a company');
    const people = companyIdForRow ? await peopleOf(companyIdForRow) : [];
    const start = parseDateCell(r.start_date, req.user.date_format);
    const end = parseDateCell(r.end_date, req.user.date_format);
    if (r.start_date && !start) errors.push(`Start date "${r.start_date}" is not a valid date`);
    if (r.end_date && !end) errors.push(`End date "${r.end_date}" is not a valid date`);
    if (start && end && start > end) errors.push('End date is before the start date');
    let status = 'active';
    if (r.status) {
      status = STATUS_MAP[r.status.toLowerCase()];
      if (!status) { warnings.push(`Status "${r.status}" not recognised; using Active`); status = 'active'; }
    }
    let managerId = null;
    if (r.manager) {
      const m = matchPeople([r.manager], people);
      if (m.found.length) [managerId] = m.found; else warnings.push(`Manager "${r.manager}" not found in the company`);
    }
    const mem = matchPeople(splitList(r.members), people);
    for (const x of mem.missing) warnings.push(`Member "${x}" not found in the company`);
    let hours = 0;
    if (r.estimated_hours) {
      hours = Number(r.estimated_hours);
      if (!Number.isFinite(hours) || hours < 0) { errors.push(`Estimated hours "${r.estimated_hours}" is not a number`); hours = 0; }
    }
    if (companyIdForRow && title && await one('SELECT 1 AS x FROM projects WHERE company_id = ? AND title = ?', [companyIdForRow, title])) {
      warnings.push('A project with this title already exists; another will be created');
    }
    rows.push({
      line: r._line, errors, warnings,
      data: {
        title, description: r.description || null, category: (r.category || 'General').slice(0, 80), start_date: start, end_date: end, status,
        manager_id: managerId, member_ids: mem.found, estimated_hours: hours, company_id: companyIdForRow || undefined,
        tasklists: splitList(r.tasklists).slice(0, 30).map((x) => x.slice(0, 120)),
      },
    });
  }
  const preview = {
    rows: rows.map((r) => ({
      line: r.line, title: r.data.title, category: r.data.category, start_date: r.data.start_date, end_date: r.data.end_date,
      members: r.data.member_ids.length + (r.data.manager_id && !r.data.member_ids.includes(r.data.manager_id) ? 1 : 0),
      company: companies.find((c) => c.id === r.data.company_id)?.name || null, errors: r.errors, warnings: r.warnings,
    })),
    valid: rows.filter((r) => !r.errors.length).length,
    invalid: rows.filter((r) => r.errors.length).length,
    ignored_columns: unknown.map((u) => u.header),
  };
  if (dry_run) return res.json(preview);
  if (!preview.valid) throw badRequest('No rows can be imported. Fix the errors and try again.');
  const created = [];
  for (const r of rows) {
    if (r.errors.length) continue;
    try { created.push((await createProject(req.user, r.data)).id); }
    catch (e) { r.errors.push(e.message); }
  }
  res.status(201).json({ ...preview, imported: created.length, project_ids: created });
});

module.exports = router;
