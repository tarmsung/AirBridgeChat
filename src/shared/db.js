// src/shared/db.js
// PostgreSQL connection pool via node-postgres (pg).
// A single pool is shared across the entire process — never create ad-hoc
// Client instances outside of this module.

const { Pool } = require('pg');

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  // Keep at most 10 idle connections so we don't starve the DB server.
  max: 10,
  idleTimeoutMillis: 30_000,
  connectionTimeoutMillis: 5_000,
});

pool.on('error', (err) => {
  console.error('[DB] Unexpected idle client error:', err.message);
});

/**
 * Execute a parameterised query against the pool.
 * @param {string} text   - SQL with $1, $2 … placeholders
 * @param {Array}  params - Bound parameter values
 */
async function query(text, params) {
  const start = Date.now();
  const result = await pool.query(text, params);
  const duration = Date.now() - start;
  if (process.env.NODE_ENV !== 'production') {
    console.debug(`[DB] query (${duration}ms) ${text.substring(0, 80)}`);
  }
  return result;
}

/**
 * Acquire a dedicated client for multi-statement transactions.
 * Caller MUST call client.release() in a finally block.
 */
async function getClient() {
  return pool.connect();
}

module.exports = { query, getClient, pool };
