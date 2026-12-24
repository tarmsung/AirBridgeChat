// src/modules/flows/endpoint.js
// POST /whatsapp/flows — the endpoint Meta calls while a customer uses the Flow.
// Uses req.rawBody (kept by the JSON parser in app/api.js) for the signature.
//
// HTTP codes Meta understands: 432 bad signature, 421 can't decrypt
// (Meta refetches the public key), 200 with an encrypted body otherwise.

const express = require('express');
const { isValidSignature } = require('../messaging/webhook');
const { loadPrivateKey, decryptRequest, encryptResponse, FlowDecryptError } = require('./crypto');
const screens = require('./screens');

const router = express.Router();

router.post('/', async (req, res) => {
  const started = Date.now();
  if (!isValidSignature(req.rawBody, req.get('X-Hub-Signature-256'), process.env.WHATSAPP_APP_SECRET)) {
    return res.status(432).send();
  }

  let decrypted, aesKey, iv;
  try {
    ({ decrypted, aesKey, iv } = decryptRequest(req.body, loadPrivateKey()));
  } catch (err) {
    console.error('[flows] decrypt failed:', err.message);
    return res.status(err instanceof FlowDecryptError ? 421 : 500).send();
  }

  let response;
  try {
    response = await screens.handle(decrypted);
  } catch (err) {
    console.error('[flows] handler error:', err.message);
    response = { screen: decrypted.screen || 'SERVICE', data: { error_message: 'Something went wrong. Please try again.' } };
  }

  const ms = Date.now() - started;
  if (ms > 1000) console.warn(`[flows] slow response ${ms}ms on ${decrypted.action}/${decrypted.data?.action_type}`);
  res.type('text/plain').send(encryptResponse(response, aesKey, iv));
});

module.exports = router;
