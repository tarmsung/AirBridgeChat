// src/app/scheduler.js
// Process 3 — timed jobs. Run exactly ONE copy.
// If it's down, alerts and clean-up run late; orders are not affected.
//
//   every minute   EcoCash poll fallback for PENDING orders; expire unpaid ones
//   every minute   ask Xash about sales that aren't final yet
//   every 5 min    stale FULFILLING → NEEDS_REVIEW; wallet balance and zone check
//   hourly (:07)   catalogue sync from the supplier
//   hourly (:37)   Xash payments that arrived after their order was cancelled
//   07:00 daily    summary to ops

const { requireEnv, settings } = require('../shared/config');
requireEnv('scheduler');

const cron = require('node-cron');
const jobs = require('./scheduledJobs');

function every(spec, name, fn) {
  let running = false;
  cron.schedule(spec, async () => {
    if (running) return; // don't overlap a slow run
    running = true;
    try { await fn(); } catch (err) { console.error(`[Scheduler] ${name} failed: ${err.message}`); }
    finally { running = false; }
  });
}

every('* * * * *',   'payments',  jobs.reconcilePendingPayments);
every('* * * * *',   'settle',    jobs.settleOpenSales);
every('*/5 * * * *', 'stale',     jobs.flagStaleFulfilling);
every('*/5 * * * *', 'wallet',    jobs.checkWallet);
every('7 * * * *',   'catalogue', jobs.syncCatalogue);
every('37 * * * *',  'late',      jobs.findLatePayments);
every('0 7 * * *',   'summary',   jobs.dailySummary);

console.info(`[AirBridge:scheduler] Started (payment timeout ${settings.paymentTimeoutMinutes()} min)`);
jobs.syncCatalogue().catch((err) => console.error(`[Scheduler] initial catalogue sync failed: ${err.message}`));

jobs.checkWallet().catch((err) => console.error(`[Scheduler] initial wallet check failed: ${err.message}`));

process.on('SIGTERM', () => process.exit(0));
process.on('SIGINT',  () => process.exit(0));
process.on('unhandledRejection', (r) => console.error('[AirBridge:scheduler] Unhandled rejection:', r));
