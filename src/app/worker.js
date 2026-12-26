// src/app/worker.js
// Process 2 — fulfils PAID orders through the active supplier (BullMQ "fulfil" queue).
// If this process is down, jobs wait in Redis; nothing is lost.
// Several copies can run; each auth is still sent at most once per order.

const { requireEnv } = require('../shared/config');
requireEnv('worker');

const { startWorker } = require('../modules/fulfilment/worker');
const supplier = require('../modules/fulfilment/supplier').active();

const worker = startWorker();
console.info(`[AirBridge:worker] Fulfilment worker started · ${supplier.title} ${supplier.isTestKey() ? 'TEST' : 'LIVE'} key`);

const shutdown = async (signal) => {
  console.info(`[AirBridge:worker] ${signal} — finishing in-flight jobs`);
  try { await worker.close(); } finally { process.exit(0); }
};
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT',  () => shutdown('SIGINT'));
process.on('uncaughtException', (err) => { console.error('[AirBridge:worker] Uncaught:', err.stack); process.exit(1); });
process.on('unhandledRejection', (r) => console.error('[AirBridge:worker] Unhandled rejection:', r));
