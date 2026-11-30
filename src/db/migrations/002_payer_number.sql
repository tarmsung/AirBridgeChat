-- 002_payer_number.sql
-- Store the EcoCash number that was asked to pay. It can differ from the
-- customer's WhatsApp number, and the EcoCash status lookup needs it to
-- verify a callback.
ALTER TABLE transactions ADD COLUMN IF NOT EXISTS payer_number VARCHAR(20);
