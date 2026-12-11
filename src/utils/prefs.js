/** Email notification categories a user can switch on or off (all on by default). */
const EMAIL_PREFS = {
  mention: 'Someone @mentions me',
  task_assigned: 'A task is assigned to me',
  task_activity: 'Comments and updates on tasks I follow, created or am assigned to',
  task_reminder: 'My task reminders',
  project: 'I am added to a project, or a milestone or event is scheduled',
  discussion: 'New discussions and replies in my projects',
  chat: 'Chat messages while I am offline',
  approval: 'Approvals I need to decide, and decisions on my requests',
  proof: 'Proofs I review or sent for review',
};

/** Which category each notification type belongs to. */
const TYPE_TO_PREF = {
  mention: 'mention',
  'task.assigned': 'task_assigned',
  'task.unblocked': 'task_activity',
  'task.comment': 'task_activity',
  'task.updated': 'task_activity',
  'task.reminder': 'task_reminder',
  'project.assigned': 'project',
  milestone: 'project',
  event: 'project',
  discussion: 'discussion',
  chat: 'chat',
  'chat.thread': 'chat',
  'approval.requested': 'approval',
  'approval.decided': 'approval',
  'proof.review': 'proof',
  'proof.comment': 'proof',
  'proof.decided': 'proof',
  'form.submitted': 'project',
};

function readPrefs(raw) {
  let saved = {};
  try { saved = raw ? (typeof raw === 'string' ? JSON.parse(raw) : raw) : {}; } catch { saved = {}; }
  const out = {};
  for (const k of Object.keys(EMAIL_PREFS)) out[k] = saved[k] !== false;
  return out;
}

module.exports = { EMAIL_PREFS, TYPE_TO_PREF, readPrefs };
