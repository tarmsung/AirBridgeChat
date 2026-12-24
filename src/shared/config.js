// src/shared/config.js
// Loads .env, exposes typed settings, and fails fast if a process is missing
// what it needs.

require('dotenv').config();

const num = (name, fallback) => {
  const v = process.env[name];
  return v === undefined || v === '' ? fallback : Number(v);
};

const settings = {
  // Orders
  maxOrderAmount:         () => num('MAX_ORDER_AMOUNT', 200),        // AirBridge's own cap, USD
  newCustomerMaxAmount:   () => num('NEW_CUSTOMER_MAX_AMOUNT', 50),  // until first successful order
  paymentTimeoutMinutes:  () => num('PAYMENT_TIMEOUT_MINUTES', 10),  // PENDING → EXPIRED
  pollAfterSeconds:       () => num('ECOCASH_POLL_AFTER_SECONDS', 90),
  // Rechargely
  preAuthTtlSeconds:      () => num('RECHARGELY_PREAUTH_TTL_SECONDS', 300), // unknown: ask Rechargely
  rechargelyTimeoutMs:    () => num('RECHARGELY_TIMEOUT_MS', 30_000),
  fulfillingStaleMinutes: () => num('FULFILLING_STALE_MINUTES', 10),
  supplierDownMinutes:    () => num('SUPPLIER_DOWN_BLOCK_MINUTES', 5),
  // Wallet
  walletCriticalBalance:  () => num('WALLET_CRITICAL_BALANCE', 5),
};

const COMMON = ['DATABASE_URL', 'REDIS_URL'];
const WHATSAPP_SEND = ['WHATSAPP_PHONE_NUMBER_ID', 'WHATSAPP_ACCESS_TOKEN'];
const RECHARGELY = ['RECHARGELY_API_KEY', 'RECHARGELY_API_SECRET'];
const ECOCASH = ['ECOCASH_BASE_URL', 'ECOCASH_API_KEY'];

const REQUIRED = {
  api: [
    ...COMMON, ...WHATSAPP_SEND, ...RECHARGELY, ...ECOCASH,
    'WHATSAPP_APP_SECRET', 'WHATSAPP_VERIFY_TOKEN',
    'ECOCASH_CALLBACK_URL', 'ECOCASH_WEBHOOK_SECRET', 'ADMIN_API_KEY',
  ],
  worker:    [...COMMON, ...WHATSAPP_SEND, ...RECHARGELY],
  scheduler: [...COMMON, ...WHATSAPP_SEND, ...RECHARGELY, ...ECOCASH],
};

/**
 * Exit the process if any variable required by `processName` is missing.
 * @param {'api'|'worker'|'scheduler'} processName
 */
function requireEnv(processName) {
  const missing = REQUIRED[processName].filter((k) => !process.env[k]);
  if (missing.length > 0) {
    console.error(`[Startup:${processName}] Missing environment variables: ${missing.join(', ')}`);
    process.exit(1);
  }
}

module.exports = { requireEnv, settings };
