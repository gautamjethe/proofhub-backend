/** Company user management (owner: any company, admin: own company). */
const router = require('express').Router();
const bcrypt = require('bcryptjs');
const { z } = require('zod');
const { query, one, tx } = require('../db/pool');
const { validate } = require('../utils/validate');
const { notFound, conflict, forbidden, badRequest } = require('../utils/errors');
const { resolveCompany, isOwner, isExternal, peopleVisibility } = require('../middleware/access');
const { uuid, pickColor, tempPassword } = require('../utils/ids');
const { sendMail, inviteEmail } = require('../utils/mailer');
const { logActivity } = require('../utils/activity');
const { notify } = require('../utils/notify');
const realtime = require('../realtime');

const canManageUsers = (u) => u.role === 'owner' || u.role === 'admin';
const TIERS = ['admin', 'user', 'client', 'guest'];

/**
 * Directory. Admins and people with "See the company directory" see the whole company; everyone else
 * (including clients and guests) sees only people who share a project with them.
 */
router.get('/', async (req, res) => {
  const companyId = resolveCompany(req.user, req.query.company_id);
  const manager = canManageUsers(req.user);
  const includeInactive = req.query.include_inactive === '1' && manager;
  const where = [];
  const params = [];
  if (companyId) { where.push('u.company_id = ?'); params.push(companyId); } else where.push("u.role <> 'owner'");
  if (!manager) {
    const vis = peopleVisibility(req.user);
    where.push(vis.sql);
    params.push(...vis.params);
  }
  if (!includeInactive) where.push('u.is_active = 1');
  const rows = await query(
    `SELECT u.id, u.company_id, u.full_name, u.email, u.role, u.role_id, r.name AS role_name, u.title, u.avatar_color, u.is_active, u.last_seen_at, u.created_at,
            ${manager ? 'u.totp_enabled,' : ''}
            c.name AS company_name,
            (SELECT COUNT(*) FROM project_members pm WHERE pm.user_id = u.id) AS project_count
       FROM users u LEFT JOIN companies c ON c.id = u.company_id
       LEFT JOIN roles r ON r.id = u.role_id AND r.base = u.role AND r.system_key IS NULL
      WHERE ${where.join(' AND ')} ORDER BY u.full_name`,
    params,
  );
  const groups = rows.length && !isExternal(req.user)
    ? await query('SELECT m.user_id, m.group_id FROM user_group_members m WHERE m.user_id IN (?)', [rows.map((r) => r.id)])
    : [];
  res.json({
    users: rows.map(({ totp_enabled, ...r }) => ({
      ...r, role_id: r.role_name ? r.role_id : null, project_count: Number(r.project_count), online: realtime.isOnline(r.id),
      is_external: r.role === 'client' || r.role === 'guest',
      group_ids: groups.filter((g) => g.user_id === r.id).map((g) => g.group_id),
      ...(totp_enabled !== undefined ? { two_factor_enabled: !!totp_enabled } : {}),
    })),
  });
});

/** A custom role picks the tier; otherwise the tier given. Returns { role, role_id }. */
async function resolveRole(companyId, tier, roleId) {
  if (roleId) {
    const role = await one('SELECT id, base FROM roles WHERE id = ? AND company_id = ? AND system_key IS NULL', [roleId, companyId]);
    if (!role) throw badRequest('Role not found');
    return { role: role.base, role_id: role.id };
  }
  return { role: tier || 'user', role_id: null };
}

/** Projects of the company, checked; returns their ids. */
async function companyProjects(companyId, ids) {
  const unique = [...new Set(ids || [])];
  if (!unique.length) return [];
  const rows = await query('SELECT id FROM projects WHERE company_id = ? AND id IN (?)', [companyId, unique]);
  if (rows.length !== unique.length) throw badRequest('Some projects were not found');
  return unique;
}

