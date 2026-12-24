// src/modules/alerts/ops.js
// Ops alerts only (customers are messaged through modules/messaging).
//
//  - Email always (if SMTP is configured).
//  - WhatsApp to OPS_WHATSAPP_NUMBER: through the approved template named in
//    WHATSAPP_OPS_TEMPLATE (one body parameter, {{1}}) when set, so it arrives
//    at any time; otherwise free-form text, which only arrives if the ops
//    number messaged the bot in the last 24h.
//  - Each alert key has a Redis cooldown so repeated triggers don't spam.

const nodemailer = require('nodemailer');
const redis      = require('../../shared/redis');
const { sendText, sendTemplate } = require('../messaging/client');

let transporter;
function getTransporter() {
  if (!transporter) {
    transporter = nodemailer.createTransport({
      host:   process.env.SMTP_HOST,
      port:   Number(process.env.SMTP_PORT) || 587,
      secure: false,
      auth:   { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS },
    });
  }
  return transporter;
}

async function sendEmail(subject, text) {
  if (!process.env.OPS_EMAIL || !process.env.SMTP_HOST) return;
  try {
    await getTransporter().sendMail({
      from: `AirBridge Alerts <${process.env.SMTP_USER}>`, to: process.env.OPS_EMAIL, subject, text,
    });
  } catch (err) {
    console.error('[Alert] Email send failed:', err.message);
  }
}

async function sendOpsWhatsApp(message) {
  const to = process.env.OPS_WHATSAPP_NUMBER;
  if (!to) return;
  const template = process.env.WHATSAPP_OPS_TEMPLATE;
  const ok = template
    ? await sendTemplate(to, template, [message], process.env.WHATSAPP_OPS_TEMPLATE_LANG || 'en')
    : await sendText(to, message);
  if (!ok) console.warn('[Alert] Ops WhatsApp not delivered — email still sent');
}

/**
 * Send an ops alert unless one with the same key went out within `cooldownSeconds`.
 * @param {object} a
 * @param {string} a.subject
 * @param {string} a.message
 * @param {string} [a.key]              - cooldown key; omit to always send
 * @param {number} [a.cooldownSeconds]
 */
async function alertOps({ subject, message, key, cooldownSeconds = 300 }) {
  if (key) {
    const fresh = await redis.set(`alert:cooldown:${key}`, '1', 'EX', cooldownSeconds, 'NX');
    if (fresh !== 'OK') return false;
  }
  const text = `${message}\nTime: ${new Date().toISOString()}`;
  await Promise.all([sendOpsWhatsApp(text), sendEmail(`[AirBridge] ${subject}`, text)]);
  console.warn(`[Alert] ${subject}`);
  return true;
}

module.exports = { alertOps, sendOpsWhatsApp, sendEmail };
