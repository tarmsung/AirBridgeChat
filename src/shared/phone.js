// src/shared/phone.js
// Zimbabwe phone number normalisation and network detection.
// All numbers are stored/compared in E.164 format WITHOUT the leading +
// e.g.  0771234567  →  2637XXXXXXXX

/**
 * Network by local prefix. Zimbabwe allocates whole ranges per operator
 * (no number portability): 077x, 078x and 079x Econet, 071x NetOne, 073x Telecel.
 * Econet opened 079 in September 2026 when 077 and 078 filled up.
 * Earlier this list had single 4-digit prefixes and missed 0780, 0781, 0788
 * and 0789, so real Econet numbers were refused.
 */
const NETWORK_RANGES = { '077': 'ECONET', '078': 'ECONET', '079': 'ECONET', '071': 'NETONE', '073': 'TELECEL' };

// Kept for callers that list prefixes: every 4-digit prefix in the ranges above
const NETWORK_PREFIXES = Object.fromEntries(Object.entries(NETWORK_RANGES)
  .flatMap(([r, n]) => Array.from({ length: 10 }, (_, d) => [`${r}${d}`, n])));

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

  // International prefix typed as 00: 00263…
  if (digits.startsWith('00263')) digits = digits.slice(2);
  // Leading 263 already present (also "+263 0771…", where people keep the 0)
  if (digits.startsWith('263')) {
    if (digits.length === 13 && digits[3] === '0') digits = '263' + digits.slice(4);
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

  // Local range = "0" + digits 3-4, e.g. "263" + "71" + "1234567" → "071"
  return NETWORK_RANGES['0' + normalised.slice(3, 5)] || null;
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
    return { valid: false, error: 'That doesn\'t look like a mobile number. Send it like 0771234567.' };
  }

  const network = detectNetwork(normalised);
  if (!network) {
    return {
      valid: false,
      error: 'That isn\'t an Econet (077/078/079), NetOne (071) or Telecel (073) number.',
    };
  }

  return { valid: true, normalised, network };
}

module.exports = { normalisePhone, detectNetwork, validateZimPhone, NETWORK_PREFIXES, NETWORK_RANGES };
