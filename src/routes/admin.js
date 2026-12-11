/** Company administration: roles and permissions, groups (teams) and IP restrictions. */
const router = require('express').Router();
const { z } = require('zod');
const { query, one, tx } = require('../db/pool');
const { validate } = require('../utils/validate');
const { badRequest, forbidden, notFound, conflict } = require('../utils/errors');
const { isOwner, isAdmin, isExternal, resolveCompany, peopleVisibility } = require('../middleware/access');
const { uuid } = require('../utils/ids');
const { logActivity } = require('../utils/activity');
const perms = require('../utils/permissions');
const ip = require('../utils/ip');
const realtime = require('../realtime');

/** Admins manage their own company; the platform owner passes company_id. */
function adminCompany(req) {
  if (!isOwner(req.user) && !isAdmin(req.user)) throw forbidden('Only admins can do this');
  const companyId = resolveCompany(req.user, req.query.company_id || req.body?.company_id);
  if (!companyId) throw badRequest('company_id is required');
  return companyId;
}
const act = (req, companyId, entityType, entityId, action, summary) =>
  logActivity({ companyId, userId: req.user.id, entityType, entityId, action, summary });

/* ---------------- Roles ---------------- */

async function rolesOf(companyId) {
  const rows = await query('SELECT * FROM roles WHERE company_id = ? ORDER BY name', [companyId]);
  const counts = await query(
    `SELECT role, role_id, COUNT(*) AS n FROM users WHERE company_id = ? AND is_active = 1 GROUP BY role, role_id`, [companyId]);
  const customIds = new Set(rows.filter((r) => !r.system_key).map((r) => r.id));
  const count = (fn) => counts.filter(fn).reduce((s, c) => s + Number(c.n), 0);
  const builtIns = Object.entries(perms.BUILT_IN).map(([key, def]) => {
    const override = rows.find((r) => r.system_key === key);
    return {
      id: `system:${key}`, system_key: key, name: def.name, description: def.description, base: def.base, is_system: true,
      customised: !!override,
      permissions: perms.clean(override ? perms.parse(override.permissions) : def.permissions, def.base),
      user_count: count((c) => c.role === def.base && !customIds.has(c.role_id)),
    };
  });
  const admin = {
    id: 'system:admin', system_key: 'admin', name: 'Admin', description: 'Manages people, roles and every project. Has every permission.',
    base: 'admin', is_system: true, locked: true, permissions: perms.ALL, user_count: count((c) => c.role === 'admin'),
  };
  const custom = rows.filter((r) => !r.system_key).map((r) => ({
    id: r.id, name: r.name, description: r.description, base: r.base, is_system: false,
    permissions: perms.clean(perms.parse(r.permissions), r.base), user_count: count((c) => c.role_id === r.id && c.role === r.base),
    created_at: r.created_at,
  }));
  return [admin, ...builtIns, ...custom];
}

router.get('/roles', async (req, res) => {
  const companyId = adminCompany(req);
  res.json({
    roles: await rolesOf(companyId),
    permissions: perms.PERMISSIONS.map(({ key, group, label, description, internal }) => ({ key, group, label, description: description || null, internal: !!internal })),
  });
});

const roleSchema = z.object({
  name: z.string().trim().min(1).max(80),
  description: z.string().trim().max(300).nullable().optional(),
  base: z.enum(['user', 'client', 'guest']).default('user'),
  permissions: z.array(z.string()).max(100),
});

