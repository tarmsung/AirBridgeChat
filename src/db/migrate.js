// src/db/migrate.js
// Applies src/db/migrations/*.sql in order, once each, recorded in
// schema_migrations. Usage: npm run migrate   (uses DATABASE_URL)
//
// Databases set up before this runner existed already have 001 (and maybe
// 002) applied; both are written to be safe to re-run.

const fs   = require('fs');
const path = require('path');
const { Client } = require('pg');

const DIR = path.join(__dirname, 'migrations');

async function migrate(connectionString = process.env.DATABASE_URL, log = console.info) {
  const client = new Client({ connectionString });
  await client.connect();
  try {
    await client.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
      name TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`);
    const { rows } = await client.query('SELECT name FROM schema_migrations');
    const done = new Set(rows.map((r) => r.name));

    const files = fs.readdirSync(DIR).filter((f) => f.endsWith('.sql')).sort();
    for (const file of files) {
      if (done.has(file)) continue;
      const sql = fs.readFileSync(path.join(DIR, file), 'utf8');
      await client.query('BEGIN');
      try {
        await client.query(sql);
        await client.query('INSERT INTO schema_migrations (name) VALUES ($1)', [file]);
        await client.query('COMMIT');
        log(`[migrate] applied ${file}`);
      } catch (err) {
        await client.query('ROLLBACK');
        throw new Error(`${file}: ${err.message}`);
      }
    }
  } finally {
    await client.end();
  }
}

if (require.main === module) {
  require('dotenv').config();
  migrate().then(
    () => console.info('[migrate] up to date'),
    (err) => { console.error('[migrate] failed:', err.message); process.exit(1); },
  );
}

module.exports = { migrate };