router.post('/', async (req, res) => {
  if (!canManageUsers(req.user)) throw forbidden();
  const data = validate(z.object({
    full_name: z.string().trim().min(1).max(160),
    email: z.string().trim().toLowerCase().email(),
    role: z.enum(TIERS).default('user'),
    role_id: z.string().nullable().optional(),
    title: z.string().trim().max(120).optional(),
    company_id: z.string().optional(),
    project_ids: z.array(z.string()).max(500).optional(),
  }), req.body);
  const companyId = resolveCompany(req.user, data.company_id);
  if (!companyId) throw badRequest('company_id is required');
  const company = await one('SELECT id, name FROM companies WHERE id = ?', [companyId]);
  if (!company) throw notFound('Company not found');
  if (await one('SELECT id FROM users WHERE email = ?', [data.email])) throw conflict('A user with this email already exists');
  const { role, role_id: roleId } = await resolveRole(companyId, data.role, data.role_id);
  const projectIds = await companyProjects(companyId, data.project_ids);

  const id = uuid();
  const password = tempPassword();
  await tx(async (db) => {
    await db.query(
      `INSERT INTO users (id, company_id, full_name, email, password_hash, role, role_id, title, avatar_color, must_change_password)
       VALUES (?,?,?,?,?,?,?,?,?,1)`,
      [id, companyId, data.full_name, data.email, await bcrypt.hash(password, 10), role, roleId, data.title || null, pickColor(data.email)],
    );
    for (const pid of projectIds) await db.query('INSERT IGNORE INTO project_members (project_id, user_id) VALUES (?,?)', [pid, id]);
  });
  const mail = await sendMail(inviteEmail({ name: data.full_name, email: data.email, password, companyName: company.name, role }));
  await logActivity({ companyId, userId: req.user.id, entityType: 'user', entityId: id, action: 'user.invited', summary: `Invited ${data.full_name}${role === 'client' ? ' as a client' : role === 'guest' ? ' as a guest' : ''}` });
  res.status(201).json({
    user: await one('SELECT id, company_id, full_name, email, role, role_id, title, avatar_color, is_active FROM users WHERE id = ?', [id]),
    invitation: { email: data.email, delivered: mail.delivered, temp_password: mail.delivered ? undefined : password },
  });
});

async function loadManagedUser(actor, id) {
  const target = await one('SELECT * FROM users WHERE id = ?', [id]);
  if (!target || target.role === 'owner') throw notFound('User not found');
  if (!isOwner(actor) && target.company_id !== actor.company_id) throw notFound('User not found');
  return target;
}

router.patch('/:id', async (req, res) => {
  if (!canManageUsers(req.user)) throw forbidden();
  const target = await loadManagedUser(req.user, req.params.id);
  const data = validate(z.object({
    full_name: z.string().trim().min(1).max(160).optional(),
    title: z.string().trim().max(120).nullable().optional(),
    role: z.enum(TIERS).optional(),
    role_id: z.string().nullable().optional(),
    is_active: z.boolean().optional(),
  }), req.body);
  const roleChange = data.role !== undefined || data.role_id !== undefined;
  if (target.id === req.user.id && (data.is_active === false || roleChange)) {
    throw badRequest('You cannot deactivate yourself or change your own role');
  }
  const set = {};
  for (const k of ['full_name', 'title', 'is_active']) if (data[k] !== undefined) set[k] = typeof data[k] === 'boolean' ? Number(data[k]) : data[k];
  if (roleChange) {
    const next = await resolveRole(target.company_id, data.role || (data.role_id === null ? target.role : undefined), data.role_id);
    if (next.role === 'client' || next.role === 'guest') {
      const managed = await query('SELECT title FROM projects WHERE manager_id = ? LIMIT 3', [target.id]);
      if (managed.length) throw badRequest(`${target.full_name} manages ${managed.map((p) => p.title).join(', ')}. Choose another project manager first.`);
    }
    set.role = next.role;
    set.role_id = next.role_id;
  }
  const keys = Object.keys(set);
  if (keys.length) await query(`UPDATE users SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`, [...keys.map((k) => set[k]), target.id]);
  if (data.is_active === false) realtime.toUser(target.id, 'session:revoked', { reason: 'Account deactivated' });
  if (data.is_active !== undefined && !!target.is_active !== data.is_active) {
    await logActivity({ companyId: target.company_id, userId: req.user.id, entityType: 'user', entityId: target.id, action: data.is_active ? 'user.activated' : 'user.deactivated', summary: `${data.is_active ? 'Reactivated' : 'Deactivated'} ${target.full_name}` });
  }
  if (roleChange && (set.role !== target.role || set.role_id !== target.role_id)) {
    const name = set.role_id ? (await one('SELECT name FROM roles WHERE id = ?', [set.role_id]))?.name : { admin: 'Admin', user: 'Member', client: 'Client', guest: 'Guest' }[set.role];
    await logActivity({ companyId: target.company_id, userId: req.user.id, entityType: 'user', entityId: target.id, action: 'user.role_changed', summary: `Changed ${target.full_name}'s role to ${name}` });
    realtime.toUser(target.id, 'auth:changed', {});
  }
  res.json({ user: await one('SELECT id, company_id, full_name, email, role, role_id, title, avatar_color, is_active FROM users WHERE id = ?', [target.id]) });
});

