-- Coupon update: more real-world coupon details.
-- Adds title, customer description, internal notes, start date, uses per customer,
-- first order only, minimum items, selected categories or products, storefront
-- visibility and display priority. Safe to run more than once. Existing coupons keep their data.
-- Run this in the Supabase SQL editor, or with: psql "$DATABASE_URL" -f backend/supabase/coupons-v3.sql

ALTER TABLE coupons ADD COLUMN IF NOT EXISTS title TEXT NOT NULL DEFAULT '';
ALTER TABLE coupons ADD COLUMN IF NOT EXISTS description TEXT NOT NULL DEFAULT '';
ALTER TABLE coupons ADD COLUMN IF NOT EXISTS notes TEXT NOT NULL DEFAULT '';
ALTER TABLE coupons ADD COLUMN IF NOT EXISTS starts_at DATE;
ALTER TABLE coupons ADD COLUMN IF NOT EXISTS per_customer_limit INTEGER;
ALTER TABLE coupons ADD COLUMN IF NOT EXISTS first_order_only BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE coupons ADD COLUMN IF NOT EXISTS min_items INTEGER NOT NULL DEFAULT 0;
ALTER TABLE coupons ADD COLUMN IF NOT EXISTS applies_to TEXT NOT NULL DEFAULT 'all';
ALTER TABLE coupons ADD COLUMN IF NOT EXISTS category_ids JSONB NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE coupons ADD COLUMN IF NOT EXISTS product_ids JSONB NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE coupons ADD COLUMN IF NOT EXISTS show_on_storefront BOOLEAN NOT NULL DEFAULT TRUE;
ALTER TABLE coupons ADD COLUMN IF NOT EXISTS priority INTEGER NOT NULL DEFAULT 0;

ALTER TABLE coupons DROP CONSTRAINT IF EXISTS coupons_applies_to_check;
ALTER TABLE coupons
  ADD CONSTRAINT coupons_applies_to_check CHECK (applies_to IN ('all', 'categories', 'products'));