router.post('/roles', async (req, res) => {
  const companyId = adminCompany(req);
  const d = validate(roleSchema, req.body);
  if (Object.values(perms.BUILT_IN).some((b) => b.name.toLowerCase() === d.name.toLowerCase()) || d.name.toLowerCase() === 'admin') {
    throw badRequest(`"${d.name}" is a built-in role. Pick another name.`);
  }
  if (await one('SELECT id FROM roles WHERE company_id = ? AND name = ?', [companyId, d.name])) throw conflict('A role with this name already exists');
  const id = uuid();
  await query('INSERT INTO roles (id, company_id, name, description, base, permissions, created_by) VALUES (?,?,?,?,?,?,?)',
    [id, companyId, d.name, d.description || null, d.base, JSON.stringify(perms.clean(d.permissions, d.base)), req.user.id]);
  await act(req, companyId, 'role', id, 'role.created', `Created the role "${d.name}"`);
  res.status(201).json({ roles: await rolesOf(companyId), id });
});

async function loadCustomRole(req, companyId) {
  const role = await one('SELECT * FROM roles WHERE id = ? AND company_id = ? AND system_key IS NULL', [req.params.id, companyId]);
  if (!role) throw notFound('Role not found');
  return role;
}

/** Edit a custom role, or the permissions of a built-in one (id "system:member" etc.). */
router.patch('/roles/:id', async (req, res) => {
  const companyId = adminCompany(req);
  const system = /^system:(member|client|guest)$/.exec(req.params.id);
  if (req.params.id === 'system:admin') throw badRequest('The Admin role always has every permission');
  if (system) {
    const key = system[1];
    const def = perms.BUILT_IN[key];
    const d = validate(z.object({ permissions: z.array(z.string()).max(100), reset: z.boolean().optional() }).partial(), req.body);
    if (d.reset) {
      await query('DELETE FROM roles WHERE company_id = ? AND system_key = ?', [companyId, key]);
    } else if (d.permissions) {
      const list = JSON.stringify(perms.clean(d.permissions, def.base));
      const existing = await one('SELECT id FROM roles WHERE company_id = ? AND system_key = ?', [companyId, key]);
      if (existing) await query('UPDATE roles SET permissions = ? WHERE id = ?', [list, existing.id]);
      else {
        await query('INSERT INTO roles (id, company_id, name, base, system_key, permissions, created_by) VALUES (?,?,?,?,?,?,?)',
          [uuid(), companyId, `__system_${key}`, def.base, key, list, req.user.id]);
      }
    }
    await act(req, companyId, 'role', null, 'role.updated', `${d.reset ? 'Reset' : 'Changed'} the permissions of the built-in ${def.name} role`);
    return res.json({ roles: await rolesOf(companyId) });
  }
  const role = await loadCustomRole(req, companyId);
  const d = validate(roleSchema.omit({ base: true }).partial(), req.body);
  if (d.name && d.name !== role.name) {
    if (Object.values(perms.BUILT_IN).some((b) => b.name.toLowerCase() === d.name.toLowerCase()) || d.name.toLowerCase() === 'admin') throw badRequest(`"${d.name}" is a built-in role. Pick another name.`);
    if (await one('SELECT id FROM roles WHERE company_id = ? AND name = ? AND id <> ?', [companyId, d.name, role.id])) throw conflict('A role with this name already exists');
  }
  const set = {};
  if (d.name !== undefined) set.name = d.name;
  if (d.description !== undefined) set.description = d.description || null;
  if (d.permissions !== undefined) set.permissions = JSON.stringify(perms.clean(d.permissions, role.base));
  const keys = Object.keys(set);
  if (keys.length) await query(`UPDATE roles SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`, [...keys.map((k) => set[k]), role.id]);
  await act(req, companyId, 'role', role.id, 'role.updated', `Updated the role "${set.name || role.name}"`);
  res.json({ roles: await rolesOf(companyId) });
});

/** People with the role fall back to the built-in role of the same type. */
router.delete('/roles/:id', async (req, res) => {
  const companyId = adminCompany(req);
  const role = await loadCustomRole(req, companyId);
  await tx(async (db) => {
    await db.query('UPDATE users SET role_id = NULL WHERE role_id = ?', [role.id]);
    await db.query('DELETE FROM roles WHERE id = ?', [role.id]);
  });
  await act(req, companyId, 'role', role.id, 'role.deleted', `Deleted the role "${role.name}"`);
  res.json({ roles: await rolesOf(companyId) });
});

