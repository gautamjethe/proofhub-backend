/**
 * Request forms. A form collects answers and turns each submission into a task in its project,
 * either straight away or once the form's approvers approve it. A form can also be shared
 * publicly (no sign-in) through an unguessable link.
 */
const crypto = require('crypto');
const router = require('express').Router();
const publicRouter = require('express').Router();
const { z } = require('zod');
const { query, one } = require('../db/pool');
const { validate } = require('../utils/validate');
const { badRequest, notFound, HttpError } = require('../utils/errors');
const { getVisibleProject, canManageProject, assertManageProject } = require('../middleware/access');
const { uuid } = require('../utils/ids');
const { parseJson, today } = require('../utils/format');
const { logActivity } = require('../utils/activity');
const { notify } = require('../utils/notify');
const { queueMail, notificationEmail } = require('../utils/mailer');
const { createTask } = require('../utils/taskFactory');
const { addDays } = require('../utils/schedule');
const throttle = require('../utils/throttle');
const cf = require('../utils/customFields');
const { moveToTrash } = require('../utils/trash');
const realtime = require('../realtime');

const FIELD_TYPES = ['text', 'textarea', 'number', 'date', 'select', 'email', 'checkbox'];
const fieldSchema = z.object({
  id: z.string().regex(/^[a-z0-9_]{1,40}$/, 'Field ids use lowercase letters, numbers and _'),
  label: z.string().trim().min(1).max(200),
  type: z.enum(FIELD_TYPES),
  required: z.boolean().default(false),
  help: z.string().trim().max(300).optional(),
  options: z.array(z.string().trim().min(1).max(100)).max(50).optional(),
  maps_to: z.string().max(60).nullable().optional(),
});
const formSchema = z.object({
  title: z.string().trim().min(1).max(200),
  description: z.string().max(5000).nullable().optional(),
  tasklist_id: z.string().nullable().optional(),
  fields: z.array(fieldSchema).min(1, 'Add at least one field').max(40),
  assignee_ids: z.array(z.string()).max(20).default([]),
  approver_ids: z.array(z.string()).max(10).default([]),
  approval_mode: z.enum(['sequential', 'parallel']).default('sequential'),
  due_in_days: z.number().int().min(0).max(365).nullable().optional(),
  is_public: z.boolean().optional(),
  is_active: z.boolean().optional(),
});

const changed = (projectId) => realtime.toProject(projectId, 'module:changed', { projectId, kind: 'forms' });

/** Check that field ids are unique, options exist for selects, and mappings point at real targets. */
async function checkFields(project, fields) {
  const ids = new Set();
  const custom = await cf.projectFields(project.id);
  const used = new Set();
  for (const f of fields) {
    if (ids.has(f.id)) throw badRequest(`Two fields share the id "${f.id}"`);
    ids.add(f.id);
    if (f.type === 'select' && !(f.options || []).length) throw badRequest(`"${f.label}" needs at least one option`);
    if (!f.maps_to) continue;
    if (used.has(f.maps_to)) throw badRequest('Each task property can be filled by only one field');
    used.add(f.maps_to);
    if (f.maps_to === 'title' && !['text', 'select', 'email'].includes(f.type)) throw badRequest('The task title must come from a short text or choice field');
    if (f.maps_to === 'due_date' && f.type !== 'date') throw badRequest('The due date must come from a date field');
    if (f.maps_to.startsWith('cf:') && !custom.some((c) => `cf:${c.id}` === f.maps_to)) throw badRequest(`"${f.label}" maps to a custom field that no longer exists`);
    if (!['title', 'description', 'due_date'].includes(f.maps_to) && !f.maps_to.startsWith('cf:')) throw badRequest(`"${f.label}" has an unknown mapping`);
  }
}

async function checkPeople(project, ids, label) {
  if (!ids.length) return [];
  const unique = [...new Set(ids)];
  const rows = await query(`SELECT user_id FROM project_members WHERE project_id = ? AND user_id IN (${unique.map(() => '?').join(',')})`, [project.id, ...unique]);
  if (rows.length !== unique.length) throw badRequest(`${label} must be members of this project`);
  return unique;
}

const newToken = () => crypto.randomBytes(18).toString('base64url');

