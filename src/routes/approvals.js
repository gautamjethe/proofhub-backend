/**
 * Approval workflows. An approval asks one or more people to approve or reject something:
 * an ad-hoc request, a file, a task, or a form submission. In sequential mode approvers decide
 * one after another; in parallel mode everyone decides at once. Any rejection rejects it.
 */
const router = require('express').Router();
const { z } = require('zod');
const { query, one, tx } = require('../db/pool');
const { validate } = require('../utils/validate');
const { badRequest, forbidden, notFound } = require('../utils/errors');
const { getVisibleProject, canManageProject, projectVisibility, projectAudienceIds, assertCan } = require('../middleware/access');
const { uuid } = require('../utils/ids');
const { placeholders, parseJson } = require('../utils/format');
const { logActivity } = require('../utils/activity');
const { notify } = require('../utils/notify');
const realtime = require('../realtime');

const dateField = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD').nullable().optional();
const link = (a) => `/approvals?a=${a.id}`;
const changed = (a) => realtime.toProject(a.project_id, 'module:changed', { projectId: a.project_id, kind: 'approvals' });

/** People whose decision is needed right now. */
async function currentApproverIds(approval) {
  if (approval.status !== 'pending') return [];
  const steps = await query("SELECT user_id, position FROM approval_steps WHERE approval_id = ? AND decision = 'pending' ORDER BY position", [approval.id]);
  if (approval.mode === 'parallel') return steps.map((s) => s.user_id);
  return steps.filter((s) => s.position === approval.current_step).map((s) => s.user_id);
}

async function askCurrent(approval, actor) {
  const ids = await currentApproverIds(approval);
  const project = await one('SELECT title FROM projects WHERE id = ?', [approval.project_id]);
  await notify(ids, {
    type: 'approval.requested',
    title: `Approval needed: "${approval.title}"${project ? ` in ${project.title}` : ''}`,
    link: link(approval),
    actorId: actor?.id || null,
    email: { body: approval.description ? approval.description.slice(0, 500) : `${actor?.full_name || 'Someone'} asked for your approval.` },
  });
}

/**
 * Create an approval and notify the first approver(s).
 * `approverIds` must already be checked to be people who can see the project.
 */
