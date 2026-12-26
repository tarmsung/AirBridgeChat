// test/integration/e2e.suite.js
// End-to-end order tests: real Postgres + Redis, fake Rechargely/EcoCash/WhatsApp.
// Run with: npm run test:integration   (not part of npm test)
// Uses a separate database "airbridge_test" (dropped and re-created each run; your
// own database is never touched) and Redis >= 5 at TEST_REDIS_URL
// (default redis://localhost:6380/15; db 15 is flushed).
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const { Client } = require('pg');
const { startFakes, textOf } = require('./fakes');

// ── Environment, set before any src module loads (.env never overrides these) ──
const adminUrl = new URL(process.env.TEST_ADMIN_DATABASE_URL || readDotenv('DATABASE_URL'));
const testUrl = new URL(adminUrl); testUrl.pathname = '/airbridge_test';

function readDotenv(key) {
  const parsed = require('dotenv').parse(require('fs').readFileSync(require('path').resolve(__dirname, '../../.env')));
  return parsed[key];
}

const { privateKey: FLOW_KEY_PEM, publicKey: FLOW_PUB } = crypto.generateKeyPairSync('rsa', {
  modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' },
});

let fakes;
const env = (base) => ({
  NODE_ENV: 'test', DATABASE_URL: testUrl.toString(), REDIS_URL: process.env.TEST_REDIS_URL || 'redis://localhost:6380/15',
  WHATSAPP_PHONE_NUMBER_ID: 'PNID', WHATSAPP_ACCESS_TOKEN: 'wa-token', WHATSAPP_APP_SECRET: 'app-secret',
  WHATSAPP_VERIFY_TOKEN: 'verify', WHATSAPP_GRAPH_URL: `${base}/graph`,
  RECHARGELY_BASE_URL: `${base}/rly`, RECHARGELY_API_KEY: 'rly_pk_test_x', RECHARGELY_API_SECRET: 's',
  ECOCASH_BASE_URL: `${base}/eco`, ECOCASH_API_KEY: 'eco', ECOCASH_CALLBACK_URL: 'http://x', ECOCASH_WEBHOOK_SECRET: 'whs',
  ADMIN_API_KEY: 'admin-key', OPS_WHATSAPP_NUMBER: '263770000001', OPS_EMAIL: '', SMTP_HOST: '',
  WA_ORDER_FLOW_ID: '', FLOW_PRIVATE_KEY: FLOW_KEY_PEM, FLOW_PREAUTH_TIMEOUT_MS: '4000', RECHARGELY_TIMEOUT_MS: '1500',
  // Smile & Pay simulator is mounted; PAYMENT_PROVIDER stays ecocash until a test switches it
  SMILEPAY_MODE: 'simulate', SMILEPAY_API_KEY: 'sp-key', SMILEPAY_WEBHOOK_SECRET: 'sp-secret', PUBLIC_BASE_URL: 'http://pay.test',
});

let m; // src modules
before(async () => {
  fakes = await startFakes();
  Object.assign(process.env, env(fakes.base));

  const admin = new Client({ connectionString: adminUrl.toString() });
  await admin.connect();
  await admin.query('DROP DATABASE IF EXISTS airbridge_test');
  await admin.query('CREATE DATABASE airbridge_test');
  await admin.end();
  await require('../../src/db/migrate').migrate(testUrl.toString(), () => {});

  m = {
    db: require('../../src/shared/db'),
    redis: require('../../src/shared/redis'),
    catalogue: require('../../src/modules/catalogue/catalogue'),
    rechargely: require('../../src/modules/fulfilment/rechargely'),
    wallet: require('../../src/modules/wallet/wallet'),
    orders: require('../../src/modules/orders/orders'),
    ordering: require('../../src/modules/chat/ordering'),
    router: require('../../src/modules/chat/router'),
    payments: require('../../src/modules/payments-ecocash/payments'),
    worker: require('../../src/modules/fulfilment/worker'),
    review: require('../../src/modules/fulfilment/review'),
    refunds: require('../../src/modules/refunds/refunds'),
    jobs: require('../../src/app/scheduledJobs'),
    app: require('../../src/app/api'),
  };
  await m.redis.flushdb();
  const sync = await m.catalogue.sync(m.rechargely.getProducts);
  assert.strictEqual(sync.total, 5);
  await m.db.query('UPDATE products SET enabled = TRUE WHERE id IN (9, 12, 42, 41, 157)');
  await m.wallet.topUp({ amount: 100, reference: 'T1' });
});

