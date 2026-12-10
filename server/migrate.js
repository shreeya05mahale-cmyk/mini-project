/**
 * Non-destructive migration runner.
 *
 * Runs every .sql file in database/migrations/ in filename order, each inside
 * its own transaction. Migration files are written to be idempotent
 * (ADD COLUMN IF NOT EXISTS, DROP CONSTRAINT IF EXISTS + ADD, ...), so running
 * them again on an already-upgraded database changes nothing.
 *
 * Nothing here drops a table or deletes data.
 */

const fs = require('fs');
const path = require('path');
const { withTransaction } = require('./db');

const MIGRATIONS_DIR = path.join(__dirname, '..', 'database', 'migrations');

async function runMigrations({ log = console.log } = {}) {
  if (!fs.existsSync(MIGRATIONS_DIR)) return [];

  const files = fs.readdirSync(MIGRATIONS_DIR)
    .filter(f => f.endsWith('.sql'))
    .sort();

  for (const file of files) {
    const sql = fs.readFileSync(path.join(MIGRATIONS_DIR, file), 'utf8');
    await withTransaction(async (client) => {
      // Serialise concurrent runs (e.g. two server instances starting together)
      await client.query('SELECT pg_advisory_xact_lock(7240001);');
      await client.query(sql);
    });
    log(`[Migrate] Applied ${file}`);
  }
  return files;
}

module.exports = { runMigrations };

// Allow: node server/migrate.js
if (require.main === module) {
  const { pool } = require('./db');
  runMigrations()
    .then(() => { console.log('[Migrate] Database is up to date. No data was removed.'); return pool.end(); })
    .catch(err => { console.error('[Migrate] Failed:', err.message); process.exit(1); });
}
