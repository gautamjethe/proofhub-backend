const router = require('express').Router();
const { z } = require('zod');
const { query, one, tx } = require('../db/pool');
const { validate } = require('../utils/validate');
const { badRequest, notFound } = require('../utils/errors');
const { isOwner } = require('../middleware/access');
const { uuid } = require('../utils/ids');
const { placeholders } = require('../utils/format');
const realtime = require('../realtime');
const { receive, insertFiles } = require('./files');
const { readPrefs } = require('../utils/prefs');
const { queueMail, notificationEmail } = require('../utils/mailer');

const REACTIONS = ['👍', '❤️', '😂', '🎉', '😮', '😢', '🙏', '✅'];

const MESSAGE_SELECT = `
  SELECT x.id, x.channel_id, x.user_id, x.body, x.reply_to_id, x.created_at, x.edited_at, u.full_name, u.avatar_color,
         r.body AS reply_body, ru.full_name AS reply_name
    FROM chat_messages x JOIN users u ON u.id = x.user_id
    LEFT JOIN chat_messages r ON r.id = x.reply_to_id LEFT JOIN users ru ON ru.id = r.user_id`;

/** Add attachments and grouped reactions to messages. */
async function hydrateMessages(rows) {
  if (!rows.length) return rows;
  const ids = rows.map((r) => r.id);
  const [files, reactions] = await Promise.all([
    query(`SELECT id, message_id, original_name, mime_type, size_bytes FROM files WHERE message_id IN (${placeholders(ids)}) ORDER BY created_at`, ids),
    query(`SELECT message_id, emoji, user_id FROM chat_reactions WHERE message_id IN (${placeholders(ids)}) ORDER BY created_at`, ids),
  ]);
  return rows.map((m) => {
    const grouped = [];
    for (const r of reactions.filter((x) => x.message_id === m.id)) {
      const g = grouped.find((x) => x.emoji === r.emoji);
      if (g) g.user_ids.push(r.user_id); else grouped.push({ emoji: r.emoji, user_ids: [r.user_id] });
    }
    return { ...m, attachments: files.filter((f) => f.message_id === m.id).map(({ message_id, ...f }) => f), reactions: grouped }; // eslint-disable-line no-unused-vars
  });
}

async function broadcast(channelId, event, payload) {
  const members = await query('SELECT user_id FROM chat_members WHERE channel_id = ?', [channelId]);
  for (const m of members) realtime.toUser(m.user_id, event, payload);
}

async function ensureSaved(user) {
  const key = `saved:${user.id}`;
  const existing = await one('SELECT id FROM chat_channels WHERE direct_key = ?', [key]);
  if (existing) return existing.id;
  const id = uuid();
  await tx(async (db) => {
    await db.query("INSERT INTO chat_channels (id, company_id, type, name, direct_key, created_by) VALUES (?,?,'saved','Saved messages',?,?)", [id, user.company_id, key, user.id]);
    await db.query('INSERT INTO chat_members (channel_id, user_id, last_read_at) VALUES (?,?,NOW())', [id, user.id]);
  });
  return id;
}

async function memberChannel(user, channelId) {
  const ch = await one(
    'SELECT c.* FROM chat_channels c JOIN chat_members m ON m.channel_id = c.id AND m.user_id = ? WHERE c.id = ?',
    [user.id, channelId],
  );
  if (!ch) throw notFound('Conversation not found');
  return ch;
}

/** Can these two users talk? Same company, or either is the platform owner. */
async function reachable(user, otherId) {
  const other = await one('SELECT id, company_id, role, is_active FROM users WHERE id = ?', [otherId]);
  if (!other || !other.is_active) return null;
  if (isOwner(user) || other.role === 'owner' || other.company_id === user.company_id) return other;
  return null;
}

router.get('/chat/channels', async (req, res) => {
  await ensureSaved(req.user);
  const rows = await query(
    `SELECT c.id, c.type, c.name, c.created_by, c.last_message_at, m.last_read_at,
            (SELECT COUNT(*) FROM chat_messages x WHERE x.channel_id = c.id AND x.user_id <> ? AND (m.last_read_at IS NULL OR x.created_at > m.last_read_at)) AS unread,
            (SELECT COALESCE(NULLIF(x.body, ''), '📎 Attachment') FROM chat_messages x WHERE x.channel_id = c.id ORDER BY x.created_at DESC LIMIT 1) AS last_body
       FROM chat_channels c JOIN chat_members m ON m.channel_id = c.id AND m.user_id = ?
      ORDER BY c.type = 'saved' DESC, COALESCE(c.last_message_at, c.created_at) DESC`,
    [req.user.id, req.user.id],
  );
  const ids = rows.map((r) => r.id);
  const members = ids.length
    ? await query(
      `SELECT m.channel_id, u.id, u.full_name, u.avatar_color, u.title FROM chat_members m JOIN users u ON u.id = m.user_id
        WHERE m.channel_id IN (${placeholders(ids)})`, ids)
    : [];
  const byChannel = {};
  for (const m of members) (byChannel[m.channel_id] ||= []).push({ id: m.id, full_name: m.full_name, avatar_color: m.avatar_color, title: m.title, online: realtime.isOnline(m.id) });
  res.json({
    channels: rows.map((r) => {
      const mem = byChannel[r.id] || [];
      const other = r.type === 'direct' ? mem.find((x) => x.id !== req.user.id) : null;
      return { ...r, unread: Number(r.unread), members: mem, other, name: r.type === 'direct' ? other?.full_name || 'Unknown' : r.name };
    }),
    online: realtime.onlineIds(),
  });
});

