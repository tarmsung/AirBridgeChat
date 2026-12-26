// test/integration/xash.suite.js
// Orders with SUPPLIER=xash: real Postgres + Redis, a stand-in Xash that keeps
// sales by reference like the real one. Uses its own database (airbridge_test_xash)
// and Redis db 14, so it can run at the same time as e2e.suite.js.
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const http = require('http');
const crypto = require('crypto');
const { Client } = require('pg');
const { startFakes, textOf } = require('./fakes');

const dotenv = require('dotenv').parse(require('fs').readFileSync(require('path').resolve(__dirname, '../../.env')));
const adminUrl = new URL(process.env.TEST_ADMIN_DATABASE_URL || dotenv.DATABASE_URL);
const testUrl = new URL(adminUrl); testUrl.pathname = '/airbridge_test_xash';

// Same shape as the real GET /products (sandbox, Dec 2026)
const X = (code, category, operator, kind, name, fields, extra = {}) => ({ code, name, category, operator, kind, price: null,
  min: null, max: null, face_value: null, face_currency: 'USD', required_fields: fields.map((f) => `recipient.${f}`), available: true, ...extra });
const PRODUCTS = [
  X('econet.airtime', 'airtime', 'Econet', 'range', 'Econet airtime', ['phone'], { min: '0.10', max: '100.00' }),
  X('zetdc.prepaid', 'electricity', 'ZETDC', 'range', 'ZESA prepaid electricity', ['meter'], { min: '5.00', max: '500.00' }),
  X('xashvend.bundle.45', 'data', 'Econet', 'fixed', 'Econet $0.50=WhatsApp 70Mb + 4 Voice', ['phone'], { face_value: '0.50', price: '0.47' }),
  X('xashvend.bundle.19', 'data', 'Econet', 'fixed', 'Econet Private WiFi 5GB', ['phone'], { face_value: '9.00', price: '8.37' }),
  X('dstv.bouquet.acsss20', 'bill', 'DStv', 'monthly', 'DStv Access Bouquet IS20 ($16)', ['account', 'months'], { face_value: '16.00' }),
  X('nyaradzo.policy', 'bill', 'Nyaradzo', 'quoted', 'Nyaradzo policy premium', ['account', 'months']),
  X('msu.fees', 'bill', 'MSU', 'range', 'Midlands State University fees', ['account', 'grade', 'payment_reason'], { min: '1.00', max: '500.00' }),
  X('dstv.compact', 'bill', 'DStv', 'fixed', 'DStv Compact (1 month)', ['account'], { face_value: '42.00' }),
];

/** Behaviour follows the last four digits of the number bought for. */
function startXash() {
  const st = { quotes: new Map(), sales: new Map(), posts: 0, balance: '1000.00', price: {}, products: PRODUCTS, expired: new Set() };
  const server = http.createServer((req, res) => {
    let raw = ''; req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const body = raw ? JSON.parse(raw) : {};
      const send = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
      const fail = (code, name) => send(code, { success: false, message: name, error: { code: name } });
      if (req.headers.authorization !== 'Bearer xash_test_x') return fail(401, 'KEY_INVALID');
      const url = new URL(req.url, 'http://x');
      if (url.pathname === '/products') return send(200, { data: st.products, meta: { next_cursor: null } });
      if (url.pathname === '/balances') return send(200, { data: { currency: 'USD', available: st.balance, reserved: '0.00' } });
      if (url.pathname === '/quotes') {
        const p = PRODUCTS.find((x) => x.code === body.product);
        const to = body.recipient.phone || body.recipient.meter || body.recipient.account;
        if (to.endsWith('0000')) return fail(422, 'RECIPIENT_INVALID');
        if (to.endsWith('0091')) return fail(503, 'UPSTREAM_UNAVAILABLE');
        if ((p.kind === 'range') !== (body.amount !== undefined)) return fail(422, 'VALIDATION_FAILED');
        const face = st.price[p.code] || body.amount || p.face_value || '7.50';
        const id = `qt_${crypto.randomUUID()}`;
        st.quotes.set(id, { to, face, product: p.code });
        return send(200, { data: { id, product: p.code, customer: body.recipient.phone ? null : { name: 'R NCUBE' }, face_value: face, fee: '0.00', total_debit: face } });
      }
      if (url.pathname === '/transactions' && req.method === 'POST') {
        st.posts++;
        const key = req.headers['idempotency-key'];
        const had = st.sales.get(body.reference);
        if (had) return had.key === key ? send(200, { data: had.sale }) : fail(409, 'IDEMPOTENCY_CONFLICT');
        const q = st.quotes.get(body.quote_id);
        if (!q) return fail(422, 'VALIDATION_FAILED');
        if (st.expired.has(body.quote_id)) return fail(409, 'QUOTE_EXPIRED');
        const end = q.to.slice(-4);
        if (end === '0402') return fail(402, 'INSUFFICIENT_BALANCE');
        if (end === '0008' && !q.dropped) { q.dropped = true; return req.socket.destroy(); }           // never arrived
        const status = end === '0009' ? 'pending' : end === '0005' ? 'failed' : 'completed';
        const token = q.product === 'zetdc.prepaid' && status === 'completed';
        const sale = { id: `tx_${st.sales.size + 1}`, reference: body.reference, status, product: q.product, face_value: q.face,
          fulfilment: !token || end === '0011' ? null
            : end === '0022' ? { token: '11112222333344445555', tokens: ['99998888777766665555', '11112222333344445555'], units: '26.0 kWh' }
              : { token: '1111 2222 3333 4444 5555', units: '26.0 kWh' },
          failure_code: status === 'failed' ? 'PROVIDER_REJECTED' : null };
        st.sales.set(body.reference, { key, sale });
        if (end === '0007') return req.socket.destroy();                                              // sold, but we never hear
        return send(status === 'pending' ? 202 : 201, { data: sale });
      }
      if (url.pathname === '/transactions') {
        const s = st.sales.get(url.searchParams.get('reference'));
        return send(200, { data: s ? [s.sale] : [], meta: { next_cursor: null } });
      }
      const one = [...st.sales.values()].find((s) => url.pathname === `/transactions/${s.sale.id}`);
      return one ? send(200, { data: one.sale }) : fail(404, 'NOT_FOUND');
    });
  });
  return new Promise((r) => server.listen(0, '127.0.0.1', () => r({ st, base: `http://127.0.0.1:${server.address().port}`, close: () => server.close() })));
}

