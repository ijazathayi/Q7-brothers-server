# Q7 Brothers — Backend API Server

Node.js REST API, SSE real-time change broadcaster, and **Supabase PostgreSQL** database layer for the Q7 Brothers decoupled 3-tier e-commerce platform.

## Environment Variables
Copy `.env.example` to `.env` (never commit `.env`):
- `PORT` — default `4000`
- `DB_MODE` — `supabase`
- `DATABASE_URL` — Supabase PostgreSQL connection string URI
- `SUPABASE_URL` — Supabase project URL
- `SUPABASE_PUBLISHABLE_KEY` — Supabase publishable key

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
