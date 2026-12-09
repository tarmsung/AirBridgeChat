// scripts/rechargely-test-run.js
// Runs every Rechargely test-mode outcome through AirBridge's own client
// (src/modules/fulfilment/rechargely.js) and saves, for each step, the raw
// response AND what AirBridge understood from it. Differences between the two
// show which field names in the client need fixing.
//
// Usage:
//   1. Put RECHARGELY_API_KEY=rly_pk_test_... and RECHARGELY_API_SECRET=... in .env
//   2. In the Rechargely portal, with Test mode on, add ~$20 of test funds
//   3. npm run rechargely:test
// Output: rechargely-test-results.json (no key, secret or bearer token in it).
// Refuses to run with a live key. Uses only test money; touches no database.

require('dotenv').config();
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const axios = require('axios');
const rl = require('../src/modules/fulfilment/rechargely');
const { normalise } = require('../src/modules/catalogue/catalogue');

const OUT = path.resolve(process.cwd(), 'rechargely-test-results.json');

if (!rl.isTestKey()) {
  console.error('Stopping: RECHARGELY_API_KEY must be a TEST key (rly_pk_test_...).');
  process.exit(1);
}
if (!process.env.RECHARGELY_API_SECRET) {
  console.error('Stopping: RECHARGELY_API_SECRET is not set.');
  process.exit(1);
}

const results = { ranAt: new Date().toISOString(), baseUrl: process.env.RECHARGELY_BASE_URL || 'default', steps: [] };
const save = () => fs.writeFileSync(OUT, JSON.stringify(results, null, 2));

function log(name, data) {
  results.steps.push({ name, ...data });
  const what = data.understood?.outcome || data.error || '';
  console.log(`${name.padEnd(40)} HTTP ${data.httpStatus ?? '-'}  ${String(what).padEnd(12)} ${data.ms ?? '-'}ms`);
  save();
}

/** Keep the shape of a token response but never its secret values. */
function redact(obj) {
  if (Array.isArray(obj)) return obj.map(redact);
  if (obj && typeof obj === 'object') {
    return Object.fromEntries(Object.entries(obj).map(([k, v]) => [k,
      /token|secret|key/i.test(k) && typeof v === 'string' ? `[redacted, ${v.length} chars]` : redact(v)]));
  }
  return obj;
}

/** What AirBridge took from a pre-auth/auth result (without the raw body). */
function understood(r) {
  const { raw, request, ...rest } = r;
  if (rest.preAuthToken) rest.preAuthToken = `[present, ${String(rest.preAuthToken).length} chars]`;
  return rest;
}

async function authenticateShape() {
  const basic = Buffer.from(`${process.env.RECHARGELY_API_KEY}:${process.env.RECHARGELY_API_SECRET}`).toString('base64');
  const base = (process.env.RECHARGELY_BASE_URL || 'https://rechargely.online/api/wallet/v1').replace(/\/$/, '');
  const t0 = Date.now();
  const res = await axios.post(`${base}/authenticate/api-key`,
    new URLSearchParams({ grant_type: 'client_credentials', scope: 'bill-payment:write' }).toString(), {
      headers: { 'X-Channel-Id': 'API', 'X-Portal-Id': 'AGENT_PORTAL',
        Authorization: `Basic ${basic}`, 'Content-Type': 'application/x-www-form-urlencoded' },
      timeout: 15000, validateStatus: () => true,
    });
  log('authenticate', {
    httpStatus: res.status, ms: Date.now() - t0,
    livemodeHeader: res.headers['x-rechargely-livemode'] ?? null,
    body: redact(res.data),
  });
  if (res.status !== 200) throw new Error(`authenticate failed: HTTP ${res.status}`);
}

function findProduct(products, words, fallbackId) {
  const hit = products.find((p) => words.every((w) => JSON.stringify(p).toLowerCase().includes(w)));
  return hit ? Number(hit.productId ?? hit.id) : fallbackId;
}

async function payCase(name, productId, billReference, amount, doAuth) {
  const requestId = crypto.randomUUID();
  const pre = await rl.preAuth({ requestId, productId, amount, billReference, customerMobile: '263771234567' });
  log(`${name}: pre-auth`, { requestId, httpStatus: pre.httpStatus, ms: pre.ms, livemode: pre.livemode,
    understood: understood(pre), body: redact(pre.raw) });
  if (!doAuth || pre.outcome !== rl.OUTCOME.OK) return;
  const auth = await rl.auth({ requestId, preAuthToken: pre.preAuthToken });
  log(`${name}: auth`, { requestId, httpStatus: auth.httpStatus, ms: auth.ms, livemode: auth.livemode,
    understood: understood(auth), body: auth.raw });
}

(async () => {
  try {
    await authenticateShape();

    const t0 = Date.now();
    const products = await rl.getProducts();
    log('products', { httpStatus: 200, ms: Date.now() - t0, count: products.length,
      understood: { outcome: 'OK', parsed: products.map(normalise) }, body: products });

    const econet = findProduct(products, ['econet', 'airtime', 'usd'], 9);
    const zesa = findProduct(products, ['electricity', 'usd'], 42);
    console.log(`\nUsing Econet airtime productId=${econet}, ZESA USD productId=${zesa}\n`);

    await payCase('invalid number (0000)', econet, '263771110000', 1, false);
    await payCase('biller down (0091)', econet, '263771110091', 1, false);
    await payCase('declined + refunded (0005)', econet, '263771110005', 1, true);
    await payCase('stays processing (0009)', econet, '263771110009', 1, true);
    await payCase('airtime success', econet, '263771112233', 1, true);
    await payCase('ZESA success (token 9999…)', zesa, '37194823001', 5, true);
    await payCase('ZESA invalid meter (0000)', zesa, '37194820000', 5, false);

    console.log(`\nDone. Saved ${OUT}`);
    console.log('Expected outcomes: INVALID, UNAVAILABLE, DECLINED, PROCESSING, OK, OK (with token), INVALID');
  } catch (e) {
    log('fatal', { error: e.message });
    console.error(`\nStopped: ${e.message}\nSaved what ran so far to ${OUT}`);
    process.exit(1);
  }
})();
