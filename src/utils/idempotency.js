// src/utils/idempotency.js
// Helpers for generating and tracking idempotency keys.
//
// Design notes:
//  - merchant_ref is our primary idempotency key sent to EcoCash.
//  - We generate it at order-confirm time and store it in the session
//    BEFORE initiating payment, so we can always recover the key on retry.
//  - A Redis side-index (merchantref:{ref}) maps ref → whatsappNumber
//    for fast O(1) callback lookup without hitting Postgres.

const { randomUUID } = require('crypto');

/**
 * Generate a unique merchant reference.
 * Format: AB-{timestamp_ms}-{random6hex}
 * Example: AB-1717145423000-a3f9b2
 *
 * Keep it short enough to fit EcoCash's VARCHAR(50) field.
 *
 * @returns {string}
 */
function generateMerchantRef() {
  const ts = Date.now();
  const rand = randomUUID().replace(/-/g, '').slice(0, 6);
  return `AB-${ts}-${rand}`;
}

/**
 * Generate a collision-resistant UUID for internal DB records.
 * Wraps crypto.randomUUID so callers don't need to import crypto.
 *
 * @returns {string}
 */
function generateId() {
  return randomUUID();
}

module.exports = { generateMerchantRef, generateId };
