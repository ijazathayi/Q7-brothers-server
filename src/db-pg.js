import 'dotenv/config';
import pg from 'pg';
import { isAuthConfigured } from './supabase-auth.js';

const { Pool } = pg;

export const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false },
  max: 10,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 10000
});

export async function query(text, params = []) {
  return pool.query(text, params);
}

export async function withTransaction(fn) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch { /* ignore */ }
    throw err;
  } finally {
    client.release();
  }
}

// Supabase Auth owns passwords and sessions. public.users keeps the profile, with a unique mobile number.
// No users are seeded. Create accounts with: npm run user:create -- ... (see backend/README.md).
async function ensureAuthSchema() {
  await query('ALTER TABLE users ADD COLUMN IF NOT EXISTS auth_user_id UUID UNIQUE');
  await query('ALTER TABLE users ALTER COLUMN password_hash DROP NOT NULL');
  await query(`
    UPDATE users SET phone = regexp_replace(phone, '[^0-9+]', '', 'g')
    WHERE phone IS NOT NULL AND phone <> '' AND phone ~ '[^0-9+]'
  `);
  await query('CREATE UNIQUE INDEX IF NOT EXISTS idx_users_email_lower ON users (LOWER(email))');
  await query(`CREATE UNIQUE INDEX IF NOT EXISTS idx_users_phone_unique ON users (phone) WHERE phone IS NOT NULL AND phone <> ''`);
  // Roles: customer, admin, developer, or 'admin,developer' for both staff roles.
  await query('ALTER TABLE users DROP CONSTRAINT IF EXISTS users_role_check');
  await query("ALTER TABLE users ADD CONSTRAINT users_role_check CHECK (role IN ('customer', 'admin', 'developer', 'admin,developer'))");
}

async function ensureOrderPaymentSchema() {
  // UPI payment tracking. Delivery status stays in `status`; payment state lives in `payment_status`.
  await query("ALTER TABLE orders ADD COLUMN IF NOT EXISTS payment_status TEXT NOT NULL DEFAULT 'cod'");
  await query("ALTER TABLE orders ADD COLUMN IF NOT EXISTS upi_utr TEXT NOT NULL DEFAULT ''");
  await query('ALTER TABLE orders ADD COLUMN IF NOT EXISTS paid_at TIMESTAMPTZ');
  await query("ALTER TABLE orders ADD COLUMN IF NOT EXISTS paid_by TEXT NOT NULL DEFAULT ''");
  // Orders placed with UPI before this feature were never confirmed as paid.
  await query("UPDATE orders SET payment_status = 'pending' WHERE UPPER(payment_method) = 'UPI' AND payment_status = 'cod'");
}

async function ensureAccountDataSchema() {
  // One saved bag and one saved wishlist per customer account. They follow the account on every device.
  await query(`
    CREATE TABLE IF NOT EXISTS customer_carts (
      user_id BIGINT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      items JSONB NOT NULL DEFAULT '[]'::jsonb,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
  await query(`
    CREATE TABLE IF NOT EXISTS customer_wishlists (
      user_id BIGINT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      product_ids JSONB NOT NULL DEFAULT '[]'::jsonb,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
  await query(`
    CREATE TABLE IF NOT EXISTS customer_addresses (
      id BIGSERIAL PRIMARY KEY,
      user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      label TEXT NOT NULL DEFAULT '',
      address TEXT NOT NULL DEFAULT '',
      city TEXT NOT NULL DEFAULT '',
      state TEXT NOT NULL DEFAULT '',
      postal TEXT NOT NULL DEFAULT '',
      is_default BOOLEAN NOT NULL DEFAULT FALSE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
  await query('CREATE INDEX IF NOT EXISTS idx_customer_addresses_user ON customer_addresses (user_id)');
}

export async function initPgDatabase() {
  await ensureAuthSchema();
  await ensureOrderPaymentSchema();
  await ensureAccountDataSchema();
  // One review per customer per product: link a review to the account that wrote it.
  await query('ALTER TABLE reviews ADD COLUMN IF NOT EXISTS user_id BIGINT REFERENCES users(id) ON DELETE SET NULL');
  await query(`
    CREATE TABLE IF NOT EXISTS custom_designs (
      id BIGSERIAL PRIMARY KEY,
      name TEXT DEFAULT '',
      customer_id BIGINT REFERENCES users(id) ON DELETE SET NULL,
      customer_email TEXT DEFAULT '',
      image_front_url TEXT DEFAULT '',
      image_back_url TEXT DEFAULT '',
      metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
      raw_images JSONB NOT NULL DEFAULT '[]'::jsonb,
      notes TEXT DEFAULT '',
      status TEXT NOT NULL DEFAULT 'new',
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
  if (!isAuthConfigured()) {
    console.warn('[Auth] SUPABASE_PUBLISHABLE_KEY is empty. Email login stays off until you add it to backend/.env.');
  }
}

export async function logAudit(adminEmail, action, entity, entityId = '', details = '') {
  try {
    await query(
      `INSERT INTO audit_logs (admin_email, action, entity, entity_id, details)
       VALUES ($1, $2, $3, $4, $5)`,
      [adminEmail || 'system', action, entity, String(entityId ?? ''), String(details ?? '').slice(0, 500)]
    );
  } catch {
    // non-fatal
  }
}

export async function getAllSettings() {
  const { rows } = await query('SELECT key, value_json FROM storefront_settings');
  const out = {};
  for (const row of rows) {
    out[row.key] = row.value_json;
  }
  return out;
}

export function serializeProduct(row) {
  if (!row) return null;
  const sizes = Array.isArray(row.sizes_json) ? row.sizes_json : [];
  const colors = Array.isArray(row.colors_json) ? row.colors_json : [];
  let gallery = Array.isArray(row.gallery_json) ? row.gallery_json : [];
  if (gallery.length === 0 && row.image_url) gallery = [row.image_url];

  return {
    id: Number(row.id),
    sku: row.sku,
    name: row.name,
    slug: row.slug,
    category_id: row.category_id ? Number(row.category_id) : null,
    category_name: row.category_name ?? 'Uncategorized',
    category_slug: row.category_slug ?? '',
    description: row.description || '',
    material: row.material || '',
    fit: row.fit || '',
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
    image_url: row.image_url || gallery[0] || '',
    gallery,
    created_at: row.created_at,
    updated_at: row.updated_at
  };
}
