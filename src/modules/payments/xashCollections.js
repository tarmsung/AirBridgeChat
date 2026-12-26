// src/modules/payments/xashCollections.js
// Take a customer's payment through Xash (docs: /collections). Uses the same
// key as Xash sales. The money lands in our Xash balance, where it can only buy
// Xash products: it can't be withdrawn, and Xash has no refund call.
//
//   ECOCASH   the customer approves a prompt on their phone
//   OMARI     the customer gets a code by SMS and sends it to us in the chat
//   INNBUCKS  the customer enters our code in the InnBucks app
//
// `reference` and the Idempotency-Key are both our order id, so starting the
// same payment again always returns the original.

const { call, isTestKey } = require('../fulfilment/xash');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const MAX_WAIT_SECONDS = 5; // a customer is waiting in the chat

/** A payment Xash refused: nothing was sent to the customer. */
class PaymentRefused extends Error {
  constructor(code, message) { super(`${code}: ${message || ''}`.trim()); this.code = code; }
}

const RETRY = new Set(['UPSTREAM_UNAVAILABLE', 'RATE_LIMITED', 'IDEMPOTENCY_IN_PROGRESS', 'INTERNAL_ERROR']);
const waitFor = (res) => sleep(Math.min(Number(res.headers?.['retry-after']) || 1, MAX_WAIT_SECONDS) * 1000);

async function find(orderRef) {
  const res = await call('get', `/collections?reference=${encodeURIComponent(orderRef)}`);
  if (res.status !== 200 || !Array.isArray(res.data?.data)) throw new Error(`Xash collections: HTTP ${res.status}`);
  return res.data.data[0] || null;
}

/**
 * Start a payment.
 * @returns {Promise<{collection: object|null}>} null when we can't tell whether it
 *   started: the order must stay open, because the customer may still pay
 * @throws {PaymentRefused} when it certainly didn't start
 */
async function start({ orderRef, method, amount, phone }) {
  const body = { method: method.toLowerCase(), amount: Number(amount).toFixed(2), customer_phone: phone, reference: orderRef };
  let unclear = false;
  for (let attempt = 1; ; attempt++) {
    let res;
    try {
      res = await call('post', '/collections', body, { 'Idempotency-Key': orderRef });
    } catch (err) {
      console.error(`[XashPay] start ${orderRef}: ${err.message}`);
      unclear = true;
    }
    if (res?.data?.data?.status) return { collection: res.data.data };
    const code = res?.data?.error?.code;
    if (res && !RETRY.has(code)) throw new PaymentRefused(code || `HTTP ${res.status}`, res.data?.message);
    // "Provider could not be reached" means nothing was sent; the others leave it open
    if (res && !['UPSTREAM_UNAVAILABLE', 'RATE_LIMITED'].includes(code)) unclear = true;
    if (attempt === 2) {
      if (!unclear) throw new PaymentRefused(code, res.data?.message);
      return { collection: await find(orderRef).catch(() => null) };
    }
    if (res) await waitFor(res);
  }
}

/**
 * The payment's state in the shape reconcile.js expects. Always read by id: the
 * list (find) can still say pending after the customer has paid.
 */
async function getStatus(order) {
  const id = order.payment_ref || (await find(order.merchant_ref))?.id;
  let col = null;
  if (id) {
    const res = await call('get', `/collections/${encodeURIComponent(id)}`);
    col = res.data?.data;
    if (res.status !== 200 || !col?.status) throw new Error(`Xash collection ${id}: HTTP ${res.status}`);
  }
  const status = { completed: 'PAID', failed: 'FAILED', reversed: 'REVERSED', pending: 'PENDING' }[col?.status] || '';
  return { status, amount: parseFloat(col?.amount), ref: col?.id || null };
}

/**
 * Send the code an O'mari customer typed.
 * @returns {Promise<'SENT'|'WRONG'|'RETRY'>} SENT: ask getStatus() what happened
 */
async function confirm(order, otp) {
  const id = order.payment_ref || (await find(order.merchant_ref))?.id;
  if (!id) return 'RETRY';
  for (let attempt = 1; ; attempt++) {
    const res = await call('post', `/collections/${encodeURIComponent(id)}/confirm`, { otp });
    if (res.data?.data?.status) return 'SENT';
    const code = res.data?.error?.code;
    if (code === 'OTP_INVALID') {
      // The fifth wrong code ends the payment
      return (await getStatus(order)).status === 'PENDING' ? 'WRONG' : 'SENT';
    }
    if (code === 'VALIDATION_FAILED') return (await getStatus(order)).status === 'PENDING' ? 'WRONG' : 'SENT';
    if (!RETRY.has(code) || attempt === 2) return 'RETRY';
    await waitFor(res);
  }
}

/** Order ids of payments completed since a day (YYYY-MM-DD), for finding late ones. */
async function completedSince(day) {
  const refs = [];
  let cursor = null;
  do {
    const res = await call('get', `/collections?status=completed&from=${day}&limit=100${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
    if (res.status !== 200 || !Array.isArray(res.data?.data)) throw new Error(`Xash collections: HTTP ${res.status}`);
    refs.push(...res.data.data.map((c) => c.reference));
    cursor = res.data.meta?.next_cursor || null;
  } while (cursor);
  return refs;
}

module.exports = { start, getStatus, confirm, completedSince, PaymentRefused, isTest: isTestKey };
