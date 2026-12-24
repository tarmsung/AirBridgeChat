// src/modules/payments/callback.js
// ZB Smile & Pay status notice (POST /webhook/smilepay).
//
//  1. Respond 200 at once (gateways retry otherwise).
//  2. The notice must be signed: X-SmilePay-Signature = HMAC-SHA256 of the raw
//     body with SMILEPAY_WEBHOOK_SECRET. (ZB's real header and scheme replace
//     this once their docs arrive.)
//  3. The body is only a hint: reconcilePayment() asks Smile & Pay what
//     actually happened, and an order is acted on once, however many notices come.

const crypto = require('crypto');
const express = require('express');
const { reconcilePayment } = require('./reconcile');

function verifySignature(rawBody, signature) {
  if (!signature || !process.env.SMILEPAY_WEBHOOK_SECRET) return false;
  const expected = crypto.createHmac('sha256', process.env.SMILEPAY_WEBHOOK_SECRET).update(rawBody).digest();
  let given;
  try { given = Buffer.from(String(signature).replace(/^sha256=/, ''), 'hex'); } catch { return false; }
  return given.length === expected.length && crypto.timingSafeEqual(given, expected);
}

async function handleSmilepayCallback(req, res) {
  res.sendStatus(200);
  try {
    const rawBody = req.rawBody || JSON.stringify(req.body);
    if (!verifySignature(rawBody, req.get('X-SmilePay-Signature'))) {
      console.warn('[SmilePay CB] Missing or invalid signature — ignored');
      return;
    }
    const ref = req.body?.orderReference;
    if (!ref) return;
    const outcome = await reconcilePayment(ref, { by: 'smilepayCallback' });
    console.info(`[SmilePay CB] ${ref} (notice says ${req.body?.status}) → ${outcome}`);
  } catch (err) {
    console.error('[SmilePay CB] Processing error:', err.message);
  }
}

const router = express.Router();
router.post('/', handleSmilepayCallback);

module.exports = { router, handleSmilepayCallback, verifySignature };
