// Supabase Auth (GoTrue) REST client used by the backend.
// Email + password only. No SMS provider is used, so phone numbers are NOT verified by Supabase.
//
// API keys: send SUPABASE_PUBLISHABLE_KEY / SUPABASE_SERVICE_ROLE_KEY on the `apikey` header only.
// The new keys (sb_publishable_..., sb_secret_...) are not JWTs and must not be sent as Bearer tokens.

const AUTH_TIMEOUT_MS = 12000;

export class AuthError extends Error {
  constructor(message, status = 400, code = '') {
    super(message);
    this.name = 'AuthError';
    this.status = status;
    this.code = code;
  }
}

function getConfig() {
  return {
    url: String(process.env.SUPABASE_URL || '').replace(/\/+$/, ''),
    publishableKey: String(process.env.SUPABASE_PUBLISHABLE_KEY || '').trim(),
    secretKey: String(process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim()
  };
}

export function isAuthConfigured() {
  const { url, publishableKey } = getConfig();
  return Boolean(url && publishableKey);
}

export function canAutoCreateAuthUsers() {
  const { url, secretKey } = getConfig();
  return Boolean(url && secretKey);
}

function authErrorMessage(data) {
  return String(data?.msg || data?.message || data?.error_description || data?.error || '').trim();
}

function mapAuthError(status, data = {}) {
  const code = String(data?.error_code || data?.error || '').toLowerCase();
  const msg = authErrorMessage(data);

  if (code.includes('invalid_credentials') || /invalid login credentials/i.test(msg)) {
    return new AuthError('Invalid email or password', 401, 'invalid_credentials');
  }
  if (code.includes('email_not_confirmed') || /email not confirmed/i.test(msg)) {
    return new AuthError('Your email is not confirmed yet. Open the confirmation link in your inbox, then sign in.', 403, 'email_not_confirmed');
  }
  if (code.includes('user_already_exists') || code.includes('email_exists') || /already (been )?registered|already exists/i.test(msg)) {
    return new AuthError('An account with this email already exists', 409, 'email_exists');
  }
  if (code.includes('weak_password') || /password should be/i.test(msg)) {
    return new AuthError(msg || 'Password is too weak. Use at least 6 characters.', 400, 'weak_password');
  }
  if (code.includes('rate_limit') || status === 429) {
    return new AuthError('Too many attempts. Wait a minute and try again.', 429, 'rate_limited');
  }
  if (code.includes('signup_disabled')) {
    return new AuthError('Email sign-ups are disabled in Supabase.', 400, 'signup_disabled');
  }
  if (status === 401 && code.includes('bad_jwt')) {
    return new AuthError('Supabase Auth rejected the API key. Check SUPABASE_PUBLISHABLE_KEY in backend/.env.', 502, 'bad_jwt');
  }
  if (status === 401 || status === 403) {
    return new AuthError(msg || 'Session expired. Sign in again.', 401, code || 'unauthorized');
  }
  if (status === 400 || status === 422) {
    return new AuthError(msg || 'Could not complete the request', 400, code || 'bad_request');
  }
  return new AuthError(msg || `Supabase Auth error (${status})`, 502, code || 'auth_error');
}

async function authRequest(path, { method = 'GET', apikey, token, body } = {}) {
  const { url } = getConfig();
  const headers = { 'Content-Type': 'application/json' };
  if (apikey) headers.apikey = apikey;
  if (token) headers.Authorization = `Bearer ${token}`;

  let res;
  try {
    res = await fetch(`${url}/auth/v1${path}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(AUTH_TIMEOUT_MS)
    });
  } catch {
    throw new AuthError('Cannot reach Supabase Auth. Check the network connection and try again.', 502, 'auth_unreachable');
  }

  const raw = await res.text();
  let data = {};
  if (raw) {
    try { data = JSON.parse(raw); } catch { data = {}; }
  }
  return { ok: res.ok, status: res.status, data };
}

function requirePublishableKey() {
  const { url, publishableKey } = getConfig();
  if (!url || !publishableKey) {
    throw new AuthError('Supabase Auth is not configured. Add SUPABASE_URL and SUPABASE_PUBLISHABLE_KEY to backend/.env.', 503, 'auth_not_configured');
  }
  return publishableKey;
}

// Create a user with email + password. Returns the session only when email confirmation is off.
export async function authSignUp({ email, password, name, phone }) {
  const apikey = requirePublishableKey();
  const { ok, status, data } = await authRequest('/signup', {
    method: 'POST',
    apikey,
    body: { email, password, data: { name, phone } }
  });
  if (!ok) throw mapAuthError(status, data);

  const hasSession = Boolean(data.access_token);
  const authUser = hasSession ? data.user : data;
  // Supabase hides existing emails by returning a user with no identities.
  if (!hasSession && Array.isArray(authUser?.identities) && authUser.identities.length === 0) {
    throw new AuthError('An account with this email already exists', 409, 'email_exists');
  }
  if (!authUser?.id) throw new AuthError('Supabase Auth returned an unexpected response', 502, 'auth_bad_response');

  return {
    authUser,
    session: hasSession
      ? {
          access_token: data.access_token,
          refresh_token: data.refresh_token || '',
          expires_in: data.expires_in || 3600
        }
      : null
  };
}

export async function authSignIn(email, password) {
  const apikey = requirePublishableKey();
  const { ok, status, data } = await authRequest('/token?grant_type=password', {
    method: 'POST',
    apikey,
    body: { email, password }
  });
  if (!ok) throw mapAuthError(status, data);
  if (!data.access_token || !data.user?.id) {
    throw new AuthError('Supabase Auth returned an unexpected response', 502, 'auth_bad_response');
  }
  return data;
}

export async function authRefresh(refreshToken) {
  const apikey = requirePublishableKey();
  const { ok, status, data } = await authRequest('/token?grant_type=refresh_token', {
    method: 'POST',
    apikey,
    body: { refresh_token: refreshToken }
  });
  if (!ok) throw mapAuthError(status, data);
  if (!data.access_token) {
    throw new AuthError('Could not refresh the session. Sign in again.', 401, 'invalid_refresh_token');
  }
  return data;
}

// Validate an access token and return the Supabase Auth user, or null when the token is invalid.
export async function authGetUser(accessToken) {
  if (!accessToken || !isAuthConfigured()) return null;
  const { publishableKey } = getConfig();
  const { ok, data } = await authRequest('/user', { apikey: publishableKey, token: accessToken });
  if (!ok || !data?.id) return null;
  return data;
}

export async function authSignOut(accessToken) {
  if (!accessToken || !isAuthConfigured()) return;
  const { publishableKey } = getConfig();
  try {
    await authRequest('/logout', { method: 'POST', apikey: publishableKey, token: accessToken });
  } catch {
    // Signing out locally is enough when Supabase is unreachable.
  }
}

export async function authUpdatePassword(accessToken, password) {
  const apikey = requirePublishableKey();
  const { ok, status, data } = await authRequest('/user', {
    method: 'PUT',
    apikey,
    token: accessToken,
    body: { password }
  });
  if (!ok) throw mapAuthError(status, data);
  return data;
}

// Server-only helpers for user management (create admin/developer users, update email or password).
// Need SUPABASE_SERVICE_ROLE_KEY (a secret key or legacy service_role key). Never expose that key to browsers.
export async function authCreateConfirmedUser({ email, password, name, phone }) {
  const { url, secretKey } = getConfig();
  if (!url || !secretKey) return { created: false, exists: false, reason: 'not_configured' };

  const body = { email, password, email_confirm: true, user_metadata: { name, phone } };
  // Legacy service_role JWT keys also work as a Bearer token. New sb_secret_ keys go in `apikey` only.
  const bearer = secretKey.startsWith('eyJ') ? secretKey : undefined;
  let res = await authRequest('/admin/users', { method: 'POST', apikey: secretKey, token: bearer, body });
  if (!res.ok && (res.status === 401 || res.status === 403) && !bearer) {
    // Some hosted setups need the secret key duplicated in Authorization for admin writes.
    res = await authRequest('/admin/users', { method: 'POST', apikey: secretKey, token: secretKey, body });
  }
  if (res.ok) return { created: true, exists: false, user: res.data };

  const msg = authErrorMessage(res.data);
  const code = String(res.data?.error_code || '');
  if (res.status === 422 || code === 'user_already_exists' || code === 'email_exists' || /already|exists|registered/i.test(msg)) {
    return { created: false, exists: true };
  }
  return { created: false, exists: false, reason: msg || `status ${res.status}` };
}

async function adminRequest(path, { method = 'GET', body } = {}) {
  const { url, secretKey } = getConfig();
  if (!url || !secretKey) {
    throw new AuthError('SUPABASE_SERVICE_ROLE_KEY is not configured. Add it to backend/.env.', 503, 'auth_not_configured');
  }
  // Legacy service_role JWT keys also work as a Bearer token. New sb_secret_ keys go in `apikey` only.
  const bearer = secretKey.startsWith('eyJ') ? secretKey : undefined;
  let res = await authRequest(path, { method, apikey: secretKey, token: bearer, body });
  if (!res.ok && (res.status === 401 || res.status === 403) && !bearer) {
    res = await authRequest(path, { method, apikey: secretKey, token: secretKey, body });
  }
  if (!res.ok) throw mapAuthError(res.status, res.data);
  return res.data;
}

// Find a Supabase Auth user by email. Returns null when no account has that email.
export async function authAdminFindUserByEmail(email) {
  const target = String(email || '').toLowerCase();
  const perPage = 1000;
  for (let page = 1; page <= 10; page++) {
    const data = await adminRequest(`/admin/users?page=${page}&per_page=${perPage}`);
    const users = Array.isArray(data?.users) ? data.users : [];
    const hit = users.find(u => String(u.email || '').toLowerCase() === target);
    if (hit) return hit;
    if (users.length < perPage) break;
  }
  return null;
}

// Delete a Supabase Auth user (admin only). Returns false when the account is already gone.
export async function authAdminDeleteUser(authId) {
  if (!authId) return false;
  try {
    await adminRequest(`/admin/users/${encodeURIComponent(authId)}`, { method: 'DELETE' });
    return true;
  } catch (err) {
    if (err instanceof AuthError && /not found|does not exist|\(404\)/i.test(err.message)) return false;
    throw err;
  }
}

// Update email, password, or metadata of a Supabase Auth user (admin only).
export async function authAdminUpdateUser(authId, patch = {}) {
  const body = {};
  if (patch.email) {
    body.email = patch.email;
    body.email_confirm = true;
  }
  if (patch.password) body.password = patch.password;
  if (patch.user_metadata) body.user_metadata = patch.user_metadata;
  return adminRequest(`/admin/users/${encodeURIComponent(authId)}`, { method: 'PUT', body });
}