after(async () => {
  await require('../../src/modules/fulfilment/queue').getQueue().close().catch(() => {});
  await m?.redis.flushdb();
  await m?.redis.quit();
  await m?.db.pool.end();
  await fakes?.close();
});

// ── helpers ──
let n = 100;
const newCustomer = () => `2637712${String(n++).padStart(5, '0')}`;
const lastTo = (to) => fakes.state.sent.filter((s) => s.to === to).map(textOf);
const say = (from, text) => m.router.routeMessage(from, text, 'Test');

async function place({ productId, reference, amount, from = newCustomer() }) {
  const r = await m.ordering.checkDetails({ waId: from, productId, reference, amount, ecocash: from });
  if (!r.ok) return { check: r, from };
  const ref = crypto.randomUUID();
  const placed = await m.ordering.placeOrder(r.draft, ref);
  assert.ok(placed.ok, placed.text);
  return { ref, from, draft: r.draft };
}

async function payAndFulfil(ref) {
  fakes.state.payments.get(ref).status = 'SUCCESS';
  assert.strictEqual(await m.payments.reconcilePayment(ref), 'PAID');
  return m.worker.processJob({ data: { merchantRef: ref } });
}

const statusOf = async (ref) => (await m.orders.getByRef(ref)).status;
const balance = async () => Number((await m.wallet.getAccount()).balance);

// ── tests ──

test('catalogue sync: products arrive switched off; ZWG products are never sold', async () => {
  const { rows } = await m.db.query('SELECT id, currency, fixed_price FROM products ORDER BY id');
  assert.strictEqual(rows.length, 5);
  assert.strictEqual(Number(rows.find((r) => r.id === 41).fixed_price), 9);
  assert.strictEqual(await m.catalogue.getSellable(157), null);
});

test('text menu: airtime order end to end → DISPATCHED, wallet debited once', async () => {
  const from = newCustomer();
  const before = await balance();
  await say(from, 'hi'); // Flows off → menu
  assert.match(lastTo(from).at(-1), /What would you like to buy/);
  await say(from, 'AIRTIME');
  assert.match(lastTo(from).at(-1), /choose a provider/);
  await say(from, 'ECONET');
  assert.match(lastTo(from).at(-1), /Send the \*mobile number\*/);
  await say(from, '0771230001');
  assert.match(lastTo(from).at(-1), /How much/);
  await say(from, '2');
  assert.match(lastTo(from).at(-1), /EcoCash number/);
  await say(from, from);
  const summary = lastTo(from).at(-1);
  assert.match(summary, /Account: T MOYO/);
  assert.match(summary, /Total: \$2\.00/);
  await say(from, 'PAY');
  assert.match(lastTo(from).at(-1), /Approve the payment/);

  const { rows } = await m.db.query(
    `SELECT t.merchant_ref FROM transactions t JOIN customers c ON c.id = t.customer_id WHERE c.whatsapp_number = $1`, [from]);
  const ref = rows[0].merchant_ref;
  assert.strictEqual(await statusOf(ref), 'PENDING');
  await say(from, 'hello');
  assert.match(lastTo(from).at(-1), /still waiting/);

  const r = await payAndFulfil(ref);
  assert.strictEqual(r.outcome, 'OK');
  assert.strictEqual(await statusOf(ref), 'DISPATCHED');
  assert.match(lastTo(from).at(-1), /0771230001/);
  assert.strictEqual(await balance(), before - 2);
  // same job again does nothing
  assert.deepStrictEqual(await m.worker.processJob({ data: { merchantRef: ref } }), { skipped: 'DISPATCHED' });
  const auths = fakes.state.calls.filter((c) => c.path.endsWith('/auth') && c.body.requestId === (rows[0].rechargely_request_id || c.body.requestId));
  assert.ok(auths.length >= 1);
});

test('menu: wrong-network number is caught before Rechargely', async () => {
  const from = newCustomer();
  await say(from, 'menu'); await say(from, 'AIRTIME'); await say(from, 'ECONET');
  await say(from, '0712345678'); // NetOne number on an Econet product
  assert.match(lastTo(from).at(-1), /NetOne/i);
});

