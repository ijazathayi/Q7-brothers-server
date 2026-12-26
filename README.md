# Q7 Brothers — Backend API Server

Node.js REST API, SSE real-time change broadcaster, and **Supabase PostgreSQL** database layer for the Q7 Brothers decoupled 3-tier e-commerce platform.

## Environment Variables
Copy `.env.example` to `.env` (never commit `.env`):
- `PORT` — default `4000`
- `DB_MODE` — `supabase`
- `DATABASE_URL` — Supabase PostgreSQL connection string URI
- `SUPABASE_URL` — Supabase project URL
- `SUPABASE_PUBLISHABLE_KEY` — Supabase publishable key (`sb_publishable_...`). Required for email login.
- `SUPABASE_SERVICE_ROLE_KEY` — Server-only secret key (`sb_secret_...`). Needed to create admin/developer accounts with the user command and to change email or password.

## Authentication
Login uses Supabase Auth with email and password. Enable it in Supabase Dashboard -> Authentication -> Sign In / Providers -> Email.
The mobile number is stored on the user profile as a unique ID (`+<country><number>`). It is not verified by SMS, and no SMS provider is needed.
If `SUPABASE_SERVICE_ROLE_KEY` is not set, turn off "Confirm email" in the Email provider settings. Otherwise new users must confirm their email before they can sign in.
The app does not ship with fixed users. Create each account with the user command.

## Users
Run these commands from `backend/`. Passwords stay in Supabase Auth. The mobile number is a unique ID in `public.users`.

```bash
# 1. Create the admin user
npm run user:create -- --role admin --name "Store Admin" --email admin@yourdomain.com --phone +919876543210 --password "your-password"

# 2. Create the developer user (same back-office access as admin)
npm run user:create -- --role developer --name "Developer" --email dev@yourdomain.com --phone +919000000001 --password "your-password"

# 3. Update a user later (name, mobile, role, email, password)
npm run user:update -- --email dev@yourdomain.com --name "New Name" --phone +919000000002
npm run user:update -- --email dev@yourdomain.com --new-email new@yourdomain.com --password "new-password"

# Give a user both staff roles
npm run user:update -- --email dev@yourdomain.com --role admin,developer

# List users
npm run user:list
```
Roles: `customer`, `admin`, `developer`. A staff user can have both roles with `--role admin,developer`. `admin` and `developer` have the same Back Office access.

## Run Locally
```bash
npm install
npm start
```

## Deploy on Render (Free)
- Build Command: `npm install`
- Start Command: `node src/server-pg.js`
- Health Check Path: `/api/health`
- Add `DATABASE_URL` and `DB_MODE=supabase` in Render Environment Variables.
