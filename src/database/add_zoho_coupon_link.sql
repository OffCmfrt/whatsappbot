-- ============================================================
-- Return-Coupon ↔ Credit-Note Reconciliation Link
-- Adds coupon_code and coupon_value to zoho_returns so that the
-- /send-notification handler can record which Shopify discount code
-- was issued against each credit note, enabling a direct join to the
-- new order that later redeemed it (via zoho_sync_log discount_codes).
--
-- Safe to re-run. initializeZohoTables() applies the same two columns
-- at boot; this file is for hand-running in the Supabase SQL editor
-- when a redeploy is not available.
-- ============================================================

ALTER TABLE zoho_returns ADD COLUMN IF NOT EXISTS coupon_code TEXT;
ALTER TABLE zoho_returns ADD COLUMN IF NOT EXISTS coupon_value NUMERIC(12,2);

-- Index used by both the send-notification UPDATE (coupon_code IS NULL
-- predicate) and the reconciliation script's join.
CREATE INDEX IF NOT EXISTS idx_zoho_returns_coupon ON zoho_returns(coupon_code);
