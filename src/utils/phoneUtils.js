// src/utils/phoneUtils.js
// Zimbabwe phone number normalisation and network detection.
// All numbers are stored/compared in E.164 format WITHOUT the leading +
// e.g.  0771234567  →  2637XXXXXXXX

/**
 * Prefix → network map for Zimbabwe mobile numbers.
 * Keys are 4-digit local prefixes (e.g. "0771").
 * The detectNetwork() function extracts '0' + digits[3..5] from the
 * normalised 2637XXXXXXXX format, producing a 4-digit key.
 *
 * NOTE: NetOne and Telecel prefixes are pending — update when confirmed.
 */
const NETWORK_PREFIXES = {
  // ── Econet ────────────────────────────────────────────
  '0770': 'ECONET',
  '0771': 'ECONET',
  '0772': 'ECONET',
  '0773': 'ECONET',
  '0774': 'ECONET',
  '0775': 'ECONET',
  '0776': 'ECONET',
  '0777': 'ECONET',
  '0778': 'ECONET',
  '0779': 'ECONET',
  '0782': 'ECONET',
  '0783': 'ECONET',
  '0784': 'ECONET',
  '0785': 'ECONET',
  '0786': 'ECONET',
  '0787': 'ECONET',

  // ── NetOne ────────────────────────────────────────────
  '0710': 'NETONE',
  '0711': 'NETONE',
  '0712': 'NETONE',
  '0713': 'NETONE',
  '0714': 'NETONE',
  '0715': 'NETONE',
  '0716': 'NETONE',
  '0717': 'NETONE',
  '0718': 'NETONE',
  '0719': 'NETONE',

  // ── Telecel ───────────────────────────────────────────
  '0730': 'TELECEL',
  '0731': 'TELECEL',
  '0732': 'TELECEL',
  '0733': 'TELECEL',
  '0734': 'TELECEL',
  '0735': 'TELECEL',
  '0736': 'TELECEL',
  '0737': 'TELECEL',
  '0738': 'TELECEL',
  '0739': 'TELECEL',
};

/**
 * Normalise a Zimbabwe mobile number to the 2637XXXXXXXX format.
 *
 * Handles:
 *  0771234567   → 2637XXXXXXXX
 *  +2637XXXXXXXX → 2637XXXXXXXX
 *  2637XXXXXXXX  → 2637XXXXXXXX
 *
 * Returns null if the number cannot be normalised.
 *
 * @param {string} raw - User-provided phone string
 * @returns {string|null}
 */
function normalisePhone(raw) {
  if (!raw) return null;

  // Strip all non-digit characters (spaces, dashes, +, brackets …)
  let digits = String(raw).replace(/\D/g, '');

  // Leading 263 already present
  if (digits.startsWith('263')) {
    // Keep as-is; will be validated below
  } else if (digits.startsWith('0')) {
    // Local format: 0XXXXXXXXX → 263XXXXXXXXX
    digits = '263' + digits.slice(1);
  } else if (digits.length === 9) {
    // Bare 9-digit local number without leading 0
    digits = '263' + digits;
  } else {
    return null;
  }

  // Zimbabwe mobile numbers are always 12 digits: 263 + 9 local digits
  if (digits.length !== 12) return null;

  return digits;
}

/**
 * Detect the Zimbabwean mobile network from a normalised number.
 *
 * @param {string} normalised - E.g. "2637XXXXXXXX"
 * @returns {'ECONET'|'NETONE'|'TELECEL'|null}
 */
function detectNetwork(normalised) {
  if (!normalised || normalised.length !== 12) return null;

  // Local prefix = digits 3-5 (0-indexed), e.g. "263" + "071" + "234567"
  const prefix = '0' + normalised.slice(3, 6);
  return NETWORK_PREFIXES[prefix] || null;
}

/**
 * Validate that raw input looks like a Zimbabwean mobile number.
 * Returns { valid, normalised, network } or { valid: false, error }
 *
 * @param {string} raw
 */
function validateZimPhone(raw) {
  const normalised = normalisePhone(raw);
  if (!normalised) {
    return { valid: false, error: 'Could not parse as a phone number.' };
  }

  const network = detectNetwork(normalised);
  if (!network) {
    return {
      valid: false,
      error: 'Number prefix not recognised as Econet, NetOne, or Telecel.',
    };
  }

  return { valid: true, normalised, network };
}

module.exports = { normalisePhone, detectNetwork, validateZimPhone, NETWORK_PREFIXES };
