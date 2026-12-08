-- ============================================================================
-- SK CARGO — MIGRATION 006: COURIER 'in_ygn' STATUS (ADMIN-ONLY) & VOUCHER STAFF SIGN
-- ============================================================================
-- CHANGE SQL (Idempotent):
--   1. Extends `couriers.status` and `boxes.status` CHECK constraints to allow
--      `'in_ygn'` ("In YGN") alongside `'draft'`/`'active'`, `'in_transit'`,
--      and `'delivered'`.
--   2. Enforces strict Admin-only role check in `rpc_transition_courier_status`:
--      - `draft` (Loading) <-> `in_transit` (In Transit): Staff & Admin
--      - Any transition TO or FROM `in_ygn` (In YGN) or `delivered` (Delivered):
--        Administrator ONLY (`public.is_active_admin()`).
--   3. Updates `rpc_delete_courier` to strictly reject non-draft couriers
--      (including `'in_ygn'`).
--   4. Updates `_recompute_parcel_statuses`, `rpc_parcels_page`,
--      `rpc_couriers_page`, and `rpc_admin_kpis` so `'in_ygn'` cargo is
--      counted as dispatched/in-transit (never regressed to `packed`) and
--      `rpc_couriers_page` returns the `in_ygn` tab count and search aliases.
--   5. Adds `rpc_get_staff_display_name(uuid)` (active-staff-only, returns
--      ONLY display name — never email/role/is_owner) so parcel received
--      vouchers can display the creator staff member's signature cleanly.
-- ============================================================================

BEGIN;

-- ----------------------------------------------------------------------------
-- 1. EXTEND CHECK CONSTRAINTS ON `couriers.status` AND `boxes.status`
-- ----------------------------------------------------------------------------
DO $$
DECLARE
  v_con record;
BEGIN
  -- Drop any existing status CHECK constraint on public.couriers
  FOR v_con IN
    SELECT c.conname
    FROM pg_constraint c
    JOIN pg_class t ON t.oid = c.conrelid
    JOIN pg_namespace n ON n.oid = t.relnamespace
    WHERE n.nspname = 'public'
      AND t.relname = 'couriers'
      AND c.contype = 'c'
      AND pg_get_constraintdef(c.oid) ILIKE '%status%'
  LOOP
    EXECUTE format('ALTER TABLE public.couriers DROP CONSTRAINT %I', v_con.conname);
  END LOOP;

  ALTER TABLE public.couriers
    ADD CONSTRAINT couriers_status_check
    CHECK (status IN ('draft', 'in_transit', 'in_ygn', 'delivered'));

  -- Drop any existing status CHECK constraint on public.boxes
  FOR v_con IN
    SELECT c.conname
    FROM pg_constraint c
    JOIN pg_class t ON t.oid = c.conrelid
    JOIN pg_namespace n ON n.oid = t.relnamespace
    WHERE n.nspname = 'public'
      AND t.relname = 'boxes'
      AND c.contype = 'c'
      AND pg_get_constraintdef(c.oid) ILIKE '%status%'
  LOOP
    EXECUTE format('ALTER TABLE public.boxes DROP CONSTRAINT %I', v_con.conname);
  END LOOP;

  ALTER TABLE public.boxes
    ADD CONSTRAINT boxes_status_check
    CHECK (status IN ('active', 'in_transit', 'in_ygn', 'delivered'));
END;
$$;

