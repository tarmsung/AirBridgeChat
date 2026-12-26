// Runs AirBridge's Xash client against Xash's own sandbox numbers (about 40 s).
//   npm run xash:test        needs XASH_API_KEY=xash_test_... in .env
require('dotenv').config();
const crypto = require('crypto');
const xash = require('../src/modules/fulfilment/xash');
const pay = require('../src/modules/payments/xashCollections');
const { normaliseXash } = require('../src/modules/catalogue/xashProducts');

if (!xash.isTestKey()) { console.error('Stopping: XASH_API_KEY must be a TEST key (xash_test_...).'); process.exit(1); }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failures = 0;
const expect = (name, got, want) => { const ok = got === want; if (!ok) failures++; console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}: ${got}${ok ? '' : ` (expected ${want})`}`); };

(async () => {
  const products = await xash.getProducts();
  const byCode = Object.fromEntries(products.map((p) => [p.code, p]));
  const usable = products.map(normaliseXash).filter((p) => p.available);
  console.log(`Balance $${await xash.getBalance()} · ${products.length} products, ${usable.length} we can sell`);

  const quote = (code, to, amount) => xash.preAuth({ requestId: crypto.randomUUID(), product: byCode[code], amount, billReference: to });
  const buy = async (code, to, amount) => {
    const q = await quote(code, to, amount);
    const sale = { requestId: q.request.requestId, preAuthToken: q.preAuthToken, merchantRef: crypto.randomUUID() };
    return { q, sale, r: await xash.auth(sale) };
  };
  // Customer payments: 50c each, into the sandbox balance
  const startPay = async (method, phone) => {
    const orderRef = crypto.randomUUID();
    const { collection } = await pay.start({ orderRef, method, amount: 0.5, phone });
    return { order: { merchant_ref: orderRef, payment_ref: collection.id }, collection };
  };
  const statusOf = async (p) => (await pay.getStatus(p.order)).status;
  await Promise.all([
    (async () => { const p = await startPay('ECOCASH', '263000000001'); expect('EcoCash payment starts', p.collection.status, 'pending');
      expect('same payment again returns the original', (await pay.start({ orderRef: p.order.merchant_ref, method: 'ECOCASH', amount: 0.5, phone: '263000000001' })).collection.id, p.collection.id);
      await statusOf(p); await sleep(1500); const r = await pay.getStatus(p.order); expect('EcoCash payment', r.status, 'PAID'); expect('EcoCash amount', r.amount, 0.5);
      await sleep(3000); expect('listed as completed', (await pay.completedSince(new Date(Date.now() - 86400e3).toISOString().slice(0, 10))).includes(p.order.merchant_ref), true); })(),
    (async () => { const p = await startPay('INNBUCKS', '263000000001'); expect('InnBucks gives a code', /^\d+$/.test(p.collection.next_action?.code), true); })(),
    (async () => { const p = await startPay('OMARI', '263000000001'); expect("O'mari wrong code", await pay.confirm(p.order, '11111'), 'WRONG');
      expect("O'mari right code", await pay.confirm(p.order, '12345'), 'SENT'); expect("O'mari payment", await statusOf(p), 'PAID');
      expect("O'mari code sent twice", await pay.confirm(p.order, '12345'), 'SENT'); })(),
    (async () => { const p = await startPay('ECOCASH', '263000000003'); await sleep(33000); expect('declined payment', await statusOf(p), 'FAILED'); })(),
    (async () => { const e = await startPay('ECOCASH', '263712345678').catch((x) => x); expect('EcoCash refuses a NetOne number', e.code, 'VALIDATION_FAILED'); })(),
    (async () => expect('airtime', (await buy('econet.airtime', '263000000001', 1)).r.outcome, 'OK'))(),
    (async () => expect('bundle', (await buy('xashvend.bundle.42', '263000000001', 0.3)).r.outcome, 'OK'))(),
    (async () => { const z = await buy('zetdc.prepaid', '00000000001', 5);
      expect('ZESA name', z.q.customerName, 'SANDBOX CUSTOMER'); expect('ZESA token', z.r.token, '0000 1111 2222 3333 4444'); expect('ZESA units', z.r.units, '26.0');
      expect('same purchase again returns the original', (await xash.auth(z.sale)).reference, z.r.reference);
      expect('found by our reference', (await xash.check(z.sale)).reference, z.r.reference); })(),
    (async () => expect('wrong meter', (await quote('zetdc.prepaid', '00000000009', 5)).outcome, 'INVALID'))(),
    (async () => expect('provider down', (await quote('econet.airtime', '263000000005', 1)).outcome, 'UNAVAILABLE'))(),
    (async () => expect('DStv month', (await buy('dstv.bouquet.acsss20', '1234567890', 16)).r.outcome, 'OK'))(),
    (async () => { const p = await buy('nyaradzo.policy', 'TEST-OK', null); expect('Nyaradzo premium', p.q.amount, 5); expect('Nyaradzo sale', p.r.outcome, 'OK'); })(),
    (async () => { const p = await buy('econet.airtime', '263000000002', 1); expect('slow sale at first', p.r.outcome, 'PROCESSING');
      await sleep(33000); expect('slow sale later', (await xash.check({ ...p.sale, saleId: p.r.reference })).outcome, 'OK'); })(),
    (async () => { const p = await buy('econet.airtime', '263000000003', 1); expect('failing sale at first', p.r.outcome, 'PROCESSING');
      await sleep(33000); expect('failing sale later', (await xash.check({ ...p.sale, saleId: p.r.reference })).outcome, 'DECLINED'); })(),
  ]);
  console.log(failures ? `\n${failures} check(s) failed` : '\nAll checks passed');
  process.exit(failures ? 1 : 0);
})().catch((e) => { console.error(e.message); process.exit(1); });
