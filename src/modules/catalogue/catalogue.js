// src/modules/catalogue/catalogue.js
// Products synced from the active supplier (Rechargely or Xash), with
// AirBridge's own switches and prices.
//
//  - sync(): copies GET /public/products/product/all into `products`. Sync
//    only writes Rechargely's fields; enabled/fees/limits/sort are yours.
//    New products arrive switched OFF; products missing from a sync are
//    marked available=false (hidden) rather than deleted.
//  - Only USD products are sold for now (EcoCash and the wallet are USD).
//
// normalise() reads the field names Rechargely returned in test mode (Dec 2026):
// id, description, productName, category, billerName, currency, pricingType,
// productPrice, minAmount, maxAmount, refName, status, maintenance. Older
// guessed names are kept as fallbacks. The raw product is always kept in `raw`.

const db = require('../../shared/db');
const { settings } = require('../../shared/config');
const { pick } = require('../fulfilment/rechargely');
const { normaliseXash } = require('./xashProducts');

const SELLING_CURRENCY = 'USD';

const upper = (v) => String(v ?? '').trim().toUpperCase();

// How each Rechargely category is shown and ordered (ZESA and bills first).
// Only used when a category is first seen; after that category_settings wins.
const CATEGORY_DEFAULTS = {
  ELECTRICITY:   { name: 'ZESA tokens', sort: 1 },
  COUNCILS:      { name: 'Council & water bills', sort: 2 },
  ENTERTAINMENT: { name: 'DStv subscriptions', sort: 3 },
  INSURANCE:     { name: 'Funeral insurance', sort: 4 },
  INTERNET_DATA: { name: 'Internet bills', sort: 5 },
  AIRTIME:       { name: 'Airtime', sort: 6 },
  DATA:          { name: 'Data bundles', sort: 7 },
  WHATSAPP:      { name: 'WhatsApp bundles', sort: 8 },
  VOICE:         { name: 'Voice bundles', sort: 9 },
  SMS:           { name: 'SMS bundles', sort: 10 },
  INTERNET:      { name: 'Internet bills', sort: 5 },
  WATER:         { name: 'Water bills', sort: 2 },
  EDUCATION:     { name: 'School & university fees', sort: 11 },
};

// Display names for billers that titleCase gets wrong
const BILLER_TITLES = { ECONET: 'Econet', NETONE: 'NetOne', TELECEL: 'Telecel', DSTV: 'DStv', ZESA: 'ZESA', ZOL: 'ZOL',
  TELONE: 'TelOne', ZINWA: 'ZINWA', MSU: 'MSU' };
const billerTitle = (b) => BILLER_TITLES[upper(b)] || titleCase(b);

const PHONE_CATEGORY = /AIRTIME|DATA|VOICE|WHATSAPP|SMS/;
const NETWORK_IN_NAME = /\b(ECONET|NETONE|TELECEL)\b/;

/** Tidy a product name: "WhatsApp_Weekly_USD_480MB $2" → "WhatsApp Weekly USD 480MB". */
function cleanName(s) {
  return String(s).replace(/_/g, ' ')
    .replace(/^\s*\$\d+(\.\d+)?\s*=\s*/, '')     // "$0.20 = Voice Daily…"
    .replace(/\s*\$\d+(\.\d+)?\s*$/, '')          // "…5GB $9.00"
    .replace(/\s+/g, ' ').trim();
}
const money = (v) => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Number(n.toFixed(2)) : null;
};

