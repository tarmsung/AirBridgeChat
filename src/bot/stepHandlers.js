// src/bot/stepHandlers.js
// One handler function per conversation state.

const { validateZimPhone } = require('../utils/phoneUtils');
const { generateMerchantRef } = require('../utils/idempotency');
const { isBlocked }          = require('../services/floatManager');
const { initiatePayment }    = require('../services/ecocashPaymentService');
const { registerMerchantRef } = require('../services/sessionManager');
const db = require('../db');

// ─── Fee logic ────────────────────────────────────────────────────────────────
const PLATFORM_FEE = {
  ECONET:  0.00,
  NETONE:  0.10,
  TELECEL: 0.10,
};

function calculateFee(network, airtimeAmount) {
  const fee  = PLATFORM_FEE[network] ?? 0.10;
  const total = parseFloat(airtimeAmount) + fee;
  return { platformFee: fee, totalCharge: parseFloat(total.toFixed(2)) };
}

// ─── GREETING ────────────────────────────────────────────────────────────────

async function handleGreeting(text, session, customerPhone) {
  const welcome =
    `👋 Welcome to *AirBridge*! 🇿🇼\n\n` +
    `Buy airtime for any Zimbabwean network instantly via EcoCash.\n\n` +
    `Enter your details in this format:\n` +
    `*EcoCash#Recipient#Amount*\n\n` +
    `Example:\n` +
    `_0779******#0715******#10.00_\n\n` +
    `Where:\n` +
    `- *0779******* : your EcoCash number (to be charged)\n` +
    `- *07159******* : recipient's number (gets the airtime)\n` +
    `- *10.00* — amount in USD ($0.50 – $50.00)\n\n` +
    `_(Type *cancel* to cancel session or *hi* to restart)_`;

  return {
    messages: [welcome],
    nextStep: 'AWAITING_DETAILS',
    sessionUpdate: {},
  };
}

// ─── AWAITING_DETAILS ─────────────────────────────────────────────────────────

async function handleAwaitingDetails(text, session, customerPhone) {
  // Expected format: EcoCash#Recipient#Amount
  const parts = text.split('#').map(p => p.trim());
  
  if (parts.length !== 3) {
    return {
      messages: [`❌ Invalid format. Please enter details as: *EcoCash#Recipient#Amount*\nExample: _0779123456#0715123456#10.00_`],
      nextStep: null,
      sessionUpdate: {},
    };
  }

  const [ecoCashRaw, recipientRaw, amountRaw] = parts;

  // Validate EcoCash (payer)
  const payerInfo = validateZimPhone(ecoCashRaw);
  if (!payerInfo.valid) {
    return {
      messages: [`❌ Invalid EcoCash number: ${payerInfo.error}\n\nPlease try again:`],
      nextStep: null,
      sessionUpdate: {},
    };
  }

  // Validate Recipient
  const recipientInfo = validateZimPhone(recipientRaw);
  if (!recipientInfo.valid) {
    return {
      messages: [`❌ Invalid recipient number: ${recipientInfo.error}\n\nPlease try again:`],
      nextStep: null,
      sessionUpdate: {},
    };
  }

  // Validate Amount
  const amount = parseFloat(amountRaw);
  if (isNaN(amount) || amount < 0.50 || amount > 50.00) {
    return {
      messages: [`❌ Invalid amount. Must be between $0.50 and $50.00.\n\nPlease try again:`],
      nextStep: null,
      sessionUpdate: {},
    };
  }

  const network = recipientInfo.network;
  const blocked = await isBlocked(network);
  if (blocked) {
    return {
      messages: [
        `⚠️ We're sorry, airtime recharge for ${network} is temporarily unavailable.\n\n` +
        `Reply *hi* to restart.`
      ],
      nextStep: 'GREETING',
      sessionUpdate: {},
    };
  }

  const { platformFee, totalCharge } = calculateFee(network, amount);
  const networkNames = { ECONET: 'Econet', NETONE: 'NetOne', TELECEL: 'Telecel' };

  const summary = 
    `📋 *Order Summary*\n\n` +
    `💳 EcoCash:   ${ecoCashRaw}\n` +
    `📱 Recipient: ${recipientRaw} · ${networkNames[network]}\n` +
    `💵 Amount:    $${amount.toFixed(2)}\n` +
    `💰 Charge:    $${totalCharge.toFixed(2)} USD\n\n` +
    `Reply *1* to confirm or *0* to cancel`;

  return {
    messages: [summary],
    nextStep: 'CONFIRM_ORDER',
    sessionUpdate: {
      payerNumber: payerInfo.normalised,
      recipientNumber: recipientInfo.normalised,
      destinationNetwork: network,
      airtimeAmount: amount.toFixed(2),
      platformFee: platformFee.toFixed(2),
      totalCharge: totalCharge.toFixed(2)
    },
  };
}

