// One-time fix:
// 1. Move runtime image uploads from the local uploads folder to Supabase Storage.
//    Free hosts wipe the local disk on restart, so old links stop working.
// 2. Make saved product ratings match real customer reviews only.
// Run from the backend folder: node src/migrate-uploads-to-storage.js

import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { isStorageConfigured, storeImageBuffer } from './storage.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const UPLOADS_DIR = path.resolve(__dirname, '..', 'uploads');
const PROD_SERVER = String(process.env.PROD_SERVER_URL || 'https://q7-brothers-server.onrender.com').replace(/\/+$/, '');
// Only runtime uploads have this name shape. Seed images in the repo are left alone.
const RUNTIME_URL = /\/uploads\/(q7-\d+-[a-f0-9]+\.(?:png|jpe?g|webp|gif))/gi;
const MIME = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif' };

async function main() {
  if (!isStorageConfigured()) {
    console.error('Add SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY to backend/.env first.');
    process.exit(1);
  }
  const client = new pg.Client({ connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: false } });
  await client.connect();

  const tables = [
    { name: 'products', pk: 'id', cols: ['image_url', 'gallery_json'] },
    { name: 'order_items', pk: 'id', cols: ['image_url'] },
    { name: 'custom_designs', pk: 'id', cols: ['image_front_url', 'image_back_url', 'raw_images', 'metadata'] },
    { name: 'banners', pk: 'id', cols: ['image_url'] },
    { name: 'categories', pk: 'id', cols: ['image_url'] },
    { name: 'storefront_settings', pk: 'key', cols: ['value_json'] }
  ];

  // 1. Find runtime upload URLs in the database.
  const found = new Set();
  const rowsByTable = new Map();
  for (const t of tables) {
    const { rows } = await client.query(`SELECT ${t.pk} AS __pk, ${t.cols.join(', ')} FROM ${t.name}`);
    rowsByTable.set(t.name, rows);
    for (const row of rows) {
      for (const m of JSON.stringify(row).matchAll(RUNTIME_URL)) found.add(`/uploads/${m[1]}`);
    }
  }
  console.log(`Found ${found.size} runtime image URL(s):`, [...found].join(', ') || '(none)');

  // 2. Copy each file to Supabase Storage.
  const files = new Map();
  for (const oldUrl of found) {
    const filename = oldUrl.split('/').pop();
    let buffer = null;
    const localPath = path.join(UPLOADS_DIR, filename);
    if (fs.existsSync(localPath)) {
      buffer = fs.readFileSync(localPath);
    } else {
      try {
        const res = await fetch(`${PROD_SERVER}${oldUrl}`);
        if (res.ok) buffer = Buffer.from(await res.arrayBuffer());
      } catch { /* file is gone */ }
    }
    if (!buffer) {
      console.warn(`SKIP ${oldUrl}: file not found on local disk or live server`);
      continue;
    }
    const ext = path.extname(filename).toLowerCase();
    try {
      const newUrl = await storeImageBuffer(buffer, filename, MIME[ext] || 'application/octet-stream');
      files.set(oldUrl, newUrl);
      console.log(`Uploaded ${filename} -> ${newUrl}`);
    } catch (err) {
      console.error(`FAILED ${filename}: ${err.message}`);
    }
  }

  // 3. Rewrite the saved links in the database.
  if (files.size) {
    const replacements = [...files.entries()].sort((a, b) => b[0].length - a[0].length);
    const replace = (v) => {
      if (typeof v === 'string') {
        let s = v;
        for (const [from, to] of replacements) s = s.split(from).join(to);
        return s;
      }
      if (Array.isArray(v)) return v.map(replace);
      if (v && typeof v === 'object') {
        const out = {};
        for (const [k, val] of Object.entries(v)) out[k] = replace(val);
        return out;
      }
      return v;
    };
    for (const t of tables) {
      for (const row of rowsByTable.get(t.name) || []) {
        const sets = [];
        const params = [];
        for (const col of t.cols) {
          const oldVal = row[col];
          const newVal = replace(oldVal);
          if (JSON.stringify(newVal) !== JSON.stringify(oldVal)) {
            sets.push(`${col} = $${params.length + 1}`);
            params.push(newVal && typeof newVal === 'object' ? JSON.stringify(newVal) : newVal);
          }
        }
        if (!sets.length) continue;
        params.push(row.__pk);
        await client.query(`UPDATE ${t.name} SET ${sets.join(', ')} WHERE ${t.pk} = $${params.length}`, params);
      }
    }
    console.log('Updated saved image links in the database.');
  }

  // 4. Make stored product ratings match real reviews only.
  await client.query('ALTER TABLE products ALTER COLUMN rating SET DEFAULT 0');
  const { rows: products } = await client.query('SELECT id, rating, review_count FROM products');
  for (const p of products) {
    const { rows: stat } = await client.query(
      'SELECT ROUND(AVG(rating)::numeric, 1)::float AS avg, COUNT(*)::int AS cnt FROM reviews WHERE product_id = $1',
      [p.id]
    );
    const avg = Number(stat[0].cnt) ? Number(stat[0].avg) : 0;
    const cnt = Number(stat[0].cnt || 0);
    if (Number(p.rating) !== avg || Number(p.review_count) !== cnt) {
      await client.query('UPDATE products SET rating = $1, review_count = $2 WHERE id = $3', [avg, cnt, p.id]);
      console.log(`Product ${p.id}: rating ${p.rating} (${p.review_count}) -> ${avg} (${cnt})`);
    }
  }

  await client.end();
  console.log('Done.');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
