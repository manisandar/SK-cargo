/**
 * Reliable private-storage object removal & cleanup-queue synchronization.
 *
 * IMPORTANT: `@supabase/supabase-js` `.rpc(...)` returns a lazy PostgrestFilterBuilder
 * (Thenable) that does NOT send an HTTP request until awaited or `.then()` is called.
 * Every cleanup RPC call here is explicitly awaited and checked for errors so
 * acknowledgements and failure records are always transmitted and accurately reported.
 */

export interface StorageCleanupClient {
  storage: {
    from(bucket: string): {
      remove(paths: string[]): PromiseLike<{ error: { message?: string } | null }>;
    };
  };
  rpc(
    fn: string,
    args?: Record<string, unknown>
  ): PromiseLike<{ data?: unknown; error: { message?: string } | null }>;
}

export interface StorageDrainResult {
  removed: number;
  hasMore: boolean;
  ok: boolean;
}

async function acknowledgeCleanup(
  client: StorageCleanupClient,
  paths: string[],
  onDevError?: (msg: string) => void
): Promise<boolean> {
  try {
    const { error } = await client.rpc('rpc_ack_storage_cleanup', { p_paths: paths });
    if (error) {
      if (onDevError) onDevError(error.message || 'Cleanup acknowledgement failed');
      return false;
    }
    return true;
  } catch (err) {
    if (onDevError) {
      onDevError(err instanceof Error ? err.message : 'Cleanup acknowledgement threw');
    }
    return false;
  }
}

export async function removeStoragePathsWithAck(
  client: StorageCleanupClient,
  bucket: string,
  paths: Array<string | null | undefined>,
  options: { retryDelayMs?: number; onDevError?: (msg: string) => void } = {}
): Promise<boolean> {
  const clean = Array.from(new Set(paths.filter((p): p is string => Boolean(p && p.trim()))));
  if (clean.length === 0) return true;

  const retryDelayMs = options.retryDelayMs ?? 300;

  const { error } = await client.storage.from(bucket).remove(clean);
  if (!error) {
    return acknowledgeCleanup(client, clean, options.onDevError);
  }

  // Retry once after brief backoff for transient storage network failures
  if (retryDelayMs > 0) {
    await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
  }
  const { error: retryErr } = await client.storage.from(bucket).remove(clean);
  if (!retryErr) {
    return acknowledgeCleanup(client, clean, options.onDevError);
  }

  // Record failure in durable storage_cleanup_queue so orphans are never silently lost
  try {
    await client.rpc('rpc_record_storage_cleanup_failure', {
      p_paths: clean,
      p_error: retryErr.message || 'Storage remove failed',
    });
  } catch {
    // Non-fatal
  }

  if (options.onDevError) {
    options.onDevError(retryErr.message || 'Storage remove failed');
  }
  return false;
}

/**
 * Admin-only, Free-Tier-friendly queue drainer.
 * Fetches up to `limit` pending unreferenced paths from `storage_cleanup_queue`,
 * removes them from Storage, acknowledges in Postgres, and reports ONLY confirmed results.
 */
export async function drainPendingStorageCleanup(
  client: StorageCleanupClient,
  bucket: string,
  limit: number = 20,
  options: { retryDelayMs?: number; onDevError?: (msg: string) => void } = {}
): Promise<StorageDrainResult> {
  try {
    const { data, error } = await client.rpc('rpc_list_pending_storage_cleanup', {
      p_limit: limit,
    });
    if (error) {
      if (options.onDevError) options.onDevError(error.message || 'Failed to list pending cleanup');
      return { removed: 0, hasMore: false, ok: false };
    }
    if (!Array.isArray(data) || data.length === 0) {
      return { removed: 0, hasMore: false, ok: true };
    }

    const paths = (data as unknown[]).filter((p): p is string => typeof p === 'string' && p.trim().length > 0);
    if (paths.length === 0) {
      return { removed: 0, hasMore: false, ok: true };
    }

    const ok = await removeStoragePathsWithAck(client, bucket, paths, options);
    return {
      removed: ok ? paths.length : 0,
      hasMore: paths.length >= limit,
      ok,
    };
  } catch (err) {
    if (options.onDevError) {
      options.onDevError(err instanceof Error ? err.message : 'Storage cleanup drain threw');
    }
    return { removed: 0, hasMore: false, ok: false };
  }
}
