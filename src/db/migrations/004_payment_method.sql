-- 004_payment_method.sql
-- How the customer chose to pay, which gateway handled it, and the
-- gateway's own reference. Older orders were all EcoCash Direct.
ALTER TABLE transactions ADD COLUMN IF NOT EXISTS payment_method   VARCHAR(20)  NOT NULL DEFAULT 'ECOCASH';
ALTER TABLE transactions ADD COLUMN IF NOT EXISTS payment_provider VARCHAR(20)  NOT NULL DEFAULT 'ecocash';
ALTER TABLE transactions ADD COLUMN IF NOT EXISTS payment_ref      VARCHAR(100);
