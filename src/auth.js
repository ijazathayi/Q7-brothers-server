import crypto from 'node:crypto';

const SALT_LEN = 16;
const KEY_LEN = 64;

export function hashPassword(password) {
  const salt = crypto.randomBytes(SALT_LEN).toString('hex');
  const hash = crypto.scryptSync(String(password), salt, KEY_LEN).toString('hex');
  return `${salt}:${hash}`;
}

export function verifyPassword(password, storedHash) {
  if (!storedHash || !storedHash.includes(':')) return false;
  const [salt, keyHex] = storedHash.split(':');
  const keyBuf = Buffer.from(keyHex, 'hex');
  const derived = crypto.scryptSync(String(password), salt, KEY_LEN);
  if (keyBuf.length !== derived.length) return false;
  return crypto.timingSafeEqual(keyBuf, derived);
}

export function generateToken() {
  return crypto.randomBytes(32).toString('hex');
}

export function generateOrderNumber() {
  const num = crypto.randomInt(100000, 999999);
  return `Q7-${num}`;
}

export function parseAuthToken(req) {
  const auth = req.headers['authorization'];
  if (!auth) return null;
  if (auth.startsWith('Bearer ')) {
    return auth.slice(7).trim() || null;
  }
  return null;
}
