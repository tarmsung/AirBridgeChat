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
const { pollTransactionStatus, checkTransactionStatus } = require('../services/ecocashPaymentService');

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
    // SECURITY MODEL
    // The callback body is attacker-controllable: anyone who knows the URL
    // can POST to it. So we treat a callback only as a hint ("go check this
    // reference") and never as proof of payment. The status we act on always
    // comes from our own authenticated call to the EcoCash lookup API.
    //
    // A signature that is present but wrong is rejected outright. A missing
    // signature is tolerated (the sandbox doesn't send one) because the lookup
    // below is what actually protects us.
    const rawBody   = req.rawBody || JSON.stringify(req.body);
    const signature = req.headers['x-ecocash-signature'] || '';

    if (signature && !verifySignature(rawBody, signature)) {
      console.warn('[EcoCash CB] Invalid HMAC signature — ignoring callback');
      return;
    }
    if (!signature) {
      console.warn('[EcoCash CB] Unsigned callback — will verify with EcoCash lookup');
    }

    const payload     = req.body || {};
    // EcoCash callback fields: transactionOperationStatus, clientReference, ecocashReference
    const merchantRef = payload.clientReference || payload.merchantRef || payload.merchant_ref;
    const cbStatus    = String(payload.transactionOperationStatus || payload.status || '').toUpperCase();

    // Log only the fields we use — never raw headers (may carry secrets)
    console.info(`[EcoCash CB] merchantRef=${merchantRef} callbackStatus=${cbStatus}`);

    if (!merchantRef) {
      console.warn('[EcoCash CB] Missing merchantRef — ignoring');
      return;
    }

    const { rows } = await db.query(
      `SELECT t.id, t.status, t.total_charge, t.recipient_number, t.destination_network,
              t.airtime_amount, t.payer_number, c.whatsapp_number
       FROM transactions t JOIN customers c ON c.id = t.customer_id
       WHERE t.merchant_ref = $1`,
      [merchantRef]
    );
    const txn = rows[0];

    if (!txn) {
      console.warn(`[EcoCash CB] Unknown merchantRef=${merchantRef}`);
      return;
    }

    // Cheap early exit; the real guard is the conditional UPDATE below
    if (txn.status !== 'PENDING') {
      console.info(`[EcoCash CB] Already processed (status=${txn.status}) — skipping`);
      return;
    }

    // ── Source of truth: ask EcoCash directly ────────────────────────────────
    let lookup;
    try {
      lookup = await checkTransactionStatus(merchantRef, txn.payer_number || txn.whatsapp_number);
    } catch (err) {
      // Leave the transaction PENDING; a later callback or poll can retry.
      console.error(`[EcoCash CB] Status lookup failed for ${merchantRef}: ${err.message}`);
      return;
    }

    const status     = String(lookup?.status || '').toUpperCase();
    const ecocashRef = lookup?.ecocashReference || lookup?.ecocashRef || null;
    const paidAmount = parseFloat(lookup?.amount?.amount ?? lookup?.amount);

    if (cbStatus && status !== cbStatus) {
      console.warn(
        `[EcoCash CB] Callback said ${cbStatus} but EcoCash lookup says ${status} for ${merchantRef}`
      );
    }

    // ── FAILED / CANCELLED ───────────────────────────────────────────────────
    if (status === 'FAILED' || status === 'CANCELLED') {
      const { rowCount } = await db.query(
        `UPDATE transactions SET status = 'FAILED', ecocash_ref = $1, failed_at = NOW()
         WHERE id = $2 AND status = 'PENDING'`,
        [ecocashRef, txn.id]
      );
      if (rowCount === 0) return; // another callback got here first

      await db.query(
        `INSERT INTO transaction_audit_log
           (transaction_id, from_status, to_status, triggered_by, metadata)
         VALUES ($1, 'PENDING', 'FAILED', 'ecocashCallback', $2)`,
        [txn.id, JSON.stringify({ ecocashRef, status })]
      );

      console.info(`[EcoCash CB] Payment ${status} for merchantRef=${merchantRef}`);
      if (txn.whatsapp_number) {
        const { sendMessage } = require('../bot/whatsappClient');
        await sendMessage(txn.whatsapp_number,
          `❌ Payment failed or was cancelled.\n\nReply *hi* to try again.`
        );
      }
      return;
    }

    if (status !== 'SUCCESS' && status !== 'PAID') {
      console.info(`[EcoCash CB] EcoCash status "${status}" for ${merchantRef} — not acting yet`);
      return;
    }

    // ── SUCCESS: amount must be present and match exactly ────────────────────
    const expectedAmount = parseFloat(txn.total_charge);
    if (!Number.isFinite(paidAmount) || Math.abs(paidAmount - expectedAmount) > 0.001) {
      console.error(
        `[EcoCash CB] Amount mismatch! Expected $${expectedAmount} got $${paidAmount} for ${merchantRef}`
      );
      return;
    }

    // Atomic PENDING → PAID. If two callbacks race, only one gets rowCount 1,
    // so airtime can only ever be queued once.
    const { rowCount } = await db.query(
      `UPDATE transactions
       SET status = 'PAID', ecocash_ref = $1, paid_at = NOW()
       WHERE id = $2 AND status = 'PENDING'`,
      [ecocashRef, txn.id]
    );
    if (rowCount === 0) {
      console.info(`[EcoCash CB] ${merchantRef} already moved on by another callback — skipping`);
      return;
    }

    await db.query(
      `INSERT INTO transaction_audit_log
         (transaction_id, from_status, to_status, triggered_by, metadata)
       VALUES ($1, 'PENDING', 'PAID', 'ecocashCallback', $2)`,
      [txn.id, JSON.stringify({ ecocashRef, paidAmount, status, verifiedBy: 'lookup' })]
    );

    // Rule 2: NEVER dispatch inline — always use BullMQ queue.
    // jobId = merchantRef makes BullMQ drop any duplicate add.
    await dispatchQueue.add('dispatch', {
      merchantRef,
      recipientNumber: txn.recipient_number,
      network:         txn.destination_network,
      airtimeAmount:   parseFloat(txn.airtime_amount),
      customerPhone:   txn.whatsapp_number,
    }, { jobId: merchantRef });

    console.info(`[EcoCash CB] Payment verified, dispatch queued for merchantRef=${merchantRef}`);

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
