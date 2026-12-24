// src/modules/messaging/routes.js
// Mounted at /webhook/whatsapp. Needs req.rawBody (set by the JSON parser
// in app/api.js) for signature checks.

const express = require('express');
const { verifyWebhook, createReceiveHandler } = require('./webhook');

function createWhatsappRouter(onMessage) {
  const router = express.Router();
  router.get('/', verifyWebhook);
  router.post('/', createReceiveHandler(onMessage));
  return router;
}

module.exports = { createWhatsappRouter };
