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
  ('contact_email', '"orders@q7brothers.com"'::jsonb),
  ('contact_phone', '"+91 98765 43210"'::jsonb),
  ('contact_address', '"Q7 Brothers Apparel Studio, MG Road, Bengaluru, India"'::jsonb),
  ('instagram_handle', '"@q7_brothers"'::jsonb),
  ('instagram_url', '"https://instagram.com/q7_brothers"'::jsonb),
  ('about_heading', '"Built for Brothers Who Lead"'::jsonb),
  ('about_text', '"Q7 Brothers blends luxury heavyweight cotton, precision embroidery, and street-born jersey design into pieces that command presence. Every garment is quality-checked and dispatched straight from our studio."'::jsonb),
  ('footer_text', '"© 2026 Q7 Brothers Apparel. All rights reserved."'::jsonb),
  ('maintenance_mode', 'false'::jsonb),
  ('usp_items', '[{"icon":"truck","title":"Fast Pan-India Delivery","desc":"Dispatched within 24 hours with live tracking."},{"icon":"shield","title":"Premium Quality Fabric","desc":"220–260 GSM bio-washed cotton & aero-knit mesh."},{"icon":"refresh","title":"7-Day Easy Exchange","desc":"Hassle-free size swaps on unworn items."},{"icon":"award","title":"Signature Q7 Craft","desc":"Crisp embroidery & fade-proof luxury prints."}]'::jsonb)
ON CONFLICT (key) DO NOTHING;
