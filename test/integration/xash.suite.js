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
  const st = { quotes: new Map(), sales: new Map(), posts: 0, balance: '1000.00', price: {}, products: PRODUCTS, expired: new Set(),
    cols: new Map(), colPosts: 0, confirms: 0 };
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
      // Payments: behaviour follows the cents of the amount
      if (url.pathname === '/collections' && req.method === 'POST') {
        st.colPosts++;
        const had = st.cols.get(body.reference);
        if (had) return had.key === req.headers['idempotency-key'] ? send(200, { data: had.col }) : fail(409, 'IDEMPOTENCY_CONFLICT');
        const cents = body.amount.slice(-2);
        if (cents === '09') return fail(409, 'LIMIT_EXCEEDED');
        if (cents === '03') return fail(503, 'UPSTREAM_UNAVAILABLE');
        if (cents === '08') return req.socket.destroy();                                             // never arrives
        const col = { id: `col_${st.cols.size + 1}`, reference: body.reference, method: body.method, phone: body.customer_phone, amount: body.amount,
          status: cents === '05' ? 'failed' : 'pending', failure_code: cents === '05' ? 'PROVIDER_REJECTED' : null, wrong: 0,
          next_action: { type: { ecocash: 'approve_on_phone', omari: 'submit_otp', innbucks: 'pay_code' }[body.method], ...(body.method === 'innbucks' ? { code: '314172853' } : {}) } };
        st.cols.set(body.reference, { key: req.headers['idempotency-key'], col });
        if (cents === '07') return req.socket.destroy();                                             // started, but we never hear
        return send(202, { data: col });
      }
      if (url.pathname === '/collections') {
        const all = [...st.cols.values()].map((x) => x.col);
        const ref = url.searchParams.get('reference');
        return send(200, { data: ref ? all.filter((c) => c.reference === ref).map((c) => ({ ...c, status: 'pending' })) /* the list lags */ : all.filter((c) => c.status === url.searchParams.get('status')), meta: { next_cursor: null } });
      }
      const confirming = /^\/collections\/(col_\d+)\/confirm$/.exec(url.pathname);
      if (confirming) {
        st.confirms++;
        const { col } = [...st.cols.values()].find((x) => x.col.id === confirming[1]);
        if (col.status !== 'pending') return fail(422, 'VALIDATION_FAILED');
        if (body.otp === '12345') { col.status = 'completed'; return send(200, { data: col }); }
        if (++col.wrong === 5) Object.assign(col, { status: 'failed', failure_code: 'OTP_ATTEMPTS_EXCEEDED' });
        return fail(422, 'OTP_INVALID');
      }
      const oneCol = /^\/collections\/(col_\d+)$/.exec(url.pathname);
      if (oneCol) return send(200, { data: [...st.cols.values()].find((x) => x.col.id === oneCol[1]).col });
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
        if (st.busy > 0) { st.busy--; res.setHeader('Retry-After', '1'); return fail(429, 'VELOCITY_LIMITED'); }
        if (end === '0402') return fail(402, 'INSUFFICIENT_BALANCE');
        if (end === '0008' && !q.dropped) { q.dropped = true; return req.socket.destroy(); }           // never arrived
        const status = end === '0009' ? 'pending' : end === '0005' ? 'failed' : 'completed';
        const token = q.product === 'zetdc.prepaid' && status === 'completed';
        const sale = { id: `tx_${st.sales.size + 1}`, reference: body.reference, status, product: q.product, face_value: q.face, total_debit: (Number(q.face) * 0.93).toFixed(2),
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
    XASH_WEBHOOK_SECRET: 'whsec_x', XASH_SALES_PER_MINUTE: '1000', ECOCASH_BASE_URL: `${fakes.base}/eco`, ECOCASH_API_KEY: 'eco', ECOCASH_CALLBACK_URL: 'http://x',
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

// ─── Customers paying through Xash ───
async function withXashPay(fn) {
  process.env.PAYMENT_PROVIDER = 'xash';
  try { return await fn(); } finally { process.env.PAYMENT_PROVIDER = 'ecocash'; }
}
const colOf = (ref) => xash.st.cols.get(ref).col;
async function payOrder(payMethod, amount, payer) {
  const from = customer();
  const r = await m.ordering.checkDetails({ waId: from, productId: ids['econet.airtime'], reference: '0771231234', amount, payMethod, payer: payer || from });
  assert.ok(r.ok, r.error);
  const ref = crypto.randomUUID();
  return { from, ref, r, placed: await m.ordering.placeOrder(r.draft, ref), go: () => m.worker.processJob({ data: { merchantRef: ref } }) };
}
async function xashEvent(server, event) {
  const raw = JSON.stringify({ event_id: crypto.randomUUID(), ...event }); const ts = String(Math.floor(Date.now() / 1000));
  const r = await fetch(`http://127.0.0.1:${server.address().port}/webhook/xash`, { method: 'POST', body: raw, headers: { 'Content-Type': 'application/json',
    'X-Xash-Timestamp': ts, 'X-Xash-Signature': crypto.createHmac('sha256', 'whsec_x').update(`${ts}.${raw}`).digest('hex') } });
  return r.status;
}

test('xash pay: three ways; EcoCash needs 077/078; O\'mari takes any mobile number', () => withXashPay(async () => {
  assert.deepStrictEqual(m.ordering.paymentMethods().map((x) => x.id), ['ECOCASH', 'INNBUCKS', 'OMARI']);
  const ask = (payMethod, payer) => m.ordering.checkDetails({ waId: customer(), productId: ids['econet.airtime'], reference: '0771231234', amount: 1, payMethod, payer });
  assert.strictEqual((await ask('ECOCASH', '0712345678')).field, 'payer');
  assert.match((await ask('ECOCASH', '0791234567')).error, /077 or 078/);
  assert.ok((await ask('OMARI', '0712345678')).ok);
  assert.strictEqual((await ask('OMARI', '')).field, 'payer');
  assert.ok((await ask('INNBUCKS', '')).ok);
  assert.strictEqual((await ask('CARD', '')).field, 'payMethod');
}));

test('xash pay: EcoCash → webhook → delivered, even with an empty wallet', () => withXashPay(async () => {
  const server = m.app.listen(0);
  const { balance } = await m.wallet.getAccount();
  try {
    await m.wallet.adjust({ amount: -Number(balance), reference: 'empty', note: 'test' });
    await m.wallet.evaluate();
    const o = await payOrder('ECOCASH', 2);
    assert.ok(o.placed.ok, o.placed.text); assert.match(o.placed.text, /Approve the payment/); assert.match(o.placed.text, /Test payment/);
    assert.strictEqual(colOf(o.ref).phone, o.from);
    assert.strictEqual(await xashEvent(server, { type: 'collection.completed', reference: o.ref }), 200);
    assert.strictEqual(await statusOf(o.ref), 'PENDING', 'the event alone proves nothing: Xash still says pending');
    colOf(o.ref).status = 'completed';
    await xashEvent(server, { type: 'collection.completed', reference: o.ref });
    assert.strictEqual(await statusOf(o.ref), 'PAID');
    await o.go();
    assert.strictEqual(await statusOf(o.ref), 'DISPATCHED');
    assert.strictEqual(Number((await m.wallet.getAccount()).balance), 0, 'paid in 2, bought 2');
  } finally {
    server.close();
    await m.wallet.adjust({ amount: Number(balance), reference: 'refill', note: 'test' }); await m.wallet.evaluate();
  }
}));

test('xash pay: O\'mari code sent in the chat; a wrong one can be tried again', () => withXashPay(async () => {
  const o = await payOrder('OMARI', 3, '0712345678');
  assert.strictEqual(o.placed.awaitOtp, true); assert.match(o.placed.text, /0712345678/);
  await require('../../src/modules/chat/session').setSession(o.from, { step: 'AWAITING_PAYMENT', merchantRef: o.ref, awaitOtp: true });
  await m.router.routeMessage(o.from, 'hi', 'T'); assert.match(last(o.from), /waiting for your O'mari code/);
  await m.router.routeMessage(o.from, '11111', 'T'); assert.match(last(o.from), /isn't right/);
  assert.strictEqual(await statusOf(o.ref), 'PENDING');
  await m.router.routeMessage(o.from, '123 45', 'T'); assert.match(last(o.from), /Payment received/);
  assert.strictEqual(await statusOf(o.ref), 'PAID');
}));

test('xash pay: five wrong O\'mari codes end the payment, nothing charged', () => withXashPay(async () => {
  const o = await payOrder('OMARI', 3);
  for (let i = 0; i < 4; i++) assert.match(await m.ordering.submitOtp(o.ref, '11111'), /isn't right/);
  assert.strictEqual(await m.ordering.submitOtp(o.ref, '11111'), null);
  assert.strictEqual(await statusOf(o.ref), 'FAILED'); assert.match(last(o.from), /nothing was charged/);
}));

test('xash pay: InnBucks shows the code to pay with', () => withXashPay(async () => {
  const o = await payOrder('INNBUCKS', 1); assert.match(o.placed.text, /314172853/); assert.strictEqual(o.placed.awaitOtp, false);
}));

test('xash pay: refused, over the limit or down → order closed, not charged', () => withXashPay(async () => {
  for (const [amount, says] of [[2.05, /not been charged/], [2.09, /another way to pay/], [2.03, /not been charged/]]) {
    const o = await payOrder('ECOCASH', amount);
    assert.strictEqual(o.placed.ok, false); assert.match(o.placed.text, says); assert.strictEqual(await statusOf(o.ref), 'FAILED');
  }
}));

test('xash pay: lost answers never charge twice, and never close an order that may be paid', () => withXashPay(async () => {
  const lost = await payOrder('ECOCASH', 2.07); // started, answer lost: the repeat returns the original
  assert.ok(lost.placed.ok); assert.match(lost.placed.text, /Approve the payment/);
  assert.strictEqual([...xash.st.cols.keys()].filter((k) => k === lost.ref).length, 1);
  const gone = await payOrder('ECOCASH', 2.08); // no answer at all
  assert.ok(gone.placed.ok); assert.match(gone.placed.text, /slow to answer/);
  assert.strictEqual(await statusOf(gone.ref), 'PENDING');
  assert.strictEqual(await m.payments.reconcilePayment(gone.ref, { expire: true }), 'EXPIRED');
}));

test('xash pay: money that arrives after the order was cancelled still buys it, once', () => withXashPay(async () => {
  const o = await payOrder('INNBUCKS', 4);
  assert.strictEqual(await m.payments.reconcilePayment(o.ref, { expire: true }), 'EXPIRED');
  assert.strictEqual(await m.jobs.findLatePayments(), 0);
  colOf(o.ref).status = 'completed';
  assert.strictEqual(await m.jobs.findLatePayments(), 1);
  assert.match(last(o.from), /arrived late/); assert.strictEqual(await statusOf(o.ref), 'PAID');
  await o.go(); assert.strictEqual(await statusOf(o.ref), 'DISPATCHED');
  assert.strictEqual(await m.jobs.findLatePayments(), 0);
}));

test('xash pay: reversed payment stops an unsent order; after delivery ops is told', () => withXashPay(async () => {
  const server = m.app.listen(0);
  try {
    const paid = async () => { const o = await payOrder('ECOCASH', 2); colOf(o.ref).status = 'completed';
      assert.strictEqual(await m.payments.reconcilePayment(o.ref), 'PAID'); return o; };
    const reverse = async (o) => { colOf(o.ref).status = 'reversed'; await xashEvent(server, { type: 'collection.reversed', reference: o.ref }); };
    const a = await paid(); await reverse(a);
    assert.strictEqual(await statusOf(a.ref), 'FAILED');
    const posts = xash.st.posts; await a.go(); assert.strictEqual(xash.st.posts, posts, 'nothing bought');
    const b = await paid(); await b.go(); await reverse(b);
    assert.strictEqual(await statusOf(b.ref), 'DISPATCHED'); assert.match(last('263770000001'), /PAYMENT REVERSED/); assert.match(last('263770000001'), /lost this money/);
  } finally { server.close(); }
}));

test('xash pay: failed sale after payment → refund due, and ops is told Xash can\'t refund', () => withXashPay(async () => {
  const from = customer();
  const r = await m.ordering.checkDetails({ waId: from, productId: ids['econet.airtime'], reference: '0771230005', amount: 1, payMethod: 'OMARI', payer: '0712345678' });
  const ref = crypto.randomUUID(); await m.ordering.placeOrder(r.draft, ref);
  colOf(ref).status = 'completed'; await m.payments.reconcilePayment(ref); await m.worker.processJob({ data: { merchantRef: ref } });
  assert.strictEqual(await statusOf(ref), 'REFUND_DUE');
  assert.match(last(from), /O'mari 0712345678/); assert.match(last('263770000001'), /Xash has no refunds/);
}));

test('pacing: a sale over the limit waits, is told once, and is sold once when its turn comes', async () => {
  const pacing = require('../../src/modules/fulfilment/pacing');
  await m.redis.del(pacing.KEY); process.env.XASH_SALES_PER_MINUTE = '2';
  try {
    const all = []; for (let i = 0; i < 3; i++) all.push(await buy('econet.airtime', '0771231234', 1));
    await all[0].go(); await all[1].go();
    const posts = xash.st.posts;
    await assert.rejects(all[2].go(), (e) => e instanceof pacing.NotYet && e.ms > 50_000 && e.ms <= 62_000);
    await assert.rejects(all[2].go(), pacing.NotYet);
    assert.strictEqual(xash.st.posts, posts, 'Xash was not asked');
    assert.strictEqual(await statusOf(all[2].ref), 'PAID');
    assert.strictEqual(fakes.state.sent.filter((s) => s.to === all[2].from && /very busy/.test(textOf(s))).length, 1);
    await m.redis.zadd(pacing.KEY, Date.now() - 63_000, all[0].ref);                                // a minute later
    await m.db.query("UPDATE transactions SET pre_auth_at = NOW() - INTERVAL '10 minutes' WHERE merchant_ref = $1", [all[2].ref]);
    const quotes = xash.st.quotes.size;
    await all[2].go();
    assert.strictEqual(await statusOf(all[2].ref), 'DISPATCHED');
    assert.strictEqual(xash.st.quotes.size, quotes + 1, 'the old price had expired: a new one was asked for');
  } finally { process.env.XASH_SALES_PER_MINUTE = '1000'; }
});

test('pacing: a rush through the real queue is all delivered, even when Xash says "too fast"', async () => {
  const worker = m.worker.startWorker();
  try {
    const orders = []; for (let i = 0; i < 12; i++) orders.push(await buy('econet.airtime', '0771231234', 1));
    xash.st.busy = 9; // more refusals than a job has attempts, spread over the rush
    const { balance } = await m.wallet.getAccount(); assert.ok(Number(balance) > 0);
    const end = Date.now() + 40_000; let states;
    do { await new Promise((r) => setTimeout(r, 200)); states = await Promise.all(orders.map((o) => statusOf(o.ref))); }
    while (states.some((s) => s !== 'DISPATCHED') && Date.now() < end);
    assert.deepStrictEqual([...new Set(states)], ['DISPATCHED']);
    for (const o of orders) {
      const { rows } = await m.db.query("SELECT COUNT(*)::int n FROM wallet_ledger WHERE reference = $1", [`debit:${o.ref}`]);
      assert.strictEqual(rows[0].n, 1);
    }
  } finally { xash.st.busy = 0; await worker.close(); }
});

test('alerts: normal text within 24 hours of the last message, the approved template after that', async () => {
  const { alertOps } = require('../../src/modules/alerts/ops');
  const ops = '263770000001';
  const lastRaw = () => fakes.state.sent.filter((s) => s.to === ops).at(-1);
  process.env.WHATSAPP_OPS_TEMPLATE = 'airbridge_account_alert';
  try {
    await alertOps({ subject: 'x', message: 'Refund due\n$5.00 to EcoCash' }); // has never messaged the bot
    const sent = JSON.stringify(lastRaw());
    assert.match(sent, /airbridge_account_alert/); assert.match(sent, /Refund due · \$5\.00/);
    await alertOps({ subject: 'x', message: 'y'.repeat(3000) });
    assert.ok(JSON.stringify(lastRaw()).length < 1200, 'long alerts are shortened to fit');
    await m.db.query("INSERT INTO customers (whatsapp_number, last_active_at) VALUES ($1, NOW())", [ops]);
    await alertOps({ subject: 'x', message: 'Inside the window' });
    assert.match(last(ops), /Inside the window/); assert.doesNotMatch(JSON.stringify(lastRaw()), /airbridge_account_alert/);
    await m.db.query("UPDATE customers SET last_active_at = NOW() - INTERVAL '25 hours' WHERE whatsapp_number = $1", [ops]);
    await alertOps({ subject: 'x', message: 'Outside again' });
    assert.match(JSON.stringify(lastRaw()), /airbridge_account_alert/);
  } finally { delete process.env.WHATSAPP_OPS_TEMPLATE; }
});

test('daily summary: profit is what customers paid minus what Xash charged, delivered orders only', async () => {
  const profit = require('../../src/modules/orders/profit');
  const start = await profit.lastDay();
  const a = await buy('econet.airtime', '0771231234', 10); await a.go();
  const slow = await buy('econet.airtime', '0771230009', 20); await slow.go();                     // not delivered yet
  const failed = await buy('econet.airtime', '0771230005', 5); await failed.go();
  let now = await profit.lastDay();
  assert.strictEqual(now.orders - start.orders, 1);
  assert.strictEqual(Number((now.sales - start.sales).toFixed(2)), 10);
  assert.strictEqual(Number((now.profit - start.profit).toFixed(2)), 0.7);
  Object.assign(xash.st.sales.get(slow.ref).sale, { status: 'completed' });
  await m.jobs.settleOpenSales();                                                                  // delivered later: cost comes from the check
  now = await profit.lastDay();
  assert.strictEqual(Number((now.profit - start.profit).toFixed(2)), 2.1);
  await m.jobs.dailySummary();
  assert.match(last('263770000001'), new RegExp(`profit \\$${now.profit.toFixed(2).replace('.', '\\.')}`));
  assert.match(last('263770000001'), /test mode/);
});

test('safety lock: Xash test payments never run with another supplier\'s live key', () => withXashPay(async () => {
  const { assertPaymentsMatchSupplier } = require('../../src/shared/config');
  assertPaymentsMatchSupplier();
  const key = process.env.RECHARGELY_API_KEY;
  try {
    process.env.SUPPLIER = 'rechargely'; process.env.RECHARGELY_API_KEY = 'rly_pk_live_x';
    assert.throws(assertPaymentsMatchSupplier, /without paying/);
  } finally { process.env.SUPPLIER = 'xash'; if (key === undefined) delete process.env.RECHARGELY_API_KEY; else process.env.RECHARGELY_API_KEY = key; }
}));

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