let fakes; let xash; let m; let ids;
before(async () => {
  fakes = await startFakes(); xash = await startXash();
  Object.assign(process.env, {
    NODE_ENV: 'test', DATABASE_URL: testUrl.toString(), REDIS_URL: process.env.TEST_REDIS_URL_XASH || 'redis://localhost:6380/14',
    WHATSAPP_PHONE_NUMBER_ID: 'PNID', WHATSAPP_ACCESS_TOKEN: 'wa', WHATSAPP_APP_SECRET: 'app-secret', WHATSAPP_VERIFY_TOKEN: 'v',
    WHATSAPP_GRAPH_URL: `${fakes.base}/graph`, SUPPLIER: 'xash', XASH_API_KEY: 'xash_test_x', XASH_BASE_URL: xash.base,
    XASH_WEBHOOK_SECRET: 'whsec_x', ECOCASH_BASE_URL: `${fakes.base}/eco`, ECOCASH_API_KEY: 'eco', ECOCASH_CALLBACK_URL: 'http://x',
    ECOCASH_WEBHOOK_SECRET: 'whs', ADMIN_API_KEY: 'k', OPS_WHATSAPP_NUMBER: '263770000001', OPS_EMAIL: '', SMTP_HOST: '',
    WA_ORDER_FLOW_ID: '', SMILEPAY_MODE: '', PAYMENT_PROVIDER: 'ecocash', RECHARGELY_TIMEOUT_MS: '1500',
  });
  const admin = new Client({ connectionString: adminUrl.toString() });
  await admin.connect();
  await admin.query('DROP DATABASE IF EXISTS airbridge_test_xash');
  await admin.query('CREATE DATABASE airbridge_test_xash');
  await admin.end();
  await require('../../src/db/migrate').migrate(testUrl.toString(), () => {});
  m = {
    db: require('../../src/shared/db'), redis: require('../../src/shared/redis'), jobs: require('../../src/app/scheduledJobs'),
    wallet: require('../../src/modules/wallet/wallet'), orders: require('../../src/modules/orders/orders'),
    ordering: require('../../src/modules/chat/ordering'), payments: require('../../src/modules/payments/reconcile'),
    worker: require('../../src/modules/fulfilment/worker'), router: require('../../src/modules/chat/router'), app: require('../../src/app/api'),
  };
  await m.redis.flushdb();
  await m.jobs.syncCatalogue();
  await m.db.query('UPDATE products SET enabled = TRUE');
  await m.jobs.checkWallet();
  ids = Object.fromEntries((await m.db.query('SELECT code, id FROM products')).rows.map((r) => [r.code, r.id]));
});
after(async () => {
  await require('../../src/modules/fulfilment/queue').getQueue().close().catch(() => {});
  await m?.redis.flushdb(); await m?.redis.quit(); await m?.db.pool.end(); await fakes?.close(); xash?.close();
});

