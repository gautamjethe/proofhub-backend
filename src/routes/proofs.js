/**
 * Online proofing. A proof puts a file (image, PDF or video) up for review. Reviewers mark it up
 * with pins, boxes and freehand drawings tied to a version (and page or video time), reply in
 * threads, and approve it or request changes. Uploading a new version puts it back into review.
 */
const router = require('express').Router();
const { z } = require('zod');
const { query, one, tx } = require('../db/pool');
const { validate } = require('../utils/validate');
const { badRequest, forbidden, notFound } = require('../utils/errors');
const { getVisibleProject, canManageProject, projectAudienceIds, projectVisibility, can, assertCan } = require('../middleware/access');
const { uuid } = require('../utils/ids');
const { placeholders } = require('../utils/format');
const { logActivity } = require('../utils/activity');
const { notify } = require('../utils/notify');
const { notifyMentions } = require('../utils/mentions');
const { moveToTrash } = require('../utils/trash');
const realtime = require('../realtime');

const dateField = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD').nullable().optional();
const link = (p) => `/projects/${p.project_id}/proofs/${p.id}`;

/** Which viewer a file needs, or null when it cannot be proofed. */
function proofKind(mime) {
  if (/^image\/(png|jpeg|gif|webp)$/.test(mime)) return 'image';
  if (mime === 'application/pdf') return 'pdf';
  if (/^video\/(mp4|webm|ogg|quicktime)$/.test(mime)) return 'video';
  return null;
}

const changed = (proof, extra = {}) => {
  realtime.toProject(proof.project_id, 'proof:changed', { projectId: proof.project_id, proofId: proof.id, ...extra });
  realtime.toProject(proof.project_id, 'module:changed', { projectId: proof.project_id, kind: 'proofs' });
};

async function reviewersOf(proofIds) {
  if (!proofIds.length) return {};
  const rows = await query(
    `SELECT r.proof_id, r.user_id AS id, r.decision, r.decided_version, r.decided_at, u.full_name, u.avatar_color
       FROM proof_reviewers r JOIN users u ON u.id = r.user_id WHERE r.proof_id IN (${placeholders(proofIds)}) ORDER BY u.full_name`, proofIds);
  const out = {};
  for (const { proof_id: pid, ...r } of rows) (out[pid] ||= []).push(r);
  return out;
}

const LIST_SELECT = `
  SELECT p.*, f.id AS current_file_id, f.original_name, f.mime_type, f.version AS current_version, f.size_bytes,
         u.full_name AS created_by_name, pr.title AS project_title,
         (SELECT COUNT(*) FROM proof_comments c WHERE c.proof_id = p.id AND c.parent_id IS NULL AND c.resolved_at IS NULL AND c.shape <> 'none') AS open_markups,
         (SELECT COUNT(*) FROM proof_comments c WHERE c.proof_id = p.id) AS comment_count
    FROM proofs p
    JOIN projects pr ON pr.id = p.project_id
    LEFT JOIN files f ON (f.id = p.file_id OR f.version_of = p.file_id) AND f.is_current = 1
    LEFT JOIN users u ON u.id = p.created_by`;

async function listOut(rows, user) {
  const reviewers = await reviewersOf(rows.map((r) => r.id));
  return rows.map((p) => {
    const rv = reviewers[p.id] || [];
    const me = rv.find((r) => r.id === user.id);
    return {
      ...p, kind: proofKind(p.mime_type), open_markups: Number(p.open_markups), comment_count: Number(p.comment_count), reviewers: rv,
      my_decision: me ? me.decision : null,
    };
  });
}

router.get('/projects/:projectId/proofs', async (req, res) => {
  const project = await getVisibleProject(req.user, req.params.projectId);
  const rows = await query(`${LIST_SELECT} WHERE p.project_id = ? ORDER BY p.status = 'closed', p.updated_at DESC`, [project.id]);
  res.json({ proofs: await listOut(rows, req.user), can_manage: canManageProject(req.user, project) });
});

