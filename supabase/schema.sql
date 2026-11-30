-- ============================================================================
-- SK CARGO — PRODUCTION SUPABASE SCHEMA, INDEXES, RLS & PRIVATE STORAGE
-- Designed for Supabase Free Tier (500 MB DB, 1 GB Storage, 5 GB Egress)
-- Run this entire script ONCE in: Supabase Dashboard -> SQL Editor -> New Query
-- ============================================================================

-- 1. TABLES (Compact column types, zero blobs in Postgres)
-- ----------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS public.staff_users (
  id uuid PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  email text NOT NULL UNIQUE,
  username text NOT NULL UNIQUE,
  name text NOT NULL,
  role text NOT NULL DEFAULT 'staff' CHECK (role IN ('staff', 'admin')),
  is_owner boolean NOT NULL DEFAULT false,
  is_active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.customers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  code text NOT NULL UNIQUE,
  name text NOT NULL,
  phone text,
  alt_name text,
  address text,
  notes text,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.customer_sub_names (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id uuid NOT NULL REFERENCES public.customers(id) ON DELETE CASCADE,
  name text NOT NULL
);

CREATE TABLE IF NOT EXISTS public.parcels (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  parcel_code text NOT NULL UNIQUE,
  customer_id uuid NOT NULL REFERENCES public.customers(id) ON DELETE RESTRICT,
  received_at timestamptz NOT NULL DEFAULT now(),
  total_qty integer NOT NULL DEFAULT 0 CHECK (total_qty >= 0),
  total_weight_kg numeric(10, 2) NOT NULL DEFAULT 0 CHECK (total_weight_kg >= 0),
  status text NOT NULL DEFAULT 'stored' CHECK (
    status IN ('stored', 'packed', 'in_transit', 'delivered', 'to_be_returned', 'returned')
  ),
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.parcel_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  parcel_id uuid NOT NULL REFERENCES public.parcels(id) ON DELETE CASCADE,
  item_index smallint NOT NULL DEFAULT 1,
  item_name text DEFAULT '',
  sub_name_id uuid REFERENCES public.customer_sub_names(id) ON DELETE SET NULL,
  name_on_parcel text NOT NULL,
  qty integer NOT NULL DEFAULT 1 CHECK (qty > 0),
  weight_per_piece_kg numeric(10, 2) NOT NULL DEFAULT 0 CHECK (weight_per_piece_kg >= 0),
  weight_kg numeric(10, 2) NOT NULL DEFAULT 0 CHECK (weight_kg >= 0),
  length_cm numeric(8, 2) NOT NULL DEFAULT 0,
  width_cm numeric(8, 2) NOT NULL DEFAULT 0,
  height_cm numeric(8, 2) NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.parcel_photos (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  parcel_id uuid NOT NULL REFERENCES public.parcels(id) ON DELETE CASCADE,
  parcel_item_id uuid REFERENCES public.parcel_items(id) ON DELETE CASCADE,
  storage_path text NOT NULL,
  thumbnail_path text,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.couriers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  courier_code text NOT NULL UNIQUE,
  truck_no text NOT NULL,
  dispatch_date text NOT NULL DEFAULT '',
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'in_transit', 'delivered')),
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.boxes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  box_code text NOT NULL UNIQUE,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'in_transit', 'delivered')),
  courier_id uuid REFERENCES public.couriers(id) ON DELETE SET NULL,
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.box_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  box_id uuid NOT NULL REFERENCES public.boxes(id) ON DELETE CASCADE,
  parcel_id uuid NOT NULL REFERENCES public.parcels(id) ON DELETE CASCADE,
  parcel_item_id uuid NOT NULL REFERENCES public.parcel_items(id) ON DELETE CASCADE,
  qty integer NOT NULL CHECK (qty > 0),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.box_photos (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  box_id uuid NOT NULL REFERENCES public.boxes(id) ON DELETE CASCADE,
  storage_path text NOT NULL,
  thumbnail_path text,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.courier_loose_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  courier_id uuid NOT NULL REFERENCES public.couriers(id) ON DELETE CASCADE,
  parcel_id uuid NOT NULL REFERENCES public.parcels(id) ON DELETE CASCADE,
  parcel_item_id uuid NOT NULL REFERENCES public.parcel_items(id) ON DELETE CASCADE,
  qty integer NOT NULL CHECK (qty > 0),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.courier_photos (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  courier_id uuid NOT NULL REFERENCES public.couriers(id) ON DELETE CASCADE,
  storage_path text NOT NULL,
  thumbnail_path text,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.status_history (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  entity_type text NOT NULL CHECK (entity_type IN ('parcel', 'box', 'courier', 'customer')),
  entity_id uuid NOT NULL,
  from_status text,
  to_status text NOT NULL,
  note text,
  changed_by uuid NOT NULL,
  changed_at timestamptz NOT NULL DEFAULT now()
);

-- 2. INDEXES (Only on filtered/sorted/joined columns)
-- ----------------------------------------------------------------------------

CREATE INDEX IF NOT EXISTS idx_customer_sub_names_customer_id ON public.customer_sub_names(customer_id);
CREATE INDEX IF NOT EXISTS idx_parcels_customer_id ON public.parcels(customer_id);
CREATE INDEX IF NOT EXISTS idx_parcels_status ON public.parcels(status);
CREATE INDEX IF NOT EXISTS idx_parcels_received_at ON public.parcels(received_at DESC);
CREATE INDEX IF NOT EXISTS idx_parcels_created_at ON public.parcels(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_parcel_items_parcel_id ON public.parcel_items(parcel_id);
CREATE INDEX IF NOT EXISTS idx_parcel_photos_parcel_id ON public.parcel_photos(parcel_id);
CREATE INDEX IF NOT EXISTS idx_parcel_photos_item_id ON public.parcel_photos(parcel_item_id);
CREATE INDEX IF NOT EXISTS idx_boxes_courier_id ON public.boxes(courier_id);
CREATE INDEX IF NOT EXISTS idx_boxes_created_at ON public.boxes(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_box_items_box_id ON public.box_items(box_id);
CREATE INDEX IF NOT EXISTS idx_box_items_parcel_id ON public.box_items(parcel_id);
CREATE INDEX IF NOT EXISTS idx_box_photos_box_id ON public.box_photos(box_id);
CREATE INDEX IF NOT EXISTS idx_couriers_status ON public.couriers(status);
CREATE INDEX IF NOT EXISTS idx_couriers_dispatch_date ON public.couriers(dispatch_date DESC);
CREATE INDEX IF NOT EXISTS idx_couriers_created_at ON public.couriers(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_courier_loose_items_courier_id ON public.courier_loose_items(courier_id);
CREATE INDEX IF NOT EXISTS idx_courier_loose_items_parcel_id ON public.courier_loose_items(parcel_id);
CREATE INDEX IF NOT EXISTS idx_courier_photos_courier_id ON public.courier_photos(courier_id);
CREATE INDEX IF NOT EXISTS idx_status_history_entity ON public.status_history(entity_type, entity_id);
CREATE INDEX IF NOT EXISTS idx_status_history_changed_at ON public.status_history(changed_at DESC);

-- 3. SECURITY-DEFINER HELPER FUNCTIONS (Fast, recursion-free RLS checks)
-- ----------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.is_active_staff()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.staff_users
    WHERE id = auth.uid()
      AND is_active = true
  );
$$;

CREATE OR REPLACE FUNCTION public.is_active_admin()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.staff_users
    WHERE id = auth.uid()
      AND is_active = true
      AND role = 'admin'
  );
$$;

CREATE OR REPLACE FUNCTION public.is_system_owner()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.staff_users
    WHERE id = auth.uid()
      AND is_active = true
      AND (is_owner = true OR lower(email) = 'yethiha@skcargo.com')
  );
$$;

-- 4. ENABLE ROW LEVEL SECURITY ON EVERY TABLE
-- ----------------------------------------------------------------------------

ALTER TABLE public.staff_users ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.customers ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.customer_sub_names ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.parcels ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.parcel_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.parcel_photos ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.couriers ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.boxes ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.box_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.box_photos ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.courier_loose_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.courier_photos ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.status_history ENABLE ROW LEVEL SECURITY;

-- 5. RLS POLICIES — STAFF USERS (Owner hidden from non-owner admins & immune)
-- ----------------------------------------------------------------------------

DROP POLICY IF EXISTS "staff_users_select_policy" ON public.staff_users;
CREATE POLICY "staff_users_select_policy"
ON public.staff_users FOR SELECT
TO authenticated
USING (
  id = auth.uid()
  OR public.is_system_owner()
  OR (
    public.is_active_admin()
    AND is_owner = false
    AND lower(email) <> 'yethiha@skcargo.com'
  )
);

DROP POLICY IF EXISTS "staff_users_update_policy" ON public.staff_users;
CREATE POLICY "staff_users_update_policy"
ON public.staff_users FOR UPDATE
TO authenticated
USING (
  (public.is_system_owner())
  OR (
    public.is_active_admin()
    AND is_owner = false
    AND lower(email) <> 'yethiha@skcargo.com'
    AND (role = 'staff' OR id = auth.uid())
  )
)
WITH CHECK (
  -- System Owner can never be demoted or deactivated even by themselves
  NOT (
    (is_owner = true OR lower(email) = 'yethiha@skcargo.com')
    AND (role <> 'admin' OR is_active = false)
  )
);

-- 6. RLS POLICIES — OPERATIONAL TABLES (Active staff & admin only; anon = 0 access)
-- ----------------------------------------------------------------------------

DO $$
DECLARE
  tbl text;
BEGIN
  FOREACH tbl IN ARRAY ARRAY[
    'customers',
    'customer_sub_names',
    'parcels',
    'parcel_items',
    'parcel_photos',
    'couriers',
    'boxes',
    'box_items',
    'box_photos',
    'courier_loose_items',
    'courier_photos',
    'status_history'
  ]
  LOOP
    EXECUTE format('DROP POLICY IF EXISTS "active_staff_all_%I" ON public.%I;', tbl, tbl);
    EXECUTE format(
      'CREATE POLICY "active_staff_all_%I" ON public.%I FOR ALL TO authenticated USING (public.is_active_staff()) WITH CHECK (public.is_active_staff());',
      tbl,
      tbl
    );
  END LOOP;
END $$;

-- 7. PRIVATE STORAGE BUCKET & STORAGE RLS (No public access, no public listing)
-- ----------------------------------------------------------------------------

INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES (
  'parcel-photos',
  'parcel-photos',
  false,
  5242880,
  ARRAY['image/webp', 'image/jpeg', 'image/png']
)
ON CONFLICT (id) DO UPDATE
SET
  public = false,
  file_size_limit = 5242880,
  allowed_mime_types = ARRAY['image/webp', 'image/jpeg', 'image/png'];

DROP POLICY IF EXISTS "sk_cargo_storage_select" ON storage.objects;
CREATE POLICY "sk_cargo_storage_select"
ON storage.objects FOR SELECT
TO authenticated
USING (
  bucket_id = 'parcel-photos'
  AND public.is_active_staff()
);

DROP POLICY IF EXISTS "sk_cargo_storage_insert" ON storage.objects;
CREATE POLICY "sk_cargo_storage_insert"
ON storage.objects FOR INSERT
TO authenticated
WITH CHECK (
  bucket_id = 'parcel-photos'
  AND public.is_active_staff()
);

DROP POLICY IF EXISTS "sk_cargo_storage_update" ON storage.objects;
CREATE POLICY "sk_cargo_storage_update"
ON storage.objects FOR UPDATE
TO authenticated
USING (
  bucket_id = 'parcel-photos'
  AND public.is_active_staff()
);

DROP POLICY IF EXISTS "sk_cargo_storage_delete" ON storage.objects;
CREATE POLICY "sk_cargo_storage_delete"
ON storage.objects FOR DELETE
TO authenticated
USING (
  bucket_id = 'parcel-photos'
  AND public.is_active_staff()
);

-- 8. LINK ROOT SYSTEM OWNER ACCOUNT (yethiha@skcargo.com)
-- Run AFTER creating yethiha@skcargo.com in Authentication -> Users.
-- Safe to re-run anytime.
-- ----------------------------------------------------------------------------

INSERT INTO public.staff_users (id, email, username, name, role, is_owner, is_active)
SELECT
  u.id,
  lower(u.email),
  split_part(lower(u.email), '@', 1),
  'Ye Thiha',
  'admin',
  true,
  true
FROM auth.users u
WHERE lower(u.email) = 'yethiha@skcargo.com'
ON CONFLICT (id) DO UPDATE
SET
  email = EXCLUDED.email,
  role = 'admin',
  is_owner = true,
  is_active = true;
