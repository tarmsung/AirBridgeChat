// src/services/redisClient.js
// Singleton ioredis client shared across all service modules.
// Worker processes import this too — every process gets its own connection.

const Redis = require('ioredis');

let client;

function getRedisClient() {
  if (!client) {
    client = new Redis(process.env.REDIS_URL, {
      // Automatically reconnect on connection loss — essential for production
      maxRetriesPerRequest: null, // BullMQ requirement
      enableReadyCheck: false,    // BullMQ requirement
      retryStrategy(times) {
        const delay = Math.min(times * 100, 3000);
        console.warn(`[Redis] Reconnect attempt #${times} in ${delay}ms`);
        return delay;
      },
    });

    client.on('connect', () => console.info('[Redis] Connected'));
    client.on('error', (err) => console.error('[Redis] Error:', err.message));
  }
  return client;
}

module.exports = getRedisClient();