/** Proofs waiting for my decision, across my projects. */
router.get('/proofs/to-review', async (req, res) => {
  const vis = projectVisibility(req.user, 'pr');
  const rows = await query(
    `${LIST_SELECT} JOIN proof_reviewers me ON me.proof_id = p.id AND me.user_id = ? AND me.decision = 'pending'
      WHERE p.status <> 'closed' AND ${vis.sql} ORDER BY p.due_date IS NULL, p.due_date, p.updated_at DESC LIMIT 200`,
    [req.user.id, ...vis.params]);
  res.json({ proofs: await listOut(rows, req.user) });
});

async function assertReviewers(project, ids) {
  const allowed = new Set(await projectAudienceIds(project));
  const unique = [...new Set(ids)];
  if (unique.some((id) => !allowed.has(id))) throw badRequest('Reviewers must be able to see this project');
  return unique;
}

async function createProof(user, project, file, d) {
  const kind = proofKind(file.mime_type);
  if (!kind) throw badRequest('Proofs work with images (PNG, JPG, GIF, WebP), PDFs and videos (MP4, WebM, MOV)');
  const reviewers = await assertReviewers(project, d.reviewer_ids || []);
  const id = uuid();
  const rootId = file.version_of || file.id;
  const title = d.title || file.original_name;
  await tx(async (db) => {
    await db.query('INSERT INTO proofs (id, project_id, file_id, title, due_date, created_by) VALUES (?,?,?,?,?,?)',
      [id, project.id, rootId, title.slice(0, 200), d.due_date || null, user.id]);
    for (const uid of reviewers) await db.query('INSERT INTO proof_reviewers (proof_id, user_id) VALUES (?,?)', [id, uid]);
  });
  const proof = await one('SELECT * FROM proofs WHERE id = ?', [id]);
  await logActivity({ companyId: project.company_id, projectId: project.id, userId: user.id, entityType: 'proof', entityId: id, action: 'proof.created', summary: `Sent "${title}" for review` });
  await notify(reviewers, {
    type: 'proof.review', title: `${user.full_name} asked you to review "${title}"`, link: link(proof), actorId: user.id,
    email: d.due_date ? { body: `Please review by ${d.due_date}.` } : null,
  });
  changed(proof);
  return proof;
}

const createSchema = z.object({
  file_id: z.string().optional(),
  title: z.string().trim().min(1).max(200).optional(),
  reviewer_ids: z.array(z.string()).max(30).default([]),
  due_date: dateField,
});

/** Start a proof from a project file. */
router.post('/projects/:projectId/proofs', async (req, res) => {
  assertCan(req.user, 'proofs.create');
  const project = await getVisibleProject(req.user, req.params.projectId);
  if (project.archived_at) throw badRequest('Project is archived');
  const d = validate(createSchema.extend({ file_id: z.string() }), req.body);
  const file = await one('SELECT * FROM files WHERE id = ? AND project_id = ?', [d.file_id, project.id]);
  if (!file) throw badRequest('File not found in this project');
  const proof = await createProof(req.user, project, file, d);
  res.status(201).json({ proof: { id: proof.id } });
});

/** Upload a file and start a proof in one step (multipart: "file", "title", "reviewer_ids" JSON, "due_date"). */
router.post('/projects/:projectId/proofs/upload', async (req, res) => {
  assertCan(req.user, 'proofs.create');
  assertCan(req.user, 'files.upload');
  const project = await getVisibleProject(req.user, req.params.projectId);
  if (project.archived_at) throw badRequest('Project is archived');
  const { receive, insertFiles } = require('./files');
  const files = await receive(req, res, 'file');
  if (files.length !== 1) throw badRequest('Choose one file');
  if (!proofKind(files[0].mimetype)) {
    await require('../utils/storage').remove(files[0].filename);
    throw badRequest('Proofs work with images (PNG, JPG, GIF, WebP), PDFs and videos (MP4, WebM, MOV)');
  }
  let reviewerIds = [];
  try { reviewerIds = JSON.parse(req.body.reviewer_ids || '[]'); } catch { throw badRequest('Invalid reviewers'); }
  const d = validate(createSchema, { title: req.body.title || undefined, reviewer_ids: reviewerIds, due_date: req.body.due_date || null });
  const [fileId] = await insertFiles(files, { company_id: project.company_id, project_id: project.id, folder: 'Proofs', uploaded_by: req.user.id });
  const file = await one('SELECT * FROM files WHERE id = ?', [fileId]);
  const proof = await createProof(req.user, project, file, d);
  realtime.toProject(project.id, 'module:changed', { projectId: project.id, kind: 'files' });
  res.status(201).json({ proof: { id: proof.id } });
});