test('pre-auth 0000 (invalid) → customer asked to fix it, nothing charged', async () => {
  const r = await place({ productId: 9, reference: '0771230000', amount: 1 });
  assert.strictEqual(r.check.ok, false);
  assert.strictEqual(r.check.field, 'reference');
});

test('pre-auth 0091 (network down) → product paused for a few minutes', async () => {
  const r = await place({ productId: 9, reference: '0771230091', amount: 1 });
  assert.strictEqual(r.check.field, 'product');
  assert.ok(await m.redis.get(m.ordering.SUPPLIER_DOWN_KEY));
  const again = await place({ productId: 9, reference: '0771230002', amount: 1 });
  assert.strictEqual(again.check.ok, false);
  await m.redis.del(m.ordering.SUPPLIER_DOWN_KEY);
});

test('auth 0005 (REFUNDED) → REFUND_DUE, ledger reversed, then marked refunded', async () => {
  const before = await balance();
  const { ref, from } = await place({ productId: 9, reference: '0771230005', amount: 3 });
  const r = await payAndFulfil(ref);
  assert.strictEqual(r.outcome, 'DECLINED');
  assert.strictEqual(await statusOf(ref), 'REFUND_DUE');
  assert.strictEqual(await balance(), before);
  assert.match(lastTo(from).at(-1), /refund/i);
  assert.ok((await m.refunds.listDue()).some((o) => o.merchant_ref === ref));
  await m.refunds.markRefunded(ref, { refundRef: 'ECO-RF-1' });
  assert.strictEqual(await statusOf(ref), 'REFUNDED');
});

test('auth 0009 (202 PROCESSING) → PROCESSING; review closes it as DISPATCHED', async () => {
  const { ref } = await place({ productId: 9, reference: '0771230009', amount: 1 });
  assert.strictEqual((await payAndFulfil(ref)).outcome, 'PROCESSING');
  assert.strictEqual(await statusOf(ref), 'PROCESSING');
  await m.review.resolveReview(ref, { outcome: 'DISPATCHED', fulfilmentRef: 'RLY-P', note: 'Seen in report' });
  assert.strictEqual(await statusOf(ref), 'DISPATCHED');
});

test('auth timeout (0007) → NEEDS_REVIEW, auth never re-sent', async () => {
  const { ref } = await place({ productId: 9, reference: '0771230007', amount: 1 });
  const authsBefore = fakes.state.calls.filter((c) => c.path.endsWith('/auth')).length;
  assert.strictEqual((await payAndFulfil(ref)).outcome, 'UNKNOWN');
  assert.strictEqual(await statusOf(ref), 'NEEDS_REVIEW');
  await m.worker.processJob({ data: { merchantRef: ref } });
  assert.strictEqual(fakes.state.calls.filter((c) => c.path.endsWith('/auth')).length, authsBefore + 1);
  await m.review.resolveReview(ref, { outcome: 'REFUND_DUE', note: 'Not in report' });
  assert.strictEqual(await statusOf(ref), 'REFUND_DUE');
});

test('ZESA: token in the receipt; "token" command resends it', async () => {
  const { ref, from } = await place({ productId: 42, reference: '37123456789', amount: 5 });
  assert.strictEqual((await payAndFulfil(ref)).outcome, 'OK');
  assert.match(lastTo(from).at(-1), /1234 5678 9012 3456 7890/);
  await say(from, 'token');
  assert.match(lastTo(from).at(-1), /1234 5678 9012 3456 7890/);
});

test('fixed-price bundle uses the catalogue price, not the typed amount', async () => {
  const { ref } = await place({ productId: 41, reference: '0771230011', amount: 1 });
  assert.strictEqual(Number((await m.orders.getByRef(ref)).amount), 9);
});

