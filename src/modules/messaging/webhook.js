// src/modules/messaging/webhook.js
// Inbound WhatsApp Cloud API webhook.
//
//   GET  /webhook/whatsapp  — one-time verification handshake from Meta
//   POST /webhook/whatsapp  — messages and delivery statuses
//
// Rules:
//  1. Every POST must carry a valid X-Hub-Signature-256 (HMAC-SHA256 of the
//     raw body with the Meta App Secret). Anything else is rejected with 401.
//  2. Reply 200 quickly; Meta retries slow or failed deliveries.
//  3. Meta can deliver the same message more than once, so each message id
//     is claimed in Redis before processing (dedupe for 24h).

const crypto = require('crypto');
const redis  = require('../../shared/redis');
const { markRead } = require('./client');

const DEDUPE_TTL_SECONDS = 24 * 60 * 60;

/**
 * Meta's verification handshake.
 */
function verifyWebhook(req, res) {
  const mode      = req.query['hub.mode'];
  const token     = req.query['hub.verify_token'];
  const challenge = req.query['hub.challenge'];

  if (mode === 'subscribe' && token && token === process.env.WHATSAPP_VERIFY_TOKEN) {
    console.info('[WA] Webhook verified by Meta');
    return res.status(200).send(challenge);
  }
  console.warn('[WA] Webhook verification failed');
  return res.sendStatus(403);
}

/**
 * Check X-Hub-Signature-256 against the raw request body.
 * @param {string} rawBody
 * @param {string} header - "sha256=<hex>"
 * @param {string} appSecret
 */
function isValidSignature(rawBody, header, appSecret) {
  if (!rawBody || !header || !appSecret || !header.startsWith('sha256=')) return false;
  const expected = crypto.createHmac('sha256', appSecret).update(rawBody).digest();
  const given    = Buffer.from(header.slice('sha256='.length), 'hex');
  return given.length === expected.length && crypto.timingSafeEqual(given, expected);
}

/**
 * Pull the user messages we care about out of a webhook payload.
 * Text, button replies and list replies all come out as { text }, so the
 * chat doesn't care how the user answered. A finished WhatsApp Flow
 * (nfm_reply) comes out as { text: '', flow: <parsed response_json> }.
 *
 * @param {object} body - Parsed webhook JSON
 * @returns {Array<{id, from, name, text, flow?}>}
 */
function extractMessages(body) {
  const out = [];
  if (body?.object !== 'whatsapp_business_account') return out;

  for (const entry of body.entry || []) {
    for (const change of entry.changes || []) {
      if (change.field !== 'messages') continue;
      const value = change.value || {};
      const names = Object.fromEntries(
        (value.contacts || []).map((c) => [c.wa_id, c.profile?.name || ''])
      );

      for (const m of value.messages || []) {
        if (m.type === 'interactive' && m.interactive?.type === 'nfm_reply') {
          let flow = null;
          try { flow = JSON.parse(m.interactive.nfm_reply?.response_json || 'null'); } catch { /* ignore */ }
          if (flow) out.push({ id: m.id, from: m.from, name: names[m.from] || '', text: '', flow });
          continue;
        }

        let text = '';
        if (m.type === 'text') text = m.text?.body || '';
        else if (m.type === 'interactive') {
          text = m.interactive?.button_reply?.id || m.interactive?.list_reply?.id || '';
        } else if (m.type === 'button') text = m.button?.payload || m.button?.text || '';

        if (!text.trim()) continue; // images, stickers, reactions, etc.
        out.push({ id: m.id, from: m.from, name: names[m.from] || '', text });
      }
    }
  }
  return out;
}

/**
 * Atomically claim a message id. Returns false if we've seen it before.
 */
async function claimMessage(id) {
  const ok = await redis.set(`wa:msg:${id}`, '1', 'EX', DEDUPE_TTL_SECONDS, 'NX');
  return ok === 'OK';
}

/**
 * Build the POST handler. `onMessage(phone, text, name, { flow })` is the chat
 * entry point; injected so this module doesn't depend on the chat.
 */
function createReceiveHandler(onMessage) {
  return async function receive(req, res) {
    const signature = req.headers['x-hub-signature-256'];
    if (!isValidSignature(req.rawBody, signature, process.env.WHATSAPP_APP_SECRET)) {
      console.warn('[WA] Rejected webhook with missing/invalid signature');
      return res.sendStatus(401);
    }

    res.sendStatus(200);

    for (const msg of extractMessages(req.body)) {
      try {
        if (!(await claimMessage(msg.id))) {
          console.info(`[WA] Duplicate delivery of ${msg.id} — skipped`);
          continue;
        }
        console.info(`[WA] ← ${msg.from}: ${msg.flow ? '[flow completed]' : /^[\d\s-]{4,12}$/.test(msg.text) ? '[number]' /* may be a payment code */ : `"${msg.text.substring(0, 80)}"`}`);
        markRead(msg.id);
        await onMessage(msg.from, msg.text, msg.name, { flow: msg.flow || null });
      } catch (err) {
        console.error(`[WA] Handling message ${msg.id} failed:`, err.message);
      }
    }
  };
}

module.exports = { verifyWebhook, isValidSignature, extractMessages, createReceiveHandler };
