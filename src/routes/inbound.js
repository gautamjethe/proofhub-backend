/**
 * Email-in. An inbound-email provider posts each received email to POST /api/inbound/email.
 * Supported payloads: Mailgun and SendGrid (multipart or urlencoded), Postmark (JSON) and a
 * generic JSON shape { from, to, subject, text, html, attachments: [{ filename, content_type, content (base64) }] }.
 *
 * The sender must be an active Workhub user who can see the project. Mail to a project address
 * creates a task; replies to notification emails become discussion replies or task comments.
 */
const crypto = require('crypto');
const express = require('express');
const multer = require('multer');
const webhook = express.Router();
const router = express.Router();
const { query, one } = require('../db/pool');
const { getVisibleProject, canManageProject, projectAudienceIds, can } = require('../middleware/access');
const { withPermissions } = require('../utils/permissions');
const { forbidden, unauthorized, HttpError } = require('../utils/errors');
const { uuid } = require('../utils/ids');
const { logActivity } = require('../utils/activity');
const { notify } = require('../utils/notify');
const { notifyMentions } = require('../utils/mentions');
const { queueMail, notificationEmail } = require('../utils/mailer');
const { createTask } = require('../utils/taskFactory');
const inbound = require('../utils/inbound');
const storage = require('../utils/storage');
const throttle = require('../utils/throttle');
const realtime = require('../realtime');
const config = require('../config');

const MAX_FILES = 10;
const memoryUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: config.maxUploadBytes, files: MAX_FILES, fieldSize: 5 * 1024 * 1024 } });

function checkSecret(req) {
  if (!inbound.enabled()) throw new HttpError(404, 'Email-in is not configured');
  let given = String(req.query.secret || req.get('x-inbound-secret') || '');
  const auth = req.get('authorization') || '';
  if (!given && auth.startsWith('Basic ')) given = Buffer.from(auth.slice(6), 'base64').toString('utf8').split(':').slice(1).join(':');
  const a = crypto.createHash('sha256').update(given).digest();
  const b = crypto.createHash('sha256').update(config.inbound.secret).digest();
  if (!given || !crypto.timingSafeEqual(a, b)) throw unauthorized('Bad inbound secret');
}

const first = (...vals) => vals.find((v) => typeof v === 'string' && v.trim()) || '';

/** Turn any supported provider payload into one shape. */
function normalise(req) {
  const b = req.body || {};
  const attachments = [];
  // Postmark
  if (b.FromFull || b.TextBody !== undefined || b.HtmlBody !== undefined) {
    for (const a of b.Attachments || []) {
      if (a?.Content) attachments.push({ filename: a.Name || 'attachment', contentType: a.ContentType, buffer: Buffer.from(a.Content, 'base64') });
    }
    return {
      from: first(b.FromFull?.Email, b.From),
      recipients: inbound.addresses([b.OriginalRecipient, b.To, b.Cc, ...(b.ToFull || []).map((t) => t.Email), ...(b.CcFull || []).map((t) => t.Email)]),
      subject: b.Subject || '', text: b.TextBody || '', html: b.HtmlBody || '', stripped: b.StrippedTextReply || '',
      messageId: b.MessageID || '', attachments,
    };
  }
  // Mailgun / SendGrid / generic (multipart, urlencoded or JSON)
  for (const f of req.files || []) attachments.push({ filename: f.originalname, contentType: f.mimetype, buffer: f.buffer });
  for (const a of Array.isArray(b.attachments) ? b.attachments : []) {
    if (a?.content) attachments.push({ filename: a.filename || 'attachment', contentType: a.content_type, buffer: Buffer.from(a.content, 'base64') });
  }
  let envelopeTo = [];
  if (typeof b.envelope === 'string') { try { envelopeTo = JSON.parse(b.envelope).to || []; } catch { /* ignore */ } }
  const headers = String(b['message-headers'] || b.headers || '');
  return {
    from: first(b.sender, b.from, b.From),
    recipients: inbound.addresses([b.recipient, ...envelopeTo, b.to, b.To, b.cc, b.Cc]),
    subject: first(b.subject, b.Subject),
    text: first(b['body-plain'], b.text, b.TextBody),
    html: first(b['body-html'], b.html),
    stripped: first(b['stripped-text']),
    messageId: first(b['Message-Id'], b.message_id, (/Message-I[dD]:\s*(<[^>]+>)/.exec(headers) || [])[1]),
    attachments,
  };
}

/** Message ids seen recently, so provider retries do not post twice. */
const seen = new Map();
function alreadySeen(id) {
  if (!id) return false;
  if (seen.has(id)) return true;
  seen.set(id, Date.now());
  if (seen.size > 2000) for (const k of [...seen.keys()].slice(0, 500)) seen.delete(k);
  return false;
}

