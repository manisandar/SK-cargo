-- ============================================================================
-- SK CARGO — STAGE 1 MIGRATION: PERMISSIONS, IMMUTABLE OWNER, APPEND-ONLY AUDIT,
--            LIFECYCLE GUARDS, MISSING FK INDEXES, AND ATOMIC TRANSACTIONAL RPCs
--
-- LABEL: CHANGE (Modifies RLS policies, grants, triggers, indexes, and functions.
--               Does NOT drop tables or delete any existing operational data.)
--
-- BEFORE RUNNING IN PRODUCTION:
--   1. Take/verify a database backup (Supabase Dashboard -> Database -> Backups
--      or Export CSV from Admin Dashboard).
--   2. Confirm your System Owner row already has `is_owner = true` using the
--      READ-ONLY verification query below first:
--        -- READ-ONLY:
--        SELECT id, email, role, is_owner, is_active FROM public.staff_users WHERE is_owner = true;
--   3. Paste and run this script ONCE in Supabase Dashboard -> SQL Editor.
--   4. Deploy the updated `manage-staff` Edge Function right after.
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1. HARDENED SECURITY-DEFINER ROLE HELPERS (No mutable email fallback!)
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

-- Owner identity is strictly bound to immutable `is_owner = true` (no email check)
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
      AND is_owner = true
  );
$$;

REVOKE ALL ON FUNCTION public.is_active_staff() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.is_active_admin() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.is_system_owner() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.is_active_staff() TO authenticated;
GRANT EXECUTE ON FUNCTION public.is_active_admin() TO authenticated;
GRANT EXECUTE ON FUNCTION public.is_system_owner() TO authenticated;

-- ----------------------------------------------------------------------------
-- 2. IMMUTABLE SYSTEM OWNER & STAFF_USERS LOCKDOWN (S2)
-- ----------------------------------------------------------------------------

-- All staff creation/updates/deletes MUST go through the `manage-staff` Edge Function
REVOKE INSERT, UPDATE, DELETE ON public.staff_users FROM authenticated, anon;
GRANT SELECT ON public.staff_users TO authenticated;

DROP POLICY IF EXISTS "staff_users_update_policy" ON public.staff_users;
DROP POLICY IF EXISTS "staff_users_insert_policy" ON public.staff_users;
DROP POLICY IF EXISTS "staff_users_delete_policy" ON public.staff_users;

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
  )
);

CREATE OR REPLACE FUNCTION public.trg_protect_staff_owner()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.is_owner = true THEN
      RAISE EXCEPTION 'System Owner account cannot be deleted.';
    END IF;
    RETURN OLD;
  END IF;

  IF TG_OP = 'INSERT' THEN
    IF NEW.is_owner = true THEN
      IF EXISTS (SELECT 1 FROM public.staff_users WHERE is_owner = true) THEN
        RAISE EXCEPTION 'A System Owner already exists.';
      END IF;
      NEW.role := 'admin';
      NEW.is_active := true;
    END IF;
    RETURN NEW;
  END IF;

  IF TG_OP = 'UPDATE' THEN
    IF OLD.is_owner = true THEN
      IF NEW.is_owner IS DISTINCT FROM true THEN
        RAISE EXCEPTION 'System Owner status cannot be removed.';
      END IF;
      IF NEW.role <> 'admin' THEN
        RAISE EXCEPTION 'System Owner cannot be demoted from admin.';
      END IF;
      IF NEW.is_active = false THEN
        RAISE EXCEPTION 'System Owner account cannot be deactivated.';
      END IF;
    ELSIF NEW.is_owner = true THEN
      RAISE EXCEPTION 'Cannot escalate an existing account to System Owner.';
    END IF;
    RETURN NEW;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS protect_staff_owner ON public.staff_users;
CREATE TRIGGER protect_staff_owner
BEFORE INSERT OR UPDATE OR DELETE ON public.staff_users
FOR EACH ROW EXECUTE FUNCTION public.trg_protect_staff_owner();

-- ----------------------------------------------------------------------------
-- 3. APPEND-ONLY AUDIT LOG (`status_history`) WITH SERVER-DERIVED ACTOR (S1)
-- ----------------------------------------------------------------------------

