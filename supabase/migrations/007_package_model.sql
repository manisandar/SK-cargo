-- 007: package model (item lines inside a package), box weight / size, border towns,
-- size word, audit labels for deleted records, and dashboard / list functions that use them.
--
-- A package (parcel_items row) is one carton: qty is always 1 for new data, weight_kg is its
-- measured weight. It may hold item lines in `contents`:
--   [{"id": uuid, "name": text, "qty": int, "weight_per_piece_kg": numeric|null}, ...]
-- A box_items / courier_loose_items row holds either the whole package (content_id NULL, qty 1)
-- or `qty` pieces of one item line (content_id = the line id).
-- Run 008_convert_packages.sql right after this file to convert older rows (qty > 1).

BEGIN;

-- ---------------------------------------------------------------------------
-- 1. Columns
-- ---------------------------------------------------------------------------
ALTER TABLE public.parcel_items
  ADD COLUMN IF NOT EXISTS contents jsonb NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS reweigh_kg numeric NULL,
  ADD COLUMN IF NOT EXISTS size_note text NULL;

DO $$ BEGIN
  ALTER TABLE public.parcel_items ADD CONSTRAINT parcel_items_contents_array CHECK (jsonb_typeof(contents) = 'array');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE public.parcel_items ADD CONSTRAINT parcel_items_reweigh_kg_check CHECK (reweigh_kg IS NULL OR reweigh_kg >= 0);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

ALTER TABLE public.box_items ADD COLUMN IF NOT EXISTS content_id uuid NULL;
ALTER TABLE public.courier_loose_items ADD COLUMN IF NOT EXISTS content_id uuid NULL;
ALTER TABLE public.parcel_photos ADD COLUMN IF NOT EXISTS content_id uuid NULL;

ALTER TABLE public.boxes
  ADD COLUMN IF NOT EXISTS weight_kg numeric NULL,
  ADD COLUMN IF NOT EXISTS length_cm numeric NULL,
  ADD COLUMN IF NOT EXISTS width_cm numeric NULL,
  ADD COLUMN IF NOT EXISTS height_cm numeric NULL,
  ADD COLUMN IF NOT EXISTS size_note text NULL;

ALTER TABLE public.couriers
  ADD COLUMN IF NOT EXISTS checkpoint text NULL,
  ADD COLUMN IF NOT EXISTS checkpoint_at timestamptz NULL;
