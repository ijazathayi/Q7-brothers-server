// Coupon rules for Q7 Brothers. Used by the coupon endpoints, order totals and admin API.
// Coupon types:
//   percent  - percent off the eligible subtotal. Optional max_discount cap. Optional tiers:
//              higher spend gets a higher percent (for example 10% over 599, 20% over 999).
//   fixed    - fixed rupee amount off the eligible subtotal.
//   shipping - free shipping. The value is not used.
// Rules:
//   starts_at / expires_at  - valid day range. Both days are included.
//   max_uses / used_count   - total uses for all customers.
//   per_customer_limit      - uses for one customer. null = no limit.
//   first_order_only        - only for a customer with no other order.
//   min_order               - minimum eligible order value.
//   min_items               - minimum total item count in the cart.
//   applies_to              - all products, selected categories or selected products.
//                             The discount, min_order and tiers use only the eligible items.

const MAX_TIERS = 10;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

// Date column values come back from the database as Date objects. Return the calendar day as YYYY-MM-DD.
function toDateOnly(value) {
  if (!value) return null;
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) return null;
    const y = value.getFullYear();
    const m = String(value.getMonth() + 1).padStart(2, '0');
    const d = String(value.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }
  const day = String(value).slice(0, 10);
  return DATE_RE.test(day) ? day : null;
}

function todayDateOnly() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

// Clean a tier list: [{ min_order, percent }]. Bad rows are dropped. Sorted by min_order.
export function normalizeTiers(raw) {
  let list = raw;
  if (typeof raw === 'string') {
    try { list = JSON.parse(raw); } catch { list = []; }
  }
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const t of list.slice(0, MAX_TIERS)) {
    const min = Number(t?.min_order);
    const pct = Number(t?.percent);
    if (!Number.isFinite(min) || min < 0 || !Number.isFinite(pct) || pct <= 0 || pct > 100) continue;
    out.push({ min_order: Math.round(min * 100) / 100, percent: Math.round(pct * 100) / 100 });
  }
  out.sort((a, b) => a.min_order - b.min_order);
  const dedup = [];
  for (const t of out) {
    if (dedup.length && dedup[dedup.length - 1].min_order === t.min_order) dedup[dedup.length - 1] = t;
    else dedup.push(t);
  }
  return dedup;
}

// Clean a list of ids: positive whole numbers only, no duplicates.
function normalizeIdList(raw) {
  let list = raw;
  if (typeof raw === 'string') {
    try { list = JSON.parse(raw); } catch { list = []; }
  }
  if (!Array.isArray(list)) return [];
  return [...new Set(list.map(v => Number(v)).filter(n => Number.isInteger(n) && n > 0))];
}

// Turn a database row (or request data) into a clean coupon object with numbers.
export function normalizeCoupon(row) {
  if (!row) return null;
  const type = row.type === 'fixed' || row.type === 'shipping' ? row.type : 'percent';
  const cap = Number(row.max_discount);
  const perCustomer = Number(row.per_customer_limit);
  const minItems = Number(row.min_items);
  const priority = Number(row.priority);
  const appliesTo = row.applies_to === 'categories' || row.applies_to === 'products' ? row.applies_to : 'all';
  return {
    id: row.id !== undefined && row.id !== null ? Number(row.id) : undefined,
    code: row.code,
    title: String(row.title || ''),
    description: String(row.description || ''),
    notes: String(row.notes || ''),
    type,
    value: Number(row.value) || 0,
    min_order: Math.max(0, Number(row.min_order) || 0),
    max_discount: type === 'percent' && Number.isFinite(cap) && cap > 0 ? Math.round(cap * 100) / 100 : null,
    tiers: type === 'percent' ? normalizeTiers(row.tiers) : [],
    max_uses: row.max_uses === null || row.max_uses === undefined || row.max_uses === '' ? null : Number(row.max_uses),
    used_count: Number(row.used_count) || 0,
    per_customer_limit: Number.isFinite(perCustomer) && perCustomer > 0 ? Math.floor(perCustomer) : null,
    first_order_only: row.first_order_only === true,
    min_items: Number.isFinite(minItems) && minItems > 0 ? Math.floor(minItems) : 0,
    applies_to: appliesTo,
    category_ids: appliesTo === 'categories' ? normalizeIdList(row.category_ids) : [],
    product_ids: appliesTo === 'products' ? normalizeIdList(row.product_ids) : [],
    show_on_storefront: row.show_on_storefront !== false,
    priority: Number.isFinite(priority) ? Math.trunc(priority) : 0,
    active: row.active !== false,
    starts_at: toDateOnly(row.starts_at),
    expires_at: toDateOnly(row.expires_at),
    created_at: row.created_at || null
  };
}