let n = 100;
const customer = () => `2637713${String(n++).padStart(5, '0')}`;
const last = (to) => fakes.state.sent.filter((s) => s.to === to).map(textOf).at(-1);
const statusOf = async (ref) => (await m.orders.getByRef(ref)).status;
const check = (code, reference, amount, from = customer()) => m.ordering.checkDetails({ waId: from, productId: ids[code], reference, amount, payer: from });

/** Order, pay and send to Xash. */
async function buy(code, reference, amount) {
  const from = customer();
  const r = await check(code, reference, amount, from);
  assert.ok(r.ok, r.error);
  const ref = crypto.randomUUID();
  assert.ok((await m.ordering.placeOrder(r.draft, ref)).ok);
  fakes.state.payments.get(ref).status = 'SUCCESS';
  assert.strictEqual(await m.payments.reconcilePayment(ref), 'PAID');
  return { ref, from, r, go: () => m.worker.processJob({ data: { merchantRef: ref } }) };
}

test('catalogue: grouped and named for customers; unsupported products hidden; ids stay put', async () => {
  const cats = (await m.ordering.categoriesMenu()).map((c) => c.title);
  assert.deepStrictEqual(cats, ['Airtime', 'Data bundles', 'DStv subscriptions', 'Funeral insurance', 'WhatsApp bundles', 'ZESA tokens']);
  assert.deepStrictEqual((await m.ordering.productsMenu('WHATSAPP', 'ECONET')).map((p) => [p.title, p.description]), [['WhatsApp 70Mb + 4 Voice', '$0.50']]);
  assert.strictEqual((await m.ordering.productsMenu('ENTERTAINMENT', 'DSTV'))[0].description.split(' · ')[0], '$16.00 for 1 month');
  await m.jobs.syncCatalogue();
  assert.strictEqual((await m.db.query(`SELECT id FROM products WHERE code = 'econet.airtime'`)).rows[0].id, ids['econet.airtime']);
  xash.st.products = [];
  await assert.rejects(m.jobs.syncCatalogue()); // a supplier fault must not empty the shop
  xash.st.products = PRODUCTS;
  assert.strictEqual((await m.ordering.categoriesMenu()).length, 6);
});

test('airtime starts at 20c', async () => {
  assert.strictEqual((await check('econet.airtime', '0771231234', 0.19)).field, 'amount');
  assert.ok((await check('econet.airtime', '0771231234', 0.2)).ok);
});

test('wallet follows the real Xash balance', async () => {
  assert.strictEqual(Number((await m.wallet.getAccount()).balance), 1000);
  xash.st.balance = '980.25'; await m.jobs.checkWallet();
  assert.strictEqual(Number((await m.wallet.getAccount()).balance), 980.25);
});

test('airtime → delivered; one purchase only', async () => {
  const posts = xash.st.posts;
  const o = await buy('econet.airtime', '0771231234', 2);
  assert.strictEqual((await o.go()).outcome, 'OK');
  assert.strictEqual(await statusOf(o.ref), 'DISPATCHED');
  await o.go();
  assert.strictEqual(xash.st.posts, posts + 1);
  assert.match(last(o.from), /Airtime sent/);
});

test('ZESA: name shown first, token and units in the receipt; several tokens all given in order', async () => {
  const o = await buy('zetdc.prepaid', '37123451234', 5);
  assert.match(o.r.summary.accountLine, /R NCUBE/);
  await o.go();
  assert.match(last(o.from), /1111 2222 3333 4444 5555/);
  assert.match(last(o.from), /26\.0 kWh/); assert.doesNotMatch(last(o.from), /kWh kWh/);
  const two = await buy('zetdc.prepaid', '37123450022', 5); await two.go();
  assert.match(last(two.from), /\*9999 8888 7777 6666 5555\*\n\*1111 2222 3333 4444 5555\*/);
});

test('ZESA completed without its token yet → waits, then sends it', async () => {
  const o = await buy('zetdc.prepaid', '37123450011', 5);
  assert.strictEqual((await o.go()).outcome, 'PROCESSING');
  await m.jobs.settleOpenSales();
  assert.strictEqual(await statusOf(o.ref), 'PROCESSING');
  xash.st.sales.get(o.ref).sale.fulfilment = { token: '5555 4444 3333 2222 1111', units: '26.0 kWh' };
  await m.jobs.settleOpenSales();
  assert.strictEqual(await statusOf(o.ref), 'DISPATCHED');
  assert.match(last(o.from), /5555 4444 3333 2222 1111/);
});

