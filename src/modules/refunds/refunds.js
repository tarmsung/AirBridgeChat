// src/modules/refunds/refunds.js
// REFUND_DUE queue. EcoCash refunds are done by hand for now; this records
// them and tells the customer.

const orders   = require('../orders/orders');
const receipts = require('../receipts/receipts');
const { sendText } = require('../messaging/client');

const { STATUS } = orders;

const listDue = () => orders.list({ status: STATUS.REFUND_DUE, limit: 200 });

/**
 * Mark a refund as paid back to the customer's EcoCash.
 * @param {string} merchantRef
 * @param {{refundRef: string, note?: string, by?: string}} r
 */
async function markRefunded(merchantRef, { refundRef, note, by = 'admin' }) {
  if (!refundRef) throw new Error('refundRef (the EcoCash refund reference) is required');
  const done = await orders.transition(merchantRef, STATUS.REFUND_DUE, STATUS.REFUNDED, {
    set: { refund_ref: refundRef }, by, meta: { refundRef, note },
  });
  if (done) await sendText(done.whatsapp_number, receipts.refunded(done));
  return done;
}

module.exports = { listDue, markRefunded };