// Returns an error message when the coupon cannot be used for this order. Returns null when it can.
// eligibleSubtotal is the value of the items this coupon can discount (all items for an "all products" coupon).
// opts.itemCount is the total number of items in the cart (optional).
export function couponProblem(c, eligibleSubtotal, opts = {}) {
  if (!c || !c.active) return 'Invalid or inactive coupon code';
  const today = todayDateOnly();
  if (c.starts_at && c.starts_at > today) return `This coupon starts on ${c.starts_at}`;
  if (c.expires_at && c.expires_at < today) return 'This coupon has expired';
  if (c.max_uses !== null && c.max_uses !== undefined && c.used_count >= c.max_uses) return 'This coupon has reached its usage limit';
  const itemCount = opts.itemCount;
  if (c.min_items > 0 && itemCount !== undefined && itemCount !== null && itemCount < c.min_items) {
    return `Add at least ${c.min_items} item(s) to use ${c.code}`;
  }
  const sub = Math.max(0, Number(eligibleSubtotal) || 0);
  if (c.applies_to === 'categories' && sub <= 0) return 'This coupon works only on selected categories';
  if (c.applies_to === 'products' && sub <= 0) return 'This coupon works only on selected products';
  if (sub < Number(c.min_order || 0)) {
    return `Minimum order amount of ${Number(c.min_order || 0)} required for ${c.code}`;
  }
  return null;
}

// Value of the items this coupon can discount. items need product_id, category_id, qty and unit_price.
// For an "all products" coupon, or when items are not given, the full subtotal is eligible.
export function couponEligibleSubtotal(c, items, subtotal = 0) {
  const total = Math.max(0, Number(subtotal) || 0);
  if (!c || !c.applies_to || c.applies_to === 'all') return total;
  const list = Array.isArray(items) ? items : null;
  if (!list) return 0;
  const ids = normalizeIdList(c.applies_to === 'categories' ? c.category_ids : c.product_ids);
  if (!ids.length) return 0;
  let sum = 0;
  for (const it of list) {
    const qty = Math.max(0, Number(it.qty) || 0);
    const price = Math.max(0, Number(it.unit_price) || 0);
    if (qty <= 0) continue;
    if (c.applies_to === 'products') {
      if (ids.includes(Number(it.product_id))) sum += price * qty;
    } else if (it.category_id !== null && it.category_id !== undefined && ids.includes(Number(it.category_id))) {
      sum += price * qty;
    }
  }
  return Math.round(sum * 100) / 100;
}

// Checks that need the database: first order only and uses per customer.
// client needs a .query(sql, params) method. Returns an error message, or null when the customer can use the coupon.
export async function couponUserProblem(client, c, user) {
  if (!c || !user) return null;
  const uid = user.id !== undefined && user.id !== null && Number.isFinite(Number(user.id)) ? Number(user.id) : null;
  const email = String(user.email || '').trim().toLowerCase();
  if (!uid && !email) return null;

  if (c.first_order_only) {
    const { rows } = await client.query(
      `SELECT 1 FROM orders
       WHERE status <> 'cancelled'
         AND (($1::bigint IS NOT NULL AND customer_id = $1) OR LOWER(email) = $2)
       LIMIT 1`,
      [uid, email]
    );
    if (rows.length > 0) return 'This coupon is only for a first order';
  }

  if (c.per_customer_limit) {
    const { rows } = await client.query(
      `SELECT COUNT(*)::int AS n FROM orders
       WHERE UPPER(coupon_code) = UPPER($1) AND status <> 'cancelled'
         AND (($2::bigint IS NOT NULL AND customer_id = $2) OR LOWER(email) = $3)`,
      [c.code, uid, email]
    );
    const used = Number(rows[0] && rows[0].n) || 0;
    if (used >= c.per_customer_limit) return 'You have already used this coupon the maximum number of times';
  }

  return null;
}

