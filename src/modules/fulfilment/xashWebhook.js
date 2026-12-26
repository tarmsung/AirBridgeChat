// src/modules/fulfilment/xashWebhook.js
// Xash webhooks: a hint that a sale changed. The status we act on always comes
// from our own lookup. Orders also settle without webhooks (the scheduler asks
// every minute); only a sale reversed after delivery needs this to be noticed.

const crypto = require('crypto');
const express = require('express');
const redis = require('../../shared/redis');
const { settleOrder } = require('./worker');

const MAX_AGE_SECONDS = 300;

function verify(rawBody, timestamp, signature, secret = process.env.XASH_WEBHOOK_SECRET) {
  if (!secret || !timestamp || !signature) return false;
  const expected = Buffer.from(crypto.createHmac('sha256', secret).update(`${timestamp}.${rawBody}`).digest('hex'));
  const given = Buffer.from(String(signature));
  return given.length === expected.length && crypto.timingSafeEqual(given, expected)
    && Math.abs(Date.now() / 1000 - Number(timestamp)) <= MAX_AGE_SECONDS;
}

const router = express.Router();
router.post('/', async (req, res) => {
  if (!verify(req.rawBody || '', req.get('X-Xash-Timestamp'), req.get('X-Xash-Signature'))) {
    return res.status(401).json({ error: 'Bad signature' });
  }
  const { event_id: id, type, reference } = req.body || {};
  const seenKey = `xash:event:${id}`;
  try {
    if (id && !(await redis.set(seenKey, '1', 'EX', 7 * 86400, 'NX'))) return res.json({ ok: true, duplicate: true });
    console.info(`[Xash] ${type} ${reference || ''}`);
    if (/^transaction\./.test(type || '') && reference) await settleOrder(reference, { by: 'xash.webhook' });
    return res.json({ ok: true });
  } catch (err) {
    console.error(`[Xash] webhook ${type} ${reference || ''} failed: ${err.message}`);
    await redis.del(seenKey).catch(() => {}); // let Xash's retry through
    return res.status(500).json({ error: 'Try again' });
  }
});

module.exports = { router, verify };
