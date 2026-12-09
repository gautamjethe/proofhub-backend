
/**
 * Creates database tables and applies schema.sql.
 * Compatible with Railway MySQL and MariaDB.
 *
 * Production safety:
 * - Connects directly to the configured database.
 * - Does not require CREATE DATABASE privileges.
 * - Prevents destructive --reset operations.
 */

const fs = require('fs');
const path = require('path');
const mysql = require('mysql2/promise');
const config = require('../config');

(async () => {
  // Prevent accidental database deletion in production.
  if (process.argv.includes('--reset') && config.isProd) {
    throw new Error(
      'Database reset is disabled in production.'
    );
  }

  const { database, ...conn } = config.db;

  // Connect directly to the configured database.
  const c = await mysql.createConnection({
    ...conn,
    database,
    multipleStatements: true,
  });

  try {
    // Optional reset for local development only.
    if (process.argv.includes('--reset')) {
      await c.query('SET FOREIGN_KEY_CHECKS = 0');

      const [tables] = await c.query(
        'SHOW TABLES'
      );

      for (const row of tables) {
        const tableName = Object.values(row)[0];

        await c.query(
          `DROP TABLE IF EXISTS \`${tableName.replace(/`/g, '``')}\``
        );
      }

      await c.query('SET FOREIGN_KEY_CHECKS = 1');

      console.log(`Existing tables dropped from ${database}`);
    }

    // Read and execute schema.sql.
    const schemaPath = path.join(
      __dirname,
      'schema.sql'
    );

    const schema = fs.readFileSync(
      schemaPath,
      'utf8'
    );

    await c.query(schema);

    console.log(`Schema applied successfully to ${database}`);

    // Columns added after the first release. MySQL 8 has no ADD COLUMN IF NOT EXISTS, so check first.
    const addColumns = [
      ['users', 'totp_secret', 'VARCHAR(255) NULL'],
      ['users', 'totp_enabled', 'TINYINT(1) NOT NULL DEFAULT 0'],
      ['users', 'totp_recovery', 'TEXT NULL'],
      ['users', 'totp_last_step', 'BIGINT NULL'],
      ['users', 'google_sub', 'VARCHAR(64) NULL'],
      ['users', 'email_prefs', 'TEXT NULL'],
    ];
    for (const [table, column, def] of addColumns) {
      const [rows] = await c.query(
        'SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? AND COLUMN_NAME = ?',
        [database, table, column],
      );
      if (!rows.length) {
        await c.query(`ALTER TABLE \`${table}\` ADD COLUMN \`${column}\` ${def}`);
        console.log(`Added ${table}.${column}`);
      }
    }
    const [idx] = await c.query(
      "SELECT 1 FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'users' AND INDEX_NAME = 'uq_users_google_sub'",
      [database],
    );
    if (!idx.length) await c.query('ALTER TABLE users ADD UNIQUE KEY uq_users_google_sub (google_sub)');
  } finally {
    await c.end();
  }
})().catch((err) => {
  console.error('Migration failed:', err.message);
  process.exit(1);
});
