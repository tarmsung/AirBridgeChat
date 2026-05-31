-- ============================================================
-- AirBridge Initial Migration  001_initial.sql
-- Run: psql $DATABASE_URL -f src/db/migrations/001_initial.sql
-- ============================================================

CREATE EXTENSION IF NOT EXISTS "pgcrypto";

-- ─── Customers ───────────────────────────────────────────────────────────────
-- One row per unique WhatsApp sender.  whatsapp_number stored in E.164 format
-- without the leading +  e.g. 2637XXXXXXXX
CREATE TABLE IF NOT EXISTS customers (
  id                UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  whatsapp_number   VARCHAR(20) UNIQUE NOT NULL,
  display_name      VARCHAR(100),
  is_blocked        BOOLEAN     DEFAULT FALSE,
  created_at        TIMESTAMPTZ DEFAULT NOW(),
  last_active_at    TIMESTAMPTZ DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_customers_whatsapp ON customers(whatsapp_number);

-- ─── Transactions ────────────────────────────────────────────────────────────
-- Central ledger row for every airtime purchase attempt.
-- merchant_ref is the idempotency key we generate and send to EcoCash.
CREATE TABLE IF NOT EXISTS transactions (
  id                   UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id          UUID        NOT NULL REFERENCES customers(id),
  merchant_ref         VARCHAR(50) UNIQUE NOT NULL,
  ecocash_ref          VARCHAR(100),           -- ref returned by EcoCash on success
  network_ref          VARCHAR(100),           -- ref returned by network recharge API
  recipient_number     VARCHAR(20) NOT NULL,
  destination_network  VARCHAR(20) NOT NULL
                         CHECK (destination_network IN ('ECONET','NETONE','TELECEL')),
  airtime_amount       NUMERIC(10,2) NOT NULL,
  platform_fee         NUMERIC(10,2) NOT NULL DEFAULT 0.00,
  total_charge         NUMERIC(10,2) NOT NULL,
  status               VARCHAR(20) NOT NULL DEFAULT 'PENDING'
                         CHECK (status IN
                           ('PENDING','PAID','DISPATCHED','CONFIRMED','FAILED','REFUNDED')),
  created_at           TIMESTAMPTZ DEFAULT NOW(),
  paid_at              TIMESTAMPTZ,
  dispatched_at        TIMESTAMPTZ,
  failed_at            TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_txn_merchant_ref ON transactions(merchant_ref);
CREATE INDEX IF NOT EXISTS idx_txn_customer_id  ON transactions(customer_id);
CREATE INDEX IF NOT EXISTS idx_txn_status       ON transactions(status);
CREATE INDEX IF NOT EXISTS idx_txn_created_at   ON transactions(created_at DESC);

-- ─── Audit Log ───────────────────────────────────────────────────────────────
-- Immutable append-only log of every status transition.
-- triggered_by identifies the component that caused the change.
CREATE TABLE IF NOT EXISTS transaction_audit_log (
  id              UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  transaction_id  UUID        NOT NULL REFERENCES transactions(id),
  from_status     VARCHAR(20),
  to_status       VARCHAR(20) NOT NULL,
  triggered_by    VARCHAR(50) NOT NULL,
  metadata        JSONB,
  changed_at      TIMESTAMPTZ DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_audit_txn ON transaction_audit_log(transaction_id);

-- ─── Float Accounts ──────────────────────────────────────────────────────────
-- One row per network.  current_balance is the usable prepaid airtime float.
-- low_water_mark triggers ops alerts.
CREATE TABLE IF NOT EXISTS float_accounts (
  id                  UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  network             VARCHAR(20) UNIQUE NOT NULL
                        CHECK (network IN ('ECONET','NETONE','TELECEL')),
  current_balance     NUMERIC(10,2) NOT NULL DEFAULT 0.00,
  low_water_mark      NUMERIC(10,2) NOT NULL DEFAULT 30.00,
  last_topped_up_at   TIMESTAMPTZ,
  updated_at          TIMESTAMPTZ DEFAULT NOW()
);
-- Seed one row per network so the application always has a row to lock
INSERT INTO float_accounts (network) VALUES ('ECONET'),('NETONE'),('TELECEL')
  ON CONFLICT (network) DO NOTHING;

-- ─── Float Movements ─────────────────────────────────────────────────────────
-- Ledger of every debit/topup/refund against a float account.
CREATE TABLE IF NOT EXISTS float_movements (
  id                UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  float_account_id  UUID        NOT NULL REFERENCES float_accounts(id),
  transaction_id    UUID        REFERENCES transactions(id),
  movement_type     VARCHAR(20) NOT NULL
                      CHECK (movement_type IN ('DEBIT','TOPUP','REFUND')),
  amount            NUMERIC(10,2) NOT NULL,
  balance_after     NUMERIC(10,2) NOT NULL,
  reference         VARCHAR(100),
  created_at        TIMESTAMPTZ DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_float_mvmt_account ON float_movements(float_account_id);
CREATE INDEX IF NOT EXISTS idx_float_mvmt_txn     ON float_movements(transaction_id);

-- ─── debit_float() ───────────────────────────────────────────────────────────
-- Atomically deducts p_amount from the named network's float using a
-- FOR UPDATE row-level lock.  Returns FALSE if insufficient balance so the
-- caller can handle without raising an exception and blocking the queue.
CREATE OR REPLACE FUNCTION debit_float(
  p_network        VARCHAR,
  p_amount         NUMERIC,
  p_transaction_id UUID,
  p_reference      VARCHAR
) RETURNS BOOLEAN AS $$
DECLARE
  v_account      float_accounts%ROWTYPE;
  v_new_balance  NUMERIC;
BEGIN
  -- Lock the row for the duration of this transaction to prevent
  -- concurrent debits from double-spending the same float balance.
  SELECT * INTO v_account FROM float_accounts
  WHERE network = p_network FOR UPDATE;

  -- Insufficient funds — caller should retry or escalate
  IF v_account.current_balance < p_amount THEN
    RETURN FALSE;
  END IF;

  v_new_balance := v_account.current_balance - p_amount;

  UPDATE float_accounts
  SET current_balance = v_new_balance, updated_at = NOW()
  WHERE network = p_network;

  -- Record the movement for audit/reconciliation
  INSERT INTO float_movements
    (float_account_id, transaction_id, movement_type, amount, balance_after, reference)
  VALUES
    (v_account.id, p_transaction_id, 'DEBIT', p_amount, v_new_balance, p_reference);

  RETURN TRUE;
END;
$$ LANGUAGE plpgsql;
