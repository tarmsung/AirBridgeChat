// src/routes/whatsapp.js
// WhatsApp Cloud API webhook routes.

const express    = require('express');
const { verifyWebhook, handleIncomingMessage } = require('../controllers/whatsappController');

const router = express.Router();

// Meta sends a GET to verify the webhook during initial setup
router.get('/', verifyWebhook);

// All incoming WhatsApp events arrive via POST
router.post('/', handleIncomingMessage);

module.exports = router;
