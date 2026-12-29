import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { db, initDatabase, getAllSettings, serializeProduct, logAudit } from './db.js';
import { hashPassword, verifyPassword, generateToken, generateOrderNumber, parseAuthToken } from './auth.js';
import { addEventClient, broadcastEvent, getConnectedClientCount } from './events.js';
import { sendOrderConfirmationEmail } from './order-email.js';
import {
  slugify,
  isValidEmail,
  safeJsonParse,
  toNumber,
  toPositiveInt,
  sanitizeString,
  sanitizeImageUrl,
  ALLOWED_ORDER_STATUSES,
  ORDER_STATUS_FLOW,
  canChangeOrderStatus
} from './validators.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const UPLOADS_DIR = path.resolve(__dirname, '..', 'uploads');
fs.mkdirSync(UPLOADS_DIR, { recursive: true });

const PORT = Number(process.env.PORT || 4000);
const HOST = process.env.HOST || '0.0.0.0';

initDatabase();

const MIME_TYPES = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml'
};

function setCorsHeaders(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  res.setHeader('Access-Control-Max-Age', '86400');
}

function sendJson(res, status, data) {
  setCorsHeaders(res);
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  });
  res.end(body);
}

function sendError(res, status, message, extra = {}) {
  sendJson(res, status, { error: message, ...extra });
}