test('bad number → asked to fix it; one provider down does not stop the others', async () => {
  assert.strictEqual((await check('econet.airtime', '0771230000', 1)).field, 'reference');
  assert.strictEqual((await check('econet.airtime', '0771230091', 1)).field, 'product');
  assert.strictEqual(await m.redis.get(m.ordering.SUPPLIER_DOWN_KEY), null);
});

test('quoted premium: amount comes from Xash; monthly DStv uses the bouquet price', async () => {
  const q = await check('nyaradzo.policy', 'POL12345');
  assert.ok(q.ok, q.error);
  assert.strictEqual(q.draft.amount, 7.5); assert.match(q.summary.totalLine, /\$7\.50/);
  assert.strictEqual((await m.ordering.productView(ids['nyaradzo.policy'], false)).needsAmount, false);
  const o = await buy('nyaradzo.policy', 'POL12345'); assert.strictEqual((await o.go()).outcome, 'OK');
  const d = await buy('dstv.bouquet.acsss20', '1234567890'); assert.strictEqual((await d.go()).outcome, 'OK');
  assert.strictEqual(Number((await m.orders.getByRef(d.ref)).amount), 16);
});

test('price changed: refused before payment, refunded if it changes after', async () => {
  const o = await buy('xashvend.bundle.19', '0771231234');
  await m.db.query(`UPDATE transactions SET pre_auth_at = NOW() - INTERVAL '10 minutes' WHERE merchant_ref = $1`, [o.ref]);
  xash.st.price['xashvend.bundle.19'] = '11.00';
  try {
    assert.match((await check('xashvend.bundle.19', '0771231234')).error, /price/);
    await o.go();
    assert.strictEqual(await statusOf(o.ref), 'REFUND_DUE');
  } finally { delete xash.st.price['xashvend.bundle.19']; }
});

test('pending → delivered or refunded when Xash decides', async () => {
  for (const [final, want] of [['completed', 'DISPATCHED'], ['failed', 'REFUND_DUE']]) {
    const o = await buy('econet.airtime', '0771230009', 1);
    await o.go();
    assert.strictEqual(await statusOf(o.ref), 'PROCESSING');
    xash.st.sales.get(o.ref).sale.status = final;
    await m.jobs.settleOpenSales();
    assert.strictEqual(await statusOf(o.ref), want);
  }
});

test('failed and out-of-balance sales → refund due', async () => {
  for (const num of ['0771230005', '0771230402']) {
    const o = await buy('econet.airtime', num, 1); await o.go();
    assert.strictEqual(await statusOf(o.ref), 'REFUND_DUE');
  }
});

test('lost reply after the sale went through → found, never sold twice', async () => {
  const o = await buy('econet.airtime', '0771230007', 1);
  assert.strictEqual((await o.go()).outcome, 'PROCESSING');
  const posts = xash.st.posts;
  await m.jobs.settleOpenSales();
  assert.strictEqual(await statusOf(o.ref), 'DISPATCHED');
  assert.strictEqual(xash.st.posts, posts, 'only looked up, not sent again');
});

test('request never arrived → the same purchase is sent again; if the quote expired → refund', async () => {
  const a = await buy('econet.airtime', '0771230008', 1); await a.go();
  await m.jobs.settleOpenSales();
  assert.strictEqual(await statusOf(a.ref), 'DISPATCHED');
  const b = await buy('econet.airtime', '0771230008', 1); await b.go();
  xash.st.expired.add((await m.orders.getByRef(b.ref)).pre_auth_token);
  await m.jobs.settleOpenSales();
  assert.strictEqual(await statusOf(b.ref), 'REFUND_DUE');
});

test('worker dies mid-sale → settled by asking Xash', async () => {
  const o = await buy('econet.airtime', '0771231234', 1);
  await m.orders.transition(o.ref, 'PAID', 'FULFILLING', { by: 'test' });
  await m.jobs.settleOpenSales();
  assert.strictEqual(await statusOf(o.ref), 'FULFILLING', 'fresh: left to the worker');
  await m.db.query(`UPDATE transactions SET fulfilling_at = NOW() - INTERVAL '1 hour' WHERE merchant_ref = $1`, [o.ref]);
  await m.jobs.flagStaleFulfilling();
  assert.strictEqual(await statusOf(o.ref), 'FULFILLING', 'not sent to manual review');
  await m.jobs.settleOpenSales();
  assert.strictEqual(await statusOf(o.ref), 'DISPATCHED');
});