async function loadProof(user, id) {
  const proof = await one('SELECT * FROM proofs WHERE id = ?', [id]);
  if (!proof) throw notFound('Proof not found');
  const project = await getVisibleProject(user, proof.project_id);
  return { proof, project };
}
const canEditProof = (user, project, proof) => proof.created_by === user.id || canManageProject(user, project);

async function commentsOf(proofId) {
  const rows = await query(
    `SELECT c.*, u.full_name, u.avatar_color, ru.full_name AS resolved_by_name
       FROM proof_comments c JOIN users u ON u.id = c.user_id LEFT JOIN users ru ON ru.id = c.resolved_by
      WHERE c.proof_id = ? ORDER BY c.created_at`, [proofId]);
  return rows.map((c) => ({
    ...c, x: c.x === null ? null : Number(c.x), y: c.y === null ? null : Number(c.y), w: c.w === null ? null : Number(c.w),
    h: c.h === null ? null : Number(c.h), time_sec: c.time_sec === null ? null : Number(c.time_sec), resolved: !!c.resolved_at,
  }));
}

router.get('/proofs/:id', async (req, res) => {
  const { proof, project } = await loadProof(req.user, req.params.id);
  const { fileVersions } = require('./files');
  const [versions, reviewers, comments, creator] = await Promise.all([
    fileVersions(proof.file_id), reviewersOf([proof.id]), commentsOf(proof.id),
    proof.created_by ? one('SELECT id, full_name, avatar_color FROM users WHERE id = ?', [proof.created_by]) : null,
  ]);
  const rv = reviewers[proof.id] || [];
  res.json({
    proof: {
      ...proof, creator, project_title: project.title, reviewers: rv,
      versions: versions.map((v) => ({ ...v, kind: proofKind(v.mime_type) })),
      can_edit: canEditProof(req.user, project, proof),
      can_decide: proof.status !== 'closed' && rv.some((r) => r.id === req.user.id),
      can_upload: !project.archived_at,
    },
    comments,
  });
});

router.patch('/proofs/:id', async (req, res) => {
  const { proof, project } = await loadProof(req.user, req.params.id);
  if (!canEditProof(req.user, project, proof)) throw forbidden('Only the person who started this proof or the project manager can change it');
  const d = validate(z.object({
    title: z.string().trim().min(1).max(200).optional(), due_date: dateField,
    reviewer_ids: z.array(z.string()).max(30).optional(), closed: z.boolean().optional(),
  }), req.body);
  const set = {};
  if (d.title !== undefined) set.title = d.title;
  if (d.due_date !== undefined) set.due_date = d.due_date || null;
  if (d.closed !== undefined) set.status = d.closed ? 'closed' : 'in_review';
  if (Object.keys(set).length) await query(`UPDATE proofs SET ${Object.keys(set).map((k) => `${k} = ?`).join(', ')} WHERE id = ?`, [...Object.values(set), proof.id]);
  if (d.reviewer_ids) {
    const ids = await assertReviewers(project, d.reviewer_ids);
    const before = (await query('SELECT user_id FROM proof_reviewers WHERE proof_id = ?', [proof.id])).map((r) => r.user_id);
    const added = ids.filter((id) => !before.includes(id));
    const removed = before.filter((id) => !ids.includes(id));
    if (removed.length) await query(`DELETE FROM proof_reviewers WHERE proof_id = ? AND user_id IN (${placeholders(removed)})`, [proof.id, ...removed]);
    for (const uid of added) await query('INSERT INTO proof_reviewers (proof_id, user_id) VALUES (?,?)', [proof.id, uid]);
    await notify(added, { type: 'proof.review', title: `${req.user.full_name} asked you to review "${set.title || proof.title}"`, link: link(proof), actorId: req.user.id });
  }
  if (d.closed === false || d.reviewer_ids) await recomputeStatus(proof.id);
  if (d.closed !== undefined) {
    await logActivity({ companyId: project.company_id, projectId: project.id, userId: req.user.id, entityType: 'proof', entityId: proof.id, action: d.closed ? 'proof.closed' : 'proof.reopened', summary: `${d.closed ? 'Closed' : 'Reopened'} the proof "${proof.title}"` });
  }
  changed(proof);
  res.json({ ok: true });
});

