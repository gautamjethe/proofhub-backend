const { query } = require('../db/pool');
const { zonedTimeToUtc, addDays } = require('./tz');
const { notify } = require('./notify');

/** When a relative reminder ("N days before the due date at HH:MM", in the user's timezone) fires. */
function relativeRemindAt(dueDate, offsetDays, time, timeZone) {
  if (!dueDate) return null;
  try { return zonedTimeToUtc(addDays(dueDate, -offsetDays), time, timeZone || 'UTC'); } catch { return zonedTimeToUtc(addDays(dueDate, -offsetDays), time, 'UTC'); }
}

/** Re-time every unsent relative reminder of a task after its due date changes. */
async function recomputeForTask(taskId, dueDate) {
  const rows = await query(
    `SELECT r.id, r.offset_days, r.remind_time, u.timezone FROM task_reminders r JOIN users u ON u.id = r.user_id
      WHERE r.task_id = ? AND r.sent_at IS NULL AND r.offset_days IS NOT NULL`,
    [taskId],
  );
  for (const r of rows) {
    await query('UPDATE task_reminders SET remind_at = ? WHERE id = ?', [relativeRemindAt(dueDate, r.offset_days, r.remind_time, r.timezone), r.id]);
  }
}

function describeDue(due) {
  if (!due) return '';
  const d = new Date(`${due}T00:00:00Z`);
  return ` (due ${d.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' })})`;
}

/** Send every reminder whose time has come. Claiming with a conditional UPDATE keeps it single-delivery across instances. */
async function runDueReminders(now = new Date()) {
  const due = await query(
    `SELECT r.id, r.user_id, t.id AS task_id, t.title, t.due_date, t.project_id, t.completed_at, p.title AS project_title
       FROM task_reminders r JOIN tasks t ON t.id = r.task_id JOIN projects p ON p.id = t.project_id
      WHERE r.sent_at IS NULL AND r.remind_at IS NOT NULL AND r.remind_at <= ? LIMIT 200`,
    [now],
  );
  let sent = 0;
  for (const r of due) {
    const claim = await query('UPDATE task_reminders SET sent_at = ? WHERE id = ? AND sent_at IS NULL', [now, r.id]);
    if (claim.affectedRows !== 1 || r.completed_at) continue; // completed tasks don't need a nudge
    await notify([r.user_id], {
      type: 'task.reminder',
      title: `Reminder: "${r.title}"${describeDue(r.due_date)} in ${r.project_title}`,
      link: `/projects/${r.project_id}/tasks?task=${r.task_id}`,
    });
    sent++;
  }
  return sent;
}

let timer = null;
function startReminderScheduler(intervalMs = 60 * 1000) {
  if (timer) return;
  const tick = () => runDueReminders().catch((err) => console.error('reminders failed:', err.message));
  timer = setInterval(tick, intervalMs);
  timer.unref();
  setTimeout(tick, 5000).unref();
}

module.exports = { relativeRemindAt, recomputeForTask, runDueReminders, startReminderScheduler };
