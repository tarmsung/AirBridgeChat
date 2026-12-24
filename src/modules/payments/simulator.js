// src/modules/payments/simulator.js
// A stand-in for ZB Smile & Pay, for trying the whole payment journey before
// ZB's API and merchant account exist. Mounted at /sim/smilepay only when
// SMILEPAY_MODE=simulate. No real money moves.
//
//   POST /payments            start a payment (what smilepay.js calls)
//   GET  /payments/:ref       payment status (what smilepay.js calls)
//   GET  /pay/:ref?t=…        the page the customer opens: a stand-in for the
//                             phone's PIN prompt, the InnBucks app, or ZB's
//                             card / wallet payment page
//   POST /pay/:ref?t=…        Approve or Decline → status changes and a signed
//                             "paid" notice goes to /webhook/smilepay, like ZB's
//
// The link carries an HMAC of the order reference, so only the customer the
// link was sent to can approve it.

const crypto = require('crypto');
const express = require('express');
const axios = require('axios');
const redis = require('../../shared/redis');
const { METHODS } = require('./methods');

const KEY = (ref) => `sim:smilepay:${ref}`;
const TTL = 24 * 3600;
const secret = () => process.env.SMILEPAY_WEBHOOK_SECRET || 'sim-secret';
const linkToken = (ref) => crypto.createHmac('sha256', secret()).update(`link:${ref}`).digest('hex').slice(0, 24);
const publicBase = () => String(process.env.PUBLIC_BASE_URL || '').replace(/\/$/, '');

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const usd = (v) => `$${Number(v).toFixed(2)}`;
const localPhone = (p) => (p && String(p).startsWith('263') ? `0${String(p).slice(3)}` : p || '');

async function load(ref) {
  const raw = await redis.get(KEY(ref));
  return raw ? JSON.parse(raw) : null;
}
async function save(p) {
  await redis.set(KEY(p.orderReference), JSON.stringify(p), 'EX', TTL);
}

/** Send the signed "status changed" notice, the way ZB would. */
async function notify(p) {
  const body = JSON.stringify({ orderReference: p.orderReference, reference: p.reference, status: p.status });
  const signature = crypto.createHmac('sha256', secret()).update(body).digest('hex');
  const url = p.callbackUrl || `http://127.0.0.1:${Number(process.env.PORT) || 3000}/webhook/smilepay`;
  try {
    await axios.post(url, body, { timeout: 10_000,
      headers: { 'Content-Type': 'application/json', 'X-SmilePay-Signature': signature } });
  } catch (err) {
    console.error(`[SmilePay SIM] notice to ${url} failed: ${err.message}`); // the scheduler's poll still catches it
  }
}

