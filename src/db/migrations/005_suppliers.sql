-- 005_suppliers.sql
-- More than one supplier can fulfil orders: Rechargely (numeric product ids)
-- and Xash (text product codes). Each order remembers which one it was quoted by.

ALTER TABLE products
  ADD COLUMN IF NOT EXISTS supplier VARCHAR(20) NOT NULL DEFAULT 'rechargely',
  ADD COLUMN IF NOT EXISTS code     VARCHAR(80);   -- the supplier's own code, when it isn't the id
CREATE UNIQUE INDEX IF NOT EXISTS idx_products_supplier_code ON products(supplier, code) WHERE code IS NOT NULL;

-- Ids for products known only by code. Starts far above Rechargely's ids.
CREATE SEQUENCE IF NOT EXISTS product_code_id_seq AS INTEGER START 1000001;

ALTER TABLE transactions
  ADD COLUMN IF NOT EXISTS supplier VARCHAR(20) NOT NULL DEFAULT 'rechargely';

-- Xash error codes are words (RECIPIENT_INVALID), and its sales can be looked up again
ALTER TABLE fulfilment_attempts ALTER COLUMN response_code TYPE VARCHAR(60);
ALTER TABLE fulfilment_attempts DROP CONSTRAINT IF EXISTS fulfilment_attempts_step_check;
ALTER TABLE fulfilment_attempts ADD CONSTRAINT fulfilment_attempts_step_check
  CHECK (step IN ('PRE_AUTH','AUTH','CHECK'));