function readJsonBody(req, maxBytes = 10 * 1024 * 1024) {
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

function getAuthenticatedUser(req) {
  const token = parseAuthToken(req);
  if (!token) return null;
  const row = db.prepare(`
    SELECT u.id, u.name, u.email, u.phone, u.role, u.created_at, s.expires_at
    FROM sessions s
    JOIN users u ON u.id = s.user_id
    WHERE s.token = ?
  `).get(token);
  if (!row) return null;
  if (new Date(row.expires_at).getTime() < Date.now()) {
    db.prepare('DELETE FROM sessions WHERE token = ?').run(token);
    return null;
  }
  return {
    id: row.id,
    name: row.name,
    email: row.email,
    phone: row.phone,
    role: row.role,
    created_at: row.created_at,
    token
  };
}

function createSession(userId, hours = 72) {
  const token = generateToken();
  const expiresAt = new Date(Date.now() + hours * 3600 * 1000).toISOString();
  db.prepare('INSERT INTO sessions (token, user_id, expires_at) VALUES (?, ?, ?)').run(token, userId, expiresAt);
  return { token, expiresAt };
}

function requireAuth(req, res) {
  const user = getAuthenticatedUser(req);
  if (!user) {
    sendError(res, 401, 'Authentication required');
    return null;
  }
  return user;
}

function requireAdmin(req, res) {
  const user = requireAuth(req, res);
  if (!user) return null;
  if (user.role !== 'admin') {
    sendError(res, 403, 'Admin officer privileges required');
    return null;
  }
  return user;
}

function serveUpload(res, filename, isHead = false) {
  const safeName = path.basename(filename);
  const filePath = path.join(UPLOADS_DIR, safeName);
  if (!filePath.startsWith(UPLOADS_DIR) || !fs.existsSync(filePath)) {
    sendError(res, 404, 'Image not found');
    return;
  }
  const ext = path.extname(safeName).toLowerCase();
  const contentType = MIME_TYPES[ext] || 'application/octet-stream';
  const stat = fs.statSync(filePath);
  setCorsHeaders(res);
  res.writeHead(200, {
    'Content-Type': contentType,
    'Content-Length': stat.size,
    'Cache-Control': 'public, max-age=300'
  });
  if (isHead) {
    res.end();
    return;
  }
  fs.createReadStream(filePath).pipe(res);
}

function computeOrderTotals(items, couponCode, settings) {
  const currencySymbol = settings.currency_symbol || '₹';
  const freeThreshold = toNumber(settings.free_shipping_threshold, 1499);
  const flatShipping = toNumber(settings.shipping_fee, 99);
  const taxRate = toNumber(settings.tax_rate, 0);

  let subtotal = 0;
  for (const item of items) {
    subtotal += Number(item.unit_price) * Number(item.qty);
  }
  subtotal = Math.round(subtotal * 100) / 100;

  let discount = 0;
  let appliedCoupon = null;

  if (couponCode) {
    const c = db.prepare('SELECT * FROM coupons WHERE UPPER(code) = UPPER(?)').get(couponCode.trim());
    if (c && c.active) {
      const notExpired = !c.expires_at || new Date(c.expires_at + 'T23:59:59Z').getTime() >= Date.now();
      const underLimit = c.max_uses === null || c.max_uses === undefined || c.used_count < c.max_uses;
      const meetsMin = subtotal >= Number(c.min_order || 0);
      if (notExpired && underLimit && meetsMin) {
        if (c.type === 'percent') {
          discount = Math.round((subtotal * Number(c.value)) / 100 * 100) / 100;
        } else {
          discount = Math.min(subtotal, Number(c.value));
        }
        appliedCoupon = c;
      }
    }
  }

  const afterDiscount = Math.max(0, subtotal - discount);
  const shipping = afterDiscount >= freeThreshold || afterDiscount === 0 ? 0 : flatShipping;
  const tax = taxRate > 0 ? Math.round((afterDiscount * taxRate) / 100 * 100) / 100 : 0;
  const total = Math.round((afterDiscount + shipping + tax) * 100) / 100;

  return {
    currencySymbol,
    subtotal,
    discount,
    shipping,
    tax,
    total,
    freeThreshold,
    appliedCoupon
  };
}

function getOrderWithItems(orderRow) {
  if (!orderRow) return null;
  const items = db.prepare('SELECT * FROM order_items WHERE order_id = ? ORDER BY id ASC').all(orderRow.id);
  return { ...orderRow, items };
}

// Review rule: a customer can review a product only after the order is delivered.
// Returns: guest | reviewed | eligible | awaiting_delivery | not_purchased
function getReviewStatusFor(user, productId) {
  if (!user) return 'guest';
  if (db.prepare('SELECT 1 FROM reviews WHERE product_id = ? AND user_id = ? LIMIT 1').get(productId, user.id)) {
    return 'reviewed';
  }
  const owned = `SELECT 1 FROM orders o JOIN order_items oi ON oi.order_id = o.id
    WHERE (o.customer_id = ? OR LOWER(o.email) = LOWER(?)) AND oi.product_id = ?`;
  if (db.prepare(`${owned} AND o.status = 'delivered' LIMIT 1`).get(user.id, user.email, productId)) return 'eligible';
  if (db.prepare(`${owned} AND o.status NOT IN ('cancelled', 'delivered') LIMIT 1`).get(user.id, user.email, productId)) return 'awaiting_delivery';
  return 'not_purchased';
}

function ensureUniqueSlug(table, baseSlug, excludeId = null) {
  let candidate = slugify(baseSlug) || `item-${Date.now()}`;
  let suffix = 1;
  while (true) {
    const row = excludeId
      ? db.prepare(`SELECT id FROM ${table} WHERE slug = ? AND id != ?`).get(candidate, excludeId)
      : db.prepare(`SELECT id FROM ${table} WHERE slug = ?`).get(candidate);
    if (!row) return candidate;
    suffix += 1;
    candidate = `${slugify(baseSlug)}-${suffix}`;
  }
}

const server = http.createServer(async (req, res) => {
  try {
    const urlObj = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    const pathname = urlObj.pathname;
    const method = req.method || 'GET';

    if (method === 'OPTIONS') {
      setCorsHeaders(res);
      res.writeHead(204);
      res.end();
      return;
    }

    // Serve uploaded images
    if ((method === 'GET' || method === 'HEAD') && pathname.startsWith('/uploads/')) {
      serveUpload(res, pathname.slice('/uploads/'.length), method === 'HEAD');
      return;
    }

    // Health check
    if (method === 'GET' && pathname === '/api/health') {
      return sendJson(res, 200, {
        status: 'ok',
        service: 'q7-brothers-backend',
        database: 'sqlite',
        sseClients: getConnectedClientCount(),
        timestamp: new Date().toISOString()
      });
    }

    // Real-time Server-Sent Events stream
    if (method === 'GET' && pathname === '/api/events') {
      addEventClient(res);
      return;
    }

    // ==================== PUBLIC STOREFRONT ENDPOINTS ====================

    if (method === 'GET' && pathname === '/api/storefront') {
      const settings = getAllSettings();
      const categories = db.prepare(`
        SELECT c.*, (
          SELECT COUNT(*) FROM products p WHERE p.category_id = c.id AND p.active = 1
        ) AS product_count
        FROM categories c
        WHERE c.active = 1
        ORDER BY c.sort_order ASC, c.id ASC
      `).all();

      const banners = db.prepare(`
        SELECT * FROM banners
        WHERE active = 1
        ORDER BY sort_order ASC, id ASC
      `).all();

      const activeCoupons = db.prepare(`
        SELECT code, type, value, min_order, expires_at
        FROM coupons
        WHERE active = 1 AND (expires_at IS NULL OR expires_at >= date('now'))
        ORDER BY value DESC
      `).all();

      return sendJson(res, 200, { settings, categories, banners, promotions: activeCoupons });
    }

    if (method === 'GET' && pathname === '/api/categories') {
      const categories = db.prepare(`
        SELECT c.*, (
          SELECT COUNT(*) FROM products p WHERE p.category_id = c.id AND p.active = 1
        ) AS product_count
        FROM categories c
        WHERE c.active = 1
        ORDER BY c.sort_order ASC, c.id ASC
      `).all();
      return sendJson(res, 200, { categories });
    }

    if (method === 'GET' && pathname === '/api/products') {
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
        WHERE p.active = 1
      `;
      const params = [];

      if (category && category !== 'all') {
        sql += ' AND LOWER(c.slug) = ?';
        params.push(category);
      }
      if (featured === '1' || featured === 'true') {
        sql += ' AND p.featured = 1';
      }
      if (search) {
        sql += ' AND (LOWER(p.name) LIKE ? OR LOWER(p.description) LIKE ? OR LOWER(p.sku) LIKE ? OR LOWER(COALESCE(c.name, \'\')) LIKE ?)';
        const like = `%${search}%`;
        params.push(like, like, like, like);
      }
      if (minPrice !== null && minPrice !== '' && Number.isFinite(Number(minPrice))) {
        sql += ' AND p.price >= ?';
        params.push(Number(minPrice));
      }
      if (maxPrice !== null && maxPrice !== '' && Number.isFinite(Number(maxPrice))) {
        sql += ' AND p.price <= ?';
        params.push(Number(maxPrice));
      }

      switch (sort) {
        case 'price_asc':
          sql += ' ORDER BY p.price ASC, p.id DESC';
          break;
        case 'price_desc':
          sql += ' ORDER BY p.price DESC, p.id DESC';
          break;
        case 'newest':
          sql += ' ORDER BY p.created_at DESC, p.id DESC';
          break;
        case 'rating':
          sql += ' ORDER BY p.rating DESC, p.review_count DESC';
          break;
        default:
          sql += ' ORDER BY p.featured DESC, p.id ASC';
      }

      let products = db.prepare(sql).all(...params).map(r => serializeProduct(r));
      if (size && size !== 'ALL') {
        products = products.filter(p => p.sizes.map(s => String(s).toUpperCase()).includes(size));
      }

      return sendJson(res, 200, { products, total: products.length });
    }

    // Single product + reviews
    const productMatch = pathname.match(/^\/api\/products\/([^/]+)$/);
    if (method === 'GET' && productMatch) {
      const idOrSlug = decodeURIComponent(productMatch[1]);
      const isId = /^\d+$/.test(idOrSlug);
      const row = db.prepare(`
        SELECT p.*, c.name AS category_name, c.slug AS category_slug
        FROM products p
        LEFT JOIN categories c ON c.id = p.category_id
        WHERE ${isId ? 'p.id = ?' : 'p.slug = ?'} AND p.active = 1
      `).get(isId ? Number(idOrSlug) : idOrSlug);

      if (!row) return sendError(res, 404, 'Product not found');
      const reviews = db.prepare(`
        SELECT id, customer_name, rating, title, comment, verified_purchase, created_at
        FROM reviews
        WHERE product_id = ?
        ORDER BY created_at DESC, id DESC
      `).all(row.id);
      let reviewStatus = 'guest';
      try {
        const viewer = getAuthenticatedUser(req);
        if (viewer) reviewStatus = getReviewStatusFor(viewer, Number(row.id));
      } catch { /* the public product view still works when the token is bad */ }
      return sendJson(res, 200, { product: serializeProduct(row), reviews, review_status: reviewStatus });
    }

    // Submit review
    const reviewMatch = pathname.match(/^\/api\/products\/(\d+)\/reviews$/);
    if (method === 'POST' && reviewMatch) {
      const reviewer = requireAuth(req, res);
      if (!reviewer) return;
      const productId = Number(reviewMatch[1]);
      const product = db.prepare('SELECT id FROM products WHERE id = ? AND active = 1').get(productId);
      if (!product) return sendError(res, 404, 'Product not found');

      // Only a customer with a delivered order for this product can write a review.
      const reviewStatus = getReviewStatusFor(reviewer, productId);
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

      if (!customerName || !comment) {
        return sendError(res, 400, 'Name and review comment are required');
      }

      db.prepare(`
        INSERT INTO reviews (product_id, customer_name, rating, title, comment, verified_purchase, user_id)
        VALUES (?, ?, ?, ?, ?, 1, ?)
      `).run(productId, customerName, rating, title, comment, reviewer.id);

      const stats = db.prepare('SELECT AVG(rating) AS avg_rating, COUNT(*) AS cnt FROM reviews WHERE product_id = ?').get(productId);
      db.prepare("UPDATE products SET rating = ?, review_count = ?, updated_at = datetime('now') WHERE id = ?")
        .run(Math.round(Number(stats.avg_rating || 5) * 10) / 10, Number(stats.cnt || 1), productId);

      broadcastEvent('products', 'review_added', { productId });
      return sendJson(res, 201, {
        message: 'Review submitted successfully',
        rating: Math.round(Number(stats.avg_rating || 5) * 10) / 10,
        review_count: Number(stats.cnt || 1)
      });
    }

    // Validate coupon
    if (method === 'POST' && pathname === '/api/coupons/validate') {
      const body = await readJsonBody(req);
      const code = sanitizeString(body.code, 40).toUpperCase();
      const subtotal = toNumber(body.subtotal, 0);
      if (!code) return sendError(res, 400, 'Coupon code is required');

      const c = db.prepare('SELECT * FROM coupons WHERE UPPER(code) = UPPER(?)').get(code);
      if (!c || !c.active) return sendError(res, 404, 'Invalid or inactive coupon code');
      if (c.expires_at && new Date(c.expires_at + 'T23:59:59Z').getTime() < Date.now()) {
        return sendError(res, 400, 'This coupon has expired');
      }
      if (c.max_uses !== null && c.max_uses !== undefined && c.used_count >= c.max_uses) {
        return sendError(res, 400, 'This coupon has reached its usage limit');
      }
      if (subtotal < Number(c.min_order || 0)) {
        return sendError(res, 400, `Minimum order amount of ${c.min_order} required for ${c.code}`);
      }

      const discount = c.type === 'percent'
        ? Math.round((subtotal * Number(c.value)) / 100 * 100) / 100
        : Math.min(subtotal, Number(c.value));

      return sendJson(res, 200, {
        valid: true,
        coupon: { code: c.code, type: c.type, value: c.value, min_order: c.min_order },
        discount
      });
    }

    // Newsletter subscription
    if (method === 'POST' && pathname === '/api/subscribers') {
      const body = await readJsonBody(req);
      const email = sanitizeString(body.email, 160).toLowerCase();
      if (!isValidEmail(email)) return sendError(res, 400, 'Please enter a valid email address');
      db.prepare('INSERT OR IGNORE INTO subscribers (email) VALUES (?)').run(email);
      broadcastEvent('subscribers', 'created');
      return sendJson(res, 201, { message: 'Welcome to the Q7 Brothers inner circle!' });
    }

    // Place customer order (validates stock & decrements atomically inside SQLite transaction)
    if (method === 'POST' && pathname === '/api/orders') {
      const body = await readJsonBody(req);
      const user = getAuthenticatedUser(req);
      const customerName = sanitizeString(body.customer_name, 100);
      const email = sanitizeString(body.email, 160).toLowerCase();
      const phone = sanitizeString(body.phone, 30);
      const address = sanitizeString(body.address, 300);
      const city = sanitizeString(body.city, 80);
      const state = sanitizeString(body.state, 80);
      const postalCode = sanitizeString(body.postal_code, 20);
      const paymentMethod = sanitizeString(body.payment_method || 'COD', 30);
      const couponCode = sanitizeString(body.coupon_code || '', 40);
      const notes = sanitizeString(body.notes || '', 400);
      const rawItems = Array.isArray(body.items) ? body.items : [];

      if (!customerName || !isValidEmail(email) || !phone || !address || !city || !state || !postalCode) {
        return sendError(res, 400, 'Please complete all required shipping details');
      }
      if (rawItems.length === 0) {
        return sendError(res, 400, 'Your cart is empty');
      }

      const settings = getAllSettings();
      let createdOrder = null;

      try {
        db.exec('BEGIN IMMEDIATE TRANSACTION');

        const verifiedItems = [];
        for (const item of rawItems) {
          const prodId = Number(item.product_id);
          const qty = Math.max(1, toPositiveInt(item.qty, 1));
          if (prodId > 0) {
            const prod = db.prepare('SELECT * FROM products WHERE id = ? AND active = 1').get(prodId);
            if (!prod) {
              throw new Error(`Product ID ${prodId} is no longer available`);
            }
            if (prod.stock_qty < qty) {
              throw new Error(`Only ${prod.stock_qty} unit(s) left in stock for "${prod.name}"`);
            }
            verifiedItems.push({
              product_id: prod.id,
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
            // Custom design item (no stock tracking).
            const customName = sanitizeString(item.product_name || 'Custom T-Shirt', 120) || 'Custom T-Shirt';
            const unitPrice = Math.max(0, toNumber(item.unit_price, 0));
            verifiedItems.push({
              product_id: null,
              product_name: customName,
              sku: sanitizeString(item.sku || 'CUSTOM', 40) || 'CUSTOM',
              size: sanitizeString(item.size || 'M', 16),
              color: sanitizeString(item.color || 'Custom Design', 50),
              qty,
              unit_price: unitPrice,
              line_total: Math.round(unitPrice * qty * 100) / 100,
              image_url: sanitizeString(item.image_url || '', 500)
            });
          }
        }

        const totals = computeOrderTotals(verifiedItems, couponCode, settings);
        const orderNumber = generateOrderNumber();

        const orderRes = db.prepare(`
          INSERT INTO orders (
            order_number, customer_id, customer_name, email, phone,
            address, city, state, postal_code, payment_method,
            subtotal, discount, shipping, tax, total, coupon_code, status, notes
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)
        `).run(
          orderNumber,
          user ? user.id : null,
          customerName,
          email,
          phone,
          address,
          city,
          state,
          postalCode,
          paymentMethod,
          totals.subtotal,
          totals.discount,
          totals.shipping,
          totals.tax,
          totals.total,
          totals.appliedCoupon ? totals.appliedCoupon.code : '',
          notes
        );

        const orderId = Number(orderRes.lastInsertRowid);
        const insItem = db.prepare(`
          INSERT INTO order_items (order_id, product_id, product_name, sku, size, color, qty, unit_price, line_total, image_url)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `);
        const decStock = db.prepare("UPDATE products SET stock_qty = stock_qty - ?, updated_at = datetime('now') WHERE id = ?");

        for (const vi of verifiedItems) {
          insItem.run(orderId, vi.product_id, vi.product_name, vi.sku, vi.size, vi.color, vi.qty, vi.unit_price, vi.line_total, vi.image_url);
          if (vi.product_id) {
            decStock.run(vi.qty, vi.product_id);
          }
        }

        if (totals.appliedCoupon) {
          db.prepare('UPDATE coupons SET used_count = used_count + 1 WHERE id = ?').run(totals.appliedCoupon.id);
        }

        db.exec('COMMIT');

        const orderRow = db.prepare('SELECT * FROM orders WHERE id = ?').get(orderId);
        createdOrder = getOrderWithItems(orderRow);
      } catch (txErr) {
        try { db.exec('ROLLBACK'); } catch { /* ignore */ }
        return sendError(res, 400, txErr.message || 'Unable to place order');
      }

      // Send the order confirmation email (proof of purchase). A mail failure never blocks the order.
      const emailSent = await sendOrderConfirmationEmail(createdOrder, settings);
      broadcastEvent('orders', 'created', { orderNumber: createdOrder.order_number });
      broadcastEvent('products', 'stock_updated');
      return sendJson(res, 201, { order: createdOrder, email_sent: emailSent });
    }

    // Track order publicly by order number + email
    if (method === 'GET' && pathname === '/api/orders/track') {
      const orderNumber = (urlObj.searchParams.get('order_number') || '').trim().toUpperCase();
      const email = (urlObj.searchParams.get('email') || '').trim().toLowerCase();
      if (!orderNumber || !email) {
        return sendError(res, 400, 'Order number and email are required');
      }
      const orderRow = db.prepare('SELECT * FROM orders WHERE UPPER(order_number) = ? AND LOWER(email) = ?').get(orderNumber, email);
      if (!orderRow) return sendError(res, 404, 'No order found matching those details');
      return sendJson(res, 200, { order: getOrderWithItems(orderRow) });
    }

    // ==================== AUTH ENDPOINTS ====================

    if (method === 'POST' && pathname === '/api/auth/register') {
      const body = await readJsonBody(req);
      const name = sanitizeString(body.name, 100);
      const email = sanitizeString(body.email, 160).toLowerCase();
      const phone = sanitizeString(body.phone || '', 30);
      const password = String(body.password || '');

      if (!name || !isValidEmail(email) || password.length < 6) {
        return sendError(res, 400, 'Name, valid email, and password (min 6 chars) are required');
      }

      const existing = db.prepare('SELECT id FROM users WHERE LOWER(email) = ?').get(email);
      if (existing) return sendError(res, 409, 'An account with this email already exists');

      const resUser = db.prepare(`
        INSERT INTO users (name, email, password_hash, phone, role)
        VALUES (?, ?, ?, ?, 'customer')
      `).run(name, email, hashPassword(password), phone);

      const userId = Number(resUser.lastInsertRowid);
      const { token } = createSession(userId, 168);
      const user = db.prepare('SELECT id, name, email, phone, role, created_at FROM users WHERE id = ?').get(userId);
      broadcastEvent('customers', 'created');
      return sendJson(res, 201, { token, user });
    }

    if (method === 'POST' && pathname === '/api/auth/login') {
      const body = await readJsonBody(req);
      const email = sanitizeString(body.email, 160).toLowerCase();
      const password = String(body.password || '');

      if (!email || !password) return sendError(res, 400, 'Email and password are required');

      const user = db.prepare('SELECT * FROM users WHERE LOWER(email) = ?').get(email);
      if (!user || !verifyPassword(password, user.password_hash)) {
        return sendError(res, 401, 'Invalid email or password');
      }

      const { token } = createSession(user.id, user.role === 'admin' ? 48 : 168);
      return sendJson(res, 200, {
        token,
        user: {
          id: user.id,
          name: user.name,
          email: user.email,
          phone: user.phone,
          role: user.role,
          created_at: user.created_at
        }
      });
    }

    if (method === 'POST' && pathname === '/api/auth/logout') {
      const token = parseAuthToken(req);
      if (token) db.prepare('DELETE FROM sessions WHERE token = ?').run(token);
      return sendJson(res, 200, { message: 'Logged out' });
    }

    if (method === 'GET' && pathname === '/api/auth/me') {
      const user = requireAuth(req, res);
      if (!user) return;
      const { token: _t, ...safeUser } = user;
      return sendJson(res, 200, { user: safeUser });
    }

    if (method === 'GET' && pathname === '/api/account/orders') {
      const user = requireAuth(req, res);
      if (!user) return;
      const rows = db.prepare(`
        SELECT * FROM orders
        WHERE customer_id = ? OR LOWER(email) = LOWER(?)
        ORDER BY created_at DESC, id DESC
      `).all(user.id, user.email);
      const orders = rows.map(getOrderWithItems);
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
      const reviewedProductIds = seen.size > 0
        ? db.prepare('SELECT DISTINCT product_id FROM reviews WHERE user_id = ?').all(user.id).map(r => Number(r.product_id))
        : [];
      const reviewable = candidates.filter(c => !reviewedProductIds.includes(c.product_id));
      return sendJson(res, 200, { orders, reviewable, reviewed_product_ids: reviewedProductIds });
    }

    // ==================== BACK-OFFICE ADMIN ENDPOINTS ====================

    if (method === 'GET' && pathname === '/api/admin/dashboard') {
      const admin = requireAdmin(req, res);
      if (!admin) return;

      const revenueRow = db.prepare(`
        SELECT COALESCE(SUM(total), 0) AS total_revenue, COUNT(*) AS order_count
        FROM orders WHERE status != 'cancelled'
      `).get();

      const pendingCount = db.prepare("SELECT COUNT(*) AS cnt FROM orders WHERE status = 'pending'").get().cnt;
      const productStats = db.prepare(`
        SELECT
          COUNT(*) AS total_products,
          SUM(CASE WHEN active = 1 THEN 1 ELSE 0 END) AS active_products,
          SUM(CASE WHEN stock_qty <= low_stock_threshold THEN 1 ELSE 0 END) AS low_stock_count,
          SUM(CASE WHEN stock_qty = 0 THEN 1 ELSE 0 END) AS out_of_stock_count
        FROM products
      `).get();
      const customerCount = db.prepare("SELECT COUNT(*) AS cnt FROM users WHERE role = 'customer'").get().cnt;
      const subscriberCount = db.prepare('SELECT COUNT(*) AS cnt FROM subscribers').get().cnt;

      const recentOrders = db.prepare('SELECT * FROM orders ORDER BY created_at DESC, id DESC LIMIT 8').all().map(getOrderWithItems);
      const lowStockProducts = db.prepare(`
        SELECT p.*, c.name AS category_name, c.slug AS category_slug
        FROM products p
        LEFT JOIN categories c ON c.id = p.category_id
        WHERE p.stock_qty <= p.low_stock_threshold
        ORDER BY p.stock_qty ASC
        LIMIT 8
      `).all().map(r => serializeProduct(r));

      const statusBreakdown = db.prepare(`
        SELECT status, COUNT(*) AS count, COALESCE(SUM(total), 0) AS revenue
        FROM orders
        GROUP BY status
      `).all();

      const categoryBreakdown = db.prepare(`
        SELECT c.name, COUNT(p.id) AS product_count, COALESCE(SUM(p.stock_qty), 0) AS total_stock
        FROM categories c
        LEFT JOIN products p ON p.category_id = c.id
        GROUP BY c.id
        ORDER BY c.sort_order ASC
      `).all();

      return sendJson(res, 200, {
        kpis: {
          total_revenue: Number(revenueRow.total_revenue || 0),
          total_orders: Number(revenueRow.order_count || 0),
          pending_orders: Number(pendingCount || 0),
          total_products: Number(productStats.total_products || 0),
          active_products: Number(productStats.active_products || 0),
          low_stock_count: Number(productStats.low_stock_count || 0),
          out_of_stock_count: Number(productStats.out_of_stock_count || 0),
          customers: Number(customerCount || 0),
          subscribers: Number(subscriberCount || 0)
        },
        recentOrders,
        lowStockProducts,
        statusBreakdown,
        categoryBreakdown,
        liveStorefrontListeners: getConnectedClientCount()
      });
    }

    // Upload image (base64 data URL -> backend/uploads/)
    if (method === 'POST' && pathname === '/api/admin/upload') {
      const admin = requireAdmin(req, res);
      if (!admin) return;
      const body = await readJsonBody(req, 12 * 1024 * 1024);
      const dataUrl = String(body.dataUrl || '');
      const match = dataUrl.match(/^data:image\/(png|jpeg|jpg|webp|gif);base64,([A-Za-z0-9+/=]+)$/);
      if (!match) {
        return sendError(res, 400, 'Invalid image format. Allowed: PNG, JPG, WEBP, GIF.');
      }
      const extMap = { png: '.png', jpeg: '.jpg', jpg: '.jpg', webp: '.webp', gif: '.gif' };
      const ext = extMap[match[1]];
      const filename = `q7-${Date.now()}-${crypto.randomBytes(4).toString('hex')}${ext}`;
      const buffer = Buffer.from(match[2], 'base64');
      if (buffer.length > 6 * 1024 * 1024) {
        return sendError(res, 400, 'Image exceeds 6MB limit');
      }
      fs.writeFileSync(path.join(UPLOADS_DIR, filename), buffer);
      logAudit(admin.email, 'UPLOAD', 'media', filename, `Uploaded ${filename}`);
      return sendJson(res, 201, { url: `/uploads/${filename}`, filename });
    }

    // Admin Products CRUD
    if (method === 'GET' && pathname === '/api/admin/products') {
      const admin = requireAdmin(req, res);
      if (!admin) return;
      const rows = db.prepare(`
        SELECT p.*, c.name AS category_name, c.slug AS category_slug
        FROM products p
        LEFT JOIN categories c ON c.id = p.category_id
        ORDER BY p.updated_at DESC, p.id DESC
      `).all();
      return sendJson(res, 200, { products: rows.map(r => serializeProduct(r)) });
    }

    if (method === 'POST' && pathname === '/api/admin/products') {
      const admin = requireAdmin(req, res);
      if (!admin) return;
      const body = await readJsonBody(req);
      const name = sanitizeString(body.name, 140);
      const sku = sanitizeString(body.sku || `Q7-${crypto.randomInt(1000, 9999)}`, 40).toUpperCase();
      if (!name) return sendError(res, 400, 'Product name is required');

      const existingSku = db.prepare('SELECT id FROM products WHERE UPPER(sku) = ?').get(sku);
      if (existingSku) return sendError(res, 409, `SKU "${sku}" already exists`);

      const slug = ensureUniqueSlug('products', body.slug || name);
      const categoryId = body.category_id ? Number(body.category_id) : null;
      const description = sanitizeString(body.description || '', 2000);
      const material = sanitizeString(body.material || '100% Combed Cotton', 160);
      const fit = sanitizeString(body.fit || 'Regular Fit', 80);
      const price = Math.max(0, toNumber(body.price, 0));
      const comparePrice = body.compare_price !== '' && body.compare_price !== null && body.compare_price !== undefined
        ? Math.max(0, toNumber(body.compare_price, 0))
        : null;
      const badge = sanitizeString(body.badge || '', 24).toUpperCase();
      const sizes = Array.isArray(body.sizes) && body.sizes.length > 0
        ? body.sizes.map(s => sanitizeString(s, 10).toUpperCase()).filter(Boolean)
        : ['S', 'M', 'L', 'XL', 'XXL'];
      const colors = Array.isArray(body.colors) && body.colors.length > 0
        ? body.colors.map(c => ({
            name: sanitizeString(c.name || 'Black', 40),
            hex: sanitizeString(c.hex || '#111111', 20)
          }))
        : [{ name: 'Obsidian Black', hex: '#111111' }];
      const stockQty = toPositiveInt(body.stock_qty, 0);
      const lowStockThreshold = toPositiveInt(body.low_stock_threshold, 10);
      const featured = body.featured ? 1 : 0;
      const active = body.active === false ? 0 : 1;
      const gallery = Array.isArray(body.gallery)
        ? body.gallery.map(sanitizeImageUrl).filter(Boolean)
        : [];
      const imageUrl = sanitizeImageUrl(body.image_url) || gallery[0] || '';
      if (imageUrl && !gallery.includes(imageUrl)) gallery.unshift(imageUrl);

      const info = db.prepare(`
        INSERT INTO products (
          sku, name, slug, category_id, description, material, fit,
          price, compare_price, badge, sizes_json, colors_json,
          stock_qty, low_stock_threshold, featured, active, image_url, gallery_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        sku, name, slug, categoryId, description, material, fit,
        price, comparePrice, badge, JSON.stringify(sizes), JSON.stringify(colors),
        stockQty, lowStockThreshold, featured, active, imageUrl, JSON.stringify(gallery)
      );

      const created = db.prepare(`
        SELECT p.*, c.name AS category_name, c.slug AS category_slug
        FROM products p LEFT JOIN categories c ON c.id = p.category_id
        WHERE p.id = ?
      `).get(info.lastInsertRowid);

      logAudit(admin.email, 'CREATE', 'product', info.lastInsertRowid, `Created "${name}" (${sku}) at ${price}`);
      broadcastEvent('products', 'created', { productId: Number(info.lastInsertRowid), name });
      return sendJson(res, 201, { product: serializeProduct(created) });
    }

    const adminProdMatch = pathname.match(/^\/api\/admin\/products\/(\d+)$/);
    if (adminProdMatch) {
      const admin = requireAdmin(req, res);
      if (!admin) return;
      const id = Number(adminProdMatch[1]);
      const existing = db.prepare('SELECT * FROM products WHERE id = ?').get(id);
      if (!existing) return sendError(res, 404, 'Product not found');

      if (method === 'PUT' || method === 'PATCH') {
        const body = await readJsonBody(req);
        const name = body.name !== undefined ? sanitizeString(body.name, 140) : existing.name;
        const sku = body.sku !== undefined ? sanitizeString(body.sku, 40).toUpperCase() : existing.sku;
        if (!name) return sendError(res, 400, 'Product name cannot be empty');

        const dupSku = db.prepare('SELECT id FROM products WHERE UPPER(sku) = ? AND id != ?').get(sku, id);
        if (dupSku) return sendError(res, 409, `SKU "${sku}" is already used by another product`);

        const slug = body.name !== undefined && body.name !== existing.name
          ? ensureUniqueSlug('products', body.slug || name, id)
          : existing.slug;
        const categoryId = body.category_id !== undefined ? (body.category_id ? Number(body.category_id) : null) : existing.category_id;
        const description = body.description !== undefined ? sanitizeString(body.description, 2000) : existing.description;
        const material = body.material !== undefined ? sanitizeString(body.material, 160) : existing.material;
        const fit = body.fit !== undefined ? sanitizeString(body.fit, 80) : existing.fit;
        const price = body.price !== undefined ? Math.max(0, toNumber(body.price, existing.price)) : existing.price;
        const comparePrice = body.compare_price !== undefined
          ? (body.compare_price === '' || body.compare_price === null ? null : Math.max(0, toNumber(body.compare_price, 0)))
          : existing.compare_price;
        const badge = body.badge !== undefined ? sanitizeString(body.badge, 24).toUpperCase() : existing.badge;
        const sizesJson = body.sizes !== undefined
          ? JSON.stringify((Array.isArray(body.sizes) ? body.sizes : []).map(s => sanitizeString(s, 10).toUpperCase()).filter(Boolean))
          : existing.sizes_json;
        const colorsJson = body.colors !== undefined
          ? JSON.stringify((Array.isArray(body.colors) ? body.colors : []).map(c => ({
              name: sanitizeString(c.name || 'Black', 40),
              hex: sanitizeString(c.hex || '#111111', 20)
            })))
          : existing.colors_json;
        const stockQty = body.stock_qty !== undefined ? toPositiveInt(body.stock_qty, existing.stock_qty) : existing.stock_qty;
        const lowStockThreshold = body.low_stock_threshold !== undefined
          ? toPositiveInt(body.low_stock_threshold, existing.low_stock_threshold)
          : existing.low_stock_threshold;
        const featured = body.featured !== undefined ? (body.featured ? 1 : 0) : existing.featured;
        const active = body.active !== undefined ? (body.active ? 1 : 0) : existing.active;
        const imageUrl = body.image_url !== undefined ? (sanitizeImageUrl(body.image_url) || existing.image_url) : existing.image_url;
        const galleryJson = body.gallery !== undefined
          ? JSON.stringify((Array.isArray(body.gallery) ? body.gallery : []).map(sanitizeImageUrl).filter(Boolean))
          : (imageUrl !== existing.image_url ? JSON.stringify([imageUrl]) : existing.gallery_json);

        db.prepare(`
          UPDATE products SET
            sku = ?, name = ?, slug = ?, category_id = ?, description = ?, material = ?, fit = ?,
            price = ?, compare_price = ?, badge = ?, sizes_json = ?, colors_json = ?,
            stock_qty = ?, low_stock_threshold = ?, featured = ?, active = ?,
            image_url = ?, gallery_json = ?, updated_at = datetime('now')
          WHERE id = ?
        `).run(
          sku, name, slug, categoryId, description, material, fit,
          price, comparePrice, badge, sizesJson, colorsJson,
          stockQty, lowStockThreshold, featured, active,
          imageUrl, galleryJson, id
        );

        const updated = db.prepare(`
          SELECT p.*, c.name AS category_name, c.slug AS category_slug
          FROM products p LEFT JOIN categories c ON c.id = p.category_id
          WHERE p.id = ?
        `).get(id);

        logAudit(admin.email, 'UPDATE', 'product', id, `Updated "${name}" (price=${price}, stock=${stockQty}, active=${active})`);
        broadcastEvent('products', 'updated', { productId: id, name });
        return sendJson(res, 200, { product: serializeProduct(updated) });
      }

      if (method === 'DELETE') {
        db.prepare('DELETE FROM products WHERE id = ?').run(id);
        logAudit(admin.email, 'DELETE', 'product', id, `Deleted "${existing.name}" (${existing.sku})`);
        broadcastEvent('products', 'deleted', { productId: id, name: existing.name });
        return sendJson(res, 200, { message: 'Product deleted' });
      }
    }

    // Admin Categories CRUD
    if (method === 'GET' && pathname === '/api/admin/categories') {
      const admin = requireAdmin(req, res);
      if (!admin) return;
      const categories = db.prepare(`
        SELECT c.*, (SELECT COUNT(*) FROM products p WHERE p.category_id = c.id) AS product_count
        FROM categories c
        ORDER BY c.sort_order ASC, c.id ASC
      `).all();
      return sendJson(res, 200, { categories });
    }

    if (method === 'POST' && pathname === '/api/admin/categories') {
      const admin = requireAdmin(req, res);
      if (!admin) return;
      const body = await readJsonBody(req);
      const name = sanitizeString(body.name, 80);
      if (!name) return sendError(res, 400, 'Category name is required');
      const slug = ensureUniqueSlug('categories', body.slug || name);
      const description = sanitizeString(body.description || '', 300);
      const imageUrl = sanitizeImageUrl(body.image_url) || '/uploads/q7-brothers.png';
      const sortOrder = toPositiveInt(body.sort_order, 0);
      const active = body.active === false ? 0 : 1;

      const info = db.prepare(`
        INSERT INTO categories (name, slug, description, image_url, sort_order, active)
        VALUES (?, ?, ?, ?, ?, ?)
      `).run(name, slug, description, imageUrl, sortOrder, active);

      const cat = db.prepare('SELECT * FROM categories WHERE id = ?').get(info.lastInsertRowid);
      logAudit(admin.email, 'CREATE', 'category', info.lastInsertRowid, `Created category "${name}"`);
      broadcastEvent('storefront', 'category_created', { categoryId: Number(info.lastInsertRowid) });
      return sendJson(res, 201, { category: cat });
    }

    const adminCatMatch = pathname.match(/^\/api\/admin\/categories\/(\d+)$/);
    if (adminCatMatch) {
      const admin = requireAdmin(req, res);
      if (!admin) return;
      const id = Number(adminCatMatch[1]);
      const existing = db.prepare('SELECT * FROM categories WHERE id = ?').get(id);
      if (!existing) return sendError(res, 404, 'Category not found');

      if (method === 'PUT' || method === 'PATCH') {
        const body = await readJsonBody(req);
        const name = body.name !== undefined ? sanitizeString(body.name, 80) : existing.name;
        const slug = body.name !== undefined && body.name !== existing.name
          ? ensureUniqueSlug('categories', body.slug || name, id)
          : existing.slug;
        const description = body.description !== undefined ? sanitizeString(body.description, 300) : existing.description;
        const imageUrl = body.image_url !== undefined ? (sanitizeImageUrl(body.image_url) || existing.image_url) : existing.image_url;
        const sortOrder = body.sort_order !== undefined ? toPositiveInt(body.sort_order, existing.sort_order) : existing.sort_order;
        const active = body.active !== undefined ? (body.active ? 1 : 0) : existing.active;

        db.prepare(`
          UPDATE categories SET name = ?, slug = ?, description = ?, image_url = ?, sort_order = ?, active = ?, updated_at = datetime('now')
          WHERE id = ?
        `).run(name, slug, description, imageUrl, sortOrder, active, id);

        const updated = db.prepare('SELECT * FROM categories WHERE id = ?').get(id);
        logAudit(admin.email, 'UPDATE', 'category', id, `Updated category "${name}"`);
        broadcastEvent('storefront', 'category_updated', { categoryId: id });
        return sendJson(res, 200, { category: updated });
      }

      if (method === 'DELETE') {
        db.prepare('DELETE FROM categories WHERE id = ?').run(id);
        logAudit(admin.email, 'DELETE', 'category', id, `Deleted category "${existing.name}"`);
        broadcastEvent('storefront', 'category_deleted', { categoryId: id });
        return sendJson(res, 200, { message: 'Category deleted' });
      }
    }

    // Admin Orders
    if (method === 'GET' && pathname === '/api/admin/orders') {
      const admin = requireAdmin(req, res);
      if (!admin) return;
      const statusFilter = (urlObj.searchParams.get('status') || '').trim().toLowerCase();
      const search = (urlObj.searchParams.get('search') || '').trim().toLowerCase();

      let sql = 'SELECT * FROM orders WHERE 1=1';
      const params = [];
      if (statusFilter && statusFilter !== 'all') {
        sql += ' AND status = ?';
        params.push(statusFilter);
      }
      if (search) {
        sql += ' AND (LOWER(order_number) LIKE ? OR LOWER(customer_name) LIKE ? OR LOWER(email) LIKE ? OR LOWER(phone) LIKE ?)';
        const like = `%${search}%`;
        params.push(like, like, like, like);
      }
      sql += ' ORDER BY created_at DESC, id DESC';

      const rows = db.prepare(sql).all(...params).map(getOrderWithItems);
      return sendJson(res, 200, { orders: rows });
    }

    const adminOrderStatusMatch = pathname.match(/^\/api\/admin\/orders\/(\d+)\/status$/);
    if (method === 'PATCH' && adminOrderStatusMatch) {
      const admin = requireAdmin(req, res);
      if (!admin) return;
      const id = Number(adminOrderStatusMatch[1]);
      const order = db.prepare('SELECT * FROM orders WHERE id = ?').get(id);
      if (!order) return sendError(res, 404, 'Order not found');

      const body = await readJsonBody(req);
      const status = sanitizeString(body.status, 20).toLowerCase();
      if (!ALLOWED_ORDER_STATUSES.includes(status)) {
        return sendError(res, 400, `Invalid status. Allowed: ${ALLOWED_ORDER_STATUSES.join(', ')}`);
      }
      if (!canChangeOrderStatus(order.status, status)) {
        if (order.status === 'cancelled') return sendError(res, 400, 'This order is cancelled. A cancelled order cannot be changed.');
        if (order.status === 'delivered') return sendError(res, 400, 'This order is delivered. A delivered order cannot be changed.');
        return sendError(res, 400, `Order cannot move from ${order.status} to ${status}. Next allowed: ${(ORDER_STATUS_FLOW[order.status] || ['none']).join(', ')}`);
      }

      // Restore or consume stock when an order is cancelled / un-cancelled.
      if (status === 'cancelled' && order.status !== 'cancelled') {
        const items = db.prepare('SELECT product_id, qty FROM order_items WHERE order_id = ?').all(id);
        db.exec('BEGIN IMMEDIATE TRANSACTION');
        try {
          for (const it of items) {
            if (it.product_id) {
              db.prepare("UPDATE products SET stock_qty = stock_qty + ?, updated_at = datetime('now') WHERE id = ?").run(it.qty, it.product_id);
            }
          }
          if (order.coupon_code) {
            db.prepare("UPDATE coupons SET used_count = CASE WHEN used_count > 0 THEN used_count - 1 ELSE 0 END WHERE UPPER(code) = UPPER(?)").run(order.coupon_code);
          }
          db.prepare("UPDATE orders SET status = ?, updated_at = datetime('now') WHERE id = ?").run(status, id);
          db.exec('COMMIT');
        } catch (e) {
          try { db.exec('ROLLBACK'); } catch (_) {}
          throw e;
        }
      } else if (status !== 'cancelled' && order.status === 'cancelled') {
        // Re-consume stock only if enough is available.
        const items = db.prepare('SELECT product_id, qty FROM order_items WHERE order_id = ?').all(id);
        db.exec('BEGIN IMMEDIATE TRANSACTION');
        try {
          for (const it of items) {
            if (it.product_id) {
              const prod = db.prepare('SELECT stock_qty FROM products WHERE id = ?').get(it.product_id);
              if (!prod || prod.stock_qty < it.qty) {
                throw new Error('Not enough stock to un-cancel this order');
              }
              db.prepare("UPDATE products SET stock_qty = stock_qty - ?, updated_at = datetime('now') WHERE id = ?").run(it.qty, it.product_id);
            }
          }
          if (order.coupon_code) {
            db.prepare('UPDATE coupons SET used_count = used_count + 1 WHERE UPPER(code) = UPPER(?)').run(order.coupon_code);
          }
          db.prepare("UPDATE orders SET status = ?, updated_at = datetime('now') WHERE id = ?").run(status, id);
          db.exec('COMMIT');
        } catch (e) {
          try { db.exec('ROLLBACK'); } catch (_) {}
          return sendError(res, 400, e && e.message ? e.message : 'Unable to un-cancel order');
        }
      } else {
        db.prepare("UPDATE orders SET status = ?, updated_at = datetime('now') WHERE id = ?").run(status, id);
      }
      const updated = getOrderWithItems(db.prepare('SELECT * FROM orders WHERE id = ?').get(id));
      logAudit(admin.email, 'UPDATE_STATUS', 'order', order.order_number, `${order.status} → ${status}`);
      broadcastEvent('orders', 'status_updated', { orderId: id, orderNumber: order.order_number, status });
      return sendJson(res, 200, { order: updated });
    }

    // Admin Coupons CRUD
    if (method === 'GET' && pathname === '/api/admin/coupons') {
      const admin = requireAdmin(req, res);
      if (!admin) return;
      const coupons = db.prepare('SELECT * FROM coupons ORDER BY id DESC').all();
      return sendJson(res, 200, { coupons });
    }

    if (method === 'POST' && pathname === '/api/admin/coupons') {
      const admin = requireAdmin(req, res);
      if (!admin) return;
      const body = await readJsonBody(req);
      const code = sanitizeString(body.code, 40).toUpperCase();
      const type = body.type === 'fixed' ? 'fixed' : 'percent';
      const value = Math.max(0, toNumber(body.value, 0));
      const minOrder = Math.max(0, toNumber(body.min_order, 0));
      const maxUses = body.max_uses !== '' && body.max_uses !== null && body.max_uses !== undefined ? toPositiveInt(body.max_uses, 100) : null;
      const expiresAt = sanitizeString(body.expires_at || '', 30) || null;
      const active = body.active === false ? 0 : 1;

      if (!code || value <= 0) return sendError(res, 400, 'Coupon code and positive value are required');
      const dup = db.prepare('SELECT id FROM coupons WHERE UPPER(code) = ?').get(code);
      if (dup) return sendError(res, 409, 'Coupon code already exists');

      const info = db.prepare(`
        INSERT INTO coupons (code, type, value, min_order, max_uses, active, expires_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(code, type, value, minOrder, maxUses, active, expiresAt);

      const coupon = db.prepare('SELECT * FROM coupons WHERE id = ?').get(info.lastInsertRowid);
      logAudit(admin.email, 'CREATE', 'coupon', code, `${type} ${value}`);
      broadcastEvent('storefront', 'coupon_updated');
      return sendJson(res, 201, { coupon });
    }

    const adminCouponMatch = pathname.match(/^\/api\/admin\/coupons\/(\d+)$/);
    if (adminCouponMatch) {
      const admin = requireAdmin(req, res);
      if (!admin) return;
      const id = Number(adminCouponMatch[1]);
      const existing = db.prepare('SELECT * FROM coupons WHERE id = ?').get(id);
      if (!existing) return sendError(res, 404, 'Coupon not found');

      if (method === 'PATCH' || method === 'PUT') {
        const body = await readJsonBody(req);
        const active = body.active !== undefined ? (body.active ? 1 : 0) : existing.active;
        const value = body.value !== undefined ? Math.max(0, toNumber(body.value, existing.value)) : existing.value;
        const minOrder = body.min_order !== undefined ? Math.max(0, toNumber(body.min_order, existing.min_order)) : existing.min_order;
        const expiresAt = body.expires_at !== undefined ? (sanitizeString(body.expires_at, 30) || null) : existing.expires_at;
        db.prepare('UPDATE coupons SET active = ?, value = ?, min_order = ?, expires_at = ? WHERE id = ?')
          .run(active, value, minOrder, expiresAt, id);
        const updated = db.prepare('SELECT * FROM coupons WHERE id = ?').get(id);
        logAudit(admin.email, 'UPDATE', 'coupon', existing.code, `active=${active}`);
        broadcastEvent('storefront', 'coupon_updated');
        return sendJson(res, 200, { coupon: updated });
      }

      if (method === 'DELETE') {
        db.prepare('DELETE FROM coupons WHERE id = ?').run(id);
        logAudit(admin.email, 'DELETE', 'coupon', existing.code, 'Deleted coupon');
        broadcastEvent('storefront', 'coupon_updated');
        return sendJson(res, 200, { message: 'Coupon deleted' });
      }
    }

    // Admin Storefront Settings (CMS)
    if (method === 'GET' && pathname === '/api/admin/settings') {
      const admin = requireAdmin(req, res);
      if (!admin) return;
      return sendJson(res, 200, { settings: getAllSettings() });
    }

    if (method === 'PUT' && pathname === '/api/admin/settings') {
      const admin = requireAdmin(req, res);
      if (!admin) return;
      const body = await readJsonBody(req);
      const updates = body.settings && typeof body.settings === 'object' ? body.settings : body;
      const upsert = db.prepare(`
        INSERT INTO storefront_settings (key, value_json, updated_at)
        VALUES (?, ?, datetime('now'))
        ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = datetime('now')
      `);

      db.exec('BEGIN TRANSACTION');
      try {
        for (const [k, v] of Object.entries(updates)) {
          const cleanKey = sanitizeString(k, 60);
          if (!cleanKey) continue;
          upsert.run(cleanKey, JSON.stringify(v));
        }
        db.exec('COMMIT');
      } catch (e) {
        try { db.exec('ROLLBACK'); } catch { /* ignore */ }
        throw e;
      }

      logAudit(admin.email, 'UPDATE', 'settings', 'storefront', `Updated keys: ${Object.keys(updates).join(', ')}`);
      broadcastEvent('storefront', 'settings_updated');
      return sendJson(res, 200, { settings: getAllSettings(), message: 'Storefront settings saved to database' });
    }

    // Admin Banners CRUD (CMS)
    if (method === 'GET' && pathname === '/api/admin/banners') {
      const admin = requireAdmin(req, res);
      if (!admin) return;
      const banners = db.prepare('SELECT * FROM banners ORDER BY sort_order ASC, id ASC').all();
      return sendJson(res, 200, { banners });
    }

    if (method === 'POST' && pathname === '/api/admin/banners') {
      const admin = requireAdmin(req, res);
      if (!admin) return;
      const body = await readJsonBody(req);
      const title = sanitizeString(body.title, 120);
      if (!title) return sendError(res, 400, 'Banner title is required');
      const subtitle = sanitizeString(body.subtitle || '', 260);
      const badge = sanitizeString(body.badge || '', 40).toUpperCase();
      const ctaText = sanitizeString(body.cta_text || 'Shop Now', 40);
      const ctaLink = sanitizeString(body.cta_link || '#catalog', 160);
      const imageUrl = sanitizeImageUrl(body.image_url) || '/uploads/q7-brothers.png';
      const placement = sanitizeString(body.placement || 'hero', 30);
      const sortOrder = toPositiveInt(body.sort_order, 0);
      const active = body.active === false ? 0 : 1;

      const info = db.prepare(`
        INSERT INTO banners (title, subtitle, badge, cta_text, cta_link, image_url, placement, sort_order, active)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(title, subtitle, badge, ctaText, ctaLink, imageUrl, placement, sortOrder, active);

      const banner = db.prepare('SELECT * FROM banners WHERE id = ?').get(info.lastInsertRowid);
      logAudit(admin.email, 'CREATE', 'banner', info.lastInsertRowid, `Created banner "${title}"`);
      broadcastEvent('storefront', 'banner_updated');
      return sendJson(res, 201, { banner });
    }

    const adminBannerMatch = pathname.match(/^\/api\/admin\/banners\/(\d+)$/);
    if (adminBannerMatch) {
      const admin = requireAdmin(req, res);
      if (!admin) return;
      const id = Number(adminBannerMatch[1]);
      const existing = db.prepare('SELECT * FROM banners WHERE id = ?').get(id);
      if (!existing) return sendError(res, 404, 'Banner not found');

      if (method === 'PUT' || method === 'PATCH') {
        const body = await readJsonBody(req);
        const title = body.title !== undefined ? sanitizeString(body.title, 120) : existing.title;
        const subtitle = body.subtitle !== undefined ? sanitizeString(body.subtitle, 260) : existing.subtitle;
        const badge = body.badge !== undefined ? sanitizeString(body.badge, 40).toUpperCase() : existing.badge;
        const ctaText = body.cta_text !== undefined ? sanitizeString(body.cta_text, 40) : existing.cta_text;
        const ctaLink = body.cta_link !== undefined ? sanitizeString(body.cta_link, 160) : existing.cta_link;
        const imageUrl = body.image_url !== undefined ? (sanitizeImageUrl(body.image_url) || existing.image_url) : existing.image_url;
        const sortOrder = body.sort_order !== undefined ? toPositiveInt(body.sort_order, existing.sort_order) : existing.sort_order;
        const active = body.active !== undefined ? (body.active ? 1 : 0) : existing.active;

        db.prepare(`
          UPDATE banners SET title = ?, subtitle = ?, badge = ?, cta_text = ?, cta_link = ?, image_url = ?, sort_order = ?, active = ?, updated_at = datetime('now')
          WHERE id = ?
        `).run(title, subtitle, badge, ctaText, ctaLink, imageUrl, sortOrder, active, id);

        const updated = db.prepare('SELECT * FROM banners WHERE id = ?').get(id);
        logAudit(admin.email, 'UPDATE', 'banner', id, `Updated banner "${title}"`);
        broadcastEvent('storefront', 'banner_updated');
        return sendJson(res, 200, { banner: updated });
      }

      if (method === 'DELETE') {
        db.prepare('DELETE FROM banners WHERE id = ?').run(id);
        logAudit(admin.email, 'DELETE', 'banner', id, `Deleted banner "${existing.title}"`);
        broadcastEvent('storefront', 'banner_updated');
        return sendJson(res, 200, { message: 'Banner deleted' });
      }
    }

    // Admin Customers & Subscribers
    if (method === 'GET' && pathname === '/api/admin/customers') {
      const admin = requireAdmin(req, res);
      if (!admin) return;
      const customers = db.prepare(`
        SELECT u.id, u.name, u.email, u.phone, u.created_at,
          (SELECT COUNT(*) FROM orders o WHERE o.customer_id = u.id OR LOWER(o.email) = LOWER(u.email)) AS order_count,
          (SELECT COALESCE(SUM(o.total), 0) FROM orders o WHERE (o.customer_id = u.id OR LOWER(o.email) = LOWER(u.email)) AND o.status != 'cancelled') AS total_spent
        FROM users u
        WHERE u.role = 'customer'
        ORDER BY u.created_at DESC
      `).all();
      const subscribers = db.prepare('SELECT * FROM subscribers ORDER BY created_at DESC').all();
      return sendJson(res, 200, { customers, subscribers });
    }

    // Admin Audit Logs
    if (method === 'GET' && pathname === '/api/admin/audit-logs') {
      const admin = requireAdmin(req, res);
      if (!admin) return;
      const logs = db.prepare('SELECT * FROM audit_logs ORDER BY id DESC LIMIT 100').all();
      return sendJson(res, 200, { logs });
    }

    return sendError(res, 404, `Route not found: ${method} ${pathname}`);
  } catch (err) {
    console.error('[Q7 Backend Error]', err);
    return sendError(res, 500, err.message || 'Internal server error');
  }
});

server.listen(PORT, HOST, () => {
  console.log(`✅ Q7 Brothers Backend API running at http://localhost:${PORT}`);
  console.log(`   SQLite Database: backend/data/q7.db`);
  console.log(`   Live SSE Stream: http://localhost:${PORT}/api/events`);
});
