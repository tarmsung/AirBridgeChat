// src/modules/catalogue/references.js
// What a product asks for (phone, meter, smartcard, account, policy) and how
// to check it before anything is sent to Rechargely.

const { validateZimPhone } = require('../../shared/phone');

const NETWORKS = ['ECONET', 'NETONE', 'TELECEL'];

/** Which kind of reference a category uses. */
function referenceKind(category) {
  const c = String(category).toUpperCase();
  if (/AIRTIME|DATA|VOICE|WHATSAPP|SMS/.test(c)) return 'PHONE';
  if (/ELECTRIC|ZESA|ZETDC|POWER/.test(c)) return 'METER';
  if (/ENTERTAIN|DSTV|GOTV|TV/.test(c)) return 'SMARTCARD';
  if (/INSUR/.test(c)) return 'POLICY';
  return 'ACCOUNT';
}

const LABELS = {
  PHONE: 'mobile number', METER: 'meter number', SMARTCARD: 'smartcard number',
  POLICY: 'policy number', ACCOUNT: 'account number',
};

function referenceLabel(product) {
  return product.reference_label || LABELS[referenceKind(product.category)];
}

/** The network a biller name refers to, if any. */
function billerNetwork(biller) {
  const b = String(biller).toUpperCase();
  return NETWORKS.find((n) => b.includes(n)) || null;
}

/**
 * Validate and normalise what the customer typed.
 * @returns {{ok: true, value: string, display: string} | {ok: false, error: string}}
 */
function validateReference(product, input) {
  const raw = String(input || '').trim();
  const kind = referenceKind(product.category);

  if (kind === 'PHONE') {
    const r = validateZimPhone(raw);
    if (!r.valid) return { ok: false, error: r.error };
    const expected = billerNetwork(product.biller);
    if (expected && r.network !== expected) {
      return { ok: false, error: `That number is on ${cap(r.network)}, but this is ${expected === 'ECONET' ? 'an' : 'a'} ${cap(expected)} product.` };
    }
    return { ok: true, value: r.normalised, display: `0${r.normalised.slice(3)}` };
  }

  const digits = raw.replace(/[\s-]/g, '');
  if (kind === 'METER') {
    return /^\d{11,13}$/.test(digits)
      ? { ok: true, value: digits, display: digits }
      : { ok: false, error: 'A meter number is 11 to 13 digits.' };
  }
  if (kind === 'SMARTCARD') {
    return /^\d{10,12}$/.test(digits)
      ? { ok: true, value: digits, display: digits }
      : { ok: false, error: 'A smartcard number is 10 to 12 digits.' };
  }
  return /^[A-Za-z0-9/-]{3,30}$/.test(digits)
    ? { ok: true, value: digits.toUpperCase(), display: digits.toUpperCase() }
    : { ok: false, error: `That doesn't look like a valid ${referenceLabel(product)}.` };
}

const cap = (n) => ({ ECONET: 'Econet', NETONE: 'NetOne', TELECEL: 'Telecel' }[n] || n);

module.exports = { referenceKind, referenceLabel, validateReference, billerNetwork, NETWORKS };
