/**
 * IN-MEMORY CLIENT-SIDE CACHE SERVICE (Stale-While-Revalidate + In-Flight Deduplication)
 *
 * Designed specifically for Supabase Free Tier optimization:
 * 1. STRICTLY IN-MEMORY: Never writes customer data, photos, or tokens to localStorage/sessionStorage.
 * 2. STALE-WHILE-REVALIDATE (SWR):
 *    - Signed URLs: 50-minute reuse window for 60-minute signed URLs.
 *    - Data Queries: 45-second staleTime. On TTL expiry OR mutation invalidation, entries are
 *      marked STALE (never deleted) so tab switching renders instantaneously (0ms) while
 *      silently revalidating in the background.
 * 3. IN-FLIGHT DEDUPLICATION: Identical concurrent queries share a single network Promise.
 * 4. ZERO-ORPHAN SECURITY: Fully cleared on logout and on user/account change.
 */

interface SignedUrlEntry {
  data: string;
  expiresAt: number;
}

interface DataCacheEntry<T> {
  data: T;
  fetchedAt: number;
  expiresAt: number;
  stale: boolean;
}

export interface CachePeekResult<T> {
  data: T;
  isStale: boolean;
}

export type CacheResourcePrefix = 'parcels' | 'boxes' | 'couriers' | 'customers' | 'kpi' | 'staff';

class InMemorySignedUrlCache {
  private cache = new Map<string, SignedUrlEntry>();
  private generation = 0;
  private maxEntries = 500;

  /**
   * Default validity is 50 minutes (3000 seconds) for a 60-minute (3600 seconds) Supabase signed URL.
   * This provides a 10-minute safe buffer before the token expires.
   */
  private defaultTtlMs = 50 * 60 * 1000;

  private enforceCap(): void {
    while (this.cache.size > this.maxEntries) {
      const oldestKey = this.cache.keys().next().value;
      if (oldestKey === undefined) break;
      this.cache.delete(oldestKey);
    }
  }

  getGeneration(): number {
    return this.generation;
  }

  get(path: string): string | null {
    const entry = this.cache.get(path);
    if (!entry) return null;
    if (Date.now() > entry.expiresAt) {
      this.cache.delete(path);
      return null;
    }
    return entry.data;
  }

  set(path: string, signedUrl: string, ttlMs: number = this.defaultTtlMs, expectedGen?: number): void {
    if (expectedGen !== undefined && expectedGen !== this.generation) return;
    if (this.cache.has(path)) this.cache.delete(path);
    this.cache.set(path, {
      data: signedUrl,
      expiresAt: Date.now() + ttlMs,
    });
    this.enforceCap();
  }

  /**
   * Partitions an array of storage paths into already-cached URLs and paths that still need signing.
   * Enables batch signing with `createSignedUrls` so one single request signs all missing photos.
   */
  getBatchStatus(paths: string[]): {
    cached: Map<string, string>;
    missing: string[];
  } {
    const cached = new Map<string, string>();
    const missing: string[] = [];

    for (const path of paths) {
      const url = this.get(path);
      if (url) {
        cached.set(path, url);
      } else {
        missing.push(path);
      }
    }

    return { cached, missing };
  }

  setBatch(
    entries: Array<{ path: string; signedUrl: string }>,
    ttlMs: number = this.defaultTtlMs,
    expectedGen?: number
  ): void {
    if (expectedGen !== undefined && expectedGen !== this.generation) return;
    const now = Date.now();
    for (const item of entries) {
      if (this.cache.has(item.path)) this.cache.delete(item.path);
      this.cache.set(item.path, {
        data: item.signedUrl,
        expiresAt: now + ttlMs,
      });
    }
    this.enforceCap();
  }

  clear(): void {
    this.generation += 1;
    this.cache.clear();
  }

  size(): number {
    return this.cache.size;
  }
}

class InMemoryDataQueryCache {
  private cache = new Map<string, DataCacheEntry<unknown>>();
  private inFlight = new Map<string, Promise<unknown>>();
  private generation = 0;
  private maxEntries = 100;

  /** Default stale time: 45 seconds */
  private defaultTtlMs = 45 * 1000;

  private enforceCap(): void {
    while (this.cache.size > this.maxEntries) {
      const oldestKey = this.cache.keys().next().value;
      if (oldestKey === undefined) break;
      this.cache.delete(oldestKey);
    }
  }

  /**
   * Returns data ONLY if it is fresh (not marked stale and within staleTime).
   * Does NOT delete expired entries so `peek()` can still serve stale-while-revalidate.
   */
  get<T>(key: string): T | null {
    const entry = this.cache.get(key);
    if (!entry) return null;
    if (entry.stale || Date.now() > entry.expiresAt) {
      return null;
    }
    return entry.data as T;
  }

  /**
   * Returns cached data even if stale/expired, along with an `isStale` flag so UI
   * screens can render immediately (0ms) and silently revalidate when stale.
   */
  peek<T>(key: string): CachePeekResult<T> | null {
    const entry = this.cache.get(key);
    if (!entry) return null;
    const isStale = entry.stale || Date.now() > entry.expiresAt;
    return {
      data: entry.data as T,
      isStale,
    };
  }

  set<T>(key: string, data: T, ttlMs: number = this.defaultTtlMs): void {
    const now = Date.now();
    if (this.cache.has(key)) this.cache.delete(key);
    this.cache.set(key, {
      data,
      fetchedAt: now,
      expiresAt: now + ttlMs,
      stale: false,
    });
    this.enforceCap();
  }

