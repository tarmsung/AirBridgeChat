// src/modules/fulfilment/xash.js
// Xash Partners API client (docs: https://docs.partners.xash.co.zw).
//
//   Base:  https://partners.xash.co.zw/api/v1   (xash_test_ keys never move money)
//   1. POST /quotes         checks the recipient, locks the price for 5 minutes
//   2. POST /transactions   buys. `reference` is our order id and the
//                           Idempotency-Key is the quote's requestId, so sending
//                           the same purchase again returns the original sale
//   3. GET  /transactions   what happened to a sale
//
// Unlike Rechargely, an unclear answer is never a dead end: it is reported as
// PROCESSING and check() finds out later. A sale is only called DECLINED when
// Xash says so, or when it can prove the sale never happened.

const axios = require('axios');
const db = require('../../shared/db');
const { settings } = require('../../shared/config');
const { OUTCOME } = require('./rechargely');

const DEFAULT_BASE = 'https://partners.xash.co.zw/api/v1';
const baseUrl = () => (process.env.XASH_BASE_URL || DEFAULT_BASE).replace(/\/$/, '');
const isTestKey = () => String(process.env.XASH_API_KEY || '').startsWith('xash_test_');

// The customer's details are wrong: ask them to fix it
const BAD_DETAILS = new Set(['RECIPIENT_INVALID', 'VALIDATION_FAILED']);
// Nothing can be sold until a person acts
const ACCOUNT_PROBLEM = new Set(['KEY_INVALID', 'KEY_ENVIRONMENT_MISMATCH', 'ABILITY_MISSING', 'IP_NOT_ALLOWED',
  'LIVE_NOT_ENABLED', 'PARTNER_PAUSED', 'INTERNAL_ERROR']);
const NEEDS_OPS = new Set([...ACCOUNT_PROBLEM, 'INSUFFICIENT_BALANCE', 'LIMIT_EXCEEDED']);
// Errors on POST /transactions after which the sale may exist or may still be sent
const UNSETTLED = new Set(['RATE_LIMITED', 'VELOCITY_LIMITED', 'UPSTREAM_UNAVAILABLE', 'IDEMPOTENCY_IN_PROGRESS',
  'IDEMPOTENCY_CONFLICT', 'QUOTE_USED', 'INTERNAL_ERROR']);

const money = (n) => Number(n).toFixed(2);

/** Returns { status, data, ms } for any HTTP answer; throws on network errors and timeouts. */
async function call(method, path, data, headers = {}) {
  const started = Date.now();
  try {
    const res = await axios({
      method, url: `${baseUrl()}${path}`, data,
      headers: { Authorization: `Bearer ${process.env.XASH_API_KEY}`, Accept: 'application/json',
        'Content-Type': 'application/json', ...headers },
      timeout: settings.rechargelyTimeoutMs(), validateStatus: () => true,
    });
    return { status: res.status, data: res.data, headers: res.headers, ms: Date.now() - started };
  } catch (err) {
    err.ms = Date.now() - started;
    throw err;
  }
}

const base = (res) => ({
  httpStatus: res.status, responseCode: res.data?.error?.code || null, message: res.data?.message,
  raw: res.data, livemode: !isTestKey(), ms: res.ms,
});

