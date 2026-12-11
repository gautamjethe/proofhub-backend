/** Excel (.xlsx) exports. Each reuses the same builder as its screen, so permissions/scoping are identical. */
const router = require('express').Router();
const ExcelJS = require('exceljs');
const { query } = require('../db/pool');
const { projectReport, timeReport } = require('./reports');
const { projectLedger } = require('./time');
const { parseJson } = require('../utils/format');

const BILLING = { none: 'None', billable: 'Billable', non_billable: 'Non-billable', billed: 'Billed' };
const STATUS = { active: 'Active', on_hold: 'On Hold', under_review: 'Under Review', closed: 'Closed' };
const hours = (m) => Math.round((Number(m) / 60) * 100) / 100;
const safeName = (s) => String(s).replace(/[^\w.\- ]+/g, '_').slice(0, 80);

/** Spreadsheet-safe text (prevents formula injection when the file is opened). */
const cell = (v) => (typeof v === 'string' && /^[=+\-@]/.test(v) ? `'${v}` : v);

function sheet(wb, name, columns, rows) {
  const ws = wb.addWorksheet(name.slice(0, 31));
  ws.columns = columns.map(([header, key, width = 16, numFmt]) => ({ header, key, width, style: numFmt ? { numFmt } : {} }));
  ws.getRow(1).font = { bold: true };
  ws.getRow(1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFEEF0F4' } };
  ws.views = [{ state: 'frozen', ySplit: 1 }];
  for (const r of rows) ws.addRow(Object.fromEntries(Object.entries(r).map(([k, v]) => [k, cell(v)])));
  if (rows.length) ws.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: columns.length } };
  return ws;
}

function keyValueSheet(wb, name, pairs) {
  const ws = wb.addWorksheet(name);
  ws.columns = [{ width: 26 }, { width: 40 }];
  for (const [k, v] of pairs) {
    const row = ws.addRow([k, cell(v)]);
    row.getCell(1).font = { bold: true };
  }
  return ws;
}