/** Map one raw Rechargely product to our columns (best effort). */
function normalise(raw) {
  const id = Number(pick(raw, ['productId', 'id']));
  const category = upper(pick(raw, ['category.code', 'category.name', 'categoryCode', 'category', 'productCategory']));
  // "Econet Airtime" / "Netone Airtime" are network names, also used for their data bundles.
  // Phone bundles are grouped by the network in "name": in test mode Econet's bundles
  // carry billerName "ZOL" but name "Econet USD".
  const network = PHONE_CATEGORY.test(category) ? (upper(raw?.name).match(NETWORK_IN_NAME) || [])[1] : null;
  const biller = network || upper(pick(raw, ['billerName', 'provider.name', 'biller.name', 'providerName', 'provider', 'biller']))
    .replace(/\s+AIRTIME$/, '');
  // "name" is often just the network ("Econet"); description/productName say what it is
  const name = cleanName(pick(raw, ['description', 'productName', 'name', 'displayName']) || `Product ${id}`);
  const currency = upper(pick(raw, ['currency.code', 'currencyCode', 'currency']) || 'USD');
  const price = money(pick(raw, ['productPrice', 'fixedAmount', 'metadata.fixedAmount', 'price', 'amount']));
  const pricing = upper(pick(raw, ['pricingType', 'metadata.amountType']));
  // FIXED with a price is a bundle; everything else (VARIABLE, or ZESA's null) takes an amount
  const isVariable = !(pricing === 'FIXED' && price) || /AIRTIME/.test(category);
  const label = pick(raw, ['refName', 'metadata.referenceLabel', 'referenceLabel']);
  const status = upper(pick(raw, ['status']) || 'ACTIVE');

  return {
    id, category, biller, name, currency,
    fixed_price: isVariable ? null : price,
    min_amount: money(pick(raw, ['metadata.minAmount', 'metadata.min', 'minAmount', 'minimumAmount'])),
    max_amount: money(pick(raw, ['metadata.maxAmount', 'metadata.max', 'maxAmount', 'maximumAmount'])),
    reference_label: label ? String(label).trim().toLowerCase().replace(/\bzesa\b/, 'ZESA') : null,
    available: status === 'ACTIVE' && raw?.maintenance !== true,
  };
}

/**
 * Upsert the catalogue from one supplier; everything it doesn't list, including
 * other suppliers' products, is hidden.
 * @param {function} fetchProducts - the supplier's getProducts
 * @param {string} [supplier]
 * @returns {Promise<{total, created, hidden}>}
 */
