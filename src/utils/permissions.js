/**
 * Permission catalogue and role resolution.
 *
 * users.role is the tier: owner, admin, user (member), client, guest. Owners and admins can do everything.
 * Everyone else gets a permission set: their custom role (users.role_id) if any, otherwise the company's
 * built-in role for their tier (which an admin may have customised, stored as roles.system_key).
 * Client and guest are external tiers: they only ever see projects they are added to, and permissions marked
 * `internal` are never granted to them, whatever their role says.
 */
const { one } = require('../db/pool');

const PERMISSIONS = [
  { key: 'projects.create', group: 'Company', label: 'Create projects', internal: true },
  { key: 'projects.view_all', group: 'Company', label: 'See every project', description: 'Open all of the company\'s projects, not only the ones they are added to.', internal: true },
  { key: 'people.view', group: 'Company', label: 'See the company directory', description: 'Without it, people see only those who share a project with them.', internal: true },
  { key: 'announcements.post', group: 'Company', label: 'Post announcements', internal: true },
  { key: 'reports.view_all', group: 'Company', label: 'See company reports', description: 'Everyone\'s time, the workload view and the company activity log.', internal: true },
  { key: 'chat.use', group: 'Company', label: 'Use chat', description: 'Clients and guests can only chat with people who share a project with them.' },
  { key: 'project.manage', group: 'Projects', label: 'Manage their projects', description: 'The same rights as the project manager in every project they are on: team, stages, tasklists, forms, and editing or deleting anyone\'s items.', internal: true },
  { key: 'tasks.create', group: 'Tasks', label: 'Create tasks' },
  { key: 'tasks.edit_any', group: 'Tasks', label: 'Edit any task', description: 'Without it, people can edit only tasks they created or are assigned to.' },
  { key: 'comments.post', group: 'Collaboration', label: 'Comment', description: 'On tasks, discussions and proofs.' },
  { key: 'discussions.create', group: 'Collaboration', label: 'Start discussions' },
  { key: 'notes.create', group: 'Collaboration', label: 'Create notes' },
  { key: 'events.create', group: 'Collaboration', label: 'Schedule events' },
  { key: 'approvals.request', group: 'Collaboration', label: 'Request approvals' },
  { key: 'files.upload', group: 'Files', label: 'Upload files', description: 'Including attachments on comments and discussions.' },
  { key: 'proofs.create', group: 'Files', label: 'Send files for review', description: 'Start proofs. Anyone chosen as a reviewer can review.' },
  { key: 'time.log', group: 'Time', label: 'Log time' },
  { key: 'time.view_all', group: 'Time', label: 'See everyone\'s time', description: 'In the projects they are on. Without it, people see only their own entries.' },
];
const ALL = PERMISSIONS.map((p) => p.key);
const INTERNAL = new Set(PERMISSIONS.filter((p) => p.internal).map((p) => p.key));
const LABEL = Object.fromEntries(PERMISSIONS.map((p) => [p.key, p.label]));

/** Built-in roles. Admin is fixed; the others can be customised per company. */
const BUILT_IN = {
  member: {
    base: 'user', name: 'Member', description: 'Your team. Sees the projects they are added to.',
    permissions: ['people.view', 'chat.use', 'tasks.create', 'comments.post', 'discussions.create', 'notes.create', 'events.create',
      'approvals.request', 'files.upload', 'proofs.create', 'time.log'],
  },
  client: {
    base: 'client', name: 'Client', description: 'An outside customer. Sees only the projects they are added to.',
    permissions: ['chat.use', 'tasks.create', 'comments.post', 'discussions.create', 'approvals.request', 'files.upload'],
  },
  guest: {
    base: 'guest', name: 'Guest', description: 'An outside collaborator who can view and comment in the projects they are added to.',
    permissions: ['comments.post'],
  },
};
const TIER_KEY = { user: 'member', client: 'client', guest: 'guest' };
const EXTERNAL = new Set(['client', 'guest']);

/** Keep only known permissions, minus internal ones for external tiers. */
function clean(perms, base) {
  const list = Array.isArray(perms) ? perms : [];
  return ALL.filter((k) => list.includes(k) && !(EXTERNAL.has(base) && INTERNAL.has(k)));
}

function parse(text) {
  try { return JSON.parse(text || '[]'); } catch { return []; }
}

/**
 * Resolve a user's permission set and role label.
 * `user` needs id, company_id, role and role_id.
 */
async function resolve(user) {
  if (user.role === 'owner' || user.role === 'admin') {
    return { perms: new Set(ALL), roleName: user.role === 'owner' ? 'Platform owner' : 'Admin' };
  }
  const tierKey = TIER_KEY[user.role] || 'member';
  const row = await one(
    `SELECT id, name, base, permissions, system_key FROM roles
      WHERE company_id = ? AND ((id = ? AND base = ?) OR system_key = ?)
      ORDER BY system_key IS NULL DESC LIMIT 1`,
    [user.company_id, user.role_id || '', user.role, tierKey],
  );
  if (row && !row.system_key) return { perms: new Set(clean(parse(row.permissions), user.role)), roleName: row.name, roleId: row.id };
  const builtIn = BUILT_IN[tierKey];
  const perms = row ? parse(row.permissions) : builtIn.permissions;
  return { perms: new Set(clean(perms, user.role)), roleName: builtIn.name };
}

/** Attach perms/role_name to a user object (mutates and returns it). */
async function withPermissions(user) {
  const r = await resolve(user);
  user.perms = r.perms;
  user.role_name = r.roleName;
  return user;
}

module.exports = { PERMISSIONS, ALL, INTERNAL, LABEL, BUILT_IN, TIER_KEY, EXTERNAL, clean, parse, resolve, withPermissions };