router.post('/chat/direct', async (req, res) => {
  const { user_id } = validate(z.object({ user_id: z.string() }), req.body);
  if (user_id === req.user.id) return res.json({ channel_id: await ensureSaved(req.user) });
  const other = await reachable(req.user, user_id);
  if (!other) throw badRequest('You cannot message this person');
  const key = [req.user.id, other.id].sort().join(':');
  let ch = await one('SELECT id FROM chat_channels WHERE direct_key = ?', [key]);
  if (!ch) {
    const id = uuid();
    await tx(async (db) => {
      await db.query("INSERT INTO chat_channels (id, company_id, type, direct_key, created_by) VALUES (?,?,'direct',?,?)", [id, req.user.company_id || other.company_id, key, req.user.id]);
      await db.query('INSERT INTO chat_members (channel_id, user_id, last_read_at) VALUES (?,?,NOW()),(?,?,NULL)', [id, req.user.id, id, other.id]);
    });
    ch = { id };
  }
  res.json({ channel_id: ch.id });
});

router.post('/chat/groups', async (req, res) => {
  const data = validate(z.object({ name: z.string().trim().min(1).max(120), member_ids: z.array(z.string()).min(1).max(200) }), req.body);
  const ids = [...new Set(data.member_ids.filter((id) => id !== req.user.id))];
  for (const id of ids) if (!(await reachable(req.user, id))) throw badRequest('Some members cannot be added');
  const channelId = uuid();
  await tx(async (db) => {
    await db.query("INSERT INTO chat_channels (id, company_id, type, name, created_by, last_message_at) VALUES (?,?,'group',?,?,NOW())", [channelId, req.user.company_id, data.name, req.user.id]);
    for (const id of [req.user.id, ...ids]) await db.query('INSERT INTO chat_members (channel_id, user_id) VALUES (?,?)', [channelId, id]);
  });
  for (const id of ids) realtime.toUser(id, 'chat:channel', { channelId });
  res.status(201).json({ channel_id: channelId });
});

router.get('/chat/channels/:id/messages', async (req, res) => {
  const ch = await memberChannel(req.user, req.params.id);
  const params = [ch.id];
  let extra = '';
  if (req.query.before) { extra = 'AND x.created_at < ?'; params.push(new Date(req.query.before)); }
  const rows = await hydrateMessages(await query(`${MESSAGE_SELECT} WHERE x.channel_id = ? ${extra} ORDER BY x.created_at DESC LIMIT 50`, params));
  // Read receipts for direct chats: when did the other person last read?
  const others = await query('SELECT user_id, last_read_at FROM chat_members WHERE channel_id = ? AND user_id <> ?', [ch.id, req.user.id]);
  res.json({ messages: rows.reverse(), read_state: others, has_more: rows.length === 50 });
});

/** Email members who are offline, at most once per person per channel every 30 minutes. */
const lastChatEmail = new Map();
const CHAT_EMAIL_GAP = 30 * 60 * 1000;
async function emailOfflineMembers(sender, ch, body) {
  const members = await query(
    `SELECT u.id, u.email, u.email_prefs FROM chat_members m JOIN users u ON u.id = m.user_id
      WHERE m.channel_id = ? AND u.id <> ? AND u.is_active = 1`,
    [ch.id, sender.id],
  );
  const now = Date.now();
  for (const u of members) {
    if (realtime.isOnline(u.id) || !readPrefs(u.email_prefs).chat) continue;
    const key = `${u.id}|${ch.id}`;
    if (now - (lastChatEmail.get(key) || 0) < CHAT_EMAIL_GAP) continue;
    lastChatEmail.set(key, now);
    const where = ch.type === 'direct' ? 'sent you a message' : `posted in ${ch.name || 'a group chat'}`;
    const preview = body ? (body.length > 280 ? `${body.slice(0, 280)}…` : body) : 'Shared a file';
    queueMail(notificationEmail({
      to: u.email, subject: `${sender.full_name} ${where}`, heading: `${sender.full_name} ${where}`,
      body: preview, link: `/chat?c=${ch.id}`,
    }));
  }
  if (lastChatEmail.size > 5000) for (const [k, t] of lastChatEmail) if (now - t > CHAT_EMAIL_GAP) lastChatEmail.delete(k);
}

