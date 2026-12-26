import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { hashPassword } from './auth.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.resolve(__dirname, '..', 'data');
const DB_PATH = path.join(DATA_DIR, 'q7.db');

fs.mkdirSync(DATA_DIR, { recursive: true });

export const db = new DatabaseSync(DB_PATH);

db.exec('PRAGMA journal_mode = WAL;');
db.exec('PRAGMA foreign_keys = ON;');

export function initDatabase() {
  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      email TEXT NOT NULL UNIQUE COLLATE NOCASE,
      password_hash TEXT NOT NULL,
      phone TEXT DEFAULT '',
      role TEXT NOT NULL DEFAULT 'customer' CHECK(role IN ('customer', 'admin')),
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS sessions (
      token TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL,
      expires_at TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS categories (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      slug TEXT NOT NULL UNIQUE,
      description TEXT DEFAULT '',
      image_url TEXT DEFAULT '',
      sort_order INTEGER NOT NULL DEFAULT 0,
      active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS products (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      sku TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      slug TEXT NOT NULL UNIQUE,
      category_id INTEGER,
      description TEXT DEFAULT '',
      material TEXT DEFAULT '100% Combed Ring-Spun Cotton',
      fit TEXT DEFAULT 'Regular Fit',
      price REAL NOT NULL DEFAULT 0,
      compare_price REAL,
      badge TEXT DEFAULT '',
      sizes_json TEXT NOT NULL DEFAULT '["S","M","L","XL","XXL"]',
      colors_json TEXT NOT NULL DEFAULT '[{"name":"Obsidian Black","hex":"#111111"}]',
      stock_qty INTEGER NOT NULL DEFAULT 0,
      low_stock_threshold INTEGER NOT NULL DEFAULT 10,
      featured INTEGER NOT NULL DEFAULT 0,
      active INTEGER NOT NULL DEFAULT 1,
      rating REAL NOT NULL DEFAULT 4.8,
      review_count INTEGER NOT NULL DEFAULT 0,
      image_url TEXT DEFAULT '',
      gallery_json TEXT NOT NULL DEFAULT '[]',
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (category_id) REFERENCES categories(id) ON DELETE SET NULL
    );

    CREATE TABLE IF NOT EXISTS reviews (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      product_id INTEGER NOT NULL,
      customer_name TEXT NOT NULL,
      rating INTEGER NOT NULL CHECK(rating >= 1 AND rating <= 5),
      title TEXT DEFAULT '',
      comment TEXT NOT NULL,
      verified_purchase INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (product_id) REFERENCES products(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS coupons (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      code TEXT NOT NULL UNIQUE COLLATE NOCASE,
      type TEXT NOT NULL DEFAULT 'percent' CHECK(type IN ('percent', 'fixed')),
      value REAL NOT NULL,
      min_order REAL NOT NULL DEFAULT 0,
      max_uses INTEGER,
      used_count INTEGER NOT NULL DEFAULT 0,
      active INTEGER NOT NULL DEFAULT 1,
      expires_at TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS orders (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      order_number TEXT NOT NULL UNIQUE,
      customer_id INTEGER,
      customer_name TEXT NOT NULL,
      email TEXT NOT NULL,
      phone TEXT NOT NULL,
      address TEXT NOT NULL,
      city TEXT NOT NULL,
      state TEXT NOT NULL,
      postal_code TEXT NOT NULL,
      payment_method TEXT NOT NULL DEFAULT 'COD',
      subtotal REAL NOT NULL,
      discount REAL NOT NULL DEFAULT 0,
      shipping REAL NOT NULL DEFAULT 0,
      tax REAL NOT NULL DEFAULT 0,
      total REAL NOT NULL,
      coupon_code TEXT DEFAULT '',
      status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','confirmed','packed','shipped','delivered','cancelled')),
      notes TEXT DEFAULT '',
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (customer_id) REFERENCES users(id) ON DELETE SET NULL
    );

    CREATE TABLE IF NOT EXISTS order_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      order_id INTEGER NOT NULL,
      product_id INTEGER,
      product_name TEXT NOT NULL,
      sku TEXT DEFAULT '',
      size TEXT DEFAULT 'M',
      color TEXT DEFAULT '',
      qty INTEGER NOT NULL,
      unit_price REAL NOT NULL,
      line_total REAL NOT NULL,
      image_url TEXT DEFAULT '',
      FOREIGN KEY (order_id) REFERENCES orders(id) ON DELETE CASCADE,
      FOREIGN KEY (product_id) REFERENCES products(id) ON DELETE SET NULL
    );

    CREATE TABLE IF NOT EXISTS banners (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT NOT NULL,
      subtitle TEXT DEFAULT '',
      badge TEXT DEFAULT '',
      cta_text TEXT DEFAULT 'Shop Now',
      cta_link TEXT DEFAULT '#catalog',
      image_url TEXT DEFAULT '',
      placement TEXT NOT NULL DEFAULT 'hero',
      sort_order INTEGER NOT NULL DEFAULT 0,
      active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS storefront_settings (
      key TEXT PRIMARY KEY,
      value_json TEXT NOT NULL,
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS subscribers (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      email TEXT NOT NULL UNIQUE COLLATE NOCASE,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS audit_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      admin_email TEXT NOT NULL,
      action TEXT NOT NULL,
      entity TEXT NOT NULL,
      entity_id TEXT DEFAULT '',
      details TEXT DEFAULT '',
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE INDEX IF NOT EXISTS idx_products_category ON products(category_id);
    CREATE INDEX IF NOT EXISTS idx_products_active ON products(active);
    CREATE INDEX IF NOT EXISTS idx_orders_status ON orders(status);
    CREATE INDEX IF NOT EXISTS idx_orders_email ON orders(email);
    CREATE INDEX IF NOT EXISTS idx_reviews_product ON reviews(product_id);
  `);

  seedIfEmpty();
}

function seedIfEmpty() {
  const adminCount = db.prepare("SELECT COUNT(*) AS count FROM users WHERE role = 'admin'").get().count;
  if (adminCount === 0) {
    db.prepare(`
      INSERT INTO users (name, email, password_hash, phone, role)
      VALUES (?, ?, ?, ?, 'admin')
    `).run('Q7 Store Officer', 'admin@q7brothers.com', hashPassword('Q7Admin@2026'), '+91 98765 43210');

    db.prepare(`
      INSERT INTO users (name, email, password_hash, phone, role)
      VALUES (?, ?, ?, ?, 'customer')
    `).run('Arjun Mehta', 'arjun@example.com', hashPassword('Customer@123'), '+91 91234 56789');
  }

  const catCount = db.prepare('SELECT COUNT(*) AS count FROM categories').get().count;
  if (catCount === 0) {
    const insertCat = db.prepare(`
      INSERT INTO categories (name, slug, description, image_url, sort_order, active)
      VALUES (?, ?, ?, ?, ?, 1)
    `);
    insertCat.run('Premium T-Shirts', 't-shirts', 'Heavyweight combed cotton tees built for bold everyday style.', '/uploads/prod-obsidian-tee.jpg', 1);
    insertCat.run('Exclusive Jerseys', 'jerseys', 'Breathable performance-cut jerseys inspired by street & match culture.', '/uploads/prod-striker-jersey.jpg', 2);
    insertCat.run('Oversized Drops', 'oversized', 'Relaxed drop-shoulder silhouettes with signature Q7 gold detailing.', '/uploads/prod-oversized-gold.jpg', 3);
    insertCat.run('Graphic Editions', 'graphic', 'Limited-run crown & crest prints crafted for standout attitude.', '/uploads/prod-graphic-cream.jpg', 4);
  }

  const prodCount = db.prepare('SELECT COUNT(*) AS count FROM products').get().count;
  if (prodCount === 0) {
    const cats = db.prepare('SELECT id, slug FROM categories').all();
    const catMap = Object.fromEntries(cats.map(c => [c.slug, c.id]));

    const insertProd = db.prepare(`
      INSERT INTO products (
        sku, name, slug, category_id, description, material, fit,
        price, compare_price, badge, sizes_json, colors_json,
        stock_qty, low_stock_threshold, featured, active, rating, review_count,
        image_url, gallery_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)
    `);

    insertProd.run(
      'Q7-TS-001',
      'Q7 Crown Obsidian Tee',
      'q7-crown-obsidian-tee',
      catMap['t-shirts'],
      'Our flagship black tee featuring the embroidered golden Q7 Brothers crown crest on the chest and crisp sleeve mark. Cut from 240 GSM bio-washed cotton for structured drape and all-day comfort.',
      '100% Combed Bio-Washed Cotton (240 GSM)',
      'Regular Tailored Fit',
      899,
      1299,
      'BESTSELLER',
      JSON.stringify(['S', 'M', 'L', 'XL', 'XXL']),
      JSON.stringify([
        { name: 'Obsidian Black', hex: '#111111' },
        { name: 'Charcoal Slate', hex: '#2B2B2E' }
      ]),
      48,
      10,
      1,
      4.9,
      3,
      '/uploads/prod-obsidian-tee.jpg',
      JSON.stringify(['/uploads/prod-obsidian-tee.jpg'])
    );

    insertProd.run(
      'Q7-JR-002',
      'Q7 Striker Monochromatic Jersey',
      'q7-striker-monochromatic-jersey',
      catMap['jerseys'],
      'High-impact vertical monochrome stripes accented with razor gold brush strokes and the iconic Q7 Brothers crest. Engineered with sweat-wicking micro-mesh fabric for street or pitch.',
      'Poly-Dry Micro Mesh (180 GSM)',
      'Athletic Fit',
      1199,
      1699,
      'LIMITED',
      JSON.stringify(['S', 'M', 'L', 'XL', 'XXL']),
      JSON.stringify([
        { name: 'Black / White / Gold', hex: '#1A1A1A' }
      ]),
      32,
      8,
      1,
      4.9,
      2,
      '/uploads/prod-striker-jersey.jpg',
      JSON.stringify(['/uploads/prod-striker-jersey.jpg'])
    );

    insertProd.run(
      'Q7-OV-003',
      'Q7 Gold Crest Oversized Tee',
      'q7-gold-crest-oversized-tee',
      catMap['oversized'],
      'Drop-shoulder heavyweight streetwear tee finished with a metallic gold back print and minimalist chest Q7 monogram. Built to layer cleanly or stand alone with attitude.',
      'Heavyweight French Terry Cotton (260 GSM)',
      'Oversized Drop Shoulder',
      1099,
      1499,
      'NEW',
      JSON.stringify(['S', 'M', 'L', 'XL']),
      JSON.stringify([
        { name: 'Jet Black', hex: '#0D0D0D' },
        { name: 'Royal Gold Trim', hex: '#D4AF37' }
      ]),
      24,
      8,
      1,
      4.8,
      1,
      '/uploads/prod-oversized-gold.jpg',
      JSON.stringify(['/uploads/prod-oversized-gold.jpg'])
    );

    insertProd.run(
      'Q7-GR-004',
      'Q7 Heritage Ivory Graphic Tee',
      'q7-heritage-ivory-graphic-tee',
      catMap['graphic'],
      'Warm ivory heavyweight tee contrasted with bold black & gold Q7 Brothers typography across the chest. Pre-shrunk and enzyme-washed for a buttery soft hand feel.',
      '100% Ring-Spun Cotton (220 GSM)',
      'Relaxed Fit',
      949,
      1349,
      'SALE',
      JSON.stringify(['S', 'M', 'L', 'XL', 'XXL']),
      JSON.stringify([
        { name: 'Ivory Cream', hex: '#F0ECE2' },
        { name: 'Jet Black', hex: '#111111' }
      ]),
      19,
      8,
      1,
      4.7,
      1,
      '/uploads/prod-graphic-cream.jpg',
      JSON.stringify(['/uploads/prod-graphic-cream.jpg'])
    );

    insertProd.run(
      'Q7-JR-005',
      'Q7 Midnight Gold Match Jersey',
      'q7-midnight-gold-match-jersey',
      catMap['jerseys'],
      'Stealth black match-cut jersey with subtle jacquard texture, ribbed collar, and radiant gold trim. Number 7 detailing on the sleeve honors the Q7 Brotherhood.',
      'Breathable Aero-Knit Polyester (190 GSM)',
      'Athletic Tapered Fit',
      1299,
      1799,
      'NEW',
      JSON.stringify(['S', 'M', 'L', 'XL', 'XXL']),
      JSON.stringify([
        { name: 'Midnight Gold', hex: '#141414' }
      ]),
      7,
      10,
      1,
      5.0,
      1,
      '/uploads/prod-midnight-jersey.jpg',
      JSON.stringify(['/uploads/prod-midnight-jersey.jpg'])
    );

    insertProd.run(
      'Q7-TS-006',
      'Q7 Essential Charcoal Crew Tee',
      'q7-essential-charcoal-crew-tee',
      catMap['t-shirts'],
      'Clean daily staple in deep charcoal with tonal Q7 woven hem tag and reinforced rib neckline that keeps its shape wash after wash.',
      '100% Combed Cotton (210 GSM)',
      'Regular Fit',
      699,
      999,
      '',
      JSON.stringify(['XS', 'S', 'M', 'L', 'XL', 'XXL']),
      JSON.stringify([
        { name: 'Charcoal', hex: '#33363A' },
        { name: 'Obsidian Black', hex: '#111111' },
        { name: 'Pure White', hex: '#F5F5F5' }
      ]),
      64,
      12,
      0,
      4.6,
      1,
      '/uploads/prod-charcoal-tee.jpg',
      JSON.stringify(['/uploads/prod-charcoal-tee.jpg'])
    );
  }

  const revCount = db.prepare('SELECT COUNT(*) AS count FROM reviews').get().count;
  if (revCount === 0) {
    const prods = db.prepare('SELECT id, slug FROM products').all();
    const pMap = Object.fromEntries(prods.map(p => [p.slug, p.id]));
    const insRev = db.prepare(`
      INSERT INTO reviews (product_id, customer_name, rating, title, comment, verified_purchase)
      VALUES (?, ?, ?, ?, ?, 1)
    `);
    if (pMap['q7-crown-obsidian-tee']) {
      insRev.run(pMap['q7-crown-obsidian-tee'], 'Karthik R.', 5, 'Next-level cotton weight', 'The 240 GSM fabric feels genuinely luxury. Gold crown embroidery pops cleanly against deep black.',);
      insRev.run(pMap['q7-crown-obsidian-tee'], 'Zaid Khan', 5, 'Perfect streetwear fit', 'Ordered size L and the shoulder line sits just right. Washed twice, zero shrinkage.');
      insRev.run(pMap['q7-crown-obsidian-tee'], 'Vikram S.', 5, 'Worth every rupee', 'Packaging and stitching exceeded expectations. Already ordering the jersey next.');
    }
    if (pMap['q7-striker-monochromatic-jersey']) {
      insRev.run(pMap['q7-striker-monochromatic-jersey'], 'Rohan D.', 5, 'Showstopper jersey', 'Wore this out on the weekend and got asked three times where it was from. Super breathable.');
      insRev.run(pMap['q7-striker-monochromatic-jersey'], 'Faizan M.', 5, 'Sharp stripes & gold accent', 'The print detail is razor crisp and the fit is spot on.');
    }
    if (pMap['q7-gold-crest-oversized-tee']) {
      insRev.run(pMap['q7-gold-crest-oversized-tee'], 'Nikhil P.', 5, 'Heavy drape perfection', 'Proper oversized silhouette without looking sloppy. Gold back crest looks fire.');
    }
    if (pMap['q7-heritage-ivory-graphic-tee']) {
      insRev.run(pMap['q7-heritage-ivory-graphic-tee'], 'Devika T.', 5, 'Clean ivory tone', 'Looks super crisp paired with black cargos.');
    }
    if (pMap['q7-midnight-gold-match-jersey']) {
      insRev.run(pMap['q7-midnight-gold-match-jersey'], 'Sameer A.', 5, 'Instant favorite', 'Stealth black with gold trim is unbeatable. Grabbed it before it sells out.');
    }
    if (pMap['q7-essential-charcoal-crew-tee']) {
      insRev.run(pMap['q7-essential-charcoal-crew-tee'], 'Pranav K.', 5, 'Great everyday tee', 'Soft cotton, solid collar, zero fading.');
    }
  }

  const couponCount = db.prepare('SELECT COUNT(*) AS count FROM coupons').get().count;
  if (couponCount === 0) {
    const insCoupon = db.prepare(`
      INSERT INTO coupons (code, type, value, min_order, max_uses, used_count, active, expires_at)
      VALUES (?, ?, ?, ?, ?, 0, 1, ?)
    `);
    insCoupon.run('Q7FIRST', 'percent', 15, 799, 500, '2027-12-31');
    insCoupon.run('BROTHER200', 'fixed', 200, 1499, 200, '2027-12-31');
  }

  const bannerCount = db.prepare('SELECT COUNT(*) AS count FROM banners').get().count;
  if (bannerCount === 0) {
    const insBanner = db.prepare(`
      INSERT INTO banners (title, subtitle, badge, cta_text, cta_link, image_url, placement, sort_order, active)
      VALUES (?, ?, ?, ?, ?, ?, 'hero', ?, 1)
    `);
    insBanner.run(
      'Wear Your Attitude',
      'Premium heavyweight T-Shirts and exclusive monochrome Jerseys crafted with signature Q7 gold detailing.',
      'NEW DROP 2026',
      'Shop The Collection',
      '#catalog',
      '/uploads/prod-obsidian-tee.jpg',
      1
    );
    insBanner.run(
      'Exclusive Match Jerseys',
      'Breathable micro-mesh cuts with bold vertical stripes and crown crests — built for streets & stadiums.',
      'LIMITED EDITION',
      'Explore Jerseys',
      '#category:jerseys',
      '/uploads/prod-striker-jersey.jpg',
      2
    );
  }

  const settingCount = db.prepare('SELECT COUNT(*) AS count FROM storefront_settings').get().count;
  if (settingCount === 0) {
    const defaults = {
      brand_name: 'Q7 Brothers',
      brand_short: 'Q7',
      tagline: 'Wear Your Attitude',
      sub_tagline: 'T-SHIRTS • JERSEYS',
      announcement_enabled: true,
      announcement_text: 'FREE SHIPPING ON ORDERS ABOVE ₹1,499  •  USE CODE Q7FIRST FOR 15% OFF  •  FOLLOW @Q7_BROTHERS',
      currency_symbol: '₹',
      currency_code: 'INR',
      free_shipping_threshold: 1499,
      shipping_fee: 99,
      tax_rate: 0,
      contact_email: 'orders@q7brothers.com',
      contact_phone: '+91 98765 43210',
      contact_address: 'Q7 Brothers Apparel Studio, MG Road, Bengaluru, India',
      instagram_handle: '@q7_brothers',
      instagram_url: 'https://instagram.com/q7_brothers',
      about_heading: 'Built for Brothers Who Lead',
      about_text: 'Q7 Brothers blends luxury heavyweight cotton, precision embroidery, and street-born jersey design into pieces that command presence. Every garment is quality-checked and dispatched straight from our studio.',
      footer_text: '© 2026 Q7 Brothers Apparel. All rights reserved.',
      maintenance_mode: false,
      usp_items: [
        { icon: 'truck', title: 'Fast Pan-India Delivery', desc: 'Dispatched within 24 hours with live tracking.' },
        { icon: 'shield', title: 'Premium Quality Fabric', desc: '220–260 GSM bio-washed cotton & aero-knit mesh.' },
        { icon: 'refresh', title: '7-Day Easy Exchange', desc: 'Hassle-free size swaps on unworn items.' },
        { icon: 'award', title: 'Signature Q7 Craft', desc: 'Crisp embroidery & fade-proof luxury prints.' }
      ]
    };

    const insSet = db.prepare(`
      INSERT INTO storefront_settings (key, value_json) VALUES (?, ?)
    `);
    for (const [k, v] of Object.entries(defaults)) {
      insSet.run(k, JSON.stringify(v));
    }
  }

  const orderCount = db.prepare('SELECT COUNT(*) AS count FROM orders').get().count;
  if (orderCount === 0) {
    const arjun = db.prepare("SELECT id FROM users WHERE email = 'arjun@example.com'").get();
    const tee = db.prepare("SELECT * FROM products WHERE sku = 'Q7-TS-001'").get();
    const jersey = db.prepare("SELECT * FROM products WHERE sku = 'Q7-JR-002'").get();
    if (tee && jersey) {
      const subtotal = tee.price + jersey.price;
      const orderRes = db.prepare(`
        INSERT INTO orders (
          order_number, customer_id, customer_name, email, phone,
          address, city, state, postal_code, payment_method,
          subtotal, discount, shipping, tax, total, coupon_code, status, notes
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        'Q7-100245',
        arjun ? arjun.id : null,
        'Arjun Mehta',
        'arjun@example.com',
        '+91 91234 56789',
        '42 Indiranagar 100ft Road',
        'Bengaluru',
        'Karnataka',
        '560038',
        'UPI',
        subtotal,
        0,
        0,
        0,
        subtotal,
        '',
        'shipped',
        'Please call before delivery'
      );

      const insItem = db.prepare(`
        INSERT INTO order_items (order_id, product_id, product_name, sku, size, color, qty, unit_price, line_total, image_url)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      insItem.run(orderRes.lastInsertRowid, tee.id, tee.name, tee.sku, 'L', 'Obsidian Black', 1, tee.price, tee.price, tee.image_url);
      insItem.run(orderRes.lastInsertRowid, jersey.id, jersey.name, jersey.sku, 'L', 'Black / White / Gold', 1, jersey.price, jersey.price, jersey.image_url);
    }
  }
}

export function logAudit(adminEmail, action, entity, entityId = '', details = '') {
  try {
    db.prepare(`
      INSERT INTO audit_logs (admin_email, action, entity, entity_id, details)
      VALUES (?, ?, ?, ?, ?)
    `).run(adminEmail || 'system', action, entity, String(entityId ?? ''), String(details ?? '').slice(0, 500));
  } catch {
    // non-fatal
  }
}

export function getAllSettings() {
  const rows = db.prepare('SELECT key, value_json FROM storefront_settings').all();
  const out = {};
  for (const row of rows) {
    try {
      out[row.key] = JSON.parse(row.value_json);
    } catch {
      out[row.key] = row.value_json;
    }
  }
  return out;
}

export function serializeProduct(row, categoryMap = null) {
  if (!row) return null;
  let sizes = [];
  let colors = [];
  let gallery = [];
  try { sizes = JSON.parse(row.sizes_json || '[]'); } catch { sizes = []; }
  try { colors = JSON.parse(row.colors_json || '[]'); } catch { colors = []; }
  try { gallery = JSON.parse(row.gallery_json || '[]'); } catch { gallery = []; }
  if (gallery.length === 0 && row.image_url) gallery = [row.image_url];

  return {
    id: row.id,
    sku: row.sku,
    name: row.name,
    slug: row.slug,
    category_id: row.category_id,
    category_name: row.category_name ?? (categoryMap ? categoryMap.get(row.category_id)?.name : null) ?? 'Uncategorized',
    category_slug: row.category_slug ?? (categoryMap ? categoryMap.get(row.category_id)?.slug : null) ?? '',
    description: row.description,
    material: row.material,
    fit: row.fit,
    price: Number(row.price),
    compare_price: row.compare_price !== null && row.compare_price !== undefined ? Number(row.compare_price) : null,
    badge: row.badge || '',
    sizes,
    colors,
    stock_qty: Number(row.stock_qty),
    low_stock_threshold: Number(row.low_stock_threshold),
    featured: Boolean(row.featured),
    active: Boolean(row.active),
    rating: Number(row.rating || 0),
    review_count: Number(row.review_count || 0),
    image_url: row.image_url || '/uploads/q7-brothers.png',
    gallery,
    created_at: row.created_at,
    updated_at: row.updated_at
  };
}
