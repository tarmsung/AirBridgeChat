// src/cron/floatMonitor.js
// Scheduled float monitoring jobs using node-cron.
//
// Schedules:
//  - Every 5 minutes: evaluateAndAlert() for all networks
//  - Daily 7:00 AM:   Send float summary report to ops

const cron         = require('node-cron');
const { getAllBalances, evaluateAndAlert } = require('../services/floatManager');
const { sendDailySummary } = require('../services/alertService');

/**
 * Check all networks and send alerts if needed.
 * Alerts are self-throttled via Redis cooldown keys in alertService.
 */
async function checkAllFloats() {
  const networks = ['ECONET', 'NETONE', 'TELECEL'];
  for (const network of networks) {
    try {
      await evaluateAndAlert(network);
    } catch (err) {
      console.error(`[FloatMonitor] Error checking ${network}:`, err.message);
    }
  }
}

/**
 * Send the daily 7 AM summary to ops.
 */
async function sendDailySummaryReport() {
  try {
    const balances = await getAllBalances();
    await sendDailySummary(balances);
    console.info('[FloatMonitor] Daily summary sent');
  } catch (err) {
    console.error('[FloatMonitor] Daily summary error:', err.message);
  }
}

/**
 * Start all cron schedules.
 * Call this from the app entry point after DB/Redis are ready.
 */
function startFloatMonitor() {
  // Every 5 minutes — monitor and alert
  cron.schedule('*/5 * * * *', () => {
    console.debug('[FloatMonitor] Running 5-min float check');
    checkAllFloats().catch((err) =>
      console.error('[FloatMonitor] Cron error:', err.message)
    );
  });

  // Daily 7:00 AM local time — summary report
  cron.schedule('0 7 * * *', () => {
    console.info('[FloatMonitor] Sending daily summary');
    sendDailySummaryReport().catch((err) =>
      console.error('[FloatMonitor] Daily summary cron error:', err.message)
    );
  });

  console.info('[FloatMonitor] Cron jobs started (5-min + daily 7am)');
}

module.exports = { startFloatMonitor, checkAllFloats };