// ─── CONFIRM_ORDER ────────────────────────────────────────────────────────────

async function handleConfirmOrder(text, session, customerPhone) {
  const input = text.trim();

  if (input === '0') {
    return {
      messages: [`🚫 Order cancelled.\n\nReply *hi* to start a new order.`],
      nextStep: 'GREETING', // Reset back
      sessionUpdate: {},
    };
  }

  if (input !== '1') {
    return {
      messages: [`Please reply *1* to confirm or *0* to cancel.`],
      nextStep: null,
      sessionUpdate: {},
    };
  }

  const merchantRef = generateMerchantRef();

  const { rows: custRows } = await db.query(
    `SELECT id FROM customers WHERE whatsapp_number = $1`,
    [customerPhone]
  );
  const customerId = custRows[0]?.id;

  await db.query(
    `INSERT INTO transactions
       (customer_id, merchant_ref, recipient_number, destination_network,
        airtime_amount, platform_fee, total_charge, payer_number, status)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'PENDING')`,
    [
      customerId,
      merchantRef,
      session.recipientNumber,
      session.destinationNetwork,
      session.airtimeAmount,
      session.platformFee,
      session.totalCharge,
      session.payerNumber,
    ]
  );

  await registerMerchantRef(merchantRef, customerPhone);

  // Send request to EcoCash API
  try {
    await initiatePayment({
      merchantRef,
      customerPhone: session.payerNumber,
      amount:      session.totalCharge,
      description: `AirBridge airtime $${session.airtimeAmount} to ${session.recipientNumber}`,
    });
  } catch (err) {
    console.error('[Bot] EcoCash initiation failed:', err.message);
    return {
      messages: [
        `❌ Payment initiation failed. Please try again later.\n\nReply *hi* to restart.`
      ],
      nextStep: 'GREETING',
      sessionUpdate: {},
    };
  }

  return {
    messages: [
      `⏳ Processing...\n\n` +
      `A USSD prompt has been sent to ${session.payerNumber}.\n` +
      `Approve the $${session.totalCharge} payment on your phone.\n\n` +
      `🔖 Ref: ${merchantRef}\n` +
      `⏳ Expires in 10 minutes`
    ],
    nextStep: 'AWAITING_PAYMENT',
    sessionUpdate: { merchantRef },
  };
}

// ─── AWAITING_PAYMENT ─────────────────────────────────────────────────────────

async function handleAwaitingPayment(text, session, customerPhone) {
  const ref = session.merchantRef || '(unknown)';
  return {
    messages: [
      `⏳ We're waiting for your EcoCash payment approval.\n\n` +
      `🔖 Ref: ${ref}\n\n` +
      `Please check your phone for the USSD prompt. ` +
      `Reply *cancel* to cancel this order.`
    ],
    nextStep: null,
    sessionUpdate: {},
  };
}

module.exports = {
  handleGreeting,
  handleAwaitingDetails,
  handleConfirmOrder,
  handleAwaitingPayment,
};
