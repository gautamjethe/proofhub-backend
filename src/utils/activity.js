const { query } = require('../db/pool');
const { uuid } = require('./ids');
const realtime = require('../realtime');

/**
 * Append an immutable audit entry and push it to anyone watching the project.
 * Never throws: auditing must not break the request that triggered it.
 */
async function logActivity({ companyId, projectId = null, userId, entityType, entityId = null, action, summary, meta = null }) {
  try {
    const id = uuid();
    await query(
      `INSERT INTO activity_logs (id, company_id, project_id, user_id, entity_type, entity_id, action, summary, meta)
       VALUES (?,?,?,?,?,?,?,?,?)`,
      [id, companyId, projectId, userId, entityType, entityId, action, summary, meta ? JSON.stringify(meta) : null],
    );
    if (projectId) realtime.toProject(projectId, 'activity:new', { id, projectId, action });
  } catch (err) {
    console.error('activity log failed', err.message);
  }
}

module.exports = { logActivity };