async function saveAttachments(list, extra) {
  const { insertFiles } = require('./files');
  const files = [];
  for (const a of list.slice(0, MAX_FILES)) {
    if (!a.buffer?.length || a.buffer.length > config.maxUploadBytes) continue;
    const key = await storage.saveBuffer(a.buffer);
    // insertFiles expects multer-style fields; the latin1 round trip matches what multer does with names.
    files.push({ originalname: Buffer.from(String(a.filename).slice(0, 255), 'utf8').toString('latin1'), mimetype: a.contentType || 'application/octet-stream', size: a.buffer.length, filename: key });
  }
  if (files.length) await insertFiles(files, extra);
  return files.length;
}

function bounce(user, reason) {
  if (!user || throttle.hit(`bounce:${user.id}`, 5, 60 * 60 * 1000)) return;
  queueMail(notificationEmail({
    to: user.email, subject: 'Your email could not be posted to Workhub', heading: 'Your email could not be posted',
    body: reason, link: null,
  }));
}

async function senderUser(address) {
  if (!address) return null;
  const u = await one(
    `SELECT u.id, u.company_id, u.full_name, u.email, u.role, u.role_id, u.avatar_color, c.status AS company_status
       FROM users u LEFT JOIN companies c ON c.id = u.company_id WHERE LOWER(u.email) = ? AND u.is_active = 1`, [address.toLowerCase()]);
  if (!u) return null;
  if (u.role !== 'owner' && u.company_status && u.company_status !== 'active') return null;
  return withPermissions(u);
}

async function canSee(user, projectId) {
  try { return await getVisibleProject(user, projectId); } catch { return null; }
}

async function createTaskByEmail(user, target, mail) {
  const project = await one('SELECT * FROM projects WHERE inbound_token = ?', [target.token]);
  const visible = project && (await canSee(user, project.id));
  if (!visible) return { error: 'That project address is not valid for your account.' };
  if (project.archived_at) return { error: `The project "${project.title}" is archived.` };
  if (!can(user, 'tasks.create')) return { error: 'Your role doesn\'t allow creating tasks.' };
  if (!can(user, 'files.upload')) mail = { ...mail, attachments: [] };
  const text = (mail.text || inbound.htmlToText(mail.html)).trim();
  const title = inbound.cleanSubject(mail.subject) || `Email from ${user.full_name}`;
  const task = await createTask({
    project, title, description: text ? text.slice(0, 20000) : null, creator: user, via: 'email',
  });
  if (mail.attachments.length) {
    const commentId = uuid();
    await query('INSERT INTO task_comments (id, task_id, user_id, body) VALUES (?,?,?,?)', [commentId, task.id, user.id, 'Attachments from the original email']);
    await saveAttachments(mail.attachments, { company_id: project.company_id, project_id: project.id, task_comment_id: commentId, uploaded_by: user.id });
  }
  return { created: 'task', id: task.id, project_id: project.id };
}

async function replyToDiscussion(user, id, body, mail) {
  const d = await one('SELECT * FROM discussions WHERE id = ?', [id]);
  const project = d && (await canSee(user, d.project_id));
  if (!project) return { error: 'You can no longer reply to that discussion.' };
  if (!can(user, 'comments.post')) return { error: 'Your role doesn\'t allow replying.' };
  if (!can(user, 'files.upload')) mail = { ...mail, attachments: [] };
  const commentId = uuid();
  await query('INSERT INTO discussion_comments (id, discussion_id, user_id, body) VALUES (?,?,?,?)', [commentId, d.id, user.id, body || 'Shared files by email']);
  await query('UPDATE discussions SET last_reply_at = NOW() WHERE id = ?', [d.id]);
  await saveAttachments(mail.attachments, { company_id: project.company_id, project_id: project.id, discussion_comment_id: commentId, uploaded_by: user.id });
  await logActivity({ companyId: project.company_id, projectId: project.id, userId: user.id, entityType: 'discussion', entityId: d.id, action: 'discussion.replied', summary: `Replied to "${d.title}" by email` });
  const link = `/projects/${project.id}/discussions?d=${d.id}`;
  const participants = (await query('SELECT DISTINCT user_id FROM discussion_comments WHERE discussion_id = ?', [d.id])).map((r) => r.user_id);
  const mentioned = await notifyMentions({ body, allowedIds: await projectAudienceIds(project), actor: user, where: `a reply to "${d.title}"`, link });
  await notify([d.created_by, ...participants].filter((uid) => !mentioned.includes(uid)), { type: 'discussion', title: `${user.full_name} replied to "${d.title}"`, link, actorId: user.id, email: { body: body.slice(0, 500) } });
  realtime.toProject(project.id, 'discussion:comment', { projectId: project.id, discussionId: d.id });
  realtime.toProject(project.id, 'module:changed', { projectId: project.id, kind: 'discussions' });
  return { created: 'discussion_comment', id: commentId };
}

