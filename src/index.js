// src/index.js
// AirBridge application entry point.
//
// Startup sequence:
//  1. Load environment variables from .env
//  2. Validate required env vars (fail fast)
//  3. Start Express HTTP server
//  4. Mount all routes
//  5. Start BullMQ dispatch worker
//  6. Start cron float monitor
//
// The BullMQ worker can also be run in a separate process for horizontal
// scaling:  node src/workers/dispatchWorker.js

require('dotenv').config();

// ─── Fail-fast env validation ─────────────────────────────────────────────────
const REQUIRED_ENV = [
  'DATABASE_URL',
  'REDIS_URL',
  // OPS_WHATSAPP_NUMBER is still needed so alerts know who to message
  'OPS_WHATSAPP_NUMBER',
  'ECOCASH_BASE_URL',
  'ECOCASH_CLIENT_ID',
  'ECOCASH_CLIENT_SECRET',
  'ECOCASH_MERCHANT_CODE',
  'ECOCASH_MERCHANT_PIN',
  'ECOCASH_MERCHANT_NUMBER',
  'ECOCASH_CALLBACK_URL',
  'ECOCASH_WEBHOOK_SECRET',
  'ADMIN_API_KEY',
  // Network recharge APIs
  'ECONET_RECHARGE_URL', 'ECONET_API_KEY', 'ECONET_MERCHANT_ID', 'ECONET_MERCHANT_PIN',
  'NETONE_RECHARGE_URL',  'NETONE_USERNAME', 'NETONE_PASSWORD', 'NETONE_DEALER_CODE',
  'TELECEL_RECHARGE_URL', 'TELECEL_API_TOKEN', 'TELECEL_PARTNER_CODE',
];

const missing = REQUIRED_ENV.filter((k) => !process.env[k]);
if (missing.length > 0) {
  console.error('[Startup] Missing required environment variables:', missing.join(', '));
  process.exit(1);
}

// ─── Express setup ────────────────────────────────────────────────────────────
const express = require('express');
const helmet  = require('helmet');
const cors    = require('cors');
const morgan  = require('morgan');

const app = express();

app.use(helmet());
app.use(cors());
// morgan logs every request — helps with debugging payment callbacks
app.use(morgan('combined'));

// Global JSON parser (EcoCash webhook route overrides this with raw parser)
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// ─── Routes ───────────────────────────────────────────────────────────────────
// NOTE: There is NO WhatsApp webhook route — Baileys uses a persistent
// WebSocket connection, not incoming HTTP webhooks.
const webhookRoutes  = require('./routes/webhook');
const adminRoutes    = require('./routes/admin');
const mockRoutes     = require('./routes/mock');

app.use('/webhook/ecocash',  webhookRoutes);
app.use('/admin',            adminRoutes);
app.use('/mock',             mockRoutes);

// Health-check endpoint — used by load balancers and uptime monitors
app.get('/health', (_req, res) => {
  res.json({ status: 'ok', service: 'AirBridge', ts: new Date().toISOString() });
});

// 404 handler
app.use((_req, res) => {
  res.status(404).json({ error: 'Not found' });
});

// Global error handler — prevents unhandled errors from crashing Express
app.use((err, _req, res, _next) => {
  console.error('[Express] Unhandled error:', err.message);
  res.status(500).json({ error: 'Internal server error' });
});

// ─── Start server ─────────────────────────────────────────────────────────────
const PORT = Number(process.env.PORT) || 3000;

app.listen(PORT, async () => {
  console.info(`[AirBridge] HTTP server listening on port ${PORT}`);

  // Start BullMQ dispatch worker in-process
  // For production, consider running this in a separate process/container
  require('./workers/dispatchWorker');
  console.info('[AirBridge] Dispatch worker started');

  // Start float monitoring cron jobs
  const { startFloatMonitor } = require('./cron/floatMonitor');
  startFloatMonitor();

  // Start Baileys WhatsApp client.
  // On first run this prints a QR code in the terminal to scan.
  // Subsequent starts use the saved session in auth_sessions/ automatically.
  const { startClient } = require('./bot/whatsappClient');
  startClient().catch((err) => {
    console.error('[AirBridge] WhatsApp client failed to start:', err.message);
    process.exit(1);
  });

  console.info('[AirBridge] 🚀 Ready');
});

// ─── Graceful shutdown ────────────────────────────────────────────────────────
process.on('SIGTERM', () => {
  console.info('[AirBridge] SIGTERM received — shutting down gracefully');
  // BullMQ worker will drain in-flight jobs before closing
  process.exit(0);
});

process.on('uncaughtException', (err) => {
  console.error('[AirBridge] Uncaught exception:', err.message, err.stack);
  process.exit(1);
});

process.on('unhandledRejection', (reason) => {
  console.error('[AirBridge] Unhandled promise rejection:', reason);
});

module.exports = app;
