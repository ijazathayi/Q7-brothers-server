// Coupon rules for Q7 Brothers. Used by the coupon endpoints, order totals and admin API.
// Coupon types:
//   percent  - percent off the subtotal. Optional max_discount cap. Optional tiers:
//              higher spend gets a higher percent (for example 10% over 599, 20% over 999).
//   fixed    - fixed rupee amount off the subtotal.
//   shipping - free shipping. The value is not used.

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

// Turn a database row (or request data) into a clean coupon object with numbers.
export function normalizeCoupon(row) {
  if (!row) return null;
  const type = row.type === 'fixed' || row.type === 'shipping' ? row.type : 'percent';
  const cap = Number(row.max_discount);
  return {
    id: row.id !== undefined && row.id !== null ? Number(row.id) : undefined,
    code: row.code,
    type,
    value: Number(row.value) || 0,
    min_order: Math.max(0, Number(row.min_order) || 0),
    max_discount: type === 'percent' && Number.isFinite(cap) && cap > 0 ? Math.round(cap * 100) / 100 : null,
    tiers: type === 'percent' ? normalizeTiers(row.tiers) : [],
    max_uses: row.max_uses === null || row.max_uses === undefined || row.max_uses === '' ? null : Number(row.max_uses),
    used_count: Number(row.used_count) || 0,
    active: row.active !== false,
    expires_at: toDateOnly(row.expires_at),
    created_at: row.created_at || null
  };
}

// Returns an error message when the coupon cannot be used for this subtotal. Returns null when it can.
export function couponProblem(c, subtotal) {
  if (!c || !c.active) return 'Invalid or inactive coupon code';
  if (c.expires_at && new Date(c.expires_at).getTime() + 86400000 < Date.now()) return 'This coupon has expired';
  if (c.max_uses !== null && c.used_count >= c.max_uses) return 'This coupon has reached its usage limit';
  if (subtotal < Number(c.min_order || 0)) {
    return `Minimum order amount of ${Number(c.min_order || 0)} required for ${c.code}`;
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

  const expiryRaw = pick('expires_at', existing.expires_at ?? null);
  let expiresAt = null;
  if (expiryRaw !== null && expiryRaw !== '') {
    const day = toDateOnly(expiryRaw);
    if (!day) return { error: 'Expiry date must be YYYY-MM-DD' };
    expiresAt = day;
  }

  const active = Boolean(pick('active', existing.active !== false));

  return { fields: { type, value, min_order: minOrder, max_discount: maxDiscount, tiers, max_uses: maxUses, expires_at: expiresAt, active } };
}
