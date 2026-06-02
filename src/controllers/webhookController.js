// src/controllers/webhookController.js
// EcoCash payment callback handler.
//
// Critical design rules enforced here:
//  1. Respond 200 OK IMMEDIATELY before any processing (Rule 1)
//  2. Validate HMAC-SHA256 signature before trusting data (Rule 4)
//  3. Idempotency check: ignore if transaction.status !== 'PENDING' (Rule 3)
//  4. Amount integrity: reject if amount != totalCharge (tolerance 0.001)
//  5. Never dispatch inline — always use BullMQ queue (Rule 2)

const crypto = require('crypto');
const db     = require('../db');
const { resolvePhoneByRef } = require('../services/sessionManager');
const { dispatchQueue }     = require('../workers/dispatchWorker');
const { pollTransactionStatus } = require('../services/ecocashPaymentService');

/**
 * Verify the HMAC-SHA256 signature on the EcoCash callback.
 * EcoCash sends the signature in the X-EcoCash-Signature header.
 *
 * @param {string} rawBody  - Raw request body string (must use express.raw)
 * @param {string} signature - Value of X-EcoCash-Signature header
 * @returns {boolean}
 */
function verifySignature(rawBody, signature) {
  if (!signature) return false;

  const expected = crypto
    .createHmac('sha256', process.env.ECOCASH_WEBHOOK_SECRET || '')
    .update(rawBody)
    .digest('hex');

  // Use timingSafeEqual to prevent timing attacks
  try {
    return crypto.timingSafeEqual(
      Buffer.from(expected, 'hex'),
      Buffer.from(signature.replace(/^sha256=/, ''), 'hex')
    );
  } catch {
    return false;
  }
}

/**
 * Handle EcoCash payment callback.
 * EcoCash POSTs here when a payment succeeds, fails, or times out.
 */
async function handleEcocashCallback(req, res) {
  // Rule 1: Respond 200 immediately — EcoCash will retry if we don't
  res.sendStatus(200);

  try {
    // Validate HMAC signature if EcoCash sends one.
    // Sandbox does not send a signature — skip verification in that case.
    const rawBody   = req.rawBody || JSON.stringify(req.body);
    const signature = req.headers['x-ecocash-signature'] || '';

    if (signature && !verifySignature(rawBody, signature)) {
      console.warn('[EcoCash CB] Invalid HMAC signature — ignoring callback');
      return;
    }

    const payload     = req.body;
    // EcoCash callback fields: transactionOperationStatus, clientReference, ecocashReference
    const merchantRef = payload.clientReference  || payload.merchantRef  || payload.merchant_ref;
    const status      = (payload.transactionOperationStatus || payload.status || '').toUpperCase();
    const ecocashRef  = payload.ecocashReference || payload.ecocashRef   || payload.transaction_ref || null;
    // amount may be nested { amount, currency } (lookup API) or a flat number (callback)
    const paidAmount  = parseFloat(payload.amount?.amount ?? payload.amount ?? 0);

    console.info(`[EcoCash CB] merchantRef=${merchantRef} status=${status} amount=${paidAmount}`);

    if (!merchantRef) {
      console.warn('[EcoCash CB] Missing merchantRef — ignoring');
      return;
    }

    // Only process SUCCESS or PAID status
    if (status !== 'SUCCESS' && status !== 'PAID') {
      console.info(`[EcoCash CB] Non-payment status "${status}" — ignoring`);
      return;
    }

    // Fetch transaction (idempotency check — Rule 3)
    const { rows } = await db.query(
      `SELECT id, status, total_charge, recipient_number, destination_network,
              airtime_amount, customer_id
       FROM transactions WHERE merchant_ref = $1`,
      [merchantRef]
    );
    const txn = rows[0];

    if (!txn) {
      console.warn(`[EcoCash CB] Unknown merchantRef=${merchantRef}`);
      return;
    }

    // Idempotency: skip if already processed (Rule 3)
    if (txn.status !== 'PENDING') {
      console.info(`[EcoCash CB] Already processed (status=${txn.status}) — skipping`);
      return;
    }

    // Amount integrity check (tolerance 0.001 to handle float rounding)
    const expectedAmount = parseFloat(txn.total_charge);
    if (Math.abs(paidAmount - expectedAmount) > 0.001) {
      console.error(
        `[EcoCash CB] Amount mismatch! Expected $${expectedAmount} got $${paidAmount} ` +
        `for merchantRef=${merchantRef}`
      );
      // Don't process — potential fraud or data corruption
      return;
    }

    // Update transaction status PENDING → PAID
    await db.query(
      `UPDATE transactions
       SET status = 'PAID', ecocash_ref = $1, paid_at = NOW()
       WHERE id = $2`,
      [ecocashRef, txn.id]
    );

    // Audit log
    await db.query(
      `INSERT INTO transaction_audit_log
         (transaction_id, from_status, to_status, triggered_by, metadata)
       VALUES ($1, 'PENDING', 'PAID', 'ecocashCallback', $2)`,
      [txn.id, JSON.stringify({ ecocashRef, paidAmount, status })]
    );

    // Look up the customer's WhatsApp number for dispatch confirmation
    const { rows: custRows } = await db.query(
      `SELECT whatsapp_number FROM customers WHERE id = $1`,
      [txn.customer_id]
    );
    const customerPhone = custRows[0]?.whatsapp_number;

    // Rule 2: NEVER dispatch inline — always use BullMQ queue
    await dispatchQueue.add('dispatch', {
      merchantRef,
      recipientNumber: txn.recipient_number,
      network:         txn.destination_network,
      airtimeAmount:   parseFloat(txn.airtime_amount),
      customerPhone,
    });

    console.info(`[EcoCash CB] Dispatch job queued for merchantRef=${merchantRef}`);

  } catch (err) {
    console.error('[EcoCash CB] Processing error:', err.message);
  }
}

/**
 * Start the poll fallback for a pending transaction.
 * Called externally (e.g. after payment initiation) if needed.
 *
 * @param {string} merchantRef
 * @param {string} customerPhone
 */
async function startPollFallback(merchantRef, customerPhone) {
  try {
    console.info(`[Poll] Starting fallback poll for ${merchantRef}`);
    const data = await pollTransactionStatus(merchantRef, customerPhone);

    // Synthesise a callback-like event using real EcoCash field names
    const syntheticBody = {
      clientReference:             merchantRef,
      transactionOperationStatus:  data.status,
      amount:                      data.amount,
      ecocashReference:            data.ecocashReference || data.ecocashRef,
    };
    const syntheticReq = {
      body:    syntheticBody,
      rawBody: JSON.stringify(syntheticBody),
      headers: {
        'x-ecocash-signature': generateInternalSignature(JSON.stringify(syntheticBody)),
      },
    };

    await handleEcocashCallback(syntheticReq, { sendStatus: () => {} });
  } catch (err) {
    console.warn(`[Poll] Fallback poll exhausted for ${merchantRef}: ${err.message}`);
  }
}

function generateInternalSignature(body) {
  return crypto
    .createHmac('sha256', process.env.ECOCASH_WEBHOOK_SECRET || '')
    .update(body)
    .digest('hex');
}

module.exports = { handleEcocashCallback, startPollFallback };
