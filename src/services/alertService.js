// src/services/alertService.js
// Ops alerting via WhatsApp (Baileys) and email.
//
// Design:
//  - Each alert type has a cooldown Redis key with a TTL so we don't
//    spam ops on repeated triggers within a short window.
//  - Cooldowns are per (level, network) to allow CRITICAL to fire even
//    if a WARNING was recently sent.
//  - WhatsApp messages are sent via the shared Baileys socket in whatsappClient.
//    We lazy-require it to avoid a circular dependency at module load time.
//  - Email alerts use nodemailer with SMTP settings from env vars.

const nodemailer = require('nodemailer');
const redis      = require('./redisClient');

// Cooldown durations per alert level
const COOLDOWN = {
  WARNING:  15 * 60, // 15 minutes
  CRITICAL:  5 * 60, //  5 minutes
};

/**
 * Redis key for alert cooldown.
 * @param {string} level   - 'WARNING' | 'CRITICAL'
 * @param {string} network
 */
function cooldownKey(level, network) {
  return `alert:cooldown:${level}:${network}`;
}

/**
 * Check whether we are inside a cooldown window for this alert.
 * @returns {Promise<boolean>}
 */
async function isOnCooldown(level, network) {
  const val = await redis.get(cooldownKey(level, network));
  return val !== null;
}

/**
 * Set the cooldown key so subsequent alerts are suppressed.
 */
async function setCooldown(level, network) {
  const ttl = COOLDOWN[level] ?? 300;
  await redis.set(cooldownKey(level, network), '1', 'EX', ttl);
}

// ─── WhatsApp ────────────────────────────────────────────────────────────────

/**
 * Send a WhatsApp text message via the Baileys socket.
 *
 * Lazy-requires whatsappClient to avoid a circular dependency:
 *   alertService → whatsappClient → messageRouter → alertService
 * By the time any alert function is called, the socket is already live.
 *
 * @param {string} to      - Destination number (2637XXXXXXXX)
 * @param {string} message - Plain text body
 */
async function sendWhatsAppMessage(to, message) {
  try {
    // Lazy require — safe because module is fully initialised before first alert
    const { sendMessage } = require('../bot/whatsappClient');
    await sendMessage(to, message);
  } catch (err) {
    console.error('[Alert] WhatsApp send failed:', err.message);
  }
}

// ─── Email ───────────────────────────────────────────────────────────────────

let transporter;

function getTransporter() {
  if (!transporter) {
    transporter = nodemailer.createTransport({
      host:   process.env.SMTP_HOST,
      port:   Number(process.env.SMTP_PORT) || 587,
      secure: false,
      auth: {
        user: process.env.SMTP_USER,
        pass: process.env.SMTP_PASS,
      },
    });
  }
  return transporter;
}

/**
 * Send an ops alert email.
 * @param {string} subject
 * @param {string} text
 */
async function sendEmail(subject, text) {
  const { OPS_EMAIL, SMTP_HOST } = process.env;
  if (!OPS_EMAIL || !SMTP_HOST) {
    console.warn('[Alert] SMTP not configured — skipping email');
    return;
  }

  try {
    await getTransporter().sendMail({
      from:    `AirBridge Alerts <${process.env.SMTP_USER}>`,
      to:      OPS_EMAIL,
      subject,
      text,
    });
  } catch (err) {
    console.error('[Alert] Email send failed:', err.message);
  }
}

// ─── Float Alerts ─────────────────────────────────────────────────────────────

/**
 * Send a float alert to ops via WhatsApp + email if not on cooldown.
 *
 * @param {string} network   - 'ECONET' | 'NETONE' | 'TELECEL'
 * @param {string} level     - 'WARNING' | 'CRITICAL'
 * @param {number} balance   - Current balance
 */
async function sendFloatAlert(network, level, balance) {
  if (await isOnCooldown(level, network)) {
    console.debug(`[Alert] Float ${level} for ${network} suppressed by cooldown`);
    return;
  }

  const emoji    = level === 'CRITICAL' ? '🚨' : '⚠️';
  const message  = `${emoji} AirBridge FLOAT ${level}\nNetwork: ${network}\nBalance: $${Number(balance).toFixed(2)}\nTime: ${new Date().toISOString()}`;

  await Promise.all([
    sendWhatsAppMessage(process.env.OPS_WHATSAPP_NUMBER, message),
    sendEmail(`[AirBridge] Float ${level} — ${network}`, message),
  ]);

  await setCooldown(level, network);
  console.warn(`[Alert] Float ${level} sent for ${network} balance=$${balance}`);
}

/**
 * Send a dispatch failure alert to ops.
 * @param {string} merchantRef
 * @param {string} network
 * @param {string} error
 */
async function sendDispatchFailureAlert(merchantRef, network, error) {
  const message = `🚨 AirBridge DISPATCH FAILED\nRef: ${merchantRef}\nNetwork: ${network}\nError: ${error}\nTime: ${new Date().toISOString()}`;

  await Promise.all([
    sendWhatsAppMessage(process.env.OPS_WHATSAPP_NUMBER, message),
    sendEmail(`[AirBridge] Dispatch Failed — ${merchantRef}`, message),
  ]);
}

/**
 * Send a daily float summary report to ops.
 * @param {Array<{network, current_balance, low_water_mark}>} balances
 */
async function sendDailySummary(balances) {
  const lines = balances.map((b) => {
    const bal = Number(b.current_balance).toFixed(2);
    const lwm = Number(b.low_water_mark).toFixed(2);
    return `  ${b.network}: $${bal} (low mark: $${lwm})`;
  });

  const message = `📊 AirBridge Daily Float Summary\n${lines.join('\n')}\nTime: ${new Date().toISOString()}`;

  await Promise.all([
    sendWhatsAppMessage(process.env.OPS_WHATSAPP_NUMBER, message),
    sendEmail('[AirBridge] Daily Float Summary', message),
  ]);
}

module.exports = {
  sendWhatsAppMessage,
  sendEmail,
  sendFloatAlert,
  sendDispatchFailureAlert,
  sendDailySummary,
};
