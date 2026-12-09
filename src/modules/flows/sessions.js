// src/modules/flows/sessions.js
// Open Flow state in Redis, keyed by flow_token (= the order's merchant_ref).
// 30-minute TTL; survives api restarts and works with several api copies.

const redis = require('../../shared/redis');

const TTL_SECONDS = 30 * 60;
const key = (token) => `flow:${token}`;

async function get(token) {
  if (!token) return null;
  const raw = await redis.get(key(token));
  return raw ? JSON.parse(raw) : null;
}

async function set(token, data) {
  await redis.set(key(token), JSON.stringify(data), 'EX', TTL_SECONDS);
  return data;
}

async function update(token, patch) {
  return set(token, { ...((await get(token)) || {}), ...patch });
}

/** Read and delete in one step, so a completion can only be used once. */
async function take(token) {
  const raw = await redis.get(key(token));
  if (!raw) return null;
  const deleted = await redis.del(key(token));
  return deleted ? JSON.parse(raw) : null;
}

module.exports = { get, set, update, take, TTL_SECONDS };