test('worker dies after FULFILLING → scheduler moves it to NEEDS_REVIEW, no second auth', async () => {
  const { ref } = await place({ productId: 9, reference: '0771230012', amount: 1 });
  fakes.state.payments.get(ref).status = 'SUCCESS';
  await m.payments.reconcilePayment(ref);
  await m.orders.transition(ref, 'PAID', 'FULFILLING', { by: 'test' }); // "crash" right before auth
  await m.db.query(`UPDATE transactions SET fulfilling_at = NOW() - INTERVAL '1 hour' WHERE merchant_ref = $1`, [ref]);
  assert.deepStrictEqual(await m.worker.processJob({ data: { merchantRef: ref } }), { skipped: 'FULFILLING' });
  assert.ok((await m.jobs.flagStaleFulfilling()) >= 1);
  assert.strictEqual(await statusOf(ref), 'NEEDS_REVIEW');
});

test('wallet can\'t cover a paid order → job retries, then REFUND_DUE on final failure', async () => {
  const { ref } = await place({ productId: 9, reference: '0771230013', amount: 4 });
  fakes.state.payments.get(ref).status = 'SUCCESS';
  await m.payments.reconcilePayment(ref);
  const bal = await balance();
  await m.wallet.adjust({ amount: -(bal - 1), reference: 'drain', note: 'test' });
  await assert.rejects(m.worker.processJob({ data: { merchantRef: ref } }), m.worker.RetryLater);
  await m.worker.onFailed({ data: { merchantRef: ref }, attemptsMade: 6, opts: { attempts: 6 } }, new Error('wallet'));
  assert.strictEqual(await statusOf(ref), 'REFUND_DUE');
  await m.wallet.adjust({ amount: bal - 1, reference: 'refill', note: 'test' });
  await m.wallet.evaluate();
});

test('unpaid order expires; failed payment fails', async () => {
  const a = await place({ productId: 9, reference: '0771230014', amount: 1 });
  const b = await place({ productId: 9, reference: '0771230015', amount: 1 });
  await m.db.query(`UPDATE transactions SET created_at = NOW() - INTERVAL '1 hour' WHERE merchant_ref = $1`, [a.ref]);
  fakes.state.payments.get(b.ref).status = 'FAILED';
  await m.db.query(`UPDATE transactions SET created_at = NOW() - INTERVAL '2 minutes' WHERE merchant_ref = $1`, [b.ref]);
  await m.jobs.reconcilePendingPayments();
  assert.strictEqual(await statusOf(a.ref), 'EXPIRED');
  assert.strictEqual(await statusOf(b.ref), 'FAILED');
});

test('amount above the new-customer cap is refused', async () => {
  const r = await place({ productId: 42, reference: '37123456780', amount: 80 });
  assert.strictEqual(r.check.field, 'amount');
});

// ── WhatsApp Flow ──