REVOKE UPDATE, DELETE ON public.status_history FROM authenticated, anon;
GRANT SELECT, INSERT ON public.status_history TO authenticated;

CREATE OR REPLACE FUNCTION public.trg_status_history_force_actor()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  IF auth.uid() IS NOT NULL THEN
    NEW.changed_by := auth.uid();
    NEW.changed_at := now();
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS status_history_force_actor ON public.status_history;
CREATE TRIGGER status_history_force_actor
BEFORE INSERT ON public.status_history
FOR EACH ROW EXECUTE FUNCTION public.trg_status_history_force_actor();

DROP POLICY IF EXISTS "active_staff_all_status_history" ON public.status_history;
DROP POLICY IF EXISTS "status_history_select_admin" ON public.status_history;
DROP POLICY IF EXISTS "status_history_insert_staff" ON public.status_history;

-- Only active Admins & System Owner can read audit logs
CREATE POLICY "status_history_select_admin"
ON public.status_history FOR SELECT
TO authenticated
USING (public.is_active_admin());

-- Active staff & admins can append audit events; actor is always forced to auth.uid()
CREATE POLICY "status_history_insert_staff"
ON public.status_history FOR INSERT
TO authenticated
WITH CHECK (
  public.is_active_staff()
  AND changed_by = auth.uid()
);

-- ----------------------------------------------------------------------------
-- 4. PER-OPERATION RLS POLICIES ON ALL 11 OPERATIONAL TABLES (S1)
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
    'courier_photos'
  ]
  LOOP
    EXECUTE format('DROP POLICY IF EXISTS "active_staff_all_%I" ON public.%I;', tbl, tbl);
    EXECUTE format('DROP POLICY IF EXISTS "%I_select_staff" ON public.%I;', tbl, tbl);
    EXECUTE format('DROP POLICY IF EXISTS "%I_insert_staff" ON public.%I;', tbl, tbl);
    EXECUTE format('DROP POLICY IF EXISTS "%I_update_staff" ON public.%I;', tbl, tbl);
    EXECUTE format('DROP POLICY IF EXISTS "%I_delete_staff" ON public.%I;', tbl, tbl);

    EXECUTE format(
      'CREATE POLICY "%I_select_staff" ON public.%I FOR SELECT TO authenticated USING (public.is_active_staff());',
      tbl, tbl
    );
    EXECUTE format(
      'CREATE POLICY "%I_insert_staff" ON public.%I FOR INSERT TO authenticated WITH CHECK (public.is_active_staff());',
      tbl, tbl
    );
    EXECUTE format(
      'CREATE POLICY "%I_update_staff" ON public.%I FOR UPDATE TO authenticated USING (public.is_active_staff()) WITH CHECK (public.is_active_staff());',
      tbl, tbl
    );
    EXECUTE format(
      'CREATE POLICY "%I_delete_staff" ON public.%I FOR DELETE TO authenticated USING (public.is_active_staff());',
      tbl, tbl
    );
  END LOOP;
END $$;

-- Tighten initial-state INSERT checks on lifecycle tables
DROP POLICY IF EXISTS "parcels_insert_staff" ON public.parcels;
CREATE POLICY "parcels_insert_staff"
ON public.parcels FOR INSERT
TO authenticated
WITH CHECK (
  public.is_active_staff()
  AND status = 'stored'
);

DROP POLICY IF EXISTS "boxes_insert_staff" ON public.boxes;
CREATE POLICY "boxes_insert_staff"
ON public.boxes FOR INSERT
TO authenticated
WITH CHECK (
  public.is_active_staff()
  AND status = 'active'
  AND courier_id IS NULL
);

DROP POLICY IF EXISTS "couriers_insert_staff" ON public.couriers;
CREATE POLICY "couriers_insert_staff"
ON public.couriers FOR INSERT
TO authenticated
WITH CHECK (
  public.is_active_staff()
  AND status = 'draft'
);

