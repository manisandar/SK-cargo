-- ============================================================================
-- SK CARGO — MIGRATION 005: STRICT PHOTO STATUS LOCKS (PARCELS, BOXES, COURIERS)
--
-- LABEL: CHANGE (Updates photo validation triggers & `can_write_storage_object`
--               so photos can ONLY be added/deleted in their editable warehouse
--               stage:
--                 - Parcel photos: ONLY while parcel is strictly `stored`
--                   (not packed in a Big Box, not loaded on a truck, not in
--                   transit, not delivered, not to_be_returned / returned).
--                 - Big Box photos: ONLY while box is `active` and NOT loaded
--                   on any courier truck.
--                 - Courier photos: ONLY while courier is in `draft` (Loading)
--                   status (locked once `in_transit` or `delivered`).
--               Does NOT drop tables or delete operational data.)
-- ============================================================================

-- 1. Parcel photos trigger: strictly Stored only (no box_items / courier_loose_items)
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
    AND (TG_OP = 'INSERT' OR id <> NEW.id);

  IF v_count >= 12 THEN
    RAISE EXCEPTION 'Maximum 12 photos allowed per parcel.';
  END IF;

  RETURN NEW;
END;
$$;

-- 2. Courier photos trigger: strictly Loading (draft) only (locked once in_transit or delivered)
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

  -- Allow ON DELETE CASCADE when parent draft courier itself is being deleted
  IF NOT FOUND THEN
    IF TG_OP = 'DELETE' THEN
      RETURN OLD;
    END IF;
    RAISE EXCEPTION 'Parent courier not found.';
  END IF;

  IF v_courier.status <> 'draft' THEN
    RAISE EXCEPTION 'Truck photos can only be added or deleted while the courier is in Loading (draft) status.';
  END IF;

  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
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

-- 3. Align Storage upload authorization with the exact same strict status locks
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
      SELECT 1 FROM public.parcels p
      WHERE p.id = v_parent_id
        AND p.status = 'stored'
        AND NOT EXISTS (SELECT 1 FROM public.box_items bi WHERE bi.parcel_id = p.id)
        AND NOT EXISTS (SELECT 1 FROM public.courier_loose_items li WHERE li.parcel_id = p.id)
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
        AND status = 'draft'
    );
  END IF;

  RETURN false;
END;
$$;

REVOKE ALL ON FUNCTION public.can_write_storage_object(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.can_write_storage_object(text) TO authenticated;

-- READ-ONLY verification:
-- SELECT routine_name, security_type FROM information_schema.routines
-- WHERE routine_schema = 'public'
--   AND routine_name IN ('trg_validate_parcel_photo', 'trg_validate_courier_photo', 'can_write_storage_object')
-- ORDER BY routine_name;
