/** Project files and the authenticated download endpoint shared with chat attachments. */
const router = require('express').Router();
const { z } = require('zod');
const { query, one } = require('../db/pool');
const { validate } = require('../utils/validate');
const { badRequest, forbidden, notFound, HttpError } = require('../utils/errors');
const { getVisibleProject, canManageProject } = require('../middleware/access');
const { uuid } = require('../utils/ids');
const storage = require('../utils/storage');
const { logActivity } = require('../utils/activity');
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
      `INSERT INTO files (id, company_id, project_id, channel_id, message_id, folder, original_name, mime_type, size_bytes, storage_key, uploaded_by)
       VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
      [id, extra.company_id || null, extra.project_id || null, extra.channel_id || null, extra.message_id || null, extra.folder || null,
        cleanName(f.originalname), (f.mimetype || 'application/octet-stream').slice(0, 120), f.size, f.filename, extra.uploaded_by],
    );
    ids.push(id);
  }
  return ids;
}

router.get('/projects/:projectId/files', async (req, res) => {
  const project = await getVisibleProject(req.user, req.params.projectId);
  const rows = await query(
    `SELECT f.id, f.folder, f.original_name, f.mime_type, f.size_bytes, f.uploaded_by, f.created_at, u.full_name, u.avatar_color
       FROM files f LEFT JOIN users u ON u.id = f.uploaded_by WHERE f.project_id = ? ORDER BY f.created_at DESC`, [project.id]);
  const canManage = canManageProject(req.user, project);
  res.json({ files: rows.map((f) => ({ ...f, can_delete: canManage || f.uploaded_by === req.user.id })) });
});

router.post('/projects/:projectId/files', async (req, res) => {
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
  storage.send(res, file, { download: req.query.download === '1' });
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
  await query('DELETE FROM files WHERE id = ?', [file.id]);
  await storage.remove(file.storage_key);
  await logActivity({ companyId: project.company_id, projectId: project.id, userId: req.user.id, entityType: 'file', entityId: file.id, action: 'file.deleted', summary: `Deleted ${file.original_name}` });
  realtime.toProject(project.id, 'module:changed', { projectId: project.id, kind: 'files' });
  res.json({ ok: true });
});

module.exports = router;
module.exports.receive = receive;
module.exports.insertFiles = insertFiles;