router.delete('/proofs/:id', async (req, res) => {
  const { proof, project } = await loadProof(req.user, req.params.id);
  if (!canEditProof(req.user, project, proof)) throw forbidden('Only the person who started this proof or the project manager can delete it');
  const trashId = await moveToTrash({ table: 'proofs', ids: [proof.id], type: 'proof', title: proof.title, companyId: project.company_id, projectId: project.id, userId: req.user.id });
  await logActivity({ companyId: project.company_id, projectId: project.id, userId: req.user.id, entityType: 'proof', entityId: proof.id, action: 'proof.deleted', summary: `Deleted the proof "${proof.title}" (the file is kept)` });
  changed(proof, { deleted: true });
  res.json({ ok: true, trash_id: trashId });
});

/** Status follows the reviewers: any "changes requested" wins, all approved means approved. */
async function recomputeStatus(proofId) {
  const proof = await one('SELECT status FROM proofs WHERE id = ?', [proofId]);
  if (!proof || proof.status === 'closed') return proof?.status;
  const rows = await query('SELECT decision FROM proof_reviewers WHERE proof_id = ?', [proofId]);
  let status = 'in_review';
  if (rows.some((r) => r.decision === 'changes_requested')) status = 'changes_requested';
  else if (rows.length && rows.every((r) => r.decision === 'approved')) status = 'approved';
  await query('UPDATE proofs SET status = ? WHERE id = ?', [status, proofId]);
  return status;
}

router.post('/proofs/:id/decision', async (req, res) => {
  const { proof, project } = await loadProof(req.user, req.params.id);
  if (proof.status === 'closed') throw badRequest('This proof is closed');
  const reviewer = await one('SELECT * FROM proof_reviewers WHERE proof_id = ? AND user_id = ?', [proof.id, req.user.id]);
  if (!reviewer) throw forbidden('Only reviewers of this proof can approve it or request changes');
  const d = validate(z.object({ decision: z.enum(['approved', 'changes_requested', 'pending']), comment: z.string().trim().max(5000).optional() }), req.body);
  if (d.decision === 'changes_requested' && !d.comment) {
    const open = await one("SELECT COUNT(*) AS n FROM proof_comments WHERE proof_id = ? AND user_id = ? AND resolved_at IS NULL", [proof.id, req.user.id]);
    if (!Number(open.n)) throw badRequest('Say what needs to change: add a comment or mark up the file first');
  }
  const current = await one('SELECT id, version FROM files WHERE (id = ? OR version_of = ?) AND is_current = 1', [proof.file_id, proof.file_id]);
  await query('UPDATE proof_reviewers SET decision = ?, decided_version = ?, decided_at = ? WHERE proof_id = ? AND user_id = ?',
    [d.decision, d.decision === 'pending' ? null : current.version, d.decision === 'pending' ? null : new Date(), proof.id, req.user.id]);
  if (d.comment) {
    await query('INSERT INTO proof_comments (id, proof_id, file_id, user_id, body) VALUES (?,?,?,?,?)', [uuid(), proof.id, current.id, req.user.id, d.comment]);
  }
  const before = proof.status;
  const status = await recomputeStatus(proof.id);
  if (d.decision !== 'pending') {
    const verb = d.decision === 'approved' ? 'approved' : 'requested changes on';
    await logActivity({ companyId: project.company_id, projectId: project.id, userId: req.user.id, entityType: 'proof', entityId: proof.id, action: `proof.${d.decision}`, summary: `${verb[0].toUpperCase()}${verb.slice(1)} "${proof.title}" (v${current.version})` });
    await notify([proof.created_by], {
      type: 'proof.decided', title: `${req.user.full_name} ${verb} "${proof.title}"`, link: link(proof), actorId: req.user.id,
      email: d.comment ? { body: d.comment } : null,
    });
    if (status === 'approved' && before !== 'approved') {
      await notify([proof.created_by], { type: 'proof.decided', title: `"${proof.title}" is approved by every reviewer`, link: link(proof), actorId: null });
    }
  }
  changed(proof);
  res.json({ status });
});

