// src/modules/fulfilment/worker.js
// Fulfils PAID orders through the order's supplier. Runs in the worker process only
// (app/worker.js → startWorker()).
//
// Rules (Rechargely has no status lookup and no webhooks; for Xash, which has
// both, settleOrder() finishes anything that wasn't final at first):
//  1. Before auth, anything may be retried: wallet check, pre-auth.
//     Problems here throw, and BullMQ retries with backoff. If retries run
//     out while the order is still PAID, it becomes REFUND_DUE.
//  2. FULFILLING is written to the database BEFORE auth is sent. If the
//     process dies after that, no job ever re-sends auth; the scheduler
//     moves stale FULFILLING orders to NEEDS_REVIEW.
//  3. Auth is sent once. Its result maps to exactly one status:
//       OK → DISPATCHED   PROCESSING → PROCESSING
//       DECLINED → REFUND_DUE   UNKNOWN → NEEDS_REVIEW
//     After FULFILLING this job never throws, with one exception: BUSY (sold too
//     fast, so certainly not sold) puts the order back to PAID to wait its turn.
//  4. Xash sales are paced (pacing.js): an order without a place waits in the
//     queue, and gets a fresh price if its old one has expired.

const crypto = require('crypto');
const { Worker } = require('bullmq');
const redis      = require('../../shared/redis');
const { QUEUE_NAME, getQueue } = require('./queue');
const pacing     = require('./pacing');
const suppliers  = require('./supplier');
const orders     = require('../orders/orders');
const wallet     = require('../wallet/wallet');
const receipts   = require('../receipts/receipts');
const customers  = require('../customers/customers');
const { selfFunding } = require('../payments/methods');
const { sendText }  = require('../messaging/client');
const { alertOps }  = require('../alerts/ops');
const { destroySession } = require('../chat/session');

const { STATUS } = orders;
const { OUTCOME } = suppliers;

class RetryLater extends Error {}

const describe = (order) => `${order.merchant_ref} · ${order.category} ${order.product_name} · ${order.bill_reference} · $${Number(order.amount).toFixed(2)}`;

async function toRefundDue(order, reason, by, from = [STATUS.PAID, STATUS.FULFILLING]) {
  const moved = await orders.transition(order.merchant_ref, from, STATUS.REFUND_DUE, {
    set: { review_note: reason }, by, meta: { reason },
  });
  if (!moved) return;
  await wallet.reverseForOrder(moved, reason);
  await sendText(moved.whatsapp_number, receipts.refundDue(moved));
  await destroySession(moved.whatsapp_number);
  await alertOps({ subject: `Refund due ${moved.merchant_ref}`,
    message: `💸 REFUND DUE\n${describe(moved)}\nPay back $${Number(moved.total_charge).toFixed(2)} to ${receipts.paidWith(moved)} (${moved.payment_provider || 'ecocash'} ref ${moved.payment_ref || moved.ecocash_ref || '-'})\nReason: ${reason}${moved.payment_provider === 'xash' ? '\nXash has no refunds: send it from your own wallet.' : ''}` });
}

/** Map one auth result onto the order. Never throws. */
async function applyAuthResult(order, r, from = STATUS.FULFILLING) {
  const ref = order.merchant_ref;
  const supplier = suppliers.get(order.supplier);
  try {
    if (r.outcome === OUTCOME.OK) {
      const receipt = { reference: r.reference || null, receiptNumber: r.receiptNumber || null, token: r.token || null, units: r.units || null };
      const done = await orders.transition(ref, from, STATUS.DISPATCHED, {
        set: { fulfilment_ref: receipt.reference, receipt: JSON.stringify(receipt) }, by: 'worker',
        meta: { responseCode: r.responseCode },
      });
      if (!done) return;
      await sendText(done.whatsapp_number, receipts.success(done, receipt));
      await customers.saveReference(done.customer_id, {
        category: done.category, biller: done.biller, reference: done.bill_reference, displayName: done.biller_customer_name,
      });
      await destroySession(done.whatsapp_number);
      await wallet.evaluate();
      return;
    }

    if (r.outcome === OUTCOME.PROCESSING) {
      if (order.status === STATUS.PROCESSING) { // still waiting; keep the sale's id if we just learnt it
        if (r.reference && !order.fulfilment_ref) await orders.setFulfilmentRef(ref, r.reference);
        return;
      }
      const p = await orders.transition(ref, STATUS.FULFILLING, STATUS.PROCESSING, {
        set: { fulfilment_ref: r.reference || null, review_note: `${supplier.title} is processing` },
        by: 'worker', meta: { responseCode: r.responseCode, httpStatus: r.httpStatus },
      });
      if (!p) return;
      await sendText(p.whatsapp_number, receipts.inProgress(p));
      if (!supplier.check) await alertOps({ subject: `Processing ${ref}`,
        message: `⏳ Rechargely PROCESSING — check the Transactions report later\n${describe(p)}` });
      return;
    }

    if (r.outcome === OUTCOME.DECLINED) {
      await toRefundDue(order, `Auth declined: HTTP ${r.httpStatus} code ${r.responseCode} ${r.message || ''}`.trim(), 'worker', [].concat(from));
      return;
    }

    // UNKNOWN
    const n = await orders.transition(ref, STATUS.FULFILLING, STATUS.NEEDS_REVIEW, {
      set: { review_note: `Auth outcome unknown: ${r.error || `HTTP ${r.httpStatus} code ${r.responseCode}`}` },
      by: 'worker', meta: { error: r.error, httpStatus: r.httpStatus },
    });
    if (!n) return;
    await sendText(n.whatsapp_number, receipts.underReview(n));
    await alertOps({ subject: `NEEDS REVIEW ${ref}`,
      message: `🔎 Auth outcome unknown — do NOT retry. Check the Rechargely Transactions report.\n${describe(n)}\n${n.review_note}` });
  } catch (err) {
    console.error(`[Worker] applying auth result for ${ref} failed: ${err.message}`);
    await alertOps({ subject: `Worker error ${ref}`, message: `Applying auth result failed: ${err.message}\n${describe(order)}` })
      .catch(() => {});
  }
}

