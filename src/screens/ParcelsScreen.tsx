import React, { useState, useEffect, useCallback, useRef } from 'react';
import { logDevError } from '../utils/logger';
import { PackageSearch, Plus, Loader2, Search, X } from 'lucide-react';
import { useRepository, ParcelWithDetails, ParcelStatus, ParcelTabCounts, PaginatedParcelsResult } from '../data';
import { strings } from '../strings';
import { formatDisplayDate } from '../utils/date';
import { formatKg, formatPkgs } from '../utils/format';
import { dataQueryCache, getParcelsPageCacheKey } from '../utils/inMemoryCache';
import { useDateFilter } from '../context/DateFilterContext';
import { ReceiveSheet } from '../components/ReceiveSheet';
import { ParcelDetailModal } from '../components/ParcelDetailModal';
import { DateNavigator } from '../components/DateNavigator';
import { ParcelCard, ParcelCardSkeleton as CardSkeleton } from '../components/ParcelCard';

const PAGE_SIZE = 15;

const EMPTY_TAB_COUNTS: ParcelTabCounts = {
  all: 0,
  stored: 0,
  packed: 0,
  in_transit: 0,
  delivered: 0,
  to_be_returned: 0,
  returned: 0,
};

export const ParcelsScreen: React.FC = () => {
  const repository = useRepository();

  // Global sticky date filter
  const { selectedDate, setSelectedDate } = useDateFilter();

  // Seed initial state synchronously from SWR cache (0ms instant tab return!)
  const initialPeek = dataQueryCache.peek<PaginatedParcelsResult>(
    getParcelsPageCacheKey({ date: selectedDate, status: 'all', query: '', limit: PAGE_SIZE, offset: 0 })
  );

  const [parcels, setParcels] = useState<ParcelWithDetails[]>(() => initialPeek?.data.items ?? []);
  const [totalCount, setTotalCount] = useState(() => initialPeek?.data.total ?? 0);
  const [totalPieces, setTotalPieces] = useState(() => initialPeek?.data.totalPieces ?? 0);
  const [totalWeight, setTotalWeight] = useState(() => initialPeek?.data.totalWeightKg ?? 0);
  const [hasMore, setHasMore] = useState(() => initialPeek?.data.hasMore ?? false);
  const [tabCounts, setTabCounts] = useState<ParcelTabCounts>(() => initialPeek?.data.counts ?? EMPTY_TAB_COUNTS);
  const [loading, setLoading] = useState(() => !initialPeek);
  const [isSyncing, setIsSyncing] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [isReceiveSheetOpen, setIsReceiveSheetOpen] = useState(false);

  const [searchQuery, setSearchQuery] = useState<string>('');
  const [debouncedSearch, setDebouncedSearch] = useState<string>('');
  const [statusFilter, setStatusFilter] = useState<string>('all');
  const requestIdRef = useRef(0);

  // Detail & Edit Modal State
  const [selectedParcel, setSelectedParcel] = useState<ParcelWithDetails | null>(null);

  // Debounce search input (250ms) so typing does not trigger queries per keystroke
  useEffect(() => {
    const trimmed = searchQuery.trim();
    if (!trimmed) {
      setDebouncedSearch('');
      return;
    }
    const timer = setTimeout(() => {
      setDebouncedSearch(trimmed);
    }, 250);
    return () => clearTimeout(timer);
  }, [searchQuery]);

  const fetchParcels = useCallback(
    async (options: { offset?: number; limit?: number; append?: boolean; force?: boolean } = {}) => {
      const { offset = 0, limit = PAGE_SIZE, append = false, force = false } = options;
      const reqId = ++requestIdRef.current;

      const cacheKey = getParcelsPageCacheKey({
        date: selectedDate,
        query: debouncedSearch || undefined,
        status: statusFilter !== 'all' ? statusFilter : undefined,
        limit,
        offset,
      });

      const peeked = !append ? dataQueryCache.peek<PaginatedParcelsResult>(cacheKey) : null;

      if (peeked && !force) {
        setParcels(peeked.data.items);
        setTotalCount(peeked.data.total);
        setTotalPieces(peeked.data.totalPieces);
        setTotalWeight(peeked.data.totalWeightKg);
        setHasMore(peeked.data.hasMore);
        setTabCounts(peeked.data.counts);
        setLoading(false);
        if (!peeked.isStale) {
          setIsSyncing(false);
          return;
        }
      }

      try {
        if (append) {
          setLoadingMore(true);
        } else if (peeked || force) {
          setIsSyncing(true);
        } else {
          setLoading(true);
        }

        const res = await repository.getParcelsPaginated({
          date: selectedDate,
          query: debouncedSearch || undefined,
          status: statusFilter !== 'all' ? (statusFilter as ParcelStatus) : undefined,
          limit,
          offset,
        });

        if (reqId !== requestIdRef.current) return;

        setParcels((prev) => (append ? [...prev, ...res.items] : res.items));
        setTotalCount(res.total);
        setTotalPieces(res.totalPieces);
        setTotalWeight(res.totalWeightKg);
        setHasMore(res.hasMore);
        setTabCounts(res.counts);
      } catch (err) {
        logDevError('Failed to load parcels:', err);
      } finally {
        if (reqId === requestIdRef.current) {
          setLoading(false);
          setIsSyncing(false);
          setLoadingMore(false);
        }
      }
    },
    [repository, selectedDate, debouncedSearch, statusFilter]
  );

  useEffect(() => {
    fetchParcels({ offset: 0, limit: PAGE_SIZE, append: false });
  }, [fetchParcels]);

  const handleLoadMore = () => {
    if (loadingMore || !hasMore) return;
    fetchParcels({ offset: parcels.length, limit: PAGE_SIZE, append: true });
  };

  const refreshCurrentList = useCallback(() => {
    const currentCount = Math.max(PAGE_SIZE, parcels.length);
    fetchParcels({ offset: 0, limit: currentCount, append: false, force: true });
  }, [fetchParcels, parcels.length]);

  // Auto-load the next page when the end of the list scrolls into view.
  const loadMoreRef = useRef(handleLoadMore);
  loadMoreRef.current = handleLoadMore;
  // Callback ref: attaches whenever the end-of-list marker is (re)rendered, e.g. after loading.
  const observerRef = useRef<IntersectionObserver | null>(null);
  const sentinelRef = useCallback((el: HTMLDivElement | null) => {
    observerRef.current?.disconnect();
    observerRef.current = null;
    if (!el) return;
    observerRef.current = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) loadMoreRef.current();
      },
      { rootMargin: '400px 0px' }
    );
    observerRef.current.observe(el);
  }, []);
  useEffect(() => () => observerRef.current?.disconnect(), []);

  const isAllDates = selectedDate === 'all';
  const L = strings.parcelsList;

  const statusTabs = [
    { id: 'all', label: L.allStatuses },
    { id: 'stored', label: L.filterStored },
    { id: 'packed', label: L.filterPacked },
    { id: 'in_transit', label: L.filterInTransit },
    { id: 'delivered', label: L.filterDelivered },
    { id: 'to_be_returned', label: L.filterToBeReturned },
    { id: 'returned', label: L.filterReturned },
  ];

  const searchBox = (
    <div className="relative flex-1 md:max-w-md">
      <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
      <input
        type="search"
        value={searchQuery}
        onChange={(e) => setSearchQuery(e.target.value)}
        placeholder={L.searchPlaceholder}
        aria-label={L.searchPlaceholder}
        className="w-full h-10 pl-9 pr-9 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-lg text-base md:text-[13px] text-slate-900 dark:text-slate-100 placeholder:text-slate-400 focus:outline-none focus:border-[#1E75BB] focus:ring-2 focus:ring-[#1E75BB]/20 [&::-webkit-search-cancel-button]:hidden"
      />
      {searchQuery && (
        <button
          type="button"
          onClick={() => setSearchQuery('')}
          aria-label={L.clearSearch}
          className="absolute right-1 top-1/2 -translate-y-1/2 w-8 h-8 flex items-center justify-center text-slate-400 hover:text-slate-700 dark:hover:text-slate-200"
        >
          <X className="w-4 h-4" />
        </button>
      )}
    </div>
  );

  return (
    <div className="font-ui px-3 sm:px-5 lg:px-8 pt-3 lg:pt-6 pb-4 max-w-7xl mx-auto w-full">
      {/* Page header */}
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <h1 className="text-xl font-semibold tracking-tight text-slate-900 dark:text-white flex items-center gap-2">
            {L.title}
            {isSyncing && <Loader2 className="w-4 h-4 animate-spin text-slate-400" aria-label={strings.ui.syncing} />}
          </h1>
          <p className="text-[13px] text-slate-500 dark:text-slate-400 mt-0.5 tabular-nums">
            {L.totalFound(totalCount, totalPieces)} · {formatPkgs(totalPieces)} · {formatKg(totalWeight)}
          </p>
        </div>
        <button
          type="button"
          onClick={() => setIsReceiveSheetOpen(true)}
          className="h-9 px-3.5 shrink-0 bg-[#1E75BB] hover:bg-[#165B94] active:bg-[#124673] text-white rounded-lg text-[13px] font-semibold flex items-center gap-1.5 transition-colors"
        >
          <Plus className="w-4 h-4" />
          <span className="md:hidden">{L.receiveShort}</span>
          <span className="hidden md:inline">{L.receiveButton}</span>
        </button>
      </div>

      {/* Phone: date bar stays pinned while scrolling; search scrolls away */}
      <div className="md:hidden sticky top-0 z-20 -mx-3 sm:-mx-5 px-1.5 sm:px-3 mt-3 bg-[#FAF9F6]/95 dark:bg-slate-950/95 backdrop-blur-sm border-b border-slate-200/70 dark:border-slate-800">
        <DateNavigator />
      </div>
      <div className="md:hidden mt-3">{searchBox}</div>

      {/* Desktop: search + date on one row, status tabs underneath */}
      <div className="hidden md:block mt-5">
        <div className="flex items-center justify-between gap-4">
          {searchBox}
          <DateNavigator />
        </div>
        <div role="tablist" aria-label={strings.ui.filterByStatus} className="flex gap-6 mt-3 border-b border-slate-200 dark:border-slate-800">
          {statusTabs.map((tab) => {
            const active = statusFilter === tab.id;
            const count = tabCounts[tab.id as keyof typeof tabCounts] ?? 0;
            return (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => setStatusFilter(tab.id)}
                className={`-mb-px py-2 border-b-2 text-[13px] whitespace-nowrap transition-colors ${
                  active
                    ? 'border-[#1E75BB] text-[#1E75BB] dark:text-[#5AA7E6] dark:border-[#5AA7E6] font-semibold'
                    : 'border-transparent text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white font-medium'
                }`}
              >
                {tab.label}
                <span className={`ml-1.5 tabular-nums ${active ? '' : 'text-slate-400 dark:text-slate-500'}`}>{count}</span>
              </button>
            );
          })}
        </div>
      </div>

      {/* Parcel cards */}
      <div className="mt-2.5 md:mt-3">
        {loading ? (
          <CardSkeleton />
        ) : parcels.length === 0 ? (
          <div className="px-6 py-16 text-center bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-[10px]">
            <PackageSearch className="w-10 h-10 text-slate-300 dark:text-slate-600 mx-auto" />
            <p className="mt-3 text-sm text-slate-600 dark:text-slate-300">
              {debouncedSearch
                ? L.emptySearch(debouncedSearch)
                : isAllDates
                ? L.emptyAllDates
                : L.emptyForDay(formatDisplayDate(selectedDate))}
            </p>
            <div className="mt-4 flex items-center justify-center gap-2">
              {debouncedSearch ? (
                <button type="button" onClick={() => setSearchQuery('')} className="h-10 px-4 rounded-lg text-sm font-semibold text-[#1E75BB] hover:bg-blue-50 dark:hover:bg-slate-800">
                  {L.clearSearch}
                </button>
              ) : (
                !isAllDates && (
                  <button type="button" onClick={() => setSelectedDate('all')} className="h-10 px-4 rounded-lg text-sm font-semibold text-[#1E75BB] hover:bg-blue-50 dark:hover:bg-slate-800">
                    {L.showAllDates}
                  </button>
                )
              )}
            </div>
          </div>
        ) : (
          <ul className="grid grid-cols-1 gap-2 md:grid-cols-2 xl:grid-cols-3">
            {parcels.map((p) => (
              <li key={p.id} className="min-w-0">
                <ParcelCard parcel={p} showDate={isAllDates || !!debouncedSearch} onOpen={() => setSelectedParcel(p)} />
              </li>
            ))}
          </ul>
        )}
      </div>

      {/* Infinite scroll footer */}
      {!loading && parcels.length > 0 && (
        <div className="py-5 text-center text-sm text-slate-500 dark:text-slate-400">
          {hasMore ? (
            <>
              <div ref={sentinelRef} />
              {loadingMore ? (
                <span className="inline-flex items-center gap-2">
                  <Loader2 className="w-4 h-4 animate-spin" />
                  {L.loadingMore}
                </span>
              ) : (
                <button type="button" onClick={handleLoadMore} className="h-10 px-4 rounded-lg font-semibold text-[#1E75BB] hover:bg-blue-50 dark:hover:bg-slate-800">
                  {L.loadMore} ({parcels.length} / {totalCount})
                </button>
              )}
            </>
          ) : (
            totalCount > PAGE_SIZE && L.allShown(totalCount)
          )}
        </div>
      )}

      <ReceiveSheet
        isOpen={isReceiveSheetOpen}
        onClose={() => setIsReceiveSheetOpen(false)}
        onSuccess={() => {
          refreshCurrentList();
        }}
      />

      {selectedParcel && (
        <ParcelDetailModal
          parcel={selectedParcel}
          onClose={() => setSelectedParcel(null)}
          onUpdated={(updated) => {
            setSelectedParcel(updated ?? null);
            refreshCurrentList();
          }}
        />
      )}
    </div>
  );
};