function formOut(row, extra = {}) {
  return {
    id: row.id, project_id: row.project_id, tasklist_id: row.tasklist_id, title: row.title, description: row.description,
    fields: parseJson(row.fields, []), assignee_ids: parseJson(row.assignee_ids, []), approver_ids: parseJson(row.approver_ids, []),
    approval_mode: row.approval_mode, due_in_days: row.due_in_days, is_active: !!row.is_active,
    is_public: !!row.public_token, public_token: row.public_token, created_by: row.created_by, created_at: row.created_at, updated_at: row.updated_at,
    ...extra,
  };
}

router.get('/projects/:projectId/forms', async (req, res) => {
  const project = await getVisibleProject(req.user, req.params.projectId);
  const manage = canManageProject(req.user, project);
  const rows = await query(
    `SELECT f.*, (SELECT COUNT(*) FROM form_submissions s WHERE s.form_id = f.id) AS submission_count
       FROM forms f WHERE f.project_id = ? ${manage ? '' : 'AND f.is_active = 1'} ORDER BY f.created_at DESC`, [project.id]);
  res.json({
    forms: rows.map((r) => formOut(r, { submission_count: Number(r.submission_count), public_token: manage ? r.public_token : null })),
    can_manage: manage,
  });
});

router.post('/projects/:projectId/forms', async (req, res) => {
  const project = await getVisibleProject(req.user, req.params.projectId);
  assertManageProject(req.user, project);
  const d = validate(formSchema, req.body);
  await checkFields(project, d.fields);
  const assignees = await checkPeople(project, d.assignee_ids, 'Assignees');
  const approvers = await checkPeople(project, d.approver_ids, 'Approvers');
  if (d.tasklist_id && !(await one('SELECT id FROM tasklists WHERE id = ? AND project_id = ?', [d.tasklist_id, project.id]))) throw badRequest('Tasklist not found');
  const id = uuid();
  await query(
    `INSERT INTO forms (id, project_id, tasklist_id, title, description, fields, assignee_ids, approver_ids, approval_mode, due_in_days, public_token, is_active, created_by)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    [id, project.id, d.tasklist_id || null, d.title, d.description || null, JSON.stringify(d.fields), JSON.stringify(assignees), JSON.stringify(approvers),
      d.approval_mode, d.due_in_days ?? null, d.is_public ? newToken() : null, d.is_active === false ? 0 : 1, req.user.id],
  );
  await logActivity({ companyId: project.company_id, projectId: project.id, userId: req.user.id, entityType: 'form', entityId: id, action: 'form.created', summary: `Created the request form "${d.title}"` });
  changed(project.id);
  res.status(201).json({ form: formOut(await one('SELECT * FROM forms WHERE id = ?', [id])) });
});

async function loadForm(user, id) {
  const form = await one('SELECT * FROM forms WHERE id = ?', [id]);
  if (!form) throw notFound('Form not found');
  const project = await getVisibleProject(user, form.project_id);
  return { form, project };
}

router.get('/forms/:id', async (req, res) => {
  const { form, project } = await loadForm(req.user, req.params.id);
  const manage = canManageProject(req.user, project);
  if (!form.is_active && !manage) throw notFound('Form not found');
  res.json({ form: formOut(form, { public_token: manage ? form.public_token : null, project_title: project.title, can_manage: manage }) });
});

router.patch('/forms/:id', async (req, res) => {
  const { form, project } = await loadForm(req.user, req.params.id);
  assertManageProject(req.user, project);
  const d = validate(formSchema.partial(), req.body);
  const set = {};
  if (d.fields) { await checkFields(project, d.fields); set.fields = JSON.stringify(d.fields); }
  if (d.title !== undefined) set.title = d.title;
  if (d.description !== undefined) set.description = d.description || null;
  if (d.tasklist_id !== undefined) {
    if (d.tasklist_id && !(await one('SELECT id FROM tasklists WHERE id = ? AND project_id = ?', [d.tasklist_id, project.id]))) throw badRequest('Tasklist not found');
    set.tasklist_id = d.tasklist_id || null;
  }
  if (d.assignee_ids) set.assignee_ids = JSON.stringify(await checkPeople(project, d.assignee_ids, 'Assignees'));
  if (d.approver_ids) set.approver_ids = JSON.stringify(await checkPeople(project, d.approver_ids, 'Approvers'));
  if (d.approval_mode) set.approval_mode = d.approval_mode;
  if (d.due_in_days !== undefined) set.due_in_days = d.due_in_days ?? null;
  if (d.is_active !== undefined) set.is_active = d.is_active ? 1 : 0;
  if (d.is_public !== undefined) set.public_token = d.is_public ? (form.public_token || newToken()) : null;
  if (Object.keys(set).length) await query(`UPDATE forms SET ${Object.keys(set).map((k) => `${k} = ?`).join(', ')} WHERE id = ?`, [...Object.values(set), form.id]);
  changed(project.id);
  res.json({ form: formOut(await one('SELECT * FROM forms WHERE id = ?', [form.id])) });
});

/** Issue a new public link (the old one stops working). */
router.post('/forms/:id/rotate-link', async (req, res) => {
  const { form, project } = await loadForm(req.user, req.params.id);
  assertManageProject(req.user, project);
  await query('UPDATE forms SET public_token = ? WHERE id = ?', [newToken(), form.id]);
  res.json({ form: formOut(await one('SELECT * FROM forms WHERE id = ?', [form.id])) });
});

router.delete('/forms/:id', async (req, res) => {
  const { form, project } = await loadForm(req.user, req.params.id);
  assertManageProject(req.user, project);
  const trashId = await moveToTrash({ table: 'forms', ids: [form.id], type: 'form', title: form.title, companyId: project.company_id, projectId: project.id, userId: req.user.id });
  await logActivity({ companyId: project.company_id, projectId: project.id, userId: req.user.id, entityType: 'form', entityId: form.id, action: 'form.deleted', summary: `Deleted the request form "${form.title}"` });
  changed(project.id);
  res.json({ ok: true, trash_id: trashId });
});

router.get('/forms/:id/submissions', async (req, res) => {
  const { form, project } = await loadForm(req.user, req.params.id);
  assertManageProject(req.user, project);
  const rows = await query(
    `SELECT s.*, u.full_name AS submitted_by_name, t.title AS task_title, a.status AS approval_status
       FROM form_submissions s LEFT JOIN users u ON u.id = s.submitted_by LEFT JOIN tasks t ON t.id = s.task_id
       LEFT JOIN approvals a ON a.id = s.approval_id
      WHERE s.form_id = ? ORDER BY s.created_at DESC LIMIT 500`, [form.id]);
  res.json({ submissions: rows.map((r) => ({ ...r, data: parseJson(r.data, {}) })) });
});

/* ---------------- Submitting ---------------- */

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** Validate answers against the form's fields; returns cleaned answers. */
function cleanAnswers(fields, raw) {
  const data = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const out = {};
  const errors = {};
  for (const f of fields) {
    let v = data[f.id];
    if (f.type === 'checkbox') {
      v = v === true || v === 'true' || v === 'on';
      if (f.required && !v) errors[f.id] = 'Please tick this box';
      out[f.id] = v;
      continue;
    }
    v = v === undefined || v === null ? '' : String(v).trim();
    if (!v) {
      if (f.required) errors[f.id] = 'This field is required';
      continue;
    }
    const max = f.type === 'textarea' ? 10000 : 1000;
    if (v.length > max) { errors[f.id] = `Keep this under ${max} characters`; continue; }
    if (f.type === 'number' && !Number.isFinite(Number(v))) errors[f.id] = 'Enter a number';
    else if (f.type === 'date' && !/^\d{4}-\d{2}-\d{2}$/.test(v)) errors[f.id] = 'Enter a date';
    else if (f.type === 'email' && !EMAIL_RE.test(v)) errors[f.id] = 'Enter an email address';
    else if (f.type === 'select' && !(f.options || []).includes(v)) errors[f.id] = 'Choose one of the options';
    else out[f.id] = f.type === 'number' ? Number(v) : v;
  }
  if (Object.keys(errors).length) throw new HttpError(400, 'Please check the highlighted fields', errors);
  return out;
}

const answerText = (f, v) => (f.type === 'checkbox' ? (v ? 'Yes' : 'No') : String(v));

/** Task title, description, due date and custom values built from a submission. */
function taskFromSubmission(form, answers, who) {
  const fields = parseJson(form.fields, []);
  let title = null;
  let dueDate = null;
  const extraDescription = [];
  const customValues = {};
  const lines = [];
  for (const f of fields) {
    const v = answers[f.id];
    if (v === undefined || v === '') continue;
    if (f.maps_to === 'title') title = answerText(f, v);
    else if (f.maps_to === 'due_date') dueDate = v;
    else if (f.maps_to === 'description') extraDescription.push(answerText(f, v));
    else if (f.maps_to?.startsWith('cf:')) customValues[f.maps_to.slice(3)] = f.type === 'checkbox' ? (v ? 'Yes' : 'No') : v;
    lines.push(`**${f.label}**\n${answerText(f, v)}`);
  }
  if (!title) title = `${form.title}${who.name ? ` — ${who.name}` : ''}`;
  if (!dueDate && form.due_in_days !== null && form.due_in_days !== undefined) dueDate = addDays(today(), form.due_in_days);
  const header = `Submitted through the form "${form.title}"${who.name ? ` by ${who.name}` : ''}${who.email ? ` (${who.email})` : ''}.`;
  const description = [...extraDescription, header, ...lines].join('\n\n');
  return { title, description, dueDate, customValues };
}

async function makeTask(form, project, submission, creator) {
  const answers = parseJson(submission.data, {});
  const built = taskFromSubmission(form, answers, { name: submission.submitter_name, email: submission.submitter_email });
  const task = await createTask({
    project, tasklistId: form.tasklist_id, title: built.title, description: built.description, dueDate: built.dueDate,
    assigneeIds: parseJson(form.assignee_ids, []), customValues: built.customValues, creator, via: `form "${form.title}"`,
  });
  await query("UPDATE form_submissions SET status = 'task_created', task_id = ? WHERE id = ?", [task.id, submission.id]);
  return task;
}

/**
 * Store a submission, then create its task, or open an approval first when the form has approvers.
 * `user` is the signed-in submitter, or null for public submissions (then `who` has name/email).
 */
async function submit(form, project, answers, user, who) {
  const id = uuid();
  const approvers = parseJson(form.approver_ids, []);
  await query(
    `INSERT INTO form_submissions (id, form_id, data, submitted_by, submitter_name, submitter_email, status) VALUES (?,?,?,?,?,?,?)`,
    [id, form.id, JSON.stringify(answers), user?.id || null, who.name || null, who.email || null, approvers.length ? 'pending_approval' : 'task_created'],
  );
  const submission = await one('SELECT * FROM form_submissions WHERE id = ?', [id]);
  const link = `/projects/${project.id}/forms?form=${form.id}`;
  if (approvers.length) {
    const built = taskFromSubmission(form, answers, who);
    const { createApproval } = require('./approvals');
    const approval = await createApproval({
      project, requester: user, title: built.title, description: built.description, kind: 'form', formSubmissionId: id,
      approverIds: approvers, mode: form.approval_mode,
    });
    await query('UPDATE form_submissions SET approval_id = ? WHERE id = ?', [approval.id, id]);
    await notify([form.created_by], { type: 'form.submitted', title: `New request through "${form.title}" is waiting for approval`, link, actorId: user?.id || null });
    return { id, status: 'pending_approval', approval_id: approval.id };
  }
  const task = await makeTask(form, project, submission, user);
  const assignees = parseJson(form.assignee_ids, []);
  if (!assignees.includes(form.created_by)) {
    await notify([form.created_by], { type: 'form.submitted', title: `New request through "${form.title}"`, link: `/projects/${project.id}/tasks?task=${task.id}`, actorId: user?.id || null });
  }
  return { id, status: 'task_created', task_id: task.id };
}

router.post('/forms/:id/submit', async (req, res) => {
  const { form, project } = await loadForm(req.user, req.params.id);
  if (!form.is_active) throw badRequest('This form is not accepting requests');
  if (project.archived_at) throw badRequest('Project is archived');
  if (throttle.hit(`form-user:${req.user.id}`, 30, 10 * 60 * 1000)) throw new HttpError(429, 'Too many submissions. Try again in a few minutes.');
  const answers = cleanAnswers(parseJson(form.fields, []), req.body?.data);
  const result = await submit(form, project, answers, req.user, { name: req.user.full_name, email: req.user.email });
  changed(project.id);
  res.status(201).json({ submission: result });
});

/** Called by approvals when a request is approved, rejected or cancelled. */
async function onApprovalDecided(approval, decision, actor) {
  if (!approval.form_submission_id) return;
  const submission = await one('SELECT * FROM form_submissions WHERE id = ?', [approval.form_submission_id]);
  if (!submission || submission.status !== 'pending_approval') return;
  const form = await one('SELECT * FROM forms WHERE id = ?', [submission.form_id]);
  const project = await one('SELECT * FROM projects WHERE id = ?', [approval.project_id]);
  if (!form || !project) return;
  let taskId = null;
  if (decision === 'approved') {
    const creator = submission.submitted_by ? await one('SELECT id, full_name FROM users WHERE id = ? AND is_active = 1', [submission.submitted_by]) : null;
    taskId = (await makeTask(form, project, submission, creator || null)).id;
  } else {
    await query("UPDATE form_submissions SET status = 'rejected' WHERE id = ?", [submission.id]);
  }
  // Outside requesters hear back by email; signed-in requesters get the approval notification.
  if (!submission.submitted_by && submission.submitter_email) {
    const verb = decision === 'approved' ? 'was approved' : decision === 'rejected' ? 'was not approved' : 'was withdrawn';
    const step = decision === 'rejected' ? await one("SELECT comment FROM approval_steps WHERE approval_id = ? AND decision = 'rejected' LIMIT 1", [approval.id]) : null;
    queueMail({
      ...notificationEmail({
        to: submission.submitter_email, subject: `Your request "${form.title}" ${verb}`, heading: `Your request ${verb}`,
        body: `${approval.title}${step?.comment ? `\n\nComment from ${actor?.full_name || 'the reviewer'}: ${step.comment}` : ''}`, link: null,
      }),
    });
  }
  changed(project.id);
  return taskId;
}

/* ---------------- Public (no sign-in) ---------------- */

async function publicForm(token) {
  if (!/^[A-Za-z0-9_-]{16,40}$/.test(token)) throw notFound('This form is not available');
  const form = await one(
    `SELECT f.*, p.title AS project_title, p.archived_at, c.name AS company_name, c.status AS company_status
       FROM forms f JOIN projects p ON p.id = f.project_id JOIN companies c ON c.id = p.company_id WHERE f.public_token = ?`, [token]);
  if (!form || !form.is_active || form.archived_at || (form.company_status && form.company_status !== 'active')) throw notFound('This form is not available');
  return form;
}

publicRouter.get('/forms/:token', async (req, res) => {
  if (throttle.hit(`form-view:${req.ip}`, 120, 60 * 1000)) throw new HttpError(429, 'Too many requests');
  const form = await publicForm(req.params.token);
  res.setHeader('Cache-Control', 'no-store');
  res.json({
    form: {
      title: form.title, description: form.description, company_name: form.company_name,
      fields: parseJson(form.fields, []).map(({ maps_to, ...f }) => f), // eslint-disable-line no-unused-vars
    },
  });
});

publicRouter.post('/forms/:token/submit', async (req, res) => {
  if (throttle.hit(`form-submit:${req.ip}`, 10, 10 * 60 * 1000)) throw new HttpError(429, 'Too many submissions. Try again in a few minutes.');
  const form = await publicForm(req.params.token);
  // Bots fill every input, including the hidden one.
  if (req.body?.website) return res.status(201).json({ ok: true });
  const who = validate(z.object({
    name: z.string().trim().min(1, 'Enter your name').max(160),
    email: z.string().trim().max(190).regex(EMAIL_RE, 'Enter a valid email address'),
  }), req.body || {});
  const answers = cleanAnswers(parseJson(form.fields, []), req.body?.data);
  const project = await one('SELECT * FROM projects WHERE id = ?', [form.project_id]);
  const result = await submit(form, project, answers, null, who);
  changed(project.id);
  res.status(201).json({ ok: true, status: result.status });
});

module.exports = router;
module.exports.publicRouter = publicRouter;
module.exports.onApprovalDecided = onApprovalDecided;
module.exports.cleanAnswers = cleanAnswers;
