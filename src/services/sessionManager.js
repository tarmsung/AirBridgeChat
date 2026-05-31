// src/services/sessionManager.js
// Redis-backed conversation session store.
//
// Design:
//  - Each session is a Redis Hash at key session:{whatsappNumber}
//  - All field values are stored as strings; callers must parse numbers.
//  - TTL is SLIDING: every read/write resets it to SESSION_TTL_SECONDS.
//    This is achieved via EXPIRE after every HSET/HMSET.
//  - A second key merchantref:{ref} provides reverse lookup ref→phone
//    for fast EcoCash callback resolution without a DB query.

const redis = require('./redisClient');

const SESSION_TTL_SECONDS = 30 * 60; // 30 minutes

/**
 * Build the Redis key for a session.
 * @param {string} phone - Normalised WhatsApp number
 */
function sessionKey(phone) {
  return `session:${phone}`;
}

/**
 * Build the Redis key for the merchant-ref reverse index.
 * @param {string} ref
 */
function merchantRefKey(ref) {
  return `merchantref:${ref}`;
}

/**
 * Retrieve the full session hash for a given WhatsApp number.
 * Resets the TTL on read to implement sliding expiry.
 *
 * @param {string} phone
 * @returns {Promise<Object|null>} Session fields or null if not found
 */
async function getSession(phone) {
  const key = sessionKey(phone);
  const session = await redis.hgetall(key);

  if (!session || Object.keys(session).length === 0) return null;

  // Slide the expiry window
  await redis.expire(key, SESSION_TTL_SECONDS);
  return session;
}

/**
 * Update one or more fields in the session hash and reset TTL.
 *
 * @param {string} phone
 * @param {Object} fields - Key-value pairs to set
 */
async function updateSession(phone, fields) {
  const key = sessionKey(phone);

  // Stringify all values — Redis hash values must be strings
  const stringified = {};
  for (const [k, v] of Object.entries(fields)) {
    stringified[k] = String(v);
  }

  await redis.hset(key, stringified);
  await redis.expire(key, SESSION_TTL_SECONDS);
}

/**
 * Create a brand-new session (or overwrite existing) for a user.
 * Also stores the merchantRef reverse-lookup key when provided.
 *
 * @param {string} phone
 * @param {Object} fields
 */
async function createSession(phone, fields) {
  const key = sessionKey(phone);

  // Delete any pre-existing session before writing — avoids stale fields
  await redis.del(key);
  await updateSession(phone, fields);
}

/**
 * Destroy a session and its associated merchantRef index entry.
 *
 * @param {string} phone
 * @param {string} [merchantRef] - If provided, also removes the ref index
 */
async function destroySession(phone, merchantRef) {
  const pipeline = redis.pipeline();
  pipeline.del(sessionKey(phone));
  if (merchantRef) {
    pipeline.del(merchantRefKey(merchantRef));
  }
  await pipeline.exec();
}

/**
 * Register a merchantRef → phone mapping.
 * Stored with same TTL as the session so it auto-expires.
 *
 * @param {string} ref
 * @param {string} phone
 */
async function registerMerchantRef(ref, phone) {
  await redis.set(merchantRefKey(ref), phone, 'EX', SESSION_TTL_SECONDS);
}

/**
 * Look up the WhatsApp number for a given merchantRef.
 *
 * @param {string} ref
 * @returns {Promise<string|null>}
 */
async function resolvePhoneByRef(ref) {
  return redis.get(merchantRefKey(ref));
}

/**
 * Increment the retry counter for the current step and return the new value.
 * Useful to enforce max 3 invalid inputs per step.
 *
 * @param {string} phone
 * @returns {Promise<number>} New retry count
 */
async function incrementRetry(phone) {
  const key = sessionKey(phone);
  const newVal = await redis.hincrby(key, 'retryCount', 1);
  await redis.expire(key, SESSION_TTL_SECONDS); // keep TTL sliding
  return newVal;
}

/**
 * Reset the retry counter to zero (called on successful step advance).
 *
 * @param {string} phone
 */
async function resetRetry(phone) {
  await updateSession(phone, { retryCount: '0' });
}

module.exports = {
  getSession,
  updateSession,
  createSession,
  destroySession,
  registerMerchantRef,
  resolvePhoneByRef,
  incrementRetry,
  resetRetry,
  SESSION_TTL_SECONDS,
};
