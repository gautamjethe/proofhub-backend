const { query } = require('../db/pool');
const { uuid } = require('./ids');
const realtime = require('../realtime');

/** Create an in-app notification for each user (except the actor) and push it live. */
async function notify(userIds, { type, title, link = null, actorId = null }) {
  const targets = [...new Set(userIds)].filter((id) => id && id !== actorId);
  for (const userId of targets) {
    const id = uuid();
    try {
      await query('INSERT INTO notifications (id, user_id, type, title, link) VALUES (?,?,?,?,?)', [id, userId, type, title, link]);
      realtime.toUser(userId, 'notification:new', { id, type, title, link, created_at: new Date().toISOString() });
    } catch (err) {
      console.error('notify failed', err.message);
    }
  }
}

module.exports = { notify };
