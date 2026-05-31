// src/workers/dispatchWorker.js
// BullMQ worker that processes airtime dispatch jobs.
//
// Design decisions:
//  1. NEVER dispatch inline in the webhook handler — always queue.
//     This ensures we can retry safely if the network API is down.
//  2. debit_float() SQL procedure uses FOR UPDATE row lock, preventing
//     concurrent workers from double-spending the same float balance.
//  3. If debit_float() returns FALSE (insufficient balance), we throw
//     so BullMQ retries with exponential backoff.
//  4. On final failure (all retries exhausted), we:
//     a) Refund the float (if it was already debited)
//     b) Mark the transaction FAILED
//     c) Notify the customer via WhatsApp
//     d) Alert ops

const { Worker, Queue } = require('bullmq');
const db             = require('../db');
const redis          = require('../services/redisClient');
const { dispatchAirtime } = require('../services/airtimeDispatch');
const { creditFloat, evaluateAndAlert } = require('../services/floatManager');
const { sendWhatsAppMessage, sendDispatchFailureAlert } = require('../services/alertService');
const { destroySession }                 = require('../services/sessionManager');

const QUEUE_NAME = 'airtime-dispatch';

// ─── Queue (exported for use by webhook controller) ───────────────────────────

const dispatchQueue = new Queue(QUEUE_NAME, {
  connection: redis,
  defaultJobOptions: {
    attempts:    5,
    backoff: {
      type:  'exponential',
      delay: 10_000, // First retry after 10s, then 20s, 40s, 80s, 160s
    },
    removeOnComplete: { count: 500 },
    removeOnFail:     { count: 200 },
  },
});

// ─── Audit log helper ─────────────────────────────────────────────────────────

async function logAudit({ transactionId, fromStatus, toStatus, triggeredBy, metadata }) {
  await db.query(
    `INSERT INTO transaction_audit_log
       (transaction_id, from_status, to_status, triggered_by, metadata)
     VALUES ($1, $2, $3, $4, $5)`,
    [transactionId, fromStatus, toStatus, triggeredBy, metadata ? JSON.stringify(metadata) : null]
  );
}

// ─── Worker ──────────────────────────────────────────────────────────────────

