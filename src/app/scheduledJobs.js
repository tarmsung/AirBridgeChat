// src/app/scheduledJobs.js
// The scheduler's jobs, as plain functions (so tests can call them directly).

const db = require('../shared/db');
const { settings } = require('../shared/config');
const orders = require('../modules/orders/orders');
const profit = require('../modules/orders/profit');
const wallet = require('../modules/wallet/wallet');
const catalogue = require('../modules/catalogue/catalogue');
const suppliers = require('../modules/fulfilment/supplier');
const { settleOrder } = require('../modules/fulfilment/worker');
const receipts = require('../modules/receipts/receipts');
const { reconcilePayment } = require('../modules/payments/reconcile');
const xashPay = require('../modules/payments/xashCollections');
const { sendText } = require('../modules/messaging/client');
const { alertOps } = require('../modules/alerts/ops');

/** Ask the gateway about PENDING orders whose notice may be lost; expire old ones. */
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

/**
 * A Xash payment can arrive up to a day after we cancelled its order. The webhook
 * says so; this finds any whose webhook was lost.
 */
async function findLatePayments() {
  const { rows } = await db.query(
    `SELECT merchant_ref FROM transactions WHERE payment_provider = 'xash' AND status IN ('FAILED','EXPIRED')
       AND created_at > NOW() - INTERVAL '2 days'`);
  if (rows.length === 0) return 0;
  const paid = new Set(await xashPay.completedSince(new Date(Date.now() - 2 * 86400e3).toISOString().slice(0, 10)));
  let found = 0;
  for (const { merchant_ref: ref } of rows) {
    if (paid.has(ref) && (await reconcilePayment(ref, { by: 'scheduler.late' })) === 'PAID') found++;
  }
  return found;
}

/**
 * Xash sales can be looked up, so an order that isn't final (or whose worker
 * died mid-sale) is settled by asking, not by a person.
 */
async function settleOpenSales() {
  const { rows } = await db.query(
    `SELECT merchant_ref, fulfilling_at < NOW() - INTERVAL '24 hours' AS overdue FROM transactions
     WHERE supplier = 'xash' AND (status = 'PROCESSING'
       OR (status = 'FULFILLING' AND fulfilling_at < NOW() - INTERVAL '2 minutes'))
     ORDER BY fulfilling_at LIMIT 100`);
  const results = {};
  for (const r of rows) {
    const status = await settleOrder(r.merchant_ref, { by: 'scheduler.settle' });
    results[status] = (results[status] || 0) + 1;
    if (r.overdue && status === 'PROCESSING') {
      await alertOps({ key: `xash:overdue:${r.merchant_ref}`, cooldownSeconds: 86400, subject: `Xash sale stuck ${r.merchant_ref}`,
        message: `⏳ A Xash sale has been pending for over 24 hours. Ask Xash support; do not sell it again.\n${r.merchant_ref}` });
    }
  }
  return results;
}

/** FULFILLING for too long = the worker died around auth. Never retry: review. */
async function flagStaleFulfilling() {
  const { rows } = await db.query(
    `SELECT merchant_ref FROM transactions
     WHERE status = 'FULFILLING' AND supplier = 'rechargely' AND fulfilling_at < NOW() - make_interval(mins => $1)`,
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

/** Match our ledger to the supplier's real balance (when it can tell us), then check the zone. */
async function checkWallet() {
  const supplier = suppliers.active();
  if (supplier.getBalance) {
    // Mid-sale the two can't agree, so leave it for the next run
    const busy = await db.query(`SELECT 1 FROM transactions WHERE status = 'FULFILLING' LIMIT 1`);
    if (busy.rowCount === 0) {
      try {
        const real = await supplier.getBalance();
        const diff = Number((real - Number((await wallet.getAccount()).balance)).toFixed(2));
        if (diff !== 0) await wallet.adjust({ amount: diff, reference: `sync:${Date.now()}`, note: `Matched to the ${supplier.title} balance` });
      } catch (err) {
        console.error(`[Scheduler] ${supplier.title} balance check failed: ${err.message}`);
      }
    }
  }
  return wallet.evaluate();
}

async function syncCatalogue() {
  const supplier = suppliers.active();
  const r = await catalogue.sync(supplier.getProducts, supplier.name);
  console.info(`[Scheduler] catalogue: ${r.total} products, ${r.created} new (off by default), ${r.hidden} hidden`);
  if (r.created > 0) {
    await alertOps({ key: 'catalogue:new', cooldownSeconds: 3600, subject: `New ${supplier.title} products`,
      message: `🆕 ${r.created} new product(s) synced from ${supplier.title}. They are switched OFF until you enable them.` });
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
  const [day, month] = await Promise.all([profit.lastDay(), profit.thisMonth()]);
  const usd = (n) => `$${n.toFixed(2)}`;
  const earned = day.orders || !day.unknown
    ? `\n💰 Last 24h: sold ${usd(day.sales)}, cost ${usd(day.cost)}, *profit ${usd(day.profit)}*\n💰 This month: sold ${usd(month.sales)}, *profit ${usd(month.profit)}*` : '';
  const test = suppliers.active().isTestKey() ? ' (test mode)' : '';
  await alertOps({ subject: 'Daily summary',
    message: `📊 AirBridge daily summary${test}${earned}\nWallet: $${Number(account.balance).toFixed(2)} (${wallet.getZone(account)})\n` +
      `Last 24h:\n${lines}\nNeeds action:\n${todo}` +
      `${suppliers.active().getBalance ? '' : '\nReconcile the wallet against the Rechargely Transactions report.'}` });
}

module.exports = { reconcilePendingPayments, findLatePayments, settleOpenSales, flagStaleFulfilling, checkWallet, syncCatalogue, dailySummary };
