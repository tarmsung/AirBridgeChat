// src/modules/customers/customers.js
// Customers and the references they've used (meters, smartcards, numbers).

const db = require('../../shared/db');

/** Create or refresh a customer from an incoming WhatsApp message. */
async function upsert(whatsappNumber, displayName) {
  const { rows } = await db.query(
    `INSERT INTO customers (whatsapp_number, display_name) VALUES ($1, $2)
     ON CONFLICT (whatsapp_number) DO UPDATE
       SET display_name = COALESCE(EXCLUDED.display_name, customers.display_name), last_active_at = NOW()
     RETURNING id, is_blocked`,
    [whatsappNumber, displayName || null]);
  return rows[0];
}

/** True until the customer has one successful order. */
async function isNew(customerId) {
  const { rowCount } = await db.query(
    `SELECT 1 FROM transactions WHERE customer_id = $1 AND status = 'DISPATCHED' LIMIT 1`, [customerId]);
  return rowCount === 0;
}

/** Most recently used references for this category + biller (max 3, for buttons). */
async function savedReferences(customerId, category, biller) {
  const { rows } = await db.query(
    `SELECT reference, display_name FROM customer_references
     WHERE customer_id = $1 AND category = $2 AND biller = $3
     ORDER BY last_used_at DESC LIMIT 3`, [customerId, category, biller]);
  return rows;
}

async function saveReference(customerId, { category, biller, reference, displayName }) {
  await db.query(
    `INSERT INTO customer_references (customer_id, category, biller, reference, display_name)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (customer_id, category, biller, reference) DO UPDATE
       SET last_used_at = NOW(), display_name = COALESCE(EXCLUDED.display_name, customer_references.display_name)`,
    [customerId, category, biller, reference, displayName || null]);
}

/** Last EcoCash number this customer paid with. */
async function lastPayer(customerId) {
  const { rows } = await db.query(
    `SELECT payer_number FROM transactions WHERE customer_id = $1 AND payer_number IS NOT NULL
     ORDER BY created_at DESC LIMIT 1`, [customerId]);
  return rows[0]?.payer_number || null;
}

/** How this customer last actually paid: { method, payer }, or null. */
async function lastPayment(customerId) {
  const { rows } = await db.query(
    `SELECT payment_method AS method, payer_number AS payer FROM transactions
     WHERE customer_id = $1 AND paid_at IS NOT NULL ORDER BY paid_at DESC LIMIT 1`, [customerId]);
  return rows[0] || null;
}

/** Latest electricity order with a token, for the "token" command. */
async function lastToken(customerId) {
  const { rows } = await db.query(
    `SELECT product_name, bill_reference, receipt, dispatched_at FROM transactions
     WHERE customer_id = $1 AND status = 'DISPATCHED' AND receipt ? 'token'
     ORDER BY dispatched_at DESC LIMIT 1`, [customerId]);
  return rows[0] || null;
}

module.exports = { upsert, isNew, savedReferences, saveReference, lastPayer, lastPayment, lastToken };