async function sync(fetchProducts, supplier = 'rechargely') {
  const list = await fetchProducts();
  const toColumns = supplier === 'xash' ? normaliseXash : normalise;
  const products = list.map((raw) => ({ code: null, ...toColumns(raw), raw }))
    .filter((p) => ((Number.isInteger(p.id) && p.id > 0) || p.code) && p.category && p.biller);
  // An empty list is a supplier fault, not an empty shop
  if (products.length === 0) throw new Error(`${supplier} returned no usable products`);

  const client = await db.getClient();
  let created = 0;
  try {
    await client.query('BEGIN');
    for (const p of products) {
      if (p.code) { // products known by code keep the id they were first given
        const known = await client.query('SELECT id FROM products WHERE supplier = $1 AND code = $2', [supplier, p.code]);
        p.id = known.rows[0]?.id ?? (await client.query(`SELECT nextval('product_code_id_seq')::int AS id`)).rows[0].id;
      }
      const { rows } = await client.query(
        `INSERT INTO products (id, category, biller, name, currency, fixed_price, min_amount, max_amount,
                               reference_label, raw, available, supplier, code, synced_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,NOW())
         ON CONFLICT (id) DO UPDATE SET
           category = EXCLUDED.category, biller = EXCLUDED.biller, name = EXCLUDED.name,
           currency = EXCLUDED.currency, fixed_price = EXCLUDED.fixed_price,
           min_amount = EXCLUDED.min_amount, max_amount = EXCLUDED.max_amount,
           reference_label = EXCLUDED.reference_label, raw = EXCLUDED.raw,
           available = EXCLUDED.available, synced_at = NOW()
         RETURNING (xmax = 0) AS inserted`,
        [p.id, p.category, p.biller, p.name, p.currency, p.fixed_price, p.min_amount, p.max_amount,
          p.reference_label, JSON.stringify(p.raw), p.available, supplier, p.code]);
      if (rows[0].inserted) created++;
      await client.query(
        `INSERT INTO category_settings (category, display_name, sort_order) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`,
        [p.category, CATEGORY_DEFAULTS[p.category]?.name || titleCase(p.category), CATEGORY_DEFAULTS[p.category]?.sort || 100]);
    }
    const ids = products.map((p) => p.id);
    const hidden = await client.query(
      `UPDATE products SET available = FALSE WHERE available AND NOT (id = ANY($1::int[]))`, [ids]);
    await client.query('COMMIT');
    return { total: products.length, created, hidden: hidden.rowCount };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

function titleCase(s) {
  return String(s).toLowerCase().replace(/[_-]+/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase()).replace(/ (Of|And|The) /g, (m) => m.toLowerCase());
}

// ─── Menu queries (only enabled, available, USD) ─────────────────────────────

const SELLABLE = `p.enabled AND p.available AND p.currency = '${SELLING_CURRENCY}'`;

async function listCategories() {
  const { rows } = await db.query(
    `SELECT p.category, COALESCE(c.display_name, p.category) AS display_name, COUNT(*)::int AS products,
            MIN(COALESCE(c.sort_order, 100)) AS sort
     FROM products p LEFT JOIN category_settings c ON c.category = p.category
     WHERE ${SELLABLE}
     GROUP BY p.category, c.display_name ORDER BY sort, display_name`);
  return rows;
}

async function listBillers(category) {
  const { rows } = await db.query(
    `SELECT biller, COUNT(*)::int AS products FROM products p
     WHERE ${SELLABLE} AND p.category = $1 GROUP BY biller ORDER BY biller`, [category]);
  return rows;
}

async function listProducts(category, biller) {
  const { rows } = await db.query(
    `SELECT * FROM products p WHERE ${SELLABLE} AND p.category = $1 AND p.biller = $2
     ORDER BY p.sort_order, p.fixed_price NULLS FIRST, p.name`, [category, biller]);
  return rows;
}

/** A product that is currently sellable, with its category settings. */
async function getSellable(productId) {
  const { rows } = await db.query(
    `SELECT p.*, c.fee_fixed AS cat_fee_fixed, c.fee_percent AS cat_fee_percent, c.max_amount AS cat_max_amount,
            COALESCE(c.display_name, p.category) AS category_name
     FROM products p LEFT JOIN category_settings c ON c.category = p.category
     WHERE p.id = $1 AND ${SELLABLE}`, [productId]);
  return rows[0] || null;
}

/** The supplier decides the price (e.g. an insurance premium): shown before the customer pays. */
const isQuoted = (product) => product.supplier === 'xash' && product.raw?.kind === 'quoted';
const isMonthly = (product) => product.supplier === 'xash' && product.raw?.kind === 'monthly';

// ─── Pricing ─────────────────────────────────────────────────────────────────

/** Fee for `amount`: product fee if set, otherwise the category fee. */
function feeFor(product, amount) {
  const useProduct = product.fee_fixed != null || product.fee_percent != null;
  const fixed   = Number((useProduct ? product.fee_fixed : product.cat_fee_fixed) || 0);
  const percent = Number((useProduct ? product.fee_percent : product.cat_fee_percent) || 0);
  return Number((fixed + (Number(amount) * percent) / 100).toFixed(2));
}

/**
 * Allowed amount range for this product and customer.
 * @param {object} product        - from getSellable()
 * @param {boolean} isNewCustomer - no successful order yet
 */
function amountLimits(product, isNewCustomer) {
  const caps = [
    product.max_amount_override, product.max_amount, product.cat_max_amount,
    settings.maxOrderAmount(), isNewCustomer ? settings.newCustomerMaxAmount() : null,
  ].filter((v) => v != null).map(Number);
  return {
    // Our own floor: tiny airtime sales earn nothing, and Rechargely sends minimums like 0 or 0.01
    min: Math.max(Number(product.min_amount || 0), /AIRTIME/.test(product.category) ? 0.2 : 1),
    max: Math.min(...caps),
  };
}

module.exports = {
  normalise, sync, listCategories, listBillers, listProducts, getSellable,
  isQuoted, isMonthly, feeFor, amountLimits, titleCase, billerTitle, cleanName, CATEGORY_DEFAULTS, SELLING_CURRENCY,
};
