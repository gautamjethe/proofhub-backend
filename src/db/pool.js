const mysql = require('mysql2/promise');
const config = require('../config');

const pool = mysql.createPool({
  ...config.db,
  waitForConnections: true,
  connectionLimit: 15,
  dateStrings: ['DATE'],
  timezone: 'Z',
  namedPlaceholders: false,
});

// Store and compare times in UTC, matching `timezone: 'Z'` above, whatever the server's own zone is.
pool.pool.on('connection', (conn) => conn.query("SET time_zone = '+00:00'"));

/** Run a query and return rows. */
async function query(sql, params = []) {
  const [rows] = await pool.query(sql, params);
  return rows;
}

/** Return first row or null. */
async function one(sql, params = []) {
  const rows = await query(sql, params);
  return rows[0] ?? null;
}

/** Run fn inside a transaction; fn receives a connection with the same query/one helpers. */
async function tx(fn) {
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const helpers = {
      query: async (sql, params = []) => (await conn.query(sql, params))[0],
      one: async (sql, params = []) => (await conn.query(sql, params))[0][0] ?? null,
    };
    const result = await fn(helpers);
    await conn.commit();
    return result;
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }
}

module.exports = { pool, query, one, tx };