-- ----------------------------------------------------------------------------
-- 5. DATABASE-ENFORCED LIFECYCLE & AUTHORIZATION GUARD TRIGGERS (S1)
-- ----------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.trg_guard_parcel_mutation()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  IF current_setting('sk_cargo.trusted_rpc', true) = '1' THEN
    RETURN NEW;
  END IF;

  -- Delivered parcels cannot be directly mutated or created via direct table writes
  IF OLD.status = 'delivered' OR NEW.status = 'delivered' THEN
    RAISE EXCEPTION 'Delivered parcel status cannot be modified directly.';
  END IF;

  -- Return overrides require Admin via rpc_admin_set_parcel_return_status
  IF OLD.status IN ('to_be_returned', 'returned') OR NEW.status IN ('to_be_returned', 'returned') THEN
    IF NOT public.is_active_admin() THEN
      RAISE EXCEPTION 'Permission denied: Only an Administrator can modify parcel return status.';
    END IF;
  END IF;

  -- Direct client writes cannot arbitrarily jump parcel status to in_transit
  IF NEW.status IS DISTINCT FROM OLD.status AND NEW.status = 'in_transit' THEN
    RAISE EXCEPTION 'Parcel transit status can only be set through courier dispatch.';
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS guard_parcel_mutation ON public.parcels;
CREATE TRIGGER guard_parcel_mutation
BEFORE UPDATE ON public.parcels
FOR EACH ROW EXECUTE FUNCTION public.trg_guard_parcel_mutation();

CREATE OR REPLACE FUNCTION public.trg_guard_parcel_delete()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  IF OLD.status = 'delivered' THEN
    RAISE EXCEPTION 'Cannot delete a delivered parcel.';
  END IF;
  IF EXISTS (SELECT 1 FROM public.box_items WHERE parcel_id = OLD.id)
     OR EXISTS (SELECT 1 FROM public.courier_loose_items WHERE parcel_id = OLD.id) THEN
    RAISE EXCEPTION 'Cannot delete a parcel while pieces are packed in a box or loaded on a truck.';
  END IF;
  RETURN OLD;
END;
$$;

DROP TRIGGER IF EXISTS guard_parcel_delete ON public.parcels;
CREATE TRIGGER guard_parcel_delete
BEFORE DELETE ON public.parcels
FOR EACH ROW EXECUTE FUNCTION public.trg_guard_parcel_delete();

CREATE OR REPLACE FUNCTION public.trg_guard_box_mutation()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
  v_courier_status text;
BEGIN
  IF current_setting('sk_cargo.trusted_rpc', true) = '1' THEN
    RETURN NEW;
  END IF;

  IF OLD.status <> 'active' OR NEW.status <> 'active' THEN
    RAISE EXCEPTION 'Big box transit/delivery status can only be changed via courier transitions.';
  END IF;

  IF NEW.courier_id IS NOT NULL AND NEW.courier_id IS DISTINCT FROM OLD.courier_id THEN
    SELECT status INTO v_courier_status FROM public.couriers WHERE id = NEW.courier_id;
    IF v_courier_status IS NULL OR v_courier_status <> 'draft' THEN
      RAISE EXCEPTION 'Can only load a big box onto a courier in Loading (draft) stage.';
    END IF;
  END IF;

  IF OLD.courier_id IS NOT NULL AND NEW.courier_id IS NULL THEN
    SELECT status INTO v_courier_status FROM public.couriers WHERE id = OLD.courier_id;
    IF v_courier_status IS NOT NULL AND v_courier_status <> 'draft' THEN
      RAISE EXCEPTION 'Can only unload a big box while courier is in Loading (draft) stage.';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS guard_box_mutation ON public.boxes;
CREATE TRIGGER guard_box_mutation
BEFORE UPDATE ON public.boxes
FOR EACH ROW EXECUTE FUNCTION public.trg_guard_box_mutation();

CREATE OR REPLACE FUNCTION public.trg_guard_box_delete()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  IF OLD.courier_id IS NOT NULL OR OLD.status <> 'active' THEN
    RAISE EXCEPTION 'Cannot delete a big box while loaded on a courier truck. Unload it first.';
  END IF;
  RETURN OLD;
END;
$$;

