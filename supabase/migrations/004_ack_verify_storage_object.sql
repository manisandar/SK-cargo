-- ============================================================================
-- SK CARGO — MIGRATION 004: VERIFY STORAGE OBJECT REMOVAL ON CLEANUP ACK
--
-- LABEL: CHANGE (Updates `rpc_ack_storage_cleanup` so Postgres refuses to clear
--               a `storage_cleanup_queue` row while the object still exists in
--               `storage.objects`. Does NOT drop tables or delete operational data.)
-- ============================================================================

CREATE OR REPLACE FUNCTION public.rpc_ack_storage_cleanup(p_paths text[])
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_has_storage_objects boolean;
BEGIN
  IF NOT public.is_active_staff() THEN
    RAISE EXCEPTION 'Permission denied.';
  END IF;
  IF p_paths IS NULL OR array_length(p_paths, 1) IS NULL THEN
    RETURN;
  END IF;

  SELECT EXISTS (
    SELECT 1 FROM information_schema.tables
    WHERE table_schema = 'storage' AND table_name = 'objects'
  ) INTO v_has_storage_objects;

  IF v_has_storage_objects THEN
    -- Only acknowledge cleanup when the Storage object is confirmed absent from `storage.objects`
    EXECUTE $sql$
      DELETE FROM public.storage_cleanup_queue q
      WHERE q.storage_path = ANY($1)
        AND NOT EXISTS (
          SELECT 1 FROM storage.objects o
          WHERE o.bucket_id = 'parcel-photos'
            AND o.name = q.storage_path
        )
    $sql$ USING p_paths;
  ELSE
    DELETE FROM public.storage_cleanup_queue q
    WHERE q.storage_path = ANY(p_paths)
      AND NOT public._is_storage_path_referenced(q.storage_path);
  END IF;
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_ack_storage_cleanup(text[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.rpc_ack_storage_cleanup(text[]) TO authenticated;

-- READ-ONLY verification:
-- SELECT routine_name, security_type FROM information_schema.routines
-- WHERE routine_schema = 'public' AND routine_name = 'rpc_ack_storage_cleanup';
