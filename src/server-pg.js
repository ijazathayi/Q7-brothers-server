import 'dotenv/config';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import QRCode from 'qrcode';
import { query, withTransaction, initPgDatabase, getAllSettings, serializeProduct, logAudit } from './db-pg.js';
import { generateOrderNumber, parseAuthToken } from './auth.js';
import {
  isAuthConfigured,
  canAutoCreateAuthUsers,
  authSignUp,
  authSignIn,
  authRefresh,
  authGetUser,
  authSignOut,
  authUpdatePassword,
  authCreateConfirmedUser,
  authAdminFindUserByEmail,
  authAdminUpdateUser,
  authAdminDeleteUser,
  AuthError
} from './supabase-auth.js';
import { addEventClient, broadcastEvent as emitEvent, getConnectedClientCount } from './events.js';
import { sendOrderConfirmationEmail } from './order-email.js';
import { isStorageConfigured, storeImageBuffer } from './storage.js';
import {
  slugify,
  isValidEmail,
  normalizePhone,
  toNumber,
  toPositiveInt,
  sanitizeString,
  sanitizeImageUrl,
  ALLOWED_ORDER_STATUSES,
  ORDER_STATUS_FLOW,
  canChangeOrderStatus,
  safeJsonParse
} from './validators.js';
import {
  normalizeCoupon,
  couponProblem,
  couponEligibleSubtotal,
  couponUserProblem,
  computeDiscount,
  buildCouponFields
} from './coupons.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const UPLOADS_DIR = path.resolve(__dirname, '..', 'uploads');
fs.mkdirSync(UPLOADS_DIR, { recursive: true });

const PORT = Number(process.env.PORT || 4000);
const HOST = process.env.HOST || '0.0.0.0';
const MAX_JSON_BYTES = 2 * 1024 * 1024;
const MAX_SSE_CLIENTS = 500;

// Browser origins allowed to call the API. Add more with ALLOWED_ORIGINS (comma-separated).
const DEFAULT_ALLOWED_ORIGINS = [
  'https://q7-brothers.vercel.app',
  'https://q7-brothers-backoffice.vercel.app'
];
const ALLOWED_ORIGINS = new Set(
  [...DEFAULT_ALLOWED_ORIGINS, ...String(process.env.ALLOWED_ORIGINS || '').split(',')]
    .map(s => s.trim().replace(/\/+$/, ''))
    .filter(Boolean)
);

function isAllowedOrigin(origin) {
  if (!origin) return false;
  if (ALLOWED_ORIGINS.has(origin)) return true;
  try {
    const u = new URL(origin);
    if (u.protocol === 'http:' && ['localhost', '127.0.0.1', '::1', '[::1]'].includes(u.hostname)) return true;
  } catch { /* ignore bad origin */ }
  return false;
}

// Only these settings keys are readable from the public storefront. Other keys stay admin-only.
const PUBLIC_SETTING_KEYS = new Set([
  'brand_name', 'brand_short', 'tagline', 'sub_tagline',
  'announcement_enabled', 'announcement_text',
  'currency_symbol', 'currency_code', 'free_shipping_threshold', 'shipping_fee', 'tax_rate',
  'contact_email', 'contact_phone', 'contact_address',
  'instagram_handle', 'instagram_url',
  'about_heading', 'about_text', 'footer_text', 'maintenance_mode', 'usp_items',
  'owner_name', 'owner_title', 'owner_bio', 'owner_image', 'upi_enabled'
]);

// Only known settings keys may be written through PUT /api/admin/settings.
const WRITABLE_SETTING_KEYS = new Set([
  ...PUBLIC_SETTING_KEYS,
  'upi_id',
  'upi_payee_name'
]);

// Fixed server-side prices for custom printed T-shirts (must match PRINT_RATES in frontend/js/custom-tshirts.js).
const CUSTOM_PRINT_RATES = new Map([
  ['small', 299],
  ['medium', 499],
  ['large', 799]
]);
const ALLOWED_CUSTOM_PRICES = new Set(CUSTOM_PRINT_RATES.values());

function resolveCustomPrintPrice(item) {
  const rawName = String(item?.product_name || item?.name || '').trim().toLowerCase();
  const match = rawName.match(/\((small|medium|large)\)\s*$/);
  if (match && CUSTOM_PRINT_RATES.has(match[1])) {
    return CUSTOM_PRINT_RATES.get(match[1]);
  }
  const rawPrice = toNumber(item?.unit_price ?? item?.price, NaN);
  if (ALLOWED_CUSTOM_PRICES.has(rawPrice)) return rawPrice;
  return null;
}

// UPI helpers. A UPI link carries the payee, the fixed amount and the order number.
function isValidUpiId(value) {
  return /^[a-zA-Z0-9._-]{2,256}@[a-zA-Z][a-zA-Z0-9]{1,63}$/.test(String(value || '').trim());
}

function buildUpiLink(upiId, payeeName, amount, orderNumber) {
  const amt = Math.max(0, Number(amount) || 0).toFixed(2);
  // Keep the '@' in the UPI ID as it is. Some UPI apps reject an encoded '%40'.
  // Use only letters and digits in the transaction reference.
  const ref = String(orderNumber || '').replace(/[^A-Za-z0-9]/g, '') || 'Q7ORDER';
  return `upi://pay?pa=${upiId}&pn=${encodeURIComponent(payeeName || 'Q7 Brothers')}&am=${amt}&cu=INR&tn=${encodeURIComponent(orderNumber || ref)}&tr=${ref}`;
}

async function attachUpiPayment(order, settings) {
  try {
    if (!order) return order;
    if (String(order.payment_method || '').toUpperCase() !== 'UPI') return order;
    if (String(order.payment_status) === 'paid') return order;
    if (order.status === 'cancelled') return order;
    const upiId = String(settings?.upi_id || '').trim();
    if (!isValidUpiId(upiId)) return order;
    const link = buildUpiLink(upiId, settings?.upi_payee_name || settings?.brand_name || 'Q7 Brothers', order.total, order.order_number);
    order.upi_id = upiId;
    order.upi_link = link;
    order.upi_qr = await QRCode.toDataURL(link, { width: 280, margin: 1, errorCorrectionLevel: 'M', color: { dark: '#0b0b0f', light: '#ffffff' } });
  } catch { /* A QR/link failure never blocks the order. */ }
  return order;
}

function publicSettings(all) {
  const out = {};
  for (const key of Object.keys(all || {})) {
    if (PUBLIC_SETTING_KEYS.has(key)) out[key] = all[key];
  }
  return out;
}

// Short memory cache for public GET data. It keeps page loads fast and
// lowers the number of database round trips. Any DB change clears the cache.
const publicCache = new Map();
const PUBLIC_CACHE_TTL_MS = 5 * 60 * 1000;

function clearPublicCache() {
  publicCache.clear();
}

async function cachedPublic(key, load) {
  const now = Date.now();
  const hit = publicCache.get(key);
  if (hit && hit.expiresAt > now) return hit.value;
  const value = await load();
  publicCache.set(key, { value, expiresAt: now + PUBLIC_CACHE_TTL_MS });
  if (publicCache.size > 200) {
    for (const [k, v] of publicCache) {
      if (v.expiresAt <= now) publicCache.delete(k);
    }
  }
  return value;
}

// Tell live clients about a DB change, and drop cached public data.
function broadcastEvent(entity, action = 'updated', meta = {}) {
  clearPublicCache();
  emitEvent(entity, action, meta);
}

// Simple in-memory rate limiter (client IP + bucket). Good for one server instance.
const rateBuckets = new Map();

// Use only the address that the trusted proxy adds. A client can send its own
// X-Forwarded-For and CF-Connecting-IP values, so never read the first entry.
// Production traffic passes through Cloudflare, which sets CF-Connecting-IP to the
// real client IP. If that header is missing, use the last proxy-added X-Forwarded-For value.
function getClientIp(req) {
  const cfIp = String(req.headers['cf-connecting-ip'] || '').trim();
  if (cfIp) return cfIp;
  const chain = String(req.headers['x-forwarded-for'] || '')
    .split(',')
    .map(s => s.trim())
    .filter(Boolean);
  if (chain.length > 0) return chain[chain.length - 1];
  return req.socket?.remoteAddress || 'unknown';
}

function rateLimit(req, res, bucket, max, windowMs) {
  const now = Date.now();
  const key = `${bucket}:${getClientIp(req)}`;
  let entry = rateBuckets.get(key);
  if (!entry || entry.resetAt <= now) {
    entry = { count: 0, resetAt: now + windowMs };
    rateBuckets.set(key, entry);
  }
  entry.count += 1;
  if (rateBuckets.size > 10000) {
    for (const [k, v] of rateBuckets) {
      if (v.resetAt <= now) rateBuckets.delete(k);
    }
  }
  if (entry.count > max) {
    res.setHeader('Retry-After', String(Math.max(1, Math.ceil((entry.resetAt - now) / 1000))));
    sendError(res, 429, 'Too many requests. Wait a minute and try again.');
    return false;
  }
  return true;
}

// Uploaded files must be real images. Check the first bytes and pick the extension from them.
function imageExtFromBuffer(buffer) {
  if (buffer.length >= 8 && buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) return '.png';
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return '.jpg';
  if (buffer.length >= 6 && buffer.subarray(0, 4).toString('ascii') === 'GIF8') return '.gif';
  if (buffer.length >= 12 && buffer.subarray(0, 4).toString('ascii') === 'RIFF' && buffer.subarray(8, 12).toString('ascii') === 'WEBP') return '.webp';
  return '';
}

// Save an uploaded image and return its URL.
// Uses Supabase Storage when it is set up, so images survive server restarts.
// Falls back to the local uploads folder only for local development.
async function persistUploadedImage(buffer, filename, ext) {
  if (isStorageConfigured()) {
    return storeImageBuffer(buffer, filename, MIME_TYPES[ext] || 'application/octet-stream');
  }
  fs.writeFileSync(path.join(UPLOADS_DIR, filename), buffer);
  return `/uploads/${filename}`;
}

await initPgDatabase();

const MIME_TYPES = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml'
};

function setSecurityHeaders(res) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Frame-Options', 'DENY');
}

// Allow only the live storefront, the live Back Office, and local dev origins.
function setCorsHeaders(req, res) {
  setSecurityHeaders(res);
  res.setHeader('Vary', 'Origin, Accept-Encoding');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  res.setHeader('Access-Control-Max-Age', '86400');
  const origin = String(req.headers.origin || '').trim();
  if (origin && isAllowedOrigin(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
  }
}

function sendJson(res, status, data) {
  setSecurityHeaders(res);
  const body = Buffer.from(JSON.stringify(data));
  const acceptEncoding = String(res.req?.headers?.['accept-encoding'] || '');
  if (body.length > 1024 && /\bgzip\b/.test(acceptEncoding)) {
    const gz = zlib.gzipSync(body, { level: 6 });
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'Content-Encoding': 'gzip',
      'Content-Length': gz.length
    });
    res.end(gz);
    return;
  }
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': body.length
  });
  res.end(body);
}

function sendError(res, status, message, extra = {}) {
  sendJson(res, status, { error: message, ...extra });
}

function readJsonBody(req, maxBytes = MAX_JSON_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', chunk => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error('Request payload too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error('Invalid JSON payload'));
      }
    });
    req.on('error', reject);
  });
}

function publicUser(row) {
  return {
    id: Number(row.id),
    name: row.name,
    email: row.email,
    phone: row.phone,
    role: row.role,
    created_at: row.created_at
  };
}

// Map a Supabase Auth user to its profile row in public.users.
// Also creates the profile row for auth users that were added from the Supabase Dashboard.
async function findOrCreateProfileForAuthUser(authUser, emailFallback = '') {
  const authId = authUser.id;
  const email = String(authUser.email || emailFallback || '').toLowerCase();

  const { rows: byAuth } = await query('SELECT * FROM users WHERE auth_user_id = $1', [authId]);
  if (byAuth[0]) return byAuth[0];

  if (email) {
    const { rows: byEmail } = await query('SELECT * FROM users WHERE LOWER(email) = $1', [email]);
    if (byEmail[0]) {
      const { rows: linked } = await query(
        'UPDATE users SET auth_user_id = $1 WHERE id = $2 AND auth_user_id IS NULL RETURNING *',
        [authId, byEmail[0].id]
      );
      return linked[0] || byEmail[0];
    }
  }

  if (!email) return null;
  const meta = authUser.user_metadata || {};
  const name = sanitizeString(meta.name || email.split('@')[0] || 'Customer', 100) || 'Customer';
  let phone = normalizePhone(meta.phone || '');
  if (phone) {
    const { rows: taken } = await query('SELECT id FROM users WHERE phone = $1', [phone]);
    if (taken.length > 0) phone = '';
  }
  try {
    const { rows } = await query(
      `INSERT INTO users (auth_user_id, name, email, phone, role)
       VALUES ($1, $2, $3, $4, 'customer')
       RETURNING *`,
      [authId, name, email, phone]
    );
    return rows[0];
  } catch (err) {
    if (err.code !== '23505') throw err;
    const { rows } = await query('SELECT * FROM users WHERE LOWER(email) = $1', [email]);
    return rows[0] || null;
  }
}

async function getAuthenticatedUser(req) {
  const token = parseAuthToken(req);
  if (!token) return null;
  const authUser = await authGetUser(token);
  if (!authUser || !authUser.id) return null;
  const row = await findOrCreateProfileForAuthUser(authUser);
  if (!row) return null;
  return { ...publicUser(row), token };
}

async function requireAuth(req, res) {
  const user = await getAuthenticatedUser(req);
  if (!user) {
    sendError(res, 401, 'Authentication required');
    return null;
  }
  return user;
}

function hasBackOfficeRole(role) {
  return String(role || '')
    .split(',')
    .map(r => r.trim())
    .some(r => r === 'admin' || r === 'developer');
}

async function requireAdmin(req, res) {
  const user = await requireAuth(req, res);
  if (!user) return null;
  if (!hasBackOfficeRole(user.role)) {
    sendError(res, 403, 'Admin officer privileges required');
    return null;
  }
  return user;
}

function hasRole(role, wanted) {
  return String(role || '')
    .split(',')
    .map(r => r.trim())
    .includes(wanted);
}

// Only a 'developer' account can manage employees, roles, and accounts.
async function requireDeveloper(req, res) {
  const user = await requireAuth(req, res);
  if (!user) return null;
  if (!hasRole(user.role, 'developer')) {
    sendError(res, 403, 'Developer privileges required');
    return null;
  }
  return user;
}

