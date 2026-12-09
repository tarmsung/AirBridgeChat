// src/modules/catalogue/catalogue.js
// Products synced from Rechargely, with AirBridge's own switches and prices.
//
//  - sync(): copies GET /public/products/product/all into `products`. Sync
//    only writes Rechargely's fields; enabled/fees/limits/sort are yours.
//    New products arrive switched OFF; products missing from a sync are
//    marked available=false (hidden) rather than deleted.
//  - Only USD products are sold for now (EcoCash and the wallet are USD).
//
// Rechargely's product JSON shape is only partly known, so normalise() reads
// several possible field names. The raw product is always kept in `raw`.

const db = require('../../shared/db');
const { settings } = require('../../shared/config');
const { pick } = require('../fulfilment/rechargely');

const SELLING_CURRENCY = 'USD';

const upper = (v) => String(v ?? '').trim().toUpperCase();
const money = (v) => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Number(n.toFixed(2)) : null;
};

/** Map one raw Rechargely product to our columns (best effort). */
function normalise(raw) {
  const id = Number(pick(raw, ['productId', 'id']));
  const category = upper(pick(raw, ['category.code', 'category.name', 'categoryCode', 'category', 'productCategory']));
  const biller = upper(pick(raw, ['provider.name', 'provider.code', 'biller.name', 'billerName', 'providerName', 'provider', 'biller']));
  const name = String(pick(raw, ['name', 'productName', 'displayName', 'description']) || `Product ${id}`);
  const currency = upper(pick(raw, ['currency.code', 'currencyCode', 'currency']) || 'USD');
  const variable = pick(raw, ['metadata.variableAmount', 'metadata.allowCustomAmount', 'variableAmount', 'metadata.amountType']);
  const isVariable = variable === true || upper(variable) === 'VARIABLE' || upper(variable) === 'TRUE' || /AIRTIME/.test(category);
  const price = money(pick(raw, ['fixedAmount', 'metadata.fixedAmount', 'price', 'metadata.price', 'amount']));

  return {
    id, category, biller, name, currency,
    fixed_price: isVariable ? null : price,
    min_amount: money(pick(raw, ['metadata.minAmount', 'metadata.min', 'minAmount', 'minimumAmount'])),
    max_amount: money(pick(raw, ['metadata.maxAmount', 'metadata.max', 'maxAmount', 'maximumAmount'])),
    reference_label: pick(raw, ['metadata.referenceLabel', 'metadata.billReferenceLabel', 'referenceLabel']) || null,
  };
}

/**
 * Upsert the catalogue. `fetchProducts` is the Rechargely getProducts function.
 * @returns {Promise<{total, created, hidden}>}
 */
async function sync(fetchProducts) {
  const list = await fetchProducts();
  const products = list.map((raw) => ({ ...normalise(raw), raw }))
    .filter((p) => Number.isInteger(p.id) && p.id > 0 && p.category && p.biller);

  const client = await db.getClient();
  let created = 0;
  try {
    await client.query('BEGIN');
    for (const p of products) {
      const { rows } = await client.query(
        `INSERT INTO products (id, category, biller, name, currency, fixed_price, min_amount, max_amount,
                               reference_label, raw, available, synced_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,TRUE,NOW())
         ON CONFLICT (id) DO UPDATE SET
           category = EXCLUDED.category, biller = EXCLUDED.biller, name = EXCLUDED.name,
           currency = EXCLUDED.currency, fixed_price = EXCLUDED.fixed_price,
           min_amount = EXCLUDED.min_amount, max_amount = EXCLUDED.max_amount,
           reference_label = EXCLUDED.reference_label, raw = EXCLUDED.raw,
           available = TRUE, synced_at = NOW()
         RETURNING (xmax = 0) AS inserted`,
        [p.id, p.category, p.biller, p.name, p.currency, p.fixed_price, p.min_amount, p.max_amount,
          p.reference_label, JSON.stringify(p.raw)]);
      if (rows[0].inserted) created++;
      await client.query(
        `INSERT INTO category_settings (category, display_name) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
        [p.category, titleCase(p.category)]);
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
  return String(s).toLowerCase().replace(/[_-]+/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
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
    min: Number(product.min_amount || (/AIRTIME/.test(product.category) ? 0.5 : 1)),
    max: Math.min(...caps),
  };
}

module.exports = {
  normalise, sync, listCategories, listBillers, listProducts, getSellable,
  feeFor, amountLimits, titleCase, SELLING_CURRENCY,
};
