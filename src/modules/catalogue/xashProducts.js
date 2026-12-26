// src/modules/catalogue/xashProducts.js
// Map a raw Xash product to our product columns.

// The order form asks for one number per product; these are all it can fill in
const SUPPORTED_FIELDS = new Set(['recipient.phone', 'recipient.meter', 'recipient.account', 'recipient.months']);
// Sandbox-only leftover, replaced by the dstv.bouquet.* products
const RETIRED = new Set(['dstv.compact']);

const BILL_CATEGORY = {
  DSTV: 'ENTERTAINMENT', TELONE: 'INTERNET', ZINWA: 'WATER', DOVES: 'INSURANCE', NYARADZO: 'INSURANCE',
  MSU: 'EDUCATION', SCHOOL: 'EDUCATION',
};

/** Xash calls every bundle "data"; split them the way customers look for them. */
function bundleCategory(name) {
  if (/^SMS\b/i.test(name)) return 'SMS';
  if (/\bBOJ\b|khuluma|^voice\b/i.test(name)) return 'VOICE';
  if (/whatsapp|w\/app/i.test(name)) return 'WHATSAPP';
  return 'DATA';
}

function cleanXashName(raw) {
  let n = String(raw.name).replace(/_/g, ' ');
  if (raw.category === 'data') n = n.replace(new RegExp(`^${raw.operator}\\s+`, 'i'), '');
  n = n.replace(/^\$\d+(\.\d+)?\s*=?\s*/, '')          // "$0.50=WhatsApp 70Mb"
    .replace(/\s*\(\$\d+(\.\d+)?\)\s*$/, '')           // "DStv Access Bouquet ($16)"
    .replace(/\s*\$\d+(\.\d+)?\s*$/, '')               // "Monthly 5GB $9"
    .replace(/\s*\(account payment\)\s*$/i, '')
    .replace(/\s+/g, ' ').trim();
  return n.replace(/^dstv\b/i, 'DStv');
}

const num = (v) => (v == null ? null : Number(v));

function normaliseXash(raw) {
  const name = cleanXashName(raw);
  const operator = String(raw.operator || '').toUpperCase();
  const category = { airtime: 'AIRTIME', electricity: 'ELECTRICITY', data: bundleCategory(name),
    bill: BILL_CATEGORY[operator] || 'BILLS', voucher: 'VOUCHERS' }[raw.category] || String(raw.category).toUpperCase();
  const fields = raw.required_fields || [];
  return {
    id: null, code: raw.code, category, name,
    biller: operator === 'ZETDC' ? 'ZESA' : operator,
    currency: raw.face_currency || 'USD',
    // What the customer pays is the face value; `price` is our cost after discount
    fixed_price: raw.kind === 'fixed' || raw.kind === 'monthly' ? num(raw.face_value) : null,
    min_amount: num(raw.min), max_amount: num(raw.max), reference_label: null,
    available: raw.available === true && !RETIRED.has(raw.code) && fields.length > 0
      && fields.every((f) => SUPPORTED_FIELDS.has(f)),
  };
}

module.exports = { normaliseXash };
