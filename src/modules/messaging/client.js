// src/modules/messaging/client.js
// Outbound messages through the official WhatsApp Cloud API (Meta Graph API).
//
//   POST https://graph.facebook.com/{version}/{phone-number-id}/messages
//   Authorization: Bearer {permanent system-user token}
//
// Free-form messages (text, buttons, lists) are only delivered inside the
// 24-hour customer-service window. Anything outside it needs a template.
//
// Every send function resolves to true/false and never throws, so a failed
// message can't break an order flow.

const axios = require('axios');

const GRAPH_URL = () => (process.env.WHATSAPP_GRAPH_URL || 'https://graph.facebook.com').replace(/\/$/, '');

// WhatsApp limits (characters / counts)
const LIMITS = {
  text: 4096, body: 1024, buttonTitle: 20, maxButtons: 3,
  listButton: 20, sectionTitle: 24, rowTitle: 24, rowDescription: 72, maxRows: 10,
  rowId: 200,
};

const clip = (s, n) => {
  const str = String(s ?? '');
  return str.length <= n ? str : `${str.slice(0, n - 1)}…`;
};

function messagesUrl() {
  const version = process.env.WHATSAPP_API_VERSION || 'v23.0';
  return `${GRAPH_URL()}/${version}/${process.env.WHATSAPP_PHONE_NUMBER_ID}/messages`;
}

/** Describe a Graph API error without leaking the token. 131047 = outside 24h window. */
function describeError(err) {
  const e = err.response?.data?.error;
  if (e) return `HTTP ${err.response.status} code=${e.code} ${e.message}`;
  return err.message;
}

async function post(body, to) {
  try {
    await axios.post(messagesUrl(), { messaging_product: 'whatsapp', ...body }, {
      headers: { Authorization: `Bearer ${process.env.WHATSAPP_ACCESS_TOKEN}` },
      timeout: 10_000,
    });
    return true;
  } catch (err) {
    console.error(`[WA] send to ${to || '-'} failed: ${describeError(err)}`);
    return false;
  }
}

/**
 * Build the API payload for one message object.
 * Message shapes (what chat handlers return):
 *   { type: 'text', text }
 *   { type: 'buttons', text, buttons: [{ id, title }] }            (max 3)
 *   { type: 'list', text, button, sections: [{ title, rows: [{ id, title, description }] }] } (max 10 rows)
 *   { type: 'raw_interactive', interactive }                         (e.g. a Flow message)
 *   { type: 'cta_url', text, button, url }                           (a message with one link button)
 *   A plain string is treated as text.
 */
function toPayload(to, msg) {
  const m = typeof msg === 'string' ? { type: 'text', text: msg } : msg;
  const base = { recipient_type: 'individual', to };

  if (m.type === 'raw_interactive') {
    return { ...base, type: 'interactive', interactive: m.interactive };
  }

  if (m.type === 'cta_url') {
    return { ...base, type: 'interactive', interactive: {
      type: 'cta_url',
      body: { text: clip(m.text, LIMITS.body) },
      action: { name: 'cta_url', parameters: { display_text: clip(m.button, 20), url: m.url } },
    } };
  }

  if (m.type === 'buttons') {
    return { ...base, type: 'interactive', interactive: {
      type: 'button',
      body: { text: clip(m.text, LIMITS.body) },
      action: { buttons: m.buttons.slice(0, LIMITS.maxButtons).map((b) => ({
        type: 'reply', reply: { id: clip(b.id, LIMITS.rowId), title: clip(b.title, LIMITS.buttonTitle) },
      })) },
    } };
  }

  if (m.type === 'list') {
    let remaining = LIMITS.maxRows;
    const sections = m.sections.map((s) => {
      const rows = s.rows.slice(0, Math.max(remaining, 0));
      remaining -= rows.length;
      return {
        ...(s.title ? { title: clip(s.title, LIMITS.sectionTitle) } : {}),
        rows: rows.map((r) => ({
          id: clip(r.id, LIMITS.rowId),
          title: clip(r.title, LIMITS.rowTitle),
          ...(r.description ? { description: clip(r.description, LIMITS.rowDescription) } : {}),
        })),
      };
    }).filter((s) => s.rows.length > 0);
    return { ...base, type: 'interactive', interactive: {
      type: 'list',
      body: { text: clip(m.text, LIMITS.body) },
      action: { button: clip(m.button || 'Choose', LIMITS.listButton), sections },
    } };
  }

  return { ...base, type: 'text', text: { body: clip(m.text, LIMITS.text), preview_url: false } };
}

/** Send any message object (text, buttons, list). */
async function send(to, msg) {
  if (!to) return false;
  return post(toPayload(to, msg), to);
}

/** Send plain text. */
async function sendText(to, text) {
  return send(to, { type: 'text', text });
}

/**
 * Send an approved template (works outside the 24h window).
 * Template body parameters may not contain newlines or tabs.
 * @param {string} to
 * @param {string} name      - Template name as approved in WhatsApp Manager
 * @param {string[]} params  - Values for {{1}}, {{2}}, …
 * @param {string} [lang]
 */
async function sendTemplate(to, name, params = [], lang = 'en') {
  if (!to) return false;
  return post({
    recipient_type: 'individual', to, type: 'template',
    template: {
      name, language: { code: lang },
      components: params.length ? [{
        type: 'body',
        parameters: params.map((p) => ({ type: 'text', text: String(p).replace(/[\n\t]+/g, ' · ').replace(/ {4,}/g, '   ') })),
      }] : [],
    },
  }, to);
}

/** Mark an incoming message as read (blue ticks). Best effort. */
async function markRead(messageId) {
  return post({ status: 'read', message_id: messageId });
}

module.exports = { send, sendText, sendTemplate, markRead, toPayload, LIMITS };
