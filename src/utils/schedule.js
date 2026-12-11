/** Date maths on YYYY-MM-DD strings (UTC, no timezones involved). */
const toMs = (iso) => Date.parse(`${iso}T00:00:00Z`);
const fromMs = (ms) => new Date(ms).toISOString().slice(0, 10);
const DAY = 86400000;
const addDays = (iso, n) => fromMs(toMs(iso) + n * DAY);
const daysBetween = (a, b) => Math.round((toMs(b) - toMs(a)) / DAY);
const dow = (iso) => new Date(toMs(iso)).getUTCDay(); // 0 = Sunday
const weekStart = (iso) => addDays(iso, -((dow(iso) + 6) % 7)); // Monday

/* ---------------- recurrence ---------------- */

/**
 * rule: { freq: 'daily'|'weekly'|'monthly', interval: 1-99, weekdays?: number[] (0=Sun, weekly only),
 *         end_date?: 'YYYY-MM-DD' }
 * Returns the next date strictly after `from`, or null when past end_date.
 */
function nextOccurrence(from, rule) {
  const interval = Math.max(1, Math.min(99, Number(rule.interval) || 1));
  let next;
  if (rule.freq === 'daily') next = addDays(from, interval);
  else if (rule.freq === 'weekly') {
    const days = (rule.weekdays || []).filter((d) => d >= 0 && d <= 6);
    if (!days.length) next = addDays(from, 7 * interval);
    else {
      const base = weekStart(from);
      for (let i = 1; i <= 7 * interval + 7; i++) {
        const c = addDays(from, i);
        if (days.includes(dow(c)) && (daysBetween(base, weekStart(c)) / 7) % interval === 0) { next = c; break; }
      }
    }
  } else if (rule.freq === 'monthly') {
    const d = new Date(toMs(from));
    const day = Number(rule.day) || d.getUTCDate();
    const target = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + interval, 1));
    const lastDay = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0)).getUTCDate();
    target.setUTCDate(Math.min(day, lastDay));
    next = target.toISOString().slice(0, 10);
  } else return null;
  if (!next || (rule.end_date && next > rule.end_date)) return null;
  return next;
}

function describeRecurrence(rule) {
  if (!rule) return '';
  const n = Number(rule.interval) || 1;
  const names = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  let s;
  if (rule.freq === 'daily') s = n === 1 ? 'Daily' : `Every ${n} days`;
  else if (rule.freq === 'weekly') {
    s = n === 1 ? 'Weekly' : `Every ${n} weeks`;
    if (rule.weekdays?.length) s += ` on ${[...rule.weekdays].sort((a, b) => ((a + 6) % 7) - ((b + 6) % 7)).map((d) => names[d]).join(', ')}`;
  } else s = n === 1 ? 'Monthly' : `Every ${n} months`;
  return rule.end_date ? `${s} until ${rule.end_date}` : s;
}

/* ---------------- critical path ---------------- */

/** Scheduled span of a task: a task with only one date is a one-day task. */
function span(t) {
  const start = t.start_date || t.due_date;
  const end = t.due_date || t.start_date;
  return start && end ? { start, end } : null;
}

/**
 * Critical path on the schedule as planned. Forward times are the tasks' own dates; the backward pass
 * finds each task's latest finish without delaying the project end or any successor.
 * A task is critical when its total float is 0 or less. Completed tasks are left out.
 * Returns { critical: string[], float: { taskId: days }, end: 'YYYY-MM-DD' | null }.
 */
