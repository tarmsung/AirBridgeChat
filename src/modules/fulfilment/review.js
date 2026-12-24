// src/modules/fulfilment/review.js
// Closing orders a person had to check (NEEDS_REVIEW, PROCESSING, or a stale
// FULFILLING) after looking them up in the Rechargely Transactions report.

const orders    = require('../orders/orders');
const wallet    = require('../wallet/wallet');
const receipts  = require('../receipts/receipts');
const customers = require('../customers/customers');
const { sendText } = require('../messaging/client');
const { destroySession } = require('../chat/session');

const { STATUS } = orders;
const REVIEWABLE = [STATUS.NEEDS_REVIEW, STATUS.PROCESSING, STATUS.FULFILLING];

/**
 * @param {string} merchantRef
 * @param {object} r
 * @param {'DISPATCHED'|'REFUND_DUE'} r.outcome  - what the Rechargely report shows
 * @param {string} [r.fulfilmentRef]             - Rechargely reference (DISPATCHED)
 * @param {string} [r.token]                     - ZESA token, if any (DISPATCHED)
 * @param {string} r.note                        - who checked what
 * @returns {Promise<object|null>} updated order, or null if it wasn't reviewable
 */
async function resolveReview(merchantRef, { outcome, fulfilmentRef, token, note, by = 'admin' }) {
  if (outcome === STATUS.DISPATCHED) {
    const receipt = { reference: fulfilmentRef || null, token: token || null };
    const done = await orders.transition(merchantRef, REVIEWABLE, STATUS.DISPATCHED, {
      set: { fulfilment_ref: receipt.reference, receipt: JSON.stringify(receipt), review_note: note }, by, meta: { note },
    });
    if (!done) return null;
    await sendText(done.whatsapp_number, receipts.success(done, receipt));
    await customers.saveReference(done.customer_id, {
      category: done.category, biller: done.biller, reference: done.bill_reference, displayName: done.biller_customer_name,
    });
    await destroySession(done.whatsapp_number);
    return done;
  }

  if (outcome === STATUS.REFUND_DUE) {
    const due = await orders.transition(merchantRef, REVIEWABLE, STATUS.REFUND_DUE, {
      set: { review_note: note }, by, meta: { note },
    });
    if (!due) return null;
    await wallet.reverseForOrder(due, `Review: ${note}`);
    await sendText(due.whatsapp_number, receipts.refundDue(due));
    await destroySession(due.whatsapp_number);
    return due;
  }

  throw new Error('outcome must be DISPATCHED or REFUND_DUE');
}

module.exports = { resolveReview, REVIEWABLE };
