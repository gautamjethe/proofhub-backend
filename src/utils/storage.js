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

/** Store bytes that did not come through multer (e.g. inbound email attachments); returns the storage key. */
async function saveBuffer(buffer) {
  const key = uuid().replace(/-/g, '');
  await fs.promises.writeFile(keyPath(key), buffer);
  return key;
}

async function remove(key) {
  await fs.promises.unlink(keyPath(key)).catch(() => {});
}

// Only raster images and audio/video are rendered inline; everything else is a download (prevents stored XSS via HTML/SVG).
const INLINE = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp',
  'video/mp4', 'video/webm', 'video/ogg', 'video/quicktime', 'audio/mpeg', 'audio/ogg', 'audio/wav', 'audio/webm', 'audio/mp4']);

/** Stream a stored file. Honours a single byte Range so videos can seek. */
function send(res, file, { download = false, range } = {}) {
  const inline = !download && INLINE.has(file.mime_type);
  const p = keyPath(file.storage_key);
  if (!fs.existsSync(p)) return res.status(404).json({ error: 'File is missing from storage' });
  const size = fs.statSync(p).size;
  res.setHeader('Content-Type', inline ? file.mime_type : 'application/octet-stream');
  res.setHeader('Content-Disposition', `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(file.original_name)}`);
  res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', 'private, max-age=3600');
  res.setHeader('Accept-Ranges', 'bytes');
  const m = typeof range === 'string' && /^bytes=(\d*)-(\d*)$/.exec(range.trim());
  if (m && (m[1] || m[2]) && size > 0) {
    let start = m[1] ? Number(m[1]) : Math.max(0, size - Number(m[2]));
    let end = m[1] && m[2] ? Math.min(Number(m[2]), size - 1) : size - 1;
    if (start >= size || start > end) {
      res.setHeader('Content-Range', `bytes */${size}`);
      return res.status(416).end();
    }
    res.status(206);
    res.setHeader('Content-Range', `bytes ${start}-${end}/${size}`);
    res.setHeader('Content-Length', end - start + 1);
    return fs.createReadStream(p, { start, end }).pipe(res);
  }
  res.setHeader('Content-Length', size);
  fs.createReadStream(p).pipe(res);
}

module.exports = { upload, remove, send, saveBuffer };
