const test   = require('node:test');
const assert = require('node:assert');
const axios  = require('axios');
const { load } = require('./stub');

test('sendText posts the Cloud API payload with the bearer token and never throws', async () => {
  process.env.WHATSAPP_PHONE_NUMBER_ID = '1234';
  process.env.WHATSAPP_ACCESS_TOKEN = 'tok';
  process.env.WHATSAPP_API_VERSION = 'v23.0';
  const calls = [];
  const orig = axios.post;
  const origErr = console.error;
  axios.post = async (url, body, opts) => { calls.push({ url, body, opts }); return { data: {} }; };
  try {
    const { sendText } = load('modules/messaging/client');
    assert.strictEqual(await sendText('263771234567', 'hello'), true);
    assert.strictEqual(calls[0].url, 'https://graph.facebook.com/v23.0/1234/messages');
    assert.deepStrictEqual(calls[0].body, {
      messaging_product: 'whatsapp', recipient_type: 'individual', to: '263771234567',
      type: 'text', text: { body: 'hello', preview_url: false },
    });
    assert.strictEqual(calls[0].opts.headers.Authorization, 'Bearer tok');

    // Outside the 24h window Meta returns 131047: reported as false, not thrown
    axios.post = async () => {
      const e = new Error('Request failed');
      e.response = { status: 400, data: { error: { code: 131047, message: 'Re-engagement message' } } };
      throw e;
    };
    console.error = () => {};
    assert.strictEqual(await sendText('263771234567', 'late'), false);
  } finally {
    axios.post = orig;
    console.error = origErr;
  }
});