/* ---------------- Groups ---------------- */

async function groupsOf(user, companyId) {
  const groups = await query(
    'SELECT g.id, g.name, g.description, g.color, g.created_at FROM user_groups g WHERE g.company_id = ? ORDER BY g.name', [companyId]);
  if (!groups.length) return [];
  // Members are limited to the people this user can see.
  const vis = peopleVisibility(user);
  const members = await query(
    `SELECT m.group_id, u.id, u.full_name, u.avatar_color, u.title, u.role FROM user_group_members m JOIN users u ON u.id = m.user_id
      WHERE m.group_id IN (?) AND u.is_active = 1 AND ${vis.sql} ORDER BY u.full_name`, [groups.map((g) => g.id), ...vis.params]);
  return groups.map((g) => ({ ...g, members: members.filter((m) => m.group_id === g.id).map(({ group_id, ...m }) => m) })); // eslint-disable-line no-unused-vars
}

/** Everyone on the team can use groups to pick people; clients and guests don't see them. */
router.get('/groups', async (req, res) => {
  if (isExternal(req.user)) return res.json({ groups: [] });
  const companyId = resolveCompany(req.user, req.query.company_id);
  if (!companyId) return res.json({ groups: [] });
  res.json({ groups: await groupsOf(req.user, companyId) });
});

