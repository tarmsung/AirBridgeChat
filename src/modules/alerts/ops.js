// src/modules/alerts/ops.js
// Ops alerts only (customers are messaged through modules/messaging).
//
//  - Email always (if SMTP is configured).
//  - WhatsApp to OPS_WHATSAPP_NUMBER: normal text while that number has messaged
//    the bot in the last 24h (WhatsApp allows nothing else then); otherwise the
//    approved template named in WHATSAPP_OPS_TEMPLATE (one body parameter, {{1}};
//    see docs/whatsapp-alert-template.md). Without a template, late alerts are lost.
//  - Each alert key has a Redis cooldown so repeated triggers don't spam.

const nodemailer = require('nodemailer');
const redis      = require('../../shared/redis');
const db         = require('../../shared/db');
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

const TEMPLATE_PARAM_MAX = 750; // the whole message may be 1024 characters

/** Has this number messaged the bot recently enough for normal text? (With a margin.) */
async function inWindow(number) {
  try {
    const { rowCount } = await db.query(
      `SELECT 1 FROM customers WHERE whatsapp_number = $1 AND last_active_at > NOW() - INTERVAL '23 hours 30 minutes'`, [number]);
    return rowCount > 0;
  } catch (err) {
    console.error(`[Alert] 24-hour check failed: ${err.message}`);
    return false; // the template works either way
  }
}

async function sendOpsWhatsApp(message) {
  const to = process.env.OPS_WHATSAPP_NUMBER;
  if (!to) return;
  const template = process.env.WHATSAPP_OPS_TEMPLATE;
  const ok = template && !(await inWindow(to))
    ? await sendTemplate(to, template, [message.length > TEMPLATE_PARAM_MAX ? `${message.slice(0, TEMPLATE_PARAM_MAX - 1)}…` : message], process.env.WHATSAPP_OPS_TEMPLATE_LANG || 'en')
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
