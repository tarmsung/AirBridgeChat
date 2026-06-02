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
 * Returns a standard UUID (xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx).
 *
 * EcoCash requires sourceReference to be a valid UUID format.
 *
 * @returns {string}
 */
function generateMerchantRef() {
  return randomUUID();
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