test('webhook: signature required; reversal after delivery → refund due, once', async () => {
  const o = await buy('econet.airtime', '0771231234', 1); await o.go();
  const server = m.app.listen(0);
  const post = async (secret, ts = Math.floor(Date.now() / 1000), id = 'evt_1') => {
    const raw = JSON.stringify({ event_id: id, type: 'transaction.reversed', reference: o.ref, status: 'reversed' });
    const r = await fetch(`http://127.0.0.1:${server.address().port}/webhook/xash`, { method: 'POST', body: raw, headers: {
      'Content-Type': 'application/json', 'X-Xash-Timestamp': String(ts),
      'X-Xash-Signature': crypto.createHmac('sha256', secret).update(`${ts}.${raw}`).digest('hex') } });
    return { status: r.status, body: await r.json() };
  };
  try {
    assert.strictEqual((await post('wrong')).status, 401);
    assert.strictEqual((await post('whsec_x', 1000)).status, 401);
    await post('whsec_x', undefined, 'evt_0'); // says reversed, but Xash's own record doesn't
    assert.strictEqual(await statusOf(o.ref), 'DISPATCHED');
    xash.st.sales.get(o.ref).sale.status = 'reversed';
    assert.strictEqual((await post('whsec_x')).status, 200);
    assert.strictEqual(await statusOf(o.ref), 'REFUND_DUE');
    assert.strictEqual((await post('whsec_x')).body.duplicate, true);
  } finally { server.close(); }
});

test('webhook: a repeat that arrives mid-work is not marked as handled', async () => {
  const redis = require('../../src/shared/redis');
  const server = m.app.listen(0);
  const post = () => {
    const raw = JSON.stringify({ event_id: 'evt_busy', type: 'webhook.test' }); const ts = String(Math.floor(Date.now() / 1000));
    return fetch(`http://127.0.0.1:${server.address().port}/webhook/xash`, { method: 'POST', body: raw, headers: { 'Content-Type': 'application/json',
      'X-Xash-Timestamp': ts, 'X-Xash-Signature': crypto.createHmac('sha256', 'whsec_x').update(`${ts}.${raw}`).digest('hex') } });
  };
  try {
    await redis.set('xash:event:evt_busy', 'busy', 'EX', 300);
    assert.strictEqual((await post()).status, 503, 'Xash will send it again');
    await redis.del('xash:event:evt_busy'); // the first attempt failed
    assert.deepStrictEqual(await (await post()).json(), { ok: true });
    assert.deepStrictEqual(await (await post()).json(), { ok: true, duplicate: true });
  } finally { server.close(); }
});

test('webhook: account warnings reach ops, once each', async () => {
  const server = m.app.listen(0);
  const ops = () => fakes.state.sent.filter((x) => x.to === '263770000001').map(textOf);
  const post = (event) => {
    const raw = JSON.stringify({ environment: 'live', ...event }); const ts = String(Math.floor(Date.now() / 1000));
    return fetch(`http://127.0.0.1:${server.address().port}/webhook/xash`, { method: 'POST', body: raw, headers: { 'Content-Type': 'application/json',
      'X-Xash-Timestamp': ts, 'X-Xash-Signature': crypto.createHmac('sha256', 'whsec_x').update(`${ts}.${raw}`).digest('hex') } });
  };
  try {
    const start = ops().length;
    xash.st.balance = '12.40';
    await post({ event_id: 'evt_low', type: 'balance.low' });
    await post({ event_id: 'evt_low', type: 'balance.low' });
    await post({ event_id: 'evt_limit', type: 'partner.limit_reached', reference: 'sales_daily_max' });
    await post({ event_id: 'evt_pause', type: 'partner.paused' });
    await post({ event_id: 'evt_ping', type: 'webhook.test' });
    const got = ops().slice(start);
    assert.strictEqual(got.length, 3);
    assert.match(got[0], /\$12\.40 left/); assert.match(got[1], /sell in a day/); assert.match(got[2], /PAUSED/);
  } finally { server.close(); }
});

test('safety lock: simulated payments never run with a live supplier key', () => {
  const { assertPaymentsMatchSupplier } = require('../../src/shared/config');
  const saved = { k: process.env.XASH_API_KEY, s: process.env.SMILEPAY_MODE };
  try {
    process.env.SMILEPAY_MODE = 'simulate'; assertPaymentsMatchSupplier();
    process.env.XASH_API_KEY = 'xash_live_x';
    assert.throws(assertPaymentsMatchSupplier, /without paying/);
    process.env.SMILEPAY_MODE = ''; assertPaymentsMatchSupplier();
  } finally { process.env.XASH_API_KEY = saved.k; process.env.SMILEPAY_MODE = saved.s; }
});
