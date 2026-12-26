// src/modules/wallet/wallet.js
// Local ledger that mirrors AirBridge's USD wallet with the supplier. With Xash
// the scheduler matches it to the real balance every 5 minutes.
//
// Rechargely holds the real money and (for now) has no balance API, so we
// keep our own running balance:
//   TOPUP       money you sent to Rechargely (Fund Account), via admin
//   DEBIT       written just before a Rechargely auth
//   REVERSAL    auth definitely failed / was refunded to the wallet
//   ADJUSTMENT  daily reconciliation against the Rechargely Transactions report
// Every entry has a unique reference, so writing the same entry twice is a no-op.
//
// Zones: HEALTHY > low-water mark ≥ WARNING > critical ≥ CRITICAL.
// CRITICAL sets wallet:blocked, which stops new orders.

const db    = require('../../shared/db');
const redis = require('../../shared/redis');
const { settings } = require('../../shared/config');

const BLOCK_KEY = 'wallet:blocked';

async function getAccount(currency = 'USD') {
  const { rows } = await db.query('SELECT * FROM wallet_accounts WHERE currency = $1', [currency]);
  return rows[0] || null;
}

function getZone(account) {
  const balance = Number(account.balance);
  if (balance <= settings.walletCriticalBalance()) return 'CRITICAL';
  if (balance <= Number(account.low_water_mark)) return 'WARNING';
  return 'HEALTHY';
}

/**
 * Add a signed entry and update the balance atomically.
 * @returns {Promise<{applied: boolean, balance: number}>} applied=false if the reference already exists
 */
async function addEntry({ type, amount, reference, transactionId = null, note = null, currency = 'USD' }) {
  const client = await db.getClient();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query(
      'SELECT balance FROM wallet_accounts WHERE currency = $1 FOR UPDATE', [currency]);
    if (!rows[0]) throw new Error(`No wallet account for ${currency}`);

    const exists = await client.query('SELECT 1 FROM wallet_ledger WHERE reference = $1', [reference]);
    if (exists.rowCount > 0) {
      await client.query('ROLLBACK');
      return { applied: false, balance: Number(rows[0].balance) };
    }

    const balance = Number((Number(rows[0].balance) + Number(amount)).toFixed(2));
    await client.query(
      'UPDATE wallet_accounts SET balance = $1, updated_at = NOW() WHERE currency = $2', [balance, currency]);
    await client.query(
      `INSERT INTO wallet_ledger (currency, entry_type, amount, balance_after, transaction_id, reference, note)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [currency, type, amount, balance, transactionId, reference, note]);
    await client.query('COMMIT');
    return { applied: true, balance };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

const topUp = ({ amount, reference, note }) =>
  addEntry({ type: 'TOPUP', amount: Math.abs(amount), reference: `topup:${reference}`, note });

const adjust = ({ amount, reference, note }) =>
  addEntry({ type: 'ADJUSTMENT', amount, reference: `adjust:${reference}`, note });

/** Debit for an order, once per order. */
const debitForOrder = (order) => addEntry({
  type: 'DEBIT', amount: -Math.abs(Number(order.amount)), reference: `debit:${order.merchant_ref}`,
  transactionId: order.id, note: `${order.category} ${order.product_name || ''}`.trim(),
});

/** A customer's payment that landed in this wallet (Xash collections), once per order. */
const creditForPayment = (order) => addEntry({
  type: 'TOPUP', amount: Math.abs(Number(order.total_charge)), reference: `payment:${order.merchant_ref}`,
  transactionId: order.id, note: `Customer paid by ${order.payment_method}`,
});

/** Give an order's debit back, once per order (only if it was debited). */
async function reverseForOrder(order, note) {
  const { rowCount } = await db.query('SELECT 1 FROM wallet_ledger WHERE reference = $1', [`debit:${order.merchant_ref}`]);
  if (rowCount === 0) return { applied: false };
  return addEntry({
    type: 'REVERSAL', amount: Math.abs(Number(order.amount)), reference: `reversal:${order.merchant_ref}`,
    transactionId: order.id, note,
  });
}

async function isBlocked() {
  return (await redis.get(BLOCK_KEY)) !== null;
}

/**
 * Can the wallet cover `amount` right now? Checked before the EcoCash push
 * and again before auth.
 */
async function canCover(amount) {
  if (await isBlocked()) return false;
  const account = await getAccount();
  return !!account && Number(account.balance) - Number(amount) >= 0;
}

/**
 * Re-evaluate the zone: set/clear the block flag and alert ops.
 * @returns {Promise<{zone, balance}>}
 */
async function evaluate() {
  const { alertOps } = require('../alerts/ops');
  const account = await getAccount();
  if (!account) return null;
  const zone = getZone(account);
  const balance = Number(account.balance);
  // Orders paid through Xash bring their own money, so they aren't blocked
  const { provider, selfFunding } = require('../payments/methods');
  const blocks = !selfFunding(provider(), (process.env.SUPPLIER || '').toLowerCase());

  if (zone === 'CRITICAL') {
    await redis.set(BLOCK_KEY, '1');
    await alertOps({ key: 'wallet:CRITICAL', cooldownSeconds: 300, subject: blocks ? 'Wallet CRITICAL — orders blocked' : 'Wallet almost empty',
      message: `🚨 Supplier wallet CRITICAL\nBalance: $${balance.toFixed(2)}\n${blocks ? 'New orders are blocked until you top up.' : "Orders still work, because customers' payments cover them. Top up to be safe."}` });
  } else {
    await redis.del(BLOCK_KEY);
    if (zone === 'WARNING') {
      await alertOps({ key: 'wallet:WARNING', cooldownSeconds: 900, subject: 'Wallet low',
        message: `⚠️ Supplier wallet low\nBalance: $${balance.toFixed(2)} (low mark $${Number(account.low_water_mark).toFixed(2)})` });
    }
  }
  return { zone, balance };
}

module.exports = {
  getAccount, getZone, addEntry, topUp, adjust, debitForOrder, creditForPayment, reverseForOrder,
  isBlocked, canCover, evaluate, BLOCK_KEY,
};
