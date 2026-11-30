import {
  clearAllClientCaches,
  dataQueryCache,
  getBoxesPageCacheKey,
  getCouriersPageCacheKey,
  getParcelsPageCacheKey,
  signedUrlCache,
} from '../inMemoryCache';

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

  console.log('🎉 ALL IN-MEMORY SWR CACHE TESTS PASSED!');
}

runTests().catch((err) => {
  console.error('❌ Test failed:', err);
  process.exit(1);
});
