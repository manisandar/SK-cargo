/**
 * Reliable private-storage object removal & cleanup-queue synchronization.
 *
 * IMPORTANT: `@supabase/supabase-js` `.rpc(...)` returns a lazy PostgrestFilterBuilder
 * (Thenable) that does NOT send an HTTP request until awaited or `.then()` is called.
 * Every cleanup RPC call here is explicitly awaited so acknowledgements and failure
 * records are always transmitted over the network.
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
    try {
      await client.rpc('rpc_ack_storage_cleanup', { p_paths: clean });
    } catch {
      // Non-fatal: storage objects are already removed
    }
    return true;
  }

  // Retry once after brief backoff for transient storage network failures
  if (retryDelayMs > 0) {
    await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
  }
  const { error: retryErr } = await client.storage.from(bucket).remove(clean);
  if (!retryErr) {
    try {
      await client.rpc('rpc_ack_storage_cleanup', { p_paths: clean });
    } catch {
      // Non-fatal
    }
    return true;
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
 * removes them from Storage, and acknowledges (or records retry failure) in Postgres.
 */
export async function drainPendingStorageCleanup(
  client: StorageCleanupClient,
  bucket: string,
  limit: number = 20,
  options: { retryDelayMs?: number; onDevError?: (msg: string) => void } = {}
): Promise<number> {
  try {
    const { data, error } = await client.rpc('rpc_list_pending_storage_cleanup', {
      p_limit: limit,
    });
    if (error || !Array.isArray(data) || data.length === 0) {
      return 0;
    }
    const paths = (data as unknown[]).filter((p): p is string => typeof p === 'string' && p.trim().length > 0);
    if (paths.length === 0) return 0;

    await removeStoragePathsWithAck(client, bucket, paths, options);
    return paths.length;
  } catch {
    return 0;
  }
}
