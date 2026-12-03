/** Platform Owner portal: onboard and manage companies. */
const router = require('express').Router();
const bcrypt = require('bcryptjs');
const { z } = require('zod');
const { query, one, tx } = require('../db/pool');
const { validate } = require('../utils/validate');
const { notFound, conflict } = require('../utils/errors');
const { requireRole } = require('../middleware/auth');
const { uuid, pickColor, tempPassword } = require('../utils/ids');
const { sendMail, inviteEmail } = require('../utils/mailer');
const { logActivity } = require('../utils/activity');
const realtime = require('../realtime');

router.use(requireRole('owner'));

router.get('/', async (_req, res) => {
  const rows = await query(`
    SELECT c.*,
      (SELECT COUNT(*) FROM users u WHERE u.company_id = c.id AND u.is_active = 1) AS user_count,
      (SELECT COUNT(*) FROM projects p WHERE p.company_id = c.id AND p.archived_at IS NULL) AS project_count,
      (SELECT COALESCE(SUM(t.duration_minutes),0) FROM time_logs t WHERE t.company_id = c.id) AS logged_minutes,
      (SELECT u.full_name FROM users u WHERE u.company_id = c.id AND u.role = 'admin' ORDER BY u.created_at LIMIT 1) AS admin_name
    FROM companies c ORDER BY c.created_at DESC`);
  res.json({ companies: rows.map((r) => ({ ...r, user_count: Number(r.user_count), project_count: Number(r.project_count), logged_minutes: Number(r.logged_minutes) })) });
});

router.post('/', async (req, res) => {
  const data = validate(z.object({
    name: z.string().trim().min(2).max(160),
    admin_name: z.string().trim().min(1).max(160),
    admin_email: z.string().trim().toLowerCase().email(),
  }), req.body);

  if (await one('SELECT id FROM users WHERE email = ?', [data.admin_email])) {
    throw conflict('A user with this email already exists');
  }
  const companyId = uuid();
  const adminId = uuid();
  const password = tempPassword();
  await tx(async (db) => {
    await db.query('INSERT INTO companies (id, name, admin_email) VALUES (?,?,?)', [companyId, data.name, data.admin_email]);
    await db.query(
      `INSERT INTO users (id, company_id, full_name, email, password_hash, role, avatar_color, must_change_password)
       VALUES (?,?,?,?,?,'admin',?,1)`,
      [adminId, companyId, data.admin_name, data.admin_email, await bcrypt.hash(password, 10), pickColor(data.admin_email)],
    );
  });
  const mail = await sendMail(inviteEmail({ name: data.admin_name, email: data.admin_email, password, companyName: data.name, role: 'admin' }));
  await logActivity({ companyId, userId: req.user.id, entityType: 'company', entityId: companyId, action: 'company.created', summary: `Onboarded company ${data.name}` });

  // When email is not configured the owner needs the password to hand over manually.
  res.status(201).json({
    company: await one('SELECT * FROM companies WHERE id = ?', [companyId]),
    invitation: { email: data.admin_email, delivered: mail.delivered, temp_password: mail.delivered ? undefined : password },
  });
});

router.get('/:id', async (req, res) => {
  const company = await one('SELECT * FROM companies WHERE id = ?', [req.params.id]);
  if (!company) throw notFound('Company not found');
  const users = await query(
    `SELECT id, full_name, email, role, title, is_active, avatar_color, created_at FROM users WHERE company_id = ? ORDER BY role, full_name`,
    [company.id],
  );
  const projects = await query(
    `SELECT p.id, p.title, p.category, p.status, p.start_date, p.end_date,
            (SELECT COALESCE(SUM(t.duration_minutes),0) FROM time_logs t WHERE t.project_id = p.id) AS logged_minutes,
            (SELECT COUNT(*) FROM project_members pm WHERE pm.project_id = p.id) AS member_count
       FROM projects p WHERE p.company_id = ? AND p.archived_at IS NULL ORDER BY p.title`,
    [company.id],
  );
  res.json({
    company,
    users,
    projects: projects.map((p) => ({ ...p, logged_minutes: Number(p.logged_minutes), member_count: Number(p.member_count) })),
  });
});

router.patch('/:id', async (req, res) => {
  const data = validate(z.object({
    name: z.string().trim().min(2).max(160).optional(),
    status: z.enum(['active', 'suspended', 'archived']).optional(),
  }), req.body);
  const company = await one('SELECT * FROM companies WHERE id = ?', [req.params.id]);
  if (!company) throw notFound('Company not found');
  const keys = Object.keys(data);
  if (keys.length) await query(`UPDATE companies SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`, [...keys.map((k) => data[k]), company.id]);
  if (data.status && data.status !== 'active') {
    // Kick connected sessions; their next API call will be refused.
    realtime.toCompany(company.id, 'session:revoked', { reason: `Company ${data.status}` });
  }
  if (data.status && data.status !== company.status) {
    await logActivity({ companyId: company.id, userId: req.user.id, entityType: 'company', entityId: company.id, action: `company.${data.status}`, summary: `Company ${company.name} set to ${data.status}` });
  }
  res.json({ company: await one('SELECT * FROM companies WHERE id = ?', [company.id]) });
});

module.exports = router;
