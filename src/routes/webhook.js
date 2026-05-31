// src/routes/webhook.js
// EcoCash payment callback route.
//
// We need the raw request body for HMAC verification, so this route
// uses express.raw() middleware instead of express.json().
// The raw buffer is attached to req.rawBody for the controller.

const express    = require('express');
const { handleEcocashCallback } = require('../controllers/webhookController');

const router = express.Router();

// Capture raw body for HMAC verification before JSON parsing
router.use(
  express.raw({ type: 'application/json' }),
  (req, _res, next) => {
    // Store raw body string and parse JSON manually so the controller
    // can access both forms
    if (Buffer.isBuffer(req.body)) {
      req.rawBody = req.body.toString('utf8');
      try {
        req.body = JSON.parse(req.rawBody);
      } catch {
        req.body = {};
      }
    }
    next();
  }
);

router.post('/', handleEcocashCallback);

module.exports = router;
