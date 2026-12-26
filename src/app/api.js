// src/app/api.js
// Process 1 — HTTP only.
//
//   GET/POST /webhook/whatsapp  WhatsApp Cloud API webhook (messages in, Flow completions)
//   POST     /whatsapp/flows    WhatsApp Flow data endpoint (encrypted)
//   POST     /webhook/ecocash   EcoCash payment callbacks
//   POST     /webhook/smilepay  ZB Smile & Pay payment notices
//   POST     /webhook/xash      Xash sale updates
//   *        /sim/smilepay/*    Smile & Pay simulator (only when SMILEPAY_MODE=simulate)
//   *        /admin/*           Admin API (X-Admin-Key)
//   GET      /health            Liveness
//
// Fulfilment runs in app/worker.js, timed jobs in app/scheduler.js.
// If this process is down, Meta and EcoCash retry their callbacks.

const { requireEnv } = require('../shared/config');
requireEnv('api');

const express = require('express');
const helmet  = require('helmet');
const cors    = require('cors');
const morgan  = require('morgan');

const { createWhatsappRouter } = require('../modules/messaging/routes');
const { routeMessage }         = require('../modules/chat/router');
const flowEndpoint             = require('../modules/flows/endpoint');
const paymentRoutes            = require('../modules/payments-ecocash/routes');
const smilepayCallback         = require('../modules/payments/callback');
const xashWebhook              = require('../modules/fulfilment/xashWebhook');
const adminRoutes              = require('../modules/admin/routes');

const app = express();
app.set('trust proxy', 1);
app.use(helmet());
app.use(morgan('combined'));

// Keep the exact raw bytes for signature checks (Meta + EcoCash)
app.use(express.json({ limit: '1mb', verify: (req, _res, buf) => { req.rawBody = buf.toString('utf8'); } }));

app.use('/webhook/whatsapp', createWhatsappRouter(routeMessage));
app.use('/whatsapp/flows',   flowEndpoint);
app.use('/webhook/ecocash',  paymentRoutes);
app.use('/webhook/smilepay', smilepayCallback.router);
app.use('/webhook/xash',     xashWebhook.router);
if ((process.env.SMILEPAY_MODE || '').toLowerCase() === 'simulate') {
  app.use('/sim/smilepay', require('../modules/payments/simulator').createSimulatorRouter());
  console.info('[AirBridge:api] Smile & Pay SIMULATOR on /sim/smilepay — no real payments');
}
app.use('/admin', cors(), express.urlencoded({ extended: true }), adminRoutes);

app.get('/health', (_req, res) => res.json({ status: 'ok', service: 'airbridge-api', ts: new Date().toISOString() }));
app.use((_req, res) => res.status(404).json({ error: 'Not found' }));
app.use((err, _req, res, _next) => {
  console.error('[Express] Unhandled error:', err.message);
  res.status(err.status || 500).json({ error: err.status === 400 ? 'Bad request' : 'Internal server error' });
});

if (require.main === module) {
  const PORT = Number(process.env.PORT) || 3000;
  const server = app.listen(PORT, () => {
    const supplier = require('../modules/fulfilment/supplier').active();
    console.info(`[AirBridge:api] Listening on port ${PORT} · ${supplier.title} ${supplier.isTestKey() ? 'TEST' : 'LIVE'} key`);
  });
  const shutdown = (signal) => {
    console.info(`[AirBridge:api] ${signal} — closing HTTP server`);
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 10_000).unref();
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT',  () => shutdown('SIGINT'));
  process.on('uncaughtException', (err) => { console.error('[AirBridge:api] Uncaught:', err.stack); process.exit(1); });
  process.on('unhandledRejection', (r) => console.error('[AirBridge:api] Unhandled rejection:', r));
}

module.exports = app;