/** Which of the company's projects a person is on (for giving clients and guests access to selected projects). */
router.get('/:id/projects', async (req, res) => {
  if (!canManageUsers(req.user)) throw forbidden();
  const target = await loadManagedUser(req.user, req.params.id);
  const rows = await query(
    `SELECT p.id, p.title, p.color, p.archived_at, p.manager_id = ? AS is_manager,
            EXISTS (SELECT 1 FROM project_members pm WHERE pm.project_id = p.id AND pm.user_id = ?) AS is_member
       FROM projects p WHERE p.company_id = ? ORDER BY p.archived_at IS NOT NULL, p.title`,
    [target.id, target.id, target.company_id],
  );
  res.json({ projects: rows.map((r) => ({ ...r, is_manager: !!r.is_manager, is_member: !!r.is_member, archived: !!r.archived_at })) });
});

router.put('/:id/projects', async (req, res) => {
  if (!canManageUsers(req.user)) throw forbidden();
  const target = await loadManagedUser(req.user, req.params.id);
  const { project_ids } = validate(z.object({ project_ids: z.array(z.string()).max(1000) }), req.body);
  const wanted = await companyProjects(target.company_id, project_ids);
  const before = (await query(
    'SELECT pm.project_id, p.manager_id FROM project_members pm JOIN projects p ON p.id = pm.project_id WHERE pm.user_id = ? AND p.company_id = ?',
    [target.id, target.company_id])).map((r) => ({ id: r.project_id, manages: r.manager_id === target.id }));
  const removed = before.filter((b) => !wanted.includes(b.id));
  const blocked = removed.filter((b) => b.manages);
  if (blocked.length) throw badRequest(`${target.full_name} manages one of those projects. Choose another project manager first.`);
  const added = wanted.filter((id) => !before.some((b) => b.id === id));
  await tx(async (db) => {
    for (const r of removed) {
      await db.query('DELETE FROM project_members WHERE project_id = ? AND user_id = ?', [r.id, target.id]);
      await db.query('DELETE ta FROM task_assignees ta JOIN tasks t ON t.id = ta.task_id WHERE t.project_id = ? AND ta.user_id = ?', [r.id, target.id]);
    }
    for (const id of added) await db.query('INSERT IGNORE INTO project_members (project_id, user_id) VALUES (?,?)', [id, target.id]);
  });
  for (const id of added) {
    const p = await one('SELECT id, title FROM projects WHERE id = ?', [id]);
    await notify([target.id], { type: 'project.assigned', title: `You were added to ${p.title}`, link: `/projects/${p.id}/tasks`, actorId: req.user.id });
    realtime.toProject(id, 'project:updated', { projectId: id });
  }
  for (const r of removed) realtime.toProject(r.id, 'project:updated', { projectId: r.id });
  if (added.length || removed.length) {
    await logActivity({ companyId: target.company_id, userId: req.user.id, entityType: 'user', entityId: target.id, action: 'user.projects_changed',
      summary: `Changed ${target.full_name}'s projects (${added.length} added, ${removed.length} removed)` });
  }
  res.json({ ok: true, added: added.length, removed: removed.length });
});

router.post('/:id/reset-password', async (req, res) => {
  if (!canManageUsers(req.user)) throw forbidden();
  const target = await loadManagedUser(req.user, req.params.id);
  const password = tempPassword();
  await query('UPDATE users SET password_hash = ?, must_change_password = 1 WHERE id = ?', [await bcrypt.hash(password, 10), target.id]);
  const company = await one('SELECT name FROM companies WHERE id = ?', [target.company_id]);
  const mail = await sendMail(inviteEmail({ name: target.full_name, email: target.email, password, companyName: company?.name || '', role: target.role }));
  res.json({ invitation: { email: target.email, delivered: mail.delivered, temp_password: mail.delivered ? undefined : password } });
});

/** For someone who lost their phone and recovery codes: they sign in with the password alone and can set 2FA up again. */
router.post('/:id/reset-2fa', async (req, res) => {
  if (!canManageUsers(req.user)) throw forbidden();
  const target = await loadManagedUser(req.user, req.params.id);
  await query('UPDATE users SET totp_enabled = 0, totp_secret = NULL, totp_recovery = NULL, totp_last_step = NULL WHERE id = ?', [target.id]);
  res.json({ ok: true });
});

module.exports = router;