function encryptFlowRequest(payload) {
  const aesKey = crypto.randomBytes(16);
  const iv = crypto.randomBytes(16);
  const cipher = crypto.createCipheriv('aes-128-gcm', aesKey, iv);
  const enc = Buffer.concat([cipher.update(JSON.stringify(payload)), cipher.final(), cipher.getAuthTag()]);
  return {
    body: {
      encrypted_flow_data: enc.toString('base64'),
      encrypted_aes_key: crypto.publicEncrypt({ key: FLOW_PUB, padding: crypto.constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' }, aesKey).toString('base64'),
      initial_vector: iv.toString('base64'),
    },
    decrypt(b64) {
      const buf = Buffer.from(b64, 'base64');
      const d = crypto.createDecipheriv('aes-128-gcm', aesKey, Buffer.from(iv.map((x) => ~x & 0xff)));
      d.setAuthTag(buf.subarray(-16));
      return JSON.parse(Buffer.concat([d.update(buf.subarray(0, -16)), d.final()]).toString());
    },
  };
}

test('Flow: endpoint walks SERVICE → PRODUCT → DETAILS → CONFIRM; completion places the order', async () => {
  const server = m.app.listen(0);
  const url = `http://127.0.0.1:${server.address().port}/whatsapp/flows`;
  const call = async (payload, { badSig = false } = {}) => {
    const req = encryptFlowRequest(payload);
    const raw = JSON.stringify(req.body);
    const sig = `sha256=${crypto.createHmac('sha256', badSig ? 'nope' : 'app-secret').update(raw).digest('hex')}`;
    const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Hub-Signature-256': sig }, body: raw });
    return { status: res.status, data: res.status === 200 ? req.decrypt(await res.text()) : null };
  };

  try {
    const from = newCustomer();
    const token = crypto.randomUUID();
    await require('../../src/modules/flows/screens').openSession(token, from);
    const base = { version: '3.0', flow_token: token };

    assert.strictEqual((await call({ ...base, action: 'ping' }, { badSig: true })).status, 432);
    assert.deepStrictEqual((await call({ ...base, action: 'ping' })).data, { data: { status: 'active' } });

    let r = await call({ ...base, action: 'INIT' });
    assert.strictEqual(r.data.screen, 'SERVICE');
    assert.ok(r.data.data.categories.some((c) => c.id === 'AIRTIME'));

    r = await call({ ...base, action: 'data_exchange', screen: 'SERVICE', data: { action_type: 'category_selected', category: 'AIRTIME' } });
    assert.strictEqual(r.data.screen, 'PRODUCT');
    r = await call({ ...base, action: 'data_exchange', screen: 'PRODUCT', data: { action_type: 'biller_selected', biller: 'ECONET' } });
    assert.ok(r.data.data.has_products);
    r = await call({ ...base, action: 'data_exchange', screen: 'PRODUCT', data: { action_type: 'product_selected', biller: 'ECONET', product: '9' } });
    assert.strictEqual(r.data.screen, 'DETAILS');
    assert.strictEqual(r.data.data.needs_amount, true);

    r = await call({ ...base, action: 'data_exchange', screen: 'DETAILS', data: { action_type: 'details_entered', reference: '0771230000', amount: '2', ecocash: from } });
    assert.strictEqual(r.data.screen, 'DETAILS');
    assert.ok(r.data.data.error_message);

    r = await call({ ...base, action: 'data_exchange', screen: 'DETAILS', data: { action_type: 'details_entered', reference: '0771230020', amount: '2', ecocash: from } });
    assert.strictEqual(r.data.screen, 'CONFIRM');
    assert.strictEqual(r.data.data.order_id, token);
    assert.match(r.data.data.account_name, /T MOYO/);

    await m.router.routeMessage(from, '', 'Test', { flow: { flow_token: token, confirmed: 'yes', order_id: token } });
    assert.strictEqual(await statusOf(token), 'PENDING');
    assert.match(lastTo(from).at(-1), /Approve the payment/);
    // the same completion can't be used twice
    await m.router.routeMessage(from, '', 'Test', { flow: { flow_token: token, confirmed: 'yes', order_id: token } });
    assert.match(lastTo(from).at(-1), /expired/);

    assert.strictEqual((await payAndFulfil(token)).outcome, 'OK');
    assert.strictEqual(await statusOf(token), 'DISPATCHED');
  } finally {
    server.close();
  }
});

test('admin API: key required; dashboard and review list work', async () => {
  const server = m.app.listen(0);
  const base = `http://127.0.0.1:${server.address().port}/admin`;
  try {
    assert.strictEqual((await fetch(`${base}/dashboard`)).status, 401);
    const d = await (await fetch(`${base}/dashboard`, { headers: { 'X-Admin-Key': 'admin-key' } })).json();
    assert.strictEqual(d.supplierMode, 'test');
    assert.ok(d.byStatus.DISPATCHED >= 1);
    const rv = await (await fetch(`${base}/review`, { headers: { 'X-Admin-Key': 'admin-key' } })).json();
    assert.ok(Array.isArray(rv.orders));
  } finally {
    server.close();
  }
});

// ── Smile & Pay (simulated) ──────────────────────────────────────────────────

async function withSmilepay(fn) {
  const server = m.app.listen(0);
  const base = `http://127.0.0.1:${server.address().port}`;
  const saved = { ...process.env };
  Object.assign(process.env, { PAYMENT_PROVIDER: 'smilepay', SMILEPAY_BASE_URL: `${base}/sim/smilepay`,
    SMILEPAY_CALLBACK_URL: `${base}/webhook/smilepay` });
  try { return await fn(base); } finally {
    for (const k of ['PAYMENT_PROVIDER', 'SMILEPAY_BASE_URL', 'SMILEPAY_CALLBACK_URL']) {
      if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k];
    }
    server.close();
  }
}

/** Open the simulator page from the link the customer got, and press a button. */
async function pressOnPayPage(base, from, action, extra = {}) {
  const msg = fakes.state.sent.filter((x) => x.to === from).at(-1).body;
  const url = new URL(msg.interactive.action.parameters.url);
  const local = `${base}${url.pathname}${url.search}`;
  const pageHtml = await (await fetch(local)).text();
  const res = await fetch(local, { method: 'POST', body: new URLSearchParams({ action, ...extra }) });
  return { pageHtml, resultHtml: await res.text(), msg };
}

async function waitStatus(ref, want, ms = 4000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if ((await statusOf(ref)) === want) return want; await new Promise((r) => setTimeout(r, 100)); }
  return statusOf(ref);
}

