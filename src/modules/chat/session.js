// src/modules/chat/session.js
// Chat state per WhatsApp number: one JSON value at session:{phone} with a
// sliding 30-minute TTL.

const redis = require('../../shared/redis');

const SESSION_TTL_SECONDS = 30 * 60;
const key = (phone) => `session:${phone}`;

async function getSession(phone) {
  const raw = await redis.get(key(phone));
  if (!raw) return null;
  await redis.expire(key(phone), SESSION_TTL_SECONDS);
  try { return JSON.parse(raw); } catch { return null; }
}

async function setSession(phone, session) {
  await redis.set(key(phone), JSON.stringify(session), 'EX', SESSION_TTL_SECONDS);
  return session;
}

async function destroySession(phone) {
  if (phone) await redis.del(key(phone));
}

module.exports = { getSession, setSession, destroySession, SESSION_TTL_SECONDS };