async function createMessage(req, ch, { body, replyToId, files = [] }) {
  if (replyToId && !(await one('SELECT id FROM chat_messages WHERE id = ? AND channel_id = ?', [replyToId, ch.id]))) {
    throw badRequest('Reply target not found');
  }
  const id = uuid();
  await query('INSERT INTO chat_messages (id, channel_id, user_id, body, reply_to_id) VALUES (?,?,?,?,?)', [id, ch.id, req.user.id, body, replyToId || null]);
  if (files.length) await insertFiles(files, { company_id: ch.company_id, channel_id: ch.id, message_id: id, uploaded_by: req.user.id });
  await query('UPDATE chat_channels SET last_message_at = NOW() WHERE id = ?', [ch.id]);
  await query('UPDATE chat_members SET last_read_at = NOW(3) WHERE channel_id = ? AND user_id = ?', [ch.id, req.user.id]);
  const [message] = await hydrateMessages(await query(`${MESSAGE_SELECT} WHERE x.id = ?`, [id]));
  // Members get the message in their personal room so unread badges update even when the chat is closed.
  await broadcast(ch.id, 'chat:message', message);
  if (ch.type !== 'saved') emailOfflineMembers(req.user, ch, body).catch((err) => console.error('chat email failed:', err.message));
  return message;
}

router.post('/chat/channels/:id/messages', async (req, res) => {
  const ch = await memberChannel(req.user, req.params.id);
  const data = validate(z.object({ body: z.string().trim().min(1).max(10000), reply_to_id: z.string().nullable().optional() }), req.body);
  res.status(201).json({ message: await createMessage(req, ch, { body: data.body, replyToId: data.reply_to_id }) });
});

/** Multipart message with attachments (field "files", optional "body" and "reply_to_id"). */
router.post('/chat/channels/:id/messages/upload', async (req, res) => {
  const ch = await memberChannel(req.user, req.params.id);
  const files = await receive(req, res);
  const body = String(req.body.body || '').trim().slice(0, 10000);
  if (!files.length && !body) throw badRequest('Add a message or a file');
  res.status(201).json({ message: await createMessage(req, ch, { body, replyToId: req.body.reply_to_id || null, files }) });
});

/** Toggle a reaction. */
router.post('/chat/messages/:id/reactions', async (req, res) => {
  const msg = await one('SELECT id, channel_id FROM chat_messages WHERE id = ?', [req.params.id]);
  if (!msg) throw notFound('Message not found');
  await memberChannel(req.user, msg.channel_id);
  const { emoji } = validate(z.object({ emoji: z.enum(REACTIONS) }), req.body);
  const existing = await one('SELECT 1 AS x FROM chat_reactions WHERE message_id = ? AND user_id = ? AND emoji = ?', [msg.id, req.user.id, emoji]);
  if (existing) await query('DELETE FROM chat_reactions WHERE message_id = ? AND user_id = ? AND emoji = ?', [msg.id, req.user.id, emoji]);
  else await query('INSERT INTO chat_reactions (message_id, user_id, emoji) VALUES (?,?,?)', [msg.id, req.user.id, emoji]);
  const [hydrated] = await hydrateMessages([{ id: msg.id }]);
  await broadcast(msg.channel_id, 'chat:reaction', { messageId: msg.id, channelId: msg.channel_id, reactions: hydrated.reactions });
  res.json({ reactions: hydrated.reactions });
});

router.post('/chat/channels/:id/read', async (req, res) => {
  const ch = await memberChannel(req.user, req.params.id);
  await query('UPDATE chat_members SET last_read_at = NOW(3) WHERE channel_id = ? AND user_id = ?', [ch.id, req.user.id]);
  const members = await query('SELECT user_id FROM chat_members WHERE channel_id = ? AND user_id <> ?', [ch.id, req.user.id]);
  for (const m of members) realtime.toUser(m.user_id, 'chat:read', { channelId: ch.id, userId: req.user.id, at: new Date().toISOString() });
  res.json({ ok: true });
});

router.get('/chat/unread', async (req, res) => {
  const r = await one(
    `SELECT COUNT(*) AS n FROM chat_messages x JOIN chat_members m ON m.channel_id = x.channel_id AND m.user_id = ?
      WHERE x.user_id <> ? AND (m.last_read_at IS NULL OR x.created_at > m.last_read_at)`,
    [req.user.id, req.user.id],
  );
  res.json({ unread: Number(r.n) });
});

module.exports = router;
module.exports.memberChannel = memberChannel;
