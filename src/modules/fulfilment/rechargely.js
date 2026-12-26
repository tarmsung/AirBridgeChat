// src/modules/fulfilment/rechargely.js
// Rechargely bill-payment API client.
//
//   Base:  https://rechargely.online/api/wallet/v1   (same URL for test and live;
//          a rly_pk_test_… key means test mode)
//   Every call: X-Channel-Id: API, X-Portal-Id: AGENT_PORTAL
//   1. POST /authenticate/api-key   Basic(key:secret), client_credentials,
//                                   scope bill-payment:write → bearer (15 min, no refresh)
//   2. GET  /public/products/product/all
//   3. POST /transactions/bill-payment/pre-auth   validates, no money moves
//   4. POST /transactions/bill-payment/auth       debits the wallet, final
//
// There is NO status lookup and NO webhook: the auth response is the only
// answer we will ever get. So:
//   - pre-auth can always be retried (no money moves)
//   - auth is sent once; anything unclear becomes UNKNOWN for a person to check
//
// Field names marked ASSUMED are not confirmed by the docs we have; they are
// read defensively in pick() so real responses can be matched quickly.

const axios = require('axios');
const { settings } = require('../../shared/config');

const DEFAULT_BASE = 'https://rechargely.online/api/wallet/v1';

const OUTCOME = {
  OK: 'OK',                   // pre-auth valid / auth succeeded (00)
  PROCESSING: 'PROCESSING',   // auth 202 / code 68: accepted, not final
  INVALID: 'INVALID',         // pre-auth rejected (bad number/amount) — definite
  UNAVAILABLE: 'UNAVAILABLE', // pre-auth couldn't run (biller/network down, timeout) — retry later
  DECLINED: 'DECLINED',       // auth definitely not fulfilled (declined/refunded to wallet)
  BUSY: 'BUSY',               // auth refused for selling too fast (Xash): not sold, send again later
  UNKNOWN: 'UNKNOWN',         // auth outcome unclear — never retry, needs review
};

const baseUrl = () => (process.env.RECHARGELY_BASE_URL || DEFAULT_BASE).replace(/\/$/, '');
const isTestKey = () => String(process.env.RECHARGELY_API_KEY || '').startsWith('rly_pk_test_');

const HEADERS = { 'X-Channel-Id': 'API', 'X-Portal-Id': 'AGENT_PORTAL' };

/** First defined value at any of the given dot-paths, also looking inside data/result. */
function pick(obj, paths) {
  const roots = [obj, obj?.data, obj?.result, obj?.data?.data];
  for (const root of roots) {
    if (!root || typeof root !== 'object') continue;
    for (const p of paths) {
      const v = p.split('.').reduce((o, k) => (o == null ? undefined : o[k]), root);
      if (v !== undefined && v !== null && v !== '') return v;
    }
  }
  return undefined;
}

const codeOf    = (body) => { const c = pick(body, ['responseCode', 'code']); return c == null ? null : String(c); };
const statusOf  = (body) => String(pick(body, ['status', 'transactionStatus']) || '').toUpperCase();
const messageOf = (body) => pick(body, ['responseMessage', 'responseDescription', 'message', 'description', 'error']);
const livemodeOf = (headers) => {
  const v = headers?.['x-rechargely-livemode'];
  return v === undefined ? null : String(v).toLowerCase() === 'true';
};

// ─── Auth token (per process, 15-minute lifetime, re-login before expiry) ───
let token = null;
let tokenExpiresAt = 0;
let tokenPromise = null;

async function authenticate() {
  const basic = Buffer.from(`${process.env.RECHARGELY_API_KEY}:${process.env.RECHARGELY_API_SECRET}`).toString('base64');
  const res = await axios.post(`${baseUrl()}/authenticate/api-key`,
    new URLSearchParams({ grant_type: 'client_credentials', scope: 'bill-payment:write' }).toString(), {
      headers: { ...HEADERS, Authorization: `Basic ${basic}`, 'Content-Type': 'application/x-www-form-urlencoded' },
      timeout: 15_000,
    });

  // Safety: a test key must never be talking to live money, and vice versa.
  const live = livemodeOf(res.headers);
  if (live !== null && live === isTestKey()) {
    throw new Error(`Rechargely mode mismatch: key is ${isTestKey() ? 'test' : 'live'} but server says livemode=${live}`);
  }

  const accessToken = pick(res.data, ['access_token', 'accessToken', 'token']); // ASSUMED names
  if (!accessToken) throw new Error('Rechargely authenticate: no token in response');
  const expiresIn = Number(pick(res.data, ['expires_in', 'expiresIn'])) || 15 * 60;
  token = accessToken;
  tokenExpiresAt = Date.now() + (expiresIn - 60) * 1000; // renew a minute early
  return token;
}

async function getToken({ force = false } = {}) {
  if (!force && token && Date.now() < tokenExpiresAt) return token;
  if (!tokenPromise) {
    tokenPromise = authenticate().finally(() => { tokenPromise = null; });
  }
  return tokenPromise;
}

/** Drop the cached token (tests, key rotation). */
function resetToken() { token = null; tokenExpiresAt = 0; }

/**
 * Authenticated request. Re-logs in once on HTTP 401 (the request was refused
 * before processing, so resending is safe). Returns { status, data, headers, ms }
 * for any HTTP response; throws only on network errors / timeouts.
 */
