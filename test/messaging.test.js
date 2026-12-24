const test   = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const { stub, load } = require('./stub');

const seen = new Set();
stub('shared/redis', {
  set: async (key, _v, _ex, _ttl, nx) => {
    if (nx === 'NX' && seen.has(key)) return null;
    seen.add(key);
    return 'OK';
  },
});
stub('modules/messaging/client', { markRead: async () => {}, sendText: async () => true });

const { isValidSignature, extractMessages, createReceiveHandler } = load('modules/messaging/webhook');

const SECRET = 'app-secret';
process.env.WHATSAPP_APP_SECRET = SECRET;
const sign = (raw) => 'sha256=' + crypto.createHmac('sha256', SECRET).update(raw).digest('hex');

const payload = (messages) => ({
  object: 'whatsapp_business_account',
  entry: [{ changes: [{ field: 'messages', value: {
    contacts: [{ wa_id: '263771234567', profile: { name: 'Tari' } }],
    messages,
  } }] }],
});

function fakeRes() {
  return { code: null, sendStatus(c) { this.code = c; return this; } };
}

test('signature: valid passes; tampered, missing, malformed or no secret fail', () => {
  const raw = '{"a":1}';
  assert.ok(isValidSignature(raw, sign(raw), SECRET));
  assert.ok(!isValidSignature('{"a":2}', sign(raw), SECRET));
  assert.ok(!isValidSignature(raw, undefined, SECRET));
  assert.ok(!isValidSignature(raw, 'sha256=zz', SECRET));
  assert.ok(!isValidSignature(raw, sign(raw), ''));
});

test('extractMessages: text, button and list replies; skips media, receipts, other objects', () => {
  const msgs = extractMessages(payload([
    { id: 'w1', from: '263771234567', type: 'text', text: { body: 'hi' } },
    { id: 'w2', from: '263771234567', type: 'interactive', interactive: { type: 'button_reply', button_reply: { id: 'CONFIRM', title: 'Confirm' } } },
    { id: 'w3', from: '263771234567', type: 'interactive', interactive: { type: 'list_reply', list_reply: { id: 'ECONET' } } },
    { id: 'w4', from: '263771234567', type: 'image', image: { id: 'x' } },
  ]));
  assert.deepStrictEqual(msgs.map((m) => [m.id, m.text, m.name]), [
    ['w1', 'hi', 'Tari'], ['w2', 'CONFIRM', 'Tari'], ['w3', 'ECONET', 'Tari'],
  ]);
  assert.deepStrictEqual(extractMessages({ object: 'page' }), []);
  assert.deepStrictEqual(extractMessages({
    object: 'whatsapp_business_account',
    entry: [{ changes: [{ field: 'messages', value: { statuses: [{ id: 'w1', status: 'read' }] } }] }],
  }), []);
});

test('receive: bad signature → 401, nothing routed', async () => {
  const calls = [];
  const handler = createReceiveHandler(async (...a) => calls.push(a));
  const body = payload([{ id: 'w9', from: '263771234567', type: 'text', text: { body: 'hi' } }]);
  const res = fakeRes();
  await handler({ headers: { 'x-hub-signature-256': 'sha256=00' }, rawBody: JSON.stringify(body), body }, res);
  assert.strictEqual(res.code, 401);
  assert.strictEqual(calls.length, 0);
});

test('receive: valid signature routes once; Meta re-delivery is ignored', async () => {
  const calls = [];
  const handler = createReceiveHandler(async (...a) => calls.push(a));
  const body = payload([{ id: 'w10', from: '263771234567', type: 'text', text: { body: 'hi' } }]);
  const raw = JSON.stringify(body);
  for (let i = 0; i < 2; i++) {
    const res = fakeRes();
    await handler({ headers: { 'x-hub-signature-256': sign(raw) }, rawBody: raw, body }, res);
    assert.strictEqual(res.code, 200);
  }
  assert.deepStrictEqual(calls, [['263771234567', 'hi', 'Tari', { flow: null }]]);
});

test('verify handshake: echoes challenge only with the right token', () => {
  process.env.WHATSAPP_VERIFY_TOKEN = 'vt';
  const { verifyWebhook } = load('modules/messaging/webhook');
  const mk = () => ({
    c: null, body: null,
    status(c) { this.c = c; return this; },
    send(b) { this.body = b; return this; },
    sendStatus(c) { this.c = c; return this; },
  });
  let r = mk();
  verifyWebhook({ query: { 'hub.mode': 'subscribe', 'hub.verify_token': 'vt', 'hub.challenge': '42' } }, r);
  assert.deepStrictEqual([r.c, r.body], [200, '42']);
  r = mk();
  verifyWebhook({ query: { 'hub.mode': 'subscribe', 'hub.verify_token': 'nope', 'hub.challenge': '42' } }, r);
  assert.strictEqual(r.c, 403);
});

test('extractMessages: a finished Flow (nfm_reply) comes out with its parsed response', () => {
  const msgs = extractMessages(payload([{
    id: 'w11', from: '263771234567', type: 'interactive',
    interactive: { type: 'nfm_reply', nfm_reply: { name: 'flow', response_json: '{"flow_token":"t1","confirmed":"yes","order_id":"t1"}' } },
  }]));
  assert.strictEqual(msgs.length, 1);
  assert.deepStrictEqual(msgs[0].flow, { flow_token: 't1', confirmed: 'yes', order_id: 't1' });
});