// Percent that applies to this subtotal. The best matching tier wins. The coupon value is the base percent.
export function effectivePercent(c, subtotal) {
  let percent = Number(c.value) || 0;
  for (const t of normalizeTiers(c.tiers)) {
    if (subtotal >= t.min_order) percent = Math.max(percent, t.percent);
  }
  return Math.min(100, Math.max(0, percent));
}

// Rupee discount for this subtotal. Free-shipping coupons give 0 rupees off.
export function computeDiscount(c, subtotal) {
  const sub = Math.max(0, Number(subtotal) || 0);
  if (!c || c.type === 'shipping') return 0;
  if (c.type === 'fixed') return Math.min(sub, Math.max(0, Number(c.value) || 0));
  const raw = Math.round((sub * effectivePercent(c, sub)) / 100 * 100) / 100;
  const cap = Number(c.max_discount) || 0;
  return Math.min(sub, cap > 0 ? Math.min(raw, cap) : raw);
}

// Validate admin input for create (existing = {}) or update (existing = current coupon).
// Returns { error } or { fields }.
export function buildCouponFields(body, existing = {}) {
  const has = (key) => Object.prototype.hasOwnProperty.call(body, key) && body[key] !== undefined;
  const pick = (key, fallback) => (has(key) ? body[key] : fallback);

  const typeRaw = String(pick('type', existing.type || 'percent')).toLowerCase();
  const type = typeRaw === 'fixed' ? 'fixed' : typeRaw === 'shipping' ? 'shipping' : 'percent';

  const minOrderRaw = Number(pick('min_order', existing.min_order ?? 0));
  if (!Number.isFinite(minOrderRaw) || minOrderRaw < 0) return { error: 'Minimum order must be 0 or more' };
  const minOrder = Math.round(minOrderRaw * 100) / 100;

  let value = 0;
  let maxDiscount = null;
  let tiers = [];

  if (type === 'percent') {
    const raw = Number(pick('value', existing.value ?? 0));
    if (!Number.isFinite(raw) || raw <= 0 || raw > 100) return { error: 'Percent discount must be between 1 and 100' };
    value = Math.round(raw * 100) / 100;

    const capRaw = pick('max_discount', existing.max_discount ?? null);
    if (capRaw !== null && capRaw !== '') {
      const cap = Number(capRaw);
      if (!Number.isFinite(cap) || cap < 0) return { error: 'Maximum discount must be 0 or more' };
      if (cap > 0) maxDiscount = Math.round(cap * 100) / 100;
    }

    const rawTiers = pick('tiers', existing.tiers ?? []);
    if (!Array.isArray(rawTiers)) return { error: 'Discount slabs must be a list' };
    tiers = normalizeTiers(rawTiers);
    for (const t of tiers) {
      if (t.min_order < minOrder) return { error: 'Each slab order value must be at least the minimum order' };
      if (t.percent < value) return { error: 'Each slab percent must be equal to or higher than the base percent' };
    }
  } else if (type === 'fixed') {
    const raw = Number(pick('value', existing.value ?? 0));
    if (!Number.isFinite(raw) || raw <= 0) return { error: 'Fixed discount must be more than 0' };
    value = Math.round(raw * 100) / 100;
  }

  const maxUsesRaw = pick('max_uses', existing.max_uses ?? null);
  let maxUses = null;
  if (maxUsesRaw !== null && maxUsesRaw !== '') {
    const n = Number(maxUsesRaw);
    if (!Number.isFinite(n) || n < 0) return { error: 'Total uses must be 0 or more' };
    if (n > 0) maxUses = Math.min(1000000, Math.floor(n));
  }

  // Valid days: start day and expiry day are both included.
  const startRaw = pick('starts_at', existing.starts_at ?? null);
  let startsAt = null;
  if (startRaw !== null && startRaw !== '') {
    const day = toDateOnly(startRaw);
    if (!day) return { error: 'Start date must be YYYY-MM-DD' };
    startsAt = day;
  }

  const expiryRaw = pick('expires_at', existing.expires_at ?? null);
  let expiresAt = null;
  if (expiryRaw !== null && expiryRaw !== '') {
    const day = toDateOnly(expiryRaw);
    if (!day) return { error: 'Expiry date must be YYYY-MM-DD' };
    expiresAt = day;
  }
  if (startsAt && expiresAt && startsAt > expiresAt) return { error: 'Start date must be on or before the expiry date' };

  // Text fields. description is shown to the customer. notes are for the back office only.
  const title = String(pick('title', existing.title || '') || '').trim().slice(0, 80);
  const description = String(pick('description', existing.description || '') || '').trim().slice(0, 300);
  const notes = String(pick('notes', existing.notes || '') || '').trim().slice(0, 500);

  // Uses per customer. 0 or empty = no limit.
  const perCustomerRaw = pick('per_customer_limit', existing.per_customer_limit ?? null);
  let perCustomerLimit = null;
  if (perCustomerRaw !== null && perCustomerRaw !== '') {
    const n = Number(perCustomerRaw);
    if (!Number.isFinite(n) || n < 0) return { error: 'Uses per customer must be 0 or more' };
    if (n > 0) perCustomerLimit = Math.min(1000, Math.floor(n));
  }

  const minItemsRaw = Number(pick('min_items', existing.min_items ?? 0));
  if (!Number.isFinite(minItemsRaw) || minItemsRaw < 0) return { error: 'Minimum items must be 0 or more' };
  const minItems = Math.min(1000, Math.floor(minItemsRaw));

  // Which products the coupon can discount.
  const appliesRaw = String(pick('applies_to', existing.applies_to || 'all')).toLowerCase();
  const appliesTo = appliesRaw === 'categories' || appliesRaw === 'products' ? appliesRaw : 'all';
  let categoryIds = [];
  let productIds = [];
  if (appliesTo === 'categories') {
    categoryIds = normalizeIdList(pick('category_ids', existing.category_ids ?? []));
    if (!categoryIds.length) return { error: 'Pick at least one category for this coupon' };
  } else if (appliesTo === 'products') {
    productIds = normalizeIdList(pick('product_ids', existing.product_ids ?? []));
    if (!productIds.length) return { error: 'Pick at least one product for this coupon' };
  }

  const firstOrderOnly = Boolean(pick('first_order_only', existing.first_order_only === true));
  const showOnStorefront = Boolean(pick('show_on_storefront', existing.show_on_storefront !== false));

  const priorityRaw = Number(pick('priority', existing.priority ?? 0));
  if (!Number.isFinite(priorityRaw)) return { error: 'Priority must be a number' };
  const priority = Math.max(-1000, Math.min(1000, Math.floor(priorityRaw)));

  const active = Boolean(pick('active', existing.active !== false));

  return {
    fields: {
      type, value, min_order: minOrder, max_discount: maxDiscount, tiers, max_uses: maxUses,
      starts_at: startsAt, expires_at: expiresAt, title, description, notes,
      per_customer_limit: perCustomerLimit, first_order_only: firstOrderOnly, min_items: minItems,
      applies_to: appliesTo, category_ids: categoryIds, product_ids: productIds,
      show_on_storefront: showOnStorefront, priority, active
    }
  };
}
