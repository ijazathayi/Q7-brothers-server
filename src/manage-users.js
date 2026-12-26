// Q7 Brothers — user management command.
//
// Create and update staff or customer accounts. Accounts live in Supabase Auth;
// the profile (name, mobile number, role) lives in public.users.
//
// Usage:
//   npm run user:create -- --role admin --name "Store Admin" --email you@example.com --phone +919876543210 --password "secret123"
//   npm run user:create -- --role developer --name "Developer" --email dev@example.com --phone +919000000001 --password "secret123"
//   npm run user:update -- --email dev@example.com --name "New Name" --phone +919000000002
//   npm run user:update -- --email dev@example.com --role admin,developer
//   npm run user:update -- --email dev@example.com --new-email new@example.com --password "newsecret123"
//   npm run user:list
//
// Creating an account and changing email or password need SUPABASE_SERVICE_ROLE_KEY in backend/.env.

import 'dotenv/config';
import { parseArgs } from 'node:util';
import { query, initPgDatabase } from './db-pg.js';
import { isValidEmail, normalizePhone, sanitizeString } from './validators.js';
import {
  isAuthConfigured,
  canAutoCreateAuthUsers,
  authCreateConfirmedUser,
  authSignUp,
  authAdminFindUserByEmail,
  authAdminUpdateUser,
  AuthError
} from './supabase-auth.js';

const ROLES = ['customer', 'admin', 'developer'];

// Accept 'admin', 'developer', 'admin,developer', 'admin and developer', etc.
// Returns a clean role value, or '' when a role is not valid.
function normalizeRole(input) {
  const parts = String(input || '').toLowerCase().split(/[\s,+/]+|and/).map(s => s.trim()).filter(Boolean);
  if (parts.length === 0) return '';
  const set = new Set();
  for (const part of parts) {
    if (!ROLES.includes(part)) return '';
    set.add(part);
  }
  if (set.has('admin') || set.has('developer')) set.delete('customer');
  const out = [];
  if (set.has('admin')) out.push('admin');
  if (set.has('developer')) out.push('developer');
  if (set.has('customer')) out.push('customer');
  return out.join(',');
}

function fail(message) {
  console.error(`Error: ${message}`);
  process.exit(1);
}

function printHelp() {
  console.log(`Q7 Brothers user management

Commands:
  create  Create a Supabase Auth user and its profile row.
          --role customer|admin|developer  (default: customer)
          --role admin,developer           (both staff roles)
          --name "Full Name"
          --email user@example.com
          --phone +919876543210
          --password "at least 6 characters"

  update  Change a user's name, mobile number, role, email, or password.
          --email current@example.com      (the user to update)
          --name / --phone / --role        (profile fields)
          --new-email new@example.com      (changes the login email)
          --password "new password"        (changes the password)

  list    Show all user profiles.
`);
}

async function findProfileByEmail(email) {
  const { rows } = await query('SELECT * FROM users WHERE LOWER(email) = $1', [email]);
  return rows[0] || null;
}

async function createUser(values) {
  const role = normalizeRole(values.role || 'customer');
  const name = sanitizeString(values.name || '', 100);
  const email = String(values.email || '').trim().toLowerCase();
  const phone = normalizePhone(values.phone || '');
  const password = String(values.password || '');

  if (!role) fail(`Role must be ${ROLES.join(', ')}, or admin,developer for both staff roles`);
  if (!name) fail('Name is required (--name)');
  if (!isValidEmail(email)) fail('A valid email is required (--email)');
  if (!phone) fail('A valid mobile number is required (--phone), for example +91 98765 43210');
  if (password.length < 6) fail('Password must be at least 6 characters (--password)');

  if (await findProfileByEmail(email)) fail(`A user with email ${email} already exists`);
  const { rows: phoneDup } = await query('SELECT id FROM users WHERE phone = $1', [phone]);
  if (phoneDup.length > 0) fail(`The mobile number ${phone} is already registered`);

  if (!isAuthConfigured()) {
    fail('Supabase Auth is not configured. Add SUPABASE_URL and SUPABASE_PUBLISHABLE_KEY to backend/.env.');
  }

  let authUser = null;
  if (canAutoCreateAuthUsers()) {
    const res = await authCreateConfirmedUser({ email, password, name, phone });
    if (res.created) {
      authUser = res.user;
    } else if (res.exists) {
      authUser = await authAdminFindUserByEmail(email);
    } else {
      fail(`Could not create the Supabase Auth user: ${res.reason}`);
    }
  } else {
    // No secret key: normal sign-up. It may need email confirmation before the first sign-in.
    const { authUser: created, session } = await authSignUp({ email, password, name, phone });
    authUser = created;
    if (!session) {
      console.warn('Note: this account needs email confirmation before sign-in. Turn off "Confirm email" in Supabase, or add SUPABASE_SERVICE_ROLE_KEY to create confirmed users.');
    }
  }

  if (!authUser?.id) fail('Supabase Auth did not return a user id');

  try {
    const { rows } = await query(
      `INSERT INTO users (auth_user_id, name, email, phone, role)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING id, name, email, phone, role`,
      [authUser.id, name, email, phone, role]
    );
    const u = rows[0];
    console.log(`Created ${u.role} user #${u.id}: ${u.name} <${u.email}> (${u.phone})`);
  } catch (err) {
    if (err.code === '23505') fail('This email or mobile number is already used by another profile');
    throw err;
  }
}

