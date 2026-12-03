/**
 * Local-disk file storage. Files are saved under random keys (never the user's filename),
 * and only served back through authenticated, permission-checked routes.
 * Swap `save`/`stream`/`remove` for S3/R2 in production without touching the routes.
 */
const fs = require('fs');
const path = require('path');
const multer = require('multer');
const config = require('../config');
const { uuid } = require('./ids');

fs.mkdirSync(config.uploadDir, { recursive: true });

const upload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, config.uploadDir),
    filename: (_req, _file, cb) => cb(null, uuid().replace(/-/g, '')),
  }),
  limits: { fileSize: config.maxUploadBytes, files: 10 },
});

const keyPath = (key) => {
  if (!/^[a-f0-9]{32}$/.test(key)) throw new Error('bad storage key');
  return path.join(config.uploadDir, key);
};

async function remove(key) {
  await fs.promises.unlink(keyPath(key)).catch(() => {});
}

// Only raster images are rendered inline; everything else is a download (prevents stored XSS via HTML/SVG).
const INLINE = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);

function send(res, file, { download = false } = {}) {
  const inline = !download && INLINE.has(file.mime_type);
  res.setHeader('Content-Type', inline ? file.mime_type : 'application/octet-stream');
  res.setHeader('Content-Disposition', `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(file.original_name)}`);
  res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
  res.setHeader('Cache-Control', 'private, max-age=3600');
  const p = keyPath(file.storage_key);
  if (!fs.existsSync(p)) return res.status(404).json({ error: 'File is missing from storage' });
  fs.createReadStream(p).pipe(res);
}

module.exports = { upload, remove, send };