/* ---------------- Markup and comments ---------------- */

const num01 = z.number().min(0).max(1);
const commentSchema = z.object({
  file_id: z.string(),
  parent_id: z.string().nullable().optional(),
  body: z.string().trim().min(1).max(10000),
  shape: z.enum(['none', 'pin', 'box', 'draw']).default('none'),
  page: z.number().int().min(1).max(10000).nullable().optional(),
  time_sec: z.number().min(0).max(86400).nullable().optional(),
  x: num01.nullable().optional(),
  y: num01.nullable().optional(),
  w: num01.nullable().optional(),
  h: num01.nullable().optional(),
  // Freehand strokes: "x,y x,y …" in 0..1 coordinates.
  path: z.string().max(20000).regex(/^[0-9., ]*$/, 'Invalid drawing').nullable().optional(),
  color: z.string().regex(/^#[0-9a-fA-F]{6}$/).nullable().optional(),
});

router.post('/proofs/:id/comments', async (req, res) => {
  const { proof, project } = await loadProof(req.user, req.params.id);
  // Reviewers can always mark up what they were asked to review.
  if (!can(req.user, 'comments.post') && !(await one('SELECT 1 AS x FROM proof_reviewers WHERE proof_id = ? AND user_id = ?', [proof.id, req.user.id]))) {
    assertCan(req.user, 'comments.post');
  }
  const d = validate(commentSchema, req.body);
  const file = await one('SELECT id, version FROM files WHERE id = ? AND (id = ? OR version_of = ?)', [d.file_id, proof.file_id, proof.file_id]);
  if (!file) throw badRequest('That version does not belong to this proof');
  let parent = null;
  if (d.parent_id) {
    parent = await one('SELECT * FROM proof_comments WHERE id = ? AND proof_id = ?', [d.parent_id, proof.id]);
    if (!parent) throw badRequest('Comment not found');
    if (parent.parent_id) parent = await one('SELECT * FROM proof_comments WHERE id = ?', [parent.parent_id]);
  }
  const shape = parent ? 'none' : d.shape;
  if (shape !== 'none' && (d.x === null || d.x === undefined || d.y === null || d.y === undefined)) throw badRequest('Markup needs a position');
  if (shape === 'box' && (!d.w || !d.h)) throw badRequest('A box needs a size');
  if (shape === 'draw' && !d.path) throw badRequest('A drawing needs a path');
  const id = uuid();
  await query(
    `INSERT INTO proof_comments (id, proof_id, file_id, parent_id, user_id, body, shape, page, time_sec, x, y, w, h, path, color)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    [id, proof.id, parent ? parent.file_id : file.id, parent?.id || null, req.user.id, d.body, shape,
      parent ? parent.page : d.page ?? null, parent ? parent.time_sec : d.time_sec ?? null,
      shape === 'none' ? null : d.x, shape === 'none' ? null : d.y, shape === 'box' ? d.w : null, shape === 'box' ? d.h : null,
      shape === 'draw' ? d.path : null, shape === 'none' ? null : d.color || null],
  );
  await query('UPDATE proofs SET updated_at = NOW() WHERE id = ?', [proof.id]);
  const mentioned = await notifyMentions({ body: d.body, allowedIds: await projectAudienceIds(project), actor: req.user, where: `the proof "${proof.title}"`, link: `${link(proof)}?c=${id}` });
  const thread = parent ? (await query('SELECT DISTINCT user_id FROM proof_comments WHERE id = ? OR parent_id = ?', [parent.id, parent.id])).map((r) => r.user_id) : [];
  const reviewers = (await query('SELECT user_id FROM proof_reviewers WHERE proof_id = ?', [proof.id])).map((r) => r.user_id);
  await notify([proof.created_by, ...thread, ...(parent ? [] : reviewers)].filter((uid) => !mentioned.includes(uid)), {
    type: 'proof.comment', title: `${req.user.full_name} ${parent ? 'replied' : 'commented'} on "${proof.title}" (v${file.version})`,
    link: `${link(proof)}?c=${id}`, actorId: req.user.id, email: { body: d.body.slice(0, 500) },
  });
  changed(proof);
  const comments = await commentsOf(proof.id);
  res.status(201).json({ comment: comments.find((c) => c.id === id) });
});

async function loadComment(user, id) {
  const c = await one('SELECT * FROM proof_comments WHERE id = ?', [id]);
  if (!c) throw notFound('Comment not found');
  const { proof, project } = await loadProof(user, c.proof_id);
  return { c, proof, project };
}

router.patch('/proof-comments/:id', async (req, res) => {
  const { c, proof } = await loadComment(req.user, req.params.id);
  const d = validate(z.object({ body: z.string().trim().min(1).max(10000).optional(), resolved: z.boolean().optional() }), req.body);
  if (d.body !== undefined) {
    if (c.user_id !== req.user.id) throw forbidden('You can only edit your own comments');
    await query('UPDATE proof_comments SET body = ? WHERE id = ?', [d.body, c.id]);
  }
  if (d.resolved !== undefined) {
    if (c.parent_id) throw badRequest('Resolve the first comment of the thread');
    await query('UPDATE proof_comments SET resolved_at = ?, resolved_by = ? WHERE id = ?', [d.resolved ? new Date() : null, d.resolved ? req.user.id : null, c.id]);
  }
  changed(proof);
  res.json({ ok: true });
});

router.delete('/proof-comments/:id', async (req, res) => {
  const { c, proof, project } = await loadComment(req.user, req.params.id);
  if (c.user_id !== req.user.id && !canManageProject(req.user, project)) throw forbidden('Only the author or project manager can delete this comment');
  await query('DELETE FROM proof_comments WHERE id = ? OR parent_id = ?', [c.id, c.id]);
  changed(proof);
  res.json({ ok: true });
});

/** Called by files when a new version is uploaded: proofs of the file go back into review. */
async function onNewVersion(user, project, rootId, fileId, version) {
  const proofs = await query("SELECT * FROM proofs WHERE file_id = ? AND status <> 'closed'", [rootId]);
  for (const proof of proofs) {
    await query("UPDATE proof_reviewers SET decision = 'pending', decided_version = NULL, decided_at = NULL WHERE proof_id = ?", [proof.id]);
    await query("UPDATE proofs SET status = 'in_review' WHERE id = ?", [proof.id]);
    const reviewers = (await query('SELECT user_id FROM proof_reviewers WHERE proof_id = ?', [proof.id])).map((r) => r.user_id);
    await notify([...reviewers, proof.created_by], {
      type: 'proof.review', title: `${user.full_name} uploaded version ${version} of "${proof.title}" for review`, link: link(proof), actorId: user.id,
    });
    changed(proof);
  }
}

module.exports = router;
module.exports.onNewVersion = onNewVersion;
module.exports.proofKind = proofKind;
