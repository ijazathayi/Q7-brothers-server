import 'dotenv/config';
import pg from 'pg';
import { hashPassword } from './auth.js';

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

export async function initPgDatabase() {
  // Ensure default admin & demo customer accounts exist in Supabase Postgres
  const { rows: adminRows } = await query("SELECT COUNT(*)::int AS count FROM users WHERE role = 'admin'");
  if (adminRows[0].count === 0) {
    await query(
      `INSERT INTO users (name, email, password_hash, phone, role)
       VALUES ($1, $2, $3, $4, 'admin')
       ON CONFLICT (email) DO NOTHING`,
      ['Q7 Store Officer', 'admin@q7brothers.com', hashPassword('Q7Admin@2026'), '+91 98765 43210']
    );
    await query(
      `INSERT INTO users (name, email, password_hash, phone, role)
       VALUES ($1, $2, $3, $4, 'customer')
       ON CONFLICT (email) DO NOTHING`,
      ['Arjun Mehta', 'arjun@example.com', hashPassword('Customer@123'), '+91 91234 56789']
    );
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
    image_url: row.image_url || '/uploads/q7-logo.png',
    gallery,
    created_at: row.created_at,
    updated_at: row.updated_at
  };
}