const groupSchema = z.object({
  name: z.string().trim().min(1).max(80),
  description: z.string().trim().max(300).nullable().optional(),
  color: z.string().regex(/^#[0-9a-fA-F]{6}$/).nullable().optional(),
  member_ids: z.array(z.string()).max(1000).optional(),
});

async function checkMembers(companyId, ids) {
  const unique = [...new Set(ids || [])];
  if (!unique.length) return [];
  const rows = await query('SELECT id FROM users WHERE company_id = ? AND id IN (?)', [companyId, unique]);
  if (rows.length !== unique.length) throw badRequest('Everyone in a group must belong to this company');
  return unique;
}

router.post('/groups', async (req, res) => {
  const companyId = adminCompany(req);
  const d = validate(groupSchema, req.body);
  if (await one('SELECT id FROM user_groups WHERE company_id = ? AND name = ?', [companyId, d.name])) throw conflict('A group with this name already exists');
  const members = await checkMembers(companyId, d.member_ids);
  const id = uuid();
  await tx(async (db) => {
    await db.query('INSERT INTO user_groups (id, company_id, name, description, color, created_by) VALUES (?,?,?,?,?,?)',
      [id, companyId, d.name, d.description || null, d.color || null, req.user.id]);
    for (const uid of members) await db.query('INSERT INTO user_group_members (group_id, user_id) VALUES (?,?)', [id, uid]);
  });
  await act(req, companyId, 'group', id, 'group.created', `Created the group "${d.name}"`);
  realtime.toCompany(companyId, 'groups:changed', {});
  res.status(201).json({ groups: await groupsOf(req.user, companyId), id });
});

router.patch('/groups/:id', async (req, res) => {
  const companyId = adminCompany(req);
  const group = await one('SELECT * FROM user_groups WHERE id = ? AND company_id = ?', [req.params.id, companyId]);
  if (!group) throw notFound('Group not found');
  const d = validate(groupSchema.partial(), req.body);
  if (d.name && d.name !== group.name && await one('SELECT id FROM user_groups WHERE company_id = ? AND name = ? AND id <> ?', [companyId, d.name, group.id])) {
    throw conflict('A group with this name already exists');
  }
  const members = d.member_ids ? await checkMembers(companyId, d.member_ids) : null;
  await tx(async (db) => {
    const set = {};
    for (const k of ['name', 'description', 'color']) if (d[k] !== undefined) set[k] = d[k] || null;
    if (set.name === null) delete set.name;
    const keys = Object.keys(set);
    if (keys.length) await db.query(`UPDATE user_groups SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`, [...keys.map((k) => set[k]), group.id]);
    if (members) {
      await db.query('DELETE FROM user_group_members WHERE group_id = ?', [group.id]);
      for (const uid of members) await db.query('INSERT INTO user_group_members (group_id, user_id) VALUES (?,?)', [group.id, uid]);
    }
  });
  realtime.toCompany(companyId, 'groups:changed', {});
  res.json({ groups: await groupsOf(req.user, companyId) });
});

router.delete('/groups/:id', async (req, res) => {
  const companyId = adminCompany(req);
  const group = await one('SELECT * FROM user_groups WHERE id = ? AND company_id = ?', [req.params.id, companyId]);
  if (!group) throw notFound('Group not found');
  await query('DELETE FROM user_groups WHERE id = ?', [group.id]);
  await act(req, companyId, 'group', group.id, 'group.deleted', `Deleted the group "${group.name}"`);
  realtime.toCompany(companyId, 'groups:changed', {});
  res.json({ groups: await groupsOf(req.user, companyId) });
});

/* ---------------- IP restrictions ---------------- */

async function securityOf(companyId, req) {
  const c = await one('SELECT ip_restrict, ip_restrict_admins, ip_allowlist FROM companies WHERE id = ?', [companyId]);
  if (!c) throw notFound('Company not found');
  return {
    ip_restrict: !!c.ip_restrict, ip_restrict_admins: !!c.ip_restrict_admins, allowlist: ip.readRules(c.ip_allowlist),
    your_ip: ip.normalize(req.ip),
  };
}

router.get('/company/security', async (req, res) => {
  res.json({ security: await securityOf(adminCompany(req), req) });
});

router.patch('/company/security', async (req, res) => {
  const companyId = adminCompany(req);
  const d = validate(z.object({
    ip_restrict: z.boolean(),
    ip_restrict_admins: z.boolean(),
    allowlist: z.array(z.object({ cidr: z.string().trim().min(1).max(60), label: z.string().trim().max(80).nullable().optional() })).max(200),
  }), req.body);
  const errors = {};
  const rules = d.allowlist.map((r, i) => {
    const p = ip.parseRule(r.cidr);
    if (!p) errors[`allowlist.${i}`] = `"${r.cidr}" isn't an IP address or range (e.g. 203.0.113.7 or 203.0.113.0/24)`;
    return { cidr: p ? (p.prefix === (p.family === 'ipv4' ? 32 : 128) ? p.address : `${p.address}/${p.prefix}`) : r.cidr, label: r.label || null };
  });
  if (Object.keys(errors).length) throw badRequest('Some entries are not valid', errors);
  if (d.ip_restrict && !rules.length) throw badRequest('Add at least one allowed address before turning the restriction on');
  // Don't let an admin lock themselves out.
  if (d.ip_restrict && d.ip_restrict_admins && !isOwner(req.user) && !ip.matches(rules, req.ip)) {
    throw badRequest(`Your current address (${ip.normalize(req.ip)}) isn't in the list, so this would lock you out. Add it first.`);
  }
  await query('UPDATE companies SET ip_restrict = ?, ip_restrict_admins = ?, ip_allowlist = ? WHERE id = ?',
    [d.ip_restrict ? 1 : 0, d.ip_restrict_admins ? 1 : 0, JSON.stringify(rules), companyId]);
  await act(req, companyId, 'company', companyId, 'security.ip_updated',
    d.ip_restrict ? `Restricted access to ${rules.length} IP address${rules.length === 1 ? '' : 'es or ranges'}${d.ip_restrict_admins ? ', admins included' : ''}` : 'Turned off IP restrictions');
  res.json({ security: await securityOf(companyId, req) });
});

module.exports = router;
