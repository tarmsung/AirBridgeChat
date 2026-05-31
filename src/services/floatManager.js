// src/services/floatManager.js
// Float account management: balance queries, credit, zone evaluation,
// and Redis block flags.
//
// Design:
//  - debit_float() is handled by the SQL stored procedure in dispatchWorker.
//    This module owns credit (topup/refund) and balance reads.
//  - Float zones drive operational alerts and order blocking:
//      HEALTHY  balance > low_water_mark
//      WARNING  balance <= low_water_mark AND > 5
//      CRITICAL balance <= 5   → sets Redis block key, blocks new orders
//  - Block flag: float:blocked:{network} — no TTL, cleared on topup.
//  - The alertService is called here to avoid circular deps in the cron.

const db    = require('../db');
const redis = require('./redisClient');

/**
 * Redis key for the critical float block flag.
 * @param {string} network
 */
function blockKey(network) {
  return `float:blocked:${network}`;
}

/**
 * Retrieve current balances for all networks.
 * @returns {Promise<Array<{network, current_balance, low_water_mark}>>}
 */
async function getAllBalances() {
  const { rows } = await db.query(
    `SELECT network, current_balance, low_water_mark, last_topped_up_at, updated_at
     FROM float_accounts ORDER BY network`
  );
  return rows;
}

/**
 * Retrieve float account for a single network.
 * @param {string} network
 */
async function getBalance(network) {
  const { rows } = await db.query(
    `SELECT * FROM float_accounts WHERE network = $1`,
    [network]
  );
  return rows[0] || null;
}

/**
 * Determine the float zone for a given account row.
 * @param {{current_balance: string|number, low_water_mark: string|number}} account
 * @returns {'HEALTHY'|'WARNING'|'CRITICAL'}
 */
function getZone(account) {
  const balance = parseFloat(account.current_balance);
  const lwm     = parseFloat(account.low_water_mark);

  if (balance <= 5)   return 'CRITICAL';
  if (balance <= lwm) return 'WARNING';
  return 'HEALTHY';
}

/**
 * Check whether a given network is blocked due to critical float.
 * @param {string} network
 * @returns {Promise<boolean>}
 */
async function isBlocked(network) {
  const val = await redis.get(blockKey(network));
  return val !== null;
}

/**
 * Evaluate float health for a network, set/clear block flags, and
 * trigger alerts via alertService.
 * Called after every debit and on the 5-minute cron.
 *
 * @param {string} network
 */
async function evaluateAndAlert(network) {
  // Lazy-require to avoid circular dependency (alertService → floatManager)
  const alertService = require('./alertService');

  const account = await getBalance(network);
  if (!account) return;

  const zone    = getZone(account);
  const balance = parseFloat(account.current_balance);

  if (zone === 'CRITICAL') {
    // Block new orders for this network
    await redis.set(blockKey(network), '1');
    console.warn(`[Float] CRITICAL block set for ${network} — balance $${balance}`);
    await alertService.sendFloatAlert(network, 'CRITICAL', balance);

  } else if (zone === 'WARNING') {
    // Unblock if previously blocked (balance recovered above $5 but still low)
    await redis.del(blockKey(network));
    await alertService.sendFloatAlert(network, 'WARNING', balance);

  } else {
    // HEALTHY — clear any block that may linger from a previous critical state
    await redis.del(blockKey(network));
  }
}

/**
 * Credit a float account (topup or refund).
 * Inserts a float_movements row and triggers zone evaluation.
 *
 * @param {Object} opts
 * @param {string}  opts.network
 * @param {number}  opts.amount
 * @param {'TOPUP'|'REFUND'} opts.movementType
 * @param {string}  [opts.transactionId]
 * @param {string}  [opts.reference]
 */
async function creditFloat({ network, amount, movementType, transactionId, reference }) {
  const client = await db.getClient();
  try {
    await client.query('BEGIN');

    const { rows } = await client.query(
      `SELECT * FROM float_accounts WHERE network = $1 FOR UPDATE`,
      [network]
    );
    const account = rows[0];
    if (!account) throw new Error(`Float account not found for network: ${network}`);

    const newBalance = parseFloat(account.current_balance) + parseFloat(amount);

    await client.query(
      `UPDATE float_accounts
       SET current_balance = $1, last_topped_up_at = NOW(), updated_at = NOW()
       WHERE network = $2`,
      [newBalance.toFixed(2), network]
    );

    await client.query(
      `INSERT INTO float_movements
         (float_account_id, transaction_id, movement_type, amount, balance_after, reference)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [account.id, transactionId || null, movementType, amount, newBalance.toFixed(2), reference || null]
    );

    await client.query('COMMIT');
    console.info(`[Float] ${movementType} $${amount} to ${network} — new balance $${newBalance.toFixed(2)}`);
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }

  // Re-evaluate zone and clear block flag after credit
  await evaluateAndAlert(network);
}

module.exports = {
  getAllBalances,
  getBalance,
  getZone,
  isBlocked,
  evaluateAndAlert,
  creditFloat,
  blockKey,
};