-- ----------------------------------------------------------------------------
-- 2. INTERNAL PARCEL STATUS RECOMPUTATION (TREAT `in_ygn` AS DISPATCHED)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public._recompute_parcel_statuses(
  p_parcel_ids uuid[],
  p_note text
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_actor uuid := auth.uid();
  v_rec record;
  v_next_status text;
BEGIN
  IF p_parcel_ids IS NULL OR array_length(p_parcel_ids, 1) IS NULL THEN
    RETURN;
  END IF;

  PERFORM set_config('sk_cargo.trusted_rpc', '1', true);

  FOR v_rec IN
    SELECT
      p.id,
      p.status AS old_status,
      p.total_qty,
      COALESCE(bi_agg.packed_qty, 0) + COALESCE(li_agg.packed_qty, 0) AS packed_qty,
      COALESCE(bi_agg.in_transit_qty, 0) + COALESCE(li_agg.in_transit_qty, 0) AS in_transit_qty,
      COALESCE(bi_agg.delivered_qty, 0) + COALESCE(li_agg.delivered_qty, 0) AS delivered_qty
    FROM public.parcels p
    LEFT JOIN LATERAL (
      SELECT
        SUM(CASE WHEN COALESCE(c.status, b.status) = 'delivered' THEN bi.qty ELSE 0 END) AS delivered_qty,
        SUM(CASE WHEN COALESCE(c.status, b.status) IN ('in_transit', 'in_ygn') THEN bi.qty ELSE 0 END) AS in_transit_qty,
        SUM(CASE WHEN COALESCE(c.status, b.status) NOT IN ('in_transit', 'in_ygn', 'delivered') THEN bi.qty ELSE 0 END) AS packed_qty
      FROM public.box_items bi
      JOIN public.boxes b ON b.id = bi.box_id
      LEFT JOIN public.couriers c ON c.id = b.courier_id
      WHERE bi.parcel_id = p.id
    ) bi_agg ON true
    LEFT JOIN LATERAL (
      SELECT
        SUM(CASE WHEN c.status = 'delivered' THEN li.qty ELSE 0 END) AS delivered_qty,
        SUM(CASE WHEN c.status IN ('in_transit', 'in_ygn') THEN li.qty ELSE 0 END) AS in_transit_qty,
        SUM(CASE WHEN c.status NOT IN ('in_transit', 'in_ygn', 'delivered') THEN li.qty ELSE 0 END) AS packed_qty
      FROM public.courier_loose_items li
      JOIN public.couriers c ON c.id = li.courier_id
      WHERE li.parcel_id = p.id
    ) li_agg ON true
    WHERE p.id = ANY(p_parcel_ids)
      AND p.status NOT IN ('to_be_returned', 'returned')
  LOOP
    IF v_rec.delivered_qty >= v_rec.total_qty AND v_rec.total_qty > 0 THEN
      v_next_status := 'delivered';
    ELSIF v_rec.in_transit_qty > 0 THEN
      v_next_status := 'in_transit';
    ELSIF v_rec.packed_qty > 0 THEN
      v_next_status := 'packed';
    ELSE
      v_next_status := 'stored';
    END IF;

    IF v_next_status IS DISTINCT FROM v_rec.old_status THEN
      UPDATE public.parcels
      SET status = v_next_status
      WHERE id = v_rec.id;

      INSERT INTO public.status_history (
        id, entity_type, entity_id, from_status, to_status, note, changed_by, changed_at
      ) VALUES (
        gen_random_uuid(), 'parcel', v_rec.id, v_rec.old_status, v_next_status, p_note, v_actor, now()
      );
    END IF;
  END LOOP;
END;
$$;

REVOKE ALL ON FUNCTION public._recompute_parcel_statuses(uuid[], text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public._recompute_parcel_statuses(uuid[], text) FROM authenticated, anon;

-- ----------------------------------------------------------------------------
-- 3. TRANSITION COURIER STATUS:
--    draft <-> in_transit (Staff & Admin)
--    ANY transition to or from in_ygn / delivered (Admin ONLY!)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.rpc_transition_courier_status(
  p_courier_id uuid,
  p_to_status text,
  p_note text DEFAULT NULL,
  p_dispatch_date text DEFAULT NULL
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_courier record;
  v_actor uuid := auth.uid();
  v_next_box_status text;
  v_dispatch_date text;
  v_parcel_ids uuid[];
BEGIN
  IF NOT public.is_active_staff() THEN
    RAISE EXCEPTION 'Permission denied: Active staff account required.';
  END IF;

  IF p_to_status NOT IN ('draft', 'in_transit', 'in_ygn', 'delivered') THEN
    RAISE EXCEPTION 'Invalid courier status: %', p_to_status;
  END IF;

  PERFORM set_config('sk_cargo.trusted_rpc', '1', true);

  SELECT id, courier_code, truck_no, dispatch_date, status INTO v_courier
  FROM public.couriers WHERE id = p_courier_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Courier not found.'; END IF;

  -- Admin-only enforcement in DB for In YGN & Delivered (and reverting from either)
  IF p_to_status IN ('in_ygn', 'delivered') OR v_courier.status IN ('in_ygn', 'delivered') THEN
    IF NOT public.is_active_admin() THEN
      RAISE EXCEPTION 'Permission denied: Only an Administrator can update In YGN or Delivered courier status.';
    END IF;
  END IF;

  v_dispatch_date := v_courier.dispatch_date;
  IF p_to_status = 'in_transit' THEN
    IF p_dispatch_date IS NOT NULL AND trim(p_dispatch_date) <> '' THEN
      v_dispatch_date := trim(p_dispatch_date);
    ELSIF v_dispatch_date IS NULL OR trim(v_dispatch_date) = '' THEN
      v_dispatch_date := to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD');
    END IF;
  END IF;

  v_next_box_status := CASE
    WHEN p_to_status = 'in_transit' THEN 'in_transit'
    WHEN p_to_status = 'in_ygn' THEN 'in_ygn'
    WHEN p_to_status = 'delivered' THEN 'delivered'
    ELSE 'active'
  END;

  UPDATE public.couriers
  SET status = p_to_status, dispatch_date = v_dispatch_date
  WHERE id = p_courier_id;

  UPDATE public.boxes
  SET status = v_next_box_status
  WHERE courier_id = p_courier_id;

  INSERT INTO public.status_history (
    id, entity_type, entity_id, from_status, to_status, note, changed_by, changed_at
  ) VALUES (
    gen_random_uuid(),
    'courier',
    p_courier_id,
    v_courier.status,
    p_to_status,
    COALESCE(p_note, format('Truck %s -> %s', v_courier.truck_no, p_to_status)),
    v_actor,
    now()
  );

  SELECT ARRAY(
    SELECT DISTINCT pid FROM (
      SELECT bi.parcel_id AS pid
      FROM public.box_items bi
      JOIN public.boxes b ON b.id = bi.box_id
      WHERE b.courier_id = p_courier_id
      UNION
      SELECT li.parcel_id AS pid
      FROM public.courier_loose_items li
      WHERE li.courier_id = p_courier_id
    ) sub
  ) INTO v_parcel_ids;

  PERFORM public._recompute_parcel_statuses(
    v_parcel_ids,
    format('Truck %s (%s) -> %s', v_courier.truck_no, v_courier.courier_code, p_to_status)
  );
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_transition_courier_status(uuid, text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.rpc_transition_courier_status(uuid, text, text, text) TO authenticated;

-- ----------------------------------------------------------------------------
-- 4. DELETE COURIER RPC (BLOCK ANY NON-DRAFT COURIER INCLUDING `in_ygn`)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.rpc_delete_courier(p_courier_id uuid)
RETURNS text[]
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_actor uuid := auth.uid();
  v_courier record;
  v_affected_parcels uuid[];
  v_photo_paths text[];
BEGIN
  IF NOT public.is_active_staff() THEN
    RAISE EXCEPTION 'Permission denied: active staff account required.';
  END IF;

  SELECT id, courier_code, truck_no, status INTO v_courier
  FROM public.couriers
  WHERE id = p_courier_id
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Courier not found.';
  END IF;
  IF v_courier.status <> 'draft' THEN
    RAISE EXCEPTION 'Cannot delete courier truck while in % status. Only Loading trucks can be deleted.', v_courier.status;
  END IF;

  SELECT ARRAY(
    SELECT DISTINCT pid FROM (
      SELECT bi.parcel_id AS pid
      FROM public.box_items bi
      INNER JOIN public.boxes b ON b.id = bi.box_id
      WHERE b.courier_id = p_courier_id
      UNION
      SELECT li.parcel_id AS pid
      FROM public.courier_loose_items li
      WHERE li.courier_id = p_courier_id
    ) s
  ) INTO v_affected_parcels;

  SELECT ARRAY(
    SELECT p FROM (
      SELECT storage_path AS p FROM public.courier_photos WHERE courier_id = p_courier_id
      UNION
      SELECT thumbnail_path AS p FROM public.courier_photos WHERE courier_id = p_courier_id AND thumbnail_path IS NOT NULL
    ) t WHERE p IS NOT NULL AND btrim(p) <> ''
  ) INTO v_photo_paths;

  PERFORM set_config('sk_cargo.trusted_rpc', '1', true);

  UPDATE public.boxes SET courier_id = NULL, status = 'active' WHERE courier_id = p_courier_id;
  DELETE FROM public.courier_loose_items WHERE courier_id = p_courier_id;
  DELETE FROM public.couriers WHERE id = p_courier_id;

  IF v_affected_parcels IS NOT NULL AND array_length(v_affected_parcels, 1) > 0 THEN
    PERFORM public._recompute_parcel_statuses(v_affected_parcels, format('Deleted truck %s', v_courier.truck_no));
  END IF;

  INSERT INTO public.status_history (id, entity_type, entity_id, from_status, to_status, note, changed_by, changed_at)
  VALUES (
    gen_random_uuid(),
    'courier',
    p_courier_id,
    v_courier.status,
    'deleted',
    format('Deleted truck run %s (%s)', v_courier.truck_no, v_courier.courier_code),
    v_actor,
    now()
  );

  RETURN COALESCE(v_photo_paths, ARRAY[]::text[]);
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_delete_courier(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.rpc_delete_courier(uuid) TO authenticated;

-- ----------------------------------------------------------------------------
-- 5. PAGINATED COURIERS RPC (ADD `in_ygn` TAB COUNT & SEARCH ALIASES)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.rpc_couriers_page(
  p_date text DEFAULT 'all',
  p_status text DEFAULT NULL,
  p_search text DEFAULT NULL,
  p_limit integer DEFAULT 15,
  p_offset integer DEFAULT 0,
  p_tz_offset_minutes integer DEFAULT 0
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
  v_limit integer := GREATEST(1, LEAST(COALESCE(p_limit, 15), 500));
  v_offset integer := GREATEST(0, COALESCE(p_offset, 0));
  v_q text := lower(btrim(COALESCE(p_search, '')));
  v_date text := NULLIF(btrim(COALESCE(p_date, 'all')), '');
  v_status text := NULLIF(btrim(COALESCE(p_status, '')), '');
  v_tz integer := COALESCE(p_tz_offset_minutes, 0);
  v_result jsonb;
BEGIN
  WITH searched AS (
    SELECT c.id, c.status, c.created_at
    FROM public.couriers c
    WHERE (
      v_q <> ''
      OR v_date IS NULL
      OR v_date = 'all'
      OR COALESCE(
          NULLIF(LEFT(COALESCE(c.dispatch_date::text, ''), 10), ''),
          to_char((c.created_at::timestamptz AT TIME ZONE 'UTC') - make_interval(mins => v_tz), 'YYYY-MM-DD')
        ) = v_date
    )
    AND (
      v_q = ''
      OR strpos(lower(COALESCE(c.courier_code, '')), v_q) > 0
      OR strpos(lower(COALESCE(c.truck_no, '')), v_q) > 0
      OR strpos(lower(COALESCE(c.status, '')), v_q) > 0
      OR (c.status = 'draft' AND v_q IN ('loading', 'load', 'draft'))
      OR (c.status = 'in_transit' AND v_q IN ('transit', 'in transit', 'in_transit', 'on the road'))
      OR (c.status = 'in_ygn' AND v_q IN ('ygn', 'in ygn', 'in_ygn', 'yangon'))
      OR (c.status = 'delivered' AND v_q IN ('delivered', 'deliver'))
      OR EXISTS (
        SELECT 1
        FROM public.boxes b
        WHERE b.courier_id = c.id
          AND (
            strpos(lower(COALESCE(b.box_code, '')), v_q) > 0
            OR EXISTS (
              SELECT 1
              FROM public.box_items bi
              INNER JOIN public.parcels p ON p.id = bi.parcel_id
              LEFT JOIN public.customers cust ON cust.id = p.customer_id
              LEFT JOIN public.parcel_items pi ON pi.id = bi.parcel_item_id
              WHERE bi.box_id = b.id
                AND (
                  strpos(lower(COALESCE(p.parcel_code, '')), v_q) > 0
                  OR strpos(lower(COALESCE(cust.name, '')), v_q) > 0
                  OR strpos(lower(COALESCE(cust.code, '')), v_q) > 0
                  OR strpos(lower(COALESCE(pi.item_name, '')), v_q) > 0
                  OR strpos(lower(COALESCE(pi.name_on_parcel, '')), v_q) > 0
                )
            )
          )
      )
      OR EXISTS (
        SELECT 1
        FROM public.courier_loose_items li
        INNER JOIN public.parcels p ON p.id = li.parcel_id
        LEFT JOIN public.customers cust ON cust.id = p.customer_id
        LEFT JOIN public.parcel_items pi ON pi.id = li.parcel_item_id
        WHERE li.courier_id = c.id
          AND (
            strpos(lower(COALESCE(p.parcel_code, '')), v_q) > 0
            OR strpos(lower(COALESCE(cust.name, '')), v_q) > 0
            OR strpos(lower(COALESCE(cust.code, '')), v_q) > 0
            OR strpos(lower(COALESCE(pi.item_name, '')), v_q) > 0
            OR strpos(lower(COALESCE(pi.name_on_parcel, '')), v_q) > 0
          )
      )
    )
  ),
  counts_cte AS (
    SELECT
      COUNT(*)::int AS c_all,
      COUNT(*) FILTER (WHERE status = 'draft')::int AS c_draft,
      COUNT(*) FILTER (WHERE status = 'in_transit')::int AS c_in_transit,
      COUNT(*) FILTER (WHERE status = 'in_ygn')::int AS c_in_ygn,
      COUNT(*) FILTER (WHERE status = 'delivered')::int AS c_delivered
    FROM searched
  ),
  filtered AS (
    SELECT id, created_at
    FROM searched
    WHERE v_status IS NULL OR status = v_status
  ),
  paged AS (
    SELECT
      id,
      row_number() OVER (ORDER BY created_at::timestamptz DESC NULLS LAST, id DESC) AS ord
    FROM filtered
    ORDER BY created_at::timestamptz DESC NULLS LAST, id DESC
    LIMIT v_limit OFFSET v_offset
  )
  SELECT jsonb_build_object(
    'ids', COALESCE((SELECT jsonb_agg(id ORDER BY ord) FROM paged), '[]'::jsonb),
    'total', (SELECT COUNT(*)::int FROM filtered),
    'counts', jsonb_build_object(
      'all', (SELECT c_all FROM counts_cte),
      'draft', (SELECT c_draft FROM counts_cte),
      'in_transit', (SELECT c_in_transit FROM counts_cte),
      'in_ygn', (SELECT c_in_ygn FROM counts_cte),
      'delivered', (SELECT c_delivered FROM counts_cte)
    )
  ) INTO v_result;

  RETURN v_result;
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_couriers_page(text, text, text, integer, integer, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.rpc_couriers_page(text, text, text, integer, integer, integer) TO authenticated;

-- ----------------------------------------------------------------------------
-- 6. PAGINATED PARCELS RPC (COUNT `in_ygn` AS DISPATCHED / IN-TRANSIT)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.rpc_parcels_page(
  p_date text DEFAULT 'all',
  p_status text DEFAULT NULL,
  p_search text DEFAULT NULL,
  p_customer_id uuid DEFAULT NULL,
  p_limit integer DEFAULT 15,
  p_offset integer DEFAULT 0,
  p_tz_offset_minutes integer DEFAULT 0
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
  v_limit integer := GREATEST(1, LEAST(COALESCE(p_limit, 15), 500));
  v_offset integer := GREATEST(0, COALESCE(p_offset, 0));
  v_q text := lower(btrim(COALESCE(p_search, '')));
  v_date text := NULLIF(btrim(COALESCE(p_date, 'all')), '');
  v_status text := NULLIF(btrim(COALESCE(p_status, '')), '');
  v_tz integer := COALESCE(p_tz_offset_minutes, 0);
  v_result jsonb;
BEGIN
  WITH base_parcels AS (
    SELECT
      p.id,
      p.parcel_code,
      p.customer_id,
      p.received_at,
      p.created_at,
      p.status AS raw_status,
      COALESCE(p.total_qty, 0)::numeric AS raw_total_qty,
      COALESCE(p.total_weight_kg, 0)::numeric AS raw_total_weight_kg,
      c.name AS cust_name,
      c.code AS cust_code,
      c.phone AS cust_phone
    FROM public.parcels p
    LEFT JOIN public.customers c ON c.id = p.customer_id
    WHERE (p_customer_id IS NULL OR p.customer_id = p_customer_id)
      AND (
        v_q <> ''
        OR v_date IS NULL
        OR v_date = 'all'
        OR to_char((p.received_at::timestamptz AT TIME ZONE 'UTC') - make_interval(mins => v_tz), 'YYYY-MM-DD') = v_date
      )
  ),
  box_alloc AS (
    SELECT
      bi.parcel_item_id,
      SUM(CASE
        WHEN c.id IS NOT NULL THEN CASE WHEN c.status NOT IN ('in_transit', 'in_ygn', 'delivered') THEN COALESCE(bi.qty, 0) ELSE 0 END
        WHEN b.status NOT IN ('in_transit', 'in_ygn', 'delivered') THEN COALESCE(bi.qty, 0)
        ELSE 0
      END)::numeric AS packed_qty,
      SUM(CASE
        WHEN c.id IS NOT NULL THEN CASE WHEN c.status IN ('in_transit', 'in_ygn') THEN COALESCE(bi.qty, 0) ELSE 0 END
        WHEN b.status IN ('in_transit', 'in_ygn') THEN COALESCE(bi.qty, 0)
        ELSE 0
      END)::numeric AS in_transit_qty,
      SUM(CASE
        WHEN c.id IS NOT NULL THEN CASE WHEN c.status = 'delivered' THEN COALESCE(bi.qty, 0) ELSE 0 END
        WHEN b.status = 'delivered' THEN COALESCE(bi.qty, 0)
        ELSE 0
      END)::numeric AS delivered_qty
    FROM public.box_items bi
    INNER JOIN base_parcels bp ON bp.id = bi.parcel_id
    INNER JOIN public.boxes b ON b.id = bi.box_id
    LEFT JOIN public.couriers c ON c.id = b.courier_id
    GROUP BY bi.parcel_item_id
  ),
  loose_alloc AS (
    SELECT
      li.parcel_item_id,
      SUM(CASE WHEN c.status NOT IN ('in_transit', 'in_ygn', 'delivered') THEN COALESCE(li.qty, 0) ELSE 0 END)::numeric AS packed_qty,
      SUM(CASE WHEN c.status IN ('in_transit', 'in_ygn') THEN COALESCE(li.qty, 0) ELSE 0 END)::numeric AS in_transit_qty,
      SUM(CASE WHEN c.status = 'delivered' THEN COALESCE(li.qty, 0) ELSE 0 END)::numeric AS delivered_qty
    FROM public.courier_loose_items li
    INNER JOIN base_parcels bp ON bp.id = li.parcel_id
    INNER JOIN public.couriers c ON c.id = li.courier_id
    GROUP BY li.parcel_item_id
  ),
  item_stats AS (
    SELECT
      pi.parcel_id,
      SUM(COALESCE(pi.qty, 0))::numeric AS items_qty,
      SUM(COALESCE(pi.weight_kg, 0))::numeric AS items_weight,
      SUM(
        CASE
          WHEN bp.raw_status IN ('to_be_returned', 'returned') THEN 0
          ELSE GREATEST(
            0,
            COALESCE(pi.qty, 1) - (
              COALESCE(ba.packed_qty, 0) + COALESCE(la.packed_qty, 0)
              + COALESCE(ba.in_transit_qty, 0) + COALESCE(la.in_transit_qty, 0)
              + COALESCE(ba.delivered_qty, 0) + COALESCE(la.delivered_qty, 0)
            )
          )
        END
      )::numeric AS stored_qty,
      SUM(COALESCE(ba.packed_qty, 0) + COALESCE(la.packed_qty, 0))::numeric AS packed_qty,
      SUM(COALESCE(ba.in_transit_qty, 0) + COALESCE(la.in_transit_qty, 0))::numeric AS in_transit_qty,
      SUM(COALESCE(ba.delivered_qty, 0) + COALESCE(la.delivered_qty, 0))::numeric AS delivered_qty,
      bool_or(
        v_q <> '' AND (
          strpos(lower(COALESCE(pi.item_name, '')), v_q) > 0
          OR strpos(lower(COALESCE(pi.name_on_parcel, '')), v_q) > 0
        )
      ) AS item_text_match
    FROM public.parcel_items pi
    INNER JOIN base_parcels bp ON bp.id = pi.parcel_id
    LEFT JOIN box_alloc ba ON ba.parcel_item_id = pi.id
    LEFT JOIN loose_alloc la ON la.parcel_item_id = pi.id
    GROUP BY pi.parcel_id
  ),
  computed AS (
    SELECT
      bp.id,
      bp.parcel_code,
      bp.received_at,
      bp.created_at,
      bp.cust_name,
      bp.cust_code,
      bp.cust_phone,
      COALESCE(NULLIF(bp.raw_total_qty, 0), ist.items_qty, 0)::numeric AS total_qty,
      ROUND(COALESCE(NULLIF(bp.raw_total_weight_kg, 0), ist.items_weight, 0)::numeric, 2) AS total_weight_kg,
      COALESCE(ist.stored_qty, CASE WHEN bp.raw_status = 'stored' THEN bp.raw_total_qty ELSE 0 END) AS stored_qty,
      COALESCE(ist.packed_qty, 0) AS packed_qty,
      COALESCE(ist.in_transit_qty, 0) AS in_transit_qty,
      COALESCE(ist.delivered_qty, 0) AS delivered_qty,
      COALESCE(ist.item_text_match, false) AS item_text_match,
      CASE
        WHEN bp.raw_status IN ('to_be_returned', 'returned') THEN bp.raw_status
        WHEN COALESCE(ist.delivered_qty, 0) = COALESCE(NULLIF(bp.raw_total_qty, 0), ist.items_qty, 0)
             AND COALESCE(NULLIF(bp.raw_total_qty, 0), ist.items_qty, 0) > 0 THEN 'delivered'
        WHEN COALESCE(ist.in_transit_qty, 0) > 0 THEN 'in_transit'
        WHEN COALESCE(ist.packed_qty, 0) > 0 THEN 'packed'
        ELSE 'stored'
      END AS eff_status
    FROM base_parcels bp
    LEFT JOIN item_stats ist ON ist.parcel_id = bp.id
  ),
  searched AS (
    SELECT *
    FROM computed c
    WHERE v_q = ''
      OR strpos(lower(COALESCE(c.parcel_code, '')), v_q) > 0
      OR strpos(lower(COALESCE(c.cust_name, '')), v_q) > 0
      OR strpos(lower(COALESCE(c.cust_code, '')), v_q) > 0
      OR strpos(lower(COALESCE(c.cust_phone, '')), v_q) > 0
      OR c.item_text_match
      OR (v_q = 'stored' AND (c.stored_qty > 0 OR c.eff_status = 'stored'))
      OR (v_q = 'packed' AND (c.packed_qty > 0 OR c.eff_status = 'packed'))
      OR (v_q IN ('transit', 'in transit') AND (c.in_transit_qty > 0 OR c.eff_status = 'in_transit'))
      OR (v_q = 'delivered' AND (c.eff_status = 'delivered' OR c.delivered_qty > 0))
      OR (v_q IN ('return', 'returned', 'to return', 'to be returned') AND c.eff_status IN ('to_be_returned', 'returned'))
      OR strpos(lower(c.eff_status), v_q) > 0
  ),
  counts_cte AS (
    SELECT
      COUNT(*)::int AS c_all,
      COUNT(*) FILTER (WHERE (stored_qty > 0 OR eff_status = 'stored') AND eff_status NOT IN ('to_be_returned', 'returned'))::int AS c_stored,
      COUNT(*) FILTER (WHERE packed_qty > 0 OR eff_status = 'packed')::int AS c_packed,
      COUNT(*) FILTER (WHERE in_transit_qty > 0 OR eff_status = 'in_transit')::int AS c_in_transit,
      COUNT(*) FILTER (WHERE eff_status = 'delivered' OR delivered_qty > 0)::int AS c_delivered,
      COUNT(*) FILTER (WHERE eff_status = 'to_be_returned')::int AS c_to_be_returned,
      COUNT(*) FILTER (WHERE eff_status = 'returned')::int AS c_returned
    FROM searched
  ),
  filtered AS (
    SELECT *
    FROM searched s
    WHERE v_status IS NULL
      OR (v_status = 'to_be_returned' AND s.eff_status = 'to_be_returned')
      OR (v_status = 'returned' AND s.eff_status = 'returned')
      OR (v_status = 'stored' AND (s.stored_qty > 0 OR s.eff_status = 'stored') AND s.eff_status NOT IN ('to_be_returned', 'returned'))
      OR (v_status = 'packed' AND (s.packed_qty > 0 OR s.eff_status = 'packed'))
      OR (v_status = 'in_transit' AND (s.in_transit_qty > 0 OR s.eff_status = 'in_transit'))
      OR (v_status = 'delivered' AND (s.eff_status = 'delivered' OR s.delivered_qty > 0))
      OR (v_status NOT IN ('to_be_returned', 'returned', 'stored', 'packed', 'in_transit', 'delivered') AND s.eff_status = v_status)
  ),
  totals_cte AS (
    SELECT
      COUNT(*)::int AS total,
      COALESCE(SUM(total_qty), 0)::int AS total_pieces,
      ROUND(COALESCE(SUM(total_weight_kg), 0)::numeric, 2) AS total_weight_kg
    FROM filtered
  ),
  paged AS (
    SELECT
      id,
      row_number() OVER (
        ORDER BY
          CASE WHEN p_customer_id IS NOT NULL THEN received_at::timestamptz ELSE created_at::timestamptz END DESC NULLS LAST,
          id DESC
      ) AS ord
    FROM filtered
    ORDER BY
      CASE WHEN p_customer_id IS NOT NULL THEN received_at::timestamptz ELSE created_at::timestamptz END DESC NULLS LAST,
      id DESC
    LIMIT v_limit OFFSET v_offset
  )
  SELECT jsonb_build_object(
    'ids', COALESCE((SELECT jsonb_agg(id ORDER BY ord) FROM paged), '[]'::jsonb),
    'total', (SELECT total FROM totals_cte),
    'totalPieces', (SELECT total_pieces FROM totals_cte),
    'totalWeightKg', (SELECT total_weight_kg FROM totals_cte),
    'counts', jsonb_build_object(
      'all', (SELECT c_all FROM counts_cte),
      'stored', (SELECT c_stored FROM counts_cte),
      'packed', (SELECT c_packed FROM counts_cte),
      'in_transit', (SELECT c_in_transit FROM counts_cte),
      'delivered', (SELECT c_delivered FROM counts_cte),
      'to_be_returned', (SELECT c_to_be_returned FROM counts_cte),
      'returned', (SELECT c_returned FROM counts_cte)
    )
  ) INTO v_result;

  RETURN v_result;
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_parcels_page(text, text, text, uuid, integer, integer, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.rpc_parcels_page(text, text, text, uuid, integer, integer, integer) TO authenticated;

-- ----------------------------------------------------------------------------
-- 7. ADMIN KPIs RPC (INCLUDE `in_ygn` IN ACTIVE TRUCKS & IN-TRANSIT METRICS)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.rpc_admin_kpis(
  p_from_date text DEFAULT NULL,
  p_to_date text DEFAULT NULL,
  p_tz_offset_minutes integer DEFAULT 0
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
  v_from text := NULLIF(btrim(COALESCE(p_from_date, '')), '');
  v_to text := NULLIF(btrim(COALESCE(p_to_date, '')), '');
  v_tz integer := COALESCE(p_tz_offset_minutes, 0);
  v_result jsonb;
BEGIN
  WITH box_alloc AS (
    SELECT
      bi.parcel_item_id,
      SUM(CASE
        WHEN c.id IS NOT NULL THEN CASE WHEN c.status NOT IN ('in_transit', 'in_ygn', 'delivered') THEN COALESCE(bi.qty, 0) ELSE 0 END
        WHEN b.status NOT IN ('in_transit', 'in_ygn', 'delivered') THEN COALESCE(bi.qty, 0)
        ELSE 0
      END)::numeric AS packed_qty,
      SUM(CASE
        WHEN c.id IS NOT NULL THEN CASE WHEN c.status IN ('in_transit', 'in_ygn') THEN COALESCE(bi.qty, 0) ELSE 0 END
        WHEN b.status IN ('in_transit', 'in_ygn') THEN COALESCE(bi.qty, 0)
        ELSE 0
      END)::numeric AS in_transit_qty,
      SUM(CASE
        WHEN c.id IS NOT NULL THEN CASE WHEN c.status = 'delivered' THEN COALESCE(bi.qty, 0) ELSE 0 END
        WHEN b.status = 'delivered' THEN COALESCE(bi.qty, 0)
        ELSE 0
      END)::numeric AS delivered_qty
    FROM public.box_items bi
    INNER JOIN public.boxes b ON b.id = bi.box_id
    LEFT JOIN public.couriers c ON c.id = b.courier_id
    GROUP BY bi.parcel_item_id
  ),
  loose_alloc AS (
    SELECT
      li.parcel_item_id,
      SUM(CASE WHEN c.status NOT IN ('in_transit', 'in_ygn', 'delivered') THEN COALESCE(li.qty, 0) ELSE 0 END)::numeric AS packed_qty,
      SUM(CASE WHEN c.status IN ('in_transit', 'in_ygn') THEN COALESCE(li.qty, 0) ELSE 0 END)::numeric AS in_transit_qty,
      SUM(CASE WHEN c.status = 'delivered' THEN COALESCE(li.qty, 0) ELSE 0 END)::numeric AS delivered_qty
    FROM public.courier_loose_items li
    INNER JOIN public.couriers c ON c.id = li.courier_id
    GROUP BY li.parcel_item_id
  ),
  item_calc AS (
    SELECT
      pi.parcel_id,
      COALESCE(pi.qty, 0)::numeric AS qty,
      COALESCE(pi.weight_kg, 0)::numeric AS weight_kg,
      CASE
        WHEN COALESCE(pi.weight_per_piece_kg, 0) > 0 THEN pi.weight_per_piece_kg::numeric
        WHEN COALESCE(pi.qty, 0) > 0 THEN (pi.weight_kg / pi.qty)::numeric
        ELSE 0::numeric
      END AS unit_w,
      CASE
        WHEN p.status IN ('to_be_returned', 'returned') THEN 0::numeric
        ELSE GREATEST(
          0,
          COALESCE(pi.qty, 1) - (
            COALESCE(ba.packed_qty, 0) + COALESCE(la.packed_qty, 0)
            + COALESCE(ba.in_transit_qty, 0) + COALESCE(la.in_transit_qty, 0)
            + COALESCE(ba.delivered_qty, 0) + COALESCE(la.delivered_qty, 0)
          )
        )::numeric
      END AS item_stored,
      (COALESCE(ba.packed_qty, 0) + COALESCE(la.packed_qty, 0))::numeric AS item_packed,
      (COALESCE(ba.in_transit_qty, 0) + COALESCE(la.in_transit_qty, 0))::numeric AS item_in_transit,
      (COALESCE(ba.delivered_qty, 0) + COALESCE(la.delivered_qty, 0))::numeric AS item_delivered
    FROM public.parcel_items pi
    INNER JOIN public.parcels p ON p.id = pi.parcel_id
    LEFT JOIN box_alloc ba ON ba.parcel_item_id = pi.id
    LEFT JOIN loose_alloc la ON la.parcel_item_id = pi.id
  ),
  item_agg AS (
    SELECT
      parcel_id,
      SUM(qty)::numeric AS items_qty,
      SUM(weight_kg)::numeric AS items_weight,
      SUM(item_stored)::numeric AS stored_qty,
      SUM(item_packed)::numeric AS packed_qty,
      SUM(item_in_transit)::numeric AS in_transit_qty,
      SUM(item_delivered)::numeric AS delivered_qty,
      SUM(item_stored * unit_w)::numeric AS stored_w,
      SUM(item_in_transit * unit_w)::numeric AS in_transit_w
    FROM item_calc
    GROUP BY parcel_id
  ),
  parcel_calc AS (
    SELECT
      p.id,
      p.customer_id,
      to_char((p.received_at::timestamptz AT TIME ZONE 'UTC') - make_interval(mins => v_tz), 'YYYY-MM-DD') AS local_date,
      COALESCE(NULLIF(p.total_qty, 0), ia.items_qty, 0)::numeric AS total_qty,
      COALESCE(NULLIF(p.total_weight_kg, 0), ia.items_weight, 0)::numeric AS total_weight_kg,
      COALESCE(ia.stored_qty, CASE WHEN p.status = 'stored' THEN COALESCE(p.total_qty, 0) ELSE 0 END)::numeric AS stored_qty,
      COALESCE(ia.packed_qty, 0)::numeric AS packed_qty,
      COALESCE(ia.in_transit_qty, 0)::numeric AS in_transit_qty,
      COALESCE(ia.delivered_qty, 0)::numeric AS delivered_qty,
      COALESCE(ia.stored_w, 0)::numeric AS stored_w_raw,
      COALESCE(ia.in_transit_w, 0)::numeric AS in_transit_w_raw,
      CASE
        WHEN p.status IN ('to_be_returned', 'returned') THEN p.status
        WHEN COALESCE(ia.delivered_qty, 0) = COALESCE(NULLIF(p.total_qty, 0), ia.items_qty, 0)
             AND COALESCE(NULLIF(p.total_qty, 0), ia.items_qty, 0) > 0 THEN 'delivered'
        WHEN COALESCE(ia.in_transit_qty, 0) > 0 THEN 'in_transit'
        WHEN COALESCE(ia.packed_qty, 0) > 0 THEN 'packed'
        ELSE 'stored'
      END AS eff_status
    FROM public.parcels p
    LEFT JOIN item_agg ia ON ia.parcel_id = p.id
  ),
  live_stats AS (
    SELECT
      COUNT(*) FILTER (WHERE eff_status NOT IN ('to_be_returned', 'returned') AND stored_qty > 0)::int AS stored_parcels_count,
      COALESCE(SUM(CASE WHEN eff_status NOT IN ('to_be_returned', 'returned') AND stored_qty > 0 THEN stored_qty ELSE 0 END), 0)::int AS stored_pieces,
      ROUND(COALESCE(SUM(
        CASE
          WHEN eff_status NOT IN ('to_be_returned', 'returned') AND stored_qty > 0 THEN
            CASE
              WHEN stored_w_raw > 0 THEN stored_w_raw
              WHEN total_qty > 0 THEN total_weight_kg * (stored_qty / total_qty)
              ELSE 0
            END
          ELSE 0
        END
      ), 0)::numeric, 2) AS stored_weight_kg,
      COUNT(*) FILTER (WHERE eff_status NOT IN ('to_be_returned', 'returned') AND (in_transit_qty > 0 OR eff_status = 'in_transit'))::int AS in_transit_parcels_count,
      ROUND(COALESCE(SUM(
        CASE
          WHEN eff_status NOT IN ('to_be_returned', 'returned') AND (in_transit_qty > 0 OR eff_status = 'in_transit') THEN
            CASE
              WHEN in_transit_w_raw > 0 THEN in_transit_w_raw
              WHEN total_qty > 0 THEN total_weight_kg * (COALESCE(NULLIF(in_transit_qty, 0), total_qty) / total_qty)
              ELSE 0
            END
          ELSE 0
        END
      ), 0)::numeric, 2) AS in_transit_weight_kg
    FROM parcel_calc
  ),
  in_range AS (
    SELECT *
    FROM parcel_calc
    WHERE (v_from IS NULL OR local_date >= v_from)
      AND (v_to IS NULL OR local_date <= v_to)
  ),
  period_stats AS (
    SELECT
      COUNT(*)::int AS intake_count,
      COALESCE(SUM(total_qty), 0)::int AS intake_pieces,
      ROUND(COALESCE(SUM(total_weight_kg), 0)::numeric, 2) AS intake_weight_kg,
      COUNT(*) FILTER (WHERE eff_status NOT IN ('to_be_returned', 'returned') AND (delivered_qty > 0 OR eff_status = 'delivered'))::int AS delivered_parcels_count,
      COALESCE(SUM(
        CASE
          WHEN eff_status NOT IN ('to_be_returned', 'returned') AND (delivered_qty > 0 OR eff_status = 'delivered')
            THEN COALESCE(NULLIF(delivered_qty, 0), total_qty)
          ELSE 0
        END
      ), 0)::int AS delivered_pieces,
      ROUND(COALESCE(SUM(
        CASE
          WHEN eff_status NOT IN ('to_be_returned', 'returned') AND (delivered_qty > 0 OR eff_status = 'delivered') THEN
            CASE
              WHEN total_qty > 0 THEN total_weight_kg * (COALESCE(NULLIF(delivered_qty, 0), total_qty) / total_qty)
              ELSE total_weight_kg
            END
          ELSE 0
        END
      ), 0)::numeric, 2) AS delivered_weight_kg,
      COUNT(*) FILTER (WHERE eff_status = 'to_be_returned')::int AS to_be_returned_count,
      COALESCE(SUM(CASE WHEN eff_status = 'to_be_returned' THEN total_qty ELSE 0 END), 0)::int AS to_be_returned_pieces,
      ROUND(COALESCE(SUM(CASE WHEN eff_status = 'to_be_returned' THEN total_weight_kg ELSE 0 END), 0)::numeric, 2) AS to_be_returned_weight_kg,
      COUNT(*) FILTER (WHERE eff_status = 'returned')::int AS returned_count,
      COALESCE(SUM(CASE WHEN eff_status = 'returned' THEN total_qty ELSE 0 END), 0)::int AS returned_pieces,
      ROUND(COALESCE(SUM(CASE WHEN eff_status = 'returned' THEN total_weight_kg ELSE 0 END), 0)::numeric, 2) AS returned_weight_kg
    FROM in_range
  ),
  trends_cte AS (
    SELECT
      local_date AS d,
      to_char(local_date::date, 'Mon FMDD') AS display_date,
      COALESCE(SUM(total_qty), 0)::int AS pieces,
      ROUND(COALESCE(SUM(total_weight_kg), 0)::numeric, 2) AS weight_kg,
      COUNT(*)::int AS lots_count,
      COALESCE(SUM(CASE WHEN eff_status = 'delivered' THEN total_qty ELSE 0 END), 0)::int AS delivered_pieces,
      ROUND(COALESCE(SUM(CASE WHEN eff_status = 'delivered' THEN total_weight_kg ELSE 0 END), 0)::numeric, 2) AS delivered_weight_kg,
      COUNT(*) FILTER (WHERE eff_status = 'delivered')::int AS delivered_lots_count,
      COALESCE(SUM(CASE WHEN eff_status IN ('to_be_returned', 'returned') THEN total_qty ELSE 0 END), 0)::int AS returned_pieces,
      ROUND(COALESCE(SUM(CASE WHEN eff_status IN ('to_be_returned', 'returned') THEN total_weight_kg ELSE 0 END), 0)::numeric, 2) AS returned_weight_kg,
      COUNT(*) FILTER (WHERE eff_status IN ('to_be_returned', 'returned'))::int AS returned_count
    FROM in_range
    WHERE local_date IS NOT NULL
    GROUP BY local_date
    ORDER BY local_date ASC
  ),
  top_cust_cte AS (
    SELECT
      ir.customer_id AS id,
      COALESCE(c.name, 'Customer') AS name,
      COALESCE(c.code, '') AS code,
      COUNT(*)::int AS parcels_count,
      COALESCE(SUM(ir.total_qty), 0)::int AS pieces_count,
      ROUND(COALESCE(SUM(ir.total_weight_kg), 0)::numeric, 2) AS total_weight_kg
    FROM in_range ir
    LEFT JOIN public.customers c ON c.id = ir.customer_id
    GROUP BY ir.customer_id, c.name, c.code
    ORDER BY ROUND(COALESCE(SUM(ir.total_weight_kg), 0)::numeric, 2) DESC, COUNT(*) DESC
    LIMIT 5
  )
  SELECT jsonb_build_object(
    'intakeCount', (SELECT intake_count FROM period_stats),
    'intakePieces', (SELECT intake_pieces FROM period_stats),
    'intakeWeightKg', (SELECT intake_weight_kg FROM period_stats),
    'storedParcelsCount', (SELECT stored_parcels_count FROM live_stats),
    'storedPieces', (SELECT stored_pieces FROM live_stats),
    'storedWeightKg', (SELECT stored_weight_kg FROM live_stats),
    'inTransitParcelsCount', (SELECT in_transit_parcels_count FROM live_stats),
    'inTransitBoxesCount', (SELECT COUNT(*)::int FROM public.boxes WHERE status IN ('in_transit', 'in_ygn')),
    'inTransitWeightKg', (SELECT in_transit_weight_kg FROM live_stats),
    'activeTrucksCount', (SELECT COUNT(*)::int FROM public.couriers WHERE status IN ('in_transit', 'in_ygn')),
    'deliveredParcelsCount', (SELECT delivered_parcels_count FROM period_stats),
    'deliveredPieces', (SELECT delivered_pieces FROM period_stats),
    'deliveredWeightKg', (SELECT delivered_weight_kg FROM period_stats),
    'toBeReturnedCount', (SELECT to_be_returned_count FROM period_stats),
    'toBeReturnedPieces', (SELECT to_be_returned_pieces FROM period_stats),
    'toBeReturnedWeightKg', (SELECT to_be_returned_weight_kg FROM period_stats),
    'returnedCount', (SELECT returned_count FROM period_stats),
    'returnedPieces', (SELECT returned_pieces FROM period_stats),
    'returnedWeightKg', (SELECT returned_weight_kg FROM period_stats),
    'dailyTrends', COALESCE(
      (
        SELECT jsonb_agg(
          jsonb_build_object(
            'date', d,
            'displayDate', display_date,
            'pieces', pieces,
            'weightKg', weight_kg,
            'lotsCount', lots_count,
            'deliveredPieces', delivered_pieces,
            'deliveredWeightKg', delivered_weight_kg,
            'deliveredLotsCount', delivered_lots_count,
            'returnedPieces', returned_pieces,
            'returnedWeightKg', returned_weight_kg,
            'returnedCount', returned_count
          )
          ORDER BY d ASC
        )
        FROM trends_cte
      ),
      '[]'::jsonb
    ),
    'topCustomers', COALESCE(
      (
        SELECT jsonb_agg(
          jsonb_build_object(
            'id', id,
            'name', name,
            'code', code,
            'parcelsCount', parcels_count,
            'piecesCount', pieces_count,
            'totalWeightKg', total_weight_kg
          )
          ORDER BY total_weight_kg DESC, parcels_count DESC
        )
        FROM top_cust_cte
      ),
      '[]'::jsonb
    )
  ) INTO v_result;

  RETURN v_result;
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_admin_kpis(text, text, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.rpc_admin_kpis(text, text, integer) TO authenticated;

-- ----------------------------------------------------------------------------
-- 8. SAFE STAFF DISPLAY NAME LOOKUP FOR PARCEL VOUCHER SIGNATURE
--    Returns ONLY `name` (never email, username, role, or is_owner) for active staff.
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.rpc_get_staff_display_name(p_user_id uuid)
RETURNS text
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_name text;
BEGIN
  IF NOT public.is_active_staff() THEN
    RAISE EXCEPTION 'Permission denied: Active staff account required.';
  END IF;

  IF p_user_id IS NULL THEN
    RETURN NULL;
  END IF;

  SELECT s.name INTO v_name
  FROM public.staff_users s
  WHERE s.id = p_user_id;

  RETURN v_name;
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_get_staff_display_name(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.rpc_get_staff_display_name(uuid) TO authenticated;

COMMIT;
