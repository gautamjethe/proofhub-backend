/** Create a task outside the tasks routes (form submissions, approvals, email-in). */
const { query, one, tx } = require('../db/pool');
const { uuid } = require('./ids');
const { logActivity } = require('./activity');
const { notify } = require('./notify');
const realtime = require('../realtime');
const cf = require('./customFields');

/**
 * @param {object} p
 * @param {object} p.project          project row
 * @param {string} [p.tasklistId]     defaults to the project's first tasklist
 * @param {string} p.title
 * @param {string} [p.description]
 * @param {string} [p.dueDate]        YYYY-MM-DD
 * @param {string[]} [p.assigneeIds]  only current project members are kept
 * @param {object} [p.customValues]   { fieldId: value }
 * @param {object|null} p.creator     user row ({ id, full_name }) or null for outside requesters
 * @param {string} p.via              short description for the activity log, e.g. 'form "IT request"'
 */
async function createTask({ project, tasklistId, title, description, dueDate, assigneeIds = [], customValues, creator, via }) {
  let list = tasklistId ? await one('SELECT * FROM tasklists WHERE id = ? AND project_id = ?', [tasklistId, project.id]) : null;
  if (!list) list = await one('SELECT * FROM tasklists WHERE project_id = ? ORDER BY position LIMIT 1', [project.id]);
  if (!list) {
    list = { id: uuid(), name: 'Requests' };
    await query('INSERT INTO tasklists (id, project_id, name, position) VALUES (?,?,?,0)', [list.id, project.id, list.name]);
  }
  const stage = await one('SELECT id FROM stages WHERE project_id = ? ORDER BY position LIMIT 1', [project.id]);
  const members = assigneeIds.length
    ? (await query(`SELECT user_id FROM project_members WHERE project_id = ? AND user_id IN (${assigneeIds.map(() => '?').join(',')})`, [project.id, ...assigneeIds])).map((r) => r.user_id)
    : [];
  const fields = customValues && Object.keys(customValues).length ? await cf.projectFields(project.id) : [];
  const id = uuid();
  const pos = (await one('SELECT COALESCE(MAX(position), -1) + 1 AS p FROM tasks WHERE tasklist_id = ?', [list.id])).p;
  await tx(async (db) => {
    await db.query(
      `INSERT INTO tasks (id, project_id, tasklist_id, title, description, stage_id, due_date, labels, position, created_by)
       VALUES (?,?,?,?,?,?,?,?,?,?)`,
      [id, project.id, list.id, title.slice(0, 300), description ? description.slice(0, 20000) : null, stage?.id || null,
        dueDate || null, '[]', pos, creator?.id || null],
    );
    for (const uid of members) await db.query('INSERT INTO task_assignees (task_id, user_id) VALUES (?,?)', [id, uid]);
    if (creator) await db.query('INSERT IGNORE INTO task_followers (task_id, user_id) VALUES (?,?)', [id, creator.id]);
    if (fields.length) {
      // Values that no longer fit their field (e.g. a removed option) are skipped rather than failing the request.
      for (const [fieldId, value] of Object.entries(customValues)) {
        try { await cf.saveValues(db, id, fields, { [fieldId]: value }); } catch { /* skip */ }
      }
    }
  });
  await logActivity({
    companyId: project.company_id, projectId: project.id, userId: creator?.id || null, entityType: 'task', entityId: id,
    action: 'task.created', summary: `Created task "${title.slice(0, 300)}" from ${via}`,
  });
  await notify(members, { type: 'task.assigned', title: `You were assigned "${title.slice(0, 200)}" in ${project.title}`, link: `/projects/${project.id}/tasks?task=${id}`, actorId: creator?.id || null });
  realtime.toProject(project.id, 'task:changed', { projectId: project.id, taskId: id });
  return { id, tasklist_id: list.id };
}

module.exports = { createTask };