DROP TRIGGER IF EXISTS guard_box_delete ON public.boxes;
CREATE TRIGGER guard_box_delete
BEFORE DELETE ON public.boxes
FOR EACH ROW EXECUTE FUNCTION public.trg_guard_box_delete();

CREATE OR REPLACE FUNCTION public.trg_guard_box_contents()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
  v_box_id uuid;
  v_box record;
BEGIN
  IF current_setting('sk_cargo.trusted_rpc', true) = '1' THEN
    RETURN COALESCE(NEW, OLD);
  END IF;

  v_box_id := COALESCE(NEW.box_id, OLD.box_id);
  SELECT id, status, courier_id INTO v_box FROM public.boxes WHERE id = v_box_id;

  IF v_box IS NOT NULL AND (v_box.courier_id IS NOT NULL OR v_box.status <> 'active') THEN
    RAISE EXCEPTION 'Cannot modify big box contents or photos while loaded on a courier truck. Unload it first.';
  END IF;

  RETURN COALESCE(NEW, OLD);
END;
$$;

DROP TRIGGER IF EXISTS guard_box_items_lock ON public.box_items;
CREATE TRIGGER guard_box_items_lock
BEFORE INSERT OR UPDATE OR DELETE ON public.box_items
FOR EACH ROW EXECUTE FUNCTION public.trg_guard_box_contents();

DROP TRIGGER IF EXISTS guard_box_photos_lock ON public.box_photos;
CREATE TRIGGER guard_box_photos_lock
BEFORE INSERT OR UPDATE OR DELETE ON public.box_photos
FOR EACH ROW EXECUTE FUNCTION public.trg_guard_box_contents();

CREATE OR REPLACE FUNCTION public.trg_guard_courier_mutation()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  IF current_setting('sk_cargo.trusted_rpc', true) = '1' THEN
    RETURN NEW;
  END IF;

  IF NEW.status IS DISTINCT FROM OLD.status THEN
    RAISE EXCEPTION 'Courier status transitions must be performed via rpc_transition_courier_status.';
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS guard_courier_mutation ON public.couriers;
CREATE TRIGGER guard_courier_mutation
BEFORE UPDATE ON public.couriers
FOR EACH ROW EXECUTE FUNCTION public.trg_guard_courier_mutation();

CREATE OR REPLACE FUNCTION public.trg_guard_courier_delete()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  IF OLD.status <> 'draft' THEN
    RAISE EXCEPTION 'Cannot delete courier while in transit or delivered.';
  END IF;
  RETURN OLD;
END;
$$;

DROP TRIGGER IF EXISTS guard_courier_delete ON public.couriers;
CREATE TRIGGER guard_courier_delete
BEFORE DELETE ON public.couriers
FOR EACH ROW EXECUTE FUNCTION public.trg_guard_courier_delete();

CREATE OR REPLACE FUNCTION public.trg_guard_courier_loose_items()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
  v_courier_id uuid;
  v_status text;
BEGIN
  IF current_setting('sk_cargo.trusted_rpc', true) = '1' THEN
    RETURN COALESCE(NEW, OLD);
  END IF;

  v_courier_id := COALESCE(NEW.courier_id, OLD.courier_id);
  SELECT status INTO v_status FROM public.couriers WHERE id = v_courier_id;
  IF v_status IS NOT NULL AND v_status <> 'draft' THEN
    RAISE EXCEPTION 'Can only modify loose cargo while courier is in Loading (draft) stage.';
  END IF;

  RETURN COALESCE(NEW, OLD);
END;
$$;

DROP TRIGGER IF EXISTS guard_courier_loose_items_lock ON public.courier_loose_items;
CREATE TRIGGER guard_courier_loose_items_lock
BEFORE INSERT OR UPDATE OR DELETE ON public.courier_loose_items
FOR EACH ROW EXECUTE FUNCTION public.trg_guard_courier_loose_items();

-- ----------------------------------------------------------------------------
-- 6. MISSING FOREIGN KEY INDEXES (D3)
-- ----------------------------------------------------------------------------

CREATE INDEX IF NOT EXISTS idx_parcel_items_sub_name_id
  ON public.parcel_items(sub_name_id);

CREATE INDEX IF NOT EXISTS idx_box_items_parcel_item_id
  ON public.box_items(parcel_item_id);

