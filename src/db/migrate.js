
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
  } finally {
    await c.end();
  }
})().catch((err) => {
  console.error('Migration failed:', err.message);
  process.exit(1);
});