async function updateUser(values) {
  const lookupEmail = String(values.email || '').trim().toLowerCase();
  if (!lookupEmail) fail('Enter the user to update with --email');
  const existing = await findProfileByEmail(lookupEmail);
  if (!existing) fail(`No user found with email ${lookupEmail}`);

  const name = values.name !== undefined ? sanitizeString(values.name, 100) : existing.name;
  const phone = values.phone !== undefined ? normalizePhone(values.phone) : existing.phone;
  const role = values.role !== undefined ? normalizeRole(values.role) : normalizeRole(existing.role);
  const newEmail = values['new-email'] !== undefined ? String(values['new-email']).trim().toLowerCase() : existing.email;
  const password = values.password !== undefined ? String(values.password) : '';

  if (!name) fail('Name cannot be empty');
  if (!phone) fail('A valid mobile number is required, for example +91 98765 43210');
  if (!role) fail(`Role must be ${ROLES.join(', ')}, or admin,developer for both staff roles`);
  if (!isValidEmail(newEmail)) fail('Enter a valid email with --new-email');

  const { rows: emailDup } = await query('SELECT id FROM users WHERE LOWER(email) = $1 AND id <> $2', [newEmail, existing.id]);
  if (emailDup.length > 0) fail(`Email ${newEmail} is already used by another user`);
  const { rows: phoneDup } = await query('SELECT id FROM users WHERE phone = $1 AND id <> $2', [phone, existing.id]);
  if (phoneDup.length > 0) fail(`The mobile number ${phone} is already registered`);

  let authId = existing.auth_user_id;
  const emailChanged = newEmail !== existing.email;
  const authChange = emailChanged || password !== '' || values.name !== undefined || values.phone !== undefined;

  if (!authId && canAutoCreateAuthUsers()) {
    const found = (await authAdminFindUserByEmail(existing.email)) || (emailChanged ? await authAdminFindUserByEmail(newEmail) : null);
    if (found?.id) authId = found.id;
  }

  if (authChange) {
    if (!authId) {
      fail('This user has no Supabase Auth account. Create the account again with user:create, or add SUPABASE_SERVICE_ROLE_KEY to backend/.env.');
    }
    if (emailChanged || password !== '') {
      if (!canAutoCreateAuthUsers()) {
        fail('Changing email or password needs SUPABASE_SERVICE_ROLE_KEY in backend/.env.');
      }
      if (password !== '' && password.length < 6) fail('Password must be at least 6 characters');
      await authAdminUpdateUser(authId, {
        email: emailChanged ? newEmail : undefined,
        password: password || undefined,
        user_metadata: { name, phone }
      });
    }
  }

  const { rows } = await query(
    `UPDATE users SET
       auth_user_id = COALESCE(auth_user_id, $1::uuid),
       name = $2, email = $3, phone = $4, role = $5
     WHERE id = $6
     RETURNING id, name, email, phone, role`,
    [authId || null, name, newEmail, phone, role, existing.id]
  );
  const u = rows[0];
  console.log(`Updated ${u.role} user #${u.id}: ${u.name} <${u.email}> (${u.phone})`);
  if (emailChanged) console.log('The login email is changed. Use the new email and the current (or new) password to sign in.');
}

async function listUsers() {
  const { rows } = await query(
    `SELECT id, name, email, phone, role, (auth_user_id IS NOT NULL) AS auth_linked
     FROM users ORDER BY id ASC`
  );
  if (rows.length === 0) {
    console.log('No users found. Create the first admin with: npm run user:create -- --role admin ...');
    return;
  }
  for (const u of rows) {
    console.log(`#${u.id}  ${u.role.padEnd(15)}  ${u.email}  ${u.phone}  auth_linked=${u.auth_linked ? 'yes' : 'no'}  ${u.name}`);
  }
}

async function main() {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      role: { type: 'string' },
      name: { type: 'string' },
      email: { type: 'string' },
      phone: { type: 'string' },
      password: { type: 'string' },
      'new-email': { type: 'string' },
      help: { type: 'boolean', short: 'h' }
    }
  });
  const command = String(positionals[0] || '').toLowerCase();
  if (!command || values.help) {
    printHelp();
    if (!command) process.exitCode = 1;
    return;
  }

  await initPgDatabase();

  if (command === 'create') await createUser(values);
  else if (command === 'update') await updateUser(values);
  else if (command === 'list') await listUsers();
  else fail(`Unknown command "${command}". Use create, update, or list.`);
}

try {
  await main();
} catch (err) {
  if (err instanceof AuthError) fail(err.message);
  fail(err.message || String(err));
}
process.exit();
