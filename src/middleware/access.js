/**
 * Central tenancy + RBAC rules. Every route that touches company data goes through here.
 *   owner         : every company
 *   admin         : own company only, every permission
 *   user (member) : own company, projects they are a member of (all projects with projects.view_all)
 *   client, guest : external; only projects they are a member of, never internal-only permissions
 * Within that, req.user.perms (utils/permissions.js) says what they may do.
 */
const { one, query } = require('../db/pool');
const { forbidden, notFound, badRequest } = require('../utils/errors');
const { placeholders } = require('../utils/format');

const isOwner = (u) => u.role === 'owner';
const isAdmin = (u) => u.role === 'admin';
const isExternal = (u) => u.role === 'client' || u.role === 'guest';

/** Does the user hold a permission? Owners and admins hold them all. */
const can = (u, perm) => isOwner(u) || isAdmin(u) || !!u.perms?.has(perm);

function assertCan(u, perm, message) {
  if (!can(u, perm)) {
    const { LABEL } = require('../utils/permissions');
    throw forbidden(message || `Your role doesn't allow this (${(LABEL[perm] || perm).toLowerCase()})`);
  }
}

/** Sees the whole company's data like an admin (reports, everyone's time, all projects' people). */
const seesCompany = (u) => isOwner(u) || isAdmin(u) || (!isExternal(u) && !!u.perms?.has('reports.view_all'));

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
  if (isAdmin(user) || (!isExternal(user) && user.perms?.has('projects.view_all'))) return { sql: `${alias}.company_id = ?`, params: [user.company_id] };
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
  return isAdmin(user) || project.manager_id === user.id || (!isExternal(user) && !!user.perms?.has('project.manage'));
}

/**
 * SQL fragment restricting alias `u` (users) to the people this user may see: the whole company with
 * people.view, otherwise themselves and people who share a project with them.
 */
function peopleVisibility(user, alias = 'u') {
  if (isOwner(user)) return { sql: `${alias}.role <> 'owner'`, params: [] };
  if (can(user, 'people.view')) return { sql: `${alias}.company_id = ?`, params: [user.company_id] };
  return {
    sql: `${alias}.company_id = ? AND (${alias}.id = ? OR EXISTS (
            SELECT 1 FROM project_members pa JOIN project_members pb ON pb.project_id = pa.project_id
             WHERE pa.user_id = ? AND pb.user_id = ${alias}.id))`,
    params: [user.company_id, user.id, user.id],
  };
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

/** Everyone who can see a project: its members plus the company's admins (for @mentions). */
async function projectAudienceIds(project) {
  const rows = await query(
    `SELECT user_id AS id FROM project_members WHERE project_id = ?
     UNION SELECT id FROM users WHERE company_id = ? AND role = 'admin' AND is_active = 1`,
    [project.id, project.company_id],
  );
  return rows.map((r) => r.id);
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
  projectAudienceIds, isExternal, can, assertCan, seesCompany, peopleVisibility,
  isOwner, isAdmin, resolveCompany, projectVisibility, getVisibleProject,
  canManageProject, assertManageProject, assertCompanyUsers, assertProjectMembers,
};