test('smilepay: six ways to pay are offered; OneMoney needs a NetOne number', async () => {
  await withSmilepay(async () => {
    assert.deepStrictEqual(m.ordering.paymentMethods().map((x) => x.title),
      ['EcoCash', 'InnBucks', "O'mari", 'OneMoney', 'SmileCash', 'Visa / Mastercard']);
    const from = newCustomer();
    const bad = await m.ordering.checkDetails({ waId: from, productId: 9, reference: from, amount: 2, payMethod: 'ONEMONEY', payer: from });
    assert.strictEqual(bad.ok, false);
    assert.strictEqual(bad.field, 'payer');
    const ok = await m.ordering.checkDetails({ waId: from, productId: 9, reference: from, amount: 2, payMethod: 'ONEMONEY', payer: '0712345678' });
    assert.ok(ok.ok);
    assert.match(ok.summary.payLabel, /Pay \$\d+\.\d\d with OneMoney/);
    const card = await m.ordering.checkDetails({ waId: from, productId: 9, reference: from, amount: 2, payMethod: 'CARD' });
    assert.ok(card.ok, 'card needs no wallet number');
    assert.strictEqual(card.draft.payerNumber, null);
  });
  assert.strictEqual(m.ordering.paymentMethods().length, 1, 'back to EcoCash only');
});

test('Flow: nothing pre-selected for a new customer; the method last paid with after that', async () => {
  await withSmilepay(async () => {
    const screens = require('../../src/modules/flows/screens');
    const from = newCustomer();
    const details = async (data) => {
      const token = crypto.randomUUID();
      await screens.openSession(token, from);
      const ask = (screen, d) => screens.handle({ action: 'data_exchange', screen, data: d, flow_token: token });
      await ask('SERVICE', { action_type: 'category_selected', category: 'AIRTIME' });
      const shown = await ask('PRODUCT', { action_type: 'product_selected', biller: 'ECONET', product: '9' });
      return data ? ask('DETAILS', { action_type: 'details_entered', reference: '0771230020', amount: '2', payer: from, ...data }) : shown;
    };
    assert.strictEqual((await details()).data.pay_method_init, '');
    const blank = await details({ pay_method: '' });
    assert.strictEqual(blank.screen, 'DETAILS', 'a blank choice never becomes EcoCash');
    assert.match(blank.data.error_message, /how you want to pay/);

    const order = async (payMethod, payer) => {
      const r = await m.ordering.checkDetails({ waId: from, productId: 9, reference: from, amount: 1, payMethod, payer });
      const ref = crypto.randomUUID();
      assert.ok((await m.ordering.placeOrder(r.draft, ref)).ok);
      return ref;
    };
    await order('CARD'); // started but never paid: doesn't count
    assert.strictEqual((await details()).data.pay_method_init, '');
    await m.orders.transition(await order('ONEMONEY', '0712345678'), 'PENDING', 'PAID', { by: 'test' });
    const back = await details();
    assert.strictEqual(back.data.pay_method_init, 'ONEMONEY');
    assert.strictEqual(back.data.payer_init, '0712345678');
    await m.orders.transition(await order('INNBUCKS'), 'PENDING', 'PAID', { by: 'test' });
    const inn = await details();
    assert.strictEqual(inn.data.pay_method_init, 'INNBUCKS');
    assert.strictEqual(inn.data.payer_init, `0${from.slice(3)}`);
  });
});