  /**
   * Deduplicates concurrent in-flight fetches for the same cache key.
   * If `clear()` runs while a request is in flight (e.g. logout), the result will NOT
   * pollute the new session's cache.
   */
  dedupe<T>(key: string, fetcher: () => Promise<T>): Promise<T> {
    const existing = this.inFlight.get(key) as Promise<T> | undefined;
    if (existing) {
      return existing;
    }
    const gen = this.generation;
    const promise = fetcher()
      .then((result) => {
        // Only write to cache if session wasn't cleared mid-flight
        if (this.generation === gen) {
          this.set(key, result);
        }
        return result;
      })
      .finally(() => {
        if (this.inFlight.get(key) === promise) {
          this.inFlight.delete(key);
        }
      });

    this.inFlight.set(key, promise);
    return promise;
  }

  /**
   * Marks matching entries stale WITHOUT deleting their cached data (for SWR).
   * Accepts a single resource prefix, an array of prefixes, or undefined (mark all stale).
   */
  markStale(prefixes?: CacheResourcePrefix | string | Array<CacheResourcePrefix | string>): void {
    if (!prefixes) {
      for (const entry of this.cache.values()) {
        entry.stale = true;
      }
      return;
    }
    const list = Array.isArray(prefixes) ? prefixes : [prefixes];
    if (list.length === 0) return;

    for (const [key, entry] of this.cache.entries()) {
      if (list.some((p) => key.startsWith(`${p}:`) || key === p)) {
        entry.stale = true;
      }
    }
  }

  /**
   * Updates matching cached entries in-place without clearing them (keeps their existing stale/fresh status).
   * Useful when a detail view refreshes one item and wants the list cache to reflect it on frame 0.
   */
  patchEntries<T>(prefix: CacheResourcePrefix, updater: (current: T) => T): void {
    for (const [key, entry] of this.cache.entries()) {
      if (key.startsWith(`${prefix}:`)) {
        entry.data = updater(entry.data as T);
      }
    }
  }

  /**
   * Backward-compatible alias that marks entries stale (SWR) instead of hard-deleting.
   */
  invalidate(keyPrefix?: string | string[]): void {
    this.markStale(keyPrefix);
  }

  /**
   * Hard-clears all cached data and detaches in-flight requests (used on logout / user switch).
   */
  clear(): void {
    this.generation += 1;
    this.cache.clear();
    this.inFlight.clear();
  }
}

export const signedUrlCache = new InMemorySignedUrlCache();
export const dataQueryCache = new InMemoryDataQueryCache();

// ----------------------------------------------------------------------------
// Deterministic Cache Key Builders (Shared by Repository & Screens for SWR)
// ----------------------------------------------------------------------------
export function getParcelsPageCacheKey(params: {
  customerId?: string;
  date?: string;
  status?: string;
  query?: string;
  limit?: number;
  offset?: number;
}): string {
  const limit = params.limit && params.limit > 0 ? params.limit : 15;
  const offset = params.offset && params.offset > 0 ? params.offset : 0;
  const q = params.query?.trim().toLowerCase() || '';
  const date = params.date || 'all';
  const status = params.status || 'all';
  return `parcels:page:${params.customerId || ''}:${date}:${status}:${q}:${limit}:${offset}`;
}

export function getBoxesPageCacheKey(params: {
  date?: string;
  query?: string;
  unassignedOnly?: boolean;
  limit?: number;
  offset?: number;
}): string {
  const limit = params.limit && params.limit > 0 ? params.limit : 15;
  const offset = params.offset && params.offset > 0 ? params.offset : 0;
  const q = params.query?.trim().toLowerCase() || '';
  const date = params.date || 'all';
  const unassigned = params.unassignedOnly ? 'unassigned' : 'all';
  return `boxes:page:${date}:${unassigned}:${q}:${limit}:${offset}`;
}

export function getCouriersPageCacheKey(params: {
  date?: string;
  status?: string;
  query?: string;
  limit?: number;
  offset?: number;
}): string {
  const limit = params.limit && params.limit > 0 ? params.limit : 15;
  const offset = params.offset && params.offset > 0 ? params.offset : 0;
  const q = params.query?.trim().toLowerCase() || '';
  const date = params.date || 'all';
  const status = params.status || 'all';
  return `couriers:page:${date}:${status}:${q}:${limit}:${offset}`;
}

export function getCustomersPageCacheKey(params: {
  query?: string;
  sort?: string;
  limit?: number;
  offset?: number;
}): string {
  const limit = params.limit && params.limit > 0 ? params.limit : 15;
  const offset = params.offset && params.offset > 0 ? params.offset : 0;
  const q = params.query?.trim().toLowerCase() || '';
  const sort = params.sort || 'shipments';
  return `customers:page:${sort}:${q}:${limit}:${offset}`;
}

export function getAdminKpiCacheKey(dateRange?: { from?: string; to?: string }): string {
  return `kpi:${dateRange?.from || 'all'}:${dateRange?.to || 'all'}`;
}

/**
 * MUST be called on every logout and on account switch so no private signed URLs
 * or operational records from a previous session remain in memory.
 */
export function clearAllClientCaches(): void {
  signedUrlCache.clear();
  dataQueryCache.clear();
}
