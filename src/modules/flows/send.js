// src/modules/flows/send.js
// Send the "Order now" Flow message, and read its completion (nfm_reply).

const crypto = require('crypto');
const { send } = require('../messaging/client');
const sessions = require('./sessions');
const { openSession } = require('./screens');

const flowsEnabled = () => !!process.env.WA_ORDER_FLOW_ID;

/**
 * Send the order Flow. flow_token becomes the order's merchant_ref.
 * @param {string} waId - customer's WhatsApp number (2637…)
 * @returns {Promise<boolean>}
 */
async function sendOrderFlow(waId) {
  const flowToken = crypto.randomUUID();
  await openSession(flowToken, waId);
  return send(waId, {
    type: 'raw_interactive',
    interactive: {
      type: 'flow',
      header: { type: 'text', text: 'AirBridge' },
      body: { text: 'ZESA tokens, bills, airtime and data, all in one chat.\n\nPrefer typing? Reply *menu*.' },
      footer: { text: 'Takes about a minute' },
      action: {
        name: 'flow',
        parameters: {
          flow_message_version: '3',
          flow_id: process.env.WA_ORDER_FLOW_ID,
          flow_token: flowToken,
          flow_cta: 'Order now',
          flow_action: 'data_exchange', // first screen comes from our endpoint (INIT)
          ...(process.env.WA_FLOW_MODE === 'draft' ? { mode: 'draft' } : {}),
        },
      },
    },
  });
}

/**
 * Turn a Flow completion into an order draft, once.
 * @param {string} waId          - who sent the nfm_reply
 * @param {object} responseJson  - parsed nfm_reply.response_json
 * @returns {Promise<{merchantRef, draft}|null>}
 */
async function readFlowCompletion(waId, responseJson) {
  const token = responseJson?.flow_token;
  if (!token || responseJson.confirmed !== 'yes' || responseJson.order_id !== token) return null;
  const session = await sessions.get(token);
  if (!session || session.waId !== waId || !session.draft) return null;
  const taken = await sessions.take(token); // one completion per Flow
  if (!taken) return null;
  return { merchantRef: token, draft: taken.draft };
}

module.exports = { sendOrderFlow, readFlowCompletion, flowsEnabled };
