-- Q7 Brothers E-Commerce — Supabase (PostgreSQL) Schema
-- Run this in Supabase Dashboard -> SQL Editor -> New Query

-- Accounts live in Supabase Auth (Authentication > Users). Email + password is the login method.
-- public.users holds the profile. phone is the unique ID of a customer (format +<country><number>).
CREATE TABLE IF NOT EXISTS users (
  id BIGSERIAL PRIMARY KEY,
  auth_user_id UUID UNIQUE,
  name TEXT NOT NULL,
  email TEXT NOT NULL UNIQUE,
  password_hash TEXT,
  phone TEXT DEFAULT '',
  role TEXT NOT NULL DEFAULT 'customer' CHECK (role IN ('customer', 'admin', 'developer', 'admin,developer')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS categories (
  id BIGSERIAL PRIMARY KEY,
  name TEXT NOT NULL,
  slug TEXT NOT NULL UNIQUE,
  description TEXT DEFAULT '',
  image_url TEXT DEFAULT '',
  sort_order INTEGER NOT NULL DEFAULT 0,
  active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS products (
  id BIGSERIAL PRIMARY KEY,
  sku TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  slug TEXT NOT NULL UNIQUE,
  category_id BIGINT REFERENCES categories(id) ON DELETE SET NULL,
  description TEXT DEFAULT '',
  material TEXT DEFAULT '100% Combed Ring-Spun Cotton',
  fit TEXT DEFAULT 'Regular Fit',
  price NUMERIC(10, 2) NOT NULL DEFAULT 0,
  compare_price NUMERIC(10, 2),
  badge TEXT DEFAULT '',
  sizes_json JSONB NOT NULL DEFAULT '["S","M","L","XL","XXL"]'::jsonb,
  colors_json JSONB NOT NULL DEFAULT '[{"name":"Obsidian Black","hex":"#111111"}]'::jsonb,
  stock_qty INTEGER NOT NULL DEFAULT 0,
  low_stock_threshold INTEGER NOT NULL DEFAULT 10,
  featured BOOLEAN NOT NULL DEFAULT FALSE,
  active BOOLEAN NOT NULL DEFAULT TRUE,
  rating NUMERIC(3, 2) NOT NULL DEFAULT 0,
  review_count INTEGER NOT NULL DEFAULT 0,
  image_url TEXT DEFAULT '',
  gallery_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS reviews (
  id BIGSERIAL PRIMARY KEY,
  product_id BIGINT NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  user_id BIGINT REFERENCES users(id) ON DELETE SET NULL,
  customer_name TEXT NOT NULL,
  rating INTEGER NOT NULL CHECK (rating >= 1 AND rating <= 5),
  title TEXT DEFAULT '',
  comment TEXT NOT NULL,
  verified_purchase BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS coupons (
  id BIGSERIAL PRIMARY KEY,
  code TEXT NOT NULL UNIQUE,
  type TEXT NOT NULL DEFAULT 'percent' CHECK (type IN ('percent', 'fixed', 'shipping')),
  value NUMERIC(10, 2) NOT NULL,
  min_order NUMERIC(10, 2) NOT NULL DEFAULT 0,
  max_discount NUMERIC(10, 2),
  tiers JSONB NOT NULL DEFAULT '[]'::jsonb,
  max_uses INTEGER,
  used_count INTEGER NOT NULL DEFAULT 0,
  title TEXT NOT NULL DEFAULT '',
  description TEXT NOT NULL DEFAULT '',
  notes TEXT NOT NULL DEFAULT '',
  starts_at DATE,
  per_customer_limit INTEGER,
  first_order_only BOOLEAN NOT NULL DEFAULT FALSE,
  min_items INTEGER NOT NULL DEFAULT 0,
  applies_to TEXT NOT NULL DEFAULT 'all' CHECK (applies_to IN ('all', 'categories', 'products')),
  category_ids JSONB NOT NULL DEFAULT '[]'::jsonb,
  product_ids JSONB NOT NULL DEFAULT '[]'::jsonb,
  show_on_storefront BOOLEAN NOT NULL DEFAULT TRUE,
  priority INTEGER NOT NULL DEFAULT 0,
  active BOOLEAN NOT NULL DEFAULT TRUE,
  expires_at DATE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS orders (
  id BIGSERIAL PRIMARY KEY,
  order_number TEXT NOT NULL UNIQUE,
  customer_id BIGINT REFERENCES users(id) ON DELETE SET NULL,
  customer_name TEXT NOT NULL,
  email TEXT NOT NULL,
  phone TEXT NOT NULL,
  address TEXT NOT NULL,
  city TEXT NOT NULL,
  state TEXT NOT NULL,
  postal_code TEXT NOT NULL,
  payment_method TEXT NOT NULL DEFAULT 'COD',
  subtotal NUMERIC(10, 2) NOT NULL,
  discount NUMERIC(10, 2) NOT NULL DEFAULT 0,
  shipping NUMERIC(10, 2) NOT NULL DEFAULT 0,
  tax NUMERIC(10, 2) NOT NULL DEFAULT 0,
  total NUMERIC(10, 2) NOT NULL,
  coupon_code TEXT DEFAULT '',
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','confirmed','packed','shipped','delivered','cancelled')),
  notes TEXT DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS order_items (
  id BIGSERIAL PRIMARY KEY,
  order_id BIGINT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  product_id BIGINT REFERENCES products(id) ON DELETE SET NULL,
  product_name TEXT NOT NULL,
  sku TEXT DEFAULT '',
  size TEXT DEFAULT 'M',
  color TEXT DEFAULT '',
  qty INTEGER NOT NULL,
  unit_price NUMERIC(10, 2) NOT NULL,
  line_total NUMERIC(10, 2) NOT NULL,
  image_url TEXT DEFAULT ''
);

CREATE TABLE IF NOT EXISTS banners (
  id BIGSERIAL PRIMARY KEY,
  title TEXT NOT NULL,
  subtitle TEXT DEFAULT '',
  badge TEXT DEFAULT '',
  cta_text TEXT DEFAULT 'Shop Now',
  cta_link TEXT DEFAULT '#catalog',
  image_url TEXT DEFAULT '',
  placement TEXT NOT NULL DEFAULT 'hero',
  sort_order INTEGER NOT NULL DEFAULT 0,
  active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS storefront_settings (
  key TEXT PRIMARY KEY,
  value_json JSONB NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS subscribers (
  id BIGSERIAL PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS audit_logs (
  id BIGSERIAL PRIMARY KEY,
  admin_email TEXT NOT NULL,
  action TEXT NOT NULL,
  entity TEXT NOT NULL,
  entity_id TEXT DEFAULT '',
  details TEXT DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_products_category ON products(category_id);
CREATE INDEX IF NOT EXISTS idx_products_active ON products(active);
CREATE INDEX IF NOT EXISTS idx_orders_status ON orders(status);
CREATE INDEX IF NOT EXISTS idx_orders_email ON orders(LOWER(email));
CREATE INDEX IF NOT EXISTS idx_reviews_product ON reviews(product_id);

-- Migration for existing databases (safe to run again). The backend also runs these on start.
ALTER TABLE users ADD COLUMN IF NOT EXISTS auth_user_id UUID UNIQUE;
ALTER TABLE users ALTER COLUMN password_hash DROP NOT NULL;
UPDATE users SET phone = regexp_replace(phone, '[^0-9+]', '', 'g')
  WHERE phone IS NOT NULL AND phone <> '' AND phone ~ '[^0-9+]';
CREATE UNIQUE INDEX IF NOT EXISTS idx_users_email_lower ON users (LOWER(email));
CREATE UNIQUE INDEX IF NOT EXISTS idx_users_phone_unique ON users (phone)
  WHERE phone IS NOT NULL AND phone <> '';
ALTER TABLE users DROP CONSTRAINT IF EXISTS users_role_check;
ALTER TABLE users ADD CONSTRAINT users_role_check CHECK (role IN ('customer', 'admin', 'developer', 'admin,developer'));

-- Q7 Brothers E-Commerce — Supabase (PostgreSQL) Seed Data
-- Run AFTER backend/supabase/schema.sql in Supabase Dashboard -> SQL Editor

-- Categories
INSERT INTO categories (name, slug, description, image_url, sort_order, active) VALUES
  ('Premium T-Shirts', 't-shirts', 'Heavyweight combed cotton tees built for bold everyday style.', '/uploads/prod-obsidian-tee.jpg', 1, TRUE),
  ('Exclusive Jerseys', 'jerseys', 'Breathable performance-cut jerseys inspired by street & match culture.', '/uploads/prod-striker-jersey.jpg', 2, TRUE),
  ('Oversized Drops', 'oversized', 'Relaxed drop-shoulder silhouettes with signature Q7 gold detailing.', '/uploads/prod-oversized-gold.jpg', 3, TRUE),
  ('Graphic Editions', 'graphic', 'Limited-run crown & crest prints crafted for standout attitude.', '/uploads/prod-graphic-cream.jpg', 4, TRUE)
ON CONFLICT (slug) DO NOTHING;

-- Products
INSERT INTO products (sku, name, slug, category_id, description, material, fit, price, compare_price, badge, sizes_json, colors_json, stock_qty, low_stock_threshold, featured, active, rating, review_count, image_url, gallery_json)
SELECT
  'Q7-TS-001', 'Q7 Crown Obsidian Tee', 'q7-crown-obsidian-tee', c.id,
  'Our flagship black tee featuring the embroidered golden Q7 Brothers crown crest on the chest and crisp sleeve mark. Cut from 240 GSM bio-washed cotton for structured drape and all-day comfort.',
  '100% Combed Bio-Washed Cotton (240 GSM)', 'Regular Tailored Fit',
  899, 1299, 'BESTSELLER',
  '["S","M","L","XL","XXL"]'::jsonb,
  '[{"name":"Obsidian Black","hex":"#111111"},{"name":"Charcoal Slate","hex":"#2B2B2E"}]'::jsonb,
  48, 10, TRUE, TRUE, 4.9, 3,
  '/uploads/prod-obsidian-tee.jpg', '["/uploads/prod-obsidian-tee.jpg"]'::jsonb
FROM categories c WHERE c.slug = 't-shirts'
ON CONFLICT (sku) DO NOTHING;

INSERT INTO products (sku, name, slug, category_id, description, material, fit, price, compare_price, badge, sizes_json, colors_json, stock_qty, low_stock_threshold, featured, active, rating, review_count, image_url, gallery_json)
SELECT
  'Q7-JR-002', 'Q7 Striker Monochromatic Jersey', 'q7-striker-monochromatic-jersey', c.id,
  'High-impact vertical monochrome stripes accented with razor gold brush strokes and the iconic Q7 Brothers crest. Engineered with sweat-wicking micro-mesh fabric for street or pitch.',
  'Poly-Dry Micro Mesh (180 GSM)', 'Athletic Fit',
  1199, 1699, 'LIMITED',
  '["S","M","L","XL","XXL"]'::jsonb,
  '[{"name":"Black / White / Gold","hex":"#1A1A1A"}]'::jsonb,
  32, 8, TRUE, TRUE, 4.9, 2,
  '/uploads/prod-striker-jersey.jpg', '["/uploads/prod-striker-jersey.jpg"]'::jsonb
FROM categories c WHERE c.slug = 'jerseys'
ON CONFLICT (sku) DO NOTHING;

INSERT INTO products (sku, name, slug, category_id, description, material, fit, price, compare_price, badge, sizes_json, colors_json, stock_qty, low_stock_threshold, featured, active, rating, review_count, image_url, gallery_json)
SELECT
  'Q7-OV-003', 'Q7 Gold Crest Oversized Tee', 'q7-gold-crest-oversized-tee', c.id,
  'Drop-shoulder heavyweight streetwear tee finished with a metallic gold back print and minimalist chest Q7 monogram. Built to layer cleanly or stand alone with attitude.',
  'Heavyweight French Terry Cotton (260 GSM)', 'Oversized Drop Shoulder',
  1099, 1499, 'NEW',
  '["S","M","L","XL"]'::jsonb,
  '[{"name":"Jet Black","hex":"#0D0D0D"},{"name":"Royal Gold Trim","hex":"#D4AF37"}]'::jsonb,
  24, 8, TRUE, TRUE, 4.8, 1,
  '/uploads/prod-oversized-gold.jpg', '["/uploads/prod-oversized-gold.jpg"]'::jsonb
FROM categories c WHERE c.slug = 'oversized'
ON CONFLICT (sku) DO NOTHING;

INSERT INTO products (sku, name, slug, category_id, description, material, fit, price, compare_price, badge, sizes_json, colors_json, stock_qty, low_stock_threshold, featured, active, rating, review_count, image_url, gallery_json)
SELECT
  'Q7-GR-004', 'Q7 Heritage Ivory Graphic Tee', 'q7-heritage-ivory-graphic-tee', c.id,
  'Warm ivory heavyweight tee contrasted with bold black & gold Q7 Brothers typography across the chest. Pre-shrunk and enzyme-washed for a buttery soft hand feel.',
  '100% Ring-Spun Cotton (220 GSM)', 'Relaxed Fit',
  949, 1349, 'SALE',
  '["S","M","L","XL","XXL"]'::jsonb,
  '[{"name":"Ivory Cream","hex":"#F0ECE2"},{"name":"Jet Black","hex":"#111111"}]'::jsonb,
  19, 8, TRUE, TRUE, 4.7, 1,
  '/uploads/prod-graphic-cream.jpg', '["/uploads/prod-graphic-cream.jpg"]'::jsonb
FROM categories c WHERE c.slug = 'graphic'
ON CONFLICT (sku) DO NOTHING;

INSERT INTO products (sku, name, slug, category_id, description, material, fit, price, compare_price, badge, sizes_json, colors_json, stock_qty, low_stock_threshold, featured, active, rating, review_count, image_url, gallery_json)
SELECT
  'Q7-JR-005', 'Q7 Midnight Gold Match Jersey', 'q7-midnight-gold-match-jersey', c.id,
  'Stealth black match-cut jersey with subtle jacquard texture, ribbed collar, and radiant gold trim. Number 7 detailing on the sleeve honors the Q7 Brotherhood.',
  'Breathable Aero-Knit Polyester (190 GSM)', 'Athletic Tapered Fit',
  1299, 1799, 'NEW',
  '["S","M","L","XL","XXL"]'::jsonb,
  '[{"name":"Midnight Gold","hex":"#141414"}]'::jsonb,
  7, 10, TRUE, TRUE, 5.0, 1,
  '/uploads/prod-midnight-jersey.jpg', '["/uploads/prod-midnight-jersey.jpg"]'::jsonb
FROM categories c WHERE c.slug = 'jerseys'
ON CONFLICT (sku) DO NOTHING;

INSERT INTO products (sku, name, slug, category_id, description, material, fit, price, compare_price, badge, sizes_json, colors_json, stock_qty, low_stock_threshold, featured, active, rating, review_count, image_url, gallery_json)
SELECT
  'Q7-TS-006', 'Q7 Essential Charcoal Crew Tee', 'q7-essential-charcoal-crew-tee', c.id,
  'Clean daily staple in deep charcoal with tonal Q7 woven hem tag and reinforced rib neckline that keeps its shape wash after wash.',
  '100% Combed Cotton (210 GSM)', 'Regular Fit',
  699, 999, '',
  '["XS","S","M","L","XL","XXL"]'::jsonb,
  '[{"name":"Charcoal","hex":"#33363A"},{"name":"Obsidian Black","hex":"#111111"},{"name":"Pure White","hex":"#F5F5F5"}]'::jsonb,
  64, 12, FALSE, TRUE, 4.6, 1,
  '/uploads/prod-charcoal-tee.jpg', '["/uploads/prod-charcoal-tee.jpg"]'::jsonb
FROM categories c WHERE c.slug = 't-shirts'
ON CONFLICT (sku) DO NOTHING;

-- Coupons
INSERT INTO coupons (code, type, value, min_order, max_uses, used_count, active, expires_at) VALUES
  ('Q7FIRST', 'percent', 15, 799, 500, 0, TRUE, '2027-12-31'),
  ('BROTHER200', 'fixed', 200, 1499, 200, 0, TRUE, '2027-12-31')
ON CONFLICT (code) DO NOTHING;

-- Hero Banners
INSERT INTO banners (title, subtitle, badge, cta_text, cta_link, image_url, placement, sort_order, active) VALUES
  ('Wear Your Attitude', 'Premium heavyweight T-Shirts and exclusive monochrome Jerseys crafted with signature Q7 gold detailing.', 'NEW DROP 2026', 'Shop The Collection', '#catalog', '/uploads/prod-obsidian-tee.jpg', 'hero', 1, TRUE),
  ('Exclusive Match Jerseys', 'Breathable micro-mesh cuts with bold vertical stripes and crown crests — built for streets & stadiums.', 'LIMITED EDITION', 'Explore Jerseys', '#category:jerseys', '/uploads/prod-striker-jersey.jpg', 'hero', 2, TRUE);

-- Storefront Settings
INSERT INTO storefront_settings (key, value_json) VALUES
  ('brand_name', '"Q7 Brothers"'::jsonb),
  ('brand_short', '"Q7"'::jsonb),
  ('tagline', '"Wear Your Attitude"'::jsonb),
  ('sub_tagline', '"T-SHIRTS • JERSEYS"'::jsonb),
  ('announcement_enabled', 'true'::jsonb),
  ('announcement_text', '"FREE SHIPPING ON ORDERS ABOVE ₹1,499  •  USE CODE Q7FIRST FOR 15% OFF  •  FOLLOW @Q7_BROTHERS"'::jsonb),
  ('currency_symbol', '"₹"'::jsonb),
  ('currency_code', '"INR"'::jsonb),
  ('free_shipping_threshold', '1499'::jsonb),
  ('shipping_fee', '99'::jsonb),
  ('tax_rate', '0'::jsonb),
  ('contact_email', '"mohamedaathif292@gmail.com"'::jsonb),
  ('contact_phone', '"+91 9087289590"'::jsonb),
  ('contact_address', '"Tambaram, Tamil Nadu, India"'::jsonb),
  ('instagram_handle', '"@q7_brothers"'::jsonb),
  ('instagram_url', '"https://instagram.com/q7_brothers"'::jsonb),
  ('about_heading', '"Built for Brothers Who Lead"'::jsonb),
  ('about_text', '"Q7 Brothers blends luxury heavyweight cotton, precision embroidery, and street-born jersey design into pieces that command presence. Every garment is quality-checked and dispatched straight from our studio."'::jsonb),
  ('footer_text', '"© 2026 Q7 Brothers Apparel. All rights reserved."'::jsonb),
  ('maintenance_mode', 'false'::jsonb),
  ('usp_items', '[{"icon":"truck","title":"Fast Pan-India Delivery","desc":"Dispatched within 24 hours with live tracking."},{"icon":"shield","title":"Premium Quality Fabric","desc":"220–260 GSM bio-washed cotton & aero-knit mesh."},{"icon":"refresh","title":"7-Day Easy Exchange","desc":"Hassle-free size swaps on unworn items."},{"icon":"award","title":"Signature Q7 Craft","desc":"Crisp embroidery & fade-proof luxury prints."}]'::jsonb)
ON CONFLICT (key) DO NOTHING;
