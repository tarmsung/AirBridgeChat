// src/modules/admin/routes.js
// Admin API (header X-Admin-Key).
//
//  Dashboard   GET  /admin/dashboard
//  Orders      GET  /admin/orders?status=A,B&limit&offset
//              GET  /admin/orders/:ref            (with every supplier attempt)
//  Review      GET  /admin/review                 (NEEDS_REVIEW, PROCESSING, FULFILLING)
//              POST /admin/orders/:ref/resolve    { outcome: DISPATCHED|REFUND_DUE, note, fulfilmentRef?, token? }
//  Refunds     GET  /admin/refunds
//              POST /admin/orders/:ref/refunded   { refundRef, note? }
//  Wallet      GET  /admin/wallet
//              POST /admin/wallet/topup           { amount, reference, note? }
//              POST /admin/wallet/adjust          { amount (signed), reference, note }
//              POST /admin/wallet/low-water-mark  { amount }
//  Catalogue   GET  /admin/catalogue?category=&enabled=
//              POST /admin/catalogue/sync
//              PATCH /admin/catalogue/products/:id      { enabled?, fee_fixed?, fee_percent?, max_amount_override?, sort_order? }
//              PATCH /admin/catalogue/categories/:cat   { display_name?, fee_fixed?, fee_percent?, max_amount?, sort_order? }

const crypto  = require('crypto');
const express = require('express');
const db      = require('../../shared/db');
const orders  = require('../orders/orders');
const wallet  = require('../wallet/wallet');
const catalogue = require('../catalogue/catalogue');
const refunds = require('../refunds/refunds');
const { resolveReview } = require('../fulfilment/review');
const suppliers = require('../fulfilment/supplier');

const router = express.Router();

router.use((req, res, next) => {
  const given = Buffer.from(String(req.headers['x-admin-key'] || ''));
  const expected = Buffer.from(String(process.env.ADMIN_API_KEY || ''));
  if (!expected.length || given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) {
    return res.status(401).json({ error: 'Unauthorised' });
  }
  next();
});

const wrap = (fn) => (req, res) => fn(req, res).catch((err) => {
  console.error(`[Admin] ${req.method} ${req.path}: ${err.message}`);
  res.status(err.status || 500).json({ error: err.status ? err.message : 'Internal server error' });
});
const bad = (msg) => Object.assign(new Error(msg), { status: 400 });

// ─── Dashboard ───────────────────────────────────────────────────────────────
router.get('/dashboard', wrap(async (_req, res) => {
  const [account, stats] = await Promise.all([
    wallet.getAccount(),
    db.query(`SELECT status, COUNT(*)::int AS n FROM transactions GROUP BY status`),
  ]);
  const last24 = await db.query(
    `SELECT COUNT(*)::int AS orders, COALESCE(SUM(amount) FILTER (WHERE status = 'DISPATCHED'), 0) AS sold
     FROM transactions WHERE created_at > NOW() - INTERVAL '24 hours'`);
  res.json({
    wallet: account && { balance: Number(account.balance), zone: wallet.getZone(account), lowWaterMark: Number(account.low_water_mark) },
    byStatus: Object.fromEntries(stats.rows.map((r) => [r.status, r.n])),
    last24h: { orders: last24.rows[0].orders, soldUsd: Number(last24.rows[0].sold) },
    supplier: suppliers.active().title,
    supplierMode: suppliers.active().isTestKey() ? 'test' : 'live',
  });
}));

// ─── Orders, review, refunds ─────────────────────────────────────────────────
router.get('/orders', wrap(async (req, res) => {
  const limit = Math.min(parseInt(req.query.limit || '50', 10), 200);
  const offset = parseInt(req.query.offset || '0', 10);
  res.json({ orders: await orders.list({ status: req.query.status, limit, offset }) });
}));

router.get('/orders/:ref', wrap(async (req, res) => {
  const order = await orders.getByRef(req.params.ref);
  if (!order) return res.status(404).json({ error: 'Not found' });
  delete order.pre_auth_token;
  res.json({ order, supplierAttempts: await orders.attemptsFor(req.params.ref) });
}));

router.get('/review', wrap(async (_req, res) => {
  res.json({ orders: await orders.list({ status: 'NEEDS_REVIEW,PROCESSING,FULFILLING', limit: 200 }) });
}));

router.post('/orders/:ref/resolve', wrap(async (req, res) => {
  const { outcome, note, fulfilmentRef, token } = req.body || {};
  if (!['DISPATCHED', 'REFUND_DUE'].includes(outcome)) throw bad('outcome must be DISPATCHED or REFUND_DUE');
  if (!note) throw bad('note is required (what you checked with the supplier)');
  const order = await resolveReview(req.params.ref, { outcome, note, fulfilmentRef, token });
  if (!order) return res.status(409).json({ error: 'Order is not waiting for review' });
  res.json({ status: order.status });
}));

