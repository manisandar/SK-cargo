-- ============================================================================
-- SK CARGO — MIGRATION 003: STORAGE CLEANUP AUTHORIZATION HARDENING & QUEUE DRAIN
--
-- LABEL: CHANGE (Hardens `can_delete_storage_object` and
--               `rpc_record_storage_cleanup_failure`, adds Admin-only
--               `rpc_list_pending_storage_cleanup`. Does NOT modify 001/002,
--               drop tables, or delete operational data.)
--
-- BEFORE RUNNING IN PRODUCTION:
--   1. Verify a recent database backup (Supabase Dashboard -> Database -> Backups).
--   2. Paste and run this script ONCE in Supabase Dashboard -> SQL Editor
--      (or apply via `supabase db push` in order after 001 and 002).
--   3. Run the READ-ONLY verification queries at the bottom to confirm install.
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1. INTERNAL HELPER: CHECK IF A STORAGE PATH IS REFERENCED BY ANY LIVE PHOTO
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public._is_storage_path_referenced(p_name text)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT
    EXISTS (
      SELECT 1 FROM public.parcel_photos
      WHERE storage_path = p_name OR thumbnail_path = p_name
    )
    OR EXISTS (
      SELECT 1 FROM public.box_photos
      WHERE storage_path = p_name OR thumbnail_path = p_name
    )
    OR EXISTS (
      SELECT 1 FROM public.courier_photos
      WHERE storage_path = p_name OR thumbnail_path = p_name
    );
$$;

REVOKE ALL ON FUNCTION public._is_storage_path_referenced(text) FROM PUBLIC, authenticated, anon;

-- Defensive hygiene: remove any stale queue entries pointing to live referenced photos
DELETE FROM public.storage_cleanup_queue
WHERE public._is_storage_path_referenced(storage_path);

-- ----------------------------------------------------------------------------
-- 2. HARDENED STORAGE DELETE AUTHORIZATION
--    A file referenced by ANY live photo row can NEVER be deleted from Storage,
--    even if a row exists in `storage_cleanup_queue`.
-- ----------------------------------------------------------------------------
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

  -- Defense in depth: NEVER allow deleting a Storage object still referenced by a live DB row
  IF public._is_storage_path_referenced(p_name) THEN
    RETURN false;
  END IF;

  -- Path was legitimately deleted from DB (single photo delete or parent cascade delete)
  IF EXISTS (SELECT 1 FROM public.storage_cleanup_queue WHERE storage_path = p_name) THEN
    RETURN true;
  END IF;

  -- Rollback path: unreferenced upload under an editable parent folder
  IF public.can_write_storage_object(p_name) THEN
    RETURN true;
  END IF;

  RETURN false;
END;
$$;

REVOKE ALL ON FUNCTION public.can_delete_storage_object(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.can_delete_storage_object(text) TO authenticated;

-- ----------------------------------------------------------------------------
-- 3. HARDENED FAILURE-REPORTING RPC
--    Never trusts arbitrary client-supplied paths to authorize deletion:
--    - Rejects/skips any path still referenced by a live photo row.
--    - Updates attempt count on rows ALREADY enqueued by DB AFTER DELETE triggers.
--    - Inserts a new queue row ONLY when `can_write_storage_object(path)` is true
--      AND the path is unreferenced (failed-upload rollback case).
-- ----------------------------------------------------------------------------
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
  v_err text := LEFT(COALESCE(p_error, 'Storage remove failed'), 200);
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

    -- Never allow queueing or authorizing cleanup for a live referenced photo
    IF public._is_storage_path_referenced(v_path) THEN
      CONTINUE;
    END IF;

    -- Case A: Path was already legitimately enqueued by DB AFTER DELETE trigger -> increment attempts
    UPDATE public.storage_cleanup_queue
    SET attempts = attempts + 1,
        last_error = v_err
    WHERE storage_path = v_path;

    IF FOUND THEN
      CONTINUE;
    END IF;

    -- Case B: Failed-upload rollback -> only allow inserting if parent is editable and path is unreferenced
    IF public.can_write_storage_object(v_path) THEN
      INSERT INTO public.storage_cleanup_queue (storage_path, reason, attempts, last_error)
      VALUES (v_path, 'upload_rollback_failed', 1, v_err)
      ON CONFLICT (storage_path) DO UPDATE
      SET attempts = public.storage_cleanup_queue.attempts + 1,
          last_error = v_err;
    END IF;
  END LOOP;
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_record_storage_cleanup_failure(text[], text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.rpc_record_storage_cleanup_failure(text[], text) TO authenticated;

-- ----------------------------------------------------------------------------
-- 4. ADMIN-ONLY QUEUE DRAIN HELPER (FREE-TIER FRIENDLY, NO CRON/WORKERS NEEDED)
--    Returns up to `p_limit` unreferenced pending paths for retry & ack.
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.rpc_list_pending_storage_cleanup(
  p_limit integer DEFAULT 20
)
RETURNS text[]
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_limit integer := GREATEST(1, LEAST(COALESCE(p_limit, 20), 100));
  v_paths text[];
BEGIN
  IF NOT public.is_active_admin() THEN
    RETURN ARRAY[]::text[];
  END IF;

  -- Prune any entry that somehow became referenced again
  DELETE FROM public.storage_cleanup_queue
  WHERE public._is_storage_path_referenced(storage_path);

  SELECT ARRAY(
    SELECT storage_path
    FROM public.storage_cleanup_queue
    WHERE attempts < 10
    ORDER BY created_at ASC
    LIMIT v_limit
  ) INTO v_paths;

  RETURN COALESCE(v_paths, ARRAY[]::text[]);
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_list_pending_storage_cleanup(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.rpc_list_pending_storage_cleanup(integer) TO authenticated;

-- ============================================================================
-- READ-ONLY VERIFICATION QUERIES (Run after applying above to confirm install):
--
-- 1. Confirm all hardened cleanup functions exist:
-- SELECT routine_name, security_type
-- FROM information_schema.routines
-- WHERE routine_schema = 'public'
--   AND routine_name IN (
--     '_is_storage_path_referenced',
--     'can_delete_storage_object',
--     'rpc_record_storage_cleanup_failure',
--     'rpc_ack_storage_cleanup',
--     'rpc_list_pending_storage_cleanup'
--   )
-- ORDER BY routine_name;
--
-- 2. Confirm current pending cleanup queue count:
-- SELECT COUNT(*) AS pending_cleanup_count FROM public.storage_cleanup_queue;
-- ============================================================================