async function commentOnTask(user, id, body, mail) {
  const task = await one('SELECT * FROM tasks WHERE id = ?', [id]);
  const project = task && (await canSee(user, task.project_id));
  if (!project) return { error: 'You can no longer comment on that task.' };
  if (!can(user, 'comments.post')) return { error: 'Your role doesn\'t allow commenting.' };
  if (!can(user, 'files.upload')) mail = { ...mail, attachments: [] };
  const commentId = uuid();
  await query('INSERT INTO task_comments (id, task_id, user_id, body) VALUES (?,?,?,?)', [commentId, task.id, user.id, body || 'Shared files by email']);
  await saveAttachments(mail.attachments, { company_id: project.company_id, project_id: project.id, task_comment_id: commentId, uploaded_by: user.id });
  await query('INSERT IGNORE INTO task_followers (task_id, user_id) VALUES (?,?)', [task.id, user.id]);
  await logActivity({ companyId: project.company_id, projectId: project.id, userId: user.id, entityType: 'task', entityId: task.id, action: 'task.commented', summary: `Commented on "${task.title}" by email` });
  const link = `/projects/${project.id}/tasks?task=${task.id}`;
  const mentioned = await notifyMentions({ body, allowedIds: await projectAudienceIds(project), actor: user, where: `a comment on "${task.title}"`, link });
  const watchers = (await query(
    `SELECT user_id FROM task_followers WHERE task_id = ? UNION SELECT user_id FROM task_assignees WHERE task_id = ?`, [task.id, task.id])).map((r) => r.user_id);
  await notify([task.created_by, ...watchers].filter((uid) => !mentioned.includes(uid)), { type: 'task.comment', title: `${user.full_name} commented on "${task.title}"`, link, actorId: user.id, email: { body: body.slice(0, 500) } });
  realtime.toProject(project.id, 'task:changed', { projectId: project.id, taskId: task.id });
  return { created: 'task_comment', id: commentId };
}

/** Handle one normalised email. Exported for tests. */
async function handleMail(mail) {
  const fromAddr = inbound.addresses(mail.from)[0];
  if (!fromAddr || fromAddr.endsWith(`@${config.inbound.domain}`)) return { ignored: 'sender' };
  if (alreadySeen(mail.messageId)) return { ignored: 'duplicate' };
  const targets = mail.recipients.map(inbound.parseAddress).filter(Boolean);
  const user = await senderUser(fromAddr);
  if (!targets.length) {
    bounce(user, 'The address you wrote to is not a valid Workhub address. Reply addresses only work for the discussion or task they came from.');
    return { ignored: 'recipient' };
  }
  // Unknown senders get no reply, so spoofed mail cannot be used to send mail to others.
  if (!user) return { ignored: 'unknown sender' };
  if (throttle.hit(`email-in:${user.id}`, 60, 60 * 60 * 1000)) return { ignored: 'rate limited' };
  const target = targets[0];
  let result;
  if (target.type === 'project') {
    result = await createTaskByEmail(user, target, mail);
  } else {
    const body = (mail.stripped || inbound.stripQuoted(mail.text || inbound.htmlToText(mail.html))).slice(0, 20000).trim();
    if (!body && !mail.attachments.length) return { ignored: 'empty' };
    result = target.kind === 'discussion' ? await replyToDiscussion(user, target.id, body, mail) : await commentOnTask(user, target.id, body, mail);
  }
  if (result.error) bounce(user, result.error);
  return result;
}

webhook.post('/email',
  (req, _res, next) => { try { checkSecret(req); next(); } catch (err) { next(err); } },
  (req, res, next) => (req.is('multipart/form-data') ? memoryUpload.any()(req, res, next) : next()),
  express.json({ limit: '40mb' }),
  express.urlencoded({ extended: false, limit: '40mb' }),
  async (req, res) => {
    const result = await handleMail(normalise(req));
    if (result.ignored) console.log(`email-in ignored (${result.ignored})`);
    // Always 200 for a well-formed delivery: providers retry anything else.
    res.json({ ok: true, ...result });
  });

/* ---------------- Project address (signed-in) ---------------- */

router.get('/projects/:projectId/email-in', async (req, res) => {
  const project = await getVisibleProject(req.user, req.params.projectId);
  if (!inbound.enabled()) return res.json({ enabled: false, address: null, can_rotate: false });
  let token = project.inbound_token;
  if (!token) {
    token = crypto.randomBytes(10).toString('hex');
    await query('UPDATE projects SET inbound_token = ? WHERE id = ? AND inbound_token IS NULL', [token, project.id]);
    token = (await one('SELECT inbound_token FROM projects WHERE id = ?', [project.id])).inbound_token;
  }
  res.json({ enabled: true, address: inbound.projectAddress(token), can_rotate: canManageProject(req.user, project) });
});

router.post('/projects/:projectId/email-in/rotate', async (req, res) => {
  const project = await getVisibleProject(req.user, req.params.projectId);
  if (!canManageProject(req.user, project)) throw forbidden('Only admins or the project manager can change the address');
  if (!inbound.enabled()) throw new HttpError(400, 'Email-in is not configured');
  const token = crypto.randomBytes(10).toString('hex');
  await query('UPDATE projects SET inbound_token = ? WHERE id = ?', [token, project.id]);
  res.json({ enabled: true, address: inbound.projectAddress(token), can_rotate: true });
});

module.exports = router;
module.exports.webhook = webhook;
module.exports.handleMail = handleMail;
module.exports.normalise = normalise;
