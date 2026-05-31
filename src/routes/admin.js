// src/routes/admin.js
// Admin API routes — protected by X-Admin-Key middleware.
//
// Available endpoints:
//  POST /admin/float/topup    — Credit a network float account
//  GET  /admin/float/balances — View all float balances
//  GET  /admin/transactions   — Recent transactions (paginated)

const express      = require('express');
const db           = require('../db');
const { creditFloat, getAllBalances, getZone } = require('../services/floatManager');
const { sendWhatsAppMessage } = require('../services/alertService');

const router = express.Router();

// ─── Auth middleware ──────────────────────────────────────────────────────────

function requireAdminKey(req, res, next) {
  const key = req.headers['x-admin-key'];
  if (!key || key !== process.env.ADMIN_API_KEY) {
    return res.status(401).json({ error: 'Unauthorised' });
  }
  next();
}

router.use(requireAdminKey);

// ─── POST /admin/float/topup ──────────────────────────────────────────────────

/**
 * Credit a float account.
 * Body: { network: "ECONET"|"NETONE"|"TELECEL", amount: number, reference: string }
 */
router.post('/float/topup', async (req, res) => {
  const { network, amount, reference } = req.body || {};

  if (!['ECONET', 'NETONE', 'TELECEL'].includes(network)) {
    return res.status(400).json({ error: 'network must be ECONET, NETONE, or TELECEL' });
  }

  const parsedAmount = parseFloat(amount);
  if (isNaN(parsedAmount) || parsedAmount <= 0) {
    return res.status(400).json({ error: 'amount must be a positive number' });
  }

  if (!reference) {
    return res.status(400).json({ error: 'reference is required' });
  }

  try {
    await creditFloat({
      network,
      amount:       parsedAmount,
      movementType: 'TOPUP',
      reference,
    });

    const balances = await getAllBalances();
    const updated  = balances.find((b) => b.network === network);
    const zone     = getZone(updated);

    // Notify ops of topup
    await sendWhatsAppMessage(
      process.env.OPS_WHATSAPP_NUMBER,
      `✅ Float TOPUP\nNetwork: ${network}\nAmount: $${parsedAmount.toFixed(2)}\nNew balance: $${Number(updated.current_balance).toFixed(2)}\nZone: ${zone}\nRef: ${reference}`
    );

    return res.json({
      success:    true,
      network,
      newBalance: Number(updated.current_balance),
      zone,
    });
  } catch (err) {
    console.error('[Admin] Float topup error:', err.message);
    return res.status(500).json({ error: 'Internal server error' });
  }
});

// ─── GET /admin/float/balances ────────────────────────────────────────────────

router.get('/float/balances', async (req, res) => {
  try {
    const balances = await getAllBalances();
    const result   = balances.map((b) => ({
      ...b,
      current_balance: Number(b.current_balance),
      low_water_mark:  Number(b.low_water_mark),
      zone:            getZone(b),
    }));
    return res.json({ balances: result });
  } catch (err) {
    console.error('[Admin] Balance query error:', err.message);
    return res.status(500).json({ error: 'Internal server error' });
  }
});

// ─── GET /admin/transactions ──────────────────────────────────────────────────

/**
 * Paginated recent transaction list.
 * Query params: ?limit=20&offset=0&status=PENDING
 */
router.get('/transactions', async (req, res) => {
  const limit  = Math.min(parseInt(req.query.limit  || '20', 10), 100);
  const offset = parseInt(req.query.offset || '0', 10);
  const status = req.query.status || null;

  const conditions = status ? `WHERE t.status = $3` : '';
  const params     = status ? [limit, offset, status] : [limit, offset];

  try {
    const { rows } = await db.query(
      `SELECT t.id, t.merchant_ref, t.recipient_number, t.destination_network,
              t.airtime_amount, t.total_charge, t.status,
              t.created_at, t.paid_at, t.dispatched_at, t.failed_at,
              c.whatsapp_number
       FROM transactions t
       JOIN customers c ON c.id = t.customer_id
       ${conditions}
       ORDER BY t.created_at DESC
       LIMIT $1 OFFSET $2`,
      params
    );
    return res.json({ transactions: rows, limit, offset });
  } catch (err) {
    console.error('[Admin] Transaction query error:', err.message);
    return res.status(500).json({ error: 'Internal server error' });
  }
});

// ─── GET /admin/dashboard ─────────────────────────────────────────────────────

router.get('/dashboard', async (req, res) => {
  try {
    const [floatRows, statsRows] = await Promise.all([
      getAllBalances(),
      db.query(`
        SELECT
          COUNT(*) FILTER (WHERE status = 'PENDING')    AS pending,
          COUNT(*) FILTER (WHERE status = 'PAID')       AS paid,
          COUNT(*) FILTER (WHERE status = 'DISPATCHED') AS dispatched,
          COUNT(*) FILTER (WHERE status = 'FAILED')     AS failed,
          COUNT(*) FILTER (WHERE created_at > NOW() - INTERVAL '24 hours') AS last_24h,
          COALESCE(SUM(airtime_amount) FILTER (WHERE status = 'DISPATCHED'), 0) AS total_dispatched_usd
        FROM transactions
      `),
    ]);

    return res.json({
      floats: floatRows.map((b) => ({
        ...b,
        current_balance: Number(b.current_balance),
        low_water_mark:  Number(b.low_water_mark),
        zone:            getZone(b),
      })),
      stats: statsRows.rows[0],
    });
  } catch (err) {
    console.error('[Admin] Dashboard error:', err.message);
    return res.status(500).json({ error: 'Internal server error' });
  }
});

module.exports = router;