function criticalPath(tasks, deps) {
  const open = tasks.filter((t) => !t.completed_at && !t.completed && span(t));
  const byId = new Map(open.map((t) => [t.id, { ...span(t) }]));
  if (!byId.size) return { critical: [], float: {}, end: null };
  const succ = new Map();
  for (const d of deps) {
    if (!byId.has(d.predecessor_id) || !byId.has(d.successor_id)) continue;
    (succ.get(d.predecessor_id) || succ.set(d.predecessor_id, []).get(d.predecessor_id)).push(d);
  }
  const projectEnd = [...byId.values()].reduce((m, s) => (s.end > m ? s.end : m), '0000-00-00');

  // Latest finish via memoised DFS (links are acyclic by construction).
  const lf = new Map();
  const visiting = new Set();
  const latestFinish = (id) => {
    if (lf.has(id)) return lf.get(id);
    if (visiting.has(id)) return projectEnd; // defensive: ignore a cycle rather than recurse forever
    visiting.add(id);
    let best = projectEnd;
    for (const d of succ.get(id) || []) {
      const s = byId.get(d.successor_id);
      const dur = daysBetween(s.start, s.end);
      const ls = addDays(latestFinish(d.successor_id), -dur);
      const candidate = addDays(ls, -1 - (d.lag_days || 0));
      if (candidate < best) best = candidate;
    }
    visiting.delete(id);
    lf.set(id, best);
    return best;
  };
  const float = {};
  const critical = [];
  for (const [id, s] of byId) {
    const f = daysBetween(s.end, latestFinish(id));
    float[id] = f;
    if (f <= 0) critical.push(id);
  }
  return { critical, float, end: projectEnd };
}

/** True if adding pred → succ would close a loop. `deps` are the project's existing links. */
function wouldCycle(deps, predecessorId, successorId) {
  if (predecessorId === successorId) return true;
  const next = new Map();
  for (const d of deps) (next.get(d.predecessor_id) || next.set(d.predecessor_id, []).get(d.predecessor_id)).push(d.successor_id);
  const stack = [successorId];
  const seen = new Set();
  while (stack.length) {
    const id = stack.pop();
    if (id === predecessorId) return true;
    if (seen.has(id)) continue;
    seen.add(id);
    stack.push(...(next.get(id) || []));
  }
  return false;
}

/**
 * Push successors later when a task now ends after they start (finish-to-start + lag), keeping
 * each successor's duration, and follow the chain. Never pulls tasks earlier.
 * Returns the tasks that moved: [{ id, title, start_date, due_date, shift }].
 */
async function cascadeDependents(db, projectId, taskId) {
  const [tasks] = await db.query('SELECT id, title, start_date, due_date, completed_at FROM tasks WHERE project_id = ?', [projectId]);
  const [deps] = await db.query(
    `SELECT d.predecessor_id, d.successor_id, d.lag_days FROM task_dependencies d JOIN tasks t ON t.id = d.successor_id WHERE t.project_id = ?`,
    [projectId],
  );
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const moved = new Map();
  const queue = [taskId];
  let guard = 0;
  while (queue.length && guard++ < 2000) {
    const id = queue.shift();
    const pred = byId.get(id);
    const ps = pred && span(pred);
    if (!ps) continue;
    for (const d of deps.filter((x) => x.predecessor_id === id)) {
      const s = byId.get(d.successor_id);
      const ss = s && span(s);
      if (!ss || s.completed_at) continue;
      const earliest = addDays(ps.end, 1 + (d.lag_days || 0));
      if (ss.start >= earliest) continue;
      const shift = daysBetween(ss.start, earliest);
      if (s.start_date) s.start_date = addDays(s.start_date, shift);
      if (s.due_date) s.due_date = addDays(s.due_date, shift);
      await db.query('UPDATE tasks SET start_date = ?, due_date = ? WHERE id = ?', [s.start_date, s.due_date, s.id]);
      const prev = moved.get(s.id);
      moved.set(s.id, { id: s.id, title: s.title, start_date: s.start_date, due_date: s.due_date, shift: (prev?.shift || 0) + shift });
      queue.push(s.id);
    }
  }
  return [...moved.values()];
}

module.exports = {
  addDays, daysBetween, dow, nextOccurrence, describeRecurrence, span, criticalPath, wouldCycle, cascadeDependents,
};
