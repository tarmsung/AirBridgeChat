// src/app/scheduledJobs.js
// The scheduler's jobs, as plain functions (so tests can call them directly).

const db = require('../shared/db');
const { settings } = require('../shared/config');
const orders = require('../modules/orders/orders');
const wallet = require('../modules/wallet/wallet');
const catalogue = require('../modules/catalogue/catalogue');
const rechargely = require('../modules/fulfilment/rechargely');
const receipts = require('../modules/receipts/receipts');
const { reconcilePayment } = require('../modules/payments-ecocash/payments');
const { sendText } = require('../modules/messaging/client');
const { alertOps } = require('../modules/alerts/ops');

/** Poll EcoCash for PENDING orders whose callback may be lost; expire old ones. */
async function reconcilePendingPayments() {
  const { rows } = await db.query(
    `SELECT merchant_ref, created_at < NOW() - make_interval(mins => $2) AS overdue
     FROM transactions
     WHERE status = 'PENDING' AND created_at < NOW() - make_interval(secs => $1)
     ORDER BY created_at LIMIT 100`,
    [settings.pollAfterSeconds(), settings.paymentTimeoutMinutes()]);
  const results = {};
  for (const r of rows) {
    const outcome = await reconcilePayment(r.merchant_ref, { by: 'scheduler.poll', expire: r.overdue });
    results[outcome] = (results[outcome] || 0) + 1;
  }
  return results;
}

/** FULFILLING for too long = the worker died around auth. Never retry: review. */
async function flagStaleFulfilling() {
  const { rows } = await db.query(
    `SELECT merchant_ref FROM transactions
     WHERE status = 'FULFILLING' AND fulfilling_at < NOW() - make_interval(mins => $1)`,
    [settings.fulfillingStaleMinutes()]);
  for (const { merchant_ref: ref } of rows) {
    const o = await orders.transition(ref, orders.STATUS.FULFILLING, orders.STATUS.NEEDS_REVIEW, {
      set: { review_note: 'Stuck in FULFILLING — worker may have stopped during auth' }, by: 'scheduler.stale',
    });
    if (!o) continue;
    await sendText(o.whatsapp_number, receipts.underReview(o));
    await alertOps({ subject: `NEEDS REVIEW ${ref}`,
      message: `🔎 Order stuck in FULFILLING — auth may or may not have been sent. Check the Rechargely Transactions report.\n${ref} · ${o.product_name} · ${o.bill_reference}` });
  }
  return rows.length;
}

const checkWallet = () => wallet.evaluate();

async function syncCatalogue() {
  const r = await catalogue.sync(rechargely.getProducts);
  console.info(`[Scheduler] catalogue: ${r.total} products, ${r.created} new (off by default), ${r.hidden} hidden`);
  if (r.created > 0) {
    await alertOps({ key: 'catalogue:new', cooldownSeconds: 3600, subject: 'New Rechargely products',
      message: `🆕 ${r.created} new product(s) synced from Rechargely. They are switched OFF until you enable them.` });
  }
  return r;
}

async function dailySummary() {
  const account = await wallet.getAccount();
  const { rows } = await db.query(
    `SELECT status, COUNT(*)::int AS n, COALESCE(SUM(amount), 0) AS usd FROM transactions
     WHERE created_at > NOW() - INTERVAL '24 hours' GROUP BY status ORDER BY status`);
  const open = await db.query(
    `SELECT status, COUNT(*)::int AS n FROM transactions WHERE status IN ('NEEDS_REVIEW','PROCESSING','REFUND_DUE') GROUP BY status`);
  const lines = rows.map((r) => `  ${r.status}: ${r.n} ($${Number(r.usd).toFixed(2)})`).join('\n') || '  no orders';
  const todo = open.rows.map((r) => `  ${r.status}: ${r.n}`).join('\n') || '  nothing';
  await alertOps({ subject: 'Daily summary',
    message: `📊 AirBridge daily summary\nWallet: $${Number(account.balance).toFixed(2)} (${wallet.getZone(account)})\n` +
      `Last 24h:\n${lines}\nNeeds action:\n${todo}\nReconcile the wallet against the Rechargely Transactions report.` });
}

module.exports = { reconcilePendingPayments, flagStaleFulfilling, checkWallet, syncCatalogue, dailySummary };