async function send(res, wb, filename) {
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(filename)}`);
  await wb.xlsx.write(res);
  res.end();
}

const newBook = () => { const wb = new ExcelJS.Workbook(); wb.creator = 'Workhub'; wb.created = new Date(); return wb; };

router.get('/projects/:projectId/time/export.xlsx', async (req, res) => {
  const { project, scope, summary, logs } = await projectLedger(req.user, req.params.projectId, req.query, { limit: 100000 });
  const wb = newBook();
  sheet(wb, 'Timesheet', [
    ['Date', 'date', 12], ['Logged by', 'who', 22], ['Hours', 'hours', 10, '0.00'], ['Status', 'status', 13],
    ['Tasklist', 'list', 18], ['Task', 'task', 32], ['Description', 'desc', 70],
  ], logs.map((l) => ({ date: l.log_date, who: l.full_name, hours: hours(l.duration_minutes), status: BILLING[l.billing_status], list: l.tasklist_name || '', task: l.task_title || '', desc: l.description || '' })));
  keyValueSheet(wb, 'Summary', [
    ['Project', project.title], ['Scope', scope === 'own' ? 'Your entries only' : 'All project entries'],
    ['Estimated hours', hours(summary.estimated_minutes)], ['Total logged hours', hours(summary.total_minutes)],
    ['Billable hours', hours(summary.billable_minutes)], ['Non-billable hours', hours(summary.non_billable_minutes)], ['Billed hours', hours(summary.billed_minutes)],
  ]);
  await send(res, wb, `${safeName(project.title)}-timesheet.xlsx`);
});

router.get('/projects/:projectId/report/export.xlsx', async (req, res) => {
  const r = await projectReport(req.user, req.params.projectId);
  const p = r.project;
  const tasks = await query(
    `SELECT t.title, tl.name AS list, s.name AS stage, t.progress, t.start_date, t.due_date, t.completed_at,
            (SELECT GROUP_CONCAT(u.full_name SEPARATOR ', ') FROM task_assignees ta JOIN users u ON u.id = ta.user_id WHERE ta.task_id = t.id) AS assignees, t.labels
       FROM tasks t JOIN tasklists tl ON tl.id = t.tasklist_id LEFT JOIN stages s ON s.id = t.stage_id
      WHERE t.project_id = ? AND t.parent_id IS NULL ORDER BY tl.position, t.position`, [p.id]);
  const milestones = await query('SELECT title, due_date, completed_at FROM milestones WHERE project_id = ? ORDER BY due_date', [p.id]);
  const wb = newBook();
  keyValueSheet(wb, 'Summary', [
    ['Project', p.title], ['Status', STATUS[p.status]], ['Category', p.category], ['Manager', p.manager?.full_name || ''],
    ['Start date', p.start_date || ''], ['End date', p.end_date || ''], ['Percent complete', `${r.kpis.percent_complete}%`],
    ['Open tasks', r.kpis.tasks_open], ['Total tasks', r.kpis.tasks_total], ['Open milestones', r.kpis.milestones_open], ['Total milestones', r.kpis.milestones_total],
    ['People assigned', r.kpis.people_assigned], [r.time_scope === 'own' ? 'Your logged hours' : 'Logged hours', hours(r.kpis.logged_minutes)],
    ['Estimated hours', hours(r.kpis.estimated_minutes)], ['Generated', new Date().toISOString().replace('T', ' ').slice(0, 16)],
  ]);
  sheet(wb, 'Tasks', [['Task', 'title', 40], ['Tasklist', 'list', 16], ['Stage', 'stage', 14], ['Progress %', 'progress', 11], ['Start', 'start', 12], ['Due', 'due', 12], ['Completed', 'done', 12], ['Assignees', 'who', 30], ['Labels', 'labels', 20]],
    tasks.map((t) => ({ title: t.title, list: t.list, stage: t.stage || '', progress: t.progress, start: t.start_date || '', due: t.due_date || '', done: t.completed_at ? new Date(t.completed_at).toISOString().slice(0, 10) : '', who: t.assignees || '', labels: parseJson(t.labels, []).map((l) => l.name).join(', ') })));
  sheet(wb, 'Milestones', [['Milestone', 'title', 40], ['Due', 'due', 12], ['Completed', 'done', 12]],
    milestones.map((m) => ({ title: m.title, due: m.due_date, done: m.completed_at ? new Date(m.completed_at).toISOString().slice(0, 10) : '' })));
  sheet(wb, 'Time by person', [['Person', 'who', 26], ['Hours', 'h', 10, '0.00']], r.time_by_user.map((u) => ({ who: u.full_name, h: hours(u.minutes) })));
  sheet(wb, 'Tasks by person', [['Person', 'who', 26], ['Assigned', 'a', 10], ['Completed', 'c', 10], ['Overdue', 'o', 10]], r.tasks_by_resource.map((u) => ({ who: u.full_name, a: u.assigned, c: u.completed, o: u.overdue })));
  sheet(wb, 'Burn-up', [['Date', 'date', 12], ['Tasks added (cumulative)', 'added', 24], ['Tasks completed (cumulative)', 'completed', 28]], r.burnup);
  await send(res, wb, `${safeName(p.title)}-report.xlsx`);
});

router.get('/reports/time/export.xlsx', async (req, res) => {
  const r = await timeReport(req.user, req.query, { entriesLimit: 100000 });
  const wb = newBook();
  keyValueSheet(wb, 'Summary', [
    ['From', r.range.from], ['To', r.range.to], ['Scope', r.scope === 'own' ? 'Your entries' : r.scope === 'company' ? 'Company' : 'All companies'],
    ['Total hours', hours(r.totals.total_minutes)], ['Billable hours', hours(r.totals.billable_minutes)], ['People', r.totals.users], ['Projects', r.totals.projects], ['Entries', r.totals.entries],
  ]);
  if (r.scope !== 'own') sheet(wb, 'By person', [['Person', 'who', 26], ['Company', 'co', 22], ['Hours', 'h', 10, '0.00'], ['Days logged', 'd', 12], ['Projects', 'p', 10]], r.by_user.map((u) => ({ who: u.full_name, co: u.company_name, h: hours(u.minutes), d: u.days, p: u.projects })));
  sheet(wb, 'By project', [['Project', 'title', 32], ['Company', 'co', 22], ['Hours', 'h', 10, '0.00'], ['People', 'u', 10]], r.by_project.map((p) => ({ title: p.title, co: p.company_name, h: hours(p.minutes), u: p.users })));
  if (r.scope === 'platform') sheet(wb, 'By company', [['Company', 'name', 28], ['Hours', 'h', 10, '0.00']], r.by_company.map((c) => ({ name: c.name, h: hours(c.minutes) })));
  sheet(wb, 'By day', [['Date', 'date', 12], ['Hours', 'h', 10, '0.00']], r.by_day.map((d) => ({ date: d.date, h: hours(d.minutes) })));
  sheet(wb, 'Entries', [['Date', 'date', 12], ['Person', 'who', 22], ['Project', 'proj', 26], ['Task', 'task', 30], ['Hours', 'h', 10, '0.00'], ['Status', 's', 13], ['Description', 'desc', 70]],
    r.entries.map((e) => ({ date: e.log_date, who: e.full_name, proj: e.project_title, task: e.task_title || '', h: hours(e.duration_minutes), s: BILLING[e.billing_status], desc: e.description || '' })));
  await send(res, wb, `time-report-${r.range.from}-to-${r.range.to}.xlsx`);
});

/** Gantt as a spreadsheet: a task table with dependencies, critical path and baseline variance, plus a timeline drawn in cells. */
router.get('/projects/:projectId/gantt/export.xlsx', async (req, res) => {
  const { ganttData } = require('./planning');
  const sched = require('../utils/schedule');
  const g = await ganttData(req.user, req.params.projectId, req.query.baseline);
  const p = g.project;
  const lists = await query('SELECT id, name FROM tasklists WHERE project_id = ? ORDER BY position, created_at', [p.id]);
  const top = g.tasks.filter((t) => !t.parent_id);
  const ordered = lists.flatMap((l) => top.filter((t) => t.tasklist_id === l.id));
  const critical = new Set(g.critical);
  const titleOf = new Map(g.tasks.map((t) => [t.id, t.title]));
  const preds = (id) => g.dependencies.filter((d) => d.successor_id === id)
    .map((d) => `${titleOf.get(d.predecessor_id) || '?'}${d.lag_days ? ` (+${d.lag_days}d)` : ''}`).join('; ');

  const wb = newBook();
  const ws = wb.addWorksheet('Gantt');
  const base = [
    ['Tasklist', 16], ['Task', 36], ['Assignees', 22], ['Start', 11], ['Due', 11], ['Days', 6], ['Progress %', 10], ['Stage', 12],
    ['Waits for', 28], ['Critical', 8], ['Float (days)', 10],
    ...(g.baseline ? [['Baseline start', 13], ['Baseline due', 13], ['Slip (days)', 10]] : []),
  ];
  // Timeline: days for short plans, weeks for long ones.
  const spans = ordered.map(sched.span).filter(Boolean);
  const minD = spans.reduce((m, s) => (s.start < m ? s.start : m), spans[0]?.start || new Date().toISOString().slice(0, 10));
  const maxD = spans.reduce((m, s) => (s.end > m ? s.end : m), spans[0]?.end || minD);
  const byWeek = sched.daysBetween(minD, maxD) > 120;
  const first = byWeek ? sched.addDays(minD, -((sched.dow(minD) + 6) % 7)) : minD;
  const buckets = [];
  for (let d = first; d <= maxD && buckets.length < 400; d = sched.addDays(d, byWeek ? 7 : 1)) buckets.push(d);
  ws.columns = [...base.map(([header, width]) => ({ header, width })), ...buckets.map((d) => ({ header: byWeek ? d.slice(5) : d.slice(8), width: byWeek ? 6 : 3.2 }))];
  const header = ws.getRow(1);
  header.font = { bold: true };
  header.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFEEF0F4' } };
  buckets.forEach((d, i) => {
    const c = header.getCell(base.length + 1 + i);
    c.alignment = { textRotation: byWeek ? 90 : 0, horizontal: 'center' };
    c.note = byWeek ? `Week of ${d}` : d;
  });
  const argb = (hex) => `FF${String(hex || '#64748b').replace('#', '').toUpperCase()}`;
  for (const t of ordered) {
    const s = sched.span(t);
    const b = g.baseline?.tasks[t.id];
    const listName = lists.find((l) => l.id === t.tasklist_id)?.name || '';
    const slip = b?.due_date && t.due_date ? sched.daysBetween(b.due_date, t.due_date) : '';
    const row = ws.addRow([
      cell(listName), cell(t.title), cell(t.assignees.map((a) => a.full_name).join(', ')), t.start_date || '', t.due_date || '',
      s ? sched.daysBetween(s.start, s.end) + 1 : '', t.progress, cell(t.stage_name || ''), cell(preds(t.id)),
      critical.has(t.id) ? 'Yes' : '', g.float[t.id] ?? '',
      ...(g.baseline ? [b?.start_date || '', b?.due_date || '', slip] : []),
    ]);
    if (critical.has(t.id)) row.getCell(2).font = { bold: true, color: { argb: 'FFB91C1C' } };
    if (!s) continue;
    buckets.forEach((d, i) => {
      const bucketEnd = byWeek ? sched.addDays(d, 6) : d;
      if (s.start > bucketEnd || s.end < d) return;
      const color = t.completed ? '#16a34a' : critical.has(t.id) ? '#dc2626' : t.stage_color || '#6366f1';
      row.getCell(base.length + 1 + i).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: argb(color) } };
    });
  }
  ws.views = [{ state: 'frozen', xSplit: 2, ySplit: 1 }];
  keyValueSheet(wb, 'Summary', [
    ['Project', p.title], ['Planned end (open tasks)', g.end || ''], ['Project end date', p.end_date || ''],
    ['Tasks on the critical path', g.critical.length], ['Dependencies', g.dependencies.length],
    ['Baseline', g.baseline ? `${g.baseline.name} (${new Date(g.baseline.created_at).toISOString().slice(0, 10)})` : 'None'],
    ['Timeline', byWeek ? 'One column per week (header = Monday, MM-DD)' : 'One column per day (header = day of month)'],
    ['Colours', 'Red = critical path, green = completed, otherwise the stage colour'],
    ['Generated', new Date().toISOString().replace('T', ' ').slice(0, 16)],
  ]);
  await send(res, wb, `${safeName(p.title)}-gantt.xlsx`);
});

module.exports = router;
