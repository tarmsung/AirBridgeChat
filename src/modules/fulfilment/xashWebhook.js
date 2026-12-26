// src/modules/fulfilment/xashWebhook.js
// Xash webhooks: a hint that a sale or a customer's payment changed. The status we act on always comes
// from our own lookup. Orders also settle without webhooks (the scheduler asks
// every minute); only a sale reversed after delivery needs this to be noticed.

const crypto = require('crypto');
const express = require('express');
const redis = require('../../shared/redis');
const { settleOrder } = require('./worker');
const { reconcilePayment, handleReversal } = require('../payments/reconcile');
const xash = require('./xash');
const { alertOps } = require('../alerts/ops');

const MAX_AGE_SECONDS = 300;

function verify(rawBody, timestamp, signature, secret = process.env.XASH_WEBHOOK_SECRET) {
  if (!secret || !timestamp || !signature) return false;
  const expected = Buffer.from(crypto.createHmac('sha256', secret).update(`${timestamp}.${rawBody}`).digest('hex'));
  const given = Buffer.from(String(signature));
  return given.length === expected.length && crypto.timingSafeEqual(given, expected)
    && Math.abs(Date.now() / 1000 - Number(timestamp)) <= MAX_AGE_SECONDS;
}

const LIMIT_TITLE = {
  sale_max: 'the most allowed for one sale', sales_daily_max: 'the most you can sell in a day',
  collection_max: 'the most allowed for one customer payment', collections_daily_max: 'the most you can collect in a day',
  topup_daily_max: 'the most you can top up in a day',
};

/** Warnings about our Xash account, for a person to act on. Returns null for other events. */
async function accountAlert({ type, reference, environment }) {
  const test = environment === 'test' ? ' (test mode)' : '';
  if (type === 'balance.low') {
    const balance = await xash.getBalance().catch(() => null);
    return { subject: `Xash balance low${test}`,
      message: `⚠️ Your Xash balance is low${test}${balance == null ? '' : `: $${balance.toFixed(2)} left`}.\nTop up in the Xash portal, or orders will stop.` };
  }
  if (type === 'partner.limit_reached') {
    return { subject: `Xash limit reached${test}`,
      message: `⚠️ Xash refused an order${test}: it went over ${LIMIT_TITLE[reference] || `your limit (${reference})`}.\n` +
        'Daily limits reset at midnight, Harare time. Business verification raises them.' };
  }
  if (type === 'partner.paused') {
    return { subject: `Xash account PAUSED${test}`,
      message: `🚨 Xash has PAUSED your account${test}. Customers can't buy until it's lifted.\n` +
        'If your balance is below zero, top up. Otherwise contact Xash support.' };
  }
  return null;
}

const router = express.Router();
router.post('/', async (req, res) => {
  if (!verify(req.rawBody || '', req.get('X-Xash-Timestamp'), req.get('X-Xash-Signature'))) {
    return res.status(401).json({ error: 'Bad signature' });
  }
  const { event_id: id, type, reference } = req.body || {};
  const seenKey = `xash:event:${id}`;
  try {
    // "busy" until the work is finished: a repeat that arrives meanwhile must be sent
    // again later, or the event is lost if the first attempt then fails
    if (id && !(await redis.set(seenKey, 'busy', 'EX', 300, 'NX'))) {
      if ((await redis.get(seenKey)) === 'busy') return res.status(503).json({ error: 'Still working on it' });
      return res.json({ ok: true, duplicate: true });
    }
    console.info(`[Xash] ${type} ${reference || ''}`);
    if (/^transaction\./.test(type || '') && reference) await settleOrder(reference, { by: 'xash.webhook' });
    if (type === 'collection.reversed' && reference) await handleReversal(reference, { by: 'xash.webhook' });
    else if (/^collection\./.test(type || '') && reference
      && (await reconcilePayment(reference, { by: 'xash.webhook' })) === 'LOOKUP_ERROR') throw new Error('payment lookup failed');
    const warning = await accountAlert(req.body || {});
    if (warning) await alertOps(warning);
    if (id) await redis.set(seenKey, 'done', 'EX', 7 * 86400);
    return res.json({ ok: true });
  } catch (err) {
    console.error(`[Xash] webhook ${type} ${reference || ''} failed: ${err.message}`);
    await redis.del(seenKey).catch(() => {}); // let Xash's retry through
    return res.status(500).json({ error: 'Try again' });
  }
});

module.exports = { router, verify };