async function getProducts() {
  const all = [];
  let cursor = null;
  do {
    const res = await call('get', `/products?limit=100${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
    if (res.status !== 200 || !Array.isArray(res.data?.data)) throw new Error(`Xash products: HTTP ${res.status}`);
    all.push(...res.data.data);
    cursor = res.data.meta?.next_cursor || null;
  } while (cursor);
  return all;
}

/** Money we can spend, in USD. */
async function getBalance() {
  const res = await call('get', '/balances');
  const available = Number(res.data?.data?.available);
  if (res.status !== 200 || !Number.isFinite(available)) throw new Error(`Xash balance: HTTP ${res.status}`);
  return available;
}

async function productById(id) {
  const { rows } = await db.query(`SELECT raw FROM products WHERE id = $1 AND supplier = 'xash'`, [id]);
  return rows[0]?.raw || null;
}

/**
 * Quote: checks the recipient and locks the price. No money moves.
 * @param {{requestId, productId, amount, billReference, product?}} req
 *   amount may be null for a "quoted" product: the answer then says how much it is.
 * @returns {Promise<object>} preAuthToken is the quote id; `amount` is the confirmed price
 */
async function preAuth(req) {
  const out = (outcome, request, extra) => ({ step: 'PRE_AUTH', request: { ...request, requestId: req.requestId }, outcome, ...extra });
  const product = req.product || await productById(req.productId);
  if (!product) return out(OUTCOME.UNAVAILABLE, { productId: req.productId }, { error: 'Not a Xash product' });

  const recipient = {};
  for (const field of product.required_fields || []) {
    const key = field.replace('recipient.', '');
    if (['phone', 'meter', 'account'].includes(key)) recipient[key] = req.billReference;
    else if (key === 'months') recipient.months = 1;
  }
  const request = { product: product.code, recipient, ...(product.kind === 'range' ? { amount: money(req.amount) } : {}) };

  let res;
  try {
    res = await call('post', '/quotes', request);
  } catch (err) {
    return out(OUTCOME.UNAVAILABLE, request, { error: err.message, ms: err.ms, supplierWide: false });
  }
  const info = base(res);
  const q = res.data?.data;
  if (res.status === 200 && q?.id) {
    const amount = Number(q.face_value);
    // Never sell at a price the customer didn't agree to
    if (req.amount != null && Math.abs(amount - Number(req.amount)) > 0.001) {
      return out(OUTCOME.INVALID, request, { ...info, responseCode: 'PRICE_CHANGED',
        message: `Price is now ${q.face_value}, expected ${money(req.amount)}` });
    }
    return out(OUTCOME.OK, request, { ...info, preAuthToken: q.id, customerName: q.customer?.name, amount });
  }
  if (BAD_DETAILS.has(info.responseCode)) return out(OUTCOME.INVALID, request, info);
  return out(OUTCOME.UNAVAILABLE, request, { ...info,
    supplierWide: ACCOUNT_PROBLEM.has(info.responseCode), needsOps: NEEDS_OPS.has(info.responseCode) });
}

/** Turn a Xash sale into our outcome. */
function fromSale(step, request, sale, info) {
  const f = sale.fulfilment || {};
  const tokens = Array.isArray(f.tokens) && f.tokens.length
    ? f.tokens.map((t) => (typeof t === 'object' && t ? t.token : t)).filter(Boolean)
    : [f.token || f.pin].filter(Boolean);
  const result = {
    step, request, ...info, responseCode: sale.failure_code || sale.status, saleStatus: sale.status,
    reference: sale.id, token: tokens.join('\n') || null,
    units: f.units ? String(f.units).replace(/\s*kwh\s*$/i, '') : null,
  };
  // An electricity sale can complete before its token arrives: keep checking until it does
  const tokenPending = sale.status === 'completed' && /^zetdc\./.test(sale.product || '') && !result.token;
  if (sale.status === 'completed' && !tokenPending) return { ...result, outcome: OUTCOME.OK };
  if (sale.status === 'failed' || sale.status === 'reversed') {
    return { ...result, outcome: OUTCOME.DECLINED, message: sale.failure_code || sale.status };
  }
  return { ...result, outcome: OUTCOME.PROCESSING };
}

function sendSale(req) {
  return call('post', '/transactions', { quote_id: req.preAuthToken, reference: req.merchantRef },
    { 'Idempotency-Key': req.requestId });
}

/**
 * Buy. Never throws. Unclear answers come back as PROCESSING, for check() to settle.
 * @param {{requestId, preAuthToken, merchantRef}} req
 */
async function auth(req) {
  const request = { requestId: req.requestId, quote_id: req.preAuthToken, reference: req.merchantRef };
  let res;
  try {
    res = await sendSale(req);
  } catch (err) {
    return { step: 'AUTH', request, outcome: OUTCOME.PROCESSING, error: err.message, ms: err.ms };
  }
  const info = base(res);
  if (res.data?.data?.status) return fromSale('AUTH', request, res.data.data, info);
  if (res.status === 429 && ['VELOCITY_LIMITED', 'RATE_LIMITED'].includes(info.responseCode)) {
    return { step: 'AUTH', request, ...info, outcome: OUTCOME.BUSY, retryAfterMs: (Number(res.headers?.['retry-after']) || 10) * 1000 };
  }
  const refused = res.status >= 400 && res.status < 500 && info.responseCode && !UNSETTLED.has(info.responseCode);
  return { step: 'AUTH', request, ...info, outcome: refused ? OUTCOME.DECLINED : OUTCOME.PROCESSING };
}

/**
 * What happened to a sale? Never throws, never sells twice.
 * @param {{saleId?, requestId, preAuthToken, merchantRef}} req
 */
async function check(req) {
  const request = { requestId: req.requestId, reference: req.merchantRef, saleId: req.saleId || null };
  const waiting = (extra) => ({ step: 'CHECK', request, outcome: OUTCOME.PROCESSING, ...extra });
  try {
    if (req.saleId) {
      const res = await call('get', `/transactions/${encodeURIComponent(req.saleId)}`);
      return res.data?.data?.status ? fromSale('CHECK', request, res.data.data, base(res)) : waiting(base(res));
    }
    const found = await call('get', `/transactions?reference=${encodeURIComponent(req.merchantRef)}`);
    if (found.status !== 200 || !Array.isArray(found.data?.data)) return waiting(base(found));
    if (found.data.data[0]) return fromSale('CHECK', request, found.data.data[0], base(found));

    // Xash has no such sale: the request never arrived. Send the identical one again.
    const res = await sendSale(req);
    const info = base(res);
    if (res.data?.data?.status) return fromSale('CHECK', request, res.data.data, info);
    // Quote expired and no sale exists: it definitely never happened
    if (info.responseCode === 'QUOTE_EXPIRED') return { step: 'CHECK', request, ...info, outcome: OUTCOME.DECLINED };
    return waiting(info);
  } catch (err) {
    return waiting({ error: err.message, ms: err.ms });
  }
}

module.exports = {
  name: 'xash', title: 'Xash', preAuthTtlSeconds: () => 240, // quotes last 5 minutes; leave a margin
  preAuth, auth, check, getProducts, getBalance, isTestKey, call, OUTCOME,
};
