// src/modules/receipts/receipts.js
// Customer-facing messages about an order's outcome, per category.

const { referenceKind } = require('../catalogue/references');
const { billerTitle } = require('../catalogue/catalogue');

const { METHODS } = require('../payments/methods');

const usd = (v) => `$${Number(v).toFixed(2)}`;

/** "EcoCash 0771234567", "your InnBucks wallet", "your card"… */
function paidWith(order) {
  const m = METHODS.find((x) => x.id === (order.payment_method || 'ECOCASH')) || METHODS[0];
  if (m.kind === 'PUSH' || order.payer_number) return `${m.title}${order.payer_number ? ` 0${String(order.payer_number).slice(3)}` : ''}`;
  return m.id === 'CARD' ? 'the card you paid with' : `your ${m.title} wallet`;
}

function displayRef(order) {
  const r = order.bill_reference || '';
  return referenceKind(order.category) === 'PHONE' && r.startsWith('263') ? `0${r.slice(3)}` : r;
}

/** Group a ZESA token into blocks of 4 for readability. Several tokens (one per line) stay in order, each bold. */
const groupToken = (t) => String(t).split('\n')
  .map((x) => x.replace(/[\s-]+/g, '').replace(/(\d{4})(?=\d)/g, '$1 ')).join('*\n*');

/** Success receipt. `receipt` holds { reference, token, units } from the supplier. */
function success(order, receipt = {}) {
  const kind = referenceKind(order.category);
  const ref = receipt.reference ? `\n🔖 Ref: ${receipt.reference}` : '';
  const tail = `\n\nThank you for using AirBridge! Reply *hi* to buy again.`;

  if (kind === 'METER') {
    return `⚡ *Electricity token*\n\n` +
      `*${receipt.token ? groupToken(receipt.token) : 'Token sent by SMS'}*\n\n` +
      `Meter: ${displayRef(order)}${order.biller_customer_name ? ` (${order.biller_customer_name})` : ''}\n` +
      `Amount: ${usd(order.amount)}${receipt.units ? `\nUnits: ${receipt.units} kWh` : ''}${ref}\n\n` +
      `Reply *token* any time to see it again.${tail}`;
  }
  if (/AIRTIME/.test(order.category)) {
    return `✅ *Airtime sent!*\n\n📱 ${displayRef(order)} · ${billerTitle(order.biller)}\n💵 ${usd(order.amount)}${ref}${tail}`;
  }
  if (kind === 'PHONE') {
    return `✅ *Bundle sent!*\n\n📦 ${order.product_name}\n📱 ${displayRef(order)}${ref}${tail}`;
  }
  if (kind === 'SMARTCARD') {
    return `✅ *${billerTitle(order.biller)} paid!*\n\n📺 ${order.product_name}\nSmartcard: ${displayRef(order)}` +
      `${order.biller_customer_name ? ` (${order.biller_customer_name})` : ''}\n💵 ${usd(order.amount)}${ref}${tail}`;
  }
  // Prepaid water (City of Harare) returns a token like ZESA does
  const token = receipt.token ? `\n🔑 Token: *${groupToken(receipt.token)}*` : '';
  return `✅ *Payment made!*\n\n🏢 ${billerTitle(order.biller)} · ${order.product_name}\nAccount: ${displayRef(order)}` +
    `${order.biller_customer_name ? ` (${order.biller_customer_name})` : ''}\n💵 ${usd(order.amount)}${token}${ref}${tail}`;
}

const refundDue = (order) =>
  `❌ *We couldn't complete your order*\n\n${order.product_name} for ${displayRef(order)} was not delivered.\n\n` +
  `Your ${usd(order.total_charge)} will be refunded to ${paidWith(order)}. ` +
  `We'll message you when it's done.\n\nRef: ${order.merchant_ref}`;

const inProgress = (order) =>
  `⏳ Your payment for ${order.product_name} (${displayRef(order)}) is being processed by the biller.\n\n` +
  `We'll message you as soon as it's confirmed. Ref: ${order.merchant_ref}`;

const underReview = (order) =>
  `⏳ We're confirming your ${order.product_name} order for ${displayRef(order)} with the biller.\n\n` +
  `This can take a little while. We'll message you with the result. Ref: ${order.merchant_ref}`;

const refunded = (order) =>
  `💸 Your refund of ${usd(order.total_charge)} for order ${order.merchant_ref} has been sent to ${paidWith(order)}.` +
  `${order.refund_ref ? `\nRefund ref: ${order.refund_ref}` : ''}`;

module.exports = { paidWith, success, refundDue, inProgress, underReview, refunded, displayRef, groupToken };
