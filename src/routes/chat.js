const router = require('express').Router();
const { z } = require('zod');
const { query, one, tx } = require('../db/pool');
const { validate } = require('../utils/validate');
const { badRequest, notFound, forbidden } = require('../utils/errors');
const { isOwner, isExternal, can, assertCan } = require('../middleware/access');
const { uuid } = require('../utils/ids');
const { placeholders } = require('../utils/format');
const realtime = require('../realtime');
const { receive, insertFiles } = require('./files');
const { readPrefs } = require('../utils/prefs');
const { notifyMentions, plainText, mentionedIds } = require('../utils/mentions');
const { notify } = require('../utils/notify');
const storage = require('../utils/storage');
const { queueMail, notificationEmail } = require('../utils/mailer');

const REACTIONS = ['👍', '❤️', '😂', '🎉', '😮', '😢', '🙏', '✅'];

const MESSAGE_SELECT = `
  SELECT x.id, x.channel_id, x.user_id, x.body, x.reply_to_id, x.thread_root_id, x.created_at, x.edited_at, x.deleted_at,
         x.pinned_at, x.pinned_by, pu.full_name AS pinned_by_name, u.full_name, u.avatar_color,
         IF(r.deleted_at IS NULL, r.body, '') AS reply_body, ru.full_name AS reply_name,
         (SELECT COUNT(*) FROM chat_messages t WHERE t.thread_root_id = x.id AND t.deleted_at IS NULL) AS thread_count,
         (SELECT MAX(t.created_at) FROM chat_messages t WHERE t.thread_root_id = x.id AND t.deleted_at IS NULL) AS thread_last_at
    FROM chat_messages x JOIN users u ON u.id = x.user_id
    LEFT JOIN users pu ON pu.id = x.pinned_by
    LEFT JOIN chat_messages r ON r.id = x.reply_to_id LEFT JOIN users ru ON ru.id = r.user_id`;

/** Messages visible in the main timeline (thread replies live in their thread). */
const TOP_LEVEL = 'x.thread_root_id IS NULL';

/** Add attachments and grouped reactions to messages; deleted messages keep only their place. */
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
    const out = {
      ...m, thread_count: Number(m.thread_count || 0), deleted: !!m.deleted_at, pinned: !!m.pinned_at,
      attachments: files.filter((f) => f.message_id === m.id).map(({ message_id, ...f }) => f), // eslint-disable-line no-unused-vars
      reactions: grouped,
    };
    if (out.deleted) Object.assign(out, { body: '', attachments: [], reactions: [], pinned: false });
    return out;
  });
}