const USER_ROLES = ['customer', 'admin', 'developer'];

// Accept 'admin', 'developer', 'admin,developer', 'admin and developer', etc.
// Returns a clean role value, or '' when a role is not valid.
function normalizeUserRole(input) {
  const parts = String(input || '').toLowerCase().split(/[\s,+/]+|and/).map(s => s.trim()).filter(Boolean);
  if (parts.length === 0) return '';
  const set = new Set();
  for (const part of parts) {
    if (!USER_ROLES.includes(part)) return '';
    set.add(part);
  }
  if (set.has('admin') || set.has('developer')) set.delete('customer');
  const out = [];
  if (set.has('admin')) out.push('admin');
  if (set.has('developer')) out.push('developer');
  if (set.has('customer')) out.push('customer');
  return out.join(',');
}

async function countOtherDevelopers(excludeId) {
  const { rows } = await query('SELECT role FROM users WHERE id <> $1', [excludeId]);
  return rows.filter(r => hasRole(r.role, 'developer')).length;
}

function serveUpload(req, res, filename, isHead = false) {
  const safeName = path.basename(filename);
  const filePath = path.join(UPLOADS_DIR, safeName);
  if (!filePath.startsWith(UPLOADS_DIR) || !fs.existsSync(filePath)) {
    sendError(res, 404, 'Image not found');
    return;
  }
  const ext = path.extname(safeName).toLowerCase();
  const contentType = MIME_TYPES[ext] || 'application/octet-stream';
  const stat = fs.statSync(filePath);
  setCorsHeaders(req, res);
  res.writeHead(200, {
    'Content-Type': contentType,
    'Content-Length': stat.size,
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'public, max-age=86400'
  });
  if (isHead) {
    res.end();
    return;
  }
  fs.createReadStream(filePath).pipe(res);
}

async function computeOrderTotals(client, items, couponCode, settings, user = null) {
  const freeThreshold = toNumber(settings.free_shipping_threshold, 1499);
  const flatShipping = toNumber(settings.shipping_fee, 99);
  const taxRate = toNumber(settings.tax_rate, 0);

  let subtotal = 0;
  let itemCount = 0;
  for (const item of items) {
    subtotal += Number(item.unit_price) * Number(item.qty);
    itemCount += Number(item.qty) || 0;
  }
  subtotal = Math.round(subtotal * 100) / 100;

  let discount = 0;
  let appliedCoupon = null;

  if (couponCode) {
    const { rows } = await client.query('SELECT * FROM coupons WHERE UPPER(code) = UPPER($1) FOR UPDATE', [couponCode.trim()]);
    const c = normalizeCoupon(rows[0]);
    if (c) {
      const eligible = couponEligibleSubtotal(c, items, subtotal);
      let problem = couponProblem(c, eligible, { itemCount });
      if (!problem) problem = await couponUserProblem(client, c, user);
      if (problem) {
        // Do not place the order at full price when the coupon the customer applied is not valid.
        const err = new Error(`Coupon ${c.code} cannot be used: ${problem}`);
        err.expose = true;
        throw err;
      }
      discount = computeDiscount(c, eligible);
      appliedCoupon = c;
    }
  }

  const afterDiscount = Math.max(0, subtotal - discount);
  // Free-shipping coupons remove the shipping fee. Percent and fixed coupons work as before.
  const freeByCoupon = appliedCoupon && appliedCoupon.type === 'shipping';
  const shipping = freeByCoupon || afterDiscount >= freeThreshold || afterDiscount === 0 ? 0 : flatShipping;
  const tax = taxRate > 0 ? Math.round((afterDiscount * taxRate) / 100 * 100) / 100 : 0;
  const total = Math.round((afterDiscount + shipping + tax) * 100) / 100;

  return { subtotal, discount, shipping, tax, total, freeThreshold, appliedCoupon };
}

async function getOrderWithItems(orderRow) {
  if (!orderRow) return null;
  const { rows: items } = await query('SELECT * FROM order_items WHERE order_id = $1 ORDER BY id ASC', [orderRow.id]);
  return {
    ...orderRow,
    id: Number(orderRow.id),
    subtotal: Number(orderRow.subtotal),
    discount: Number(orderRow.discount),
    shipping: Number(orderRow.shipping),
    tax: Number(orderRow.tax),
    total: Number(orderRow.total),
    created_at: orderRow.created_at instanceof Date ? orderRow.created_at.toISOString() : String(orderRow.created_at),
    items: items.map(i => ({ ...i, id: Number(i.id), unit_price: Number(i.unit_price), line_total: Number(i.line_total) }))
  };
}

// Review rule: a customer can review a product only after the order is delivered.
// Returns: guest | reviewed | eligible | awaiting_delivery | not_purchased
async function getReviewStatusFor(user, productId) {
  if (!user) return 'guest';
  const { rows: reviewed } = await query('SELECT 1 FROM reviews WHERE product_id = $1 AND user_id = $2 LIMIT 1', [productId, user.id]);
  if (reviewed.length > 0) return 'reviewed';
  const { rows: delivered } = await query(
    `SELECT 1 FROM orders o JOIN order_items oi ON oi.order_id = o.id
     WHERE (o.customer_id = $1 OR LOWER(o.email) = LOWER($2))
       AND o.status = 'delivered' AND oi.product_id = $3 LIMIT 1`,
    [user.id, user.email, productId]
  );
  if (delivered.length > 0) return 'eligible';
  const { rows: pending } = await query(
    `SELECT 1 FROM orders o JOIN order_items oi ON oi.order_id = o.id
     WHERE (o.customer_id = $1 OR LOWER(o.email) = LOWER($2))
       AND o.status NOT IN ('cancelled', 'delivered') AND oi.product_id = $3 LIMIT 1`,
    [user.id, user.email, productId]
  );
  return pending.length > 0 ? 'awaiting_delivery' : 'not_purchased';
}

async function ensureUniqueSlug(table, baseSlug, excludeId = null) {
  let candidate = slugify(baseSlug) || `item-${Date.now()}`;
  let suffix = 1;
  while (true) {
    const { rows } = excludeId
      ? await query(`SELECT id FROM ${table} WHERE slug = $1 AND id != $2`, [candidate, excludeId])
      : await query(`SELECT id FROM ${table} WHERE slug = $1`, [candidate]);
    if (rows.length === 0) return candidate;
    suffix += 1;
    candidate = `${slugify(baseSlug)}-${suffix}`;
  }
}

