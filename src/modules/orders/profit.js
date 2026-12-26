// src/modules/orders/profit.js
// What we earned: what customers paid, minus what the supplier charged us.
// Xash has no commission report. Its discount comes off each sale's price
// (total_debit), which is saved with the order's supplier answers.

const db = require('../../shared/db');

/**
 * Delivered orders since a moment.
 * @param {string} sinceSql - SQL expression for the start; never user input
 * @returns {Promise<{orders, sales, cost, profit, unknown}>} `unknown` counts delivered
 *   orders whose cost we don't have (Rechargely); they are left out of the money
 */
async function since(sinceSql) {
  const { rows } = await db.query(
    `SELECT COUNT(cost)::int AS orders, COUNT(*) FILTER (WHERE cost IS NULL)::int AS unknown,
            COALESCE(SUM(total_charge) FILTER (WHERE cost IS NOT NULL), 0) AS sales, COALESCE(SUM(cost), 0) AS cost
     FROM (
       SELECT t.total_charge, (
         SELECT COALESCE(a.response->'data'->>'total_debit', a.response->'data'->0->>'total_debit')::numeric
         FROM fulfilment_attempts a
         WHERE a.transaction_id = t.id AND a.step IN ('AUTH','CHECK')
           AND COALESCE(a.response->'data'->>'total_debit', a.response->'data'->0->>'total_debit') IS NOT NULL
         ORDER BY a.id DESC LIMIT 1) AS cost
       FROM transactions t WHERE t.status = 'DISPATCHED' AND t.dispatched_at >= ${sinceSql}) d`);
  const r = rows[0];
  const sales = Number(r.sales); const cost = Number(r.cost);
  return { orders: r.orders, sales, cost, profit: Number((sales - cost).toFixed(2)), unknown: r.unknown };
}

const lastDay = () => since(`NOW() - INTERVAL '24 hours'`);
const thisMonth = () => since(`date_trunc('month', NOW() AT TIME ZONE 'Africa/Harare') AT TIME ZONE 'Africa/Harare'`);

module.exports = { lastDay, thisMonth };
