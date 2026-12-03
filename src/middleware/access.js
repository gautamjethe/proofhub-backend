/**
 * Central tenancy + RBAC rules. Every route that touches company data goes through here.
 *   owner : every company
 *   admin : own company only
 *   user  : own company, and only projects they are a member of
 */
const { one, query } = require('../db/pool');
const { forbidden, notFound, badRequest } = require('../utils/errors');
const { placeholders } = require('../utils/format');

const isOwner = (u) => u.role === 'owner';
const isAdmin = (u) => u.role === 'admin';

/**
 * Resolve which company a request acts on.
 * Owners may pass any company id (or none = all companies); others are pinned to their own.
 */
function resolveCompany(user, requested) {
  if (isOwner(user)) return requested || null;
  if (requested && requested !== user.company_id) throw forbidden();
  return user.company_id;
}

/** SQL fragment restricting alias `p` (projects) to what the user may see. */
function projectVisibility(user, alias = 'p') {
  if (isOwner(user)) return { sql: '1=1', params: [] };
  if (isAdmin(user)) return { sql: `${alias}.company_id = ?`, params: [user.company_id] };
  return {
    sql: `${alias}.company_id = ? AND EXISTS (SELECT 1 FROM project_members pm WHERE pm.project_id = ${alias}.id AND pm.user_id = ?)`,
    params: [user.company_id, user.id],
  };
}

/** Load a project the user can see, or 404 (we do not reveal existence of hidden projects). */
async function getVisibleProject(user, projectId) {
  const vis = projectVisibility(user);
  const project = await one(`SELECT p.* FROM projects p WHERE p.id = ? AND ${vis.sql}`, [projectId, ...vis.params]);
  if (!project) throw notFound('Project not found');
  return project;
}

/** Owner, the company's admin, or the project's manager may configure a project. */
function canManageProject(user, project) {
  if (isOwner(user)) return true;
  if (user.company_id !== project.company_id) return false;
  return isAdmin(user) || project.manager_id === user.id;
}

function assertManageProject(user, project) {
  if (!canManageProject(user, project)) throw forbidden('Only admins or the project manager can do this');
}

/** Ensure every user id belongs to the company and is active. */
async function assertCompanyUsers(companyId, userIds) {
  const ids = [...new Set(userIds || [])];
  if (!ids.length) return [];
  const rows = await query(
    `SELECT id FROM users WHERE company_id = ? AND is_active = 1 AND id IN (${placeholders(ids)})`,
    [companyId, ...ids],
  );
  if (rows.length !== ids.length) throw badRequest('One or more users do not belong to this company');
  return ids;
}

/** Ensure every user id is a member of the project. */
async function assertProjectMembers(projectId, userIds) {
  const ids = [...new Set(userIds || [])];
  if (!ids.length) return [];
  const rows = await query(
    `SELECT user_id FROM project_members WHERE project_id = ? AND user_id IN (${placeholders(ids)})`,
    [projectId, ...ids],
  );
  if (rows.length !== ids.length) throw badRequest('Assignees must be members of the project');
  return ids;
}

module.exports = {
  isOwner, isAdmin, resolveCompany, projectVisibility, getVisibleProject,
  canManageProject, assertManageProject, assertCompanyUsers, assertProjectMembers,
};