DO $$ BEGIN
  ALTER TABLE public.couriers ADD CONSTRAINT couriers_checkpoint_check
    CHECK (checkpoint IS NULL OR checkpoint IN ('ranong', 'mae_sot', 'payathonzu'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

ALTER TABLE public.status_history ADD COLUMN IF NOT EXISTS entity_label text NULL;
ALTER TABLE public.status_history DROP CONSTRAINT IF EXISTS status_history_entity_type_check;
ALTER TABLE public.status_history ADD CONSTRAINT status_history_entity_type_check
  CHECK (entity_type = ANY (ARRAY['parcel', 'box', 'courier', 'customer', 'staff']));

CREATE INDEX IF NOT EXISTS box_items_parcel_item_idx ON public.box_items (parcel_item_id);
CREATE INDEX IF NOT EXISTS courier_loose_items_parcel_item_idx ON public.courier_loose_items (parcel_item_id);

-- ---------------------------------------------------------------------------
-- 2. Shared views: where every package / item line is, and what it weighs
-- ---------------------------------------------------------------------------

-- One row per box / truck entry, with the place it is at.
-- place: packed (box in the warehouse or on a Loading truck), in_transit, in_ygn, delivered.
CREATE OR REPLACE VIEW public.v_links WITH (security_invoker = true) AS
SELECT
  'box'::text AS kind,
  bi.id AS link_id,
  bi.box_id AS container_id,
  bi.parcel_id,
  bi.parcel_item_id,
  bi.content_id,
  bi.qty,
  b.courier_id AS truck_id,
  CASE
    WHEN c.id IS NOT NULL THEN CASE WHEN c.status = 'draft' THEN 'packed' ELSE c.status END
    ELSE CASE WHEN b.status = 'active' THEN 'packed' ELSE b.status END
  END AS place
FROM public.box_items bi
JOIN public.boxes b ON b.id = bi.box_id
LEFT JOIN public.couriers c ON c.id = b.courier_id
UNION ALL
SELECT
  'courier'::text,
  li.id,
  li.courier_id,
  li.parcel_id,
  li.parcel_item_id,
  li.content_id,
  li.qty,
  li.courier_id,
  CASE WHEN c.status = 'draft' THEN 'packed' ELSE c.status END
FROM public.courier_loose_items li
JOIN public.couriers c ON c.id = li.courier_id;

-- Per package: is it still here (stored 0/1), where else is it, and the kg left in it.
CREATE OR REPLACE VIEW public.v_item_states WITH (security_invoker = true) AS
WITH lk AS (
  SELECT
    l.*,
    CASE WHEN l.content_id IS NULL THEN NULL ELSE ROUND(l.qty * COALESCE((
      SELECT NULLIF(e->>'weight_per_piece_kg', '')::numeric
      FROM jsonb_array_elements(pi.contents) e
      WHERE e->>'id' = l.content_id::text
      LIMIT 1
    ), 0), 2) END AS line_kg
  FROM public.v_links l
  JOIN public.parcel_items pi ON pi.id = l.parcel_item_id
),
agg AS (
  SELECT
    parcel_item_id,
    bool_or(content_id IS NULL) AS whole_moved,
    bool_or(content_id IS NOT NULL) AS opened,
    COALESCE(SUM(line_kg), 0) AS moved_kg,
    bool_or(place = 'packed') AS any_packed,
    bool_or(place IN ('in_transit', 'in_ygn')) AS any_transit,
    bool_or(place = 'delivered') AS any_delivered
  FROM lk
  GROUP BY parcel_item_id
),
line_moved AS (
  SELECT parcel_item_id, content_id, SUM(qty) AS moved
  FROM lk
  WHERE content_id IS NOT NULL
  GROUP BY parcel_item_id, content_id
)
SELECT
  pi.id AS parcel_item_id,
  pi.parcel_id,
  COALESCE(pi.weight_kg, 0) AS weight_kg,
  COALESCE(a.whole_moved, false) AS whole_moved,
  COALESCE(a.opened, false) AS opened,
  ROUND(GREATEST(0, COALESCE(pi.weight_kg, 0) - COALESCE(a.moved_kg, 0)), 2) AS remaining_kg,
  CASE
    WHEN p.status IN ('to_be_returned', 'returned') THEN 0
    WHEN COALESCE(a.whole_moved, false) THEN 0
    WHEN jsonb_array_length(pi.contents) > 0 AND COALESCE(a.opened, false) AND NOT EXISTS (
      SELECT 1
      FROM jsonb_array_elements(pi.contents) e
      WHERE COALESCE((e->>'qty')::int, 0) > COALESCE((
        SELECT m.moved FROM line_moved m
        WHERE m.parcel_item_id = pi.id AND m.content_id::text = e->>'id'
      ), 0)
    ) THEN 0
    ELSE 1
  END AS stored,
  CASE WHEN COALESCE(a.any_packed, false) THEN 1 ELSE 0 END AS packed,
  CASE WHEN COALESCE(a.any_transit, false) THEN 1 ELSE 0 END AS in_transit,
  CASE WHEN COALESCE(a.any_delivered, false) THEN 1 ELSE 0 END AS delivered
FROM public.parcel_items pi
JOIN public.parcels p ON p.id = pi.parcel_id
LEFT JOIN agg a ON a.parcel_item_id = pi.id;

-- What each entry weighs: pieces of a line = pieces x kg each; a whole package = the kg left in it.
CREATE OR REPLACE VIEW public.v_link_weights WITH (security_invoker = true) AS
SELECT
  l.*,
  CASE
    WHEN l.content_id IS NULL THEN s.remaining_kg
    ELSE ROUND(l.qty * COALESCE((
      SELECT NULLIF(e->>'weight_per_piece_kg', '')::numeric
      FROM jsonb_array_elements(pi.contents) e
      WHERE e->>'id' = l.content_id::text
      LIMIT 1
    ), 0), 2)
  END AS weight_kg
FROM public.v_links l
JOIN public.parcel_items pi ON pi.id = l.parcel_item_id
JOIN public.v_item_states s ON s.parcel_item_id = l.parcel_item_id;

-- Box weight: the scale reading if weighed, else what is inside.
CREATE OR REPLACE VIEW public.v_box_weights WITH (security_invoker = true) AS
SELECT
  b.id AS box_id,
  b.courier_id,
  b.status,
  COUNT(w.link_id) AS links_count,
  ROUND(COALESCE(SUM(w.weight_kg), 0), 2) AS contents_kg,
  ROUND(CASE WHEN COALESCE(b.weight_kg, 0) > 0 THEN b.weight_kg ELSE COALESCE(SUM(w.weight_kg), 0) END, 2) AS total_kg,
  COALESCE(b.weight_kg, 0) > 0 AS weighed
FROM public.boxes b
LEFT JOIN public.v_link_weights w ON w.kind = 'box' AND w.container_id = b.id
GROUP BY b.id, b.courier_id, b.status, b.weight_kg;

REVOKE ALL ON public.v_links, public.v_item_states, public.v_link_weights, public.v_box_weights FROM anon;
GRANT SELECT ON public.v_links, public.v_item_states, public.v_link_weights, public.v_box_weights TO authenticated;

-- ---------------------------------------------------------------------------
-- 3. Parcel status from the package model
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public._recompute_parcel_statuses(p_parcel_ids uuid[], p_note text)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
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
      COALESCE(SUM(s.stored), 0) AS stored,
      COALESCE(SUM(s.packed), 0) AS packed,
      COALESCE(SUM(s.in_transit), 0) AS in_transit,
      COALESCE(SUM(s.delivered), 0) AS delivered
    FROM public.parcels p
    LEFT JOIN public.v_item_states s ON s.parcel_id = p.id
    WHERE p.id = ANY(p_parcel_ids)
      AND p.status NOT IN ('to_be_returned', 'returned')
    GROUP BY p.id, p.status
  LOOP
    IF v_rec.stored = 0 AND v_rec.packed = 0 AND v_rec.in_transit = 0 AND v_rec.delivered > 0 THEN
      v_next_status := 'delivered';
    ELSIF v_rec.in_transit > 0 THEN
      v_next_status := 'in_transit';
    ELSIF v_rec.packed > 0 THEN
      v_next_status := 'packed';
    ELSE
      v_next_status := 'stored';
    END IF;

    IF v_next_status IS DISTINCT FROM v_rec.old_status THEN
      UPDATE public.parcels SET status = v_next_status WHERE id = v_rec.id;
      INSERT INTO public.status_history (id, entity_type, entity_id, from_status, to_status, note, changed_by, changed_at)
      VALUES (gen_random_uuid(), 'parcel', v_rec.id, v_rec.old_status, v_next_status, p_note, v_actor, now());
    END IF;
  END LOOP;
END;
$function$;

REVOKE ALL ON FUNCTION public._recompute_parcel_statuses(uuid[], text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public._recompute_parcel_statuses(uuid[], text) FROM authenticated, anon;

-- ---------------------------------------------------------------------------
-- 4. Moving packages / item pieces into boxes and onto trucks
-- ---------------------------------------------------------------------------

-- Raises if the package (p_content_id NULL) or p_qty pieces of the item line are not in the warehouse.
-- Returns a short note for the log, e.g. "4 x Shirts from Clothes".
CREATE OR REPLACE FUNCTION public._move_check(p_item_id uuid, p_content_id uuid, p_qty integer)
 RETURNS text
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_item record;
  v_state record;
  v_line jsonb;
  v_moved integer;
  v_stored integer;
  v_pkg text;
  v_line_name text;
BEGIN
  SELECT id, item_name, item_index, contents INTO v_item FROM public.parcel_items WHERE id = p_item_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'Package not found.'; END IF;
  v_pkg := COALESCE(NULLIF(btrim(v_item.item_name), ''), 'Package ' || v_item.item_index);
  SELECT * INTO v_state FROM public.v_item_states WHERE parcel_item_id = p_item_id;

  IF p_content_id IS NULL THEN
    IF COALESCE(v_state.stored, 0) < 1 THEN
      RAISE EXCEPTION '% is no longer in the warehouse.', v_pkg;
    END IF;
    RETURN format('package %s', v_pkg);
  END IF;

  SELECT e INTO v_line FROM jsonb_array_elements(v_item.contents) e WHERE e->>'id' = p_content_id::text LIMIT 1;
  IF v_line IS NULL THEN RAISE EXCEPTION 'Item not found in this package.'; END IF;
  v_line_name := COALESCE(NULLIF(btrim(v_line->>'name'), ''), v_pkg);

  SELECT COALESCE(SUM(qty), 0) INTO v_moved
  FROM public.v_links WHERE parcel_item_id = p_item_id AND content_id = p_content_id;
  v_stored := CASE WHEN v_state.whole_moved THEN 0 ELSE GREATEST(0, COALESCE((v_line->>'qty')::int, 0) - v_moved) END;
  IF p_qty IS NULL OR p_qty < 1 OR p_qty > v_stored THEN
    RAISE EXCEPTION 'Only % pcs of % left in the warehouse.', v_stored, v_line_name;
  END IF;
  RETURN format('%s x %s from %s', p_qty, COALESCE(NULLIF(btrim(v_line->>'name'), ''), 'items'), v_pkg);
END;
$function$;

-- Keep one entry per package where possible (same rule as the app):
-- a whole-package entry absorbs item lines of that package in the same box / truck; and when every
-- item line is fully in this one box / truck with nothing of the package anywhere else, the lines
-- become one whole-package entry.
CREATE OR REPLACE FUNCTION public._consolidate_package(p_kind text, p_container uuid, p_item_id uuid)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_has_whole boolean;
  v_elsewhere integer;
  v_contents jsonb;
  v_keep uuid;
  v_all_here boolean;
BEGIN
  IF p_kind = 'box' THEN
    SELECT EXISTS (SELECT 1 FROM public.box_items WHERE box_id = p_container AND parcel_item_id = p_item_id AND content_id IS NULL)
    INTO v_has_whole;
    IF v_has_whole THEN
      DELETE FROM public.box_items WHERE box_id = p_container AND parcel_item_id = p_item_id AND content_id IS NOT NULL;
      RETURN;
    END IF;
  ELSE
    SELECT EXISTS (SELECT 1 FROM public.courier_loose_items WHERE courier_id = p_container AND parcel_item_id = p_item_id AND content_id IS NULL)
    INTO v_has_whole;
    IF v_has_whole THEN
      DELETE FROM public.courier_loose_items WHERE courier_id = p_container AND parcel_item_id = p_item_id AND content_id IS NOT NULL;
      RETURN;
    END IF;
  END IF;

  SELECT COUNT(*) INTO v_elsewhere
  FROM public.v_links
  WHERE parcel_item_id = p_item_id AND NOT (kind = p_kind AND container_id = p_container);
  IF v_elsewhere > 0 THEN RETURN; END IF;

  SELECT contents INTO v_contents FROM public.parcel_items WHERE id = p_item_id;
  IF v_contents IS NULL OR jsonb_array_length(v_contents) = 0 THEN RETURN; END IF;

  SELECT NOT EXISTS (
    SELECT 1 FROM jsonb_array_elements(v_contents) e
    WHERE COALESCE((e->>'qty')::int, 0) > COALESCE((
      SELECT SUM(l.qty) FROM public.v_links l
      WHERE l.parcel_item_id = p_item_id AND l.kind = p_kind AND l.container_id = p_container AND l.content_id::text = e->>'id'
    ), 0)
  ) INTO v_all_here;
  IF NOT v_all_here THEN RETURN; END IF;

  IF p_kind = 'box' THEN
    SELECT id INTO v_keep FROM public.box_items WHERE box_id = p_container AND parcel_item_id = p_item_id ORDER BY created_at LIMIT 1;
    IF v_keep IS NULL THEN RETURN; END IF;
    UPDATE public.box_items SET content_id = NULL, qty = 1 WHERE id = v_keep;
    DELETE FROM public.box_items WHERE box_id = p_container AND parcel_item_id = p_item_id AND id <> v_keep;
  ELSE
    SELECT id INTO v_keep FROM public.courier_loose_items WHERE courier_id = p_container AND parcel_item_id = p_item_id ORDER BY created_at LIMIT 1;
    IF v_keep IS NULL THEN RETURN; END IF;
    UPDATE public.courier_loose_items SET content_id = NULL, qty = 1 WHERE id = v_keep;
    DELETE FROM public.courier_loose_items WHERE courier_id = p_container AND parcel_item_id = p_item_id AND id <> v_keep;
  END IF;
END;
$function$;

REVOKE ALL ON FUNCTION public._move_check(uuid, uuid, integer) FROM PUBLIC, authenticated, anon;
REVOKE ALL ON FUNCTION public._consolidate_package(text, uuid, uuid) FROM PUBLIC, authenticated, anon;

DROP FUNCTION IF EXISTS public.rpc_pack_item_to_box(uuid, uuid, uuid, integer);
CREATE OR REPLACE FUNCTION public.rpc_pack_item_to_box(
  p_box_id uuid, p_parcel_id uuid, p_parcel_item_id uuid, p_qty integer, p_content_id uuid DEFAULT NULL
)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_box record;
  v_parcel record;
  v_item record;
  v_note text;
  v_existing record;
BEGIN
  IF NOT public.is_active_staff() THEN
    RAISE EXCEPTION 'Permission denied: Active staff account required.';
  END IF;

  PERFORM set_config('sk_cargo.trusted_rpc', '1', true);

  SELECT id, box_code, status, courier_id INTO v_box FROM public.boxes WHERE id = p_box_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Big box not found.'; END IF;
  IF v_box.courier_id IS NOT NULL OR v_box.status <> 'active' THEN
    RAISE EXCEPTION 'Cannot modify a big box while loaded on a courier truck. Unload it from the courier first.';
  END IF;

  SELECT id, status INTO v_parcel FROM public.parcels WHERE id = p_parcel_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Parcel not found.'; END IF;
  IF v_parcel.status IN ('to_be_returned', 'returned', 'delivered') THEN
    RAISE EXCEPTION 'Cannot pack a parcel with status "%".', v_parcel.status;
  END IF;

  SELECT id, parcel_id INTO v_item FROM public.parcel_items WHERE id = p_parcel_item_id FOR UPDATE;
  IF NOT FOUND OR v_item.parcel_id <> p_parcel_id THEN
    RAISE EXCEPTION 'Package item not found for this parcel.';
  END IF;

  v_note := public._move_check(p_parcel_item_id, p_content_id, CASE WHEN p_content_id IS NULL THEN 1 ELSE p_qty END);

  IF p_content_id IS NULL THEN
    INSERT INTO public.box_items (box_id, parcel_id, parcel_item_id, qty, content_id)
    VALUES (p_box_id, p_parcel_id, p_parcel_item_id, 1, NULL);
  ELSE
    SELECT id, qty INTO v_existing FROM public.box_items
    WHERE box_id = p_box_id AND parcel_item_id = p_parcel_item_id AND content_id = p_content_id FOR UPDATE;
    IF FOUND THEN
      UPDATE public.box_items SET qty = v_existing.qty + p_qty WHERE id = v_existing.id;
    ELSE
      INSERT INTO public.box_items (box_id, parcel_id, parcel_item_id, qty, content_id)
      VALUES (p_box_id, p_parcel_id, p_parcel_item_id, p_qty, p_content_id);
    END IF;
  END IF;

  PERFORM public._consolidate_package('box', p_box_id, p_parcel_item_id);
  -- The contents changed, so an old scale reading is wrong now
  UPDATE public.boxes SET weight_kg = NULL WHERE id = p_box_id AND weight_kg IS NOT NULL;

  PERFORM public._recompute_parcel_statuses(ARRAY[p_parcel_id], format('Packed %s into %s', v_note, v_box.box_code));
END;
$function$;

REVOKE ALL ON FUNCTION public.rpc_pack_item_to_box(uuid, uuid, uuid, integer, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.rpc_pack_item_to_box(uuid, uuid, uuid, integer, uuid) TO authenticated;

DROP FUNCTION IF EXISTS public.rpc_load_loose_item_to_courier(uuid, uuid, uuid, integer);
CREATE OR REPLACE FUNCTION public.rpc_load_loose_item_to_courier(
  p_courier_id uuid, p_parcel_id uuid, p_parcel_item_id uuid, p_qty integer, p_content_id uuid DEFAULT NULL
)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_courier record;
  v_parcel record;
  v_item record;
  v_note text;
  v_existing record;
BEGIN
  IF NOT public.is_active_staff() THEN
    RAISE EXCEPTION 'Permission denied: Active staff account required.';
  END IF;

  PERFORM set_config('sk_cargo.trusted_rpc', '1', true);

  SELECT id, status, truck_no INTO v_courier FROM public.couriers WHERE id = p_courier_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Courier not found.'; END IF;
  IF v_courier.status <> 'draft' THEN
    RAISE EXCEPTION 'Can only load cargo while courier is in Loading (draft) status.';
  END IF;

  SELECT id, status INTO v_parcel FROM public.parcels WHERE id = p_parcel_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Parcel not found.'; END IF;
  IF v_parcel.status IN ('to_be_returned', 'returned', 'delivered') THEN
    RAISE EXCEPTION 'Cannot load a parcel with status "%".', v_parcel.status;
  END IF;

  SELECT id, parcel_id INTO v_item FROM public.parcel_items WHERE id = p_parcel_item_id FOR UPDATE;
  IF NOT FOUND OR v_item.parcel_id <> p_parcel_id THEN
    RAISE EXCEPTION 'Package item not found for this parcel.';
  END IF;

  v_note := public._move_check(p_parcel_item_id, p_content_id, CASE WHEN p_content_id IS NULL THEN 1 ELSE p_qty END);

  IF p_content_id IS NULL THEN
    INSERT INTO public.courier_loose_items (courier_id, parcel_id, parcel_item_id, qty, content_id)
    VALUES (p_courier_id, p_parcel_id, p_parcel_item_id, 1, NULL);
  ELSE
    SELECT id, qty INTO v_existing FROM public.courier_loose_items
    WHERE courier_id = p_courier_id AND parcel_item_id = p_parcel_item_id AND content_id = p_content_id FOR UPDATE;
    IF FOUND THEN
      UPDATE public.courier_loose_items SET qty = v_existing.qty + p_qty WHERE id = v_existing.id;
    ELSE
      INSERT INTO public.courier_loose_items (courier_id, parcel_id, parcel_item_id, qty, content_id)
      VALUES (p_courier_id, p_parcel_id, p_parcel_item_id, p_qty, p_content_id);
    END IF;
  END IF;

  PERFORM public._consolidate_package('courier', p_courier_id, p_parcel_item_id);

  PERFORM public._recompute_parcel_statuses(ARRAY[p_parcel_id], format('Loaded %s onto %s', v_note, v_courier.truck_no));
END;
$function$;

REVOKE ALL ON FUNCTION public.rpc_load_loose_item_to_courier(uuid, uuid, uuid, integer, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.rpc_load_loose_item_to_courier(uuid, uuid, uuid, integer, uuid) TO authenticated;

CREATE OR REPLACE FUNCTION public.rpc_unpack_item_from_box(p_box_id uuid, p_box_item_id uuid)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_box record;
  v_row record;
BEGIN
  IF NOT public.is_active_staff() THEN
    RAISE EXCEPTION 'Permission denied: Active staff account required.';
  END IF;

  PERFORM set_config('sk_cargo.trusted_rpc', '1', true);

  SELECT id, box_code, status, courier_id INTO v_box FROM public.boxes WHERE id = p_box_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Big box not found.'; END IF;
  IF v_box.courier_id IS NOT NULL OR v_box.status <> 'active' THEN
    RAISE EXCEPTION 'Cannot modify a big box while loaded on a courier truck. Unload it from the courier first.';
  END IF;

  SELECT id, parcel_id, qty, content_id INTO v_row FROM public.box_items WHERE id = p_box_item_id AND box_id = p_box_id FOR UPDATE;
  IF NOT FOUND THEN RETURN; END IF;

  DELETE FROM public.box_items WHERE id = v_row.id;
  UPDATE public.boxes SET weight_kg = NULL WHERE id = p_box_id AND weight_kg IS NOT NULL;

  PERFORM public._recompute_parcel_statuses(
    ARRAY[v_row.parcel_id],
    CASE WHEN v_row.content_id IS NULL THEN format('Removed a package from %s', v_box.box_code)
         ELSE format('Removed %s pcs from %s', v_row.qty, v_box.box_code) END
  );
END;
$function$;

CREATE OR REPLACE FUNCTION public.rpc_unload_loose_item_from_courier(p_courier_id uuid, p_loose_item_id uuid)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_courier record;
  v_row record;
BEGIN
  IF NOT public.is_active_staff() THEN
    RAISE EXCEPTION 'Permission denied: Active staff account required.';
  END IF;

  PERFORM set_config('sk_cargo.trusted_rpc', '1', true);

  SELECT id, status, truck_no INTO v_courier FROM public.couriers WHERE id = p_courier_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Courier not found.'; END IF;
  IF v_courier.status <> 'draft' THEN
    RAISE EXCEPTION 'Can only unload cargo while courier is in Loading (draft) status.';
  END IF;

  SELECT id, parcel_id, qty, content_id INTO v_row FROM public.courier_loose_items
  WHERE id = p_loose_item_id AND courier_id = p_courier_id FOR UPDATE;
  IF NOT FOUND THEN RETURN; END IF;

  DELETE FROM public.courier_loose_items WHERE id = v_row.id;

  PERFORM public._recompute_parcel_statuses(
    ARRAY[v_row.parcel_id],
    CASE WHEN v_row.content_id IS NULL THEN format('Unloaded a package from %s', v_courier.truck_no)
         ELSE format('Unloaded %s pcs from %s', v_row.qty, v_courier.truck_no) END
  );
END;
$function$;

-- ---------------------------------------------------------------------------
-- 5. Box weight / size
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.rpc_update_box_details(
  p_box_id uuid, p_weight_kg numeric, p_length_cm numeric, p_width_cm numeric, p_height_cm numeric, p_size_note text DEFAULT NULL
)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_box record;
  v_clean_w numeric := CASE WHEN COALESCE(p_weight_kg, 0) > 0 THEN p_weight_kg END;
  v_note text := NULLIF(btrim(COALESCE(p_size_note, '')), '');
BEGIN
  IF NOT public.is_active_staff() THEN
    RAISE EXCEPTION 'Permission denied: Active staff account required.';
  END IF;
  PERFORM set_config('sk_cargo.trusted_rpc', '1', true);

  SELECT b.id, b.box_code, b.courier_id, c.status AS courier_status INTO v_box
  FROM public.boxes b LEFT JOIN public.couriers c ON c.id = b.courier_id
  WHERE b.id = p_box_id FOR UPDATE OF b;
  IF NOT FOUND THEN RAISE EXCEPTION 'Big box not found.'; END IF;
  IF v_box.courier_id IS NOT NULL AND v_box.courier_status <> 'draft' THEN
    RAISE EXCEPTION 'The truck has left: this box is locked.';
  END IF;

  UPDATE public.boxes SET
    weight_kg = v_clean_w,
    length_cm = CASE WHEN v_note IS NULL AND COALESCE(p_length_cm, 0) > 0 THEN p_length_cm END,
    width_cm = CASE WHEN v_note IS NULL AND COALESCE(p_width_cm, 0) > 0 THEN p_width_cm END,
    height_cm = CASE WHEN v_note IS NULL AND COALESCE(p_height_cm, 0) > 0 THEN p_height_cm END,
    size_note = v_note
  WHERE id = p_box_id;

  INSERT INTO public.status_history (id, entity_type, entity_id, from_status, to_status, note, changed_by, changed_at)
  VALUES (gen_random_uuid(), 'box', p_box_id, NULL, 'updated',
    CASE WHEN v_clean_w IS NOT NULL THEN format('Box %s weighed: %s kg', v_box.box_code, v_clean_w)
         ELSE format('Box %s weight / size updated', v_box.box_code) END,
    auth.uid(), now());
END;
$function$;

REVOKE ALL ON FUNCTION public.rpc_update_box_details(uuid, numeric, numeric, numeric, numeric, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.rpc_update_box_details(uuid, numeric, numeric, numeric, numeric, text) TO authenticated;

-- ---------------------------------------------------------------------------
-- 6. Border towns
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.rpc_set_courier_checkpoint(p_courier_id uuid, p_checkpoint text)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_courier record;
  v_to text := NULLIF(btrim(COALESCE(p_checkpoint, '')), '');
BEGIN
  IF NOT public.is_active_staff() THEN
    RAISE EXCEPTION 'Permission denied: Active staff account required.';
  END IF;
  IF v_to IS NOT NULL AND v_to NOT IN ('ranong', 'mae_sot', 'payathonzu') THEN
    RAISE EXCEPTION 'Unknown border town.';
  END IF;
  PERFORM set_config('sk_cargo.trusted_rpc', '1', true);

  SELECT id, status, truck_no, checkpoint INTO v_courier FROM public.couriers WHERE id = p_courier_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Courier not found.'; END IF;
  IF v_courier.status <> 'in_transit' THEN
    RAISE EXCEPTION 'Only a truck in transit can reach a border town.';
  END IF;

  UPDATE public.couriers
  SET checkpoint = v_to, checkpoint_at = CASE WHEN v_to IS NULL THEN NULL ELSE now() END
  WHERE id = p_courier_id;

  INSERT INTO public.status_history (id, entity_type, entity_id, from_status, to_status, note, changed_by, changed_at)
  VALUES (gen_random_uuid(), 'courier', p_courier_id, COALESCE(v_courier.checkpoint, 'in_transit'), COALESCE(v_to, 'in_transit'),
    CASE WHEN v_to IS NULL THEN format('Truck %s back to In Transit', v_courier.truck_no)
         ELSE format('Truck %s reached %s', v_courier.truck_no, initcap(replace(v_to, '_', ' '))) END,
    auth.uid(), now());
END;
$function$;

REVOKE ALL ON FUNCTION public.rpc_set_courier_checkpoint(uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.rpc_set_courier_checkpoint(uuid, text) TO authenticated;

-- ---------------------------------------------------------------------------
-- 7. Remove one untouched package; say which item a photo shows
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.rpc_remove_package(p_item_id uuid)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_item record;
  v_parcel record;
  v_count integer;
  v_pkg text;
BEGIN
  IF NOT public.is_active_staff() THEN
    RAISE EXCEPTION 'Permission denied: Active staff account required.';
  END IF;
  PERFORM set_config('sk_cargo.trusted_rpc', '1', true);

  SELECT id, parcel_id, item_index, item_name, weight_kg INTO v_item FROM public.parcel_items WHERE id = p_item_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Package not found.'; END IF;
  SELECT id, parcel_code, status INTO v_parcel FROM public.parcels WHERE id = v_item.parcel_id FOR UPDATE;
  IF v_parcel.status IN ('to_be_returned', 'returned') AND NOT public.is_active_admin() THEN
    RAISE EXCEPTION 'This parcel is marked for return: only an admin can change it.';
  END IF;
  IF EXISTS (SELECT 1 FROM public.v_links WHERE parcel_item_id = p_item_id) THEN
    RAISE EXCEPTION 'Something from this package is already packed, so it can''t be removed.';
  END IF;
  SELECT COUNT(*) INTO v_count FROM public.parcel_items WHERE parcel_id = v_item.parcel_id;
  IF v_count < 2 THEN
    RAISE EXCEPTION 'A parcel needs at least one package.';
  END IF;
  v_pkg := COALESCE(NULLIF(btrim(v_item.item_name), ''), 'Package ' || v_item.item_index);

  DELETE FROM public.parcel_items WHERE id = p_item_id;
  -- Renumber the rest 1..n
  UPDATE public.parcel_items pi SET item_index = r.n
  FROM (SELECT id, row_number() OVER (ORDER BY item_index, created_at) AS n FROM public.parcel_items WHERE parcel_id = v_item.parcel_id) r
  WHERE pi.id = r.id AND pi.item_index IS DISTINCT FROM r.n;
  UPDATE public.parcels SET
    total_qty = (SELECT COUNT(*) FROM public.parcel_items WHERE parcel_id = v_item.parcel_id),
    total_weight_kg = (SELECT COALESCE(SUM(weight_kg), 0) FROM public.parcel_items WHERE parcel_id = v_item.parcel_id)
  WHERE id = v_item.parcel_id;

  INSERT INTO public.status_history (id, entity_type, entity_id, from_status, to_status, note, entity_label, changed_by, changed_at)
  VALUES (gen_random_uuid(), 'parcel', v_item.parcel_id, v_parcel.status, 'package_removed',
    format('Removed %s (%s kg) from %s', v_pkg, v_item.weight_kg, v_parcel.parcel_code), v_parcel.parcel_code, auth.uid(), now());
END;
$function$;

REVOKE ALL ON FUNCTION public.rpc_remove_package(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.rpc_remove_package(uuid) TO authenticated;

CREATE OR REPLACE FUNCTION public.rpc_set_photo_content(p_photo_id uuid, p_content_id uuid)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_photo record;
BEGIN
  IF NOT public.is_active_staff() THEN
    RAISE EXCEPTION 'Permission denied: Active staff account required.';
  END IF;
  SELECT ph.id, ph.parcel_item_id, p.status, pi.contents INTO v_photo
  FROM public.parcel_photos ph
  JOIN public.parcels p ON p.id = ph.parcel_id
  LEFT JOIN public.parcel_items pi ON pi.id = ph.parcel_item_id
  WHERE ph.id = p_photo_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'Photo not found.'; END IF;
  IF v_photo.status IN ('to_be_returned', 'returned') AND NOT public.is_active_admin() THEN
    RAISE EXCEPTION 'This parcel is marked for return: only an admin can change it.';
  END IF;
  IF p_content_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM jsonb_array_elements(COALESCE(v_photo.contents, '[]'::jsonb)) e WHERE e->>'id' = p_content_id::text
  ) THEN
    RAISE EXCEPTION 'Item not found in this package.';
  END IF;
  -- Only a label: no photo-status lock (the photo trigger guards inserts and deletes, not this column)
  UPDATE public.parcel_photos SET content_id = p_content_id WHERE id = p_photo_id;
END;
$function$;

REVOKE ALL ON FUNCTION public.rpc_set_photo_content(uuid, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.rpc_set_photo_content(uuid, uuid) TO authenticated;


-- ---------------------------------------------------------------------------
-- 8. Truck status clears the border town on Back to Loading; deleted boxes / trucks keep a label;
--    tagging a photo is allowed any time; 30 photos per package
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.rpc_transition_courier_status(p_courier_id uuid, p_to_status text, p_note text DEFAULT NULL::text, p_dispatch_date text DEFAULT NULL::text)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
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
  SET status = p_to_status,
      dispatch_date = v_dispatch_date,
      checkpoint = CASE WHEN p_to_status = 'draft' THEN NULL ELSE checkpoint END,
      checkpoint_at = CASE WHEN p_to_status = 'draft' THEN NULL ELSE checkpoint_at END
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
$function$
;

CREATE OR REPLACE FUNCTION public.rpc_delete_box(p_box_id uuid)
 RETURNS text[]
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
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

  INSERT INTO public.status_history (id, entity_type, entity_id, from_status, to_status, note, changed_by, changed_at, entity_label)
  VALUES (
    gen_random_uuid(),
    'box',
    p_box_id,
    v_box.status,
    'deleted',
    format('Deleted Big Box %s', v_box.box_code),
    v_actor,
    now(),
    v_box.box_code
  );

  RETURN COALESCE(v_photo_paths, ARRAY[]::text[]);
END;
$function$
;

CREATE OR REPLACE FUNCTION public.rpc_delete_courier(p_courier_id uuid)
 RETURNS text[]
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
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

  INSERT INTO public.status_history (id, entity_type, entity_id, from_status, to_status, note, changed_by, changed_at, entity_label)
  VALUES (
    gen_random_uuid(),
    'courier',
    p_courier_id,
    v_courier.status,
    'deleted',
    format('Deleted truck run %s (%s)', v_courier.truck_no, v_courier.courier_code),
    v_actor,
    now(),
    format('%s (%s)', v_courier.truck_no, v_courier.courier_code)
  );

  RETURN COALESCE(v_photo_paths, ARRAY[]::text[]);
END;
$function$
;

CREATE OR REPLACE FUNCTION public.trg_validate_parcel_photo()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'public'
AS $function$
DECLARE
  v_parcel record;
  v_parcel_id uuid;
  v_prefix text;
  v_count integer;
BEGIN
  v_parcel_id := CASE WHEN TG_OP = 'DELETE' THEN OLD.parcel_id ELSE NEW.parcel_id END;

  -- Saying which item a photo shows is only a label: allowed at any time
  IF TG_OP = 'UPDATE'
     AND NEW.parcel_id = OLD.parcel_id
     AND NEW.parcel_item_id IS NOT DISTINCT FROM OLD.parcel_item_id
     AND NEW.storage_path IS NOT DISTINCT FROM OLD.storage_path
     AND NEW.thumbnail_path IS NOT DISTINCT FROM OLD.thumbnail_path THEN
    RETURN NEW;
  END IF;

  SELECT id, status INTO v_parcel
  FROM public.parcels
  WHERE id = v_parcel_id
  FOR UPDATE;

  -- Allow ON DELETE CASCADE when parent parcel itself is already being deleted
  IF NOT FOUND THEN
    IF TG_OP = 'DELETE' THEN
      RETURN OLD;
    END IF;
    RAISE EXCEPTION 'Parent parcel not found.';
  END IF;

  IF v_parcel.status <> 'stored'
     OR EXISTS (SELECT 1 FROM public.box_items WHERE parcel_id = v_parcel_id)
     OR EXISTS (SELECT 1 FROM public.courier_loose_items WHERE parcel_id = v_parcel_id) THEN
    RAISE EXCEPTION 'Parcel photos can only be added or deleted while the parcel is in Stored status.';
  END IF;

  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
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
    AND parcel_item_id IS NOT DISTINCT FROM NEW.parcel_item_id
    AND (TG_OP = 'INSERT' OR id <> NEW.id);

  IF v_count >= 30 THEN
    RAISE EXCEPTION 'Maximum 30 photos allowed per package.';
  END IF;

  RETURN NEW;
END;
$function$
;

-- ---------------------------------------------------------------------------
-- 9. Audit labels for deleted parcels / customers
-- ---------------------------------------------------------------------------
-- Audit rows for deleted parcels and customers, with a readable label (the record itself is gone).
-- RPCs that delete as part of a bigger action (merge, box / truck delete) set sk_cargo.trusted_rpc
-- and write their own rows.
CREATE OR REPLACE FUNCTION public.trg_audit_deleted()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_actor uuid := auth.uid();
  v_label text;
  v_note text;
  v_cust record;
BEGIN
  IF current_setting('sk_cargo.trusted_rpc', true) = '1' OR v_actor IS NULL THEN
    RETURN OLD;
  END IF;

  IF TG_TABLE_NAME = 'parcels' THEN
    SELECT name, code INTO v_cust FROM public.customers WHERE id = OLD.customer_id;
    v_label := OLD.parcel_code;
    v_note := format('Deleted parcel %s%s · %s pkg · %s kg', OLD.parcel_code,
      CASE WHEN v_cust.name IS NOT NULL THEN format(' · %s (%s)', v_cust.name, v_cust.code) ELSE '' END,
      COALESCE(OLD.total_qty, 0), to_char(COALESCE(OLD.total_weight_kg, 0), 'FM999990.00'));
    INSERT INTO public.status_history (id, entity_type, entity_id, from_status, to_status, note, entity_label, changed_by, changed_at)
    VALUES (gen_random_uuid(), 'parcel', OLD.id, OLD.status, 'deleted', v_note, v_label, v_actor, now());
  ELSIF TG_TABLE_NAME = 'customers' THEN
    v_label := format('%s (%s)', OLD.name, OLD.code);
    INSERT INTO public.status_history (id, entity_type, entity_id, from_status, to_status, note, entity_label, changed_by, changed_at)
    VALUES (gen_random_uuid(), 'customer', OLD.id, NULL, 'deleted', format('Deleted customer %s', v_label), v_label, v_actor, now());
  END IF;
  RETURN OLD;
END;
$function$;

DROP TRIGGER IF EXISTS trg_audit_parcels_deleted ON public.parcels;
CREATE TRIGGER trg_audit_parcels_deleted AFTER DELETE ON public.parcels
  FOR EACH ROW EXECUTE FUNCTION public.trg_audit_deleted();
DROP TRIGGER IF EXISTS trg_audit_customers_deleted ON public.customers;
CREATE TRIGGER trg_audit_customers_deleted AFTER DELETE ON public.customers
  FOR EACH ROW EXECUTE FUNCTION public.trg_audit_deleted();

-- ---------------------------------------------------------------------------
-- 10. Parcel list counts in packages (package model)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.rpc_parcels_page(p_date text DEFAULT 'all'::text, p_status text DEFAULT NULL::text, p_search text DEFAULT NULL::text, p_customer_id uuid DEFAULT NULL::uuid, p_limit integer DEFAULT 15, p_offset integer DEFAULT 0, p_tz_offset_minutes integer DEFAULT 0)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE
 SET search_path TO 'public'
AS $function$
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
  item_stats AS (
    SELECT
      pi.parcel_id,
      COUNT(*)::numeric AS items_qty,
      SUM(COALESCE(pi.weight_kg, 0))::numeric AS items_weight,
      SUM(COALESCE(s.stored, 0))::numeric AS stored_qty,
      SUM(COALESCE(s.packed, 0))::numeric AS packed_qty,
      SUM(COALESCE(s.in_transit, 0))::numeric AS in_transit_qty,
      SUM(COALESCE(s.delivered, 0))::numeric AS delivered_qty,
      bool_or(
        v_q <> '' AND (
          strpos(lower(COALESCE(pi.item_name, '')), v_q) > 0
          OR strpos(lower(COALESCE(pi.name_on_parcel, '')), v_q) > 0
          OR EXISTS (SELECT 1 FROM jsonb_array_elements(pi.contents) e WHERE strpos(lower(COALESCE(e->>'name', '')), v_q) > 0)
        )
      ) AS item_text_match
    FROM public.parcel_items pi
    INNER JOIN base_parcels bp ON bp.id = pi.parcel_id
    LEFT JOIN public.v_item_states s ON s.parcel_item_id = pi.id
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
      COALESCE(ist.items_qty, NULLIF(bp.raw_total_qty, 0), 0)::numeric AS total_qty,
      ROUND(COALESCE(NULLIF(bp.raw_total_weight_kg, 0), ist.items_weight, 0)::numeric, 2) AS total_weight_kg,
      COALESCE(ist.stored_qty, CASE WHEN bp.raw_status = 'stored' THEN bp.raw_total_qty ELSE 0 END) AS stored_qty,
      COALESCE(ist.packed_qty, 0) AS packed_qty,
      COALESCE(ist.in_transit_qty, 0) AS in_transit_qty,
      COALESCE(ist.delivered_qty, 0) AS delivered_qty,
      COALESCE(ist.item_text_match, false) AS item_text_match,
      CASE
        WHEN bp.raw_status IN ('to_be_returned', 'returned') THEN bp.raw_status
        WHEN COALESCE(ist.delivered_qty, 0) > 0 AND COALESCE(ist.stored_qty, 0) = 0
             AND COALESCE(ist.packed_qty, 0) = 0 AND COALESCE(ist.in_transit_qty, 0) = 0 THEN 'delivered'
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
$function$
;

-- ---------------------------------------------------------------------------
-- 11. Dashboard numbers (package model, box weights, delivered by delivery day)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.rpc_admin_kpis(p_from_date text DEFAULT NULL::text, p_to_date text DEFAULT NULL::text, p_tz_offset_minutes integer DEFAULT 0)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE
 SET search_path TO 'public'
AS $function$
DECLARE
  v_from text := NULLIF(btrim(COALESCE(p_from_date, '')), '');
  v_to text := NULLIF(btrim(COALESCE(p_to_date, '')), '');
  v_tz integer := COALESCE(p_tz_offset_minutes, 0);
  v_result jsonb;
BEGIN
  WITH item_s AS (
    SELECT s.*, p.status AS parcel_status
    FROM public.v_item_states s
    JOIN public.parcels p ON p.id = s.parcel_id
  ),
  parcel_calc AS (
    SELECT
      p.id,
      p.customer_id,
      p.status,
      to_char((p.received_at::timestamptz AT TIME ZONE 'UTC') - make_interval(mins => v_tz), 'YYYY-MM-DD') AS local_date,
      COALESCE(COUNT(i.parcel_item_id), 0)::numeric AS total_qty,
      COALESCE(SUM(i.weight_kg), 0)::numeric AS total_weight_kg,
      COALESCE(SUM(i.stored), 0)::numeric AS stored_qty,
      COALESCE(SUM(CASE WHEN i.stored = 1 THEN i.remaining_kg ELSE 0 END), 0)::numeric AS stored_kg,
      COALESCE(SUM(i.in_transit), 0)::numeric AS in_transit_qty
    FROM public.parcels p
    LEFT JOIN item_s i ON i.parcel_id = p.id
    GROUP BY p.id, p.customer_id, p.status, p.received_at
  ),
  in_range AS (
    SELECT * FROM parcel_calc
    WHERE (v_from IS NULL OR local_date >= v_from) AND (v_to IS NULL OR local_date <= v_to)
  ),
  -- Day each truck was marked Delivered (latest mark), in local time
  truck_delivered AS (
    SELECT DISTINCT ON (entity_id)
      entity_id AS courier_id,
      to_char((changed_at AT TIME ZONE 'UTC') - make_interval(mins => v_tz), 'YYYY-MM-DD') AS d
    FROM public.status_history
    WHERE entity_type = 'courier' AND to_status = 'delivered'
    ORDER BY entity_id, changed_at DESC
  ),
  -- Delivered counts on the day the truck was marked Delivered, not the day the parcel was received
  delivered_links AS (
    SELECT
      w.parcel_id,
      COALESCE(td.d, pc.local_date) AS d,
      CASE WHEN w.content_id IS NULL THEN 1 ELSE w.qty END AS qty,
      COALESCE(w.weight_kg, 0) AS kg
    FROM public.v_link_weights w
    JOIN parcel_calc pc ON pc.id = w.parcel_id
    LEFT JOIN truck_delivered td ON td.courier_id = w.truck_id
    WHERE w.place = 'delivered' AND pc.status NOT IN ('to_be_returned', 'returned')
  ),
  delivered_in_range AS (
    SELECT * FROM delivered_links
    WHERE (v_from IS NULL OR d >= v_from) AND (v_to IS NULL OR d <= v_to)
  ),
  box_w AS (
    SELECT bw.*, c.status AS courier_status
    FROM public.v_box_weights bw
    LEFT JOIN public.couriers c ON c.id = bw.courier_id
  ),
  loose_w AS (
    SELECT container_id AS courier_id, SUM(COALESCE(weight_kg, 0)) AS kg
    FROM public.v_link_weights WHERE kind = 'courier'
    GROUP BY container_id
  ),
  truck_w AS (
    SELECT c.id, c.status,
      COALESCE((SELECT SUM(b.total_kg) FROM box_w b WHERE b.courier_id = c.id), 0) + COALESCE(l.kg, 0) AS kg
    FROM public.couriers c
    LEFT JOIN loose_w l ON l.courier_id = c.id
  ),
  live_stats AS (
    SELECT
      COUNT(*) FILTER (WHERE status NOT IN ('to_be_returned', 'returned') AND stored_qty > 0)::int AS stored_parcels_count,
      COALESCE(SUM(stored_qty) FILTER (WHERE status NOT IN ('to_be_returned', 'returned')), 0)::int AS stored_pieces,
      COALESCE(SUM(stored_kg) FILTER (WHERE status NOT IN ('to_be_returned', 'returned')), 0) AS stored_items_kg,
      COUNT(*) FILTER (WHERE status NOT IN ('to_be_returned', 'returned') AND (in_transit_qty > 0 OR status = 'in_transit'))::int AS in_transit_parcels_count
    FROM parcel_calc
  ),
  period_stats AS (
    SELECT
      COUNT(*)::int AS intake_count,
      COALESCE(SUM(total_qty), 0)::int AS intake_pieces,
      ROUND(COALESCE(SUM(total_weight_kg), 0), 2) AS intake_weight_kg,
      COUNT(*) FILTER (WHERE status = 'to_be_returned')::int AS to_be_returned_count,
      COALESCE(SUM(total_qty) FILTER (WHERE status = 'to_be_returned'), 0)::int AS to_be_returned_pieces,
      ROUND(COALESCE(SUM(total_weight_kg) FILTER (WHERE status = 'to_be_returned'), 0), 2) AS to_be_returned_weight_kg,
      COUNT(*) FILTER (WHERE status = 'returned')::int AS returned_count,
      COALESCE(SUM(total_qty) FILTER (WHERE status = 'returned'), 0)::int AS returned_pieces,
      ROUND(COALESCE(SUM(total_weight_kg) FILTER (WHERE status = 'returned'), 0), 2) AS returned_weight_kg
    FROM in_range
  ),
  delivered_stats AS (
    SELECT
      COUNT(DISTINCT parcel_id)::int AS delivered_parcels_count,
      COALESCE(SUM(qty), 0)::int AS delivered_pieces,
      ROUND(COALESCE(SUM(kg), 0), 2) AS delivered_weight_kg
    FROM delivered_in_range
  ),
  intake_days AS (
    SELECT local_date AS d,
      COALESCE(SUM(total_qty), 0)::int AS pieces,
      ROUND(COALESCE(SUM(total_weight_kg), 0), 2) AS weight_kg,
      COUNT(*)::int AS lots_count,
      COALESCE(SUM(total_qty) FILTER (WHERE status IN ('to_be_returned', 'returned')), 0)::int AS returned_pieces,
      ROUND(COALESCE(SUM(total_weight_kg) FILTER (WHERE status IN ('to_be_returned', 'returned')), 0), 2) AS returned_weight_kg,
      COUNT(*) FILTER (WHERE status IN ('to_be_returned', 'returned'))::int AS returned_count
    FROM in_range WHERE local_date IS NOT NULL
    GROUP BY local_date
  ),
  delivered_days AS (
    SELECT d,
      COALESCE(SUM(qty), 0)::int AS delivered_pieces,
      ROUND(COALESCE(SUM(kg), 0), 2) AS delivered_weight_kg,
      COUNT(DISTINCT parcel_id)::int AS delivered_lots_count
    FROM delivered_in_range WHERE d IS NOT NULL
    GROUP BY d
  ),
  trends_cte AS (
    SELECT
      COALESCE(i.d, dd.d) AS d,
      COALESCE(i.pieces, 0) AS pieces,
      COALESCE(i.weight_kg, 0) AS weight_kg,
      COALESCE(i.lots_count, 0) AS lots_count,
      COALESCE(dd.delivered_pieces, 0) AS delivered_pieces,
      COALESCE(dd.delivered_weight_kg, 0) AS delivered_weight_kg,
      COALESCE(dd.delivered_lots_count, 0) AS delivered_lots_count,
      COALESCE(i.returned_pieces, 0) AS returned_pieces,
      COALESCE(i.returned_weight_kg, 0) AS returned_weight_kg,
      COALESCE(i.returned_count, 0) AS returned_count
    FROM intake_days i
    FULL OUTER JOIN delivered_days dd ON dd.d = i.d
  ),
  top_cust_cte AS (
    SELECT
      ir.customer_id AS id,
      COALESCE(c.name, 'Customer') AS name,
      COALESCE(c.code, '') AS code,
      COUNT(*)::int AS parcels_count,
      COALESCE(SUM(ir.total_qty), 0)::int AS pieces_count,
      ROUND(COALESCE(SUM(ir.total_weight_kg), 0), 2) AS total_weight_kg
    FROM in_range ir
    LEFT JOIN public.customers c ON c.id = ir.customer_id
    GROUP BY ir.customer_id, c.name, c.code
    ORDER BY 6 DESC, 4 DESC
    LIMIT 20
  )
  SELECT jsonb_build_object(
    'intakeCount', (SELECT intake_count FROM period_stats),
    'intakePieces', (SELECT intake_pieces FROM period_stats),
    'intakeWeightKg', (SELECT intake_weight_kg FROM period_stats),
    'storedParcelsCount', (SELECT stored_parcels_count FROM live_stats),
    'storedPieces', (SELECT stored_pieces FROM live_stats),
    -- Packages still on the shelf + boxes in the warehouse at their box weight
    'storedWeightKg', ROUND((SELECT stored_items_kg FROM live_stats)
      + COALESCE((SELECT SUM(total_kg) FROM box_w WHERE courier_id IS NULL), 0), 2),
    'storedBoxesCount', (SELECT COUNT(*)::int FROM box_w WHERE courier_id IS NULL AND links_count > 0),
    -- Carton kg on top of the items, for weighed boxes still live (warehouse or a truck not yet delivered)
    'packingWeightKg', ROUND(COALESCE((SELECT SUM(total_kg - contents_kg) FROM box_w
      WHERE weighed AND (courier_id IS NULL OR courier_status <> 'delivered')), 0), 2),
    'inTransitParcelsCount', (SELECT in_transit_parcels_count FROM live_stats),
    'inTransitBoxesCount', (SELECT COUNT(*)::int FROM public.boxes WHERE status IN ('in_transit', 'in_ygn')),
    -- Live trucks carry the same box weights, so In transit matches the truck pages
    'inTransitWeightKg', ROUND(COALESCE((SELECT SUM(kg) FROM truck_w WHERE status IN ('in_transit', 'in_ygn')), 0), 2),
    'activeTrucksCount', (SELECT COUNT(*)::int FROM public.couriers WHERE status IN ('in_transit', 'in_ygn')),
    'deliveredParcelsCount', (SELECT delivered_parcels_count FROM delivered_stats),
    'deliveredPieces', (SELECT delivered_pieces FROM delivered_stats),
    'deliveredWeightKg', (SELECT delivered_weight_kg FROM delivered_stats),
    'toBeReturnedCount', (SELECT to_be_returned_count FROM period_stats),
    'toBeReturnedPieces', (SELECT to_be_returned_pieces FROM period_stats),
    'toBeReturnedWeightKg', (SELECT to_be_returned_weight_kg FROM period_stats),
    'returnedCount', (SELECT returned_count FROM period_stats),
    'returnedPieces', (SELECT returned_pieces FROM period_stats),
    'returnedWeightKg', (SELECT returned_weight_kg FROM period_stats),
    'dailyTrends', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
        'date', d,
        'displayDate', to_char(d::date, 'Mon FMDD'),
        'pieces', pieces,
        'weightKg', weight_kg,
        'lotsCount', lots_count,
        'deliveredPieces', delivered_pieces,
        'deliveredWeightKg', delivered_weight_kg,
        'deliveredLotsCount', delivered_lots_count,
        'returnedPieces', returned_pieces,
        'returnedWeightKg', returned_weight_kg,
        'returnedCount', returned_count
      ) ORDER BY d ASC)
      FROM trends_cte
    ), '[]'::jsonb),
    'topCustomers', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
        'id', id, 'name', name, 'code', code,
        'parcelsCount', parcels_count, 'piecesCount', pieces_count, 'totalWeightKg', total_weight_kg
      ) ORDER BY total_weight_kg DESC, parcels_count DESC)
      FROM top_cust_cte
    ), '[]'::jsonb)
  ) INTO v_result;
  RETURN v_result;
END;
$function$;

COMMIT;
