/**
 * Demo data: 1 platform owner, 2 companies, users, projects, tasks, ~8 weeks of time logs, activity and chat.
 * Safe to re-run only on an empty database (use `npm run db:reset`).
 */
const bcrypt = require('bcryptjs');
const { pool, query, one } = require('./pool');
const { uuid, pickColor } = require('../utils/ids');

const DAY = 86400000;
const daysAgo = (n, hour = 10) => { const d = new Date(Date.now() - n * DAY); d.setUTCHours(hour, 0, 0, 0); return d; };
const dateOnly = (d) => d.toISOString().slice(0, 10);
const pick = (arr, i) => arr[i % arr.length];
let seed = 42;
const rand = () => { seed = (seed * 16807) % 2147483647; return (seed - 1) / 2147483646; };
const randInt = (a, b) => a + Math.floor(rand() * (b - a + 1));

async function main() {
  if (await one('SELECT id FROM users LIMIT 1')) {
    console.log('Database already has data. Run `npm run db:reset` to start fresh.');
    return;
  }
  const hash = await bcrypt.hash('Password@123', 10);

  // Tier 1: platform owner
  const ownerId = uuid();
  await query("INSERT INTO users (id, company_id, full_name, email, password_hash, role, title, avatar_color) VALUES (?,NULL,?,?,?,'owner','Platform Owner',?)",
    [ownerId, 'Olivia Owner', 'owner@workhub.test', hash, '#7c3aed']);

  const companies = [
    {
      name: 'Northwind Studio', admin: ['Aarav Mehta', 'admin@northwind.test', 'Operations Head'],
      users: [['Priya Nair', 'Frontend Developer'], ['Rohan Kulkarni', 'Backend Developer'], ['Sara Thomas', 'UI Designer'],
        ['Vikram Rao', 'QA Engineer'], ['Neha Joshi', 'Project Lead'], ['Kabir Shah', 'DevOps Engineer'], ['Isha Verma', 'Business Analyst']],
      projects: [
        ['Atlas LMS', 'End to End', 'active', -70, 30], ['Harbor Booking App', 'End to End', 'active', -55, 45],
        ['Pinecrest Website', 'AMC', 'active', -120, 240], ['Lumen Analytics', 'Retainer', 'active', -90, 270],
        ['Orbit CRM Revamp', 'End to End', 'on_hold', -40, 60], ['Maple Clinic Portal', 'AMC', 'closed', -200, -20],
        ['Design System 2.0', 'Internal R&D', 'under_review', -30, 40],
      ],
    },
    {
      name: 'Bluefin Labs', admin: ['Meera Iyer', 'admin@bluefin.test', 'Delivery Manager'],
      users: [['Arjun Desai', 'Full-stack Developer'], ['Tanya Kapoor', 'Product Designer'], ['Dev Malhotra', 'QA Lead']],
      projects: [['Coral Payments', 'Retainer', 'active', -50, 120], ['Reef Mobile App', 'End to End', 'active', -35, 55]],
    },
  ];

  const taskTitles = [
    'Setup & cleanup', 'Database schema review', 'Authentication flow', 'UI improvisation', 'QA issues', 'Payment gateway and minor fixes',
    'API listing & Postman collections', 'Admin module', 'Dashboard widgets', 'Notifications service', 'Role based access checks',
    'Reports export', 'Performance tuning', 'Client feedback round', 'Accessibility audit', 'Deployment pipeline',
    'Search & filters', 'Email templates', 'Onboarding screens', 'Bug bash', 'Documentation', 'Meeting',
  ];
  const logNotes = [
    'Worked on API integration and fixed validation issues reported by QA.',
    'Daily stand-up, sprint planning and backlog grooming with the team.',
    'Implemented responsive layout changes and polished the table view.',
    'Investigated production bug, added regression test and deployed hotfix.',
    'Code review for pending pull requests and refactored shared utilities.',
    'Client call to walk through progress; captured feedback in tasks.',
    'Wrote database migration and updated seed data.',
  ];
  const labelSet = [{ name: 'High', color: '#ef4444' }, { name: 'Sprint 4', color: '#6366f1' }, { name: 'Frontend', color: '#0ea5e9' }, { name: 'Backend', color: '#10b981' }];
  const STAGES = [['To-Do', '#475569', 0], ['In Progress', '#2563eb', 0], ['Review', '#d97706', 0], ['Done', '#16a34a', 1]];
  const COLORS = ['#6366f1', '#0ea5e9', '#10b981', '#f59e0b', '#ef4444', '#8b5cf6', '#ec4899', '#14b8a6'];

  for (const [ci, c] of companies.entries()) {
    const companyId = uuid();
    await query('INSERT INTO companies (id, name, admin_email, created_at) VALUES (?,?,?,?)', [companyId, c.name, c.admin[1], daysAgo(220)]);
    const adminId = uuid();
    await query("INSERT INTO users (id, company_id, full_name, email, password_hash, role, title, avatar_color) VALUES (?,?,?,?,?,'admin',?,?)",
      [adminId, companyId, c.admin[0], c.admin[1], hash, c.admin[2], pickColor(c.admin[1])]);
    const domain = c.admin[1].split('@')[1];
    const userIds = [];
    for (const [name, title] of c.users) {
      const id = uuid();
      const email = `${name.split(' ')[0].toLowerCase()}@${domain}`;
      await query("INSERT INTO users (id, company_id, full_name, email, password_hash, role, title, avatar_color) VALUES (?,?,?,?,?,'user',?,?)",
        [id, companyId, name, email, hash, title, pickColor(email)]);
      userIds.push(id);
    }
    const everyone = [adminId, ...userIds];

    for (const [pi, [title, category, status, startOff, endOff]] of c.projects.entries()) {
      const projectId = uuid();
      const manager = pi % 3 === 0 ? adminId : pick(userIds, pi + 4);
      const created = daysAgo(-startOff + 3);
      await query(
        `INSERT INTO projects (id, company_id, title, category, start_date, end_date, status, manager_id, estimated_minutes, color, created_by, created_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
        [projectId, companyId, title, category, dateOnly(daysAgo(-startOff)), pi % 4 === 3 ? null : dateOnly(daysAgo(-endOff)), status, manager,
          randInt(1, 6) * 100 * 60, COLORS[(pi + ci * 3) % COLORS.length], adminId, created],
      );
      const members = [...new Set([manager, adminId, ...userIds.filter((_, i) => (i + pi) % 3 !== 0)])];
      for (const m of members) await query('INSERT INTO project_members (project_id, user_id) VALUES (?,?)', [projectId, m]);
      const stageIds = [];
      for (const [i, [n, col, done]] of STAGES.entries()) {
        const id = uuid(); stageIds.push({ id, done });
        await query('INSERT INTO stages (id, project_id, name, color, position, is_done) VALUES (?,?,?,?,?,?)', [id, projectId, n, col, i, done]);
      }
      const lists = [];
      for (const [i, n] of ['Backend', 'Frontend', 'QA'].slice(0, randInt(2, 3)).entries()) {
        const id = uuid(); lists.push({ id, name: n });
        await query('INSERT INTO tasklists (id, project_id, name, position, created_by, created_at) VALUES (?,?,?,?,?,?)', [id, projectId, n, i, adminId, created]);
      }
      await query("INSERT INTO activity_logs (id, company_id, project_id, user_id, entity_type, entity_id, action, summary, created_at) VALUES (?,?,?,?,'project',?,'project.created',?,?)",
        [uuid(), companyId, projectId, adminId, projectId, `Created project ${title}`, created]);

      // Tasks spread over the project's life so burn-up charts have shape.
      const span = Math.max(10, Math.min(-startOff, 120));
      const taskCount = randInt(9, 16);
      const tasks = [];
      for (let t = 0; t < taskCount; t++) {
        const id = uuid();
        const createdAgo = Math.round(span - (t / taskCount) * span * 0.85);
        const roll = rand();
        const done = status === 'closed' || roll < 0.45;
        const stageIdx = done ? 3 : roll < 0.65 ? 0 : roll < 0.85 ? 1 : 2;
        const progress = done ? 100 : stageIdx === 0 ? 0 : stageIdx === 1 ? pick([20, 40, 60], t) : 80;
        const due = t % 5 === 4 ? null : dateOnly(daysAgo(createdAgo - randInt(5, 40)));
        const completedAt = done ? daysAgo(Math.max(0, createdAgo - randInt(2, 20)), 16) : null;
        const list = pick(lists, t);
        await query(
          `INSERT INTO tasks (id, project_id, tasklist_id, title, description, stage_id, progress, start_date, due_date, labels, position, completed_at, created_by, created_at)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
          [id, projectId, list.id, pick(taskTitles, t + pi * 3), 'Scope and acceptance criteria are tracked in the description.', stageIds[stageIdx].id, progress,
            dateOnly(daysAgo(createdAgo)), due, JSON.stringify(t % 3 === 0 ? [pick(labelSet, t)] : []), t, completedAt, manager, daysAgo(createdAgo)],
        );
        const assignees = [...new Set([pick(members, t), ...(t % 3 === 0 ? [pick(members, t + 2)] : [])])];
        for (const a of assignees) await query('INSERT INTO task_assignees (task_id, user_id) VALUES (?,?)', [id, a]);
        tasks.push({ id, title: pick(taskTitles, t + pi * 3), list: list.name, assignees, progress });
        await query("INSERT INTO activity_logs (id, company_id, project_id, user_id, entity_type, entity_id, action, summary, created_at) VALUES (?,?,?,?,'task',?,'task.created',?,?)",
          [uuid(), companyId, projectId, manager, id, `Created task "${pick(taskTitles, t + pi * 3)}" in ${list.name}`, daysAgo(createdAgo)]);
        if (progress > 0 && progress < 100) {
          await query("INSERT INTO activity_logs (id, company_id, project_id, user_id, entity_type, entity_id, action, summary, meta, created_at) VALUES (?,?,?,?,'task',?,'task.progress',?,?,?)",
            [uuid(), companyId, projectId, assignees[0], id, `Marked progress on the task in ${list.name}`, JSON.stringify({ title: pick(taskTitles, t + pi * 3), progress }), daysAgo(randInt(0, 6), 12)]);
        }
        // a couple of subtasks
        if (t % 4 === 1) {
          for (let s = 0; s < 3; s++) {
            await query(
              `INSERT INTO tasks (id, project_id, tasklist_id, parent_id, title, stage_id, progress, position, completed_at, created_by, created_at)
               VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
              [uuid(), projectId, list.id, id, `${['Design', 'Implement', 'Test'][s]} ${pick(taskTitles, t + pi * 3).toLowerCase()}`, stageIds[s < 2 && done ? 3 : 0].id,
                s < 2 && done ? 100 : 0, s, s < 2 && done ? completedAt : null, manager, daysAgo(createdAgo)],
            );
          }
        }
      }

      // Milestones, events, discussions and notes.
      const msPlan = [['Requirements sign-off', -startOff - 10, true], ['Beta release', Math.round(-startOff / 3), false], ['Go-live', -endOff, false]];
      for (const [mt, ago, done] of msPlan) {
        await query('INSERT INTO milestones (id, project_id, title, due_date, completed_at, created_by, created_at) VALUES (?,?,?,?,?,?,?)',
          [uuid(), projectId, mt, dateOnly(daysAgo(ago)), done || status === 'closed' ? daysAgo(Math.max(ago, 0)) : null, manager, created]);
      }
      if (status !== 'closed') {
        for (const [et, inDays, st, en] of [['Sprint review', 2, '16:00', '17:00'], ['Client demo', 6, '11:00', '12:00'], ['Retrospective', -3, '15:00', '16:00']]) {
          await query('INSERT INTO events (id, project_id, title, event_date, start_time, end_time, created_by) VALUES (?,?,?,?,?,?,?)',
            [uuid(), projectId, et, dateOnly(daysAgo(-inDays)), st, en, manager]);
        }
      }
      const discs = [
        ['Release checklist', 'Let us agree on the release checklist for this milestone. Add anything missing below.', ['Added DB backup step.', 'Can we also include a smoke test on staging?', 'Done, updated the checklist.']],
        ['Design feedback round 2', 'Sharing the updated screens. Please leave feedback by Friday.', ['Looks great overall, minor spacing issue on mobile.', 'Fixed in the latest build.']],
      ];
      for (const [di, [dt, body, replies]] of discs.entries()) {
        const did = uuid();
        await query('INSERT INTO discussions (id, project_id, title, body, pinned, created_by, created_at, last_reply_at) VALUES (?,?,?,?,?,?,?,?)',
          [did, projectId, dt, body, di === 0 ? 1 : 0, manager, daysAgo(10 + di), daysAgo(1 + di)]);
        for (const [ri, rb] of replies.entries()) {
          await query('INSERT INTO discussion_comments (id, discussion_id, user_id, body, created_at) VALUES (?,?,?,?,?)', [uuid(), did, pick(members, ri + di + 1), rb, daysAgo(8 - ri * 2 + di)]);
        }
      }
      await query('INSERT INTO notes (id, project_id, title, body, created_by, updated_by, created_at) VALUES (?,?,?,?,?,?,?)',
        [uuid(), projectId, 'Project brief', `# ${title}\n\n## Goals\n- Ship a reliable first release\n- Keep the client updated weekly\n\n## Environments\n- Staging: shared in the vault\n- Production: managed by DevOps\n\n## Contacts\nProject manager handles client communication.`, manager, manager, created]);
      await query('INSERT INTO notes (id, project_id, title, body, created_by, updated_by, created_at) VALUES (?,?,?,?,?,?,?)',
        [uuid(), projectId, 'Meeting notes', '## Weekly sync\n- Reviewed burn-up chart\n- Two tasks moved to next sprint\n- **Action:** QA to start regression on Monday', adminId, adminId, daysAgo(3)]);

      // Time logs: active projects get ~8 weeks of weekday entries.
      if (status !== 'closed') {
        for (let d = 56; d >= 0; d--) {
          const day = daysAgo(d);
          if ([0, 6].includes(day.getUTCDay())) continue;
          for (const m of members) {
            if (rand() > 0.28) continue;
            const task = rand() < 0.8 ? pick(tasks, randInt(0, tasks.length - 1)) : null;
            const minutes = pick([30, 60, 90, 120, 180, 240, 300, 360, 480], randInt(0, 8));
            const billing = pick(['billable', 'billable', 'non_billable', 'none', 'billed'], randInt(0, 4));
            const note = pick(logNotes, randInt(0, logNotes.length - 1));
            await query(
              `INSERT INTO time_logs (id, company_id, project_id, task_id, user_id, log_date, duration_minutes, description, billing_status, created_at)
               VALUES (?,?,?,?,?,?,?,?,?,?)`,
              [uuid(), companyId, projectId, task?.id || null, m, dateOnly(day), minutes, note, billing, daysAgo(d, 18)],
            );
            if (d < 10) {
              await query("INSERT INTO activity_logs (id, company_id, project_id, user_id, entity_type, entity_id, action, summary, meta, created_at) VALUES (?,?,?,?,'time',?,'time.logged',?,?,?)",
                [uuid(), companyId, projectId, m, task?.id || null, `Logged time in ${title}`, JSON.stringify({ minutes, description: note, task: task?.title || null, log_date: dateOnly(day) }), daysAgo(d, 18)]);
            }
          }
        }
      }
    }

    await query('INSERT INTO announcements (id, company_id, user_id, title, body, pinned, created_at) VALUES (?,?,?,?,?,1,?)',
      [uuid(), companyId, adminId, 'Welcome to Workhub!', 'Log your time daily before 7 PM. Reach out in #general for anything.', daysAgo(5)]);
    await query('INSERT INTO announcements (id, company_id, user_id, title, body, pinned, created_at) VALUES (?,?,?,?,?,0,?)',
      [uuid(), companyId, adminId, `Kudos to the ${pick(['QA', 'design', 'backend'], ci)} team 🎉`, 'Shipped the release with zero critical bugs. Great job everyone!', daysAgo(1)]);

    // Chat: a general group and one DM.
    const general = uuid();
    await query("INSERT INTO chat_channels (id, company_id, type, name, created_by, last_message_at) VALUES (?,?,'group','general',?,?)", [general, companyId, adminId, daysAgo(0, 9)]);
    for (const u of everyone) await query('INSERT INTO chat_members (channel_id, user_id, last_read_at) VALUES (?,?,?)', [general, u, daysAgo(1)]);
    const msgs = [[adminId, 'Good morning team! Sprint review at 4 PM today.'], [userIds[0], 'Noted 👍'], [userIds[1], 'API docs are updated in the shared collection.'], [adminId, 'Thanks! Please log your time before EOD.']];
    for (const [i, [u, b]] of msgs.entries()) {
      await query('INSERT INTO chat_messages (id, channel_id, user_id, body, created_at) VALUES (?,?,?,?,?)', [uuid(), general, u, b, new Date(daysAgo(0, 8).getTime() + i * 600000)]);
    }
    const dm = uuid();
    await query("INSERT INTO chat_channels (id, company_id, type, direct_key, created_by, last_message_at) VALUES (?,?,'direct',?,?,?)", [dm, companyId, [adminId, userIds[0]].sort().join(':'), adminId, daysAgo(0, 11)]);
    await query('INSERT INTO chat_members (channel_id, user_id, last_read_at) VALUES (?,?,?),(?,?,?)', [dm, adminId, daysAgo(0, 12), dm, userIds[0], daysAgo(2)]);
    await query('INSERT INTO chat_messages (id, channel_id, user_id, body, created_at) VALUES (?,?,?,?,?)', [uuid(), dm, adminId, 'Can you pick up the dashboard widget bug today?', daysAgo(0, 11)]);
  }

  console.log('\nSeed complete. All accounts use password: Password@123');
  console.log('  Platform owner : owner@workhub.test');
  console.log('  Company admin  : admin@northwind.test  (Northwind Studio)');
  console.log('  Company user   : priya@northwind.test');
  console.log('  Company admin  : admin@bluefin.test    (Bluefin Labs)\n');
}

main()
  .catch((err) => { console.error('Seed failed:', err); process.exitCode = 1; })
  .finally(() => pool.end());