router.get('/refunds', wrap(async (_req, res) => res.json({ orders: await refunds.listDue() })));

router.post('/orders/:ref/refunded', wrap(async (req, res) => {
  const { refundRef, note } = req.body || {};
  if (!refundRef) throw bad('refundRef is required');
  const order = await refunds.markRefunded(req.params.ref, { refundRef, note });
  if (!order) return res.status(409).json({ error: 'Order is not REFUND_DUE' });
  res.json({ status: order.status });
}));

// ─── Wallet ──────────────────────────────────────────────────────────────────
router.get('/wallet', wrap(async (_req, res) => {
  const account = await wallet.getAccount();
  const { rows } = await db.query(
    `SELECT entry_type, amount, balance_after, reference, note, created_at FROM wallet_ledger ORDER BY id DESC LIMIT 50`);
  res.json({ balance: Number(account.balance), zone: wallet.getZone(account), blocked: await wallet.isBlocked(), ledger: rows });
}));

router.post('/wallet/topup', wrap(async (req, res) => {
  const { amount, reference, note } = req.body || {};
  if (!(Number(amount) > 0)) throw bad('amount must be a positive number');
  if (!reference) throw bad('reference is required (your Fund Account reference)');
  const r = await wallet.topUp({ amount: Number(amount), reference, note });
  const status = await wallet.evaluate();
  res.json({ applied: r.applied, balance: r.balance, zone: status?.zone });
}));

router.post('/wallet/adjust', wrap(async (req, res) => {
  const { amount, reference, note } = req.body || {};
  if (!Number.isFinite(Number(amount)) || Number(amount) === 0) throw bad('amount must be a non-zero number');
  if (!reference || !note) throw bad('reference and note are required');
  const r = await wallet.adjust({ amount: Number(amount), reference, note });
  await wallet.evaluate();
  res.json(r);
}));

router.post('/wallet/low-water-mark', wrap(async (req, res) => {
  const amount = Number(req.body?.amount);
  if (!(amount >= 0)) throw bad('amount must be zero or more');
  await db.query(`UPDATE wallet_accounts SET low_water_mark = $1 WHERE currency = 'USD'`, [amount]);
  res.json(await wallet.evaluate());
}));

// ─── Catalogue ───────────────────────────────────────────────────────────────
router.get('/catalogue', wrap(async (req, res) => {
  const where = []; const params = [];
  if (req.query.category) { params.push(String(req.query.category).toUpperCase()); where.push(`category = $${params.length}`); }
  if (req.query.enabled !== undefined) { params.push(req.query.enabled === 'true'); where.push(`enabled = $${params.length}`); }
  const { rows } = await db.query(
    `SELECT id, category, biller, name, currency, fixed_price, min_amount, max_amount, enabled, available,
            fee_fixed, fee_percent, max_amount_override, sort_order, synced_at
     FROM products ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY category, biller, sort_order, name`, params);
  const cats = await db.query('SELECT * FROM category_settings ORDER BY sort_order, category');
  res.json({ categories: cats.rows, products: rows });
}));

router.post('/catalogue/sync', wrap(async (_req, res) => {
  res.json(await catalogue.sync(suppliers.active().getProducts, suppliers.active().name));
}));

function patch(table, keyCol, allowed) {
  return wrap(async (req, res) => {
    const body = req.body || {};
    const cols = Object.keys(body).filter((k) => allowed.includes(k));
    if (!cols.length) throw bad(`Nothing to change. Allowed: ${allowed.join(', ')}`);
    const { rows } = await db.query(
      `UPDATE ${table} SET ${cols.map((c, i) => `${c} = $${i + 2}`).join(', ')} WHERE ${keyCol} = $1 RETURNING *`,
      [table === 'products' ? Number(req.params.id) : String(req.params.cat).toUpperCase(), ...cols.map((c) => body[c])]);
    if (!rows[0]) return res.status(404).json({ error: 'Not found' });
    res.json(rows[0]);
  });
}

router.patch('/catalogue/products/:id', patch('products', 'id',
  ['enabled', 'fee_fixed', 'fee_percent', 'max_amount_override', 'sort_order']));
router.patch('/catalogue/categories/:cat', patch('category_settings', 'category',
  ['display_name', 'fee_fixed', 'fee_percent', 'max_amount', 'sort_order']));

module.exports = router;
