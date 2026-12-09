/** Company user management (owner: any company, admin: own company). */
const router = require('express').Router();
const bcrypt = require('bcryptjs');
const { z } = require('zod');
const { query, one } = require('../db/pool');
const { validate } = require('../utils/validate');
const { notFound, conflict, forbidden, badRequest } = require('../utils/errors');
const { resolveCompany, isOwner } = require('../middleware/access');
const { uuid, pickColor, tempPassword } = require('../utils/ids');
const { sendMail, inviteEmail } = require('../utils/mailer');
const { logActivity } = require('../utils/activity');
const realtime = require('../realtime');

const canManageUsers = (u) => u.role === 'owner' || u.role === 'admin';

/** Directory: everyone in the company can see colleagues (needed for chat, assignment pickers). */
router.get('/', async (req, res) => {
  const companyId = resolveCompany(req.user, req.query.company_id);
  const includeInactive = req.query.include_inactive === '1' && canManageUsers(req.user);
  const where = [];
  const params = [];
  if (companyId) { where.push('u.company_id = ?'); params.push(companyId); } else where.push("u.role <> 'owner'");
  if (!includeInactive) where.push('u.is_active = 1');
  const rows = await query(
    `SELECT u.id, u.company_id, u.full_name, u.email, u.role, u.title, u.avatar_color, u.is_active, u.last_seen_at, u.created_at,
            ${canManageUsers(req.user) ? 'u.totp_enabled,' : ''}
            c.name AS company_name,
            (SELECT COUNT(*) FROM project_members pm WHERE pm.user_id = u.id) AS project_count
       FROM users u LEFT JOIN companies c ON c.id = u.company_id
      WHERE ${where.join(' AND ')} ORDER BY u.full_name`,
    params,
  );
  res.json({
    users: rows.map(({ totp_enabled, ...r }) => ({
      ...r, project_count: Number(r.project_count), online: realtime.isOnline(r.id),
      ...(totp_enabled !== undefined ? { two_factor_enabled: !!totp_enabled } : {}),
    })),
  });
});

router.post('/', async (req, res) => {
  if (!canManageUsers(req.user)) throw forbidden();
  const data = validate(z.object({
    full_name: z.string().trim().min(1).max(160),
    email: z.string().trim().toLowerCase().email(),
    role: z.enum(['admin', 'user']).default('user'),
    title: z.string().trim().max(120).optional(),
    company_id: z.string().optional(),
  }), req.body);
  const companyId = resolveCompany(req.user, data.company_id);
  if (!companyId) throw badRequest('company_id is required');
  const company = await one('SELECT id, name FROM companies WHERE id = ?', [companyId]);
  if (!company) throw notFound('Company not found');
  if (await one('SELECT id FROM users WHERE email = ?', [data.email])) throw conflict('A user with this email already exists');

  const id = uuid();
  const password = tempPassword();
  await query(
    `INSERT INTO users (id, company_id, full_name, email, password_hash, role, title, avatar_color, must_change_password)
     VALUES (?,?,?,?,?,?,?,?,1)`,
    [id, companyId, data.full_name, data.email, await bcrypt.hash(password, 10), data.role, data.title || null, pickColor(data.email)],
  );
  const mail = await sendMail(inviteEmail({ name: data.full_name, email: data.email, password, companyName: company.name, role: data.role }));
  await logActivity({ companyId, userId: req.user.id, entityType: 'user', entityId: id, action: 'user.invited', summary: `Invited ${data.full_name}` });
  res.status(201).json({
    user: await one('SELECT id, company_id, full_name, email, role, title, avatar_color, is_active FROM users WHERE id = ?', [id]),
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
    role: z.enum(['admin', 'user']).optional(),
    is_active: z.boolean().optional(),
  }), req.body);
  if (target.id === req.user.id && (data.is_active === false || data.role === 'user')) {
    throw badRequest('You cannot deactivate or demote yourself');
  }
  const keys = Object.keys(data);
  if (keys.length) {
    await query(`UPDATE users SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`, [...keys.map((k) => (typeof data[k] === 'boolean' ? Number(data[k]) : data[k])), target.id]);
  }
  if (data.is_active === false) realtime.toUser(target.id, 'session:revoked', { reason: 'Account deactivated' });
  if (data.is_active !== undefined && !!target.is_active !== data.is_active) {
    await logActivity({ companyId: target.company_id, userId: req.user.id, entityType: 'user', entityId: target.id, action: data.is_active ? 'user.activated' : 'user.deactivated', summary: `${data.is_active ? 'Reactivated' : 'Deactivated'} ${target.full_name}` });
  }
  res.json({ user: await one('SELECT id, company_id, full_name, email, role, title, avatar_color, is_active FROM users WHERE id = ?', [target.id]) });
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
