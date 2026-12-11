/**
 * Trash: deleting an item stores a snapshot of it and of everything deleted with it, then deletes the rows.
 * Restoring puts the rows back exactly (same ids), so links, notifications and history keep working.
 *
 * What "deleted with it" means is read from the database's foreign keys (ON DELETE CASCADE children are
 * captured; ON DELETE SET NULL children are remembered and re-linked on restore), plus the app-level references
 * listed in VIRTUAL that have no foreign key. Stored file bytes stay on disk until the entry is purged.
 * Nothing else in the app needs to know about the trash: queries never see trashed rows because they're gone.
 */
const { pool, query, one } = require('../db/pool');
const { uuid } = require('./ids');
const { conflict, notFound } = require('./errors');

const RETENTION_DAYS = 30;
/** Never captured or restored through relations. */
const SKIP = new Set(['users', 'companies', 'trash', 'activity_logs', 'notifications', 'roles', 'user_groups', 'user_group_members']);

/** References enforced by the app rather than by foreign keys: [child table, column, parent table]. */
const VIRTUAL = [
  ['files', 'version_of', 'files'],
  ['files', 'task_comment_id', 'task_comments'],
  ['files', 'discussion_id', 'discussions'],
  ['files', 'discussion_comment_id', 'discussion_comments'],
  ['proofs', 'file_id', 'files'],
  ['proof_comments', 'file_id', 'files'],
  ['proof_comments', 'parent_id', 'proof_comments'],
].map(([child, col, parent]) => ({ child, col, parent, pcol: 'id', rule: 'CASCADE', virtual: true }));

/** How a missing parent is described when a restore can't go ahead. */
const NAMES = {
  projects: 'project', tasklists: 'tasklist', tasks: 'parent task', discussions: 'discussion', files: 'file', proofs: 'proof',
  forms: 'form', task_comments: 'comment', discussion_comments: 'reply', companies: 'company', stages: 'stage', users: 'person',
};

let graphPromise = null;
/** Foreign keys, primary keys and nullable columns of the current database (read once). */
function graph() {
  if (!graphPromise) {
    graphPromise = (async () => {
      const [fks] = await pool.query(
        `SELECT k.TABLE_NAME AS child, k.COLUMN_NAME AS col, k.REFERENCED_TABLE_NAME AS parent, k.REFERENCED_COLUMN_NAME AS pcol, r.DELETE_RULE AS rule
           FROM information_schema.KEY_COLUMN_USAGE k
           JOIN information_schema.REFERENTIAL_CONSTRAINTS r
             ON r.CONSTRAINT_SCHEMA = k.CONSTRAINT_SCHEMA AND r.CONSTRAINT_NAME = k.CONSTRAINT_NAME AND r.TABLE_NAME = k.TABLE_NAME
          WHERE k.TABLE_SCHEMA = DATABASE() AND k.REFERENCED_TABLE_NAME IS NOT NULL`);
      const [pks] = await pool.query(
        `SELECT TABLE_NAME AS t, COLUMN_NAME AS c FROM information_schema.KEY_COLUMN_USAGE
          WHERE TABLE_SCHEMA = DATABASE() AND CONSTRAINT_NAME = 'PRIMARY' ORDER BY TABLE_NAME, ORDINAL_POSITION`);
      const [cols] = await pool.query('SELECT TABLE_NAME AS t, COLUMN_NAME AS c, IS_NULLABLE AS n FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE()');
      const rels = [...fks.map((f) => ({ ...f, rule: f.rule === 'SET NULL' ? 'SET NULL' : 'CASCADE', virtual: false })), ...VIRTUAL];
      const byParent = new Map();
      const byChild = new Map();
      for (const r of rels) {
        if (!byParent.has(r.parent)) byParent.set(r.parent, []);
        byParent.get(r.parent).push(r);
        if (!byChild.has(r.child)) byChild.set(r.child, []);
        byChild.get(r.child).push(r);
      }
      const pk = new Map();
      for (const p of pks) {
        if (!pk.has(p.t)) pk.set(p.t, []);
        pk.get(p.t).push(p.c);
      }
      const nullable = new Set(cols.filter((c) => c.n === 'YES').map((c) => `${c.t}.${c.c}`));
      return { byParent, byChild, pk, nullable };
    })().catch((err) => { graphPromise = null; throw err; });
  }
  return graphPromise;
}

