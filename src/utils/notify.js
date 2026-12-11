const { query } = require('../db/pool');
const { uuid } = require('./ids');
const { placeholders } = require('./format');
const { TYPE_TO_PREF, readPrefs } = require('./prefs');
const { queueMail, notificationEmail } = require('./mailer');
const realtime = require('../realtime');
const { replyAddressForLink } = require('./inbound');

/**
 * Create an in-app notification for each user (except the actor), push it live, and email the
 * users whose email preferences allow this kind of notification.
 * `email` optionally overrides the email subject/body: { subject, body }.
 */
async function notify(userIds, { type, title, link = null, actorId = null, email = null }) {
  const targets = [...new Set(userIds)].filter((id) => id && id !== actorId);
  if (!targets.length) return;
  for (const userId of targets) {
    const id = uuid();
    try {
      await query('INSERT INTO notifications (id, user_id, type, title, link) VALUES (?,?,?,?,?)', [id, userId, type, title, link]);
      realtime.toUser(userId, 'notification:new', { id, type, title, link, created_at: new Date().toISOString() });
    } catch (err) {
      console.error('notify failed', err.message);
    }
  }
  const pref = TYPE_TO_PREF[type];
  if (!pref) return;
  try {
    const users = await query(`SELECT id, email, email_prefs FROM users WHERE is_active = 1 AND id IN (${placeholders(targets)})`, targets);
    for (const u of users) {
      if (!readPrefs(u.email_prefs)[pref]) continue;
      queueMail(notificationEmail({ to: u.email, subject: email?.subject || title, heading: title, body: email?.body, link, replyTo: replyAddressForLink(link) }));
    }
  } catch (err) {
    console.error('notify email failed', err.message);
  }
}

module.exports = { notify };
