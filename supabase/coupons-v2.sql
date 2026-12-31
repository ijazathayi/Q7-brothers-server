-- Coupon update: free shipping coupons, maximum discount cap and spend-more slabs.
-- Safe to run more than once. Existing coupons keep their data.
-- Run this in the Supabase SQL editor, or with: psql "$DATABASE_URL" -f backend/supabase/coupons-v2.sql

ALTER TABLE coupons ADD COLUMN IF NOT EXISTS max_discount NUMERIC(10, 2);
ALTER TABLE coupons ADD COLUMN IF NOT EXISTS tiers JSONB NOT NULL DEFAULT '[]'::jsonb;

ALTER TABLE coupons DROP CONSTRAINT IF EXISTS coupons_type_check;
ALTER TABLE coupons
  ADD CONSTRAINT coupons_type_check CHECK (type IN ('percent', 'fixed', 'shipping'));
