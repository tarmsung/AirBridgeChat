// src/modules/fulfilment/pacing.js
// Keep sales under the supplier's per-minute limit, so a rush waits in the queue
// instead of being refused. Xash counts every sale admitted in the last 60
// seconds: 10 on the Starter tier, 60 on Verified (XASH_SALES_PER_MINUTE).
// Counted in Redis, so several workers share one limit.

const redis = require('../../shared/redis');

const WINDOW_MS = 62_000; // a little over a minute: requests take time to arrive
const KEY = 'pacing:xash:sales';
const perMinute = () => Math.max(1, Number(process.env.XASH_SALES_PER_MINUTE) || 10);

// Take a place, or say how many ms until one is free
const TAKE = `
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', ARGV[1] - ARGV[2])
if redis.call('ZSCORE', KEYS[1], ARGV[4]) or redis.call('ZCARD', KEYS[1]) < tonumber(ARGV[3]) then
  redis.call('ZADD', KEYS[1], ARGV[1], ARGV[4])
  redis.call('PEXPIRE', KEYS[1], ARGV[2])
  return 0
end
local oldest = redis.call('ZRANGE', KEYS[1], 0, 0, 'WITHSCORES')
return math.max(1, oldest[2] + ARGV[2] - ARGV[1])`;

/** The order can't be sent yet; try again after `ms`. Never counts as a failed attempt. */
class NotYet extends Error {
  constructor(ms) { super(`Waiting ${Math.ceil(ms / 1000)}s for the sales limit`); this.ms = ms; }
}

/** @returns {Promise<number>} 0 when the order may be sent now, else ms to wait */
const take = async (ref) => Number(await redis.eval(TAKE, 1, KEY, Date.now(), WINDOW_MS, perMinute(), ref));
/** Give the place back: the sale wasn't sent after all. */
const release = (ref) => redis.zrem(KEY, ref);

module.exports = { take, release, NotYet, KEY };
