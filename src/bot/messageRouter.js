// src/bot/messageRouter.js
// Central message router — dispatches incoming WhatsApp messages to the
// correct step handler based on the user's current session state.
//
// Design:
//  - Conversation state is stored in Redis as session:{phone}
//  - "cancel", "0", "menu", "stop" reset from any state (hard reset)
//  - Each step allows max 3 invalid inputs before the session is destroyed
//    to prevent infinite loops from confused users
//  - All Redis values are strings; we parse numbers where needed
//  - On first contact (no session) we bootstrap with GREETING

const {
  getSession,
  createSession,
  updateSession,
  destroySession,
  incrementRetry,
  resetRetry,
} = require('../services/sessionManager');

const {
  handleGreeting,
  handleAwaitingDetails,
  handleConfirmOrder,
  handleAwaitingPayment,
} = require('./stepHandlers');

const { sendWhatsAppMessage } = require('../services/alertService');
const db = require('../db');

// Words that hard-reset the conversation from any state
const RESET_WORDS = new Set(['cancel', '0', 'menu', 'stop', 'reset']);

// Map state names to handler functions
const STEP_HANDLERS = {
  GREETING:         handleGreeting,
  AWAITING_DETAILS: handleAwaitingDetails,
  CONFIRM_ORDER:    handleConfirmOrder,
  AWAITING_PAYMENT: handleAwaitingPayment,
};

const MAX_RETRIES = 3;

/**
 * Upsert the customer record in Postgres and return their ID.
 * Updates last_active_at on every message.
 *
 * @param {string} phone       - WhatsApp number (2637XXXXXXXX)
 * @param {string} displayName - Name from WhatsApp profile
 * @returns {Promise<string>}  - Customer UUID
 */
async function upsertCustomer(phone, displayName) {
  const { rows } = await db.query(
    `INSERT INTO customers (whatsapp_number, display_name)
     VALUES ($1, $2)
     ON CONFLICT (whatsapp_number) DO UPDATE
       SET display_name = EXCLUDED.display_name,
           last_active_at = NOW()
     RETURNING id, is_blocked`,
    [phone, displayName || null]
  );
  return rows[0];
}

/**
 * Main entry point called by the WhatsApp webhook handler for each
 * incoming text message.
 *
 * @param {string} phone       - Sender's WhatsApp number (normalised)
 * @param {string} text        - Message body
 * @param {string} displayName - WhatsApp profile name
 */
async function routeMessage(phone, text, displayName) {
  const trimmedText = (text || '').trim();

  // ── Customer upsert ────────────────────────────────────────────────────────
  const customer = await upsertCustomer(phone, displayName);

  // Blocked customers receive no response
  if (customer.is_blocked) {
    console.warn(`[Router] Blocked customer ${phone} — ignoring`);
    return;
  }

  // ── Hard reset ─────────────────────────────────────────────────────────────
  if (RESET_WORDS.has(trimmedText.toLowerCase())) {
    await destroySession(phone);
    await sendWhatsAppMessage(phone,
      `🔄 Session reset.\n\nReply *hi* or any message to start a new order.`
    );
    return;
  }

  // ── Session bootstrap ──────────────────────────────────────────────────────
  let session = await getSession(phone);

  if (!session) {
    // First message or expired session — create fresh session at GREETING
    await createSession(phone, {
      step:       'GREETING',
      customerId: customer.id,
      retryCount: '0',
    });
    session = { step: 'GREETING', customerId: customer.id, retryCount: '0' };
  }

  const currentStep = session.step || 'GREETING';

  // ── Dispatch to step handler ───────────────────────────────────────────────
  const handler = STEP_HANDLERS[currentStep];
  if (!handler) {
    console.error(`[Router] Unknown step "${currentStep}" for ${phone} — resetting`);
    await destroySession(phone);
    await sendWhatsAppMessage(phone,
      `Something went wrong. Please reply *hi* to start a new order.`
    );
    return;
  }

  let result;
  try {
    result = await handler(trimmedText, session, phone);
  } catch (err) {
    console.error(`[Router] Handler "${currentStep}" threw:`, err.message);
    await sendWhatsAppMessage(phone,
      `⚠️ Something went wrong. Please try again later.\n\nReply *cancel* to reset.`
    );
    return;
  }

  const { messages, nextStep, sessionUpdate } = result;

  // ── Send all reply messages ────────────────────────────────────────────────
  for (const msg of messages) {
    await sendWhatsAppMessage(phone, msg);
  }

  // ── Handle step advance vs retry ──────────────────────────────────────────
  if (nextStep === null) {
    // Invalid input — increment retry counter
    const retries = await incrementRetry(phone);

    if (retries >= MAX_RETRIES) {
      await destroySession(phone);
      await sendWhatsAppMessage(phone,
        `😕 Too many invalid inputs. Your session has been reset.\n\nReply *hi* to start over.`
      );
      return;
    }
  } else {
    // Valid step — advance and reset retry counter
    await resetRetry(phone);
    await updateSession(phone, {
      step: nextStep,
      ...sessionUpdate,
    });
  }
}

module.exports = { routeMessage };