/** The order has to wait its turn. Tell the customer, once. */
async function waitTurn(order, ms) {
  console.info(`[Worker] ${order.merchant_ref} waits ${Math.ceil(ms / 1000)}s for the sales limit`);
  if (await redis.set(`pacing:told:${order.merchant_ref}`, '1', 'EX', 3600, 'NX')) {
    await sendText(order.whatsapp_number,
      "⏳ We're very busy right now. Your payment is safe and your order is in the queue. We'll message you as soon as it's done.");
  }
  throw new pacing.NotYet(ms);
}

/** One order. Throws NotYet when it must wait its turn. */
async function processJob(job) {
  const ref = job.data.merchantRef;
  let order = await orders.getByRef(ref);
  if (!order) throw new Error(`Order not found: ${ref}`);
  if (order.status !== STATUS.PAID) {
    console.info(`[Worker] ${ref} is ${order.status} — nothing to do`);
    return { skipped: order.status };
  }

  // 1. Wallet must cover it (retry; ops can top up meanwhile)
  if (!selfFunding(order.payment_provider, order.supplier) && !(await wallet.canCover(order.amount))) {
    await wallet.evaluate();
    await alertOps({ key: 'wallet:cannot-cover', cooldownSeconds: 600, subject: 'Paid order waiting for wallet top-up',
      message: `💰 Wallet can't cover a paid order — top up now or it will be refunded\n${describe(order)}` });
    throw new RetryLater(`Wallet cannot cover ${order.amount} for ${ref}`);
  }

  const supplier = suppliers.get(order.supplier);
  const paced = supplier.name === 'xash';
  if (paced) {
    const wait = await pacing.take(ref);
    if (wait > 0) await waitTurn(order, wait);
  }
  const giveUpPlace = () => (paced ? pacing.release(ref).catch(() => {}) : null);

  // 2. Fresh pre-auth if we have none or it may have expired
  let requestId = order.rechargely_request_id;
  let preAuthToken = order.pre_auth_token;
  const ageSeconds = order.pre_auth_at ? (Date.now() - new Date(order.pre_auth_at).getTime()) / 1000 : Infinity;
  if (!preAuthToken || !requestId || ageSeconds > supplier.preAuthTtlSeconds()) {
    requestId = crypto.randomUUID();
    const r = await supplier.preAuth({
      requestId, productId: order.product_id, amount: order.amount,
      billReference: order.bill_reference, customerMobile: order.customer_mobile || order.whatsapp_number,
    });
    await orders.recordAttempt(order.id, r);
    if (r.outcome !== OUTCOME.OK) await giveUpPlace();
    if (r.outcome === OUTCOME.INVALID) {
      await toRefundDue(order, `Pre-auth rejected: code ${r.responseCode} ${r.message || ''}`.trim(), 'worker');
      return { refundDue: true };
    }
    if (r.outcome !== OUTCOME.OK) throw new RetryLater(`Pre-auth unavailable for ${ref}: ${r.error || r.responseCode}`);
    preAuthToken = r.preAuthToken;
  }

  // 3. FULFILLING before auth — from here on we never throw (except BUSY, see above)
  const fulfilling = await orders.transition(ref, STATUS.PAID, STATUS.FULFILLING, {
    set: { rechargely_request_id: requestId, pre_auth_token: preAuthToken }, by: 'worker',
  });
  if (!fulfilling) { await giveUpPlace(); return { skipped: 'raced' }; }

  try {
    await wallet.debitForOrder(fulfilling);
  } catch (err) {
    console.error(`[Worker] ledger debit failed for ${ref}: ${err.message}`); // ledger is a mirror; carry on
  }

  // 4. Auth, once
  const r = await supplier.auth({ requestId, preAuthToken, merchantRef: ref });
  await orders.recordAttempt(fulfilling.id, r).catch((e) => console.error(`[Worker] recordAttempt: ${e.message}`));
  console.info(`[Worker] ${ref} auth → ${r.outcome} (HTTP ${r.httpStatus ?? '-'} code ${r.responseCode ?? '-'})`);
  if (r.outcome === OUTCOME.BUSY) {
    const back = await orders.transition(ref, STATUS.FULFILLING, STATUS.PAID, {
      set: { pre_auth_token: null, paid_at: order.paid_at }, by: 'worker', meta: { responseCode: r.responseCode },
    });
    if (!back) return { skipped: 'raced' };
    await waitTurn(back, r.retryAfterMs);
  }
  await applyAuthResult(fulfilling, r);
  return { outcome: r.outcome };
}

