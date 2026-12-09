// src/modules/payments/routes.js
// Mounted at /webhook/ecocash. The JSON parser in app/api.js keeps the raw
// body on req.rawBody for the callback's HMAC check.

const express = require('express');
const { handleEcocashCallback } = require('./callback');

const router = express.Router();
router.post('/', handleEcocashCallback);

module.exports = router;
