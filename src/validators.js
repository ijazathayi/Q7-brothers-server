export function slugify(str) {
  return String(str || '')
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9\s-]/g, '')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
}

export function isValidEmail(email) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(email || '').trim());
}

// Mobile number is the unique ID of a customer. Store it in one format: +<country code><number>.
// A 10-digit Indian mobile number (starting with 6-9) gets the +91 prefix automatically.
export function normalizePhone(raw) {
  let s = String(raw ?? '').trim().replace(/[\s\-().]/g, '');
  if (!s) return '';
  if (s.startsWith('00')) s = `+${s.slice(2)}`;
  let digits = s.replace(/^\+/, '');
  if (!/^\d+$/.test(digits)) return '';
  if (digits.length === 10 && /^[6-9]/.test(digits)) digits = `91${digits}`;
  if (digits.length < 10 || digits.length > 15) return '';
  return `+${digits}`;
}

export function safeJsonParse(value, fallback) {
  if (value === null || value === undefined) return fallback;
  if (typeof value === 'object') return value;
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
}

export function toNumber(val, fallback = 0) {
  const n = Number(val);
  return Number.isFinite(n) ? n : fallback;
}

export function toPositiveInt(val, fallback = 0) {
  const n = Math.floor(Number(val));
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

export function sanitizeString(val, maxLen = 1000) {
  return String(val ?? '').trim().slice(0, maxLen);
}

export function sanitizeImageUrl(url) {
  const s = String(url ?? '').trim();
  if (!s) return '';
  if (s.startsWith('/uploads/') || s.startsWith('http://') || s.startsWith('https://')) {
    return s;
  }
  return '';
}

export const ALLOWED_ORDER_STATUSES = [
  'pending',
  'confirmed',
  'packed',
  'shipped',
  'delivered',
  'cancelled'
];

// Orders move in one fixed flow: pending -> confirmed -> packed -> shipped -> delivered.
// An order can be cancelled before it is shipped. Delivered and cancelled are final.
export const ORDER_STATUS_FLOW = {
  pending: ['confirmed', 'cancelled'],
  confirmed: ['packed', 'cancelled'],
  packed: ['shipped', 'cancelled'],
  shipped: ['delivered'],
  delivered: [],
  cancelled: []
};

export function canChangeOrderStatus(from, to) {
  if (from === to) return true;
  return (ORDER_STATUS_FLOW[from] || []).includes(to);
}