const ident = (name) => `\`${String(name).replace(/`/g, '``')}\``;
const uniq = (a) => [...new Set(a)];
function chunks(a, n) {
  const out = [];
  for (let i = 0; i < a.length; i += n) out.push(a.slice(i, i + n));
  return out;
}
/** Every column as its raw text, so values round-trip exactly (dates, decimals, JSON). */
const rawCast = (field) => field.string();

async function rawRows(conn, table, col, values) {
  const out = [];
  for (const part of chunks(uniq(values), 500)) {
    const [rows] = await conn.query({ sql: `SELECT * FROM ${ident(table)} WHERE ${ident(col)} IN (?)`, values: [part], typeCast: rawCast });
    out.push(...rows);
  }
  return out;
}

/** Collect the rows of `table` with these ids and everything that depends on them. */
async function capture(conn, table, ids) {
  const g = await graph();
  const pkOf = (t, r) => (g.pk.get(t) || ['id']).map((c) => r[c]);
  const keyOf = (t, r) => `${t}|${JSON.stringify(pkOf(t, r))}`;
  const seen = new Set();
  const rows = []; // [table, row, via]
  let links = []; // [table, pk values, column, value]: SET NULL children to re-link
  const queue = [[table, 'id', ids, 'root']];
  while (queue.length) {
    const [t, col, values, via] = queue.shift();
    if (!values.length) continue;
    const fresh = [];
    for (const r of await rawRows(conn, t, col, values)) {
      const k = keyOf(t, r);
      if (seen.has(k)) continue;
      seen.add(k);
      rows.push([t, r, via]);
      fresh.push(r);
    }
    if (!fresh.length) continue;
    for (const rel of g.byParent.get(t) || []) {
      if (SKIP.has(rel.child)) continue;
      const vals = uniq(fresh.map((r) => r[rel.pcol]).filter((v) => v !== null && v !== undefined));
      if (!vals.length) continue;
      if (rel.rule === 'SET NULL') {
        for (const kid of await rawRows(conn, rel.child, rel.col, vals)) links.push([rel.child, pkOf(rel.child, kid), rel.col, kid[rel.col]]);
      } else {
        queue.push([rel.child, rel.col, vals, rel.virtual ? 'virtual' : 'fk']);
      }
    }
  }
  links = links.filter(([t, pk]) => !seen.has(`${t}|${JSON.stringify(pk)}`));
  return { rows, links };
}

function wherePk(g, t, pkValues) {
  const cols = g.pk.get(t) || ['id'];
  return { sql: cols.map((c) => `${ident(c)} = ?`).join(' AND '), params: pkValues };
}

/**
 * Move rows to the trash. `table`/`ids` are the item's own rows (e.g. all versions of a file).
 * Returns the trash entry id.
 */
