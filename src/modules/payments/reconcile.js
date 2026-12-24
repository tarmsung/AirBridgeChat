// src/modules/payments/reconcile.js
// Decide what happened to a customer's payment, from the gateway itself, and
// act on it once. Works for both gateways (EcoCash Direct, ZB Smile & Pay).
//
// Called by the gateways' callbacks (a hint that something changed) and by
// the scheduler (poll for lost callbacks, and expiry). The status acted on
// always comes from our own authenticated lookup, never from a callback body.

const orders = require('../orders/orders');
const ecocash = require('../payments-ecocash/ecocash');
const smilepay = require('./smilepay');
const { METHODS } = require('./methods');
const { enqueueFulfil } = require('../fulfilment/queue');
const { sendText } = require('../messaging/client');
const { destroySession } = require('../chat/session');

const { STATUS } = orders;
const methodTitle = (id) => (METHODS.find((m) => m.id === id) || { title: 'your wallet' }).title;

/** Ask the order's gateway for its payment status: { status, amount, ref }. */
async function lookup(order) {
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
  if (!order || order.status !== STATUS.PENDING) return 'SKIPPED';

  let r;
  try {
    r = await lookup(order);
  } catch (err) {
    console.error(`[Payments] Lookup failed for ${merchantRef}: ${err.message}`);
    return 'LOOKUP_ERROR'; // stays PENDING; the next callback or poll retries
  }
  const refCols = order.payment_provider === 'smilepay' ? { payment_ref: r.ref } : { ecocash_ref: r.ref, payment_ref: r.ref };

  if (r.status === 'SUCCESS' || r.status === 'PAID') {
    if (!Number.isFinite(r.amount) || Math.abs(r.amount - Number(order.total_charge)) > 0.001) {
      console.error(`[Payments] Amount mismatch for ${merchantRef}: expected ${order.total_charge}, got ${r.amount}`);
      return 'AMOUNT_MISMATCH';
    }
    const paid = await orders.transition(merchantRef, STATUS.PENDING, STATUS.PAID, {
      set: refCols, by, meta: { ref: r.ref, paidAmount: r.amount, provider: order.payment_provider, verifiedBy: 'lookup' },
    });
    if (!paid) return 'SKIPPED'; // someone else got there first
    await enqueueFulfil(merchantRef);
    await sendText(order.whatsapp_number, `✅ Payment received. Sending your ${order.product_name} now…`);
    return 'PAID';
  }

  if (r.status === 'FAILED' || r.status === 'CANCELLED' || r.status === 'DECLINED') {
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

module.exports = { reconcilePayment, lookup };
