// src/bot/whatsappClient.js
// Baileys WhatsApp client — persistent WebSocket connection to WhatsApp Web.
//
// Design vs Meta Cloud API:
//  - No webhooks, no WHATSAPP_TOKEN — connects like a regular WhatsApp Web session.
//  - Auth state (keys, creds) is saved to ./auth_sessions/ so reconnects are
//    seamless after the first QR scan.
//  - On first run: a QR code is printed to the terminal — scan with the
//    WhatsApp account that will act as the bot number.
//  - Auto-reconnects on transient disconnects (network blips, server restarts).
//    A logged-out event (e.g. phone unlinked) prints instructions and exits.
//  - sendMessage() is exported and called by alertService and stepHandlers —
//    it is the single egress point for all outbound WhatsApp messages.
//
// Baileys JID format:
//  Individual: "2637XXXXXXXX@s.whatsapp.net"
//  Group:      "XXXXXXXXXXXXXXXXXX@g.us"   ← we ignore groups

const path    = require('path');
const pino    = require('pino');
const qrcode  = require('qrcode-terminal');

// AUTH_DIR stores the multi-file auth state (session keys, creds.json, etc.)
// Put this outside src/ so it survives code deployments.
const AUTH_DIR = path.resolve(process.cwd(), 'auth_sessions');

// Lazy-loaded socket reference — set once startClient() succeeds.
let sock = null;

// ─── Message sender ───────────────────────────────────────────────────────────

/**
 * Send a plain-text WhatsApp message to any number or JID.
 *
 * @param {string} to      - Phone number (2637XXXXXXXX) OR full JID
 * @param {string} message - Plain text body
 */
async function sendMessage(to, message) {
  if (!sock) {
    console.warn('[WA] sendMessage called before socket is ready — dropping message to', to);
    return;
  }

  // Accept both raw phone numbers and full JIDs
  const jid = to.includes('@') ? to : `${to}@s.whatsapp.net`;

  try {
    await sock.sendMessage(jid, { text: message });
  } catch (err) {
    console.error(`[WA] sendMessage failed to ${jid}:`, err.message);
  }
}

// ─── Client bootstrap ─────────────────────────────────────────────────────────

/**
 * Initialise (or reconnect) the Baileys WebSocket.
 * Recursive — calls itself on transient disconnects.
 */
async function startClient() {
  // Baileys is ESM-first; dynamic import keeps this file as CJS.
  const {
    default: makeWASocket,
    useMultiFileAuthState,
    DisconnectReason,
    fetchLatestBaileysVersion,
    isJidBroadcast,
    Browsers,
  } = await import('@whiskeysockets/baileys');

  // messageRouter is lazy-required here to avoid circular deps at module load time
  // (alertService → whatsappClient → messageRouter → alertService)
  const { routeMessage } = require('./messageRouter');

  // Restore or create a fresh auth state
  const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);

  // Fetch the latest WA Web version so the client doesn't get kicked for being outdated
  const { version } = await fetchLatestBaileysVersion();
  console.info(`[WA] Using WhatsApp Web version ${version.join('.')}`);

  // Use a silent pino logger in production to avoid flooding logs
  const logger = pino({ level: process.env.NODE_ENV === 'development' ? 'debug' : 'silent' });

  sock = makeWASocket({
    version,
    logger,
    auth:     state,
    // Identify as WhatsApp Web (Desktop) to reduce chance of rate-limiting
    browser:  Browsers.macOS('Desktop'),
    // Print read receipts and typing indicators are disabled to save bandwidth
    markOnlineOnConnect: false,
    generateHighQualityLinkPreview: false,
  });

  // ── Persist credential updates ─────────────────────────────────────────────
  sock.ev.on('creds.update', saveCreds);

  // ── Connection lifecycle ───────────────────────────────────────────────────
  sock.ev.on('connection.update', (update) => {
    const { connection, lastDisconnect, qr } = update;

    // First-time setup: print QR code for the operator to scan
    if (qr) {
      console.info('\n[WA] Scan this QR code with your WhatsApp:\n');
      qrcode.generate(qr, { small: true });
    }

    if (connection === 'open') {
      console.info('[WA] ✅ WhatsApp connection established');
    }

    if (connection === 'close') {
      const statusCode = lastDisconnect?.error?.output?.statusCode;
      const loggedOut  = statusCode === DisconnectReason.loggedOut;

      if (loggedOut) {
        // User unlinked the bot number from WhatsApp — cannot auto-recover
        console.error(
          '[WA] ❌ Logged out from WhatsApp. Delete auth_sessions/ and restart the server to re-link.'
        );
        // Do NOT reconnect — operator intervention needed
        process.exit(1);
      }

      console.warn(`[WA] Connection closed (code=${statusCode}) — reconnecting in 5s…`);
      setTimeout(() => startClient(), 5_000);
    }
  });

  // ── Incoming messages ──────────────────────────────────────────────────────
  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    // 'notify' = new messages; 'append' = history sync — skip history
    if (type !== 'notify') return;

    for (const msg of messages) {
      // Skip messages sent BY the bot itself
      if (msg.key.fromMe) continue;

      const jid = msg.key.remoteJid;
      if (!jid) continue;

      // Skip broadcast lists and group chats — bot is 1-to-1 only
      if (isJidBroadcast(jid) || jid.endsWith('@g.us')) continue;

      // Extract plain text from various message types
      const text =
        msg.message?.conversation ||
        msg.message?.extendedTextMessage?.text ||
        msg.message?.imageMessage?.caption ||
        msg.message?.buttonsResponseMessage?.selectedDisplayText ||
        '';

      if (!text.trim()) continue; // Ignore stickers, audio, etc.

      // Strip the JID suffix to get the raw phone number (2637XXXXXXXX)
      const phone      = jid.replace('@s.whatsapp.net', '');
      const displayName = msg.pushName || '';

      console.info(`[WA] Message from ${phone} (${displayName}): "${text.substring(0, 60)}"`);

      // Route to the bot state machine — errors are caught internally
      routeMessage(phone, text, displayName).catch((err) => {
        console.error(`[WA] routeMessage error for ${phone}:`, err.message);
      });
    }
  });
}

module.exports = { startClient, sendMessage };
