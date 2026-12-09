// src/modules/payments-ecocash/payments.js
// Decide what happened to a customer's EcoCash payment, from EcoCash itself.
//
// Used by the callback (a hint that something changed) and by the scheduler
// (poll fallback for lost callbacks, and expiry). The status we act on always
// comes from our own authenticated EcoCash lookup, never from the callback body.

const orders = require('../orders/orders');
const { checkTransactionStatus } = require('./ecocash');
const { enqueueFulfil } = require('../fulfilment/queue');
const { sendText } = require('../messaging/client');
const { destroySession } = require('../chat/session');

const { STATUS } = orders;

/**
 * Look the order's payment up with EcoCash and act on it.
 * @param {string} merchantRef
 * @param {object} [opts]
 * @param {string} [opts.by]        - who triggered this (audit)
 * @param {boolean} [opts.expire]   - if still not paid, mark EXPIRED (scheduler)
 * @returns {Promise<string>} what happened: PAID | FAILED | EXPIRED | WAITING | SKIPPED | LOOKUP_ERROR | AMOUNT_MISMATCH
 */
async function reconcilePayment(merchantRef, { by = 'ecocash', expire = false } = {}) {
  const order = await orders.getByRef(merchantRef);
  if (!order || order.status !== STATUS.PENDING) return 'SKIPPED';

  let lookup;
  try {
    lookup = await checkTransactionStatus(merchantRef, order.payer_number || order.whatsapp_number);
  } catch (err) {
    console.error(`[EcoCash] Lookup failed for ${merchantRef}: ${err.message}`);
    return 'LOOKUP_ERROR'; // stays PENDING; the next callback or poll retries
  }

  const status     = String(lookup?.status || '').toUpperCase();
  const ecocashRef = lookup?.ecocashReference || lookup?.ecocashRef || null;
  const paidAmount = parseFloat(lookup?.amount?.amount ?? lookup?.amount);

  if (status === 'SUCCESS' || status === 'PAID') {
    if (!Number.isFinite(paidAmount) || Math.abs(paidAmount - Number(order.total_charge)) > 0.001) {
      console.error(`[EcoCash] Amount mismatch for ${merchantRef}: expected ${order.total_charge}, got ${paidAmount}`);
      return 'AMOUNT_MISMATCH';
    }
    const paid = await orders.transition(merchantRef, STATUS.PENDING, STATUS.PAID, {
      set: { ecocash_ref: ecocashRef }, by, meta: { ecocashRef, paidAmount, verifiedBy: 'lookup' },
    });
    if (!paid) return 'SKIPPED'; // someone else got there first
    await enqueueFulfil(merchantRef);
    await sendText(order.whatsapp_number, `✅ Payment received. Sending your ${order.product_name} now…`);
    return 'PAID';
  }

  if (status === 'FAILED' || status === 'CANCELLED') {
    const failed = await orders.transition(merchantRef, STATUS.PENDING, STATUS.FAILED, {
      set: { ecocash_ref: ecocashRef }, by, meta: { status },
    });
    if (failed) {
      await destroySession(order.whatsapp_number);
      await sendText(order.whatsapp_number, `❌ Payment failed or was cancelled.\n\nReply *hi* to try again.`);
    }
    return 'FAILED';
  }

  if (expire) {
    const expired = await orders.transition(merchantRef, STATUS.PENDING, STATUS.EXPIRED, {
      by, meta: { lastStatus: status || null },
    });
    if (expired) {
      await destroySession(order.whatsapp_number);
      await sendText(order.whatsapp_number,
        `⌛ We didn't receive your EcoCash payment in time, so order ${merchantRef} was cancelled. ` +
        `You haven't been charged.\n\nReply *hi* to start again.`);
    }
    return 'EXPIRED';
  }
  return 'WAITING';
}

module.exports = { reconcilePayment };
