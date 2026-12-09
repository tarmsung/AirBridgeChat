-- 003_rechargely.sql
-- AirBridge becomes a WhatsApp storefront for Rechargely's catalogue.
--  * transactions become general orders (any category, any reference)
--  * new statuses for fulfilment through Rechargely
--  * products + category settings (synced catalogue, on/off, fees, limits)
--  * one USD wallet ledger replaces the three network floats
--  * fulfilment_attempts keeps every Rechargely request and raw response
--  * saved customer references (meters, smartcards, numbers)
-- Old airtime-only columns and float tables are kept for existing rows.

-- ─── Orders (transactions table) ─────────────────────────────────────────────
ALTER TABLE transactions
  ADD COLUMN IF NOT EXISTS category          VARCHAR(40),
  ADD COLUMN IF NOT EXISTS biller            VARCHAR(80),
  ADD COLUMN IF NOT EXISTS product_id        INTEGER,
  ADD COLUMN IF NOT EXISTS product_name      VARCHAR(200),
  ADD COLUMN IF NOT EXISTS bill_reference    VARCHAR(60),
  ADD COLUMN IF NOT EXISTS amount            NUMERIC(10,2),
  ADD COLUMN IF NOT EXISTS currency          VARCHAR(3) NOT NULL DEFAULT 'USD',
  ADD COLUMN IF NOT EXISTS customer_mobile   VARCHAR(20),
  ADD COLUMN IF NOT EXISTS biller_customer_name VARCHAR(200),
  ADD COLUMN IF NOT EXISTS rechargely_request_id VARCHAR(60),  -- requestId of the pre-auth whose token we hold
  ADD COLUMN IF NOT EXISTS pre_auth_token    TEXT,
  ADD COLUMN IF NOT EXISTS pre_auth_at       TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS fulfilment_ref    VARCHAR(120),
  ADD COLUMN IF NOT EXISTS receipt           JSONB,
  ADD COLUMN IF NOT EXISTS fulfilling_at     TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS expired_at        TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS review_note       TEXT,
  ADD COLUMN IF NOT EXISTS refund_ref        VARCHAR(120),
  ADD COLUMN IF NOT EXISTS refunded_at       TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS updated_at        TIMESTAMPTZ DEFAULT NOW();

-- Backfill old airtime rows into the general columns
UPDATE transactions SET
  category       = COALESCE(category, 'AIRTIME'),
  biller         = COALESCE(biller, destination_network),
  bill_reference = COALESCE(bill_reference, recipient_number),
  amount         = COALESCE(amount, airtime_amount),
  fulfilment_ref = COALESCE(fulfilment_ref, network_ref)
WHERE category IS NULL;

ALTER TABLE transactions
  ALTER COLUMN recipient_number    DROP NOT NULL,
  ALTER COLUMN destination_network DROP NOT NULL,
  ALTER COLUMN airtime_amount      DROP NOT NULL;

ALTER TABLE transactions DROP CONSTRAINT IF EXISTS transactions_destination_network_check;
ALTER TABLE transactions DROP CONSTRAINT IF EXISTS transactions_status_check;
ALTER TABLE transactions ADD CONSTRAINT transactions_status_check CHECK (status IN (
  'PENDING',      -- pre-auth passed, customer confirmed, EcoCash USSD sent
  'EXPIRED',      -- no payment in time
  'PAID',         -- EcoCash confirmed via status lookup
  'FULFILLING',   -- saved just before Rechargely auth is sent
  'DISPATCHED',   -- Rechargely auth 00; receipt sent
  'PROCESSING',   -- Rechargely 202 / code 68
  'NEEDS_REVIEW', -- auth outcome unknown; check Rechargely Transactions report
  'REFUND_DUE',   -- paid, definitely not fulfilled
  'REFUNDED',     -- EcoCash refunded (by hand for now)
  'FAILED',       -- EcoCash payment failed/cancelled (nothing to refund)
  'CONFIRMED'     -- legacy
));

CREATE INDEX IF NOT EXISTS idx_txn_status_created ON transactions(status, created_at);

