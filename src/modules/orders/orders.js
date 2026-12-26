// src/modules/orders/orders.js
// The order (stored in `transactions`) and its status machine.
//
//   PENDING ─▶ PAID ─▶ FULFILLING ─▶ DISPATCHED
//      │         │          ├──────▶ PROCESSING ─▶ (review)
//      │         │          ├──────▶ NEEDS_REVIEW ─▶ DISPATCHED | REFUND_DUE
//      │         │          └──────▶ REFUND_DUE ─▶ REFUNDED
//      │         └─────────────────▶ REFUND_DUE (pre-auth failed / wallet empty)
//      ├─▶ FAILED   (EcoCash said failed/cancelled)
//      └─▶ EXPIRED  (no payment in time)
//
// Every change goes through transition(): a single conditional UPDATE (so two
// processes can't both move the same order) plus an audit-log row.

const db = require('../../shared/db');

const STATUS = {
  PENDING: 'PENDING', EXPIRED: 'EXPIRED', PAID: 'PAID', FULFILLING: 'FULFILLING',
  DISPATCHED: 'DISPATCHED', PROCESSING: 'PROCESSING', NEEDS_REVIEW: 'NEEDS_REVIEW',
  REFUND_DUE: 'REFUND_DUE', REFUNDED: 'REFUNDED', FAILED: 'FAILED',
};

const ORDER_COLUMNS = `t.*, c.whatsapp_number`;

async function create(o) {
  const { rows } = await db.query(
    `INSERT INTO transactions
       (customer_id, merchant_ref, category, biller, product_id, product_name, bill_reference,
        amount, platform_fee, total_charge, currency, payer_number, customer_mobile,
        biller_customer_name, rechargely_request_id, pre_auth_token, pre_auth_at, status,
        recipient_number, destination_network, airtime_amount, payment_method, payment_provider, supplier)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'USD',$11,$12,$13,$14,$15,CASE WHEN $15::text IS NULL THEN NULL ELSE NOW() END,'PENDING',$16,$17,$18,$19,$20,$21)
     RETURNING id`,
    [o.customerId, o.merchantRef, o.category, o.biller, o.productId, o.productName, o.billReference,
      o.amount, o.fee, o.totalCharge, o.payerNumber, o.customerMobile,
      o.billerCustomerName || null, o.requestId || null, o.preAuthToken || null,
      // legacy columns, filled for airtime so old reports keep working
      /AIRTIME/.test(o.category) ? o.billReference : null,
      /AIRTIME/.test(o.category) ? o.biller : null,
      /AIRTIME/.test(o.category) ? o.amount : null,
      o.paymentMethod || 'ECOCASH', o.paymentProvider || 'ecocash',
      o.supplier || 'rechargely']);
  return rows[0].id;
}

/** Remember the gateway's own reference for an order's payment. */
async function setPaymentRef(merchantRef, ref) {
  if (!ref) return;
  await db.query('UPDATE transactions SET payment_ref = $2 WHERE merchant_ref = $1', [merchantRef, String(ref).slice(0, 100)]);
}

/** Remember the supplier's own id for a sale that isn't final yet. */
async function setFulfilmentRef(merchantRef, ref) {
  await db.query('UPDATE transactions SET fulfilment_ref = $2 WHERE merchant_ref = $1', [merchantRef, String(ref).slice(0, 120)]);
}

async function getByRef(merchantRef) {
  const { rows } = await db.query(
    `SELECT ${ORDER_COLUMNS} FROM transactions t JOIN customers c ON c.id = t.customer_id
     WHERE t.merchant_ref = $1`, [merchantRef]);
  return rows[0] || null;
}

/**
 * Move an order from one of `from` to `to`, setting extra columns.
 * @returns {Promise<object|null>} the updated order, or null if it wasn't in `from`
 */
async function transition(merchantRef, from, to, { set = {}, by, meta } = {}) {
  const froms = Array.isArray(from) ? from : [from];
  const cols = Object.keys(set);
  const assigns = cols.map((c, i) => `${c} = $${i + 4}`);
  const stamp = { PAID: 'paid_at', DISPATCHED: 'dispatched_at', FAILED: 'failed_at', REFUND_DUE: 'failed_at',
    EXPIRED: 'expired_at', FULFILLING: 'fulfilling_at', REFUNDED: 'refunded_at' }[to];
  if (stamp && !cols.includes(stamp)) assigns.push(`${stamp} = NOW()`);

  const client = await db.getClient();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query(
      `WITH old AS (
         SELECT id, status FROM transactions
         WHERE merchant_ref = $2 AND status = ANY($3::text[]) FOR UPDATE)
       UPDATE transactions t SET status = $1, updated_at = NOW()${assigns.length ? ', ' + assigns.join(', ') : ''}
       FROM old WHERE t.id = old.id
       RETURNING t.id, old.status AS from_status`,
      [to, merchantRef, froms, ...cols.map((c) => set[c])]);
    if (!rows[0]) { await client.query('ROLLBACK'); return null; }

    await client.query(
      `INSERT INTO transaction_audit_log (transaction_id, from_status, to_status, triggered_by, metadata)
       VALUES ($1, $2, $3, $4, $5)`,
      [rows[0].id, rows[0].from_status, to, by || 'system', meta ? JSON.stringify(meta) : null]);
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
  return getByRef(merchantRef);
}

/** Store one supplier call and its raw response. */
async function recordAttempt(orderId, r) {
  await db.query(
    `INSERT INTO fulfilment_attempts
       (transaction_id, request_id, step, outcome, http_status, response_code, livemode, request, response, error, duration_ms)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
    [orderId, r.request.requestId, r.step, r.outcome, r.httpStatus ?? null, r.responseCode ?? null,
      r.livemode ?? null, JSON.stringify(r.request), r.raw === undefined ? null : JSON.stringify(r.raw),
      r.error || null, r.ms ?? null]);
}

async function list({ status, limit = 50, offset = 0 }) {
  const statuses = status ? String(status).split(',') : null;
  const { rows } = await db.query(
    `SELECT t.merchant_ref, t.status, t.category, t.biller, t.product_name, t.bill_reference,
            t.biller_customer_name, t.amount, t.platform_fee, t.total_charge, t.payer_number,
            t.ecocash_ref, t.payment_method, t.payment_ref, t.fulfilment_ref, t.review_note, t.refund_ref,
            t.created_at, t.paid_at, t.fulfilling_at, t.dispatched_at, t.updated_at, c.whatsapp_number
     FROM transactions t JOIN customers c ON c.id = t.customer_id
     ${statuses ? 'WHERE t.status = ANY($3::text[])' : ''}
     ORDER BY t.created_at DESC LIMIT $1 OFFSET $2`,
    statuses ? [limit, offset, statuses] : [limit, offset]);
  return rows;
}

async function attemptsFor(merchantRef) {
  const { rows } = await db.query(
    `SELECT a.step, a.outcome, a.http_status, a.response_code, a.response, a.error, a.created_at
     FROM fulfilment_attempts a JOIN transactions t ON t.id = a.transaction_id
     WHERE t.merchant_ref = $1 ORDER BY a.id`, [merchantRef]);
  return rows;
}

module.exports = { STATUS, create, getByRef, setPaymentRef, setFulfilmentRef, transition, recordAttempt, list, attemptsFor };
