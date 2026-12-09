// src/modules/chat/router.js
// Entry point for every incoming WhatsApp message.
//
//   Flow completion (nfm_reply)  → place the order, send the EcoCash push
//   hi / hello / order / new chat → send the order Flow (or the menu if Flows are off)
//   menu                          → text/list menu (fallback)
//   token                         → resend the last ZESA token
//   cancel / stop / reset         → end the conversation
//   anything else                 → continue the menu, or "still waiting for payment"

const customers = require('../customers/customers');
const { send } = require('../messaging/client');
const { getSession, setSession, destroySession } = require('./session');
const menu = require('./menu');
const ordering = require('./ordering');
const receipts = require('../receipts/receipts');
const { sendOrderFlow, readFlowCompletion, flowsEnabled } = require('../flows/send');

const GREETINGS = new Set(['hi', 'hello', 'hey', 'start', 'order', 'buy', 'mhoro', 'makadii']);
const CANCEL = new Set(['cancel', 'stop', 'reset', 'quit']);

async function reply(phone, messages) {
  for (const m of messages) await send(phone, m);
}

async function startOrdering(phone) {
  if (flowsEnabled() && (await sendOrderFlow(phone))) return;
  const r = await menu.start(phone);
  await reply(phone, r.messages);
  if (r.session) await setSession(phone, r.session); else await destroySession(phone);
}

/**
 * @param {string} phone        - sender (2637…)
 * @param {string} text
 * @param {string} displayName
 * @param {{flow?: object}} [extra]
 */
async function routeMessage(phone, text, displayName, extra = {}) {
  const customer = await customers.upsert(phone, displayName);
  if (customer.is_blocked) return;

  // ── Finished Flow ──────────────────────────────────────────────────────────
  if (extra.flow) {
    const completion = await readFlowCompletion(phone, extra.flow);
    if (!completion) {
      await reply(phone, [{ type: 'text', text: 'That order form has expired. Reply *hi* for a new one.' }]);
      return;
    }
    const placed = await ordering.placeOrder(completion.draft, completion.merchantRef);
    await reply(phone, [{ type: 'text', text: placed.text }]);
    if (placed.ok) await setSession(phone, { step: 'AWAITING_PAYMENT', merchantRef: completion.merchantRef });
    return;
  }

  const t = String(text || '').trim();
  const lower = t.toLowerCase();

  if (CANCEL.has(lower)) {
    const s = await getSession(phone);
    await destroySession(phone);
    const note = s?.step === 'AWAITING_PAYMENT'
      ? 'If you already approved the EcoCash prompt, your order will still go through.\n\n' : '';
    await reply(phone, [{ type: 'text', text: `🔄 Cancelled.\n\n${note}Reply *hi* to start a new order.` }]);
    return;
  }

  if (lower === 'token') {
    const last = await customers.lastToken(customer.id);
    await reply(phone, [{ type: 'text', text: last
      ? `⚡ Your last token (${last.product_name}, meter ${last.bill_reference}):\n\n*${receipts.groupToken(last.receipt.token)}*`
      : "You don't have an electricity token with us yet." }]);
    return;
  }

  if (lower === 'menu') {
    const r = await menu.start(phone);
    await reply(phone, r.messages);
    if (r.session) await setSession(phone, r.session);
    return;
  }

  const session = await getSession(phone);

  if (!session || GREETINGS.has(lower)) {
    if (session?.step === 'AWAITING_PAYMENT') {
      await reply(phone, [{ type: 'text', text:
        `⏳ We're still waiting for your EcoCash approval (Ref: ${session.merchantRef}).\n\n` +
        'Check your phone for the prompt, or reply *cancel* to start over.' }]);
      return;
    }
    await destroySession(phone);
    await startOrdering(phone);
    return;
  }

  if (session.step === 'AWAITING_PAYMENT') {
    await reply(phone, [{ type: 'text', text:
      `⏳ Waiting for your EcoCash approval (Ref: ${session.merchantRef}). Reply *cancel* to start over.` }]);
    return;
  }

  try {
    const r = await menu.handle(phone, session, t);
    await reply(phone, r.messages);
    if (r.session) await setSession(phone, r.session); else await destroySession(phone);
  } catch (err) {
    console.error(`[Chat] ${session.step} failed for ${phone}: ${err.message}`);
    await reply(phone, [{ type: 'text', text: '⚠️ Something went wrong. Reply *hi* to start again.' }]);
    await destroySession(phone);
  }
}

module.exports = { routeMessage };