function page(title, inner) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex">
<title>${esc(title)}</title>
<style>
 body{margin:0;font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;background:#f2f4f7;color:#101828}
 .wrap{max-width:420px;margin:0 auto;padding:20px}
 .banner{background:#fff4e5;border:1px solid #f5c26b;color:#7a4b00;border-radius:10px;padding:10px 12px;font-size:14px;margin-bottom:14px}
 .card{background:#fff;border-radius:14px;padding:20px;box-shadow:0 1px 3px rgba(16,24,40,.1)}
 h1{font-size:20px;margin:0 0 4px} .muted{color:#667085;font-size:14px}
 .amount{font-size:34px;font-weight:700;margin:14px 0 4px}
 .row{display:flex;justify-content:space-between;padding:8px 0;border-top:1px solid #eaecf0;font-size:15px}
 label{display:block;font-size:14px;margin:14px 0 6px;color:#344054}
 input{width:100%;box-sizing:border-box;font-size:18px;padding:12px;border:1px solid #d0d5dd;border-radius:10px;letter-spacing:4px}
 .btns{display:flex;gap:10px;margin-top:18px}
 button{flex:1;font-size:16px;font-weight:600;padding:14px;border-radius:10px;border:0;cursor:pointer}
 .ok{background:#12b76a;color:#fff} .no{background:#fff;color:#b42318;border:1px solid #fda29b}
 .big{font-size:48px;text-align:center;margin:6px 0}
</style></head><body><div class="wrap">
<div class="banner">🧪 <b>Test payment.</b> This page stands in for ZB Smile &amp; Pay while AirBridge waits for its merchant account. No real money moves.</div>
${inner}</div></body></html>`;
}

function payForm(p, t) {
  const m = METHODS.find((x) => x.id === p.method) || { title: p.method, kind: 'LINK' };
  const head = m.kind === 'PUSH'
    ? `<h1>${esc(m.title)} prompt</h1><div class="muted">What the phone ${esc(localPhone(p.payerMobile))} would show</div>`
    : m.kind === 'CODE'
      ? `<h1>InnBucks app</h1><div class="muted">Pay with the code AirBridge sent you</div>`
      : `<h1>Smile &amp; Pay checkout</h1><div class="muted">Paying with ${esc(m.title)}</div>`;
  const input = m.kind === 'PUSH'
    ? `<label for="pin">${esc(m.title)} PIN (any 4 digits)</label><input id="pin" name="pin" inputmode="numeric" maxlength="4" pattern="[0-9]{4}" required autocomplete="off">`
    : m.kind === 'CODE'
      ? `<label for="code">Payment code</label><input id="code" name="code" value="${esc(p.paymentCode)}" readonly>`
      : '';
  return page(`Pay ${usd(p.amount)} – AirBridge`, `<div class="card">${head}
<div class="amount">${usd(p.amount)}</div><div class="muted">to AirBridge</div>
<div style="margin-top:12px"><div class="row"><span>For</span><span>${esc(p.description || '')}</span></div>
<div class="row"><span>Order</span><span>${esc(String(p.orderReference).slice(0, 8))}</span></div></div>
<form method="post" action="?t=${esc(t)}">${input}
<div class="btns"><button class="no" name="action" value="decline" formnovalidate>Decline</button>
<button class="ok" name="action" value="approve">${m.kind === 'PUSH' ? 'Approve' : `Pay ${usd(p.amount)}`}</button></div></form></div>`);
}

function result(p) {
  const paid = p.status === 'PAID';
  return page(paid ? 'Payment approved' : 'Payment declined', `<div class="card">
<div class="big">${paid ? '✅' : '❌'}</div>
<h1 style="text-align:center">${paid ? 'Payment approved' : 'Payment declined'}</h1>
<p class="muted" style="text-align:center">${paid ? 'Go back to WhatsApp: AirBridge will confirm and send your order.' : 'Go back to WhatsApp. You can reply <b>hi</b> to try again.'}</p></div>`);
}

function createSimulatorRouter() {
  const router = express.Router();
  router.use(express.urlencoded({ extended: false }));

  // ── API (what smilepay.js calls) ───────────────────────────────────────────
  router.post('/payments', async (req, res) => {
    if ((req.get('X-API-KEY') || '') !== (process.env.SMILEPAY_API_KEY || '')) return res.status(401).json({ error: 'Bad API key' });
    const b = req.body || {};
    const m = METHODS.find((x) => x.id === b.method);
    if (!b.orderReference || !m || !(Number(b.amount) > 0)) return res.status(400).json({ error: 'orderReference, method and amount are required' });
    if (m.kind === 'PUSH' && !b.payerMobile) return res.status(400).json({ error: 'payerMobile is required for this method' });

    const existing = await load(b.orderReference);
    if (existing) return res.json(view(existing)); // same order twice: same payment

    const p = {
      orderReference: b.orderReference, reference: `SIM-${crypto.randomBytes(5).toString('hex').toUpperCase()}`,
      status: 'PENDING', method: m.id, kind: m.kind, amount: Number(b.amount), payerMobile: b.payerMobile || null,
      description: String(b.description || '').slice(0, 100), callbackUrl: b.callbackUrl || null,
      paymentCode: m.kind === 'CODE' ? String(crypto.randomInt(10_000_000, 99_999_999)) : null,
      createdAt: new Date().toISOString(),
    };
    await save(p);
    console.info(`[SmilePay SIM] payment ${p.reference} for ${p.orderReference}: ${p.method} ${usd(p.amount)}`);
    res.json(view(p));
  });

  router.get('/payments/:ref', async (req, res) => {
    if ((req.get('X-API-KEY') || '') !== (process.env.SMILEPAY_API_KEY || '')) return res.status(401).json({ error: 'Bad API key' });
    const p = await load(req.params.ref);
    if (!p) return res.status(404).json({ error: 'Not found' });
    res.json(view(p));
  });

  // ── Customer page ──────────────────────────────────────────────────────────
  router.get('/pay/:ref', async (req, res) => {
    const p = await load(req.params.ref);
    if (!p || req.query.t !== linkToken(p.orderReference)) return res.status(404).send(page('Not found', '<div class="card"><h1>Payment not found</h1><p class="muted">This link has expired or is wrong.</p></div>'));
    if (p.status !== 'PENDING') return res.send(result(p));
    res.send(payForm(p, req.query.t));
  });

  router.post('/pay/:ref', async (req, res) => {
    const p = await load(req.params.ref);
    if (!p || req.query.t !== linkToken(p.orderReference)) return res.status(404).send(page('Not found', '<div class="card"><h1>Payment not found</h1></div>'));
    if (p.status === 'PENDING') {
      const approve = req.body.action === 'approve';
      if (approve && p.kind === 'PUSH' && !/^\d{4}$/.test(String(req.body.pin || ''))) {
        return res.send(payForm(p, req.query.t));
      }
      p.status = approve ? 'PAID' : 'CANCELLED';
      p.paidAt = approve ? new Date().toISOString() : null;
      await save(p);
      console.info(`[SmilePay SIM] ${p.orderReference} → ${p.status}`);
      notify(p); // don't keep the customer waiting on our own webhook
    }
    res.send(result(p));
  });

  return router;
}

/** What the "API" returns for a payment. */
function view(p) {
  return {
    orderReference: p.orderReference, reference: p.reference, status: p.status, method: p.method,
    kind: p.kind, amount: p.amount, paymentCode: p.paymentCode,
    redirectUrl: `${publicBase()}/sim/smilepay/pay/${encodeURIComponent(p.orderReference)}?t=${linkToken(p.orderReference)}`,
  };
}

module.exports = { createSimulatorRouter, linkToken };