async function moveToTrash({ table, ids, type, title, companyId, projectId, userId, privateTo }) {
  const g = await graph();
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    await conn.query(`SELECT id FROM ${ident(table)} WHERE id IN (?) FOR UPDATE`, [ids]);
    const { rows, links } = await capture(conn, table, ids);
    if (!rows.length) throw notFound();
    const fileKeys = rows.filter(([t]) => t === 'files').map(([, r]) => r.storage_key).filter(Boolean);
    const id = uuid();
    await conn.query(
      `INSERT INTO trash (id, company_id, project_id, entity_type, entity_id, title, private_to, deleted_by, row_count, snapshot, file_keys)
       VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
      [id, companyId || null, projectId || null, type, ids[0], String(title || 'Untitled').slice(0, 300), privateTo || null, userId || null,
        rows.length, JSON.stringify({ v: 1, root: { table, ids }, rows: rows.map(([t, r]) => [t, r]), links }), JSON.stringify(fileKeys)],
    );
    // App-level dependents first (the database doesn't know about them), newest first; then the item itself,
    // which cascades to everything else.
    const own = rows.filter(([, , via]) => via === 'virtual').reverse();
    for (const [t, r] of own) {
      const w = wherePk(g, t, (g.pk.get(t) || ['id']).map((c) => r[c]));
      await conn.query(`DELETE FROM ${ident(t)} WHERE ${w.sql}`, w.params);
    }
    await conn.query(`DELETE FROM ${ident(table)} WHERE id IN (?)`, [ids]);
    await conn.commit();
    return id;
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }
}

/** Adjustments to the item itself when what it lived in has gone (e.g. its tasklist was deleted). */
const FIXUPS = {
  async tasks(conn, row, has, found) {
    if (row.tasklist_id && !has('tasklists', 'id', row.tasklist_id)) {
      const [[list]] = await conn.query('SELECT id FROM tasklists WHERE project_id = ? ORDER BY position LIMIT 1', [row.project_id]);
      if (list) { row.tasklist_id = list.id; found('tasklists', 'id', list.id); }
    }
    if (row.stage_id && !has('stages', 'id', row.stage_id)) {
      const [[stage]] = await conn.query('SELECT id FROM stages WHERE project_id = ? ORDER BY is_done, position LIMIT 1', [row.project_id]);
      row.stage_id = stage ? stage.id : null;
      if (stage) found('stages', 'id', stage.id);
    }
  },
};

/** Put a trash entry's rows back. Returns { restored, skipped }. */
async function restore(entryId) {
  const g = await graph();
  const conn = await pool.getConnection();
  let fkOff = false;
  try {
    await conn.beginTransaction();
    const [[entry]] = await conn.query('SELECT * FROM trash WHERE id = ? FOR UPDATE', [entryId]);
    if (!entry) throw notFound('This item is no longer in the trash');
    const snap = JSON.parse(entry.snapshot);
    const rootIds = new Set(snap.root.ids);
    const items = snap.rows.map(([t, r]) => ({ t, r: { ...r }, ok: true, root: t === snap.root.table && rootIds.has(r.id) }));

    // Which referenced rows exist in the database now.
    const wanted = new Map(); // "parent|pcol" -> Set(values)
    for (const it of items) {
      for (const rel of g.byChild.get(it.t) || []) {
        const v = it.r[rel.col];
        if (v === null || v === undefined) continue;
        const k = `${rel.parent}|${rel.pcol}`;
        if (!wanted.has(k)) wanted.set(k, new Set());
        wanted.get(k).add(v);
      }
    }
    const existing = new Set();
    for (const [k, vals] of wanted) {
      const [parent, pcol] = k.split('|');
      for (const part of chunks([...vals], 500)) {
        const [rows] = await conn.query({ sql: `SELECT ${ident(pcol)} AS v FROM ${ident(parent)} WHERE ${ident(pcol)} IN (?)`, values: [part], typeCast: rawCast });
        for (const r of rows) existing.add(`${k}|${r.v}`);
      }
    }
    // Rows in the snapshot, by referenced column value.
    const index = new Map();
    const indexOf = (t, col) => {
      const k = `${t}|${col}`;
      if (!index.has(k)) {
        const m = new Map();
        for (const it of items) {
          if (it.t !== t) continue;
          const v = it.r[col];
          if (!m.has(v)) m.set(v, []);
          m.get(v).push(it);
        }
        index.set(k, m);
      }
      return index.get(k);
    };
    const inDb = (t, col, v) => existing.has(`${t}|${col}|${v}`);
    const has = (t, col, v) => inDb(t, col, v) || (indexOf(t, col).get(v) || []).some((x) => x.ok);

    const found = (t, col, v) => existing.add(`${t}|${col}|${v}`);
    for (const it of items) if (it.root && FIXUPS[it.t]) await FIXUPS[it.t](conn, it.r, has, found);

    // A row comes back only if everything it points to exists (or comes back with it). Repeat until stable.
    let changed = true;
    while (changed) {
      changed = false;
      for (const it of items) {
        if (!it.ok) continue;
        for (const rel of g.byChild.get(it.t) || []) {
          const v = it.r[rel.col];
          if (v === null || v === undefined || has(rel.parent, rel.pcol, v)) continue;
          if (g.nullable.has(`${it.t}.${rel.col}`) && (rel.rule === 'SET NULL' || it.root)) {
            it.r[rel.col] = null;
          } else {
            it.ok = false;
            it.missing = rel.parent;
            changed = true;
            break;
          }
        }
      }
    }
    const blocked = items.find((it) => it.root && !it.ok);
    if (blocked) {
      // Name the outermost thing that's missing (its project before its tasklist, etc.).
      const missing = (g.byChild.get(blocked.t) || [])
        .filter((rel) => blocked.r[rel.col] !== null && blocked.r[rel.col] !== undefined && !has(rel.parent, rel.pcol, blocked.r[rel.col]))
        .map((rel) => rel.parent);
      const first = ['companies', 'projects', 'tasklists', 'tasks', 'discussions', 'files', 'proofs', 'forms'].find((t) => missing.includes(t)) || blocked.missing;
      const what = NAMES[first] || 'parent item';
      throw conflict(`Restore its ${what} first: it is in the trash or was deleted permanently.`);
    }

    await conn.query('SET FOREIGN_KEY_CHECKS = 0');
    fkOff = true;
    let restored = 0;
    for (const it of items) {
      if (!it.ok) continue;
      const cols = Object.keys(it.r);
      try {
        await conn.query(`INSERT INTO ${ident(it.t)} (${cols.map(ident).join(', ')}) VALUES (?)`, [cols.map((c) => it.r[c])]);
        restored++;
      } catch (err) {
        if (err.code !== 'ER_DUP_ENTRY') throw err;
        // Already there (e.g. the person was added to the project again): fine. Anything else clashes.
        if (!/PRIMARY/.test(err.sqlMessage || '')) {
          throw conflict(`It can't be restored because something with the same name or address exists now (${NAMES[it.t] || it.t.replace(/_/g, ' ')}). Rename or delete that first.`);
        }
      }
    }
    for (const [t, pk, col, val] of snap.links || []) {
      const rel = (g.byChild.get(t) || []).find((r) => r.col === col);
      if (!rel || !has(rel.parent, rel.pcol, val)) continue;
      const w = wherePk(g, t, pk);
      await conn.query(`UPDATE ${ident(t)} SET ${ident(col)} = ? WHERE ${w.sql} AND ${ident(col)} IS NULL`, [val, ...w.params]);
    }
    await conn.query('SET FOREIGN_KEY_CHECKS = 1');
    fkOff = false;
    await conn.query('DELETE FROM trash WHERE id = ?', [entry.id]);
    await conn.commit();
    return { entry, restored, skipped: items.filter((it) => !it.ok).length };
  } catch (err) {
    if (fkOff) await conn.query('SET FOREIGN_KEY_CHECKS = 1').catch(() => {});
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }
}

