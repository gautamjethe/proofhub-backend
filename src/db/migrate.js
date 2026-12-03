/** Creates the database (if needed) and applies schema.sql. `--reset` drops everything first. */
const fs = require('fs');
const path = require('path');
const mysql = require('mysql2/promise');
const config = require('../config');

(async () => {
  const { database, ...conn } = config.db;
  const c = await mysql.createConnection({ ...conn, multipleStatements: true });
  if (process.argv.includes('--reset')) {
    await c.query(`DROP DATABASE IF EXISTS \`${database}\``);
    console.log(`Dropped database ${database}`);
  }
  await c.query(`CREATE DATABASE IF NOT EXISTS \`${database}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
  await c.query(`USE \`${database}\``);
  await c.query(fs.readFileSync(path.join(__dirname, 'schema.sql'), 'utf8'));
  await c.end();
  console.log(`Schema applied to ${database}`);
})().catch((err) => {
  console.error('Migration failed:', err.message);
  process.exit(1);
});
