import {
  clearAllClientCaches,
  dataQueryCache,
  getBoxesPageCacheKey,
  getCouriersPageCacheKey,
  getParcelsPageCacheKey,
  signedUrlCache,
} from '../inMemoryCache';
import { escapeCSV } from '../csv';
import {
  drainPendingStorageCleanup,
  removeStoragePathsWithAck,
  StorageCleanupClient,
} from '../storageCleanup';

function assert(cond: boolean, msg: string) {
  if (!cond) {
    throw new Error(`Assertion failed: ${msg}`);
  }
}

async function runTests() {
  console.log('🧪 Starting In-Memory SWR Cache Tests...');
  clearAllClientCaches();

  // Test 1: Fresh set, get, and peek
  console.log('Test 1: Fresh set/get/peek...');
  const pKey = getParcelsPageCacheKey({ date: '2026-11-30', status: 'all', limit: 15, offset: 0 });
  const bKey = getBoxesPageCacheKey({ date: '2026-11-30', limit: 15, offset: 0 });
  const cKey = getCouriersPageCacheKey({ date: '2026-11-30', status: 'all', limit: 15, offset: 0 });

  dataQueryCache.set(pKey, { items: ['P-0001'] }, 45_000);
  dataQueryCache.set(bKey, { items: ['B-001'] }, 45_000);
  dataQueryCache.set(cKey, { items: ['SK0001/26'] }, 45_000);

  assert(dataQueryCache.get<{ items: string[] }>(pKey)?.items[0] === 'P-0001', 'Fresh get should return data');
  const peekFresh = dataQueryCache.peek<{ items: string[] }>(pKey);
  assert(peekFresh !== null && peekFresh.isStale === false, 'Fresh peek should have isStale=false');
  console.log('✅ Test 1 Passed: Fresh set/get/peek verified.');

  // Test 2: Per-resource markStale preserves data for SWR and does not touch unrelated resources
  console.log('Test 2: Per-resource markStale (SWR preservation)...');
  dataQueryCache.markStale(['boxes', 'parcels']);

  assert(dataQueryCache.get(pKey) === null, 'Stale parcels get() should return null so repo refetches');
  assert(dataQueryCache.get(bKey) === null, 'Stale boxes get() should return null so repo refetches');
  assert(dataQueryCache.get<{ items: string[] }>(cKey)?.items[0] === 'SK0001/26', 'Unrelated couriers cache must stay fresh');

  const peekStaleParcel = dataQueryCache.peek<{ items: string[] }>(pKey);
  assert(
    peekStaleParcel !== null && peekStaleParcel.isStale === true && peekStaleParcel.data.items[0] === 'P-0001',
    'Stale peek() must still return last data with isStale=true'
  );
  console.log('✅ Test 2 Passed: Per-resource markStale preserves SWR data and isolates unrelated resources.');

  // Test 3: TTL expiry marks stale without deleting data
  console.log('Test 3: TTL expiry preserves stale data for SWR...');
  dataQueryCache.set('customers:page:shipments::15:0', { items: ['C0001'] }, -1);
  assert(dataQueryCache.get('customers:page:shipments::15:0') === null, 'Expired get() should return null');
  const expiredPeek = dataQueryCache.peek<{ items: string[] }>('customers:page:shipments::15:0');
  assert(
    expiredPeek !== null && expiredPeek.isStale === true && expiredPeek.data.items[0] === 'C0001',
    'Expired peek() must still return stale data with isStale=true'
  );
  console.log('✅ Test 3 Passed: TTL expiry supports SWR.');

  // Test 4: In-flight request deduplication
  console.log('Test 4: In-flight request deduplication...');
  let fetchCount = 0;
  const fetcher = async () => {
    fetchCount += 1;
    await new Promise((r) => setTimeout(r, 20));
    return { items: ['DEDUPED'] };
  };
  const [r1, r2, r3] = await Promise.all([
    dataQueryCache.dedupe(pKey, fetcher),
    dataQueryCache.dedupe(pKey, fetcher),
    dataQueryCache.dedupe(pKey, fetcher),
  ]);
  assert(fetchCount === 1, `Expected 1 network fetch for 3 concurrent calls, got ${fetchCount}`);
  assert(r1.items[0] === 'DEDUPED' && r2.items[0] === 'DEDUPED' && r3.items[0] === 'DEDUPED', 'All callers receive deduped result');
  assert(dataQueryCache.peek<{ items: string[] }>(pKey)?.isStale === false, 'Deduped result stored as fresh');
  console.log('✅ Test 4 Passed: Concurrent in-flight requests deduplicated to 1 fetch.');

  // Test 5: clearAllClientCaches (logout) clears everything and isolates mid-flight fetches
  console.log('Test 5: Logout clearAllClientCaches & mid-flight session isolation...');
  signedUrlCache.set('parcels/photo1.webp', 'https://signed.example/1');
  const midFlightPromise = dataQueryCache.dedupe('kpi:all:all', async () => {
    await new Promise((r) => setTimeout(r, 20));
    return { staleSessionData: true };
  });
  clearAllClientCaches();
  await midFlightPromise;

  assert(signedUrlCache.get('parcels/photo1.webp') === null, 'Signed URL cache must be cleared on logout');
  assert(dataQueryCache.peek(pKey) === null, 'Data cache must be cleared on logout');
  assert(dataQueryCache.peek('kpi:all:all') === null, 'Mid-flight pre-logout fetch must NOT pollute cleared cache');
  console.log('✅ Test 5 Passed: Logout clears all caches and blocks mid-flight leakage.');

  // Test 6: signedUrlCache generation isolation across logout/account switch
  console.log('Test 6: signedUrlCache generation isolation...');
  const oldGen = signedUrlCache.getGeneration();
  clearAllClientCaches();
  signedUrlCache.set('parcels/old-user.webp', 'https://signed.example/stale', undefined, oldGen);
  signedUrlCache.setBatch([{ path: 'parcels/batch-old.webp', signedUrl: 'https://signed.example/stale2' }], undefined, oldGen);
  assert(signedUrlCache.get('parcels/old-user.webp') === null, 'Old-generation single set must be dropped');
  assert(signedUrlCache.get('parcels/batch-old.webp') === null, 'Old-generation batch set must be dropped');
  const currentGen = signedUrlCache.getGeneration();
  signedUrlCache.setBatch([{ path: 'parcels/new-user.webp', signedUrl: 'https://signed.example/fresh' }], undefined, currentGen);
  assert(
    signedUrlCache.get('parcels/new-user.webp') === 'https://signed.example/fresh',
    'Current-generation batch set must succeed'
  );
  console.log('✅ Test 6 Passed: signedUrlCache drops stale-session writes.');

  // Test 7: CSV formula injection neutralization
  console.log('Test 7: CSV formula neutralization...');
  assert(escapeCSV('=CMD|\' /C calc\'!A0') === `"'=CMD|' /C calc'!A0"`, 'Leading = must be neutralized');
  assert(escapeCSV('+1+1') === `"'` + `+1+1"`, 'Leading + must be neutralized');
  assert(escapeCSV('-2+3') === `"'` + `-2+3"`, 'Leading - formula must be neutralized');
  assert(escapeCSV('@SUM(1,1)') === `"'@SUM(1,1)"`, 'Leading @ must be neutralized');
  assert(escapeCSV('  =HYPERLINK("http://evil")') === `"'  =HYPERLINK(""http://evil"")"`, 'Leading space + = must be neutralized and quotes escaped');
  assert(escapeCSV('\t=1+1') === `"'\t=1+1"`, 'Leading tab must be neutralized');
  assert(escapeCSV('\r=1+1') === `"'\r=1+1"`, 'Leading CR must be neutralized');
  assert(escapeCSV('-') === '"-"', 'Literal empty dash placeholder stays intact');
  assert(escapeCSV(42.5) === '"42.5"', 'Numbers stay unprefixed');
  assert(escapeCSV('Kyaw Kyaw (CUST-001)') === '"Kyaw Kyaw (CUST-001)"', 'Normal text stays unchanged');
  assert(escapeCSV(null) === '""', 'Null renders as empty quotes');
  console.log('✅ Test 7 Passed: CSV formula injection neutralization verified.');

  // Test 8: Bounded cache eviction cap
  console.log('Test 8: Bounded cache eviction cap...');
  clearAllClientCaches();
  for (let i = 0; i < 550; i++) {
    signedUrlCache.set(`parcels/p-${i}.webp`, `https://signed.example/${i}`);
  }
  assert(signedUrlCache.size() <= 500, `Expected signedUrlCache size <= 500, got ${signedUrlCache.size()}`);
  assert(signedUrlCache.get('parcels/p-0.webp') === null, 'Oldest signed URL should be evicted');
  assert(signedUrlCache.get('parcels/p-549.webp') === 'https://signed.example/549', 'Newest signed URL should stay cached');
  console.log('✅ Test 8 Passed: Bounded cache eviction cap verified.');

  // Test 9: Lazy-Thenable storage cleanup RPC execution (mirrors Supabase PostgrestFilterBuilder)
  console.log('Test 9: Storage cleanup lazy-Thenable RPC execution & queue drain...');
  const executedRpcs: Array<{ fn: string; args?: Record<string, unknown> }> = [];
  let removeShouldFail = false;
  let ackShouldFail = false;
  let pendingQueue = ['parcels/p1/orphan.webp', 'boxes/b1/orphan.webp'];

  // Simulates @supabase/supabase-js PostgrestFilterBuilder: HTTP only fires inside .then()!
  const makeLazyThenable = <T,>(executor: () => T): PromiseLike<T> => ({
    then(onfulfilled, onrejected) {
      return Promise.resolve().then(executor).then(onfulfilled, onrejected);
    },
  });

  const mockClient: StorageCleanupClient = {
    storage: {
      from() {
        return {
          remove(paths: string[]) {
            return makeLazyThenable(() => {
              if (removeShouldFail) return { error: { message: 'simulated storage outage' } };
              pendingQueue = pendingQueue.filter((p) => !paths.includes(p));
              return { error: null };
            });
          },
        };
      },
    },
    rpc(fn: string, args?: Record<string, unknown>) {
      return makeLazyThenable(() => {
        executedRpcs.push({ fn, args });
        if (fn === 'rpc_list_pending_storage_cleanup') {
          return { data: [...pendingQueue], error: null };
        }
        if (fn === 'rpc_ack_storage_cleanup' && ackShouldFail) {
          return { data: null, error: { message: 'ack failed' } };
        }
        return { data: null, error: null };
      });
    },
  };

  // 9a: Successful remove + ack MUST return true and execute rpc_ack_storage_cleanup
  const ok = await removeStoragePathsWithAck(mockClient, 'parcel-photos', ['parcels/p1/a.webp'], { retryDelayMs: 0 });
  assert(ok === true, 'Successful storage remove + ack should return true');
  assert(
    executedRpcs.length === 1 && executedRpcs[0].fn === 'rpc_ack_storage_cleanup',
    `Expected rpc_ack_storage_cleanup to execute once, got ${JSON.stringify(executedRpcs)}`
  );

  // 9b: Failed ack MUST report false (never false success)
  executedRpcs.length = 0;
  ackShouldFail = true;
  const ackFailed = await removeStoragePathsWithAck(mockClient, 'parcel-photos', ['parcels/p1/ack-fail.webp'], { retryDelayMs: 0 });
  assert(ackFailed === false, 'Failed rpc_ack_storage_cleanup must return false');
  ackShouldFail = false;

  // 9c: Failed remove after retry MUST execute rpc_record_storage_cleanup_failure and report removed=0 on drain
  executedRpcs.length = 0;
  removeShouldFail = true;
  const drainFail = await drainPendingStorageCleanup(mockClient, 'parcel-photos', 20, { retryDelayMs: 0 });
  assert(drainFail.ok === false && drainFail.removed === 0, `Failed drain must report ok=false, removed=0; got ${JSON.stringify(drainFail)}`);
  assert(
    executedRpcs.map((r) => r.fn).join(',') === 'rpc_list_pending_storage_cleanup,rpc_record_storage_cleanup_failure',
    `Expected list + failure-record RPCs, got ${executedRpcs.map((r) => r.fn).join(',')}`
  );

  // 9d: Successful queue drain MUST list pending paths, remove from storage, ack them, and report confirmed count
  executedRpcs.length = 0;
  removeShouldFail = false;
  const drainRes = await drainPendingStorageCleanup(mockClient, 'parcel-photos', 20, { retryDelayMs: 0 });
  assert(drainRes.ok === true && drainRes.removed === 2 && drainRes.hasMore === false, `Unexpected drainRes: ${JSON.stringify(drainRes)}`);
  assert(pendingQueue.length === 0, 'Pending queue should be empty after drain');
  assert(
    executedRpcs.map((r) => r.fn).join(',') === 'rpc_list_pending_storage_cleanup,rpc_ack_storage_cleanup',
    `Expected list + ack RPC sequence, got ${executedRpcs.map((r) => r.fn).join(',')}`
  );
  console.log('✅ Test 9 Passed: Lazy-Thenable cleanup RPCs, error checks, and queue drain verified.');

  console.log('🎉 ALL IN-MEMORY SWR CACHE & SECURITY TESTS PASSED!');
}

runTests().catch((err) => {
  console.error('❌ Test failed:', err);
  process.exit(1);
});