async function messageById(id) {
  const [m] = await hydrateMessages(await query(`${MESSAGE_SELECT} WHERE x.id = ?`, [id]));
  return m || null;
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

/**
 * Can these two users talk? Same company (or either is the platform owner). Clients, guests and people who can't
 * see the company directory only reach people they share a project with.
 */
async function reachable(user, otherId) {
  const other = await one('SELECT id, company_id, role, is_active FROM users WHERE id = ?', [otherId]);
  if (!other || !other.is_active) return null;
  if (isOwner(user) || other.role === 'owner') return other;
  if (other.company_id !== user.company_id) return null;
  if (!isExternal(user) && !isExternal(other) && can(user, 'people.view')) return other;
  const shared = await one(
    `SELECT 1 AS x FROM project_members a JOIN project_members b ON b.project_id = a.project_id
      WHERE a.user_id = ? AND b.user_id = ? LIMIT 1`, [user.id, other.id]);
  return shared ? other : null;
}

// Chat needs the "Use chat" permission.
router.use('/chat', (req, _res, next) => {
  assertCan(req.user, 'chat.use', 'Your role doesn\'t include chat');
  next();
});

router.get('/chat/channels', async (req, res) => {
  await ensureSaved(req.user);
  const rows = await query(
    `SELECT c.id, c.type, c.name, c.created_by, c.last_message_at, m.last_read_at,
            (SELECT COUNT(*) FROM chat_messages x WHERE x.channel_id = c.id AND x.user_id <> ? AND ${TOP_LEVEL} AND x.deleted_at IS NULL
               AND (m.last_read_at IS NULL OR x.created_at > m.last_read_at)) AS unread,
            (SELECT IF(x.deleted_at IS NOT NULL, 'Message deleted', COALESCE(NULLIF(x.body, ''), '📎 Attachment')) FROM chat_messages x
              WHERE x.channel_id = c.id AND ${TOP_LEVEL} ORDER BY x.created_at DESC LIMIT 1) AS last_body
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
  const rows = await hydrateMessages(await query(`${MESSAGE_SELECT} WHERE x.channel_id = ? AND ${TOP_LEVEL} ${extra} ORDER BY x.created_at DESC LIMIT 50`, params));
  // Read receipts for direct chats: when did the other person last read?
  const others = await query('SELECT user_id, last_read_at FROM chat_members WHERE channel_id = ? AND user_id <> ?', [ch.id, req.user.id]);
  res.json({ messages: rows.reverse(), read_state: others, has_more: rows.length === 50 });
});

/** Email members who are offline, at most once per person per channel every 30 minutes. */
const lastChatEmail = new Map();
const CHAT_EMAIL_GAP = 30 * 60 * 1000;
async function emailOfflineMembers(sender, ch, body, skip = []) {
  const members = await query(
    `SELECT u.id, u.email, u.email_prefs FROM chat_members m JOIN users u ON u.id = m.user_id
      WHERE m.channel_id = ? AND u.id <> ? AND u.is_active = 1`,
    [ch.id, sender.id],
  );
  const now = Date.now();
  for (const u of members) {
    if (skip.includes(u.id) || realtime.isOnline(u.id) || !readPrefs(u.email_prefs).chat) continue;
    const key = `${u.id}|${ch.id}`;
    if (now - (lastChatEmail.get(key) || 0) < CHAT_EMAIL_GAP) continue;
    lastChatEmail.set(key, now);
    const where = ch.type === 'direct' ? 'sent you a message' : `posted in ${ch.name || 'a group chat'}`;
    const text = plainText(body);
    const preview = text ? (text.length > 280 ? `${text.slice(0, 280)}…` : text) : 'Shared a file';
    queueMail(notificationEmail({
      to: u.email, subject: `${sender.full_name} ${where}`, heading: `${sender.full_name} ${where}`,
      body: preview, link: `/chat?c=${ch.id}`,
    }));
  }
  if (lastChatEmail.size > 5000) for (const [k, t] of lastChatEmail) if (now - t > CHAT_EMAIL_GAP) lastChatEmail.delete(k);
}

async function createMessage(req, ch, { body, replyToId, threadRootId, files = [] }) {
  if (replyToId && !(await one('SELECT id FROM chat_messages WHERE id = ? AND channel_id = ?', [replyToId, ch.id]))) {
    throw badRequest('Reply target not found');
  }
  let root = null;
  if (threadRootId) {
    root = await one('SELECT id, user_id, thread_root_id, deleted_at FROM chat_messages WHERE id = ? AND channel_id = ?', [threadRootId, ch.id]);
    if (!root || root.thread_root_id) throw badRequest('Thread not found');
    if (root.deleted_at) throw badRequest('This message was deleted');
  }
  const id = uuid();
  await query('INSERT INTO chat_messages (id, channel_id, user_id, body, reply_to_id, thread_root_id) VALUES (?,?,?,?,?,?)',
    [id, ch.id, req.user.id, body, replyToId || null, root?.id || null]);
  if (files.length) await insertFiles(files, { company_id: ch.company_id, channel_id: ch.id, message_id: id, uploaded_by: req.user.id });
  if (!root) {
    await query('UPDATE chat_channels SET last_message_at = NOW() WHERE id = ?', [ch.id]);
    await query('UPDATE chat_members SET last_read_at = NOW(3) WHERE channel_id = ? AND user_id = ?', [ch.id, req.user.id]);
  }
  const message = await messageById(id);
  // Members get the message in their personal room so unread badges update even when the chat is closed.
  await broadcast(ch.id, 'chat:message', message);
  if (root) {
    // The root's new reply count, for everyone's timeline.
    await broadcast(ch.id, 'chat:updated', await messageById(root.id));
  }
  if (ch.type !== 'saved') {
    const members = (await query('SELECT user_id FROM chat_members WHERE channel_id = ?', [ch.id])).map((r) => r.user_id);
    const mentioned = ch.type === 'group'
      ? await notifyMentions({ body, allowedIds: members, actor: req.user, where: ch.name || 'a group chat', link: `/chat?c=${ch.id}&thread=${root?.id || ''}` })
      : [];
    if (root) {
      // Thread replies notify the people in the thread, not the whole channel.
      const inThread = (await query('SELECT DISTINCT user_id FROM chat_messages WHERE thread_root_id = ? OR id = ?', [root.id, root.id])).map((r) => r.user_id);
      const text = plainText(body);
      await notify(inThread.filter((uid) => members.includes(uid) && !mentioned.includes(uid)), {
        type: 'chat.thread', title: `${req.user.full_name} replied in a thread${ch.type === 'group' ? ` in ${ch.name}` : ''}`,
        link: `/chat?c=${ch.id}&thread=${root.id}`, actorId: req.user.id, email: { body: text ? text.slice(0, 280) : 'Shared a file' },
      });
    } else {
      emailOfflineMembers(req.user, ch, body, mentioned).catch((err) => console.error('chat email failed:', err.message));
    }
  }
  return message;
}

router.post('/chat/channels/:id/messages', async (req, res) => {
  const ch = await memberChannel(req.user, req.params.id);
  const data = validate(z.object({
    body: z.string().trim().min(1).max(10000), reply_to_id: z.string().nullable().optional(), thread_root_id: z.string().nullable().optional(),
  }), req.body);
  res.status(201).json({ message: await createMessage(req, ch, { body: data.body, replyToId: data.reply_to_id, threadRootId: data.thread_root_id }) });
});

/** Multipart message with attachments (field "files", optional "body", "reply_to_id" and "thread_root_id"). */
router.post('/chat/channels/:id/messages/upload', async (req, res) => {
  assertCan(req.user, 'files.upload', 'Your role doesn\'t allow attaching files');
  const ch = await memberChannel(req.user, req.params.id);
  const files = await receive(req, res);
  const body = String(req.body.body || '').trim().slice(0, 10000);
  if (!files.length && !body) throw badRequest('Add a message or a file');
  res.status(201).json({ message: await createMessage(req, ch, { body, replyToId: req.body.reply_to_id || null, threadRootId: req.body.thread_root_id || null, files }) });
});

/** Load a message the user can see (as a member of its conversation). */
async function loadMessage(user, id) {
  const msg = await one('SELECT * FROM chat_messages WHERE id = ?', [id]);
  if (!msg) throw notFound('Message not found');
  const ch = await memberChannel(user, msg.channel_id);
  return { msg, ch };
}

/** Edit your own message. */
router.patch('/chat/messages/:id', async (req, res) => {
  const { msg, ch } = await loadMessage(req.user, req.params.id);
  if (msg.user_id !== req.user.id) throw forbidden('You can only edit your own messages');
  if (msg.deleted_at) throw badRequest('This message was deleted');
  const { body } = validate(z.object({ body: z.string().trim().min(1).max(10000) }), req.body);
  if (body === msg.body) return res.json({ message: await messageById(msg.id) });
  await query('UPDATE chat_messages SET body = ?, edited_at = NOW() WHERE id = ?', [body, msg.id]);
  if (ch.type === 'group') {
    const before = new Set(mentionedIds(msg.body));
    const fresh = mentionedIds(body).filter((uid) => !before.has(uid));
    if (fresh.length) {
      const members = (await query('SELECT user_id FROM chat_members WHERE channel_id = ?', [ch.id])).map((r) => r.user_id);
      const tokens = (body.match(/@\[[^\]\n]{1,160}\]\([0-9a-f-]{36}\)/g) || []).filter((t) => fresh.some((uid) => t.includes(uid))).join(' ');
      await notifyMentions({ body: tokens, allowedIds: members, actor: req.user, where: ch.name || 'a group chat', link: `/chat?c=${ch.id}` });
    }
  }
  const message = await messageById(msg.id);
  await broadcast(ch.id, 'chat:updated', message);
  res.json({ message });
});

/** Delete your own message (group admins—the creator—may delete any message in their group). */
router.delete('/chat/messages/:id', async (req, res) => {
  const { msg, ch } = await loadMessage(req.user, req.params.id);
  const groupAdmin = ch.type === 'group' && ch.created_by === req.user.id;
  if (msg.user_id !== req.user.id && !groupAdmin) throw forbidden('You can only delete your own messages');
  if (!msg.deleted_at) {
    await query('UPDATE chat_messages SET deleted_at = NOW(), body = \'\', pinned_at = NULL, pinned_by = NULL WHERE id = ?', [msg.id]);
    await query('DELETE FROM chat_reactions WHERE message_id = ?', [msg.id]);
    const files = await query('SELECT id, storage_key FROM files WHERE message_id = ?', [msg.id]);
    if (files.length) {
      await query(`DELETE FROM files WHERE id IN (${placeholders(files.map((f) => f.id))})`, files.map((f) => f.id));
      for (const f of files) await storage.remove(f.storage_key);
    }
  }
  const message = await messageById(msg.id);
  await broadcast(ch.id, 'chat:updated', message);
  if (msg.thread_root_id) await broadcast(ch.id, 'chat:updated', await messageById(msg.thread_root_id));
  res.json({ message });
});

/** A thread: its root message and every reply. */
router.get('/chat/messages/:id/thread', async (req, res) => {
  const { msg } = await loadMessage(req.user, req.params.id);
  const rootId = msg.thread_root_id || msg.id;
  const [root, replies] = await Promise.all([
    messageById(rootId),
    query(`${MESSAGE_SELECT} WHERE x.thread_root_id = ? ORDER BY x.created_at`, [rootId]).then(hydrateMessages),
  ]);
  res.json({ root, replies });
});

/** Pin or unpin a message for everyone in the conversation. */
async function setPin(req, res, pinned) {
  const { msg, ch } = await loadMessage(req.user, req.params.id);
  if (msg.deleted_at) throw badRequest('This message was deleted');
  if (pinned && !msg.pinned_at) {
    const count = await one('SELECT COUNT(*) AS n FROM chat_messages WHERE channel_id = ? AND pinned_at IS NOT NULL', [ch.id]);
    if (Number(count.n) >= 50) throw badRequest('A conversation can have at most 50 pinned messages');
  }
  await query('UPDATE chat_messages SET pinned_at = ?, pinned_by = ? WHERE id = ?', [pinned ? new Date() : null, pinned ? req.user.id : null, msg.id]);
  const message = await messageById(msg.id);
  await broadcast(ch.id, 'chat:updated', message);
  res.json({ message });
}
router.post('/chat/messages/:id/pin', (req, res) => setPin(req, res, true));
router.delete('/chat/messages/:id/pin', (req, res) => setPin(req, res, false));

router.get('/chat/channels/:id/pins', async (req, res) => {
  const ch = await memberChannel(req.user, req.params.id);
  const rows = await hydrateMessages(await query(`${MESSAGE_SELECT} WHERE x.channel_id = ? AND x.pinned_at IS NOT NULL AND x.deleted_at IS NULL ORDER BY x.pinned_at DESC`, [ch.id]));
  res.json({ messages: rows });
});

/** Search messages in the user's conversations (or one conversation). */
router.get('/chat/search', async (req, res) => {
  const q = String(req.query.q || '').trim();
  if (q.length < 2) return res.json({ results: [] });
  if (q.length > 200) throw badRequest('Search is too long');
  const like = `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
  const params = [req.user.id, like];
  let where = '';
  if (req.query.channel_id) { where = 'AND x.channel_id = ?'; params.push(String(req.query.channel_id)); }
  const rows = await query(
    `SELECT x.id, x.channel_id, x.user_id, x.body, x.thread_root_id, x.created_at, u.full_name, u.avatar_color, c.type AS channel_type, c.name AS channel_name,
            (SELECT ou.full_name FROM chat_members om JOIN users ou ON ou.id = om.user_id WHERE om.channel_id = c.id AND om.user_id <> m.user_id LIMIT 1) AS other_name
       FROM chat_messages x JOIN chat_members m ON m.channel_id = x.channel_id AND m.user_id = ?
       JOIN chat_channels c ON c.id = x.channel_id JOIN users u ON u.id = x.user_id
      WHERE x.deleted_at IS NULL AND x.body LIKE ? ${where}
      ORDER BY x.created_at DESC LIMIT 50`, params);
  res.json({
    results: rows.map((r) => ({
      ...r, channel_name: r.channel_type === 'direct' ? r.other_name || 'Direct message' : r.channel_type === 'saved' ? 'Saved messages' : r.channel_name,
    })),
  });
});

/** Toggle a reaction. */
router.post('/chat/messages/:id/reactions', async (req, res) => {
  const { msg } = await loadMessage(req.user, req.params.id);
  if (msg.deleted_at) throw badRequest('This message was deleted');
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
      WHERE x.user_id <> ? AND x.thread_root_id IS NULL AND x.deleted_at IS NULL AND (m.last_read_at IS NULL OR x.created_at > m.last_read_at)`,
    [req.user.id, req.user.id],
  );
  res.json({ unread: Number(r.n) });
});

module.exports = router;
module.exports.memberChannel = memberChannel;