test('smilepay: InnBucks code → paid on the simulator → notice → delivered', async () => {
  await withSmilepay(async (base) => {
    const from = newCustomer();
    const r = await m.ordering.checkDetails({ waId: from, productId: 9, reference: from, amount: 3, payMethod: 'INNBUCKS' });
    assert.ok(r.ok, r.error);
    const ref = crypto.randomUUID();
    const placed = await m.ordering.placeOrder(r.draft, ref);
    assert.ok(placed.ok, placed.text);
    for (const msg of placed.messages) await require('../../src/modules/messaging/client').send(from, msg);
    const order = await m.orders.getByRef(ref);
    assert.strictEqual(order.payment_method, 'INNBUCKS');
    assert.strictEqual(order.payment_provider, 'smilepay');
    assert.match(order.payment_ref, /^SIM-/);

    const { pageHtml, msg } = await pressOnPayPage(base, from, 'approve');
    assert.strictEqual(msg.interactive.type, 'cta_url');
    assert.match(msg.interactive.body.text, /InnBucks payment code/);
    assert.match(pageHtml, /InnBucks app/);
    assert.strictEqual(await waitStatus(ref, 'PAID'), 'PAID');
    assert.match(lastTo(from).at(-1), /Payment received/);
    assert.strictEqual((await m.worker.processJob({ data: { merchantRef: ref } })).outcome, 'OK');
    assert.strictEqual(await statusOf(ref), 'DISPATCHED');
  });
});

test('smilepay: EcoCash prompt needs a PIN; declined card fails with nothing charged', async () => {
  await withSmilepay(async (base) => {
    const from = newCustomer();
    const send = require('../../src/modules/messaging/client').send;

    const r1 = await m.ordering.checkDetails({ waId: from, productId: 9, reference: from, amount: 2, payMethod: 'ECOCASH', payer: from });
    const ref1 = crypto.randomUUID();
    const p1 = await m.ordering.placeOrder(r1.draft, ref1);
    for (const msg of p1.messages) await send(from, msg);
    const noPin = await pressOnPayPage(base, from, 'approve');
    assert.match(noPin.pageHtml, /EcoCash prompt/);
    assert.strictEqual(await statusOf(ref1), 'PENDING', 'no PIN, no payment');
    await pressOnPayPage(base, from, 'approve', { pin: '1234' });
    assert.strictEqual(await waitStatus(ref1, 'PAID'), 'PAID');

    const from2 = newCustomer();
    const r2 = await m.ordering.checkDetails({ waId: from2, productId: 9, reference: from2, amount: 2, payMethod: 'CARD' });
    const ref2 = crypto.randomUUID();
    const p2 = await m.ordering.placeOrder(r2.draft, ref2);
    for (const msg of p2.messages) await send(from2, msg);
    assert.match(p2.messages[0].button, /^Pay \$/);
    const { resultHtml } = await pressOnPayPage(base, from2, 'decline');
    assert.match(resultHtml, /Payment declined/);
    assert.strictEqual(await waitStatus(ref2, 'FAILED'), 'FAILED');
    assert.match(lastTo(from2).at(-1), /didn't go through/);
  });
});

test('smilepay: unsigned or wrongly signed notices are ignored', async () => {
  await withSmilepay(async (base) => {
    const from = newCustomer();
    const r = await m.ordering.checkDetails({ waId: from, productId: 9, reference: from, amount: 2, payMethod: 'SMILECASH' });
    const ref = crypto.randomUUID();
    await m.ordering.placeOrder(r.draft, ref);
    const body = JSON.stringify({ orderReference: ref, status: 'PAID' });
    for (const sig of [undefined, 'deadbeef']) {
      await fetch(`${base}/webhook/smilepay`, { method: 'POST', body,
        headers: { 'Content-Type': 'application/json', ...(sig ? { 'X-SmilePay-Signature': sig } : {}) } });
    }
    await new Promise((res) => setTimeout(res, 300));
    assert.strictEqual(await statusOf(ref), 'PENDING');
    // a forged link token can't approve it either
    assert.strictEqual((await fetch(`${base}/sim/smilepay/pay/${ref}?t=wrong`, { method: 'POST', body: new URLSearchParams({ action: 'approve' }) })).status, 404);
    // the scheduler's poll still expires it in time
    await m.db.query("UPDATE transactions SET created_at = NOW() - INTERVAL '1 hour' WHERE merchant_ref = $1", [ref]);
    await m.jobs.reconcilePendingPayments();
    assert.strictEqual(await statusOf(ref), 'EXPIRED');
  });
});