-- ─── Catalogue ───────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS products (
  id               INTEGER PRIMARY KEY,          -- Rechargely productId
  category         VARCHAR(40)  NOT NULL,
  biller           VARCHAR(80)  NOT NULL,
  name             VARCHAR(200) NOT NULL,
  currency         VARCHAR(3)   NOT NULL DEFAULT 'USD',
  fixed_price      NUMERIC(10,2),                -- NULL = customer types the amount
  min_amount       NUMERIC(10,2),
  max_amount       NUMERIC(10,2),
  reference_label  VARCHAR(60),
  raw              JSONB        NOT NULL,        -- product exactly as Rechargely sent it
  available        BOOLEAN      NOT NULL DEFAULT TRUE,  -- present in the last sync
  -- AirBridge's own settings (never overwritten by sync)
  enabled          BOOLEAN      NOT NULL DEFAULT FALSE, -- off until you switch it on
  fee_fixed        NUMERIC(10,2),                -- NULL = use category fee
  fee_percent      NUMERIC(5,2),
  max_amount_override NUMERIC(10,2),
  sort_order       INTEGER      NOT NULL DEFAULT 100,
  synced_at        TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  created_at       TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_products_menu ON products(category, biller) WHERE enabled AND available;

CREATE TABLE IF NOT EXISTS category_settings (
  category      VARCHAR(40) PRIMARY KEY,
  display_name  VARCHAR(60),
  fee_fixed     NUMERIC(10,2) NOT NULL DEFAULT 0,
  fee_percent   NUMERIC(5,2)  NOT NULL DEFAULT 0,
  max_amount    NUMERIC(10,2),
  sort_order    INTEGER       NOT NULL DEFAULT 100
);

-- Carry the old airtime fees across (Econet free, others $0.10 → per product later)
INSERT INTO category_settings (category, display_name, fee_fixed, sort_order)
VALUES ('AIRTIME', 'Airtime', 0, 1)
ON CONFLICT (category) DO NOTHING;

-- ─── Wallet ledger (mirror of the Rechargely USD wallet) ─────────────────────
CREATE TABLE IF NOT EXISTS wallet_accounts (
  currency        VARCHAR(3) PRIMARY KEY,
  balance         NUMERIC(12,2) NOT NULL DEFAULT 0,
  low_water_mark  NUMERIC(12,2) NOT NULL DEFAULT 50,
  updated_at      TIMESTAMPTZ   NOT NULL DEFAULT NOW()
);
INSERT INTO wallet_accounts (currency) VALUES ('USD') ON CONFLICT DO NOTHING;

CREATE TABLE IF NOT EXISTS wallet_ledger (
  id             BIGSERIAL PRIMARY KEY,
  currency       VARCHAR(3)    NOT NULL REFERENCES wallet_accounts(currency),
  entry_type     VARCHAR(20)   NOT NULL CHECK (entry_type IN ('TOPUP','DEBIT','REVERSAL','ADJUSTMENT')),
  amount         NUMERIC(12,2) NOT NULL,   -- signed: debits negative
  balance_after  NUMERIC(12,2) NOT NULL,
  transaction_id UUID REFERENCES transactions(id),
  reference      VARCHAR(120)  NOT NULL UNIQUE,  -- idempotency: one entry per reference
  note           TEXT,
  created_at     TIMESTAMPTZ   NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_wallet_ledger_txn ON wallet_ledger(transaction_id);

-- ─── Every Rechargely call, with the raw response ────────────────────────────
CREATE TABLE IF NOT EXISTS fulfilment_attempts (
  id              BIGSERIAL PRIMARY KEY,
  transaction_id  UUID REFERENCES transactions(id),
  request_id      VARCHAR(60)  NOT NULL,
  step            VARCHAR(20)  NOT NULL CHECK (step IN ('PRE_AUTH','AUTH')),
  outcome         VARCHAR(20)  NOT NULL,
  http_status     INTEGER,
  response_code   VARCHAR(10),
  livemode        BOOLEAN,
  request         JSONB,
  response        JSONB,
  error           TEXT,
  duration_ms     INTEGER,
  created_at      TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_fa_request ON fulfilment_attempts(request_id);
CREATE INDEX IF NOT EXISTS idx_fa_txn     ON fulfilment_attempts(transaction_id);

-- ─── Saved references ────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS customer_references (
  id            BIGSERIAL PRIMARY KEY,
  customer_id   UUID         NOT NULL REFERENCES customers(id),
  category      VARCHAR(40)  NOT NULL,
  biller        VARCHAR(80)  NOT NULL,
  reference     VARCHAR(60)  NOT NULL,
  display_name  VARCHAR(200),               -- name the biller returned
  last_used_at  TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  UNIQUE (customer_id, category, biller, reference)
);
