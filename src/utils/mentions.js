/**
 * Mentions are stored inline as  @[Full Name](user-id)  so the text keeps the name the writer saw,
 * and the client renders them as chips.
 */
const MENTION_RE = /@\[([^\]\n]{1,160})\]\(([0-9a-f-]{36})\)/g;

function mentionedIds(body) {
  const ids = new Set();
  for (const m of String(body || '').matchAll(MENTION_RE)) ids.add(m[2]);
  return [...ids];
}

/** Plain text for emails and notification titles. */
const plainText = (body) => String(body || '').replace(MENTION_RE, '@$1');

/**
 * Notify the people mentioned in `body` who are allowed to see the item.
 * Returns the ids that were notified, so callers can leave them out of their generic notice.
 */
async function notifyMentions({ body, allowedIds, actor, where, link }) {
  const { notify } = require('./notify');
  const allowed = new Set(allowedIds);
  const ids = mentionedIds(body).filter((id) => allowed.has(id) && id !== actor.id);
  if (ids.length) {
    await notify(ids, {
      type: 'mention',
      title: `${actor.full_name} mentioned you in ${where}`,
      link,
      actorId: actor.id,
      email: { body: plainText(body).slice(0, 500) },
    });
  }
  return ids;
}

module.exports = { MENTION_RE, mentionedIds, plainText, notifyMentions };
