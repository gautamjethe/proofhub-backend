/** Project files and the authenticated download endpoint shared with chat attachments. */
const router = require('express').Router();
const { z } = require('zod');
const { query, one } = require('../db/pool');
const { validate } = require('../utils/validate');
const { badRequest, forbidden, notFound, HttpError } = require('../utils/errors');
const { getVisibleProject, canManageProject, can, assertCan } = require('../middleware/access');
const { uuid } = require('../utils/ids');
const storage = require('../utils/storage');
const { logActivity } = require('../utils/activity');
const { moveToTrash } = require('../utils/trash');
const realtime = require('../realtime');
const config = require('../config');

/** Run multer after the permission check, so unauthorized uploads never touch the disk. */
function receive(req, res, field = 'files') {
  return new Promise((resolve, reject) => {
    storage.upload.array(field, 10)(req, res, (err) => {
      if (!err) return resolve(req.files || []);
      if (err.code === 'LIMIT_FILE_SIZE') return reject(new HttpError(413, `Files must be under ${Math.round(config.maxUploadBytes / 1048576)} MB`));
      if (err.code === 'LIMIT_FILE_COUNT' || err.code === 'LIMIT_UNEXPECTED_FILE') return reject(badRequest('Upload at most 10 files at a time'));
      reject(err);
    });
  });
}

/** Multer decodes the filename as latin1; restore UTF-8 and strip path parts. */
const cleanName = (n) => Buffer.from(n, 'latin1').toString('utf8').replace(/[\\/]/g, '_').slice(0, 255) || 'file';