async function createApproval({ project, requester, title, description, kind = 'request', fileId, taskId, formSubmissionId, approverIds, mode = 'sequential', dueDate }) {
  const ids = [...new Set(approverIds)];
  if (!ids.length) throw badRequest('Choose at least one approver');
  const id = uuid();
  await tx(async (db) => {
    await db.query(
      `INSERT INTO approvals (id, company_id, project_id, title, description, kind, file_id, task_id, form_submission_id, mode, due_date, requested_by)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
      [id, project.company_id, project.id, title.slice(0, 200), description || null, kind, fileId || null, taskId || null,
        formSubmissionId || null, mode, dueDate || null, requester?.id || null],
    );
    for (const [i, uid] of ids.entries()) await db.query('INSERT INTO approval_steps (approval_id, position, user_id) VALUES (?,?,?)', [id, i, uid]);
  });
  const approval = await one('SELECT * FROM approvals WHERE id = ?', [id]);
  await logActivity({
    companyId: project.company_id, projectId: project.id, userId: requester?.id || null, entityType: 'approval', entityId: id,
    action: 'approval.requested', summary: `Requested approval for "${approval.title}"`,
  });
  await askCurrent(approval, requester);
  changed(approval);
  return approval;
}

/** Check approver ids against the project's audience (members + admins). */
async function assertApprovers(project, ids) {
  const allowed = new Set(await projectAudienceIds(project));
  const unique = [...new Set(ids)];
  if (unique.some((uid) => !allowed.has(uid))) throw badRequest('Approvers must be able to see this project');
  return unique;
}

const SELECT = `
  SELECT a.*, p.title AS project_title, u.full_name AS requested_by_name, u.avatar_color AS requested_by_color,
         f.original_name AS file_name, f.mime_type AS file_mime, t.title AS task_title
    FROM approvals a JOIN projects p ON p.id = a.project_id
    LEFT JOIN users u ON u.id = a.requested_by
    LEFT JOIN files f ON f.id = a.file_id
    LEFT JOIN tasks t ON t.id = a.task_id`;

async function withSteps(rows, user) {
  if (!rows.length) return [];
  const ids = rows.map((r) => r.id);
  const steps = await query(
    `SELECT s.approval_id, s.position, s.user_id, s.decision, s.comment, s.decided_at, u.full_name, u.avatar_color
       FROM approval_steps s JOIN users u ON u.id = s.user_id WHERE s.approval_id IN (${placeholders(ids)}) ORDER BY s.position`, ids);
  return rows.map((a) => {
    const own = steps.filter((s) => s.approval_id === a.id).map(({ approval_id, ...s }) => s); // eslint-disable-line no-unused-vars
    const waiting = a.status !== 'pending' ? []
      : own.filter((s) => s.decision === 'pending' && (a.mode === 'parallel' || s.position === a.current_step)).map((s) => s.user_id);
    return { ...a, steps: own, waiting_on: waiting, can_decide: waiting.includes(user.id) };
  });
}

/** Approvals across the user's projects. scope: mine (waiting for me) | requested | all */
router.get('/approvals', async (req, res) => {
  const scope = ['mine', 'requested', 'all'].includes(req.query.scope) ? req.query.scope : 'mine';
  const vis = projectVisibility(req.user);
  const where = [vis.sql];
  const params = [...vis.params];
  if (scope === 'mine') {
    where.push(`a.status = 'pending' AND EXISTS (SELECT 1 FROM approval_steps s WHERE s.approval_id = a.id AND s.user_id = ? AND s.decision = 'pending'
                 AND (a.mode = 'parallel' OR s.position = a.current_step))`);
    params.push(req.user.id);
  } else if (scope === 'requested') {
    where.push('a.requested_by = ?');
    params.push(req.user.id);
  }
  if (req.query.status && ['pending', 'approved', 'rejected', 'cancelled'].includes(req.query.status)) { where.push('a.status = ?'); params.push(req.query.status); }
  if (req.query.project_id) { where.push('a.project_id = ?'); params.push(String(req.query.project_id)); }
  const rows = await query(`${SELECT} WHERE ${where.join(' AND ')} ORDER BY a.status = 'pending' DESC, a.created_at DESC LIMIT 300`, params);
  const waiting = await one(
    `SELECT COUNT(*) AS n FROM approvals a JOIN projects p ON p.id = a.project_id
      WHERE ${vis.sql} AND a.status = 'pending' AND EXISTS (SELECT 1 FROM approval_steps s WHERE s.approval_id = a.id AND s.user_id = ?
        AND s.decision = 'pending' AND (a.mode = 'parallel' OR s.position = a.current_step))`, [...vis.params, req.user.id]);
  res.json({ approvals: await withSteps(rows, req.user), waiting_count: Number(waiting.n) });
});

/** Counts for the navigation badge: approvals and proofs waiting for my decision. */
router.get('/approvals/summary', async (req, res) => {
  const vis = projectVisibility(req.user);
  const [a, p] = await Promise.all([
    one(`SELECT COUNT(*) AS n FROM approvals a JOIN projects p ON p.id = a.project_id
          WHERE ${vis.sql} AND a.status = 'pending' AND EXISTS (SELECT 1 FROM approval_steps s WHERE s.approval_id = a.id AND s.user_id = ?
            AND s.decision = 'pending' AND (a.mode = 'parallel' OR s.position = a.current_step))`, [...vis.params, req.user.id]),
    one(`SELECT COUNT(*) AS n FROM proofs x JOIN projects p ON p.id = x.project_id JOIN proof_reviewers r ON r.proof_id = x.id AND r.user_id = ?
          WHERE ${vis.sql} AND x.status <> 'closed' AND r.decision = 'pending'`, [req.user.id, ...vis.params]),
  ]);
  res.json({ approvals: Number(a.n), proofs: Number(p.n) });
});

router.post('/projects/:projectId/approvals', async (req, res) => {
  assertCan(req.user, 'approvals.request');
  const project = await getVisibleProject(req.user, req.params.projectId);
  if (project.archived_at) throw badRequest('Project is archived');
  const d = validate(z.object({
    title: z.string().trim().min(1).max(200).optional(),
    description: z.string().max(5000).nullable().optional(),
    file_id: z.string().nullable().optional(),
    task_id: z.string().nullable().optional(),
    approver_ids: z.array(z.string()).min(1, 'Choose at least one approver').max(20),
    mode: z.enum(['sequential', 'parallel']).default('sequential'),
    due_date: dateField,
  }), req.body);
  let kind = 'request';
  let title = d.title;
  let fileId = null;
  if (d.file_id) {
    const file = await one('SELECT id, version_of, original_name FROM files WHERE id = ? AND project_id = ?', [d.file_id, project.id]);
    if (!file) throw badRequest('File not found in this project');
    fileId = file.version_of || file.id;
    kind = 'file';
    title ||= `Approve ${file.original_name}`;
  } else if (d.task_id) {
    const task = await one('SELECT id, title FROM tasks WHERE id = ? AND project_id = ?', [d.task_id, project.id]);
    if (!task) throw badRequest('Task not found in this project');
    kind = 'task';
    title ||= `Approve "${task.title}"`;
  }
  if (!title) throw badRequest('Give the request a title');
  const approverIds = await assertApprovers(project, d.approver_ids);
  const approval = await createApproval({
    project, requester: req.user, title, description: d.description, kind, fileId, taskId: kind === 'task' ? d.task_id : null,
    approverIds, mode: d.mode, dueDate: d.due_date,
  });
  const [out] = await withSteps(await query(`${SELECT} WHERE a.id = ?`, [approval.id]), req.user);
  res.status(201).json({ approval: out });
});

async function loadApproval(user, id) {
  const approval = await one('SELECT * FROM approvals WHERE id = ?', [id]);
  if (!approval) throw notFound('Approval not found');
  const project = await getVisibleProject(user, approval.project_id);
  return { approval, project };
}

router.get('/approvals/:id', async (req, res) => {
  const { approval, project } = await loadApproval(req.user, req.params.id);
  const [out] = await withSteps(await query(`${SELECT} WHERE a.id = ?`, [approval.id]), req.user);
  let submission = null;
  if (approval.form_submission_id) {
    const s = await one(
      `SELECT s.*, f.title AS form_title, f.fields FROM form_submissions s JOIN forms f ON f.id = s.form_id WHERE s.id = ?`, [approval.form_submission_id]);
    if (s) {
      const fields = parseJson(s.fields, []);
      const data = parseJson(s.data, {});
      submission = {
        id: s.id, form_title: s.form_title, submitter_name: s.submitter_name, submitter_email: s.submitter_email, task_id: s.task_id,
        answers: fields.map((f) => ({ label: f.label, type: f.type, value: data[f.id] ?? null })),
      };
    }
  }
  let file = null;
  if (approval.file_id) {
    file = await one(
      `SELECT id, original_name, mime_type, size_bytes, version FROM files WHERE (id = ? OR version_of = ?) AND is_current = 1`, [approval.file_id, approval.file_id]);
  }
  res.json({
    approval: {
      ...out, submission, file,
      can_cancel: approval.status === 'pending' && (approval.requested_by === req.user.id || canManageProject(req.user, project)),
    },
  });
});

/** Approve or reject your step. */
router.post('/approvals/:id/decide', async (req, res) => {
  const { approval, project } = await loadApproval(req.user, req.params.id);
  const d = validate(z.object({ decision: z.enum(['approved', 'rejected']), comment: z.string().trim().max(2000).optional() }), req.body);
  if (approval.status !== 'pending') throw badRequest(`This request is already ${approval.status}`);
  const waiting = await currentApproverIds(approval);
  if (!waiting.includes(req.user.id)) throw forbidden('It is not your turn to decide on this request');
  if (d.decision === 'rejected' && !d.comment) throw badRequest('Add a comment explaining the rejection');

  let final = null;
  await tx(async (db) => {
    // Lock the row so two approvers deciding at once cannot both "finish" it.
    const fresh = await db.one('SELECT * FROM approvals WHERE id = ? FOR UPDATE', [approval.id]);
    if (fresh.status !== 'pending') throw badRequest(`This request is already ${fresh.status}`);
    const step = await db.one(
      "SELECT position FROM approval_steps WHERE approval_id = ? AND user_id = ? AND decision = 'pending' ORDER BY position LIMIT 1", [approval.id, req.user.id]);
    if (!step || (fresh.mode === 'sequential' && step.position !== fresh.current_step)) throw forbidden('It is not your turn to decide on this request');
    await db.query('UPDATE approval_steps SET decision = ?, comment = ?, decided_at = NOW() WHERE approval_id = ? AND position = ?',
      [d.decision, d.comment || null, approval.id, step.position]);
    if (d.decision === 'rejected') {
      await db.query("UPDATE approval_steps SET decision = 'skipped' WHERE approval_id = ? AND decision = 'pending'", [approval.id]);
      await db.query("UPDATE approvals SET status = 'rejected', decided_at = NOW() WHERE id = ?", [approval.id]);
      final = 'rejected';
      return;
    }
    const left = await db.one("SELECT MIN(position) AS next, COUNT(*) AS n FROM approval_steps WHERE approval_id = ? AND decision = 'pending'", [approval.id]);
    if (Number(left.n) === 0) {
      await db.query("UPDATE approvals SET status = 'approved', decided_at = NOW() WHERE id = ?", [approval.id]);
      final = 'approved';
    } else if (fresh.mode === 'sequential') {
      await db.query('UPDATE approvals SET current_step = ? WHERE id = ?', [left.next, approval.id]);
    }
  });

  const updated = await one('SELECT * FROM approvals WHERE id = ?', [approval.id]);
  await logActivity({
    companyId: project.company_id, projectId: project.id, userId: req.user.id, entityType: 'approval', entityId: approval.id,
    action: `approval.${d.decision}`, summary: `${d.decision === 'approved' ? 'Approved' : 'Rejected'} "${approval.title}"`,
  });
  if (final) {
    await require('./forms').onApprovalDecided(updated, final, req.user);
    await notify([approval.requested_by], {
      type: 'approval.decided', title: `"${approval.title}" was ${final}${final === 'rejected' ? ` by ${req.user.full_name}` : ''}`,
      link: link(approval), actorId: req.user.id, email: d.comment ? { body: d.comment } : null,
    });
  } else if (updated.mode === 'sequential') {
    await askCurrent(updated, req.user);
  }
  changed(updated);
  const [out] = await withSteps(await query(`${SELECT} WHERE a.id = ?`, [approval.id]), req.user);
  res.json({ approval: out });
});

router.post('/approvals/:id/cancel', async (req, res) => {
  const { approval, project } = await loadApproval(req.user, req.params.id);
  if (approval.status !== 'pending') throw badRequest(`This request is already ${approval.status}`);
  if (approval.requested_by !== req.user.id && !canManageProject(req.user, project)) throw forbidden('Only the requester or project manager can cancel this request');
  await query("UPDATE approvals SET status = 'cancelled', decided_at = NOW() WHERE id = ?", [approval.id]);
  await query("UPDATE approval_steps SET decision = 'skipped' WHERE approval_id = ? AND decision = 'pending'", [approval.id]);
  await require('./forms').onApprovalDecided({ ...approval, status: 'cancelled' }, 'cancelled', req.user);
  await logActivity({ companyId: project.company_id, projectId: project.id, userId: req.user.id, entityType: 'approval', entityId: approval.id, action: 'approval.cancelled', summary: `Cancelled the approval request "${approval.title}"` });
  changed(approval);
  res.json({ ok: true });
});

module.exports = router;
module.exports.createApproval = createApproval;
module.exports.assertApprovers = assertApprovers;
