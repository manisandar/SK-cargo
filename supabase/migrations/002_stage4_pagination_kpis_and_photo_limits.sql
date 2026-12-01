-- ============================================================================
-- SK CARGO — STAGE 4 MIGRATION: SERVER-SIDE POSTGRES PAGINATION, ADMIN KPIs,
--            AND PHOTO INTEGRITY & COUNT LIMIT TRIGGERS
--
-- LABEL: CHANGE (Adds/replaces SECURITY INVOKER read RPCs and photo validation
--               triggers. Does NOT drop tables or delete operational data.)
--
-- BEFORE RUNNING IN PRODUCTION:
--   1. Verify a recent database backup (Supabase Dashboard -> Database -> Backups
--      or Export CSV from Admin Dashboard).
--   2. Paste and run this script ONCE in Supabase Dashboard -> SQL Editor.
--   3. Run the READ-ONLY verification query at the bottom to confirm all 5 RPCs
--      and 3 photo triggers are installed.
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
-- 6. SERVER-SIDE PHOTO STORAGE LIMITS & RECORD-LEVEL INTEGRITY TRIGGERS (D1/D2)
-- ----------------------------------------------------------------------------

-- 6a. Parcel photos: max 12 per parcel, valid storage path prefix, no path traversal
CREATE OR REPLACE FUNCTION public.trg_validate_parcel_photo()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
  v_count integer;
BEGIN
  IF NEW.storage_path IS NULL OR btrim(NEW.storage_path) = '' THEN
    RAISE EXCEPTION 'Photo storage_path cannot be empty.';
  END IF;

  IF strpos(NEW.storage_path, '..') > 0 OR left(NEW.storage_path, 8) <> 'parcels/' THEN
    RAISE EXCEPTION 'Invalid parcel photo storage path.';
  END IF;

  IF NEW.thumbnail_path IS NOT NULL AND btrim(NEW.thumbnail_path) <> '' THEN
    IF strpos(NEW.thumbnail_path, '..') > 0 OR left(NEW.thumbnail_path, 8) <> 'parcels/' THEN
      RAISE EXCEPTION 'Invalid parcel photo thumbnail path.';
    END IF;
  END IF;

  SELECT COUNT(*) INTO v_count
  FROM public.parcel_photos
  WHERE parcel_id = NEW.parcel_id;

  IF v_count >= 12 THEN
    RAISE EXCEPTION 'Maximum 12 photos allowed per parcel.';
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_parcel_photos_validate ON public.parcel_photos;
CREATE TRIGGER trg_parcel_photos_validate
BEFORE INSERT ON public.parcel_photos
FOR EACH ROW
EXECUTE FUNCTION public.trg_validate_parcel_photo();

-- 6b. Box photos: max 10 per box, valid storage path prefix, locked while box is on a courier
CREATE OR REPLACE FUNCTION public.trg_validate_box_photo()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
  v_box RECORD;
  v_count integer;
  v_box_id uuid;
BEGIN
  v_box_id := CASE WHEN TG_OP = 'DELETE' THEN OLD.box_id ELSE NEW.box_id END;

  SELECT id, status, courier_id INTO v_box
  FROM public.boxes
  WHERE id = v_box_id;

  IF FOUND AND (v_box.courier_id IS NOT NULL OR v_box.status <> 'active') THEN
    RAISE EXCEPTION 'Cannot modify photos of a Big Box while loaded on a courier truck.';
  END IF;

  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;

  IF NEW.storage_path IS NULL OR btrim(NEW.storage_path) = '' THEN
    RAISE EXCEPTION 'Photo storage_path cannot be empty.';
  END IF;

  IF strpos(NEW.storage_path, '..') > 0 OR left(NEW.storage_path, 6) <> 'boxes/' THEN
    RAISE EXCEPTION 'Invalid box photo storage path.';
  END IF;

  IF NEW.thumbnail_path IS NOT NULL AND btrim(NEW.thumbnail_path) <> '' THEN
    IF strpos(NEW.thumbnail_path, '..') > 0 OR left(NEW.thumbnail_path, 6) <> 'boxes/' THEN
      RAISE EXCEPTION 'Invalid box photo thumbnail path.';
    END IF;
  END IF;

  SELECT COUNT(*) INTO v_count
  FROM public.box_photos
  WHERE box_id = NEW.box_id;

  IF v_count >= 10 THEN
    RAISE EXCEPTION 'Maximum 10 photos allowed per Big Box.';
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_box_photos_validate ON public.box_photos;
CREATE TRIGGER trg_box_photos_validate
BEFORE INSERT OR DELETE ON public.box_photos
FOR EACH ROW
EXECUTE FUNCTION public.trg_validate_box_photo();

-- 6c. Courier photos: max 10 per courier, valid path prefix, delivered couriers admin-only
CREATE OR REPLACE FUNCTION public.trg_validate_courier_photo()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
  v_courier RECORD;
  v_count integer;
  v_courier_id uuid;
BEGIN
  v_courier_id := CASE WHEN TG_OP = 'DELETE' THEN OLD.courier_id ELSE NEW.courier_id END;

  SELECT id, status INTO v_courier
  FROM public.couriers
  WHERE id = v_courier_id;

  IF FOUND AND v_courier.status = 'delivered' AND NOT public.is_active_admin() THEN
    RAISE EXCEPTION 'Only Administrators can modify photos on a delivered courier run.';
  END IF;

  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;

  IF NEW.storage_path IS NULL OR btrim(NEW.storage_path) = '' THEN
    RAISE EXCEPTION 'Photo storage_path cannot be empty.';
  END IF;

  IF strpos(NEW.storage_path, '..') > 0 OR left(NEW.storage_path, 9) <> 'couriers/' THEN
    RAISE EXCEPTION 'Invalid courier photo storage path.';
  END IF;

  IF NEW.thumbnail_path IS NOT NULL AND btrim(NEW.thumbnail_path) <> '' THEN
    IF strpos(NEW.thumbnail_path, '..') > 0 OR left(NEW.thumbnail_path, 9) <> 'couriers/' THEN
      RAISE EXCEPTION 'Invalid courier photo thumbnail path.';
    END IF;
  END IF;

  SELECT COUNT(*) INTO v_count
  FROM public.courier_photos
  WHERE courier_id = NEW.courier_id;

  IF v_count >= 10 THEN
    RAISE EXCEPTION 'Maximum 10 photos allowed per courier truck.';
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_courier_photos_validate ON public.courier_photos;
CREATE TRIGGER trg_courier_photos_validate
BEFORE INSERT OR DELETE ON public.courier_photos
FOR EACH ROW
EXECUTE FUNCTION public.trg_validate_courier_photo();

-- ============================================================================
-- READ-ONLY VERIFICATION QUERY (Run after applying above to confirm install):
--
-- SELECT routine_name, security_type
-- FROM information_schema.routines
-- WHERE routine_schema = 'public'
--   AND routine_name IN (
--     'rpc_parcels_page', 'rpc_boxes_page', 'rpc_couriers_page',
--     'rpc_customers_page', 'rpc_admin_kpis'
--   )
-- ORDER BY routine_name;
--
-- SELECT trigger_name, event_object_table
-- FROM information_schema.triggers
-- WHERE trigger_schema = 'public'
--   AND trigger_name IN (
--     'trg_parcel_photos_validate', 'trg_box_photos_validate', 'trg_courier_photos_validate'
--   )
-- ORDER BY trigger_name;
-- ============================================================================
