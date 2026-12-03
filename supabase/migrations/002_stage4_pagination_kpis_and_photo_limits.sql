-- ============================================================================
-- SK CARGO — CONSOLIDATED STAGE 4 + HARDENING MIGRATION (002 + 003)
--   1. Server-side SECURITY INVOKER pagination & Admin KPI RPCs (no 1,000-row cap)
--   2. Server-only audit history (revokes client INSERT; trigger/RPC-authored)
--   3. Strict cargo allocation lockdown (revokes direct box_items/loose writes;
--      atomic box load/unload & parent delete RPCs)
--   4. Race-safe, parent-bound photo validation, immutable photo rows,
--      durable storage_cleanup_queue, and parent-aware storage.objects RLS
--
-- LABEL: CHANGE (Idempotent — safe to run even if an earlier version of 002
--               was already applied. Does NOT drop tables or delete operational data.)
--
-- BEFORE RUNNING IN PRODUCTION:
--   1. Verify a recent database backup (Supabase Dashboard -> Database -> Backups
--      or Export CSV from Admin Dashboard).
--   2. Paste and run this script ONCE in Supabase Dashboard -> SQL Editor.
--   3. Redeploy the updated `manage-staff` Edge Function.
--   4. Run the READ-ONLY verification queries at the bottom.
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1. SERVER-SIDE PAGINATED PARCELS RPC (SECURITY INVOKER — RLS 100% INTACT)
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
        WHEN c.id IS NOT NULL THEN CASE WHEN c.status NOT IN ('in_transit', 'delivered') THEN COALESCE(bi.qty, 0) ELSE 0 END
        WHEN b.status NOT IN ('in_transit', 'delivered') THEN COALESCE(bi.qty, 0)
        ELSE 0
      END)::numeric AS packed_qty,
      SUM(CASE
        WHEN c.id IS NOT NULL THEN CASE WHEN c.status = 'in_transit' THEN COALESCE(bi.qty, 0) ELSE 0 END
        WHEN b.status = 'in_transit' THEN COALESCE(bi.qty, 0)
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
      SUM(CASE WHEN c.status NOT IN ('in_transit', 'delivered') THEN COALESCE(li.qty, 0) ELSE 0 END)::numeric AS packed_qty,
      SUM(CASE WHEN c.status = 'in_transit' THEN COALESCE(li.qty, 0) ELSE 0 END)::numeric AS in_transit_qty,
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

-- ----------------------------------------------------------------------------
-- 2. SERVER-SIDE PAGINATED BOXES RPC (SECURITY INVOKER — RLS 100% INTACT)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.rpc_boxes_page(
  p_date text DEFAULT 'all',
  p_search text DEFAULT NULL,
  p_unassigned_only boolean DEFAULT false,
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
  v_tz integer := COALESCE(p_tz_offset_minutes, 0);
  v_result jsonb;
BEGIN
  WITH matched AS (
    SELECT b.id, b.created_at
    FROM public.boxes b
    LEFT JOIN public.couriers co ON co.id = b.courier_id
    WHERE (NOT COALESCE(p_unassigned_only, false) OR (b.courier_id IS NULL AND b.status = 'active'))
      AND (
        v_q <> ''
        OR v_date IS NULL
        OR v_date = 'all'
        OR to_char((b.created_at::timestamptz AT TIME ZONE 'UTC') - make_interval(mins => v_tz), 'YYYY-MM-DD') = v_date
      )
      AND (
        v_q = ''
        OR strpos(lower(COALESCE(b.box_code, '')), v_q) > 0
        OR strpos(lower(COALESCE(co.truck_no, '')), v_q) > 0
        OR strpos(lower(COALESCE(co.courier_code, '')), v_q) > 0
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
  ),
  paged AS (
    SELECT
      id,
      row_number() OVER (ORDER BY created_at::timestamptz DESC NULLS LAST, id DESC) AS ord
    FROM matched
    ORDER BY created_at::timestamptz DESC NULLS LAST, id DESC
    LIMIT v_limit OFFSET v_offset
  )
  SELECT jsonb_build_object(
    'ids', COALESCE((SELECT jsonb_agg(id ORDER BY ord) FROM paged), '[]'::jsonb),
    'total', (SELECT COUNT(*)::int FROM matched)
  ) INTO v_result;

  RETURN v_result;
END;
$$;

-- ----------------------------------------------------------------------------
-- 3. SERVER-SIDE PAGINATED COURIERS RPC (SECURITY INVOKER — RLS 100% INTACT)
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
      'delivered', (SELECT c_delivered FROM counts_cte)
    )
  ) INTO v_result;

  RETURN v_result;
END;
$$;

-- ----------------------------------------------------------------------------
-- 4. SERVER-SIDE PAGINATED CUSTOMERS RPC (SECURITY INVOKER — RLS 100% INTACT)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.rpc_customers_page(
  p_search text DEFAULT NULL,
  p_sort text DEFAULT 'shipments',
  p_limit integer DEFAULT 15,
  p_offset integer DEFAULT 0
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
  v_sort text := COALESCE(NULLIF(btrim(p_sort), ''), 'shipments');
  v_result jsonb;
BEGIN
  WITH parcel_agg AS (
    SELECT
      customer_id,
      COUNT(*)::int AS shipment_count,
      ROUND(COALESCE(SUM(total_weight_kg), 0)::numeric, 2) AS total_weight_kg
    FROM public.parcels
    GROUP BY customer_id
  ),
  matched AS (
    SELECT
      c.id,
      c.code,
      c.name,
      c.phone,
      c.alt_name,
      c.address,
      c.notes,
      c.created_at,
      COALESCE(pa.shipment_count, 0)::int AS shipment_count,
      COALESCE(pa.total_weight_kg, 0)::numeric AS total_weight_kg
    FROM public.customers c
    LEFT JOIN parcel_agg pa ON pa.customer_id = c.id
    WHERE v_q = ''
      OR strpos(lower(COALESCE(c.name, '')), v_q) > 0
      OR strpos(lower(COALESCE(c.code, '')), v_q) > 0
      OR strpos(lower(COALESCE(c.phone, '')), v_q) > 0
      OR strpos(lower(COALESCE(c.address, '')), v_q) > 0
  ),
  paged AS (
    SELECT
      *,
      row_number() OVER (
        ORDER BY
          CASE WHEN v_sort = 'shipments' THEN shipment_count END DESC NULLS LAST,
          CASE WHEN v_sort = 'shipments' THEN total_weight_kg END DESC NULLS LAST,
          CASE WHEN v_sort = 'weight' THEN total_weight_kg END DESC NULLS LAST,
          CASE WHEN v_sort = 'weight' THEN shipment_count END DESC NULLS LAST,
          lower(name) ASC,
          id ASC
      ) AS ord
    FROM matched
    ORDER BY
      CASE WHEN v_sort = 'shipments' THEN shipment_count END DESC NULLS LAST,
      CASE WHEN v_sort = 'shipments' THEN total_weight_kg END DESC NULLS LAST,
      CASE WHEN v_sort = 'weight' THEN total_weight_kg END DESC NULLS LAST,
      CASE WHEN v_sort = 'weight' THEN shipment_count END DESC NULLS LAST,
      lower(name) ASC,
      id ASC
    LIMIT v_limit OFFSET v_offset
  )
  SELECT jsonb_build_object(
    'total', (SELECT COUNT(*)::int FROM matched),
    'items', COALESCE(
      (
        SELECT jsonb_agg(
          jsonb_build_object(
            'id', id,
            'code', code,
            'name', name,
            'phone', phone,
            'alt_name', alt_name,
            'address', address,
            'notes', notes,
            'created_at', created_at,
            'shipment_count', shipment_count,
            'total_weight_kg', total_weight_kg
          )
          ORDER BY ord
        )
        FROM paged
      ),
      '[]'::jsonb
    )
  ) INTO v_result;

  RETURN v_result;
END;
$$;

-- ----------------------------------------------------------------------------
-- 5. SERVER-SIDE ADMIN DASHBOARD KPIs RPC (SECURITY INVOKER — RLS 100% INTACT)
--    Computes live "Right now" stock/transit + date-filtered period KPIs,
--    daily trends, and top 5 customers across ALL rows (no 1,000-row cap!).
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
        WHEN c.id IS NOT NULL THEN CASE WHEN c.status NOT IN ('in_transit', 'delivered') THEN COALESCE(bi.qty, 0) ELSE 0 END
        WHEN b.status NOT IN ('in_transit', 'delivered') THEN COALESCE(bi.qty, 0)
        ELSE 0
      END)::numeric AS packed_qty,
      SUM(CASE
        WHEN c.id IS NOT NULL THEN CASE WHEN c.status = 'in_transit' THEN COALESCE(bi.qty, 0) ELSE 0 END
        WHEN b.status = 'in_transit' THEN COALESCE(bi.qty, 0)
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
      SUM(CASE WHEN c.status NOT IN ('in_transit', 'delivered') THEN COALESCE(li.qty, 0) ELSE 0 END)::numeric AS packed_qty,
      SUM(CASE WHEN c.status = 'in_transit' THEN COALESCE(li.qty, 0) ELSE 0 END)::numeric AS in_transit_qty,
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
    'inTransitBoxesCount', (SELECT COUNT(*)::int FROM public.boxes WHERE status = 'in_transit'),
    'inTransitWeightKg', (SELECT in_transit_weight_kg FROM live_stats),
    'activeTrucksCount', (SELECT COUNT(*)::int FROM public.couriers WHERE status = 'in_transit'),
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

-- Scope execute permissions strictly to authenticated users (never PUBLIC/anon)
REVOKE ALL ON FUNCTION public.rpc_parcels_page(text, text, text, uuid, integer, integer, integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.rpc_boxes_page(text, text, boolean, integer, integer, integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.rpc_couriers_page(text, text, text, integer, integer, integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.rpc_customers_page(text, text, integer, integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.rpc_admin_kpis(text, text, integer) FROM PUBLIC;

GRANT EXECUTE ON FUNCTION public.rpc_parcels_page(text, text, text, uuid, integer, integer, integer) TO authenticated;
GRANT EXECUTE ON FUNCTION public.rpc_boxes_page(text, text, boolean, integer, integer, integer) TO authenticated;
GRANT EXECUTE ON FUNCTION public.rpc_couriers_page(text, text, text, integer, integer, integer) TO authenticated;
GRANT EXECUTE ON FUNCTION public.rpc_customers_page(text, text, integer, integer) TO authenticated;
GRANT EXECUTE ON FUNCTION public.rpc_admin_kpis(text, text, integer) TO authenticated;

-- ----------------------------------------------------------------------------
-- 6. SERVER-ONLY AUDIT HISTORY (REVOKE DIRECT CLIENT INSERTS)
-- ----------------------------------------------------------------------------
REVOKE INSERT, UPDATE, DELETE ON public.status_history FROM authenticated, anon;
GRANT SELECT ON public.status_history TO authenticated;
DROP POLICY IF EXISTS "status_history_insert_staff" ON public.status_history;

-- Authoritative server-generated audit triggers for direct table operations
-- (Trusted SECURITY DEFINER RPCs set `sk_cargo.trusted_rpc = '1'` and write their
-- own domain-specific audit entries, so there are zero duplicate audit rows.)
CREATE OR REPLACE FUNCTION public.trg_audit_parcel_events()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_actor uuid := COALESCE(auth.uid(), NEW.created_by);
  v_note text;
BEGIN
  IF current_setting('sk_cargo.trusted_rpc', true) = '1' THEN
    RETURN NEW;
  END IF;
  IF v_actor IS NULL THEN
    RETURN NEW;
  END IF;

  IF TG_OP = 'INSERT' THEN
    INSERT INTO public.status_history (id, entity_type, entity_id, from_status, to_status, note, changed_by, changed_at)
    VALUES (
      gen_random_uuid(),
      'parcel',
      NEW.id,
      NULL,
      NEW.status,
      format('Received parcel %s (%s pcs)', COALESCE(NEW.parcel_code, ''), COALESCE(NEW.total_qty, 0)),
      v_actor,
      now()
    );
  ELSIF TG_OP = 'UPDATE' THEN
    IF NEW.status IS DISTINCT FROM OLD.status
       OR NEW.customer_id IS DISTINCT FROM OLD.customer_id
       OR NEW.received_at IS DISTINCT FROM OLD.received_at
       OR NEW.total_qty IS DISTINCT FROM OLD.total_qty
       OR NEW.total_weight_kg IS DISTINCT FROM OLD.total_weight_kg THEN
      v_note := CASE
        WHEN NEW.status IS DISTINCT FROM OLD.status THEN format('Status changed %s -> %s', OLD.status, NEW.status)
        ELSE 'Parcel details updated'
      END;
      INSERT INTO public.status_history (id, entity_type, entity_id, from_status, to_status, note, changed_by, changed_at)
      VALUES (
        gen_random_uuid(),
        'parcel',
        NEW.id,
        OLD.status,
        NEW.status,
        v_note,
        v_actor,
        now()
      );
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_audit_parcels ON public.parcels;
CREATE TRIGGER trg_audit_parcels
AFTER INSERT OR UPDATE ON public.parcels
FOR EACH ROW EXECUTE FUNCTION public.trg_audit_parcel_events();

CREATE OR REPLACE FUNCTION public.trg_audit_box_events()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_actor uuid := COALESCE(auth.uid(), NEW.created_by);
BEGIN
  IF current_setting('sk_cargo.trusted_rpc', true) = '1' THEN
    RETURN NEW;
  END IF;
  IF v_actor IS NULL THEN
    RETURN NEW;
  END IF;

  IF TG_OP = 'INSERT' THEN
    INSERT INTO public.status_history (id, entity_type, entity_id, from_status, to_status, note, changed_by, changed_at)
    VALUES (
      gen_random_uuid(),
      'box',
      NEW.id,
      NULL,
      NEW.status,
      format('Created Big Box %s', COALESCE(NEW.box_code, '')),
      v_actor,
      now()
    );
  ELSIF TG_OP = 'UPDATE' AND (NEW.status IS DISTINCT FROM OLD.status OR NEW.courier_id IS DISTINCT FROM OLD.courier_id) THEN
    INSERT INTO public.status_history (id, entity_type, entity_id, from_status, to_status, note, changed_by, changed_at)
    VALUES (
      gen_random_uuid(),
      'box',
      NEW.id,
      OLD.status,
      NEW.status,
      format('Updated Big Box %s', COALESCE(NEW.box_code, '')),
      v_actor,
      now()
    );
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_audit_boxes ON public.boxes;
CREATE TRIGGER trg_audit_boxes
AFTER INSERT OR UPDATE ON public.boxes
FOR EACH ROW EXECUTE FUNCTION public.trg_audit_box_events();

CREATE OR REPLACE FUNCTION public.trg_audit_courier_events()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_actor uuid := COALESCE(auth.uid(), NEW.created_by);
BEGIN
  IF current_setting('sk_cargo.trusted_rpc', true) = '1' THEN
    RETURN NEW;
  END IF;
  IF v_actor IS NULL THEN
    RETURN NEW;
  END IF;

  IF TG_OP = 'INSERT' THEN
    INSERT INTO public.status_history (id, entity_type, entity_id, from_status, to_status, note, changed_by, changed_at)
    VALUES (
      gen_random_uuid(),
      'courier',
      NEW.id,
      NULL,
      NEW.status,
      format('Created truck run %s (%s)', COALESCE(NEW.truck_no, ''), COALESCE(NEW.courier_code, '')),
      v_actor,
      now()
    );
  ELSIF TG_OP = 'UPDATE' AND NEW.truck_no IS DISTINCT FROM OLD.truck_no THEN
    INSERT INTO public.status_history (id, entity_type, entity_id, from_status, to_status, note, changed_by, changed_at)
    VALUES (
      gen_random_uuid(),
      'courier',
      NEW.id,
      OLD.status,
      NEW.status,
      format('Truck number changed from %s to %s', COALESCE(OLD.truck_no, ''), COALESCE(NEW.truck_no, '')),
      v_actor,
      now()
    );
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_audit_couriers ON public.couriers;
CREATE TRIGGER trg_audit_couriers
AFTER INSERT OR UPDATE ON public.couriers
FOR EACH ROW EXECUTE FUNCTION public.trg_audit_courier_events();

-- ----------------------------------------------------------------------------
-- 7. STRICT CARGO ALLOCATION LOCKDOWN + ATOMIC BOX LOAD/UNLOAD & DELETE RPCs
-- ----------------------------------------------------------------------------

-- Revoke direct client writes on allocation tables — ALL cargo allocation MUST
-- go through the locked SECURITY DEFINER RPCs (preventing quantity/lock bypasses)
REVOKE INSERT, UPDATE, DELETE ON public.box_items FROM authenticated, anon;
REVOKE INSERT, UPDATE, DELETE ON public.courier_loose_items FROM authenticated, anon;
GRANT SELECT ON public.box_items TO authenticated;
GRANT SELECT ON public.courier_loose_items TO authenticated;

DROP POLICY IF EXISTS "box_items_insert_staff" ON public.box_items;
DROP POLICY IF EXISTS "box_items_update_staff" ON public.box_items;
DROP POLICY IF EXISTS "box_items_delete_staff" ON public.box_items;
DROP POLICY IF EXISTS "courier_loose_items_insert_staff" ON public.courier_loose_items;
DROP POLICY IF EXISTS "courier_loose_items_update_staff" ON public.courier_loose_items;
DROP POLICY IF EXISTS "courier_loose_items_delete_staff" ON public.courier_loose_items;

-- Tighten boxes UPDATE guard: courier assignment & lifecycle status changes
-- MUST happen exclusively via trusted atomic RPCs
CREATE OR REPLACE FUNCTION public.trg_guard_box_mutation()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  IF current_setting('sk_cargo.trusted_rpc', true) = '1' THEN
    RETURN NEW;
  END IF;

  IF NEW.status IS DISTINCT FROM OLD.status THEN
    RAISE EXCEPTION 'Big box status can only be changed through courier transitions.';
  END IF;

  IF NEW.courier_id IS DISTINCT FROM OLD.courier_id THEN
    RAISE EXCEPTION 'Big box truck assignment must go through rpc_load_box_to_courier or rpc_unload_box_from_courier.';
  END IF;

  IF OLD.courier_id IS NOT NULL OR OLD.status <> 'active' THEN
    RAISE EXCEPTION 'Cannot modify a Big Box while loaded on a courier truck.';
  END IF;

  RETURN NEW;
END;
$$;

-- 7a. Atomic RPC: Load an unassigned active Big Box onto a draft Courier
CREATE OR REPLACE FUNCTION public.rpc_load_box_to_courier(
  p_courier_id uuid,
  p_box_id uuid
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_actor uuid := auth.uid();
  v_courier record;
  v_box record;
BEGIN
  IF NOT public.is_active_staff() THEN
    RAISE EXCEPTION 'Permission denied: active staff account required.';
  END IF;

  SELECT id, status, truck_no, courier_code INTO v_courier
  FROM public.couriers
  WHERE id = p_courier_id
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Courier not found.';
  END IF;
  IF v_courier.status <> 'draft' THEN
    RAISE EXCEPTION 'Can only load cargo while courier is in Loading (draft) status.';
  END IF;

  SELECT id, box_code, status, courier_id INTO v_box
  FROM public.boxes
  WHERE id = p_box_id
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Big Box not found.';
  END IF;
  IF v_box.status <> 'active' OR v_box.courier_id IS NOT NULL THEN
    RAISE EXCEPTION 'Big Box % is already assigned to another courier truck.', v_box.box_code;
  END IF;

  PERFORM set_config('sk_cargo.trusted_rpc', '1', true);

  UPDATE public.boxes
  SET courier_id = p_courier_id
  WHERE id = p_box_id;

  INSERT INTO public.status_history (id, entity_type, entity_id, from_status, to_status, note, changed_by, changed_at)
  VALUES (
    gen_random_uuid(),
    'courier',
    p_courier_id,
    v_courier.status,
    'loaded_box',
    format('Loaded box %s onto %s', v_box.box_code, v_courier.truck_no),
    v_actor,
    now()
  );
END;
$$;

-- 7b. Atomic RPC: Unload a Big Box from a draft Courier
CREATE OR REPLACE FUNCTION public.rpc_unload_box_from_courier(
  p_courier_id uuid,
  p_box_id uuid
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_actor uuid := auth.uid();
  v_courier record;
  v_box record;
BEGIN
  IF NOT public.is_active_staff() THEN
    RAISE EXCEPTION 'Permission denied: active staff account required.';
  END IF;

  SELECT id, status, truck_no, courier_code INTO v_courier
  FROM public.couriers
  WHERE id = p_courier_id
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Courier not found.';
  END IF;
  IF v_courier.status <> 'draft' THEN
    RAISE EXCEPTION 'Can only unload cargo while courier is in Loading (draft) status.';
  END IF;

  SELECT id, box_code, status, courier_id INTO v_box
  FROM public.boxes
  WHERE id = p_box_id
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Big Box not found.';
  END IF;
  IF v_box.courier_id IS DISTINCT FROM p_courier_id THEN
    RAISE EXCEPTION 'Big Box % is not loaded on this courier.', v_box.box_code;
  END IF;

  PERFORM set_config('sk_cargo.trusted_rpc', '1', true);

  UPDATE public.boxes
  SET courier_id = NULL, status = 'active'
  WHERE id = p_box_id;

  INSERT INTO public.status_history (id, entity_type, entity_id, from_status, to_status, note, changed_by, changed_at)
  VALUES (
    gen_random_uuid(),
    'courier',
    p_courier_id,
    v_courier.status,
    'unloaded_box',
    format('Unloaded box %s from %s', v_box.box_code, v_courier.truck_no),
    v_actor,
    now()
  );
END;
$$;

-- 7c. Atomic RPC: Delete an unassigned active Big Box & resync affected parcels
-- Returns storage paths of deleted box photos so the client removes them AFTER DB commit.
CREATE OR REPLACE FUNCTION public.rpc_delete_box(p_box_id uuid)
RETURNS text[]
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_actor uuid := auth.uid();
  v_box record;
  v_affected_parcels uuid[];
  v_photo_paths text[];
BEGIN
  IF NOT public.is_active_staff() THEN
    RAISE EXCEPTION 'Permission denied: active staff account required.';
  END IF;

  SELECT id, box_code, status, courier_id INTO v_box
  FROM public.boxes
  WHERE id = p_box_id
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Big box not found.';
  END IF;
  IF v_box.courier_id IS NOT NULL OR v_box.status <> 'active' THEN
    RAISE EXCEPTION 'Cannot delete big box while loaded on a courier truck. Unload it first.';
  END IF;

  SELECT ARRAY(SELECT DISTINCT parcel_id FROM public.box_items WHERE box_id = p_box_id)
  INTO v_affected_parcels;

  SELECT ARRAY(
    SELECT p FROM (
      SELECT storage_path AS p FROM public.box_photos WHERE box_id = p_box_id
      UNION
      SELECT thumbnail_path AS p FROM public.box_photos WHERE box_id = p_box_id AND thumbnail_path IS NOT NULL
    ) t WHERE p IS NOT NULL AND btrim(p) <> ''
  ) INTO v_photo_paths;

  PERFORM set_config('sk_cargo.trusted_rpc', '1', true);

  DELETE FROM public.box_items WHERE box_id = p_box_id;
  DELETE FROM public.boxes WHERE id = p_box_id;

  IF v_affected_parcels IS NOT NULL AND array_length(v_affected_parcels, 1) > 0 THEN
    PERFORM public._recompute_parcel_statuses(v_affected_parcels, format('Box %s deleted', v_box.box_code));
  END IF;

  INSERT INTO public.status_history (id, entity_type, entity_id, from_status, to_status, note, changed_by, changed_at)
  VALUES (
    gen_random_uuid(),
    'box',
    p_box_id,
    v_box.status,
    'deleted',
    format('Deleted Big Box %s', v_box.box_code),
    v_actor,
    now()
  );

  RETURN COALESCE(v_photo_paths, ARRAY[]::text[]);
END;
$$;

-- 7d. Atomic RPC: Delete a draft Courier, detach boxes/loose cargo & resync parcels
-- Returns storage paths of deleted courier photos so the client removes them AFTER DB commit.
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
  IF v_courier.status = 'in_transit' THEN
    RAISE EXCEPTION 'Cannot delete courier truck while in transit. Revert to Loading first.';
  END IF;
  IF v_courier.status = 'delivered' THEN
    RAISE EXCEPTION 'Cannot delete a delivered courier truck run.';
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

REVOKE ALL ON FUNCTION public.rpc_load_box_to_courier(uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.rpc_unload_box_from_courier(uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.rpc_delete_box(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.rpc_delete_courier(uuid) FROM PUBLIC;

GRANT EXECUTE ON FUNCTION public.rpc_load_box_to_courier(uuid, uuid) TO authenticated;
GRANT EXECUTE ON FUNCTION public.rpc_unload_box_from_courier(uuid, uuid) TO authenticated;
GRANT EXECUTE ON FUNCTION public.rpc_delete_box(uuid) TO authenticated;
GRANT EXECUTE ON FUNCTION public.rpc_delete_courier(uuid) TO authenticated;

-- ----------------------------------------------------------------------------
-- 8. RACE-SAFE, PARENT-BOUND PHOTO INTEGRITY, DURABLE CLEANUP QUEUE & STORAGE RLS
-- ----------------------------------------------------------------------------

-- 8a. Photos are immutable UUID records — never allow UPDATE on photo tables
REVOKE UPDATE ON public.parcel_photos, public.box_photos, public.courier_photos FROM authenticated, anon;
DROP POLICY IF EXISTS "parcel_photos_update_staff" ON public.parcel_photos;
DROP POLICY IF EXISTS "box_photos_update_staff" ON public.box_photos;
DROP POLICY IF EXISTS "courier_photos_update_staff" ON public.courier_photos;

-- 8b. Durable storage cleanup queue for reliable orphan retry (zero silent drops)
CREATE TABLE IF NOT EXISTS public.storage_cleanup_queue (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  storage_path text NOT NULL UNIQUE,
  reason text,
  attempts integer NOT NULL DEFAULT 0,
  last_error text,
  created_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.storage_cleanup_queue ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.storage_cleanup_queue FROM authenticated, anon;
GRANT SELECT ON public.storage_cleanup_queue TO authenticated;

DROP POLICY IF EXISTS "storage_cleanup_queue_select_admin" ON public.storage_cleanup_queue;
CREATE POLICY "storage_cleanup_queue_select_admin"
ON public.storage_cleanup_queue FOR SELECT
TO authenticated
USING (public.is_active_admin());

-- AFTER DELETE trigger helper: automatically enqueues deleted photo paths (including ON DELETE CASCADE)
CREATE OR REPLACE FUNCTION public.trg_enqueue_deleted_photo_paths()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF OLD.storage_path IS NOT NULL AND btrim(OLD.storage_path) <> '' THEN
    INSERT INTO public.storage_cleanup_queue (storage_path, reason)
    VALUES (OLD.storage_path, TG_TABLE_NAME || '_deleted')
    ON CONFLICT (storage_path) DO NOTHING;
  END IF;

  IF OLD.thumbnail_path IS NOT NULL AND btrim(OLD.thumbnail_path) <> '' THEN
    INSERT INTO public.storage_cleanup_queue (storage_path, reason)
    VALUES (OLD.thumbnail_path, TG_TABLE_NAME || '_deleted')
    ON CONFLICT (storage_path) DO NOTHING;
  END IF;

  RETURN OLD;
END;
$$;

DROP TRIGGER IF EXISTS trg_parcel_photos_enqueue_cleanup ON public.parcel_photos;
CREATE TRIGGER trg_parcel_photos_enqueue_cleanup
AFTER DELETE ON public.parcel_photos
FOR EACH ROW EXECUTE FUNCTION public.trg_enqueue_deleted_photo_paths();

DROP TRIGGER IF EXISTS trg_box_photos_enqueue_cleanup ON public.box_photos;
CREATE TRIGGER trg_box_photos_enqueue_cleanup
AFTER DELETE ON public.box_photos
FOR EACH ROW EXECUTE FUNCTION public.trg_enqueue_deleted_photo_paths();

DROP TRIGGER IF EXISTS trg_courier_photos_enqueue_cleanup ON public.courier_photos;
CREATE TRIGGER trg_courier_photos_enqueue_cleanup
AFTER DELETE ON public.courier_photos
FOR EACH ROW EXECUTE FUNCTION public.trg_enqueue_deleted_photo_paths();

-- RPCs to acknowledge completed Storage removal or record a failed removal attempt for retry
CREATE OR REPLACE FUNCTION public.rpc_ack_storage_cleanup(p_paths text[])
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF NOT public.is_active_staff() THEN
    RAISE EXCEPTION 'Permission denied.';
  END IF;
  IF p_paths IS NULL OR array_length(p_paths, 1) IS NULL THEN
    RETURN;
  END IF;
  DELETE FROM public.storage_cleanup_queue
  WHERE storage_path = ANY(p_paths);
END;
$$;

CREATE OR REPLACE FUNCTION public.rpc_record_storage_cleanup_failure(
  p_paths text[],
  p_error text DEFAULT NULL
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_path text;
BEGIN
  IF NOT public.is_active_staff() THEN
    RAISE EXCEPTION 'Permission denied.';
  END IF;
  IF p_paths IS NULL OR array_length(p_paths, 1) IS NULL THEN
    RETURN;
  END IF;

  FOREACH v_path IN ARRAY p_paths LOOP
    IF v_path IS NULL OR btrim(v_path) = '' OR strpos(v_path, '..') > 0 THEN
      CONTINUE;
    END IF;
    INSERT INTO public.storage_cleanup_queue (storage_path, reason, attempts, last_error)
    VALUES (v_path, 'client_remove_failed', 1, LEFT(COALESCE(p_error, 'Storage remove failed'), 200))
    ON CONFLICT (storage_path) DO UPDATE
    SET attempts = public.storage_cleanup_queue.attempts + 1,
        last_error = LEFT(COALESCE(p_error, 'Storage remove failed'), 200);
  END LOOP;
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_ack_storage_cleanup(text[]) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.rpc_record_storage_cleanup_failure(text[], text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.rpc_ack_storage_cleanup(text[]) TO authenticated;
GRANT EXECUTE ON FUNCTION public.rpc_record_storage_cleanup_failure(text[], text) TO authenticated;

-- 8c. Parcel photos: lock parent FOR UPDATE, exact parent UUID prefix, max 12, block delivered mutation for non-admin
CREATE OR REPLACE FUNCTION public.trg_validate_parcel_photo()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
  v_parcel record;
  v_parcel_id uuid;
  v_prefix text;
  v_count integer;
BEGIN
  v_parcel_id := CASE WHEN TG_OP = 'DELETE' THEN OLD.parcel_id ELSE NEW.parcel_id END;

  SELECT id, status INTO v_parcel
  FROM public.parcels
  WHERE id = v_parcel_id
  FOR UPDATE;

  IF FOUND AND v_parcel.status = 'delivered' AND NOT public.is_active_admin() THEN
    RAISE EXCEPTION 'Only Administrators can modify photos on a delivered parcel.';
  END IF;

  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Parent parcel not found.';
  END IF;

  v_prefix := 'parcels/' || NEW.parcel_id::text || '/';

  IF NEW.storage_path IS NULL OR btrim(NEW.storage_path) = '' THEN
    RAISE EXCEPTION 'Photo storage_path cannot be empty.';
  END IF;

  IF strpos(NEW.storage_path, '..') > 0 OR left(NEW.storage_path, length(v_prefix)) <> v_prefix THEN
    RAISE EXCEPTION 'Invalid parcel photo storage path (must match parent parcel folder).';
  END IF;

  IF NEW.thumbnail_path IS NOT NULL AND btrim(NEW.thumbnail_path) <> '' THEN
    IF strpos(NEW.thumbnail_path, '..') > 0 OR left(NEW.thumbnail_path, length(v_prefix)) <> v_prefix THEN
      RAISE EXCEPTION 'Invalid parcel photo thumbnail path (must match parent parcel folder).';
    END IF;
  END IF;

  SELECT COUNT(*) INTO v_count
  FROM public.parcel_photos
  WHERE parcel_id = NEW.parcel_id
    AND (TG_OP = 'INSERT' OR id <> NEW.id);

  IF v_count >= 12 THEN
    RAISE EXCEPTION 'Maximum 12 photos allowed per parcel.';
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_parcel_photos_validate ON public.parcel_photos;
CREATE TRIGGER trg_parcel_photos_validate
BEFORE INSERT OR UPDATE OR DELETE ON public.parcel_photos
FOR EACH ROW EXECUTE FUNCTION public.trg_validate_parcel_photo();

-- 8d. Box photos: lock parent FOR UPDATE, exact parent UUID prefix, max 10, locked while box is on a courier
CREATE OR REPLACE FUNCTION public.trg_validate_box_photo()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
  v_box record;
  v_box_id uuid;
  v_prefix text;
  v_count integer;
BEGIN
  v_box_id := CASE WHEN TG_OP = 'DELETE' THEN OLD.box_id ELSE NEW.box_id END;

  SELECT id, status, courier_id INTO v_box
  FROM public.boxes
  WHERE id = v_box_id
  FOR UPDATE;

  IF FOUND AND (v_box.courier_id IS NOT NULL OR v_box.status <> 'active') THEN
    RAISE EXCEPTION 'Cannot modify photos of a Big Box while loaded on a courier truck.';
  END IF;

  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Parent Big Box not found.';
  END IF;

  v_prefix := 'boxes/' || NEW.box_id::text || '/';

  IF NEW.storage_path IS NULL OR btrim(NEW.storage_path) = '' THEN
    RAISE EXCEPTION 'Photo storage_path cannot be empty.';
  END IF;

  IF strpos(NEW.storage_path, '..') > 0 OR left(NEW.storage_path, length(v_prefix)) <> v_prefix THEN
    RAISE EXCEPTION 'Invalid box photo storage path (must match parent box folder).';
  END IF;

  IF NEW.thumbnail_path IS NOT NULL AND btrim(NEW.thumbnail_path) <> '' THEN
    IF strpos(NEW.thumbnail_path, '..') > 0 OR left(NEW.thumbnail_path, length(v_prefix)) <> v_prefix THEN
      RAISE EXCEPTION 'Invalid box photo thumbnail path (must match parent box folder).';
    END IF;
  END IF;

  SELECT COUNT(*) INTO v_count
  FROM public.box_photos
  WHERE box_id = NEW.box_id
    AND (TG_OP = 'INSERT' OR id <> NEW.id);

  IF v_count >= 10 THEN
    RAISE EXCEPTION 'Maximum 10 photos allowed per Big Box.';
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_box_photos_validate ON public.box_photos;
CREATE TRIGGER trg_box_photos_validate
BEFORE INSERT OR UPDATE OR DELETE ON public.box_photos
FOR EACH ROW EXECUTE FUNCTION public.trg_validate_box_photo();

-- 8e. Courier photos: lock parent FOR UPDATE, exact parent UUID prefix, max 10, delivered couriers admin-only
CREATE OR REPLACE FUNCTION public.trg_validate_courier_photo()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
  v_courier record;
  v_courier_id uuid;
  v_prefix text;
  v_count integer;
BEGIN
  v_courier_id := CASE WHEN TG_OP = 'DELETE' THEN OLD.courier_id ELSE NEW.courier_id END;

  SELECT id, status INTO v_courier
  FROM public.couriers
  WHERE id = v_courier_id
  FOR UPDATE;

  IF FOUND AND v_courier.status = 'delivered' AND NOT public.is_active_admin() THEN
    RAISE EXCEPTION 'Only Administrators can modify photos on a delivered courier run.';
  END IF;

  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Parent courier not found.';
  END IF;

  v_prefix := 'couriers/' || NEW.courier_id::text || '/';

  IF NEW.storage_path IS NULL OR btrim(NEW.storage_path) = '' THEN
    RAISE EXCEPTION 'Photo storage_path cannot be empty.';
  END IF;

  IF strpos(NEW.storage_path, '..') > 0 OR left(NEW.storage_path, length(v_prefix)) <> v_prefix THEN
    RAISE EXCEPTION 'Invalid courier photo storage path (must match parent courier folder).';
  END IF;

  IF NEW.thumbnail_path IS NOT NULL AND btrim(NEW.thumbnail_path) <> '' THEN
    IF strpos(NEW.thumbnail_path, '..') > 0 OR left(NEW.thumbnail_path, length(v_prefix)) <> v_prefix THEN
      RAISE EXCEPTION 'Invalid courier photo thumbnail path (must match parent courier folder).';
    END IF;
  END IF;

  SELECT COUNT(*) INTO v_count
  FROM public.courier_photos
  WHERE courier_id = NEW.courier_id
    AND (TG_OP = 'INSERT' OR id <> NEW.id);

  IF v_count >= 10 THEN
    RAISE EXCEPTION 'Maximum 10 photos allowed per courier truck.';
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_courier_photos_validate ON public.courier_photos;
CREATE TRIGGER trg_courier_photos_validate
BEFORE INSERT OR UPDATE OR DELETE ON public.courier_photos
FOR EACH ROW EXECUTE FUNCTION public.trg_validate_courier_photo();

-- 8f. Parent-aware Storage authorization helpers + tightened storage.objects RLS
CREATE OR REPLACE FUNCTION public.can_write_storage_object(p_name text)
RETURNS boolean
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_folder text;
  v_parent_str text;
  v_rest text;
  v_parent_id uuid;
BEGIN
  IF NOT public.is_active_staff() THEN
    RETURN false;
  END IF;
  IF p_name IS NULL OR btrim(p_name) = '' OR strpos(p_name, '..') > 0 THEN
    RETURN false;
  END IF;

  v_folder := split_part(p_name, '/', 1);
  v_parent_str := split_part(p_name, '/', 2);
  v_rest := split_part(p_name, '/', 3);

  IF v_rest = '' OR v_parent_str !~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$' THEN
    RETURN false;
  END IF;

  v_parent_id := v_parent_str::uuid;

  IF v_folder = 'parcels' THEN
    RETURN EXISTS (
      SELECT 1 FROM public.parcels
      WHERE id = v_parent_id
        AND (status <> 'delivered' OR public.is_active_admin())
    );
  ELSIF v_folder = 'boxes' THEN
    RETURN EXISTS (
      SELECT 1 FROM public.boxes
      WHERE id = v_parent_id
        AND courier_id IS NULL
        AND status = 'active'
    );
  ELSIF v_folder = 'couriers' THEN
    RETURN EXISTS (
      SELECT 1 FROM public.couriers
      WHERE id = v_parent_id
        AND (status <> 'delivered' OR public.is_active_admin())
    );
  END IF;

  RETURN false;
END;
$$;

CREATE OR REPLACE FUNCTION public.can_delete_storage_object(p_name text)
RETURNS boolean
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF NOT public.is_active_staff() THEN
    RETURN false;
  END IF;
  IF p_name IS NULL OR btrim(p_name) = '' OR strpos(p_name, '..') > 0 THEN
    RETURN false;
  END IF;

  -- Path was legitimately deleted from DB (single photo delete or parent cascade delete)
  IF EXISTS (SELECT 1 FROM public.storage_cleanup_queue WHERE storage_path = p_name) THEN
    RETURN true;
  END IF;

  -- Rollback path: uploaded for an editable parent, but NOT referenced by any live photo row
  IF public.can_write_storage_object(p_name) THEN
    IF NOT EXISTS (SELECT 1 FROM public.parcel_photos WHERE storage_path = p_name OR thumbnail_path = p_name)
       AND NOT EXISTS (SELECT 1 FROM public.box_photos WHERE storage_path = p_name OR thumbnail_path = p_name)
       AND NOT EXISTS (SELECT 1 FROM public.courier_photos WHERE storage_path = p_name OR thumbnail_path = p_name) THEN
      RETURN true;
    END IF;
  END IF;

  RETURN false;
END;
$$;

REVOKE ALL ON FUNCTION public.can_write_storage_object(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.can_delete_storage_object(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.can_write_storage_object(text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.can_delete_storage_object(text) TO authenticated;

-- Apply tightened storage.objects RLS policies when Supabase Storage schema is present
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.tables
    WHERE table_schema = 'storage' AND table_name = 'objects'
  ) THEN
    EXECUTE 'DROP POLICY IF EXISTS "sk_cargo_storage_select" ON storage.objects';
    EXECUTE 'DROP POLICY IF EXISTS "sk_cargo_storage_insert" ON storage.objects';
    EXECUTE 'DROP POLICY IF EXISTS "sk_cargo_storage_update" ON storage.objects';
    EXECUTE 'DROP POLICY IF EXISTS "sk_cargo_storage_delete" ON storage.objects';

    -- Active staff can view/sign valid warehouse photos (bucket remains private)
    EXECUTE $pol$
      CREATE POLICY "sk_cargo_storage_select"
      ON storage.objects FOR SELECT
      TO authenticated
      USING (
        bucket_id = 'parcel-photos'
        AND public.is_active_staff()
        AND split_part(name, '/', 1) IN ('parcels', 'boxes', 'couriers')
        AND strpos(name, '..') = 0
      )
    $pol$;

    -- Uploads must target an existing, editable parent parcel/box/courier folder
    EXECUTE $pol$
      CREATE POLICY "sk_cargo_storage_insert"
      ON storage.objects FOR INSERT
      TO authenticated
      WITH CHECK (
        bucket_id = 'parcel-photos'
        AND public.can_write_storage_object(name)
      )
    $pol$;

    -- Deletes require either a DB-deleted cleanup queue entry or an unreferenced rollback upload
    EXECUTE $pol$
      CREATE POLICY "sk_cargo_storage_delete"
      ON storage.objects FOR DELETE
      TO authenticated
      USING (
        bucket_id = 'parcel-photos'
        AND public.can_delete_storage_object(name)
      )
    $pol$;
  END IF;
END $$;

-- ============================================================================
-- READ-ONLY VERIFICATION QUERIES (Run after applying above to confirm install):
--
-- 1. Confirm all 9 RPCs exist with expected security types:
-- SELECT routine_name, security_type
-- FROM information_schema.routines
-- WHERE routine_schema = 'public'
--   AND routine_name IN (
--     'rpc_parcels_page', 'rpc_boxes_page', 'rpc_couriers_page',
--     'rpc_customers_page', 'rpc_admin_kpis',
--     'rpc_load_box_to_courier', 'rpc_unload_box_from_courier',
--     'rpc_delete_box', 'rpc_delete_courier'
--   )
-- ORDER BY routine_name;
--
-- 2. Confirm authenticated no longer has INSERT on status_history or writes on box_items/courier_loose_items:
-- SELECT table_name, privilege_type
-- FROM information_schema.role_table_grants
-- WHERE grantee = 'authenticated'
--   AND table_schema = 'public'
--   AND table_name IN ('status_history', 'box_items', 'courier_loose_items', 'parcel_photos', 'box_photos', 'courier_photos')
-- ORDER BY table_name, privilege_type;
--
-- 3. Confirm tightened storage.objects policies (SELECT, INSERT, DELETE — no UPDATE):
-- SELECT policyname, cmd
-- FROM pg_policies
-- WHERE schemaname = 'storage' AND tablename = 'objects'
--   AND policyname LIKE 'sk_cargo_storage_%'
-- ORDER BY policyname;
-- ============================================================================
