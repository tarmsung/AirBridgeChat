// src/controllers/whatsappController.js
// Handles incoming WhatsApp Cloud API webhook events.
//
// Two endpoints are served:
//  GET  /webhook/whatsapp  — webhook verification (one-time setup by Meta)
//  POST /webhook/whatsapp  — incoming messages and delivery receipts
//
// Design:
//  - Only "text" message types are handled; media/stickers are ignored
//  - We ACK delivery receipts silently to keep Meta happy
//  - Messages are processed asynchronously so we can return 200 quickly
//  - Phone numbers from Meta are already in E.164 without + e.g. 2637XXXXXXXX

const { routeMessage } = require('../bot/messageRouter');
const { normalisePhone } = require('../utils/phoneUtils');

/**
 * Handle the one-time webhook verification challenge from Meta.
 * Meta sends GET with hub.mode, hub.challenge, hub.verify_token.
 */
function verifyWebhook(req, res) {
  const mode      = req.query['hub.mode'];
  const token     = req.query['hub.verify_token'];
  const challenge = req.query['hub.challenge'];

  if (mode === 'subscribe' && token === process.env.WHATSAPP_VERIFY_TOKEN) {
    console.info('[WhatsApp] Webhook verified');
    return res.status(200).send(challenge);
  }

  console.warn('[WhatsApp] Webhook verification failed');
  return res.sendStatus(403);
}

/**
 * Process an incoming WhatsApp message event.
 * Returns 200 immediately (Meta requires this within 20s or it retries).
 */
async function handleIncomingMessage(req, res) {
  // Rule: Respond 200 IMMEDIATELY before any processing
  res.sendStatus(200);

  try {
    const body = req.body;

    // Validate it's a WhatsApp business account message
    if (body?.object !== 'whatsapp_business_account') return;

    const entries = body.entry || [];
    for (const entry of entries) {
      const changes = entry.changes || [];
      for (const change of changes) {
        const value    = change.value || {};
        const messages = value.messages || [];

        for (const message of messages) {
          // Only handle text messages
          if (message.type !== 'text') {
            console.debug(`[WhatsApp] Ignoring non-text message type: ${message.type}`);
            continue;
          }

          const rawPhone   = message.from;
          const text       = message.text?.body || '';
          const phone      = normalisePhone(rawPhone) || rawPhone;
          const displayName = value.contacts?.[0]?.profile?.name || '';

          console.info(`[WhatsApp] Message from ${phone}: "${text.substring(0, 50)}"`);

          // Process asynchronously — we've already sent 200
          routeMessage(phone, text, displayName).catch((err) => {
            console.error(`[WhatsApp] routeMessage error for ${phone}:`, err.message);
          });
        }
      }
    }
  } catch (err) {
    console.error('[WhatsApp] Webhook processing error:', err.message);
  }
}

module.exports = { verifyWebhook, handleIncomingMessage };
