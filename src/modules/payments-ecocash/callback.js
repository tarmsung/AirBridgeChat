// src/modules/payments-ecocash/callback.js
// EcoCash payment callback (POST /webhook/ecocash).
//
//  1. Respond 200 immediately (EcoCash retries otherwise).
//  2. A signature that is present but wrong is rejected. A missing one is
//     tolerated (the sandbox sends none) because of step 3.
//  3. The callback body is only a hint: reconcilePayment() asks EcoCash's
//     lookup API what actually happened and acts on that.

const crypto = require('crypto');
const { reconcilePayment } = require('./payments');

function verifySignature(rawBody, signature) {
  if (!signature) return false;
  const expected = crypto.createHmac('sha256', process.env.ECOCASH_WEBHOOK_SECRET || '').update(rawBody).digest();
  const given = Buffer.from(String(signature).replace(/^sha256=/, ''), 'hex');
  return given.length === expected.length && crypto.timingSafeEqual(given, expected);
}

async function handleEcocashCallback(req, res) {
  res.sendStatus(200);
  try {
    const rawBody   = req.rawBody || JSON.stringify(req.body);
    const signature = req.headers['x-ecocash-signature'] || '';
    if (signature && !verifySignature(rawBody, signature)) {
      console.warn('[EcoCash CB] Invalid HMAC signature — ignoring callback');
      return;
    }
    if (!signature) console.warn('[EcoCash CB] Unsigned callback — verifying with EcoCash lookup');

    const payload = req.body || {};
    const merchantRef = payload.clientReference || payload.sourceReference || payload.merchantRef || payload.merchant_ref;
    const cbStatus = String(payload.transactionOperationStatus || payload.status || '').toUpperCase();
    console.info(`[EcoCash CB] merchantRef=${merchantRef} callbackStatus=${cbStatus}`);
    if (!merchantRef) return;

    const result = await reconcilePayment(merchantRef, { by: 'ecocashCallback' });
    console.info(`[EcoCash CB] ${merchantRef} → ${result}`);
  } catch (err) {
    console.error('[EcoCash CB] Processing error:', err.message);
  }
}

module.exports = { handleEcocashCallback, verifySignature };
