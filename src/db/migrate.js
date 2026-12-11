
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
      ['tasks', 'recurrence', 'VARCHAR(255) NULL'],
      ['files', 'version_of', 'CHAR(36) NULL'],
      ['files', 'version', 'INT NOT NULL DEFAULT 1'],
      ['files', 'is_current', 'TINYINT(1) NOT NULL DEFAULT 1'],
      ['files', 'version_note', 'VARCHAR(500) NULL'],
      ['files', 'task_comment_id', 'CHAR(36) NULL'],
      ['files', 'discussion_id', 'CHAR(36) NULL'],
      ['files', 'discussion_comment_id', 'CHAR(36) NULL'],
      ['notes', 'is_private', 'TINYINT(1) NOT NULL DEFAULT 0'],
      ['chat_messages', 'deleted_at', 'DATETIME NULL'],
      ['chat_messages', 'pinned_at', 'DATETIME NULL'],
      ['chat_messages', 'pinned_by', 'CHAR(36) NULL'],
      ['chat_messages', 'thread_root_id', 'CHAR(36) NULL'],
      ['projects', 'inbound_token', 'VARCHAR(40) NULL'],
      ['note_versions', 'saved_at', 'DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3)'],
      ['users', 'role_id', 'CHAR(36) NULL'],
      ['companies', 'ip_restrict', 'TINYINT(1) NOT NULL DEFAULT 0'],
      ['companies', 'ip_restrict_admins', 'TINYINT(1) NOT NULL DEFAULT 0'],
      ['companies', 'ip_allowlist', 'TEXT NULL'],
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
    // Client and guest tiers were added to users.role later.
    const [[roleCol]] = await c.query(
      "SELECT COLUMN_TYPE AS t FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'users' AND COLUMN_NAME = 'role'", [database]);
    if (roleCol && !roleCol.t.includes("'guest'")) {
      await c.query("ALTER TABLE users MODIFY COLUMN role ENUM('owner','admin','user','client','guest') NOT NULL DEFAULT 'user'");
      console.log('Extended users.role with client and guest');
    }
    const [idx] = await c.query(
      "SELECT 1 FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'users' AND INDEX_NAME = 'uq_users_google_sub'",
      [database],
    );
    if (!idx.length) await c.query('ALTER TABLE users ADD UNIQUE KEY uq_users_google_sub (google_sub)');
    // Indexes for columns added above.
    const indexes = [
      ['files', 'ix_files_version', 'ADD KEY ix_files_version (version_of)'],
      ['files', 'ix_files_attach', 'ADD KEY ix_files_attach (task_comment_id, discussion_id, discussion_comment_id)'],
      ['chat_messages', 'ix_msg_thread', 'ADD KEY ix_msg_thread (thread_root_id, created_at)'],
      ['projects', 'uq_projects_inbound', 'ADD UNIQUE KEY uq_projects_inbound (inbound_token)'],
      ['users', 'ix_users_role', 'ADD KEY ix_users_role (role_id)'],
    ];
    for (const [table, name, ddl] of indexes) {
      const [found] = await c.query('SELECT 1 FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? AND INDEX_NAME = ?', [database, table, name]);
      if (!found.length) await c.query(`ALTER TABLE \`${table}\` ${ddl}`);
    }
  } finally {
    await c.end();
  }
})().catch((err) => {
  console.error('Migration failed:', err.message);
  process.exit(1);
});