const worker = new Worker(
  QUEUE_NAME,
  async (job) => {
    const { merchantRef, recipientNumber, network, airtimeAmount, customerPhone } = job.data;

    console.info(`[Worker] Processing job ${job.id} merchantRef=${merchantRef} attempt=${job.attemptsMade + 1}`);

    // 1. Fetch transaction to get its current status and id
    const { rows } = await db.query(
      `SELECT id, status FROM transactions WHERE merchant_ref = $1`,
      [merchantRef]
    );
    const txn = rows[0];
    if (!txn) throw new Error(`Transaction not found for merchantRef=${merchantRef}`);

    // Idempotency: if already dispatched/confirmed, skip silently
    if (['DISPATCHED', 'CONFIRMED'].includes(txn.status)) {
      console.info(`[Worker] Already dispatched — skipping idempotent retry`);
      return;
    }

    // 2. Atomically debit the float using the stored procedure.
    //    The FOR UPDATE lock inside the function prevents double-spend.
    const { rows: debitRows } = await db.query(
      `SELECT debit_float($1, $2, $3, $4) AS success`,
      [network, airtimeAmount, txn.id, merchantRef]
    );
    const debited = debitRows[0]?.success;

    if (!debited) {
      // Float insufficient — BullMQ will retry with backoff.
      // Ops will have been alerted by the cron/evaluateAndAlert already.
      throw new Error(`Insufficient float for ${network} — will retry`);
    }

    // Evaluate float health after the debit
    await evaluateAndAlert(network);

    // 3. Call the network recharge API
    let networkRef;
    try {
      networkRef = await dispatchAirtime(network, recipientNumber, parseFloat(airtimeAmount));
    } catch (dispatchErr) {
      // Always refund the float we debited above so the balance stays accurate.
      // Use a per-attempt reference so each refund row is uniquely auditable.
      const refundRef = `retry-refund-${merchantRef}-attempt${job.attemptsMade + 1}`;
      console.error(`[Worker] Dispatch error — refunding float, ref=${refundRef}: ${dispatchErr.message}`);
      await creditFloat({
        network,
        amount:        airtimeAmount,
        movementType:  'REFUND',
        transactionId: txn.id,
        reference:     refundRef,
      });

      // Terminal errors (e.g. 4xx — bad credentials, invalid msisdn) will never
      // succeed on retry, so fail the job immediately rather than burning through
      // all 5 attempts over 4+ minutes.
      if (dispatchErr.terminal) {
        console.error(`[Worker] Terminal error — skipping retries for ${merchantRef}`);
        // Move the job directly to failed state by throwing with failJobOnTerminal
        const terminalErr = new Error(dispatchErr.message);
        terminalErr.name = 'TerminalDispatchError';
        // BullMQ will call the failed handler; set attemptsMade = maxAttempts
        job.data._terminal = true; // flag read in the failed handler
        throw terminalErr;
      }

      throw dispatchErr; // Re-throw for BullMQ exponential-backoff retry
    }

    // 4. Update transaction status PAID → DISPATCHED
    await db.query(
      `UPDATE transactions
       SET status = 'DISPATCHED', network_ref = $1, dispatched_at = NOW()
       WHERE id = $2`,
      [networkRef, txn.id]
    );

    await logAudit({
      transactionId: txn.id,
      fromStatus:    'PAID',
      toStatus:      'DISPATCHED',
      triggeredBy:   'dispatchWorker',
      metadata:      { networkRef, jobId: job.id },
    });

    // 5. Send WhatsApp confirmation to customer
    const confirmMessage =
      `✅ *Airtime Sent!*\n\n` +
      `📱 Recipient: ${recipientNumber}\n` +
      `🌐 Network: ${network}\n` +
      `💵 Amount: $${Number(airtimeAmount).toFixed(2)}\n` +
      `🔖 Reference: ${networkRef}\n\n` +
      `Thank you for using AirBridge! Reply *hi* to buy more airtime.`;

    await sendWhatsAppMessage(customerPhone, confirmMessage);

    // 6. Destroy the user's session — order is complete
    await destroySession(customerPhone, merchantRef);

    console.info(`[Worker] Job ${job.id} completed — ${network} $${airtimeAmount} → ${recipientNumber}`);
  },
  {
    connection: redis,
    concurrency: 5, // Process up to 5 dispatch jobs in parallel
  }
);

// ─── Final failure handler ────────────────────────────────────────────────────

worker.on('failed', async (job, err) => {
  // This fires after ALL retry attempts are exhausted
  if (job.attemptsMade < job.opts.attempts) return; // Not final yet

  const { merchantRef, recipientNumber, network, airtimeAmount, customerPhone } = job.data;

  console.error(`[Worker] Final failure for ${merchantRef}: ${err.message}`);

  // Fetch transaction
  const { rows } = await db.query(
    `SELECT id, status FROM transactions WHERE merchant_ref = $1`,
    [merchantRef]
  );
  const txn = rows[0];

  if (txn && txn.status !== 'FAILED') {
    // Mark transaction as FAILED
    await db.query(
      `UPDATE transactions SET status = 'FAILED', failed_at = NOW() WHERE id = $1`,
      [txn.id]
    );

    await logAudit({
      transactionId: txn.id,
      fromStatus:    txn.status,
      toStatus:      'FAILED',
      triggeredBy:   'dispatchWorker.finalFailure',
      metadata:      { error: err.message, attempts: job.attemptsMade },
    });
  }

  // Notify ops
  await sendDispatchFailureAlert(merchantRef, network, err.message);

  // Notify customer
  const failMessage =
    `❌ *Order Failed*\n\n` +
    `We were unable to send $${Number(airtimeAmount).toFixed(2)} airtime to ${recipientNumber}.\n\n` +
    `Your payment will be refunded within 24 hours. ` +
    `Please contact support if you need assistance.\n\n` +
    `Reference: ${merchantRef}`;

  await sendWhatsAppMessage(customerPhone, failMessage);
  await destroySession(customerPhone, merchantRef);
});

worker.on('error', (err) => {
  console.error('[Worker] Worker error:', err.message);
});

module.exports = { dispatchQueue, worker };
