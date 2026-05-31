// src/services/ecocashTokenManager.js
// EcoCash OAuth2 access-token manager.
//
// Design:
//  - Tokens are cached in Redis at key ecocash:access_token
//  - TTL = (expires_in - 60) seconds to proactively refresh before expiry
//  - On a cache miss, we fetch a new token and store it
//  - The module is concurrency-safe for a single process; for multi-process
//    deployments the Redis TTL prevents duplicate fetches in the happy path
//    (a small race window exists but EcoCash tokens are not one-time-use)

const axios = require('axios');
const redis = require('./redisClient');

const TOKEN_KEY = 'ecocash:access_token';

/**
 * Fetch a new token from EcoCash's /token endpoint.
 * Uses HTTP Basic auth with base64(client_id:client_secret).
 *
 * @returns {Promise<{token: string, expiresIn: number}>}
 */
async function fetchNewToken() {
  const { ECOCASH_BASE_URL, ECOCASH_CLIENT_ID, ECOCASH_CLIENT_SECRET } = process.env;

  const credentials = Buffer.from(`${ECOCASH_CLIENT_ID}:${ECOCASH_CLIENT_SECRET}`).toString('base64');

  const response = await axios.post(
    `${ECOCASH_BASE_URL}/token`,
    'grant_type=client_credentials',
    {
      headers: {
        Authorization: `Basic ${credentials}`,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      timeout: 10_000,
    }
  );

  const { access_token, expires_in } = response.data;
  if (!access_token) throw new Error('EcoCash token response missing access_token');

  return { token: access_token, expiresIn: Number(expires_in) };
}

/**
 * Return a valid EcoCash access token, fetching a new one if the cached
 * token has expired (or was never set).
 *
 * @returns {Promise<string>} Bearer token
 */
async function getAccessToken() {
  const cached = await redis.get(TOKEN_KEY);
  if (cached) return cached;

  console.info('[EcoCash] Fetching new OAuth2 token');
  const { token, expiresIn } = await fetchNewToken();

  // Cache with a safety margin so we never use an expired token
  const ttl = Math.max(expiresIn - 60, 60);
  await redis.set(TOKEN_KEY, token, 'EX', ttl);

  return token;
}

/**
 * Force-invalidate the cached token (e.g. on 401 response from EcoCash).
 */
async function invalidateToken() {
  await redis.del(TOKEN_KEY);
  console.warn('[EcoCash] Cached token invalidated');
}

module.exports = { getAccessToken, invalidateToken };