async function insertFiles(files, extra) {
  const ids = [];
  for (const f of files) {
    const id = uuid();
    await query(
      `INSERT INTO files (id, company_id, project_id, channel_id, message_id, task_comment_id, discussion_id, discussion_comment_id,
                          folder, original_name, mime_type, size_bytes, storage_key, uploaded_by, version_of, version, version_note)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [id, extra.company_id || null, extra.project_id || null, extra.channel_id || null, extra.message_id || null,
        extra.task_comment_id || null, extra.discussion_id || null, extra.discussion_comment_id || null, extra.folder || null,
        cleanName(f.originalname), (f.mimetype || 'application/octet-stream').slice(0, 120), f.size, f.filename, extra.uploaded_by,
        extra.version_of || null, extra.version || 1, extra.version_note || null],
    );
    ids.push(id);
  }
  return ids;
}

const ATTACHMENT_FREE = 'f.task_comment_id IS NULL AND f.discussion_id IS NULL AND f.discussion_comment_id IS NULL';

/** Current versions of the project's files (comment attachments live on their comments). */
router.get('/projects/:projectId/files', async (req, res) => {
  const project = await getVisibleProject(req.user, req.params.projectId);
  const rows = await query(
    `SELECT f.id, COALESCE(f.version_of, f.id) AS root_id, f.version, f.folder, f.original_name, f.mime_type, f.size_bytes,
            f.uploaded_by, f.created_at, u.full_name, u.avatar_color,
            (SELECT COUNT(*) FROM files v WHERE COALESCE(v.version_of, v.id) = COALESCE(f.version_of, f.id)) AS version_count,
            (SELECT p.id FROM proofs p WHERE p.file_id = COALESCE(f.version_of, f.id) ORDER BY p.created_at DESC LIMIT 1) AS proof_id,
            (SELECT p.status FROM proofs p WHERE p.file_id = COALESCE(f.version_of, f.id) ORDER BY p.created_at DESC LIMIT 1) AS proof_status,
            (SELECT a.status FROM approvals a WHERE a.file_id = COALESCE(f.version_of, f.id) ORDER BY a.created_at DESC LIMIT 1) AS approval_status
       FROM files f LEFT JOIN users u ON u.id = f.uploaded_by
      WHERE f.project_id = ? AND f.is_current = 1 AND ${ATTACHMENT_FREE}
      ORDER BY f.created_at DESC`, [project.id]);
  const canManage = canManageProject(req.user, project);
  res.json({ files: rows.map((f) => ({ ...f, can_delete: canManage || f.uploaded_by === req.user.id })) });
});

router.post('/projects/:projectId/files', async (req, res) => {
  assertCan(req.user, 'files.upload');
  const project = await getVisibleProject(req.user, req.params.projectId);
  if (project.archived_at) throw badRequest('Project is archived');
  const files = await receive(req, res);
  if (!files.length) throw badRequest('Choose at least one file');
  const folder = typeof req.body.folder === 'string' && req.body.folder.trim() ? req.body.folder.trim().slice(0, 120) : null;
  const ids = await insertFiles(files, { company_id: project.company_id, project_id: project.id, folder, uploaded_by: req.user.id });
  await logActivity({
    companyId: project.company_id, projectId: project.id, userId: req.user.id, entityType: 'file', entityId: ids[0], action: 'file.uploaded',
    summary: files.length === 1 ? `Uploaded ${cleanName(files[0].originalname)}` : `Uploaded ${files.length} files`,
  });
  realtime.toProject(project.id, 'module:changed', { projectId: project.id, kind: 'files' });
  res.status(201).json({ ids });
});

async function loadFile(user, id) {
  const file = await one('SELECT * FROM files WHERE id = ?', [id]);
  if (!file) throw notFound('File not found');
  if (file.project_id) return { file, project: await getVisibleProject(user, file.project_id) };
  if (file.channel_id) {
    const member = await one('SELECT 1 AS ok FROM chat_members WHERE channel_id = ? AND user_id = ?', [file.channel_id, user.id]);
    if (!member) throw notFound('File not found');
    return { file, project: null };
  }
  throw notFound('File not found');
}

router.get('/files/:id/download', async (req, res) => {
  const { file } = await loadFile(req.user, req.params.id);
  storage.send(res, file, { download: req.query.download === '1', range: req.headers.range });
});

const rootOf = (file) => file.version_of || file.id;

/** Every version of a file, newest first. */
async function fileVersions(rootId) {
  return query(
    `SELECT f.id, f.version, f.is_current, f.original_name, f.mime_type, f.size_bytes, f.version_note, f.uploaded_by, f.created_at,
            u.full_name, u.avatar_color
       FROM files f LEFT JOIN users u ON u.id = f.uploaded_by
      WHERE f.id = ? OR f.version_of = ? ORDER BY f.version DESC`, [rootId, rootId]);
}

router.get('/files/:id/versions', async (req, res) => {
  const { file, project } = await loadFile(req.user, req.params.id);
  if (!project) throw notFound('File not found');
  res.json({ root_id: rootOf(file), versions: await fileVersions(rootOf(file)) });
});

/** Upload a new version (field "file", optional "note"). The previous versions stay downloadable. */
router.post('/files/:id/versions', async (req, res) => {
  assertCan(req.user, 'files.upload');
  const { file, project } = await loadFile(req.user, req.params.id);
  if (!project) throw notFound('File not found');
  if (project.archived_at) throw badRequest('Project is archived');
  if (file.task_comment_id || file.discussion_id || file.discussion_comment_id) throw badRequest('Comment attachments cannot be versioned');
  const files = await receive(req, res, 'file');
  if (files.length !== 1) throw badRequest('Choose one file');
  const version = await addVersion(req.user, project, file, files[0], typeof req.body.note === 'string' ? req.body.note.trim().slice(0, 500) : null);
  res.status(201).json(version);
});

async function addVersion(user, project, file, upload, note) {
  const rootId = rootOf(file);
  const root = file.version_of ? await one('SELECT * FROM files WHERE id = ?', [rootId]) : file;
  const max = await one('SELECT MAX(version) AS v FROM files WHERE id = ? OR version_of = ?', [rootId, rootId]);
  const version = (max?.v || 1) + 1;
  const [id] = await insertFiles([upload], {
    company_id: project.company_id, project_id: project.id, folder: root.folder, uploaded_by: user.id,
    version_of: rootId, version, version_note: note,
  });
  await query('UPDATE files SET is_current = 0 WHERE (id = ? OR version_of = ?) AND id <> ?', [rootId, rootId, id]);
  await logActivity({
    companyId: project.company_id, projectId: project.id, userId: user.id, entityType: 'file', entityId: id, action: 'file.versioned',
    summary: `Uploaded version ${version} of ${root.original_name}`,
  });
  realtime.toProject(project.id, 'module:changed', { projectId: project.id, kind: 'files' });
  // Proofs of this file go back into review on the new version.
  await require('./proofs').onNewVersion(user, project, rootId, id, version);
  return { id, root_id: rootId, version };
}

/** Make an older version current again (copies it as the newest version, keeping history linear). */
router.post('/files/:id/restore', async (req, res) => {
  assertCan(req.user, 'files.upload');
  const { file, project } = await loadFile(req.user, req.params.id);
  if (!project) throw notFound('File not found');
  if (file.is_current) throw badRequest('This is already the current version');
  if (file.uploaded_by !== req.user.id && !canManageProject(req.user, project)) {
    const current = await one('SELECT uploaded_by FROM files WHERE (id = ? OR version_of = ?) AND is_current = 1', [rootOf(file), rootOf(file)]);
    if (current?.uploaded_by !== req.user.id) throw forbidden('Only the uploader or project manager can restore versions');
  }
  const fs = require('fs');
  const path = require('path');
  const key = uuid().replace(/-/g, '');
  await fs.promises.copyFile(path.join(config.uploadDir, file.storage_key), path.join(config.uploadDir, key));
  const result = await addVersion(req.user, project, file,
    { originalname: Buffer.from(file.original_name, 'utf8').toString('latin1'), mimetype: file.mime_type, size: file.size_bytes, filename: key },
    `Restored version ${file.version}`);
  res.status(201).json(result);
});

router.patch('/files/:id', async (req, res) => {
  const { file, project } = await loadFile(req.user, req.params.id);
  if (!project) throw forbidden();
  if (file.uploaded_by !== req.user.id && !canManageProject(req.user, project)) throw forbidden('Only the uploader or project manager can change this file');
  const d = validate(z.object({ original_name: z.string().trim().min(1).max(255).optional(), folder: z.string().trim().max(120).nullable().optional() }), req.body);
  const keys = Object.keys(d);
  if (keys.length) await query(`UPDATE files SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`, [...keys.map((k) => d[k] || null), file.id]);
  realtime.toProject(project.id, 'module:changed', { projectId: project.id, kind: 'files' });
  res.json({ ok: true });
});

router.delete('/files/:id', async (req, res) => {
  const { file, project } = await loadFile(req.user, req.params.id);
  if (!project) throw forbidden();
  if (file.uploaded_by !== req.user.id && !canManageProject(req.user, project)) throw forbidden('Only the uploader or project manager can delete this file');
  // Deleting a file deletes all of its versions and its proofs.
  const group = await query('SELECT id FROM files WHERE id = ? OR version_of = ? ORDER BY version', [rootOf(file), rootOf(file)]);
  const trashId = await moveToTrash({ table: 'files', ids: group.map((g) => g.id), type: 'file', title: file.original_name, companyId: project.company_id, projectId: project.id, userId: req.user.id });
  await logActivity({ companyId: project.company_id, projectId: project.id, userId: req.user.id, entityType: 'file', entityId: file.id, action: 'file.deleted', summary: `Deleted ${file.original_name}` });
  realtime.toProject(project.id, 'module:changed', { projectId: project.id, kind: 'files' });
  realtime.toProject(project.id, 'module:changed', { projectId: project.id, kind: 'proofs' });
  res.json({ ok: true, trash_id: trashId });
});

/** Attachments grouped by the comment/discussion column they belong to: { [ownerId]: File[] } */
async function attachmentsFor(column, ids) {
  if (!['task_comment_id', 'discussion_id', 'discussion_comment_id'].includes(column)) throw new Error('bad column');
  const out = {};
  if (!ids.length) return out;
  const rows = await query(
    `SELECT id, ${column} AS owner_id, original_name, mime_type, size_bytes, uploaded_by FROM files
      WHERE ${column} IN (${ids.map(() => '?').join(',')}) ORDER BY created_at`, ids);
  for (const r of rows) (out[r.owner_id] ||= []).push({ id: r.id, original_name: r.original_name, mime_type: r.mime_type, size_bytes: r.size_bytes, uploaded_by: r.uploaded_by });
  return out;
}

/** Delete attachments owned by these comments/discussions (rows and stored bytes). */
async function removeAttachments(column, ids) {
  if (!['task_comment_id', 'discussion_id', 'discussion_comment_id'].includes(column)) throw new Error('bad column');
  if (!ids.length) return;
  const rows = await query(`SELECT id, storage_key FROM files WHERE ${column} IN (${ids.map(() => '?').join(',')})`, ids);
  if (!rows.length) return;
  await query(`DELETE FROM files WHERE id IN (${rows.map(() => '?').join(',')})`, rows.map((r) => r.id));
  for (const r of rows) await storage.remove(r.storage_key);
}

/** For endpoints that take JSON or multipart (field "files"): returns uploaded files, [] for JSON. */
async function maybeReceive(req, res) {
  if (!req.is('multipart/form-data')) return [];
  assertCan(req.user, 'files.upload', 'Your role doesn\'t allow attaching files');
  return receive(req, res);
}

module.exports = router;
module.exports.receive = receive;
module.exports.insertFiles = insertFiles;
module.exports.loadFile = loadFile;
module.exports.fileVersions = fileVersions;
module.exports.attachmentsFor = attachmentsFor;
module.exports.removeAttachments = removeAttachments;
module.exports.maybeReceive = maybeReceive;