/** Delete entries for good, with their stored files. Purging a project also purges items trashed from it. */
async function purge(entryIds) {
  if (!entryIds.length) return 0;
  const storage = require('./storage');
  const entries = await query(`SELECT id, entity_type, entity_id, file_keys FROM trash WHERE id IN (?)`, [entryIds]);
  const projectIds = entries.filter((e) => e.entity_type === 'project').map((e) => e.entity_id);
  const nested = projectIds.length ? await query('SELECT id, file_keys FROM trash WHERE project_id IN (?)', [projectIds]) : [];
  const all = [...entries, ...nested.filter((n) => !entries.some((e) => e.id === n.id))];
  if (!all.length) return 0;
  await query('DELETE FROM trash WHERE id IN (?)', [all.map((e) => e.id)]);
  for (const e of all) {
    let keys = [];
    try { keys = JSON.parse(e.file_keys || '[]'); } catch { /* ignore */ }
    for (const key of keys) {
      // A key could have been reused only if the row came back; never delete bytes a live file uses.
      if (await one('SELECT 1 AS x FROM files WHERE storage_key = ? LIMIT 1', [key])) continue;
      await storage.remove(key).catch(() => {});
    }
  }
  return all.length;
}

async function purgeExpired() {
  const rows = await query(`SELECT id FROM trash WHERE deleted_at < NOW() - INTERVAL ${RETENTION_DAYS} DAY LIMIT 500`);
  return purge(rows.map((r) => r.id));
}

function startTrashPurge() {
  const run = () => purgeExpired().catch((err) => console.error('Trash purge failed:', err.message));
  setTimeout(run, 60 * 1000).unref();
  setInterval(run, 6 * 3600 * 1000).unref();
}

module.exports = { RETENTION_DAYS, moveToTrash, restore, purge, purgeExpired, startTrashPurge, capture, graph };