CREATE INDEX IF NOT EXISTS idx_courier_loose_items_parcel_item_id
  ON public.courier_loose_items(parcel_item_id);

-- ----------------------------------------------------------------------------
-- 7. INTERNAL SET-BASED PARCEL STATUS RECOMPUTE HELPER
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
        SUM(CASE WHEN COALESCE(c.status, b.status) = 'in_transit' THEN bi.qty ELSE 0 END) AS in_transit_qty,
        SUM(CASE WHEN COALESCE(c.status, b.status) NOT IN ('in_transit', 'delivered') THEN bi.qty ELSE 0 END) AS packed_qty
      FROM public.box_items bi
      JOIN public.boxes b ON b.id = bi.box_id
      LEFT JOIN public.couriers c ON c.id = b.courier_id
      WHERE bi.parcel_id = p.id
    ) bi_agg ON true
    LEFT JOIN LATERAL (
      SELECT
        SUM(CASE WHEN c.status = 'delivered' THEN li.qty ELSE 0 END) AS delivered_qty,
        SUM(CASE WHEN c.status = 'in_transit' THEN li.qty ELSE 0 END) AS in_transit_qty,
        SUM(CASE WHEN c.status NOT IN ('in_transit', 'delivered') THEN li.qty ELSE 0 END) AS packed_qty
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
-- 8. ATOMIC TRANSACTIONAL RPCs (S1 + P2 — Row-Locked, 1 Roundtrip!)
-- ----------------------------------------------------------------------------

-- 8A. Pack parcel item pieces into Big Box (atomic + concurrency-safe)
CREATE OR REPLACE FUNCTION public.rpc_pack_item_to_box(
  p_box_id uuid,
  p_parcel_id uuid,
  p_parcel_item_id uuid,
  p_qty integer
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_box record;
  v_parcel record;
  v_item record;
  v_allocated integer;
  v_stored integer;
  v_existing record;
BEGIN
  IF NOT public.is_active_staff() THEN
    RAISE EXCEPTION 'Permission denied: Active staff account required.';
  END IF;

  PERFORM set_config('sk_cargo.trusted_rpc', '1', true);

  -- Lock box and parcel_item rows to prevent concurrent over-allocation
  SELECT id, box_code, status, courier_id INTO v_box
  FROM public.boxes WHERE id = p_box_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Big box not found.'; END IF;
  IF v_box.courier_id IS NOT NULL OR v_box.status <> 'active' THEN
    RAISE EXCEPTION 'Cannot modify a big box while loaded on a courier truck. Unload it from the courier first.';
  END IF;

  SELECT id, status INTO v_parcel
  FROM public.parcels WHERE id = p_parcel_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Parcel not found.'; END IF;
  IF v_parcel.status IN ('to_be_returned', 'returned', 'delivered') THEN
    RAISE EXCEPTION 'Cannot pack a parcel with status "%".', v_parcel.status;
  END IF;

  SELECT id, parcel_id, qty INTO v_item
  FROM public.parcel_items WHERE id = p_parcel_item_id FOR UPDATE;
  IF NOT FOUND OR v_item.parcel_id <> p_parcel_id THEN
    RAISE EXCEPTION 'Package item not found for this parcel.';
  END IF;

  SELECT
    COALESCE((SELECT SUM(qty) FROM public.box_items WHERE parcel_item_id = p_parcel_item_id), 0) +
    COALESCE((SELECT SUM(qty) FROM public.courier_loose_items WHERE parcel_item_id = p_parcel_item_id), 0)
  INTO v_allocated;

  v_stored := GREATEST(0, v_item.qty - v_allocated);
  IF p_qty IS NULL OR p_qty <= 0 OR p_qty > v_stored THEN
    RAISE EXCEPTION 'Invalid quantity. Available in storage: % pcs', v_stored;
  END IF;

  SELECT id, qty INTO v_existing
  FROM public.box_items
  WHERE box_id = p_box_id AND parcel_item_id = p_parcel_item_id
  FOR UPDATE;

  IF FOUND THEN
    UPDATE public.box_items SET qty = v_existing.qty + p_qty WHERE id = v_existing.id;
  ELSE
    INSERT INTO public.box_items (box_id, parcel_id, parcel_item_id, qty)
    VALUES (p_box_id, p_parcel_id, p_parcel_item_id, p_qty);
  END IF;

  PERFORM public._recompute_parcel_statuses(
    ARRAY[p_parcel_id],
    format('Packed %s pcs into %s', p_qty, v_box.box_code)
  );
END;
$$;

-- 8B. Unpack parcel item pieces from Big Box (atomic)
CREATE OR REPLACE FUNCTION public.rpc_unpack_item_from_box(
  p_box_id uuid,
  p_box_item_id uuid
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_box record;
  v_row record;
BEGIN
  IF NOT public.is_active_staff() THEN
    RAISE EXCEPTION 'Permission denied: Active staff account required.';
  END IF;

  PERFORM set_config('sk_cargo.trusted_rpc', '1', true);

  SELECT id, box_code, status, courier_id INTO v_box
  FROM public.boxes WHERE id = p_box_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Big box not found.'; END IF;
  IF v_box.courier_id IS NOT NULL OR v_box.status <> 'active' THEN
    RAISE EXCEPTION 'Cannot modify a big box while loaded on a courier truck. Unload it from the courier first.';
  END IF;

  SELECT id, parcel_id, qty INTO v_row
  FROM public.box_items WHERE id = p_box_item_id AND box_id = p_box_id FOR UPDATE;
  IF NOT FOUND THEN RETURN; END IF;

  DELETE FROM public.box_items WHERE id = v_row.id;

  PERFORM public._recompute_parcel_statuses(
    ARRAY[v_row.parcel_id],
    format('Unpacked %s pcs from %s', v_row.qty, v_box.box_code)
  );
END;
$$;

-- 8C. Load loose parcel item pieces onto Courier (atomic + concurrency-safe)
CREATE OR REPLACE FUNCTION public.rpc_load_loose_item_to_courier(
  p_courier_id uuid,
  p_parcel_id uuid,
  p_parcel_item_id uuid,
  p_qty integer
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_courier record;
  v_parcel record;
  v_item record;
  v_allocated integer;
  v_stored integer;
  v_existing record;
BEGIN
  IF NOT public.is_active_staff() THEN
    RAISE EXCEPTION 'Permission denied: Active staff account required.';
  END IF;

  PERFORM set_config('sk_cargo.trusted_rpc', '1', true);

  SELECT id, status, truck_no INTO v_courier
  FROM public.couriers WHERE id = p_courier_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Courier not found.'; END IF;
  IF v_courier.status <> 'draft' THEN
    RAISE EXCEPTION 'Can only load cargo while courier is in Loading (draft) status.';
  END IF;

  SELECT id, status INTO v_parcel
  FROM public.parcels WHERE id = p_parcel_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Parcel not found.'; END IF;
  IF v_parcel.status IN ('to_be_returned', 'returned', 'delivered') THEN
    RAISE EXCEPTION 'Cannot load a parcel with status "%".', v_parcel.status;
  END IF;

  SELECT id, parcel_id, qty INTO v_item
  FROM public.parcel_items WHERE id = p_parcel_item_id FOR UPDATE;
  IF NOT FOUND OR v_item.parcel_id <> p_parcel_id THEN
    RAISE EXCEPTION 'Package item not found for this parcel.';
  END IF;

  SELECT
    COALESCE((SELECT SUM(qty) FROM public.box_items WHERE parcel_item_id = p_parcel_item_id), 0) +
    COALESCE((SELECT SUM(qty) FROM public.courier_loose_items WHERE parcel_item_id = p_parcel_item_id), 0)
  INTO v_allocated;

  v_stored := GREATEST(0, v_item.qty - v_allocated);
  IF p_qty IS NULL OR p_qty <= 0 OR p_qty > v_stored THEN
    RAISE EXCEPTION 'Invalid quantity. Available in storage: % pcs', v_stored;
  END IF;

  SELECT id, qty INTO v_existing
  FROM public.courier_loose_items
  WHERE courier_id = p_courier_id AND parcel_item_id = p_parcel_item_id
  FOR UPDATE;

  IF FOUND THEN
    UPDATE public.courier_loose_items SET qty = v_existing.qty + p_qty WHERE id = v_existing.id;
  ELSE
    INSERT INTO public.courier_loose_items (courier_id, parcel_id, parcel_item_id, qty)
    VALUES (p_courier_id, p_parcel_id, p_parcel_item_id, p_qty);
  END IF;

  PERFORM public._recompute_parcel_statuses(
    ARRAY[p_parcel_id],
    format('Loaded %s loose pcs onto %s', p_qty, v_courier.truck_no)
  );
END;
$$;

-- 8D. Unload loose parcel item pieces from Courier (atomic)
CREATE OR REPLACE FUNCTION public.rpc_unload_loose_item_from_courier(
  p_courier_id uuid,
  p_loose_item_id uuid
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_courier record;
  v_row record;
BEGIN
  IF NOT public.is_active_staff() THEN
    RAISE EXCEPTION 'Permission denied: Active staff account required.';
  END IF;

  PERFORM set_config('sk_cargo.trusted_rpc', '1', true);

  SELECT id, status, truck_no INTO v_courier
  FROM public.couriers WHERE id = p_courier_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Courier not found.'; END IF;
  IF v_courier.status <> 'draft' THEN
    RAISE EXCEPTION 'Can only unload cargo while courier is in Loading (draft) status.';
  END IF;

  SELECT id, parcel_id, qty INTO v_row
  FROM public.courier_loose_items
  WHERE id = p_loose_item_id AND courier_id = p_courier_id
  FOR UPDATE;
  IF NOT FOUND THEN RETURN; END IF;

  DELETE FROM public.courier_loose_items WHERE id = v_row.id;

  PERFORM public._recompute_parcel_statuses(
    ARRAY[v_row.parcel_id],
    format('Unloaded %s loose pcs from %s', v_row.qty, v_courier.truck_no)
  );
END;
$$;

-- 8E. Transition Courier Status: Dispatch (Staff/Admin), Deliver & Revert Delivered (Admin ONLY!)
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

  IF p_to_status NOT IN ('draft', 'in_transit', 'delivered') THEN
    RAISE EXCEPTION 'Invalid courier status: %', p_to_status;
  END IF;

  PERFORM set_config('sk_cargo.trusted_rpc', '1', true);

  SELECT id, courier_code, truck_no, dispatch_date, status INTO v_courier
  FROM public.couriers WHERE id = p_courier_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Courier not found.'; END IF;

  -- Admin-only enforcement in DB for Delivered & reverting from Delivered
  IF p_to_status = 'delivered' OR v_courier.status = 'delivered' THEN
    IF NOT public.is_active_admin() THEN
      RAISE EXCEPTION 'Permission denied: Only an Administrator can mark a truck run as delivered or revert a delivered run.';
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

-- 8F. Admin Parcel Return Override (Admin ONLY!)
CREATE OR REPLACE FUNCTION public.rpc_admin_set_parcel_return_status(
  p_parcel_id uuid,
  p_to_status text,
  p_note text DEFAULT NULL
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_parcel record;
  v_actor uuid := auth.uid();
BEGIN
  IF NOT public.is_active_admin() THEN
    RAISE EXCEPTION 'Permission denied: Only an Administrator can change parcel return status.';
  END IF;

  IF p_to_status NOT IN ('stored', 'to_be_returned', 'returned') THEN
    RAISE EXCEPTION 'Invalid return override status: %', p_to_status;
  END IF;

  PERFORM set_config('sk_cargo.trusted_rpc', '1', true);

  SELECT id, status INTO v_parcel
  FROM public.parcels WHERE id = p_parcel_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Parcel not found.'; END IF;

  IF v_parcel.status = 'delivered' THEN
    RAISE EXCEPTION 'Delivered parcels cannot be marked as returned.';
  END IF;

  IF p_to_status IN ('to_be_returned', 'returned') THEN
    IF EXISTS (SELECT 1 FROM public.box_items WHERE parcel_id = p_parcel_id)
       OR EXISTS (SELECT 1 FROM public.courier_loose_items WHERE parcel_id = p_parcel_id) THEN
      RAISE EXCEPTION 'Cannot mark as return while pieces are packed in a box or loaded on a truck. Unpack them first.';
    END IF;
  END IF;

  UPDATE public.parcels SET status = p_to_status WHERE id = p_parcel_id;

  INSERT INTO public.status_history (
    id, entity_type, entity_id, from_status, to_status, note, changed_by, changed_at
  ) VALUES (
    gen_random_uuid(),
    'parcel',
    p_parcel_id,
    v_parcel.status,
    p_to_status,
    COALESCE(p_note, format('Admin status override -> %s', p_to_status)),
    v_actor,
    now()
  );
END;
$$;

-- 8G. Atomic Customer Merge (Admin ONLY!)
CREATE OR REPLACE FUNCTION public.rpc_merge_customers(
  p_source_customer_id uuid,
  p_target_customer_id uuid
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_source record;
  v_target record;
  v_actor uuid := auth.uid();
  v_parcels_moved integer := 0;
  v_subnames_moved integer := 0;
BEGIN
  IF NOT public.is_active_admin() THEN
    RAISE EXCEPTION 'Permission denied: Only an Administrator can merge customers.';
  END IF;

  IF p_source_customer_id = p_target_customer_id THEN
    RAISE EXCEPTION 'Source and target customers must be different.';
  END IF;

  PERFORM set_config('sk_cargo.trusted_rpc', '1', true);

  SELECT id, code, name INTO v_source FROM public.customers WHERE id = p_source_customer_id FOR UPDATE;
  SELECT id, code, name INTO v_target FROM public.customers WHERE id = p_target_customer_id FOR UPDATE;
  IF v_source IS NULL OR v_target IS NULL THEN
    RAISE EXCEPTION 'Customer not found.';
  END IF;

  UPDATE public.parcels SET customer_id = p_target_customer_id WHERE customer_id = p_source_customer_id;
  GET DIAGNOSTICS v_parcels_moved = ROW_COUNT;

  UPDATE public.customer_sub_names SET customer_id = p_target_customer_id WHERE customer_id = p_source_customer_id;
  GET DIAGNOSTICS v_subnames_moved = ROW_COUNT;

  DELETE FROM public.customers WHERE id = p_source_customer_id;

  INSERT INTO public.status_history (
    id, entity_type, entity_id, from_status, to_status, note, changed_by, changed_at
  ) VALUES (
    gen_random_uuid(),
    'customer',
    p_target_customer_id,
    NULL,
    'merged',
    format('Merged customer %s (%s) into %s (%s)', v_source.name, v_source.code, v_target.name, v_target.code),
    v_actor,
    now()
  );

  RETURN jsonb_build_object(
    'parcels_moved_count', v_parcels_moved,
    'sub_names_moved_count', v_subnames_moved
  );
END;
$$;

-- Scope EXECUTE grants strictly to `authenticated`
REVOKE ALL ON FUNCTION public.rpc_pack_item_to_box(uuid, uuid, uuid, integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.rpc_unpack_item_from_box(uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.rpc_load_loose_item_to_courier(uuid, uuid, uuid, integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.rpc_unload_loose_item_from_courier(uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.rpc_transition_courier_status(uuid, text, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.rpc_admin_set_parcel_return_status(uuid, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.rpc_merge_customers(uuid, uuid) FROM PUBLIC;

GRANT EXECUTE ON FUNCTION public.rpc_pack_item_to_box(uuid, uuid, uuid, integer) TO authenticated;
GRANT EXECUTE ON FUNCTION public.rpc_unpack_item_from_box(uuid, uuid) TO authenticated;
GRANT EXECUTE ON FUNCTION public.rpc_load_loose_item_to_courier(uuid, uuid, uuid, integer) TO authenticated;
GRANT EXECUTE ON FUNCTION public.rpc_unload_loose_item_from_courier(uuid, uuid) TO authenticated;
GRANT EXECUTE ON FUNCTION public.rpc_transition_courier_status(uuid, text, text, text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.rpc_admin_set_parcel_return_status(uuid, text, text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.rpc_merge_customers(uuid, uuid) TO authenticated;