async function call(method, path, data) {
  const started = Date.now();
  for (let attempt = 0; attempt < 2; attempt++) {
    const bearer = await getToken({ force: attempt > 0 });
    try {
      const res = await axios({
        method, url: `${baseUrl()}${path}`, data,
        headers: { ...HEADERS, Authorization: `Bearer ${bearer}`, 'Content-Type': 'application/json' },
        timeout: settings.rechargelyTimeoutMs(),
        validateStatus: () => true,
      });
      if (res.status === 401 && attempt === 0) continue;
      return { status: res.status, data: res.data, headers: res.headers, ms: Date.now() - started };
    } catch (err) {
      err.ms = Date.now() - started;
      throw err;
    }
  }
  throw new Error('unreachable');
}

/** GET the product catalogue (array of raw products). */
async function getProducts() {
  const res = await call('get', '/public/products/product/all');
  if (res.status !== 200) throw new Error(`Rechargely products: HTTP ${res.status}`);
  const list = Array.isArray(res.data) ? res.data
    : pick(res.data, ['products', 'content', 'items']) || (Array.isArray(res.data?.data) ? res.data.data : null);
  if (!Array.isArray(list)) throw new Error('Rechargely products: unexpected response shape');
  return list;
}

function result(step, request, outcome, extra) {
  return { step, request, outcome, ...extra };
}

/**
 * Pre-auth: validates reference and amount. No money moves, always safe to retry.
 * @param {{requestId, productId, amount, billReference, customerMobile}} req
 * @returns {Promise<{outcome, preAuthToken?, customerName?, responseCode, httpStatus, message, raw, livemode, ms}>}
 */
async function preAuth(req) {
  const request = {
    requestId: req.requestId, productId: Number(req.productId), amount: Number(Number(req.amount).toFixed(2)),
    billReference: req.billReference, customerMobile: req.customerMobile,
  };
  let res;
  try {
    res = await call('post', '/transactions/bill-payment/pre-auth', request);
  } catch (err) {
    return result('PRE_AUTH', request, OUTCOME.UNAVAILABLE, { error: err.message, ms: err.ms });
  }
  const code = codeOf(res.data);
  const base = {
    httpStatus: res.status, responseCode: code, message: messageOf(res.data),
    raw: res.data, livemode: livemodeOf(res.headers), ms: res.ms,
  };
  const preAuthToken = pick(res.data, ['preAuthToken']);

  if (res.status >= 200 && res.status < 300 && (code === '00' || code === null) && preAuthToken) {
    return result('PRE_AUTH', request, OUTCOME.OK, {
      ...base, preAuthToken,
      // Confirmed in test mode: the biller's details come back in additionalData
      customerName: pick(res.data, ['additionalData.CUSTOMER_NAME', 'customerName']),
    });
  }
  if (res.status >= 500 || code === '91') return result('PRE_AUTH', request, OUTCOME.UNAVAILABLE, base);
  return result('PRE_AUTH', request, OUTCOME.INVALID, base);
}

/**
 * Auth: debits the wallet and fulfils. Call ONCE per order. Never throws:
 * any network error or unclear answer comes back as UNKNOWN.
 * @param {{requestId, preAuthToken}} req
 */
async function auth(req) {
  const request = { requestId: req.requestId, preAuthToken: req.preAuthToken };
  let res;
  try {
    res = await call('post', '/transactions/bill-payment/auth', request);
  } catch (err) {
    return result('AUTH', request, OUTCOME.UNKNOWN, { error: err.message, ms: err.ms });
  }
  const code = codeOf(res.data);
  const status = statusOf(res.data);
  const base = {
    httpStatus: res.status, responseCode: code, message: messageOf(res.data),
    raw: res.data, livemode: livemodeOf(res.headers), ms: res.ms,
    // Confirmed in test mode (Dec 2026): reference at the top level, biller details in additionalData
    reference: pick(res.data, ['transactionReferenceNumber', 'reference']),
    receiptNumber: pick(res.data, ['additionalData.RECEIPT_NUMBER']),
    token:     pick(res.data, ['additionalData.TOKEN', 'token']),
    units:     pick(res.data, ['additionalData.KWH', 'units']),
  };

  if (res.status === 200 && code === '00') return result('AUTH', request, OUTCOME.OK, base);
  if (res.status === 202 || code === '68' || status === 'PROCESSING' || status === 'PENDING') {
    return result('AUTH', request, OUTCOME.PROCESSING, base);
  }
  if (status === 'REFUNDED' || status === 'DECLINED' || status === 'FAILED'
      // 409 (duplicate requestId?) might mean an earlier auth went through: not "declined"
      || (res.status >= 400 && res.status < 500 && ![408, 409, 429].includes(res.status))) {
    return result('AUTH', request, OUTCOME.DECLINED, base);
  }
  // 5xx, 408, 409, 429, or a 2xx we don't understand: we can't know if money moved
  return result('AUTH', request, OUTCOME.UNKNOWN, base);
}

module.exports = {
  name: 'rechargely', title: 'Rechargely', preAuthTtlSeconds: () => settings.preAuthTtlSeconds(),
  preAuth, auth, getProducts, getToken, resetToken, isTestKey, pick, OUTCOME,
};