const server = http.createServer(async (req, res) => {
  try {
    const urlObj = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    const pathname = urlObj.pathname;
    const method = req.method || 'GET';
    const origin = String(req.headers.origin || '').trim();
    const originAllowed = !origin || isAllowedOrigin(origin);

    setCorsHeaders(req, res);

    // Block cross-site state-changing requests from unknown websites.
    if (method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS' && !originAllowed) {
      return sendError(res, 403, 'Origin not allowed');
    }

    if (method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    if ((method === 'GET' || method === 'HEAD') && pathname.startsWith('/uploads/')) {
      serveUpload(req, res, pathname.slice('/uploads/'.length), method === 'HEAD');
      return;
    }

    if (method === 'GET' && pathname === '/api/health') {
      let dbOk = true;
      try {
        await query('SELECT 1');
      } catch (dbErr) {
        dbOk = false;
        console.error('[Health] DB check failed:', dbErr.message);
      }
      return sendJson(res, dbOk ? 200 : 503, {
        status: dbOk ? 'ok' : 'degraded',
        service: 'q7-brothers-backend'
      });
    }

    if (method === 'GET' && pathname === '/api/events') {
      if (getConnectedClientCount() >= MAX_SSE_CLIENTS) {
        return sendError(res, 503, 'Too many live connections. Try again in a moment.');
      }
      addEventClient(res, origin && originAllowed ? origin : '');
      return;
    }

    if (pathname.startsWith('/api/') && !rateLimit(req, res, 'global', 600, 60 * 1000)) return;

    // ==================== PUBLIC STOREFRONT ENDPOINTS ====================

    if (method === 'GET' && pathname === '/api/storefront') {
      const payload = await cachedPublic('storefront', async () => {
        const [settings, catRes, banRes, coupRes] = await Promise.all([
          getAllSettings(),
          query(`
            SELECT c.*, (
              SELECT COUNT(*)::int FROM products p WHERE p.category_id = c.id AND p.active = TRUE
            ) AS product_count
            FROM categories c WHERE c.active = TRUE
            ORDER BY c.sort_order ASC, c.id ASC
          `),
          query('SELECT * FROM banners WHERE active = TRUE ORDER BY sort_order ASC, id ASC'),
          query(`
            SELECT code, type, value, min_order, max_discount, tiers, description, expires_at
            FROM coupons
            WHERE active = TRUE AND show_on_storefront = TRUE
              AND (starts_at IS NULL OR starts_at <= CURRENT_DATE)
              AND (expires_at IS NULL OR expires_at >= CURRENT_DATE)
            ORDER BY priority DESC, value DESC
          `)
        ]);
        return {
          settings: publicSettings(settings),
          categories: catRes.rows.map(c => ({ ...c, id: Number(c.id) })),
          banners: banRes.rows.map(b => ({ ...b, id: Number(b.id) })),
          promotions: coupRes.rows.map(c => {
            const n = normalizeCoupon(c);
            return {
              code: n.code,
              type: n.type,
              value: n.value,
              min_order: n.min_order,
              max_discount: n.max_discount,
              tiers: n.tiers,
              description: n.description,
              expires_at: n.expires_at
            };
          })
        };
      });
      return sendJson(res, 200, payload);
    }

    if (method === 'GET' && pathname === '/api/categories') {
      const { rows } = await query(`
        SELECT c.*, (
          SELECT COUNT(*)::int FROM products p WHERE p.category_id = c.id AND p.active = TRUE
        ) AS product_count
        FROM categories c WHERE c.active = TRUE
        ORDER BY c.sort_order ASC, c.id ASC
      `);
      return sendJson(res, 200, { categories: rows.map(c => ({ ...c, id: Number(c.id) })) });
    }

    if (method === 'GET' && pathname === '/api/products') {
      const payload = await cachedPublic(`products:${urlObj.search}`, async () => {
      const search = (urlObj.searchParams.get('search') || '').trim().toLowerCase();
      const category = (urlObj.searchParams.get('category') || '').trim().toLowerCase();
      const size = (urlObj.searchParams.get('size') || '').trim().toUpperCase();
      const featured = urlObj.searchParams.get('featured');
      const minPrice = urlObj.searchParams.get('minPrice');
      const maxPrice = urlObj.searchParams.get('maxPrice');
      const sort = (urlObj.searchParams.get('sort') || 'featured').trim();

      let sql = `
        SELECT p.*, c.name AS category_name, c.slug AS category_slug
        FROM products p
        LEFT JOIN categories c ON c.id = p.category_id
        WHERE p.active = TRUE
      `;
      const params = [];
      let idx = 1;

      if (category && category !== 'all') {
        sql += ` AND LOWER(c.slug) = $${idx++}`;
        params.push(category);
      }
      if (featured === '1' || featured === 'true') {
        sql += ' AND p.featured = TRUE';
      }
      if (search) {
        sql += ` AND (LOWER(p.name) LIKE $${idx} OR LOWER(p.description) LIKE $${idx} OR LOWER(p.sku) LIKE $${idx} OR LOWER(COALESCE(c.name, '')) LIKE $${idx})`;
        params.push(`%${search}%`);
        idx++;
      }
      if (minPrice !== null && minPrice !== '' && Number.isFinite(Number(minPrice))) {
        sql += ` AND p.price >= $${idx++}`;
        params.push(Number(minPrice));
      }
      if (maxPrice !== null && maxPrice !== '' && Number.isFinite(Number(maxPrice))) {
        sql += ` AND p.price <= $${idx++}`;
        params.push(Number(maxPrice));
      }

      switch (sort) {
        case 'price_asc': sql += ' ORDER BY p.price ASC, p.id DESC'; break;
        case 'price_desc': sql += ' ORDER BY p.price DESC, p.id DESC'; break;
        case 'newest': sql += ' ORDER BY p.created_at DESC, p.id DESC'; break;
        case 'rating': sql += ' ORDER BY p.rating DESC, p.review_count DESC'; break;
        default: sql += ' ORDER BY p.featured DESC, p.id ASC';
      }

      const { rows } = await query(sql, params);
      let products = rows.map(serializeProduct);
      if (size && size !== 'ALL') {
        products = products.filter(p => p.sizes.map(s => String(s).toUpperCase()).includes(size));
      }
      return { products, total: products.length };
      });
      return sendJson(res, 200, payload);
    }

    const productMatch = pathname.match(/^\/api\/products\/([^/]+)$/);
    if (method === 'GET' && productMatch) {
      const idOrSlug = decodeURIComponent(productMatch[1]);
      const isId = /^\d+$/.test(idOrSlug);
      const { rows } = await query(
        `SELECT p.*, c.name AS category_name, c.slug AS category_slug
         FROM products p
         LEFT JOIN categories c ON c.id = p.category_id
         WHERE ${isId ? 'p.id = $1' : 'p.slug = $1'} AND p.active = TRUE`,
        [isId ? Number(idOrSlug) : idOrSlug]
      );
      if (rows.length === 0) return sendError(res, 404, 'Product not found');
      const product = rows[0];
      const { rows: reviews } = await query(
        `SELECT id, customer_name, rating, title, comment, verified_purchase, created_at
         FROM reviews WHERE product_id = $1 ORDER BY created_at DESC, id DESC`,
        [product.id]
      );
      let reviewStatus = 'guest';
      try {
        const viewer = await getAuthenticatedUser(req);
        if (viewer) reviewStatus = await getReviewStatusFor(viewer, Number(product.id));
      } catch { /* the public product view still works when the token is bad */ }
      return sendJson(res, 200, { product: serializeProduct(product), reviews, review_status: reviewStatus });
    }

    const reviewMatch = pathname.match(/^\/api\/products\/(\d+)\/reviews$/);
    if (method === 'POST' && reviewMatch) {
      const reviewer = await requireAuth(req, res);
      if (!reviewer) return;
      if (!rateLimit(req, res, 'review', 10, 10 * 60 * 1000)) return;
      const productId = Number(reviewMatch[1]);
      const { rows: pRows } = await query('SELECT id FROM products WHERE id = $1 AND active = TRUE', [productId]);
      if (pRows.length === 0) return sendError(res, 404, 'Product not found');

      // Only a customer with a delivered order for this product can write a review.
      const reviewStatus = await getReviewStatusFor(reviewer, productId);
      if (reviewStatus === 'reviewed') return sendError(res, 409, 'You have already reviewed this product.');
      if (reviewStatus !== 'eligible') {
        return sendError(res, 403, reviewStatus === 'awaiting_delivery'
          ? 'You can write a review after your order is delivered.'
          : 'Only customers who bought this product can write a review.');
      }

      const body = await readJsonBody(req);
      const customerName = sanitizeString(reviewer.name || body.customer_name, 80);
      const rating = Math.min(5, Math.max(1, Math.round(toNumber(body.rating, 5))));
      const title = sanitizeString(body.title, 120);
      const comment = sanitizeString(body.comment, 1000);
      if (!customerName || !comment) return sendError(res, 400, 'Name and review comment are required');

      await query(
        `INSERT INTO reviews (product_id, customer_name, rating, title, comment, verified_purchase, user_id)
         VALUES ($1, $2, $3, $4, $5, TRUE, $6)`,
        [productId, customerName, rating, title, comment, reviewer.id]
      );

      const { rows: stats } = await query('SELECT AVG(rating)::float AS avg_rating, COUNT(*)::int AS cnt FROM reviews WHERE product_id = $1', [productId]);
      const avg = Math.round(Number(stats[0].avg_rating || 5) * 10) / 10;
      const cnt = Number(stats[0].cnt || 1);
      await query('UPDATE products SET rating = $1, review_count = $2, updated_at = NOW() WHERE id = $3', [avg, cnt, productId]);

      broadcastEvent('products', 'review_added', { productId });
      return sendJson(res, 201, { message: 'Review submitted successfully', rating: avg, review_count: cnt });
    }

    if (method === 'POST' && pathname === '/api/coupons/validate') {
      const user = await requireAuth(req, res);
      if (!user) return;
      if (!rateLimit(req, res, 'coupon_check', 40, 60 * 1000)) return;
      const body = await readJsonBody(req);
      const code = sanitizeString(body.code, 40).toUpperCase();
      const subtotalInput = toNumber(body.subtotal, 0);
      if (!code) return sendError(res, 400, 'Coupon code is required');

      // The cart items let the server check product/category coupons and minimum items.
      const rawItems = Array.isArray(body.items) ? body.items.slice(0, 100) : null;
      let itemsForCoupon = null;
      let itemCount = null;
      let subtotal = subtotalInput;
      if (rawItems && rawItems.length > 0) {
        const productIds = [...new Set(rawItems.map(i => Number(i.product_id)).filter(n => Number.isInteger(n) && n > 0))];
        const categoryOf = new Map();
        if (productIds.length > 0) {
          const { rows: pRows } = await query('SELECT id, category_id FROM products WHERE id = ANY($1::bigint[])', [productIds]);
          for (const r of pRows) categoryOf.set(Number(r.id), r.category_id ? Number(r.category_id) : null);
        }
        itemsForCoupon = rawItems.map(i => {
          const pid = Number(i.product_id) || 0;
          return {
            product_id: pid,
            category_id: pid > 0 ? (categoryOf.has(pid) ? categoryOf.get(pid) : null) : null,
            qty: Math.max(1, toPositiveInt(i.qty, 1)),
            unit_price: Math.max(0, toNumber(i.unit_price, 0))
          };
        });
        itemCount = itemsForCoupon.reduce((sum, i) => sum + i.qty, 0);
        subtotal = Math.round(itemsForCoupon.reduce((sum, i) => sum + i.unit_price * i.qty, 0) * 100) / 100;
      }

      const { rows } = await query('SELECT * FROM coupons WHERE UPPER(code) = UPPER($1)', [code]);
      const c = normalizeCoupon(rows[0]);
      const eligible = c ? couponEligibleSubtotal(c, itemsForCoupon, subtotal) : 0;
      let problem = couponProblem(c, eligible, { itemCount });
      if (!problem) problem = await couponUserProblem({ query }, c, user);
      if (problem) {
        const status = !c || !c.active ? 404 : 400;
        return sendError(res, status, problem);
      }

      return sendJson(res, 200, {
        valid: true,
        coupon: {
          code: c.code,
          description: c.description,
          type: c.type,
          value: c.value,
          min_order: c.min_order,
          max_discount: c.max_discount,
          tiers: c.tiers,
          min_items: c.min_items,
          applies_to: c.applies_to,
          category_ids: c.category_ids,
          product_ids: c.product_ids,
          starts_at: c.starts_at,
          expires_at: c.expires_at
        },
        discount: computeDiscount(c, eligible),
        free_shipping: c.type === 'shipping'
      });
    }

    if (method === 'POST' && pathname === '/api/subscribers') {
      if (!rateLimit(req, res, 'subscribe', 10, 10 * 60 * 1000)) return;
      const body = await readJsonBody(req);
      const email = sanitizeString(body.email, 160).toLowerCase();
      if (!isValidEmail(email)) return sendError(res, 400, 'Please enter a valid email address');
      await query('INSERT INTO subscribers (email) VALUES ($1) ON CONFLICT (email) DO NOTHING', [email]);
      broadcastEvent('subscribers', 'created');
      return sendJson(res, 201, { message: 'Welcome to the Q7 Brothers inner circle!' });
    }

    if (method === 'POST' && pathname === '/api/orders') {
      // Guests can browse and fill their bag, but only signed-in customers can place an order.
      const user = await requireAuth(req, res);
      if (!user) return;
      if (!rateLimit(req, res, 'order', 20, 10 * 60 * 1000)) return;
      const body = await readJsonBody(req);
      const customerName = sanitizeString(body.customer_name, 100) || user.name;
      const email = user.email;
      const phone = sanitizeString(body.phone, 30);
      const address = sanitizeString(body.address, 300);
      const city = sanitizeString(body.city, 80);
      const state = sanitizeString(body.state, 80);
      const postalCode = sanitizeString(body.postal_code, 20);
      const paymentMethod = sanitizeString(body.payment_method || 'COD', 30).toUpperCase();
      const couponCode = sanitizeString(body.coupon_code || '', 40);
      const notes = sanitizeString(body.notes || '', 400);
      const rawItems = Array.isArray(body.items) ? body.items : [];

      if (!customerName || !isValidEmail(email) || !phone || !address || !city || !state || !postalCode) {
        return sendError(res, 400, 'Please complete all required shipping details');
      }
      if (rawItems.length === 0) return sendError(res, 400, 'Your cart is empty');
      if (!['COD', 'UPI'].includes(paymentMethod)) {
        return sendError(res, 400, 'Please choose Cash on Delivery or UPI.');
      }

      const settings = await getAllSettings();
      if (paymentMethod === 'UPI') {
        if (settings.upi_enabled !== true || !isValidUpiId(String(settings.upi_id || '').trim())) {
          return sendError(res, 400, 'UPI payment is not available right now. Please choose Cash on Delivery.');
        }
      }
      const paymentStatus = paymentMethod === 'UPI' ? 'pending' : 'cod';
      let createdOrder = null;

      try {
        createdOrder = await withTransaction(async (client) => {
          const verifiedItems = [];
          for (const item of rawItems) {
            const prodId = Number(item.product_id);
            const qty = Math.max(1, toPositiveInt(item.qty, 1));
            if (prodId > 0) {
              const { rows: pRows } = await client.query('SELECT * FROM products WHERE id = $1 AND active = TRUE FOR UPDATE', [prodId]);
              const prod = pRows[0];
              if (!prod) {
                const err = new Error(`Product ID ${prodId} is no longer available`);
                err.expose = true;
                throw err;
              }
              if (prod.stock_qty < qty) {
                const err = new Error(`Only ${prod.stock_qty} unit(s) left in stock for "${prod.name}"`);
                err.expose = true;
                throw err;
              }
              verifiedItems.push({
                product_id: Number(prod.id),
                category_id: prod.category_id ? Number(prod.category_id) : null,
                product_name: prod.name,
                sku: prod.sku,
                size: sanitizeString(item.size || 'M', 16),
                color: sanitizeString(item.color || '', 50),
                qty,
                unit_price: Number(prod.price),
                line_total: Math.round(Number(prod.price) * qty * 100) / 100,
                image_url: prod.image_url || ''
              });
            } else {
              // Custom design item (no stock tracking). Never trust a client-supplied price.
              const customName = sanitizeString(item.product_name || 'Custom T-Shirt', 120) || 'Custom T-Shirt';
              const unitPrice = resolveCustomPrintPrice({ product_name: customName, unit_price: item.unit_price });
              if (unitPrice === null) {
                const err = new Error('Invalid custom T-shirt print size or price. Please re-add it from the custom editor.');
                err.expose = true;
                throw err;
              }
              verifiedItems.push({
                product_id: null,
                category_id: null,
                product_name: customName,
                sku: 'CUSTOM',
                size: sanitizeString(item.size || 'M', 16),
                color: sanitizeString(item.color || 'Custom Design', 50),
                qty,
                unit_price: unitPrice,
                line_total: Math.round(unitPrice * qty * 100) / 100,
                image_url: sanitizeImageUrl(item.image_url || '')
              });
            }
          }

          const totals = await computeOrderTotals(client, verifiedItems, couponCode, settings, user);
          const orderNumber = generateOrderNumber();

          const { rows: oRows } = await client.query(
            `INSERT INTO orders (
              order_number, customer_id, customer_name, email, phone,
              address, city, state, postal_code, payment_method, payment_status,
              subtotal, discount, shipping, tax, total, coupon_code, status, notes
            ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,'pending',$18)
            RETURNING *`,
            [
              orderNumber, user.id, customerName, email, phone,
              address, city, state, postalCode, paymentMethod, paymentStatus,
              totals.subtotal, totals.discount, totals.shipping, totals.tax, totals.total,
              totals.appliedCoupon ? totals.appliedCoupon.code : '', notes
            ]
          );
          const orderRow = oRows[0];

          for (const vi of verifiedItems) {
            await client.query(
              `INSERT INTO order_items (order_id, product_id, product_name, sku, size, color, qty, unit_price, line_total, image_url)
               VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
              [orderRow.id, vi.product_id, vi.product_name, vi.sku, vi.size, vi.color, vi.qty, vi.unit_price, vi.line_total, vi.image_url]
            );
            if (vi.product_id) {
              await client.query('UPDATE products SET stock_qty = stock_qty - $1, updated_at = NOW() WHERE id = $2', [vi.qty, vi.product_id]);
            }
          }

          if (totals.appliedCoupon) {
            await client.query('UPDATE coupons SET used_count = used_count + 1 WHERE id = $1', [totals.appliedCoupon.id]);
          }

          return orderRow;
        });
      } catch (txErr) {
        if (txErr && txErr.expose) return sendError(res, 400, txErr.message);
        console.error('[Order] Failed:', txErr);
        return sendError(res, 500, 'Unable to place order. Please try again.');
      }

      const fullOrder = await attachUpiPayment(await getOrderWithItems(createdOrder), settings);
      // Send the order confirmation email (proof of purchase). A mail failure never blocks the order.
      const emailSent = await sendOrderConfirmationEmail(fullOrder, settings);
      broadcastEvent('orders', 'created', { orderNumber: fullOrder.order_number });
      broadcastEvent('products', 'stock_updated');
      return sendJson(res, 201, { order: fullOrder, email_sent: emailSent });
    }

    if (method === 'GET' && pathname === '/api/orders/track') {
      if (!rateLimit(req, res, 'track', 20, 5 * 60 * 1000)) return;
      const orderNumber = (urlObj.searchParams.get('order_number') || '').trim().toUpperCase();
      const email = (urlObj.searchParams.get('email') || '').trim().toLowerCase();
      if (!orderNumber || !email) return sendError(res, 400, 'Order number and email are required');
      const { rows } = await query('SELECT * FROM orders WHERE UPPER(order_number) = $1 AND LOWER(email) = $2', [orderNumber, email]);
      if (rows.length === 0) return sendError(res, 404, 'No order found matching those details');
      const settings = await getAllSettings();
      return sendJson(res, 200, { order: await attachUpiPayment(await getOrderWithItems(rows[0]), settings) });
    }

    // Customer submits the UPI UTR / reference number after paying.
    if (method === 'POST' && pathname === '/api/orders/utr') {
      const user = await requireAuth(req, res);
      if (!user) return;
      if (!rateLimit(req, res, 'utr', 20, 10 * 60 * 1000)) return;
      const body = await readJsonBody(req);
      const orderNumber = sanitizeString(body.order_number, 40).toUpperCase();
      const utr = sanitizeString(body.utr, 40).replace(/[^A-Za-z0-9]/g, '').toUpperCase();
      if (!orderNumber) return sendError(res, 400, 'Order number is required');
      if (!utr) return sendError(res, 400, 'Enter the UTR / reference number from your payment app.');
      if (!/^[A-Z0-9]{6,30}$/.test(utr)) return sendError(res, 400, 'Enter a valid UTR / reference number.');
      const { rows } = await query(
        'SELECT * FROM orders WHERE UPPER(order_number) = $1 AND (customer_id = $2 OR LOWER(email) = LOWER($3))',
        [orderNumber, user.id, user.email]
      );
      const order = rows[0];
      if (!order) return sendError(res, 404, 'Order not found');
      if (String(order.payment_method || '').toUpperCase() !== 'UPI') return sendError(res, 400, 'This is not a UPI order.');
      if (String(order.payment_status) === 'paid') return sendError(res, 400, 'This order is already marked as paid.');
      if (order.status === 'cancelled') return sendError(res, 400, 'This order is cancelled.');
      const { rows: upd } = await query(
        "UPDATE orders SET upi_utr = $1, payment_status = CASE WHEN payment_status = 'paid' THEN 'paid' ELSE 'submitted' END, updated_at = NOW() WHERE id = $2 RETURNING *",
        [utr, order.id]
      );
      await logAudit(user.email, 'SUBMIT_UTR', 'order', order.order_number, `UTR: ${utr || '(empty)'}`);
      broadcastEvent('orders', 'payment_updated', { orderId: Number(order.id), orderNumber: order.order_number, payment_status: 'submitted' });
      const settings = await getAllSettings();
      const fullOrder = await attachUpiPayment(await getOrderWithItems(upd[0]), settings);
      return sendJson(res, 200, { order: fullOrder, message: 'Thank you. We will confirm your payment after we check the bank statement.' });
    }

    // ==================== AUTH ENDPOINTS ====================
    // Supabase Auth handles email + password sign-in. The mobile number is a unique ID on the profile.
    // No SMS provider is used, so the mobile number is not verified by SMS.

    if (method === 'POST' && pathname === '/api/auth/register') {
      if (!rateLimit(req, res, 'register', 10, 10 * 60 * 1000)) return;
      const body = await readJsonBody(req);
      const name = sanitizeString(body.name, 100);
      const email = sanitizeString(body.email, 160).toLowerCase();
      const phone = normalizePhone(body.phone);
      const password = String(body.password || '');

      if (!name || !isValidEmail(email)) {
        return sendError(res, 400, 'Name and a valid email are required');
      }
      if (!phone) {
        return sendError(res, 400, 'Enter a valid mobile number with country code (for example +91 98765 43210)');
      }
      if (password.length < 6) {
        return sendError(res, 400, 'Password must be at least 6 characters');
      }

      const { rows: dupEmail } = await query('SELECT id FROM users WHERE LOWER(email) = $1', [email]);
      if (dupEmail.length > 0) return sendError(res, 409, 'An account with this email already exists');
      const { rows: dupPhone } = await query('SELECT id FROM users WHERE phone = $1', [phone]);
      if (dupPhone.length > 0) return sendError(res, 409, 'This mobile number is already registered');

      const { authUser, session } = await authSignUp({ email, password, name, phone });

      let profile;
      try {
        const { rows } = await query(
          `INSERT INTO users (auth_user_id, name, email, phone, role)
           VALUES ($1, $2, $3, $4, 'customer')
           RETURNING id, name, email, phone, role, created_at`,
          [authUser.id, name, email, phone]
        );
        profile = rows[0];
      } catch (err) {
        if (err.code === '23505') {
          const detail = String(err.detail || '');
          return sendError(res, 409, detail.includes('phone') ? 'This mobile number is already registered' : 'An account with this email already exists');
        }
        throw err;
      }

      broadcastEvent('customers', 'created');
      const user = publicUser(profile);

      if (session) {
        return sendJson(res, 201, {
          token: session.access_token,
          refresh_token: session.refresh_token,
          expires_in: session.expires_in,
          user,
          email_confirmation_required: false
        });
      }
      return sendJson(res, 201, {
        token: null,
        user,
        email_confirmation_required: true,
        message: 'Account created. Open the confirmation link sent to your email, then sign in.'
      });
    }

    if (method === 'POST' && pathname === '/api/auth/login') {
      if (!rateLimit(req, res, 'login', 20, 5 * 60 * 1000)) return;
      const body = await readJsonBody(req);
      const email = sanitizeString(body.email, 160).toLowerCase();
      const password = String(body.password || '');
      if (!email || !password) return sendError(res, 400, 'Email and password are required');

      const session = await authSignIn(email, password);
      const profile = await findOrCreateProfileForAuthUser(session.user, email);
      if (!profile) return sendError(res, 500, 'Could not load the user profile');

      return sendJson(res, 200, {
        token: session.access_token,
        refresh_token: session.refresh_token || '',
        expires_in: session.expires_in || 3600,
        user: publicUser(profile)
      });
    }

    if (method === 'POST' && pathname === '/api/auth/refresh') {
      if (!rateLimit(req, res, 'refresh', 60, 5 * 60 * 1000)) return;
      const body = await readJsonBody(req);
      const refreshToken = String(body.refresh_token || '').trim();
      if (!refreshToken) return sendError(res, 400, 'Refresh token is required');
      const session = await authRefresh(refreshToken);
      return sendJson(res, 200, {
        token: session.access_token,
        refresh_token: session.refresh_token || '',
        expires_in: session.expires_in || 3600
      });
    }

    if (method === 'POST' && pathname === '/api/auth/logout') {
      const token = parseAuthToken(req);
      if (token) await authSignOut(token);
      return sendJson(res, 200, { message: 'Logged out' });
    }

    if (method === 'GET' && pathname === '/api/auth/me') {
      const user = await requireAuth(req, res);
      if (!user) return;
      return sendJson(res, 200, { user: publicUser(user) });
    }

    if (method === 'GET' && pathname === '/api/account/orders') {
      const user = await requireAuth(req, res);
      if (!user) return;
      const { rows } = await query(
        'SELECT * FROM orders WHERE customer_id = $1 OR LOWER(email) = LOWER($2) ORDER BY created_at DESC, id DESC',
        [user.id, user.email]
      );
      const accountSettings = await getAllSettings();
      const orders = await Promise.all(rows.map(async (row) => attachUpiPayment(await getOrderWithItems(row), accountSettings)));
      // Items from delivered orders that this customer can review now.
      const seen = new Set();
      const candidates = [];
      for (const o of orders) {
        if (o.status !== 'delivered') continue;
        for (const it of (o.items || [])) {
          const pid = it.product_id ? Number(it.product_id) : 0;
          if (!pid || seen.has(pid)) continue;
          seen.add(pid);
          candidates.push({ product_id: pid, product_name: it.product_name, image_url: it.image_url || '', order_number: o.order_number });
        }
      }
      let reviewedProductIds = [];
      if (seen.size > 0) {
        const { rows: revRows } = await query('SELECT DISTINCT product_id FROM reviews WHERE user_id = $1', [user.id]);
        reviewedProductIds = revRows.map(r => Number(r.product_id));
      }
      const reviewable = candidates.filter(c => !reviewedProductIds.includes(c.product_id));
      return sendJson(res, 200, { orders, reviewable, reviewed_product_ids: reviewedProductIds });
    }

    // ==================== CUSTOMER ACCOUNT: SAVED BAG (SYNC ACROSS DEVICES) ====================

    // Clean one bag item. Regular product prices and stock are filled again from the products table.
    // Custom T-shirt items (product_id === 0, sku === 'CUSTOM') are preserved with server-checked pricing.
    const sanitizeCartItem = (raw) => {
      if (!raw || typeof raw !== 'object') return null;
      const productId = Number(raw.product_id);
      const sku = sanitizeString(raw.sku, 80);
      const isCustom = productId === 0 && sku.toUpperCase() === 'CUSTOM';
      if (!isCustom && (!Number.isInteger(productId) || productId <= 0)) return null;
      const size = sanitizeString(raw.size, 40);
      const color = sanitizeString(raw.color, 60);
      const name = sanitizeString(raw.name, 200);
      const key = sanitizeString(raw.key, 200) || `${productId}__${size}__${color}`;
      const qty = Math.max(1, Math.min(99, Math.floor(Number(raw.qty) || 1)));
      if (isCustom) {
        const verifiedPrice = resolveCustomPrintPrice({ name, price: raw.price });
        if (verifiedPrice === null) return null;
        return {
          key,
          product_id: 0,
          sku: 'CUSTOM',
          name: name || 'Custom T-Shirt',
          price: verifiedPrice,
          image_url: sanitizeImageUrl(raw.image_url || ''),
          size,
          color: color || 'Custom Design',
          qty,
          stock_qty: 99
        };
      }
      return {
        key,
        product_id: productId,
        sku,
        name,
        price: Math.max(0, Number(raw.price) || 0),
        image_url: sanitizeString(raw.image_url, 500),
        size,
        color,
        qty,
        stock_qty: Math.max(0, Math.floor(Number(raw.stock_qty) || 0))
      };
    };

    if (method === 'GET' && pathname === '/api/account/cart') {
      const user = await requireAuth(req, res);
      if (!user) return;
      const { rows } = await query('SELECT items, updated_at FROM customer_carts WHERE user_id = $1', [user.id]);
      const items = Array.isArray(rows[0]?.items) ? rows[0].items : [];
      return sendJson(res, 200, { items, updated_at: rows[0]?.updated_at || null });
    }

    if (method === 'PUT' && pathname === '/api/account/cart') {
      const user = await requireAuth(req, res);
      if (!user) return;
      if (!rateLimit(req, res, 'account-cart', 120, 5 * 60 * 1000)) return;
      const body = await readJsonBody(req);
      if (!Array.isArray(body.items)) return sendError(res, 400, 'items must be an array');
      let items = body.items.slice(0, 100).map(sanitizeCartItem).filter(Boolean);
      // Use the current product data for catalog items, so an old bag never keeps an old price or name.
      const ids = [...new Set(items.filter(i => i.product_id > 0).map(i => i.product_id))];
      const pMap = new Map();
      if (ids.length > 0) {
        const { rows: prods } = await query(
          'SELECT id, sku, name, price, image_url, stock_qty FROM products WHERE id = ANY($1::bigint[])',
          [ids]
        );
        for (const p of prods) pMap.set(Number(p.id), p);
      }
      items = items.map(it => {
        if (it.product_id === 0 && it.sku === 'CUSTOM') return it;
        const p = pMap.get(it.product_id);
        if (!p) return null;
        const stock = Math.max(0, Number(p.stock_qty) || 0);
        if (stock <= 0) return null;
        return {
          ...it,
          sku: p.sku || it.sku,
          name: p.name || it.name,
          price: Math.max(0, Number(p.price) || 0),
          image_url: p.image_url || '',
          stock_qty: stock,
          qty: Math.min(it.qty, stock)
        };
      }).filter(Boolean);
      await query(
        `INSERT INTO customer_carts (user_id, items, updated_at) VALUES ($1, $2::jsonb, NOW())
         ON CONFLICT (user_id) DO UPDATE SET items = EXCLUDED.items, updated_at = NOW()`,
        [user.id, JSON.stringify(items)]
      );
      return sendJson(res, 200, { items });
    }

    // ==================== CUSTOMER ACCOUNT: SAVED WISHLIST ====================

    if (method === 'GET' && pathname === '/api/account/wishlist') {
      const user = await requireAuth(req, res);
      if (!user) return;
      const { rows } = await query('SELECT product_ids, updated_at FROM customer_wishlists WHERE user_id = $1', [user.id]);
      const productIds = Array.isArray(rows[0]?.product_ids) ? rows[0].product_ids : [];
      return sendJson(res, 200, { product_ids: productIds, updated_at: rows[0]?.updated_at || null });
    }

    if (method === 'PUT' && pathname === '/api/account/wishlist') {
      const user = await requireAuth(req, res);
      if (!user) return;
      if (!rateLimit(req, res, 'account-wishlist', 120, 5 * 60 * 1000)) return;
      const body = await readJsonBody(req);
      if (!Array.isArray(body.product_ids)) return sendError(res, 400, 'product_ids must be an array');
      const rawIds = body.product_ids.map(Number).filter(n => Number.isInteger(n) && n > 0);
      let ids = [...new Set(rawIds)].slice(0, 200);
      // Keep only products that still exist.
      if (ids.length > 0) {
        const { rows: prods } = await query('SELECT id FROM products WHERE id = ANY($1::bigint[])', [ids]);
        const ok = new Set(prods.map(p => Number(p.id)));
        ids = ids.filter(id => ok.has(id));
      }
      await query(
        `INSERT INTO customer_wishlists (user_id, product_ids, updated_at) VALUES ($1, $2::jsonb, NOW())
         ON CONFLICT (user_id) DO UPDATE SET product_ids = EXCLUDED.product_ids, updated_at = NOW()`,
        [user.id, JSON.stringify(ids)]
      );
      return sendJson(res, 200, { product_ids: ids });
    }

    // ==================== CUSTOMER ACCOUNT: SAVED ADDRESSES ====================

    const addressRow = (r) => ({
      id: Number(r.id),
      label: r.label || '',
      address: r.address || '',
      city: r.city || '',
      state: r.state || '',
      postal: r.postal || '',
      is_default: Boolean(r.is_default)
    });
    const listAddresses = async (userId) => {
      const { rows } = await query(
        'SELECT id, label, address, city, state, postal, is_default FROM customer_addresses WHERE user_id = $1 ORDER BY is_default DESC, id ASC',
        [userId]
      );
      return rows.map(addressRow);
    };

    if (method === 'GET' && pathname === '/api/account/addresses') {
      const user = await requireAuth(req, res);
      if (!user) return;
      return sendJson(res, 200, { addresses: await listAddresses(user.id) });
    }

    if (method === 'POST' && pathname === '/api/account/addresses') {
      const user = await requireAuth(req, res);
      if (!user) return;
      const body = await readJsonBody(req);
      const label = sanitizeString(body.label, 40) || 'Home';
      const address = sanitizeString(body.address, 300);
      const city = sanitizeString(body.city, 80);
      const state = sanitizeString(body.state, 80);
      const postal = sanitizeString(body.postal, 20);
      if (!address || !city || !state || !postal) {
        return sendError(res, 400, 'Please fill address, city, state, and PIN code');
      }
      const { rows: countRows } = await query('SELECT COUNT(*)::int AS n FROM customer_addresses WHERE user_id = $1', [user.id]);
      const count = Number(countRows[0]?.n || 0);
      if (count >= 20) return sendError(res, 400, 'You can save up to 20 addresses');
      const { rows } = await query(
        `INSERT INTO customer_addresses (user_id, label, address, city, state, postal, is_default)
         VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id, label, address, city, state, postal, is_default`,
        [user.id, label, address, city, state, postal, count === 0]
      );
      return sendJson(res, 201, { address: addressRow(rows[0]), addresses: await listAddresses(user.id) });
    }

    if (method === 'DELETE' && /^\/api\/account\/addresses\/\d+$/.test(pathname)) {
      const user = await requireAuth(req, res);
      if (!user) return;
      const id = Number(pathname.split('/').pop());
      const { rows } = await query(
        'DELETE FROM customer_addresses WHERE id = $1 AND user_id = $2 RETURNING id, is_default',
        [id, user.id]
      );
      if (rows.length === 0) return sendError(res, 404, 'Address not found');
      if (rows[0].is_default) {
        await query(
          `UPDATE customer_addresses SET is_default = TRUE
           WHERE id = (SELECT id FROM customer_addresses WHERE user_id = $1 ORDER BY id ASC LIMIT 1)`,
          [user.id]
        );
      }
      return sendJson(res, 200, { addresses: await listAddresses(user.id) });
    }

    if (method === 'PUT' && pathname === '/api/account/profile') {
      const user = await requireAuth(req, res);
      if (!user) return;
      const body = await readJsonBody(req);
      const name = sanitizeString(body.name, 100);
      const phone = normalizePhone(body.phone !== undefined ? body.phone : user.phone);
      if (!name) return sendError(res, 400, 'Name cannot be empty');
      if (!phone) {
        return sendError(res, 400, 'Enter a valid mobile number with country code (for example +91 98765 43210)');
      }
      const { rows: dup } = await query('SELECT id FROM users WHERE phone = $1 AND id <> $2', [phone, user.id]);
      if (dup.length > 0) return sendError(res, 409, 'This mobile number is already registered');
      const { rows } = await query(
        'UPDATE users SET name = $1, phone = $2 WHERE id = $3 RETURNING id, name, email, phone, role, created_at',
        [name, phone, user.id]
      );
      return sendJson(res, 200, { user: publicUser(rows[0]), message: 'Profile updated successfully' });
    }

    if (method === 'POST' && pathname === '/api/account/password') {
      const user = await requireAuth(req, res);
      if (!user) return;
      if (!rateLimit(req, res, 'password', 10, 10 * 60 * 1000)) return;
      const body = await readJsonBody(req);
      const currentPassword = String(body.current_password || '');
      const newPassword = String(body.new_password || '');
      if (!currentPassword) return sendError(res, 400, 'Current password is required');
      if (newPassword.length < 6) return sendError(res, 400, 'New password must be at least 6 characters');
      try {
        // Check the current password, then update it in Supabase Auth.
        await authSignIn(user.email, currentPassword);
      } catch (err) {
        if (err instanceof AuthError && err.code === 'invalid_credentials') {
          return sendError(res, 401, 'Current password is incorrect');
        }
        throw err;
      }
      await authUpdatePassword(user.token, newPassword);
      return sendJson(res, 200, { message: 'Password changed successfully' });
    }

    // ==================== CUSTOMER ACCOUNT: SAVED T-SHIRT DESIGNS ====================

    // Upload one image file for a saved design. Any signed-in account can use this.
    if (method === 'POST' && pathname === '/api/account/upload') {
      const user = await requireAuth(req, res);
      if (!user) return;
      if (!rateLimit(req, res, 'account-upload', 60, 5 * 60 * 1000)) return;
      const body = await readJsonBody(req, 12 * 1024 * 1024);
      const dataUrl = String(body.dataUrl || '');
      const match = dataUrl.match(/^data:image\/(png|jpeg|jpg|webp|gif);base64,([A-Za-z0-9+/=]+)$/);
      if (!match) return sendError(res, 400, 'Invalid image format. Allowed: PNG, JPG, WEBP, GIF.');
      const buffer = Buffer.from(match[2], 'base64');
      if (buffer.length > 6 * 1024 * 1024) return sendError(res, 400, 'Image exceeds 6MB limit');
      const detectedExt = imageExtFromBuffer(buffer);
      if (!detectedExt) return sendError(res, 400, 'This file is not a valid image.');
      const filename = `q7-${Date.now()}-${crypto.randomBytes(4).toString('hex')}${detectedExt}`;
      try {
        const url = await persistUploadedImage(buffer, filename, detectedExt);
        return sendJson(res, 201, { url, filename });
      } catch (err) {
        console.error('Image upload failed:', err.message);
        return sendError(res, 503, 'Image upload failed. Please try again.');
      }
    }

    // Only the owner of a saved design can open, change or delete it.
    const accountDesignRow = (r) => ({
      id: Number(r.id),
      name: r.name || '',
      image_front_url: r.image_front_url || '',
      image_back_url: r.image_back_url || '',
      metadata: (typeof r.metadata === 'string') ? safeJsonParse(r.metadata, {}) : (r.metadata || {}),
      status: r.status || 'new',
      created_at: r.created_at,
      updated_at: r.updated_at
    });
    const findOwnDesign = async (id, user) => {
      const { rows } = await query(
        `SELECT id, name, image_front_url, image_back_url, metadata, status, created_at, updated_at
         FROM custom_designs
         WHERE id = $1 AND (customer_id = $2 OR LOWER(customer_email) = LOWER($3))`,
        [id, user.id, user.email]
      );
      return rows[0] || null;
    };

    if (method === 'GET' && pathname === '/api/account/designs') {
      const user = await requireAuth(req, res);
      if (!user) return;
      const { rows } = await query(
        `SELECT id, name, image_front_url, image_back_url, metadata, status, created_at, updated_at
         FROM custom_designs
         WHERE customer_id = $1 OR LOWER(customer_email) = LOWER($2)
         ORDER BY updated_at DESC, id DESC`,
        [user.id, user.email]
      );
      return sendJson(res, 200, { designs: rows.map(accountDesignRow) });
    }

    if (method === 'GET' && /^\/api\/account\/designs\/\d+$/.test(pathname)) {
      const user = await requireAuth(req, res);
      if (!user) return;
      const id = Number(pathname.split('/').pop());
      const row = await findOwnDesign(id, user);
      if (!row) return sendError(res, 404, 'Design not found');
      return sendJson(res, 200, { design: accountDesignRow(row) });
    }

    if (method === 'POST' && pathname === '/api/account/designs') {
      const user = await requireAuth(req, res);
      if (!user) return;
      const body = await readJsonBody(req);
      const name = sanitizeString(body.name || '', 160);
      const frontUrl = sanitizeImageUrl(body.image_front_url || '') || '';
      const backUrl = sanitizeImageUrl(body.image_back_url || '') || '';
      const metadata = (body.metadata && typeof body.metadata === 'object') ? body.metadata : {};
      const rawImages = Array.isArray(body.raw_images) ? body.raw_images.map(sanitizeImageUrl).filter(Boolean) : [];
      const { rows } = await query(
        `INSERT INTO custom_designs (name, customer_id, customer_email, image_front_url, image_back_url, metadata, raw_images, notes)
         VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb, '')
         RETURNING id`,
        [name, user.id, user.email, frontUrl, backUrl, JSON.stringify(metadata), JSON.stringify(rawImages)]
      );
      broadcastEvent('custom_designs', 'created');
      return sendJson(res, 201, { id: Number(rows[0].id) });
    }

    if (method === 'PUT' && /^\/api\/account\/designs\/\d+$/.test(pathname)) {
      const user = await requireAuth(req, res);
      if (!user) return;
      const id = Number(pathname.split('/').pop());
      const row = await findOwnDesign(id, user);
      if (!row) return sendError(res, 404, 'Design not found');
      const body = await readJsonBody(req);
      const name = sanitizeString(body.name || '', 160);
      const frontUrl = sanitizeImageUrl(body.image_front_url || '') || '';
      const backUrl = sanitizeImageUrl(body.image_back_url || '') || '';
      const metadata = (body.metadata && typeof body.metadata === 'object') ? body.metadata : {};
      const rawImages = Array.isArray(body.raw_images) ? body.raw_images.map(sanitizeImageUrl).filter(Boolean) : [];
      await query(
        `UPDATE custom_designs
         SET name = $1, customer_id = $2, customer_email = $3, image_front_url = $4, image_back_url = $5,
             metadata = $6::jsonb, raw_images = $7::jsonb, updated_at = NOW()
         WHERE id = $8`,
        [name, user.id, user.email, frontUrl, backUrl, JSON.stringify(metadata), JSON.stringify(rawImages), id]
      );
      broadcastEvent('custom_designs', 'updated');
      return sendJson(res, 200, { id });
    }

    if (method === 'DELETE' && /^\/api\/account\/designs\/\d+$/.test(pathname)) {
      const user = await requireAuth(req, res);
      if (!user) return;
      const id = Number(pathname.split('/').pop());
      const row = await findOwnDesign(id, user);
      if (!row) return sendError(res, 404, 'Design not found');
      await query('DELETE FROM custom_designs WHERE id = $1', [id]);
      broadcastEvent('custom_designs', 'deleted');
      return sendJson(res, 200, { ok: true });
    }

    // ==================== BACK-OFFICE ADMIN ENDPOINTS ====================

    if (method === 'GET' && pathname === '/api/admin/dashboard') {
      const admin = await requireAdmin(req, res);
      if (!admin) return;

      const [revRes, pendRes, prodRes, custRes, subRes, recentRes, lowRes, statusRes, catRes] = await Promise.all([
        query("SELECT COALESCE(SUM(total), 0)::float AS total_revenue, COUNT(*)::int AS order_count FROM orders WHERE status != 'cancelled'"),
        query("SELECT COUNT(*)::int AS cnt FROM orders WHERE status = 'pending'"),
        query(`
          SELECT
            COUNT(*)::int AS total_products,
            SUM(CASE WHEN active = TRUE THEN 1 ELSE 0 END)::int AS active_products,
            SUM(CASE WHEN stock_qty <= low_stock_threshold THEN 1 ELSE 0 END)::int AS low_stock_count,
            SUM(CASE WHEN stock_qty = 0 THEN 1 ELSE 0 END)::int AS out_of_stock_count
          FROM products
        `),
        query("SELECT COUNT(*)::int AS cnt FROM users WHERE role = 'customer'"),
        query('SELECT COUNT(*)::int AS cnt FROM subscribers'),
        query('SELECT * FROM orders ORDER BY created_at DESC, id DESC LIMIT 8'),
        query(`
          SELECT p.*, c.name AS category_name, c.slug AS category_slug
          FROM products p LEFT JOIN categories c ON c.id = p.category_id
          WHERE p.stock_qty <= p.low_stock_threshold ORDER BY p.stock_qty ASC LIMIT 8
        `),
        query('SELECT status, COUNT(*)::int AS count, COALESCE(SUM(total), 0)::float AS revenue FROM orders GROUP BY status'),
        query(`
          SELECT c.name, COUNT(p.id)::int AS product_count, COALESCE(SUM(p.stock_qty), 0)::int AS total_stock
          FROM categories c LEFT JOIN products p ON p.category_id = c.id
          GROUP BY c.id ORDER BY c.sort_order ASC
        `)
      ]);

      return sendJson(res, 200, {
        kpis: {
          total_revenue: Number(revRes.rows[0].total_revenue || 0),
          total_orders: Number(revRes.rows[0].order_count || 0),
          pending_orders: Number(pendRes.rows[0].cnt || 0),
          total_products: Number(prodRes.rows[0].total_products || 0),
          active_products: Number(prodRes.rows[0].active_products || 0),
          low_stock_count: Number(prodRes.rows[0].low_stock_count || 0),
          out_of_stock_count: Number(prodRes.rows[0].out_of_stock_count || 0),
          customers: Number(custRes.rows[0].cnt || 0),
          subscribers: Number(subRes.rows[0].cnt || 0)
        },
        recentOrders: await Promise.all(recentRes.rows.map(getOrderWithItems)),
        lowStockProducts: lowRes.rows.map(serializeProduct),
        statusBreakdown: statusRes.rows,
        categoryBreakdown: catRes.rows,
        liveStorefrontListeners: getConnectedClientCount()
      });
    }

    if (method === 'POST' && pathname === '/api/admin/upload') {
      const admin = await requireAdmin(req, res);
      if (!admin) return;
      if (!rateLimit(req, res, 'upload', 60, 5 * 60 * 1000)) return;
      const body = await readJsonBody(req, 12 * 1024 * 1024);
      const dataUrl = String(body.dataUrl || '');
      const match = dataUrl.match(/^data:image\/(png|jpeg|jpg|webp|gif);base64,([A-Za-z0-9+/=]+)$/);
      if (!match) return sendError(res, 400, 'Invalid image format. Allowed: PNG, JPG, WEBP, GIF.');
      const buffer = Buffer.from(match[2], 'base64');
      if (buffer.length > 6 * 1024 * 1024) return sendError(res, 400, 'Image exceeds 6MB limit');
      const detectedExt = imageExtFromBuffer(buffer);
      if (!detectedExt) return sendError(res, 400, 'This file is not a valid image.');
      const filename = `q7-${Date.now()}-${crypto.randomBytes(4).toString('hex')}${detectedExt}`;
      let url;
      try {
        url = await persistUploadedImage(buffer, filename, detectedExt);
      } catch (err) {
        console.error('Image upload failed:', err.message);
        return sendError(res, 503, 'Image upload failed. Please try again.');
      }
      await logAudit(admin.email, 'UPLOAD', 'media', filename, `Uploaded ${filename}`);
      return sendJson(res, 201, { url, filename });
    }

    // Custom T-shirt designs saved from the storefront editor
    if (method === 'GET' && pathname === '/api/admin/custom-designs') {
      const admin = await requireAdmin(req, res);
      if (!admin) return;
      const { rows } = await query(`
        SELECT id, name, customer_id, customer_email, image_front_url, image_back_url,
               metadata, raw_images, notes, status, created_at, updated_at
        FROM custom_designs ORDER BY created_at DESC, id DESC
      `);
      return sendJson(res, 200, { designs: rows.map(r => ({
        id: Number(r.id),
        name: r.name || '',
        customer_id: r.customer_id ? Number(r.customer_id) : null,
        customer_email: r.customer_email || '',
        image_front_url: r.image_front_url || '',
        image_back_url: r.image_back_url || '',
        metadata: (typeof r.metadata === 'string') ? safeJsonParse(r.metadata, {}) : (r.metadata || {}),
        raw_images: Array.isArray(r.raw_images) ? r.raw_images : safeJsonParse(r.raw_images, []),
        notes: r.notes || '',
        status: r.status || 'new',
        created_at: r.created_at,
        updated_at: r.updated_at
      })) });
    }

    if (method === 'GET' && pathname.startsWith('/api/admin/custom-designs/')) {
      const admin = await requireAdmin(req, res);
      if (!admin) return;
      const id = Number(pathname.split('/').pop());
      if (!id) return sendError(res, 400, 'Invalid design id');
      const { rows } = await query(`
        SELECT id, name, customer_id, customer_email, image_front_url, image_back_url,
               metadata, raw_images, notes, status, created_at, updated_at
        FROM custom_designs WHERE id = $1
      `, [id]);
      if (rows.length === 0) return sendError(res, 404, 'Design not found');
      const r = rows[0];
      return sendJson(res, 200, { design: {
        id: Number(r.id),
        name: r.name || '',
        customer_id: r.customer_id ? Number(r.customer_id) : null,
        customer_email: r.customer_email || '',
        image_front_url: r.image_front_url || '',
        image_back_url: r.image_back_url || '',
        metadata: (typeof r.metadata === 'string') ? safeJsonParse(r.metadata, {}) : (r.metadata || {}),
        raw_images: Array.isArray(r.raw_images) ? r.raw_images : safeJsonParse(r.raw_images, []),
        notes: r.notes || '',
        status: r.status || 'new',
        created_at: r.created_at,
        updated_at: r.updated_at
      } });
    }

    if (method === 'POST' && pathname === '/api/admin/custom-designs') {
      const admin = await requireAdmin(req, res);
      if (!admin) return;
      const body = await readJsonBody(req);
      const name = sanitizeString(body.name || '', 160);
      const customerEmail = sanitizeString(body.customer_email || '', 160);
      const frontUrl = sanitizeImageUrl(body.image_front_url || '') || '';
      const backUrl = sanitizeImageUrl(body.image_back_url || '') || '';
      const metadata = (body.metadata && typeof body.metadata === 'object') ? body.metadata : {};
      const rawImages = Array.isArray(body.raw_images) ? body.raw_images.map(sanitizeImageUrl).filter(Boolean) : [];
      const notes = sanitizeString(body.notes || '', 1000);
      const { rows } = await query(
        `INSERT INTO custom_designs (name, customer_email, image_front_url, image_back_url, metadata, raw_images, notes)
         VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb, $7)
         RETURNING id`,
        [name, customerEmail, frontUrl, backUrl, JSON.stringify(metadata), JSON.stringify(rawImages), notes]
      );
      await logAudit(admin.email, 'CREATE', 'custom_design', rows[0].id, `Saved custom design "${name}"`);
      broadcastEvent('custom_designs', 'created');
      return sendJson(res, 201, { id: Number(rows[0].id) });
    }

    if (method === 'PATCH' && pathname.startsWith('/api/admin/custom-designs/')) {
      const admin = await requireAdmin(req, res);
      if (!admin) return;
      const id = Number(pathname.split('/').pop());
      if (!id) return sendError(res, 400, 'Invalid design id');
      const body = await readJsonBody(req);
      const status = sanitizeString(body.status || '', 30);
      if (status) {
        await query('UPDATE custom_designs SET status = $1, updated_at = NOW() WHERE id = $2', [status, id]);
      }
      await logAudit(admin.email, 'UPDATE', 'custom_design', id, `Status ${status}`);
      broadcastEvent('custom_designs', 'updated');
      return sendJson(res, 200, { ok: true });
    }

    if (method === 'DELETE' && pathname.startsWith('/api/admin/custom-designs/')) {
      const admin = await requireAdmin(req, res);
      if (!admin) return;
      const id = Number(pathname.split('/').pop());
      if (!id) return sendError(res, 400, 'Invalid design id');
      await query('DELETE FROM custom_designs WHERE id = $1', [id]);
      await logAudit(admin.email, 'DELETE', 'custom_design', id, 'Deleted custom design');
      broadcastEvent('custom_designs', 'deleted');
      return sendJson(res, 200, { ok: true });
    }

    // Admin Products CRUD
    if (method === 'GET' && pathname === '/api/admin/products') {
      const admin = await requireAdmin(req, res);
      if (!admin) return;
      const { rows } = await query(`
        SELECT p.*, c.name AS category_name, c.slug AS category_slug
        FROM products p LEFT JOIN categories c ON c.id = p.category_id
        ORDER BY p.updated_at DESC, p.id DESC
      `);
      return sendJson(res, 200, { products: rows.map(serializeProduct) });
    }

    if (method === 'POST' && pathname === '/api/admin/products') {
      const admin = await requireAdmin(req, res);
      if (!admin) return;
      const body = await readJsonBody(req);
      const name = sanitizeString(body.name, 140);
      const sku = sanitizeString(body.sku || `Q7-${crypto.randomInt(1000, 9999)}`, 40).toUpperCase();
      if (!name) return sendError(res, 400, 'Product name is required');

      const { rows: dup } = await query('SELECT id FROM products WHERE UPPER(sku) = $1', [sku]);
      if (dup.length > 0) return sendError(res, 409, `SKU "${sku}" already exists`);

      const slug = await ensureUniqueSlug('products', body.slug || name);
      const categoryId = body.category_id ? Number(body.category_id) : null;
      const description = sanitizeString(body.description || '', 2000);
      const material = sanitizeString(body.material || '100% Combed Cotton', 160);
      const fit = sanitizeString(body.fit || 'Regular Fit', 80);
      const price = Math.max(0, toNumber(body.price, 0));
      const comparePrice = body.compare_price !== '' && body.compare_price !== null && body.compare_price !== undefined ? Math.max(0, toNumber(body.compare_price, 0)) : null;
      const badge = sanitizeString(body.badge || '', 24).toUpperCase();
      const sizes = Array.isArray(body.sizes) && body.sizes.length > 0 ? body.sizes.map(s => sanitizeString(s, 10).toUpperCase()).filter(Boolean) : ['S', 'M', 'L', 'XL', 'XXL'];
      const colors = Array.isArray(body.colors) && body.colors.length > 0 ? body.colors.map(c => ({ name: sanitizeString(c.name || 'Black', 40), hex: sanitizeString(c.hex || '#111111', 20) })) : [{ name: 'Obsidian Black', hex: '#111111' }];
      const stockQty = toPositiveInt(body.stock_qty, 0);
      const lowStockThreshold = toPositiveInt(body.low_stock_threshold, 10);
      const featured = Boolean(body.featured);
      const active = body.active !== false;
      const gallery = Array.isArray(body.gallery) ? body.gallery.map(sanitizeImageUrl).filter(Boolean) : [];
      const imageUrl = sanitizeImageUrl(body.image_url) || gallery[0] || '';
      if (imageUrl && !gallery.includes(imageUrl)) gallery.unshift(imageUrl);

      const { rows } = await query(
        `INSERT INTO products (
          sku, name, slug, category_id, description, material, fit,
          price, compare_price, badge, sizes_json, colors_json,
          stock_qty, low_stock_threshold, featured, active, image_url, gallery_json, rating, review_count
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb,$12::jsonb,$13,$14,$15,$16,$17,$18::jsonb,0,0)
        RETURNING *`,
        [
          sku, name, slug, categoryId, description, material, fit,
          price, comparePrice, badge, JSON.stringify(sizes), JSON.stringify(colors),
          stockQty, lowStockThreshold, featured, active, imageUrl, JSON.stringify(gallery)
        ]
      );
      const createdId = rows[0].id;
      const { rows: full } = await query(
        `SELECT p.*, c.name AS category_name, c.slug AS category_slug
         FROM products p LEFT JOIN categories c ON c.id = p.category_id WHERE p.id = $1`,
        [createdId]
      );
      await logAudit(admin.email, 'CREATE', 'product', createdId, `Created "${name}" (${sku}) at ${price}`);
      broadcastEvent('products', 'created', { productId: Number(createdId), name });
      return sendJson(res, 201, { product: serializeProduct(full[0]) });
    }

    const adminProdMatch = pathname.match(/^\/api\/admin\/products\/(\d+)$/);
    if (adminProdMatch) {
      const admin = await requireAdmin(req, res);
      if (!admin) return;
      const id = Number(adminProdMatch[1]);
      const { rows: exRows } = await query('SELECT * FROM products WHERE id = $1', [id]);
      const existing = exRows[0];
      if (!existing) return sendError(res, 404, 'Product not found');

      if (method === 'PUT' || method === 'PATCH') {
        const body = await readJsonBody(req);
        const name = body.name !== undefined ? sanitizeString(body.name, 140) : existing.name;
        const sku = body.sku !== undefined ? sanitizeString(body.sku, 40).toUpperCase() : existing.sku;
        if (!name) return sendError(res, 400, 'Product name cannot be empty');

        const { rows: dup } = await query('SELECT id FROM products WHERE UPPER(sku) = $1 AND id != $2', [sku, id]);
        if (dup.length > 0) return sendError(res, 409, `SKU "${sku}" is already used by another product`);

        const slug = body.name !== undefined && body.name !== existing.name ? await ensureUniqueSlug('products', body.slug || name, id) : existing.slug;
        const categoryId = body.category_id !== undefined ? (body.category_id ? Number(body.category_id) : null) : existing.category_id;
        const description = body.description !== undefined ? sanitizeString(body.description, 2000) : existing.description;
        const material = body.material !== undefined ? sanitizeString(body.material, 160) : existing.material;
        const fit = body.fit !== undefined ? sanitizeString(body.fit, 80) : existing.fit;
        const price = body.price !== undefined ? Math.max(0, toNumber(body.price, existing.price)) : existing.price;
        const comparePrice = body.compare_price !== undefined ? (body.compare_price === '' || body.compare_price === null ? null : Math.max(0, toNumber(body.compare_price, 0))) : existing.compare_price;
        const badge = body.badge !== undefined ? sanitizeString(body.badge, 24).toUpperCase() : existing.badge;
        const sizesJson = body.sizes !== undefined ? JSON.stringify((Array.isArray(body.sizes) ? body.sizes : []).map(s => sanitizeString(s, 10).toUpperCase()).filter(Boolean)) : JSON.stringify(existing.sizes_json);
        const colorsJson = body.colors !== undefined ? JSON.stringify((Array.isArray(body.colors) ? body.colors : []).map(c => ({ name: sanitizeString(c.name || 'Black', 40), hex: sanitizeString(c.hex || '#111111', 20) }))) : JSON.stringify(existing.colors_json);
        const stockQty = body.stock_qty !== undefined ? toPositiveInt(body.stock_qty, existing.stock_qty) : existing.stock_qty;
        const lowStockThreshold = body.low_stock_threshold !== undefined ? toPositiveInt(body.low_stock_threshold, existing.low_stock_threshold) : existing.low_stock_threshold;
        const featured = body.featured !== undefined ? Boolean(body.featured) : Boolean(existing.featured);
        const active = body.active !== undefined ? Boolean(body.active) : Boolean(existing.active);
        const imageUrl = body.image_url !== undefined ? (sanitizeImageUrl(body.image_url) || '') : existing.image_url;
        const galleryJson = body.gallery !== undefined ? JSON.stringify((Array.isArray(body.gallery) ? body.gallery : []).map(sanitizeImageUrl).filter(Boolean)) : (imageUrl !== existing.image_url ? JSON.stringify([imageUrl]) : JSON.stringify(existing.gallery_json));

        await query(
          `UPDATE products SET
            sku=$1, name=$2, slug=$3, category_id=$4, description=$5, material=$6, fit=$7,
            price=$8, compare_price=$9, badge=$10, sizes_json=$11::jsonb, colors_json=$12::jsonb,
            stock_qty=$13, low_stock_threshold=$14, featured=$15, active=$16,
            image_url=$17, gallery_json=$18::jsonb, updated_at=NOW()
          WHERE id=$19`,
          [sku, name, slug, categoryId, description, material, fit, price, comparePrice, badge, sizesJson, colorsJson, stockQty, lowStockThreshold, featured, active, imageUrl, galleryJson, id]
        );
        const { rows: full } = await query(
          `SELECT p.*, c.name AS category_name, c.slug AS category_slug
           FROM products p LEFT JOIN categories c ON c.id = p.category_id WHERE p.id = $1`,
          [id]
        );
        await logAudit(admin.email, 'UPDATE', 'product', id, `Updated "${name}" (price=${price}, stock=${stockQty}, active=${active})`);
        broadcastEvent('products', 'updated', { productId: id, name });
        return sendJson(res, 200, { product: serializeProduct(full[0]) });
      }

      if (method === 'DELETE') {
        await query('DELETE FROM products WHERE id = $1', [id]);
        await logAudit(admin.email, 'DELETE', 'product', id, `Deleted "${existing.name}" (${existing.sku})`);
        broadcastEvent('products', 'deleted', { productId: id, name: existing.name });
        return sendJson(res, 200, { message: 'Product deleted' });
      }
    }

    // Admin Categories CRUD
    if (method === 'GET' && pathname === '/api/admin/categories') {
      const admin = await requireAdmin(req, res);
      if (!admin) return;
      const { rows } = await query(`
        SELECT c.*, (SELECT COUNT(*)::int FROM products p WHERE p.category_id = c.id) AS product_count
        FROM categories c ORDER BY c.sort_order ASC, c.id ASC
      `);
      return sendJson(res, 200, { categories: rows.map(c => ({ ...c, id: Number(c.id) })) });
    }

    if (method === 'POST' && pathname === '/api/admin/categories') {
      const admin = await requireAdmin(req, res);
      if (!admin) return;
      const body = await readJsonBody(req);
      const name = sanitizeString(body.name, 80);
      if (!name) return sendError(res, 400, 'Category name is required');
      const slug = await ensureUniqueSlug('categories', body.slug || name);
      const { rows } = await query(
        `INSERT INTO categories (name, slug, description, image_url, sort_order, active)
         VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`,
        [name, slug, sanitizeString(body.description || '', 300), sanitizeImageUrl(body.image_url) || '/uploads/q7-logo.png', toPositiveInt(body.sort_order, 0), body.active !== false]
      );
      await logAudit(admin.email, 'CREATE', 'category', rows[0].id, `Created category "${name}"`);
      broadcastEvent('storefront', 'category_created', { categoryId: Number(rows[0].id) });
      return sendJson(res, 201, { category: { ...rows[0], id: Number(rows[0].id) } });
    }

    const adminCatMatch = pathname.match(/^\/api\/admin\/categories\/(\d+)$/);
    if (adminCatMatch) {
      const admin = await requireAdmin(req, res);
      if (!admin) return;
      const id = Number(adminCatMatch[1]);
      const { rows: exRows } = await query('SELECT * FROM categories WHERE id = $1', [id]);
      const existing = exRows[0];
      if (!existing) return sendError(res, 404, 'Category not found');

      if (method === 'PUT' || method === 'PATCH') {
        const body = await readJsonBody(req);
        const name = body.name !== undefined ? sanitizeString(body.name, 80) : existing.name;
        const slug = body.name !== undefined && body.name !== existing.name ? await ensureUniqueSlug('categories', body.slug || name, id) : existing.slug;
        const { rows } = await query(
          `UPDATE categories SET name=$1, slug=$2, description=$3, image_url=$4, sort_order=$5, active=$6, updated_at=NOW() WHERE id=$7 RETURNING *`,
          [name, slug, body.description !== undefined ? sanitizeString(body.description, 300) : existing.description, body.image_url !== undefined ? (sanitizeImageUrl(body.image_url) || existing.image_url) : existing.image_url, body.sort_order !== undefined ? toPositiveInt(body.sort_order, existing.sort_order) : existing.sort_order, body.active !== undefined ? Boolean(body.active) : Boolean(existing.active), id]
        );
        await logAudit(admin.email, 'UPDATE', 'category', id, `Updated category "${name}"`);
        broadcastEvent('storefront', 'category_updated', { categoryId: id });
        return sendJson(res, 200, { category: { ...rows[0], id: Number(rows[0].id) } });
      }
      if (method === 'DELETE') {
        await query('DELETE FROM categories WHERE id = $1', [id]);
        await logAudit(admin.email, 'DELETE', 'category', id, `Deleted category "${existing.name}"`);
        broadcastEvent('storefront', 'category_deleted', { categoryId: id });
        return sendJson(res, 200, { message: 'Category deleted' });
      }
    }

    // Admin Orders
    if (method === 'GET' && pathname === '/api/admin/orders') {
      const admin = await requireAdmin(req, res);
      if (!admin) return;
      const statusFilter = (urlObj.searchParams.get('status') || '').trim().toLowerCase();
      const search = (urlObj.searchParams.get('search') || '').trim().toLowerCase();

      let sql = 'SELECT * FROM orders WHERE 1=1';
      const params = [];
      let idx = 1;
      if (statusFilter && statusFilter !== 'all') { sql += ` AND status = $${idx++}`; params.push(statusFilter); }
      if (search) { sql += ` AND (LOWER(order_number) LIKE $${idx} OR LOWER(customer_name) LIKE $${idx} OR LOWER(email) LIKE $${idx} OR LOWER(phone) LIKE $${idx})`; params.push(`%${search}%`); idx++; }
      sql += ' ORDER BY created_at DESC, id DESC';

      const { rows } = await query(sql, params);
      return sendJson(res, 200, { orders: await Promise.all(rows.map(getOrderWithItems)) });
    }

    const adminOrderStatusMatch = pathname.match(/^\/api\/admin\/orders\/(\d+)\/status$/);
    if (method === 'PATCH' && adminOrderStatusMatch) {
      const admin = await requireAdmin(req, res);
      if (!admin) return;
      const id = Number(adminOrderStatusMatch[1]);
      const { rows: oRows } = await query('SELECT * FROM orders WHERE id = $1', [id]);
      const order = oRows[0];
      if (!order) return sendError(res, 404, 'Order not found');

      const body = await readJsonBody(req);
      const status = sanitizeString(body.status, 20).toLowerCase();
      if (!ALLOWED_ORDER_STATUSES.includes(status)) return sendError(res, 400, `Invalid status. Allowed: ${ALLOWED_ORDER_STATUSES.join(', ')}`);
      if (!canChangeOrderStatus(order.status, status)) {
        if (order.status === 'cancelled') return sendError(res, 400, 'This order is cancelled. A cancelled order cannot be changed.');
        if (order.status === 'delivered') return sendError(res, 400, 'This order is delivered. A delivered order cannot be changed.');
        return sendError(res, 400, `Order cannot move from ${order.status} to ${status}. Next allowed: ${(ORDER_STATUS_FLOW[order.status] || ['none']).join(', ')}`);
      }
      // A UPI order must be marked as paid before it can be confirmed.
      if (status === 'confirmed' && String(order.payment_method || '').toUpperCase() === 'UPI' && String(order.payment_status) !== 'paid') {
        return sendError(res, 400, 'Payment is pending for this UPI order. Mark it as paid first, then confirm the order.');
      }

      // Restore stock and coupon usage when an order is cancelled.
      if (status === 'cancelled' && order.status !== 'cancelled') {
        await withTransaction(async (client) => {
          const { rows: items } = await client.query('SELECT product_id, qty FROM order_items WHERE order_id = $1', [id]);
          for (const it of items) {
            if (it.product_id) {
              await client.query('UPDATE products SET stock_qty = stock_qty + $1, updated_at = NOW() WHERE id = $2', [it.qty, it.product_id]);
            }
          }
          if (order.coupon_code) {
            await client.query('UPDATE coupons SET used_count = GREATEST(0, used_count - 1) WHERE UPPER(code) = UPPER($1)', [order.coupon_code]);
          }
        });
      }

      const { rows: upd } = await query('UPDATE orders SET status=$1, updated_at=NOW() WHERE id=$2 RETURNING *', [status, id]);
      await logAudit(admin.email, 'UPDATE_STATUS', 'order', order.order_number, `${order.status} → ${status}`);
      broadcastEvent('orders', 'status_updated', { orderId: id, orderNumber: order.order_number, status });
      broadcastEvent('products', 'stock_updated');
      return sendJson(res, 200, { order: await getOrderWithItems(upd[0]) });
    }

    // Admin: mark a UPI order as paid (or move it back if needed).
    const adminOrderPaymentMatch = pathname.match(/^\/api\/admin\/orders\/(\d+)\/payment$/);
    if (method === 'PATCH' && adminOrderPaymentMatch) {
      const admin = await requireAdmin(req, res);
      if (!admin) return;
      const id = Number(adminOrderPaymentMatch[1]);
      const { rows: oRows } = await query('SELECT * FROM orders WHERE id = $1', [id]);
      const order = oRows[0];
      if (!order) return sendError(res, 404, 'Order not found');
      if (String(order.payment_method || '').toUpperCase() !== 'UPI') {
        return sendError(res, 400, 'Only UPI orders can be marked as paid here.');
      }
      if (order.status === 'cancelled') return sendError(res, 400, 'This order is cancelled.');
      const body = await readJsonBody(req);
      const next = sanitizeString(body.payment_status, 20).toLowerCase();
      if (!['paid', 'submitted', 'pending'].includes(next)) {
        return sendError(res, 400, 'Invalid payment status. Allowed: paid, submitted, pending');
      }
      if (String(order.payment_status) === next) {
        return sendJson(res, 200, { order: await getOrderWithItems(order) });
      }
      const { rows: upd } = await query(
        `UPDATE orders
         SET payment_status = $1,
             paid_at = CASE WHEN $1 = 'paid' THEN NOW() ELSE NULL END,
             paid_by = CASE WHEN $1 = 'paid' THEN $2 ELSE '' END,
             updated_at = NOW()
         WHERE id = $3 RETURNING *`,
        [next, admin.email || '', id]
      );
      await logAudit(admin.email, next === 'paid' ? 'MARK_PAID' : 'PAYMENT_REOPEN', 'order', order.order_number, `${order.payment_status} → ${next}${order.upi_utr ? ` (UTR ${order.upi_utr})` : ''}`);
      broadcastEvent('orders', 'payment_updated', { orderId: id, orderNumber: order.order_number, payment_status: next });
      return sendJson(res, 200, { order: await getOrderWithItems(upd[0]) });
    }

    // Admin Coupons
    if (method === 'GET' && pathname === '/api/admin/coupons') {
      const admin = await requireAdmin(req, res);
      if (!admin) return;
      const { rows } = await query('SELECT * FROM coupons ORDER BY id DESC');
      return sendJson(res, 200, { coupons: rows.map(c => normalizeCoupon(c)) });
    }

    if (method === 'POST' && pathname === '/api/admin/coupons') {
      const admin = await requireAdmin(req, res);
      if (!admin) return;
      const body = await readJsonBody(req);
      const code = sanitizeString(body.code, 40).toUpperCase();
      if (!code) return sendError(res, 400, 'Coupon code is required');
      const built = buildCouponFields(body, {});
      if (built.error) return sendError(res, 400, built.error);
      const f = built.fields;
      const { rows: dup } = await query('SELECT id FROM coupons WHERE UPPER(code) = $1', [code]);
      if (dup.length > 0) return sendError(res, 409, 'Coupon code already exists');

      const { rows } = await query(
        `INSERT INTO coupons (
          code, type, value, min_order, max_discount, tiers, max_uses, active, expires_at,
          title, description, notes, starts_at, per_customer_limit, first_order_only, min_items,
          applies_to, category_ids, product_ids, show_on_storefront, priority
        ) VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18::jsonb,$19::jsonb,$20,$21) RETURNING *`,
        [
          code, f.type, f.value, f.min_order, f.max_discount, JSON.stringify(f.tiers), f.max_uses, f.active, f.expires_at,
          f.title, f.description, f.notes, f.starts_at, f.per_customer_limit, f.first_order_only, f.min_items,
          f.applies_to, JSON.stringify(f.category_ids), JSON.stringify(f.product_ids), f.show_on_storefront, f.priority
        ]
      );
      await logAudit(admin.email, 'CREATE', 'coupon', code, `${f.type} ${f.value}${f.max_discount ? ` max ${f.max_discount}` : ''}${f.tiers.length ? ` slabs ${f.tiers.length}` : ''}`);
      broadcastEvent('storefront', 'coupon_updated');
      return sendJson(res, 201, { coupon: normalizeCoupon(rows[0]) });
    }

    const adminCouponMatch = pathname.match(/^\/api\/admin\/coupons\/(\d+)$/);
    if (adminCouponMatch) {
      const admin = await requireAdmin(req, res);
      if (!admin) return;
      const id = Number(adminCouponMatch[1]);
      const { rows: exRows } = await query('SELECT * FROM coupons WHERE id = $1', [id]);
      const existing = exRows[0];
      if (!existing) return sendError(res, 404, 'Coupon not found');

      if (method === 'PATCH' || method === 'PUT') {
        const body = await readJsonBody(req);
        const built = buildCouponFields(body, normalizeCoupon(existing));
        if (built.error) return sendError(res, 400, built.error);
        const f = built.fields;
        const { rows } = await query(
          `UPDATE coupons SET type=$1, value=$2, min_order=$3, max_discount=$4, tiers=$5::jsonb,
             max_uses=$6, active=$7, expires_at=$8,
             title=$10, description=$11, notes=$12, starts_at=$13, per_customer_limit=$14,
             first_order_only=$15, min_items=$16, applies_to=$17, category_ids=$18::jsonb,
             product_ids=$19::jsonb, show_on_storefront=$20, priority=$21
           WHERE id=$9 RETURNING *`,
          [
            f.type, f.value, f.min_order, f.max_discount, JSON.stringify(f.tiers), f.max_uses, f.active, f.expires_at,
            id,
            f.title, f.description, f.notes, f.starts_at, f.per_customer_limit, f.first_order_only, f.min_items,
            f.applies_to, JSON.stringify(f.category_ids), JSON.stringify(f.product_ids), f.show_on_storefront, f.priority
          ]
        );
        await logAudit(admin.email, 'UPDATE', 'coupon', existing.code, `active=${rows[0].active} ${f.type} ${f.value}${f.max_discount ? ` max ${f.max_discount}` : ''}${f.tiers.length ? ` slabs ${f.tiers.length}` : ''}`);
        broadcastEvent('storefront', 'coupon_updated');
        return sendJson(res, 200, { coupon: normalizeCoupon(rows[0]) });
      }
      if (method === 'DELETE') {
        await query('DELETE FROM coupons WHERE id = $1', [id]);
        await logAudit(admin.email, 'DELETE', 'coupon', existing.code, 'Deleted coupon');
        broadcastEvent('storefront', 'coupon_updated');
        return sendJson(res, 200, { message: 'Coupon deleted' });
      }
    }

    // Admin Settings CMS
    if (method === 'GET' && pathname === '/api/admin/settings') {
      const admin = await requireAdmin(req, res);
      if (!admin) return;
      return sendJson(res, 200, { settings: await getAllSettings() });
    }

    if (method === 'PUT' && pathname === '/api/admin/settings') {
      const admin = await requireAdmin(req, res);
      if (!admin) return;
      const body = await readJsonBody(req);
      const updates = body.settings && typeof body.settings === 'object' ? body.settings : body;
      if (Object.prototype.hasOwnProperty.call(updates, 'upi_id')) {
        const cleanUpi = sanitizeString(updates.upi_id, 120).trim();
        if (cleanUpi && !isValidUpiId(cleanUpi)) {
          return sendError(res, 400, 'Enter a valid UPI ID, for example q7brothers@bank');
        }
        updates.upi_id = cleanUpi;
      }
      if (Object.prototype.hasOwnProperty.call(updates, 'upi_payee_name')) {
        updates.upi_payee_name = sanitizeString(updates.upi_payee_name, 80).trim();
      }
      const savedKeys = [];
      await withTransaction(async (client) => {
        for (const [k, v] of Object.entries(updates)) {
          const cleanKey = sanitizeString(k, 60);
          if (!cleanKey || !WRITABLE_SETTING_KEYS.has(cleanKey)) continue;
          savedKeys.push(cleanKey);
          await client.query(
            `INSERT INTO storefront_settings (key, value_json, updated_at)
             VALUES ($1, $2::jsonb, NOW())
             ON CONFLICT (key) DO UPDATE SET value_json = EXCLUDED.value_json, updated_at = NOW()`,
            [cleanKey, JSON.stringify(v)]
          );
        }
      });
      await logAudit(admin.email, 'UPDATE', 'settings', 'storefront', `Updated keys: ${savedKeys.join(', ')}`);
      broadcastEvent('storefront', 'settings_updated');
      return sendJson(res, 200, { settings: await getAllSettings(), message: 'Storefront settings saved to Supabase' });
    }

    // Admin Banners CMS
    if (method === 'GET' && pathname === '/api/admin/banners') {
      const admin = await requireAdmin(req, res);
      if (!admin) return;
      const { rows } = await query('SELECT * FROM banners ORDER BY sort_order ASC, id ASC');
      return sendJson(res, 200, { banners: rows.map(b => ({ ...b, id: Number(b.id) })) });
    }

    if (method === 'POST' && pathname === '/api/admin/banners') {
      const admin = await requireAdmin(req, res);
      if (!admin) return;
      const body = await readJsonBody(req);
      const title = sanitizeString(body.title, 120);
      if (!title) return sendError(res, 400, 'Banner title is required');
      const { rows } = await query(
        `INSERT INTO banners (title, subtitle, badge, cta_text, cta_link, image_url, placement, sort_order, active)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *`,
        [title, sanitizeString(body.subtitle || '', 260), sanitizeString(body.badge || '', 40).toUpperCase(), sanitizeString(body.cta_text || 'Shop Now', 40), sanitizeString(body.cta_link || '#catalog', 160), sanitizeImageUrl(body.image_url) || '/uploads/prod-obsidian-tee.jpg', sanitizeString(body.placement || 'hero', 30), toPositiveInt(body.sort_order, 0), body.active !== false]
      );
      await logAudit(admin.email, 'CREATE', 'banner', rows[0].id, `Created banner "${title}"`);
      broadcastEvent('storefront', 'banner_updated');
      return sendJson(res, 201, { banner: { ...rows[0], id: Number(rows[0].id) } });
    }

    const adminBannerMatch = pathname.match(/^\/api\/admin\/banners\/(\d+)$/);
    if (adminBannerMatch) {
      const admin = await requireAdmin(req, res);
      if (!admin) return;
      const id = Number(adminBannerMatch[1]);
      const { rows: exRows } = await query('SELECT * FROM banners WHERE id = $1', [id]);
      const existing = exRows[0];
      if (!existing) return sendError(res, 404, 'Banner not found');

      if (method === 'PUT' || method === 'PATCH') {
        const body = await readJsonBody(req);
        const { rows } = await query(
          `UPDATE banners SET title=$1, subtitle=$2, badge=$3, cta_text=$4, cta_link=$5, image_url=$6, sort_order=$7, active=$8, updated_at=NOW() WHERE id=$9 RETURNING *`,
          [body.title !== undefined ? sanitizeString(body.title, 120) : existing.title, body.subtitle !== undefined ? sanitizeString(body.subtitle, 260) : existing.subtitle, body.badge !== undefined ? sanitizeString(body.badge, 40).toUpperCase() : existing.badge, body.cta_text !== undefined ? sanitizeString(body.cta_text, 40) : existing.cta_text, body.cta_link !== undefined ? sanitizeString(body.cta_link, 160) : existing.cta_link, body.image_url !== undefined ? (sanitizeImageUrl(body.image_url) || existing.image_url) : existing.image_url, body.sort_order !== undefined ? toPositiveInt(body.sort_order, existing.sort_order) : existing.sort_order, body.active !== undefined ? Boolean(body.active) : Boolean(existing.active), id]
        );
        await logAudit(admin.email, 'UPDATE', 'banner', id, `Updated banner "${rows[0].title}"`);
        broadcastEvent('storefront', 'banner_updated');
        return sendJson(res, 200, { banner: { ...rows[0], id: Number(rows[0].id) } });
      }
      if (method === 'DELETE') {
        await query('DELETE FROM banners WHERE id = $1', [id]);
        await logAudit(admin.email, 'DELETE', 'banner', id, `Deleted banner "${existing.title}"`);
        broadcastEvent('storefront', 'banner_updated');
        return sendJson(res, 200, { message: 'Banner deleted' });
      }
    }

    // Admin Customers & Subscribers
    if (method === 'GET' && pathname === '/api/admin/customers') {
      const admin = await requireAdmin(req, res);
      if (!admin) return;
      const [cRes, sRes] = await Promise.all([
        query(`
          SELECT u.id, u.name, u.email, u.phone, u.created_at,
            (SELECT COUNT(*)::int FROM orders o WHERE o.customer_id = u.id OR LOWER(o.email) = LOWER(u.email)) AS order_count,
            (SELECT COALESCE(SUM(o.total), 0)::float FROM orders o WHERE (o.customer_id = u.id OR LOWER(o.email) = LOWER(u.email)) AND o.status != 'cancelled') AS total_spent
          FROM users u WHERE u.role = 'customer' ORDER BY u.created_at DESC
        `),
        query('SELECT * FROM subscribers ORDER BY created_at DESC')
      ]);
      return sendJson(res, 200, { customers: cRes.rows, subscribers: sRes.rows });
    }

    // Admin Audit Logs
    if (method === 'GET' && pathname === '/api/admin/audit-logs') {
      const admin = await requireAdmin(req, res);
      if (!admin) return;
      const { rows } = await query('SELECT * FROM audit_logs ORDER BY id DESC LIMIT 100');
      return sendJson(res, 200, { logs: rows });
    }

    // ==================== DEVELOPER: EMPLOYEES & ROLES ====================
    // A developer account can list all users, create employees, edit them, change roles, and delete them.

    if (method === 'GET' && pathname === '/api/admin/users') {
      const dev = await requireDeveloper(req, res);
      if (!dev) return;
      const { rows } = await query(`
        SELECT u.id, u.name, u.email, u.phone, u.role, u.created_at,
          (u.auth_user_id IS NOT NULL) AS auth_linked,
          (SELECT COUNT(*)::int FROM orders o WHERE o.customer_id = u.id OR LOWER(o.email) = LOWER(u.email)) AS order_count
        FROM users u
        ORDER BY (CASE WHEN u.role = 'customer' THEN 1 ELSE 0 END) ASC, LOWER(u.name) ASC, u.id ASC
      `);
      const users = rows.map(r => ({
        ...publicUser(r),
        auth_linked: Boolean(r.auth_linked),
        order_count: Number(r.order_count || 0)
      }));
      return sendJson(res, 200, { users });
    }

    if (method === 'POST' && pathname === '/api/admin/users') {
      const dev = await requireDeveloper(req, res);
      if (!dev) return;
      const body = await readJsonBody(req);
      const role = normalizeUserRole(body.role || 'customer');
      const name = sanitizeString(body.name || '', 100);
      const email = String(body.email || '').trim().toLowerCase();
      const phone = normalizePhone(body.phone || '');
      const password = String(body.password || '');

      if (!role) return sendError(res, 400, 'Role must be customer, admin, developer, or admin,developer');
      if (!name) return sendError(res, 400, 'Full name is required');
      if (!isValidEmail(email)) return sendError(res, 400, 'Enter a valid email address');
      if (!phone) return sendError(res, 400, 'Enter a valid mobile number with country code (for example +91 98765 43210)');
      if (password.length < 6) return sendError(res, 400, 'Password must be at least 6 characters');

      const { rows: dupEmail } = await query('SELECT id FROM users WHERE LOWER(email) = $1', [email]);
      if (dupEmail.length > 0) return sendError(res, 409, `A user with email ${email} already exists`);
      const { rows: dupPhone } = await query('SELECT id FROM users WHERE phone = $1', [phone]);
      if (dupPhone.length > 0) return sendError(res, 409, `The mobile number ${phone} is already registered`);

      if (!isAuthConfigured()) {
        return sendError(res, 503, 'Supabase Auth is not configured. Add SUPABASE_URL and SUPABASE_PUBLISHABLE_KEY to backend/.env.');
      }

      let authUser = null;
      let emailConfirmationRequired = false;
      if (canAutoCreateAuthUsers()) {
        const created = await authCreateConfirmedUser({ email, password, name, phone });
        if (created.created) {
          authUser = created.user;
        } else if (created.exists) {
          authUser = await authAdminFindUserByEmail(email);
          if (!authUser) return sendError(res, 409, `A sign-in account with email ${email} already exists`);
        } else {
          return sendError(res, 502, `Could not create the sign-in account: ${created.reason}`);
        }
      } else {
        // No secret key: normal sign-up. It may need email confirmation before the first sign-in.
        const { authUser: created, session } = await authSignUp({ email, password, name, phone });
        authUser = created;
        emailConfirmationRequired = !session;
      }
      if (!authUser?.id) return sendError(res, 502, 'Supabase Auth did not return a user id');

      let row;
      try {
        const { rows } = await query(
          `INSERT INTO users (auth_user_id, name, email, phone, role)
           VALUES ($1, $2, $3, $4, $5)
           RETURNING id, name, email, phone, role, created_at`,
          [authUser.id, name, email, phone, role]
        );
        row = rows[0];
      } catch (err) {
        if (err.code === '23505') return sendError(res, 409, 'This email or mobile number is already used by another profile');
        throw err;
      }

      await logAudit(dev.email, 'CREATE', 'user', row.id, `Created ${role} account "${name}" <${email}>`);
      broadcastEvent('customers', 'created');
      return sendJson(res, 201, {
        user: publicUser(row),
        email_confirmation_required: emailConfirmationRequired
      });
    }

    const adminUserMatch = pathname.match(/^\/api\/admin\/users\/(\d+)$/);
    if (adminUserMatch) {
      const targetId = Number(adminUserMatch[1]);

      if (method === 'PUT') {
        const dev = await requireDeveloper(req, res);
        if (!dev) return;
        const { rows: found } = await query('SELECT * FROM users WHERE id = $1', [targetId]);
        const existing = found[0];
        if (!existing) return sendError(res, 404, 'User not found');

        const body = await readJsonBody(req);
        const has = (key) => Object.prototype.hasOwnProperty.call(body, key) && body[key] !== undefined;
        const name = has('name') ? sanitizeString(body.name, 100) : existing.name;
        const phone = has('phone') ? normalizePhone(body.phone) : existing.phone;
        const role = has('role') ? normalizeUserRole(body.role) : normalizeUserRole(existing.role);
        const newEmail = has('email') ? String(body.email || '').trim().toLowerCase() : String(existing.email || '').toLowerCase();
        const password = has('password') ? String(body.password || '') : '';

        if (!name) return sendError(res, 400, 'Full name cannot be empty');
        if (!phone) return sendError(res, 400, 'Enter a valid mobile number with country code (for example +91 98765 43210)');
        if (!role) return sendError(res, 400, 'Role must be customer, admin, developer, or admin,developer');
        if (!isValidEmail(newEmail)) return sendError(res, 400, 'Enter a valid email address');
        if (password !== '' && password.length < 6) return sendError(res, 400, 'Password must be at least 6 characters');

        const oldRole = normalizeUserRole(existing.role);
        const roleChanged = role !== oldRole;
        if (roleChanged) {
          if (Number(existing.id) === dev.id) {
            return sendError(res, 400, 'You cannot change your own role');
          }
          if (hasRole(existing.role, 'developer') && !hasRole(role, 'developer') && (await countOtherDevelopers(existing.id)) === 0) {
            return sendError(res, 400, 'At least one developer account must remain');
          }
        }

        const { rows: emailDup } = await query('SELECT id FROM users WHERE LOWER(email) = $1 AND id <> $2', [newEmail, existing.id]);
        if (emailDup.length > 0) return sendError(res, 409, `Email ${newEmail} is already used by another user`);
        const { rows: phoneDup } = await query('SELECT id FROM users WHERE phone = $1 AND id <> $2', [phone, existing.id]);
        if (phoneDup.length > 0) return sendError(res, 409, `The mobile number ${phone} is already registered`);

        const oldEmail = String(existing.email || '').toLowerCase();
        const emailChanged = newEmail !== oldEmail;
        let authId = existing.auth_user_id;
        if (!authId && canAutoCreateAuthUsers()) {
          const foundAuth = (await authAdminFindUserByEmail(oldEmail)) || (emailChanged ? await authAdminFindUserByEmail(newEmail) : null);
          if (foundAuth?.id) authId = foundAuth.id;
        }

        if (emailChanged || password !== '') {
          if (!authId) {
            return sendError(res, 400, 'This user has no sign-in account. Add SUPABASE_SERVICE_ROLE_KEY to backend/.env or create the account again.');
          }
          if (!canAutoCreateAuthUsers()) {
            return sendError(res, 400, 'Changing email or password needs SUPABASE_SERVICE_ROLE_KEY in backend/.env');
          }
          await authAdminUpdateUser(authId, {
            email: emailChanged ? newEmail : undefined,
            password: password || undefined,
            user_metadata: { name, phone }
          });
        }

        const { rows: updated } = await query(
          `UPDATE users SET
             auth_user_id = COALESCE(auth_user_id, $1::uuid),
             name = $2, email = $3, phone = $4, role = $5
           WHERE id = $6
           RETURNING id, name, email, phone, role, created_at`,
          [authId || null, name, newEmail, phone, role, existing.id]
        );
        const row = updated[0];

        const changes = [];
        if (name !== existing.name) changes.push(`name "${existing.name}" -> "${name}"`);
        if (emailChanged) changes.push(`email ${existing.email} -> ${newEmail}`);
        if (phone !== existing.phone) changes.push(`mobile ${existing.phone} -> ${phone}`);
        if (roleChanged) changes.push(`role ${existing.role} -> ${role}`);
        if (password !== '') changes.push('password reset');
        await logAudit(
          dev.email,
          roleChanged ? 'UPDATE_ROLE' : 'UPDATE',
          'user',
          row.id,
          `Updated ${name} <${newEmail}>: ${changes.join(', ') || 'no field changes'}`
        );
        broadcastEvent('customers', 'updated');
        return sendJson(res, 200, { user: publicUser(row) });
      }

      if (method === 'DELETE') {
        const dev = await requireDeveloper(req, res);
        if (!dev) return;
        const { rows: found } = await query('SELECT * FROM users WHERE id = $1', [targetId]);
        const existing = found[0];
        if (!existing) return sendError(res, 404, 'User not found');
        if (Number(existing.id) === dev.id) return sendError(res, 400, 'You cannot delete your own account');
        if (hasRole(existing.role, 'developer') && (await countOtherDevelopers(existing.id)) === 0) {
          return sendError(res, 400, 'At least one developer account must remain');
        }

        if (existing.auth_user_id && canAutoCreateAuthUsers()) {
          await authAdminDeleteUser(existing.auth_user_id);
        }
        await query('DELETE FROM users WHERE id = $1', [existing.id]);
        await logAudit(dev.email, 'DELETE', 'user', existing.id, `Deleted ${existing.role} account "${existing.name}" <${existing.email}>`);
        broadcastEvent('customers', 'deleted');
        return sendJson(res, 200, { message: 'Account deleted' });
      }
    }

    return sendError(res, 404, 'Route not found');
  } catch (err) {
    if (err instanceof AuthError) {
      return sendError(res, err.status || 400, err.message);
    }
    if (err && err.message === 'Request payload too large') {
      return sendError(res, 413, 'Request is too large');
    }
    if (err && err.message === 'Invalid JSON payload') {
      return sendError(res, 400, 'Invalid JSON payload');
    }
    console.error('[Q7 Backend Error]', err);
    return sendError(res, 500, 'Internal server error');
  }
});

const DAILY_PING_MS = 24 * 60 * 60 * 1000;
const SELF_URL = String(process.env.RENDER_EXTERNAL_URL || '').replace(/\/+$/, '');

// Render free web services sleep after 15 minutes with no traffic.
// Ping our own public health URL so the next customer does not wait for a cold start.
if (SELF_URL) {
  const KEEP_WARM_MS = 10 * 60 * 1000;
  setInterval(() => {
    fetch(`${SELF_URL}/api/health`).catch(() => {});
  }, KEEP_WARM_MS).unref();
}

async function runDailyKeepAlive() {
  try {
    await query('SELECT 1');
    console.log(`[Keep-Alive] Supabase DB ping OK at ${new Date().toISOString()}`);
  } catch (err) {
    console.error(`[Keep-Alive] Supabase DB ping failed:`, err.message);
  }
}

server.listen(PORT, HOST, () => {
  console.log(`✅ Q7 Brothers Backend API running at http://localhost:${PORT}`);
  console.log(`   Cloud Database: Supabase PostgreSQL`);
  console.log(`   Live SSE Stream: http://localhost:${PORT}/api/events`);
  runDailyKeepAlive();
  setInterval(runDailyKeepAlive, DAILY_PING_MS).unref();
});
