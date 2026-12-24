// src/modules/payments/smilepay.js
// ZB Smile & Pay client.
//
// ZB's API documentation isn't available yet, so the request and response
// shapes below are AirBridge's own. They are what the simulator
// (simulator.js) speaks; when ZB's docs arrive, only this file changes.
//
//   POST {base}/payments              start a payment
//        { orderReference, amount, currency, method, payerMobile, description, callbackUrl }
//     →  { reference, status, kind, paymentCode?, redirectUrl? }
//   GET  {base}/payments/{orderReference}
//     →  { orderReference, reference, status: PENDING|PAID|FAILED|CANCELLED, amount, method }

const axios = require('axios');

const base = () => String(process.env.SMILEPAY_BASE_URL || '').replace(/\/$/, '');
const simulated = () => (process.env.SMILEPAY_MODE || '').toLowerCase() === 'simulate';

async function request(method, path, data) {
  const url = `${base()}${path}`;
  try {
    const res = await axios({
      method, url, data, timeout: 15_000,
      headers: { 'X-API-KEY': process.env.SMILEPAY_API_KEY || '', 'Content-Type': 'application/json' },
    });
    return res.data;
  } catch (err) {
    console.error(`[SmilePay] ${method} ${path} failed — HTTP ${err.response?.status}: ${JSON.stringify(err.response?.data)} | ${err.message}`);
    throw err;
  }
}

async function startPayment({ orderReference, amount, method, payerMobile, description }) {
  console.info(`[SmilePay] start ${orderReference} ${method} $${Number(amount).toFixed(2)}${simulated() ? ' (SIMULATED)' : ''}`);
  return request('POST', '/payments', {
    orderReference, amount: Number(amount), currency: 'USD', method,
    payerMobile: payerMobile || null, description,
    callbackUrl: process.env.SMILEPAY_CALLBACK_URL || null,
  });
}

async function getStatus(orderReference) {
  return request('GET', `/payments/${encodeURIComponent(orderReference)}`);
}

module.exports = { startPayment, getStatus, simulated };
