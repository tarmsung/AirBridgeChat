// src/bot/whatsappClient.js
// Baileys WhatsApp client — persistent WebSocket connection to WhatsApp Web.
//
// First run:  prints a QR code in the terminal — scan with WhatsApp.
// After that: auth is saved to auth_sessions/ and reconnects automatically.
// Logout:     logs a warning and stops — does NOT crash the server.

const path   = require('path');
const pino   = require('pino');
const qrcode = require('qrcode-terminal');

const AUTH_DIR = path.resolve(process.cwd(), 'auth_sessions');

let sock         = null;
let isConnected  = false;

// ─── Send a message ───────────────────────────────────────────────────────────

async function sendMessage(to, message) {
  if (!sock || !isConnected) {
    console.warn('[WA] Not connected — dropping message to', to);
    return;
  }
  const jid = to.includes('@') ? to : `${to}@s.whatsapp.net`;
  try {
    await sock.sendMessage(jid, { text: message });
  } catch (err) {
    console.error(`[WA] sendMessage failed to ${jid}:`, err.message);
  }
}

// ─── Start / reconnect ────────────────────────────────────────────────────────

async function startClient() {
  const {
    default: makeWASocket,
    useMultiFileAuthState,
    DisconnectReason,
    fetchLatestBaileysVersion,
    isJidBroadcast,
    Browsers,
  } = await import('@whiskeysockets/baileys');

  const { routeMessage } = require('./messageRouter');

  const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
  const { version }          = await fetchLatestBaileysVersion();

  console.info(`[WA] Connecting (WhatsApp Web v${version.join('.')})`);

  sock = makeWASocket({
    version,
    auth:    state,
    logger:  pino({ level: 'silent' }),
    browser: Browsers.macOS('Desktop'),
    markOnlineOnConnect:            false,
    generateHighQualityLinkPreview: false,
  });

  sock.ev.on('creds.update', saveCreds);

  sock.ev.on('connection.update', ({ connection, lastDisconnect, qr }) => {
    if (qr) {
      console.info('\n[WA] Scan this QR code with WhatsApp to link the bot:\n');
      qrcode.generate(qr, { small: true });
    }

    if (connection === 'open') {
      isConnected = true;
      console.info('[WA] ✅ Connected');
    }

    if (connection === 'close') {
      isConnected = false;
      const code      = lastDisconnect?.error?.output?.statusCode;
      const loggedOut = code === DisconnectReason.loggedOut;

      if (loggedOut) {
        console.warn('[WA] ⚠️  Logged out. Delete auth_sessions/ and restart to re-link.');
        // Stop here — don't reconnect, don't crash the server
        return;
      }

      console.warn(`[WA] Disconnected (code=${code}) — reconnecting in 5s…`);
      setTimeout(() => startClient(), 5_000);
    }
  });

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (type !== 'notify') return;

    for (const msg of messages) {
      if (msg.key.fromMe) continue;

      const jid = msg.key.remoteJid;
      if (!jid) continue;
      if (isJidBroadcast(jid) || jid.endsWith('@g.us')) continue;

      const text =
        msg.message?.conversation ||
        msg.message?.extendedTextMessage?.text ||
        msg.message?.imageMessage?.caption ||
        '';

      if (!text.trim()) continue;

      const phone       = jid.replace('@s.whatsapp.net', '');
      const displayName = msg.pushName || '';

      console.info(`[WA] ← ${phone}: "${text.substring(0, 80)}"`);

      routeMessage(phone, text, displayName).catch((err) => {
        console.error(`[WA] routeMessage error for ${phone}:`, err.message);
      });
    }
  });
}

module.exports = { startClient, sendMessage };
