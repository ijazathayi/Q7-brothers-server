-- Q7 Brothers — Lock down direct Supabase PostgREST access with Row Level Security (RLS)
-- Safe to run in Supabase Dashboard -> SQL Editor -> New Query (idempotent).
--
-- Why this is safe for your app:
-- Your backend (backend/src/server-pg.js) connects directly using DATABASE_URL as the
-- Postgres owner role, which bypasses RLS. Turning RLS on with NO public policies blocks
-- direct reads/writes through Supabase's public Data API (anon / authenticated roles)
-- while keeping your storefront, backoffice, and backend API working normally.

DO $$
DECLARE
  tbl TEXT;
  tables TEXT[] := ARRAY[
    'users',
    'categories',
    'products',
    'reviews',
    'coupons',
    'orders',
    'order_items',
    'banners',
    'storefront_settings',
    'subscribers',
    'audit_logs',
    'custom_designs',
    'customer_carts',
    'customer_wishlists',
    'customer_addresses',
    'sessions'
  ];
BEGIN
  FOREACH tbl IN ARRAY tables LOOP
    IF to_regclass(format('public.%I', tbl)) IS NOT NULL THEN
      EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', tbl);
    END IF;
  END LOOP;
END $$;

-- Verify RLS status for every table in public schema
SELECT
  tablename,
  rowsecurity AS rls_enabled
FROM pg_tables
WHERE schemaname = 'public'
ORDER BY tablename;
