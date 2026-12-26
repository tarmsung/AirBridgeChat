// src/modules/payments/reconcile.js
// Decide what happened to a customer's payment, from the gateway itself, and
// act on it once. Works for every gateway (EcoCash Direct, ZB Smile & Pay,
// Xash collections).
//
// Called by the gateways' callbacks (a hint that something changed) and by
// the scheduler (poll for lost callbacks, and expiry). The status acted on
// always comes from our own authenticated lookup, never from a callback body.

const orders = require('../orders/orders');
const ecocash = require('../payments-ecocash/ecocash');
const smilepay = require('./smilepay');
const xashPay = require('./xashCollections');
const { METHODS } = require('./methods');
const wallet = require('../wallet/wallet');
const { alertOps } = require('../alerts/ops');
const { enqueueFulfil } = require('../fulfilment/queue');
const { sendText } = require('../messaging/client');
const { destroySession } = require('../chat/session');

const { STATUS } = orders;
const methodTitle = (id) => (METHODS.find((m) => m.id === id) || { title: 'your wallet' }).title;

/** Ask the order's gateway for its payment status: { status, amount, ref }. */
async function lookup(order) {
  if (order.payment_provider === 'xash') return xashPay.getStatus(order);
  if (order.payment_provider === 'smilepay') {
    const r = await smilepay.getStatus(order.merchant_ref);
    return { status: String(r?.status || '').toUpperCase(), amount: parseFloat(r?.amount), ref: r?.reference || null };
  }
  const r = await ecocash.checkTransactionStatus(order.merchant_ref, order.payer_number || order.whatsapp_number);
  return {
    status: String(r?.status || '').toUpperCase(),
    amount: parseFloat(r?.amount?.amount ?? r?.amount),
    ref: r?.ecocashReference || r?.ecocashRef || null,
  };
}

/**
 * @param {string} merchantRef
 * @param {object} [opts]
 * @param {string} [opts.by]        - who triggered this (audit)
 * @param {boolean} [opts.expire]   - if still not paid, mark EXPIRED (scheduler)
 * @returns {Promise<string>} PAID | FAILED | EXPIRED | WAITING | SKIPPED | LOOKUP_ERROR | AMOUNT_MISMATCH
 */
async function reconcilePayment(merchantRef, { by = 'payments', expire = false } = {}) {
  const order = await orders.getByRef(merchantRef);
  // A Xash payment can land after we gave up on it (up to a day later)
  const late = order?.payment_provider === 'xash' && [STATUS.FAILED, STATUS.EXPIRED].includes(order.status);
  if (!order || (order.status !== STATUS.PENDING && !late)) return 'SKIPPED';

  let r;
  try {
    r = await lookup(order);
  } catch (err) {
    console.error(`[Payments] Lookup failed for ${merchantRef}: ${err.message}`);
    return 'LOOKUP_ERROR'; // stays PENDING; the next callback or poll retries
  }
  const refCols = order.payment_provider !== 'ecocash' ? { payment_ref: r.ref } : { ecocash_ref: r.ref, payment_ref: r.ref };

  if (r.status === 'SUCCESS' || r.status === 'PAID') {
    if (!Number.isFinite(r.amount) || Math.abs(r.amount - Number(order.total_charge)) > 0.001) {
      console.error(`[Payments] Amount mismatch for ${merchantRef}: expected ${order.total_charge}, got ${r.amount}`);
      return 'AMOUNT_MISMATCH';
    }
    const paid = await orders.transition(merchantRef, order.status, STATUS.PAID, {
      set: refCols, by, meta: { ref: r.ref, paidAmount: r.amount, provider: order.payment_provider, verifiedBy: 'lookup' },
    });
    if (!paid) return 'SKIPPED'; // someone else got there first
    if (order.payment_provider === 'xash') { // it was paid into our Xash balance
      await wallet.creditForPayment(paid).catch((err) => console.error(`[Payments] ledger credit ${merchantRef}: ${err.message}`));
    }
    await enqueueFulfil(merchantRef);
    await sendText(order.whatsapp_number, late
      ? `✅ Your payment for order ${merchantRef.slice(0, 8)} arrived late, but we have it. Sending your ${order.product_name} now…`
      : `✅ Payment received. Sending your ${order.product_name} now…`);
    return 'PAID';
  }

  if (late) return 'SKIPPED'; // still not paid

  if (['FAILED', 'CANCELLED', 'DECLINED', 'REVERSED'].includes(r.status)) {
    const failed = await orders.transition(merchantRef, STATUS.PENDING, STATUS.FAILED, {
      set: refCols, by, meta: { status: r.status, provider: order.payment_provider },
    });
    if (failed) {
      await destroySession(order.whatsapp_number);
      await sendText(order.whatsapp_number,
        `❌ Your ${methodTitle(order.payment_method)} payment didn't go through, so nothing was charged.\n\nReply *hi* to try again.`);
    }
    return 'FAILED';
  }

  if (expire) {
    const expired = await orders.transition(merchantRef, STATUS.PENDING, STATUS.EXPIRED, {
      by, meta: { lastStatus: r.status || null },
    });
    if (expired) {
      await destroySession(order.whatsapp_number);
      await sendText(order.whatsapp_number,
        `⌛ We didn't receive your payment in time, so order ${merchantRef} was cancelled. ` +
        `You haven't been charged.\n\nReply *hi* to start again.`);
    }
    return 'EXPIRED';
  }
  return 'WAITING';
}

/**
 * The provider took a completed payment back (Xash only). An order that hasn't
 * been bought yet is stopped; otherwise a person has to know.
 * @returns {Promise<string>} FAILED | ALERTED | SKIPPED
 */
async function handleReversal(merchantRef, { by = 'payments' } = {}) {
  const order = await orders.getByRef(merchantRef);
  if (!order || order.payment_provider !== 'xash') return 'SKIPPED';
  if ((await lookup(order)).status !== 'REVERSED') return 'SKIPPED';
  if (order.status === STATUS.PENDING) return reconcilePayment(merchantRef, { by });

  const stopped = await orders.transition(merchantRef, STATUS.PAID, STATUS.FAILED, { by, meta: { status: 'REVERSED' } });
  if (stopped) {
    await destroySession(order.whatsapp_number);
    await sendText(order.whatsapp_number,
      `❌ Your ${methodTitle(order.payment_method)} payment was returned to you, so we stopped your order.\n\nReply *hi* to try again.`);
    return 'FAILED';
  }
  if ([STATUS.FAILED, STATUS.EXPIRED, STATUS.REFUNDED].includes(order.status)) return 'SKIPPED';
  const delivered = order.status === STATUS.DISPATCHED;
  await alertOps({ key: `payment:reversed:${merchantRef}`, cooldownSeconds: 86400, subject: `Payment reversed ${merchantRef}`,
    message: `🚨 PAYMENT REVERSED\n${methodTitle(order.payment_method)} took back $${Number(order.total_charge).toFixed(2)} for ${order.product_name} · ${order.bill_reference}\n` +
      `Order: ${merchantRef} (${order.status})\n` +
      (delivered ? 'It was already delivered, so AirBridge has lost this money.' : 'The customer has their money back: do NOT refund them again.') });
  return 'ALERTED';
}

module.exports = { reconcilePayment, handleReversal, lookup };