/**
 * Ask the supplier what happened to a sale and finish the order. Safe to call
 * any time, from the scheduler or a webhook. Only for suppliers with check().
 * @returns {Promise<string>} the order's status afterwards
 */
async function settleOrder(ref, { by = 'settle' } = {}) {
  let order = await orders.getByRef(ref);
  const supplier = order && suppliers.get(order.supplier);
  if (!order || !supplier.check) return 'SKIPPED';

  if (order.status === STATUS.FULFILLING) {
    // Fresh: the worker is still waiting for its own answer
    if (Date.now() - new Date(order.fulfilling_at).getTime() < 120_000) return order.status;
    order = await orders.transition(ref, STATUS.FULFILLING, STATUS.PROCESSING, {
      set: { review_note: 'Worker stopped mid-sale; checking' }, by }) || order;
  }
  if (![STATUS.PROCESSING, STATUS.NEEDS_REVIEW, STATUS.DISPATCHED].includes(order.status)) return order.status;

  const r = await supplier.check({
    saleId: order.fulfilment_ref, requestId: order.rechargely_request_id,
    preAuthToken: order.pre_auth_token, merchantRef: ref,
  });
  if (order.status === STATUS.DISPATCHED) {
    // Delivered, then undone by the provider: the customer is owed their money
    if (r.saleStatus !== 'reversed') return order.status;
    await orders.recordAttempt(order.id, r).catch((e) => console.error(`[Worker] recordAttempt: ${e.message}`));
    await toRefundDue(order, `${supplier.title} reversed the sale after delivery`, by, [STATUS.DISPATCHED]);
  } else {
    if (r.outcome !== OUTCOME.PROCESSING) {
      await orders.recordAttempt(order.id, r).catch((e) => console.error(`[Worker] recordAttempt: ${e.message}`));
      console.info(`[Worker] ${ref} settled → ${r.outcome} (${r.responseCode ?? '-'})`);
    }
    await applyAuthResult(order, r, order.status);
  }
  return (await orders.getByRef(ref)).status;
}

/** Last failed attempt of a job: if the order never reached FULFILLING, it's a refund. */
async function onFailed(job, err) {
  if (!job) return;
  if (job.attemptsMade < (job.opts.attempts || 1)) return;
  const order = await orders.getByRef(job.data.merchantRef);
  if (order && order.status === STATUS.PAID) {
    await toRefundDue(order, `Could not fulfil after ${job.attemptsMade} attempts: ${err.message}`, 'worker.finalFailure');
  }
}

function startWorker() {
  const worker = new Worker(QUEUE_NAME, async (job) => {
    try {
      return await processJob(job);
    } catch (err) {
      if (!(err instanceof pacing.NotYet)) throw err;
      // Pause the queue until a place is free. The job goes back in line and
      // keeps its attempts.
      await getQueue().rateLimit(Math.ceil(err.ms));
      throw Worker.RateLimitError();
    }
  }, { connection: redis, concurrency: 5, limiter: { max: 100, duration: 1000 } }); // rateLimit() needs a limiter set
  worker.on('failed', (job, err) => {
    onFailed(job, err).catch((e) => console.error('[Worker] failed-handler error:', e.message));
  });
  worker.on('error', (err) => console.error('[Worker] Worker error:', err.message));
  return worker;
}

module.exports = { startWorker, processJob, settleOrder, onFailed, applyAuthResult, toRefundDue, RetryLater };
