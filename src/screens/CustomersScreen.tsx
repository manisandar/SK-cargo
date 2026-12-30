import React, { useState, useEffect, useCallback, useRef } from 'react';
import { useRepository, CustomerWithStats, PaginatedResult } from '../data';
import { useDialog } from '../context/DialogContext';
import { Customer, ParcelWithDetails } from '../types';
import { strings } from '../strings';
import { logDevError } from '../utils/logger';
import { dataQueryCache, getCustomersPageCacheKey } from '../utils/inMemoryCache';
import { formatKg, formatShortDate } from '../utils/format';
import { ParcelDetailModal } from '../components/ParcelDetailModal';
import { CustomerMergeModal } from '../components/CustomerMergeModal';
import { ParcelCard, ParcelCardSkeleton } from '../components/ParcelCard';
import { fieldBorder, fieldInput, fieldLabel, RequiredMark } from '../components/PackageCard';
import { useAuth } from '../context/AuthContext';
import {
  AlertCircle,
  ChevronLeft,
  GitMerge,
  Loader2,
  MapPin,
  PackageSearch,
  Pencil,
  Phone,
  Plus,
  Search,
  StickyNote,
  Trash2,
  Users,
  X,
} from 'lucide-react';

const C = strings.customers;
const PAGE_SIZE = 15;

export const CustomersScreen: React.FC = () => {
  const repository = useRepository();
  const { showAlert, showConfirm } = useDialog();

  // Seed initial state synchronously from SWR cache (0ms instant tab return!)
  const initialPeek = dataQueryCache.peek<PaginatedResult<CustomerWithStats>>(
    getCustomersPageCacheKey({ query: '', sort: 'shipments', limit: PAGE_SIZE, offset: 0 })
  );

  // Paginated customer directory state
  const [customers, setCustomers] = useState<CustomerWithStats[]>(() => initialPeek?.data.items ?? []);
  const [totalCustomers, setTotalCustomers] = useState(() => initialPeek?.data.total ?? 0);
  const [hasMoreCustomers, setHasMoreCustomers] = useState(() => initialPeek?.data.hasMore ?? false);
  const [loading, setLoading] = useState(() => !initialPeek);
  const [isSyncing, setIsSyncing] = useState(false);
  const [loadingMoreCustomers, setLoadingMoreCustomers] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');
  const [customerSort, setCustomerSort] = useState<'shipments' | 'weight' | 'name'>('shipments');
  const customerReqIdRef = useRef(0);
  const loadedCustomersRef = useRef(0);
  loadedCustomersRef.current = customers.length;

  // Selected customer for Detail & History View (paginated per customer)
  const [selectedCustomerId, setSelectedCustomerId] = useState<string | null>(null);
  const [selectedCustomer, setSelectedCustomer] = useState<CustomerWithStats | null>(null);
  const [customerLogs, setCustomerLogs] = useState<ParcelWithDetails[]>([]);
  const [customerLogsTotal, setCustomerLogsTotal] = useState(0);
  const [hasMoreLogs, setHasMoreLogs] = useState(false);
  const [loadingLogs, setLoadingLogs] = useState(false);
  const [loadingMoreLogs, setLoadingMoreLogs] = useState(false);
  const logsReqIdRef = useRef(0);
  const loadedLogsRef = useRef(0);
  loadedLogsRef.current = customerLogs.length;

  // Selected parcel lot for detail/edit modal
  const [selectedParcel, setSelectedParcel] = useState<ParcelWithDetails | null>(null);

  // Modals for Create, Edit & Merge Customer
  const [isCreateModalOpen, setIsCreateModalOpen] = useState(false);
  const [isEditModalOpen, setIsEditModalOpen] = useState(false);
  const [isMergeModalOpen, setIsMergeModalOpen] = useState(false);
  const [mergeData, setMergeData] = useState<{ customers: Customer[]; parcels: ParcelWithDetails[] } | null>(null);
  const [loadingMergeData, setLoadingMergeData] = useState(false);
  const { user } = useAuth();

  // Form State for Customer (Create / Edit)
  const [formName, setFormName] = useState('');
  const [formPhone, setFormPhone] = useState('');
  const [formAddress, setFormAddress] = useState('');
  const [formNotes, setFormNotes] = useState('');
  const [formError, setFormError] = useState<string | null>(null);
  const [isSavingCustomer, setIsSavingCustomer] = useState(false);

  // Debounce customer search (250ms)
  useEffect(() => {
    const trimmed = searchQuery.trim();
    if (!trimmed) {
      setDebouncedSearch('');
      return;
    }
    const timer = setTimeout(() => setDebouncedSearch(trimmed), 250);
    return () => clearTimeout(timer);
  }, [searchQuery]);

  const fetchCustomers = useCallback(
    async (options: { offset?: number; limit?: number; append?: boolean; force?: boolean } = {}) => {
      const { offset = 0, limit = PAGE_SIZE, append = false, force = false } = options;
      const reqId = ++customerReqIdRef.current;

      const cacheKey = getCustomersPageCacheKey({
        query: debouncedSearch || undefined,
        sort: customerSort,
        limit,
        offset,
      });

      const peeked = !append ? dataQueryCache.peek<PaginatedResult<CustomerWithStats>>(cacheKey) : null;

      if (peeked && !force) {
        setCustomers(peeked.data.items);
        setTotalCustomers(peeked.data.total);
        setHasMoreCustomers(peeked.data.hasMore);
        setLoading(false);
        if (!peeked.isStale) {
          setIsSyncing(false);
          return;
        }
      }

      try {
        if (append) {
          setLoadingMoreCustomers(true);
        } else if (peeked || force) {
          setIsSyncing(true);
        } else {
          setLoading(true);
        }
        const res = await repository.getCustomersPaginated({
          query: debouncedSearch || undefined,
          sort: customerSort,
          limit,
          offset,
        });
        if (reqId !== customerReqIdRef.current) return;
        setCustomers((prev) => (append ? [...prev, ...res.items] : res.items));
        setTotalCustomers(res.total);
        setHasMoreCustomers(res.hasMore);
      } catch (err) {
        logDevError('Failed to load customers:', err);
      } finally {
        if (reqId === customerReqIdRef.current) {
          setLoading(false);
          setIsSyncing(false);
          setLoadingMoreCustomers(false);
        }
      }
    },
    [repository, debouncedSearch, customerSort]
  );

  useEffect(() => {
    fetchCustomers({ offset: 0, limit: PAGE_SIZE, append: false });
  }, [fetchCustomers]);

  const fetchCustomerHistory = useCallback(
    async (customerId: string, options: { offset?: number; limit?: number; append?: boolean } = {}) => {
      const { offset = 0, limit = PAGE_SIZE, append = false } = options;
      const reqId = ++logsReqIdRef.current;
      try {
        if (append) {
          setLoadingMoreLogs(true);
        } else {
          setLoadingLogs(true);
        }
        const [custRecord, parcelsRes] = await Promise.all([
          repository.getCustomerById(customerId),
          repository.getParcelsPaginated({
            customerId,
            limit,
            offset,
          }),
        ]);
        if (reqId !== logsReqIdRef.current) return;

        setCustomerLogs((prev) => (append ? [...prev, ...parcelsRes.items] : parcelsRes.items));
        setCustomerLogsTotal(parcelsRes.total);
        setHasMoreLogs(parcelsRes.hasMore);

        if (custRecord) {
          // Keep total weight from directory stats if available, or sum loaded shipments
          setSelectedCustomer((prev) => {
            const fromDir = customers.find((c) => c.id === customerId);
            const fallbackWeight = parcelsRes.items.reduce((s, p) => s + (p.total_weight_kg || 0), 0);
            return {
              ...custRecord,
              shipment_count: parcelsRes.total,
              total_weight_kg: fromDir?.total_weight_kg ?? prev?.total_weight_kg ?? Number(fallbackWeight.toFixed(2)),
            };
          });
        }
      } catch (err) {
        logDevError('Failed to load customer history:', err);
      } finally {
        if (reqId === logsReqIdRef.current) {
          setLoadingLogs(false);
          setLoadingMoreLogs(false);
        }
      }
    },
    [repository, customers]
  );

  useEffect(() => {
    if (selectedCustomerId) {
      const existing = customers.find((c) => c.id === selectedCustomerId);
      if (existing) setSelectedCustomer(existing);
      fetchCustomerHistory(selectedCustomerId, { offset: 0, limit: PAGE_SIZE, append: false });
    } else {
      setSelectedCustomer(null);
      setCustomerLogs([]);
      setCustomerLogsTotal(0);
      setHasMoreLogs(false);
    }
    // Intentionally trigger history reload only when selectedCustomerId changes
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedCustomerId]);

  const refreshData = useCallback(async () => {
    const custLimit = Math.max(PAGE_SIZE, loadedCustomersRef.current);
    await fetchCustomers({ offset: 0, limit: custLimit, append: false, force: true });
    if (selectedCustomerId) {
      const logsLimit = Math.max(PAGE_SIZE, loadedLogsRef.current);
      await fetchCustomerHistory(selectedCustomerId, { offset: 0, limit: logsLimit, append: false });
    }
  }, [fetchCustomers, fetchCustomerHistory, selectedCustomerId]);

  const handleLoadMoreCustomers = () => {
    if (loadingMoreCustomers || !hasMoreCustomers) return;
    fetchCustomers({ offset: customers.length, limit: PAGE_SIZE, append: true });
  };

  const handleLoadMoreLogs = () => {
    if (!selectedCustomerId || loadingMoreLogs || !hasMoreLogs) return;
    fetchCustomerHistory(selectedCustomerId, {
      offset: customerLogs.length,
      limit: PAGE_SIZE,
      append: true,
    });
  };

  const handleOpenMergeModal = async () => {
    setLoadingMergeData(true);
    try {
      const [allCusts, allParcels] = await Promise.all([
        repository.getCustomers(),
        repository.getParcels(),
      ]);
      setMergeData({ customers: allCusts, parcels: allParcels });
      setIsMergeModalOpen(true);
    } catch (err) {
      logDevError('Failed to load merge data:', err);
      await showAlert(C.mergeLoadFailed, { title: C.failedTitle, tone: 'danger' });
    } finally {
      setLoadingMergeData(false);
    }
  };

  // Open Create Customer Modal
  const handleOpenCreateCustomer = () => {
    setFormName('');
    setFormPhone('');
    setFormAddress('');
    setFormNotes('');
    setFormError(null);
    setIsCreateModalOpen(true);
  };

  // Open Edit Customer Modal
  const handleOpenEditCustomer = (customer: Customer) => {
    setFormName(customer.name);
    setFormPhone(customer.phone || '');
    setFormAddress(customer.address || '');
    setFormNotes(customer.notes || '');
    setFormError(null);
    setIsEditModalOpen(true);
  };

  const handleSaveCustomer = async (isEditing: boolean) => {
    const trimmedName = formName.trim();
    if (!trimmedName || trimmedName.length < 2) {
      setFormError(C.nameTooShort);
      return;
    }

    // Check for exact duplicate customer name (case-insensitive) across the full repository
    const exactMatches = await repository.findSimilarCustomers(trimmedName);
    const duplicate = exactMatches.find((c) => !isEditing || c.id !== selectedCustomer?.id);
    if (duplicate) {
      setFormError(C.nameTaken(duplicate.name, duplicate.code));
      return;
    }

    setIsSavingCustomer(true);
    setFormError(null);
    try {
      if (isEditing && selectedCustomer) {
        await repository.updateCustomer(selectedCustomer.id, {
          name: trimmedName,
          phone: formPhone.trim() || null,
          address: formAddress.trim() || null,
          notes: formNotes.trim() || null,
        });
        setIsEditModalOpen(false);
      } else {
        const created = await repository.createCustomer({
          name: trimmedName,
          phone: formPhone.trim() || null,
          address: formAddress.trim() || null,
          notes: formNotes.trim() || null,
        });
        setIsCreateModalOpen(false);
        setSelectedCustomerId(created.id);
      }
      await refreshData();
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : C.saveFailed;
      setFormError(msg);
    } finally {
      setIsSavingCustomer(false);
    }
  };

  const handleDeleteCustomer = async (customerId: string) => {
    if (customerLogsTotal > 0) {
      await showAlert(C.cannotDeleteMsg, { title: C.cannotDeleteTitle, tone: 'warning' });
      return;
    }
    const confirmed = await showConfirm(C.deleteMsg, {
      title: C.deleteTitle,
      tone: 'danger',
      confirmText: C.delete,
    });
    if (!confirmed) return;

    try {
      await repository.deleteCustomer(customerId, user?.id);
      setSelectedCustomerId(null);
      await refreshData();
    } catch (err) {
      logDevError('Failed to delete customer:', err);
      await showAlert(C.deleteFailed, { title: C.failedTitle, tone: 'danger' });
    }
  };

  // ---------------------------------------------------------------------------
  // Render
  // ---------------------------------------------------------------------------

  const isFormOpen = isCreateModalOpen || isEditModalOpen;
  const closeForm = () => {
    setIsCreateModalOpen(false);
    setIsEditModalOpen(false);
  };

  // Esc closes the customer form
  useEffect(() => {
    if (!isFormOpen) return;
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && !isSavingCustomer && !document.querySelector('dialog[open]') && closeForm();
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [isFormOpen, isSavingCustomer]);

  // Infinite scroll for the directory and for a customer's parcels
  const loadMoreRef = useRef<() => void>(() => {});
  loadMoreRef.current = selectedCustomer ? handleLoadMoreLogs : handleLoadMoreCustomers;
  const observerRef = useRef<IntersectionObserver | null>(null);
  const sentinelRef = useCallback((el: HTMLDivElement | null) => {
    observerRef.current?.disconnect();
    observerRef.current = null;
    if (!el) return;
    observerRef.current = new IntersectionObserver((entries) => {
      if (entries.some((e) => e.isIntersecting)) loadMoreRef.current();
    }, { rootMargin: '400px 0px' });
    observerRef.current.observe(el);
  }, []);
  useEffect(() => () => observerRef.current?.disconnect(), []);

  const listFooter = (opts: { shown: number; total: number; hasMore: boolean; loadingMore: boolean; onMore: () => void; allShown: string }) => (
    <div className="py-5 text-center text-sm text-slate-500 dark:text-slate-400">
      {opts.hasMore ? (
        <>
          <div ref={sentinelRef} />
          {opts.loadingMore ? (
            <span className="inline-flex items-center gap-2">
              <Loader2 className="w-4 h-4 animate-spin" />
              {C.loadingMore}
            </span>
          ) : (
            <button type="button" onClick={opts.onMore} className="h-10 px-4 rounded-lg font-semibold text-[#1E75BB] hover:bg-blue-50 dark:hover:bg-slate-800">
              {C.loadMore} ({opts.shown} / {opts.total})
            </button>
          )}
        </>
      ) : (
        opts.total > PAGE_SIZE && opts.allShown
      )}
    </div>
  );

  const sortOptions: { id: typeof customerSort; label: string }[] = [
    { id: 'shipments', label: C.sortShipments },
    { id: 'weight', label: C.sortWeight },
    { id: 'name', label: C.sortName },
  ];
  const canMerge = user?.role === 'admin' && totalCustomers > 1;
  const lastReceived = customerLogs[0]?.received_at;

  return (
    <div className="font-ui px-3 sm:px-5 lg:px-8 pt-3 lg:pt-6 pb-4 max-w-7xl mx-auto w-full">
      {!selectedCustomer ? (
        <>
          {/* Page header */}
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0">
              <h1 className="text-xl font-semibold tracking-tight text-slate-900 dark:text-white flex items-center gap-2">
                {strings.customers.title}
                {isSyncing && <Loader2 className="w-4 h-4 animate-spin text-slate-400" aria-label={strings.ui.syncing} />}
              </h1>
              <p className="text-[13px] text-slate-500 dark:text-slate-400 mt-0.5 tabular-nums">
                {loading ? '\u00A0' : C.countLabel(totalCustomers)}
              </p>
            </div>
            <div className="flex items-center gap-2 shrink-0">
              {canMerge && (
                <button
                  type="button"
                  onClick={handleOpenMergeModal}
                  disabled={loadingMergeData}
                  aria-label={C.mergeLong}
                  className="h-9 px-3 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 hover:bg-slate-50 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-200 text-[13px] font-semibold flex items-center gap-1.5 transition-colors disabled:opacity-60"
                >
                  {loadingMergeData ? <Loader2 className="w-4 h-4 animate-spin" /> : <GitMerge className="w-4 h-4" />}
                  <span className="hidden sm:inline">{C.mergeLong}</span>
                  <span className="sm:hidden">{C.merge}</span>
                </button>
              )}
              <button
                type="button"
                onClick={handleOpenCreateCustomer}
                className="h-9 px-3.5 bg-[#1E75BB] hover:bg-[#165B94] active:bg-[#124673] text-white rounded-lg text-[13px] font-semibold flex items-center gap-1.5 transition-colors"
              >
                <Plus className="w-4 h-4" />
                <span className="sm:hidden">{C.newShort}</span>
                <span className="hidden sm:inline">{C.newLong}</span>
              </button>
            </div>
          </div>

          {/* Search + sort */}
          <div className="mt-3 md:mt-5 flex flex-col md:flex-row md:items-center md:justify-between gap-2 md:gap-4">
            <div className="relative flex-1 md:max-w-md">
              <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="search"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder={C.search}
                aria-label={C.search}
                className="w-full h-10 pl-9 pr-9 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-lg text-base md:text-[13px] text-slate-900 dark:text-slate-100 placeholder:text-slate-400 focus:outline-none focus:border-[#1E75BB] focus:ring-2 focus:ring-[#1E75BB]/20 [&::-webkit-search-cancel-button]:hidden"
              />
              {searchQuery && (
                <button
                  type="button"
                  onClick={() => setSearchQuery('')}
                  aria-label={C.clearSearch}
                  className="absolute right-1 top-1/2 -translate-y-1/2 w-8 h-8 flex items-center justify-center text-slate-400 hover:text-slate-700 dark:hover:text-slate-200"
                >
                  <X className="w-4 h-4" />
                </button>
              )}
            </div>
            <div role="radiogroup" aria-label={C.sortLabel} className="flex items-center gap-1 text-[13px]">
              <span className="text-slate-500 dark:text-slate-400 mr-1">{C.sortLabel}</span>
              {sortOptions.map((o) => {
                const on = customerSort === o.id;
                return (
                  <button
                    key={o.id}
                    type="button"
                    role="radio"
                    aria-checked={on}
                    onClick={() => setCustomerSort(o.id)}
                    className={`h-8 px-2.5 rounded-md transition-colors ${
                      on
                        ? 'bg-[#E8F1FA] dark:bg-[#1E75BB]/20 text-[#1E75BB] dark:text-[#8CC4F0] font-semibold'
                        : 'text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 font-medium'
                    }`}
                  >
                    {o.label}
                  </button>
                );
              })}
            </div>
          </div>

          {/* Directory */}
          <div className="mt-3">
            {loading ? (
              <RowsSkeleton />
            ) : customers.length === 0 ? (
              <div className="px-6 py-16 text-center bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-[10px]">
                <Users className="w-10 h-10 text-slate-300 dark:text-slate-600 mx-auto" />
                <p className="mt-3 text-sm text-slate-600 dark:text-slate-300">
                  {debouncedSearch ? C.emptySearch(debouncedSearch) : C.emptyAll}
                </p>
                <div className="mt-4">
                  {debouncedSearch ? (
                    <button type="button" onClick={() => setSearchQuery('')} className="h-10 px-4 rounded-lg text-sm font-semibold text-[#1E75BB] hover:bg-blue-50 dark:hover:bg-slate-800">
                      {C.clearSearch}
                    </button>
                  ) : (
                    <button type="button" onClick={handleOpenCreateCustomer} className="h-10 px-4 rounded-lg text-sm font-semibold bg-[#1E75BB] hover:bg-[#165B94] text-white inline-flex items-center gap-1.5">
                      <Plus className="w-4 h-4" />
                      {C.newLong}
                    </button>
                  )}
                </div>
              </div>
            ) : (
              <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-[10px] overflow-hidden">
                {/* Desktop column headings */}
                <div className={`hidden md:grid ${ROW_GRID} items-center h-9 px-4 border-b border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-800/40 text-xs font-medium text-slate-500 dark:text-slate-400`}>
                  <span>{C.colCustomer}</span>
                  <span>{C.colPhone}</span>
                  <span>{C.colAddress}</span>
                  <span className="text-right">{C.colParcels}</span>
                  <span className="text-right">{C.colWeight}</span>
                </div>
                <ul className="divide-y divide-slate-100 dark:divide-slate-800">
                  {customers.map((cust) => (
                    <li key={cust.id}>
                      <CustomerRow customer={cust} onOpen={() => setSelectedCustomerId(cust.id)} />
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </div>

          {!loading && customers.length > 0 &&
            listFooter({
              shown: customers.length,
              total: totalCustomers,
              hasMore: hasMoreCustomers,
              loadingMore: loadingMoreCustomers,
              onMore: handleLoadMoreCustomers,
              allShown: C.allShown(totalCustomers),
            })}
        </>
      ) : (
        /* ---------- One customer ---------- */
        <>
          <button
            type="button"
            onClick={() => setSelectedCustomerId(null)}
            className="-ml-2 h-9 pl-1.5 pr-3 rounded-lg inline-flex items-center gap-1 text-[13px] font-medium text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors"
          >
            <ChevronLeft className="w-4 h-4" />
            {C.back}
          </button>

          <section className="mt-2 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-[10px] p-4">
            <div className="flex items-start gap-3">
              <div className="min-w-0 flex-1">
                <div className="flex items-start gap-2 min-w-0">
                  <h1 className="min-w-0 line-clamp-2 break-words text-xl leading-tight font-semibold tracking-tight text-slate-900 dark:text-white" title={selectedCustomer.name}>
                    {selectedCustomer.name}
                  </h1>
                  <span className="shrink-0 mt-[3px] inline-flex items-center h-5 px-1.5 rounded bg-[#E8F1FA] dark:bg-[#1E75BB]/20 text-[#1E75BB] dark:text-[#8CC4F0] text-[11px] font-semibold tabular-nums">
                    {selectedCustomer.code}
                  </span>
                  {loadingLogs && <Loader2 className="w-4 h-4 animate-spin text-slate-400 shrink-0" aria-hidden />}
                </div>

                {/* Contact details: only what is recorded */}
                {(selectedCustomer.phone || selectedCustomer.address || selectedCustomer.notes) && (
                  <dl className="mt-2 space-y-1 text-[13px] text-slate-600 dark:text-slate-300">
                    {selectedCustomer.phone && (
                      <div className="flex items-center gap-2">
                        <dt className="sr-only">{C.phone}</dt>
                        <Phone className="w-3.5 h-3.5 text-slate-400 shrink-0" aria-hidden />
                        <dd>
                          <a href={`tel:${selectedCustomer.phone.replace(/[^\d+]/g, '')}`} aria-label={C.call(selectedCustomer.phone)} className="font-medium text-slate-900 dark:text-white hover:text-[#1E75BB] tabular-nums">
                            {selectedCustomer.phone}
                          </a>
                        </dd>
                      </div>
                    )}
                    {selectedCustomer.address && (
                      <div className="flex items-start gap-2">
                        <dt className="sr-only">{C.address}</dt>
                        <MapPin className="w-3.5 h-3.5 mt-[3px] text-slate-400 shrink-0" aria-hidden />
                        <dd className="min-w-0 break-words">{selectedCustomer.address}</dd>
                      </div>
                    )}
                    {selectedCustomer.notes && (
                      <div className="flex items-start gap-2">
                        <dt className="sr-only">{C.notes}</dt>
                        <StickyNote className="w-3.5 h-3.5 mt-[3px] text-slate-400 shrink-0" aria-hidden />
                        <dd className="min-w-0 break-words text-slate-500 dark:text-slate-400">{selectedCustomer.notes}</dd>
                      </div>
                    )}
                  </dl>
                )}
              </div>

              <div className="shrink-0 flex items-center gap-1.5">
                {customerLogsTotal === 0 && !loadingLogs && (
                  <button
                    type="button"
                    onClick={() => handleDeleteCustomer(selectedCustomer.id)}
                    aria-label={C.delete}
                    className="h-9 w-9 sm:w-auto sm:px-3 rounded-lg text-red-600 bg-red-50 hover:bg-red-100 dark:bg-red-950/30 dark:hover:bg-red-950/60 dark:text-red-400 text-[13px] font-semibold flex items-center justify-center gap-1.5 transition-colors"
                  >
                    <Trash2 className="w-4 h-4" />
                    <span className="hidden sm:inline">{C.delete}</span>
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => handleOpenEditCustomer(selectedCustomer)}
                  className="h-9 px-3 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 hover:bg-slate-50 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-200 text-[13px] font-semibold flex items-center gap-1.5 transition-colors"
                >
                  <Pencil className="w-3.5 h-3.5" />
                  {C.edit}
                </button>
              </div>
            </div>

            <dl className="grid grid-cols-3 mt-3 rounded-lg border border-slate-200 dark:border-slate-800 divide-x divide-slate-200 dark:divide-slate-800">
              {[
                [C.statParcels, customerLogsTotal.toLocaleString('en-US')],
                [C.statWeight, formatKg(selectedCustomer.total_weight_kg)],
                [C.statLast, lastReceived ? formatShortDate(lastReceived) : '—'],
              ].map(([label, value]) => (
                <div key={label} className="px-3 py-1.5 min-w-0">
                  <dt className="text-[11px] text-slate-500 dark:text-slate-400 truncate">{label}</dt>
                  <dd className="text-sm font-semibold text-slate-900 dark:text-white tabular-nums truncate">{value}</dd>
                </div>
              ))}
            </dl>
          </section>

          {/* Parcel history, newest first */}
          <h2 className="mt-5 mb-2 px-0.5 text-xs font-medium text-slate-600 dark:text-slate-400">
            {C.history}
            {customerLogsTotal > 0 && <span className="ml-1 text-slate-400 tabular-nums">{customerLogsTotal}</span>}
          </h2>
          {loadingLogs && customerLogs.length === 0 ? (
            <ParcelCardSkeleton count={4} />
          ) : customerLogs.length === 0 ? (
            <div className="px-6 py-12 text-center bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-[10px]">
              <PackageSearch className="w-9 h-9 text-slate-300 dark:text-slate-600 mx-auto" />
              <p className="mt-2 text-sm text-slate-500 dark:text-slate-400">{C.noParcels}</p>
            </div>
          ) : (
            <>
              <ul className="grid grid-cols-1 gap-2 md:grid-cols-2 xl:grid-cols-3">
                {customerLogs.map((log) => (
                  <li key={log.id} className="min-w-0">
                    <ParcelCard parcel={log} showDate variant="customer" onOpen={() => setSelectedParcel(log)} />
                  </li>
                ))}
              </ul>
              {listFooter({
                shown: customerLogs.length,
                total: customerLogsTotal,
                hasMore: hasMoreLogs,
                loadingMore: loadingMoreLogs,
                onMore: handleLoadMoreLogs,
                allShown: C.allParcelsShown(customerLogsTotal),
              })}
            </>
          )}
        </>
      )}

      {/* ---------- New / edit customer ---------- */}
      {isFormOpen && (
        <div className="fixed inset-0 z-50 flex flex-col justify-end sm:justify-center sm:items-center sm:p-6 font-ui">
          <div className="absolute inset-0 bg-slate-950/50 dark:bg-black/80 backdrop-blur-[2px] motion-safe:animate-fade-in" onClick={() => !isSavingCustomer && closeForm()} aria-hidden />
          <form
            role="dialog"
            aria-modal="true"
            aria-labelledby="customer-form-title"
            onSubmit={(e) => {
              e.preventDefault();
              void handleSaveCustomer(isEditModalOpen);
            }}
            className="relative z-10 w-full sm:max-w-[440px] max-h-[94dvh] flex flex-col bg-white dark:bg-slate-900 rounded-t-2xl sm:rounded-xl shadow-2xl dark:ring-1 dark:ring-white/10 overflow-hidden text-slate-800 dark:text-slate-100 motion-safe:animate-sheet-up"
          >
            <div className="sm:hidden mx-auto mt-1.5 h-1 w-8 rounded-full bg-slate-300 dark:bg-slate-700" aria-hidden />
            <div className="shrink-0 flex items-center justify-between h-12 pl-4 pr-1.5 border-b border-slate-200 dark:border-slate-800">
              <h2 id="customer-form-title" className="text-[15px] font-semibold text-slate-900 dark:text-white">
                {isEditModalOpen ? C.editTitle : C.newTitle}
                {isEditModalOpen && selectedCustomer?.code && (
                  <span className="ml-2 text-[13px] font-normal text-slate-500 dark:text-slate-400 tabular-nums">{selectedCustomer.code}</span>
                )}
              </h2>
              <button
                type="button"
                onClick={closeForm}
                disabled={isSavingCustomer}
                aria-label={C.close}
                className="w-9 h-9 rounded-md flex items-center justify-center text-slate-400 hover:text-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 dark:hover:text-white transition-colors"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="flex-1 min-h-0 overflow-y-auto overscroll-contain px-4 py-4 space-y-3.5">
              <div>
                <label htmlFor="cust-name" className={fieldLabel}>
                  {C.name}
                  <RequiredMark />
                </label>
                <input
                  id="cust-name"
                  type="text"
                  value={formName}
                  onChange={(e) => {
                    setFormName(e.target.value);
                    if (formError) setFormError(null);
                  }}
                  autoFocus={!isEditModalOpen}
                  autoComplete="off"
                  aria-invalid={Boolean(formError)}
                  aria-describedby={formError ? 'cust-name-error' : undefined}
                  className={`${fieldInput} ${fieldBorder(Boolean(formError))}`}
                />
                {formError && (
                  <p id="cust-name-error" role="alert" className="mt-1 flex items-start gap-1 text-xs text-red-600 dark:text-red-400">
                    <AlertCircle className="w-3.5 h-3.5 mt-px shrink-0" aria-hidden />
                    {formError}
                  </p>
                )}
              </div>
              <div>
                <label htmlFor="cust-phone" className={fieldLabel}>{C.phone}</label>
                <input
                  id="cust-phone"
                  type="tel"
                  inputMode="tel"
                  value={formPhone}
                  onChange={(e) => setFormPhone(e.target.value)}
                  placeholder={C.phoneHint}
                  autoComplete="off"
                  className={`${fieldInput} ${fieldBorder(false)} tabular-nums`}
                />
              </div>
              <div>
                <label htmlFor="cust-address" className={fieldLabel}>{C.address}</label>
                <input
                  id="cust-address"
                  type="text"
                  value={formAddress}
                  onChange={(e) => setFormAddress(e.target.value)}
                  placeholder={C.addressHint}
                  autoComplete="off"
                  className={`${fieldInput} ${fieldBorder(false)}`}
                />
              </div>
              <div>
                <label htmlFor="cust-notes" className={fieldLabel}>{C.notes}</label>
                <textarea
                  id="cust-notes"
                  rows={2}
                  value={formNotes}
                  onChange={(e) => setFormNotes(e.target.value)}
                  placeholder={C.notesHint}
                  className={`${fieldInput} ${fieldBorder(false)} h-auto py-2 resize-none`}
                />
              </div>
            </div>

            <div className="shrink-0 flex items-center justify-end gap-2 px-4 py-2.5 border-t border-slate-200 dark:border-slate-800 pb-[max(0.625rem,env(safe-area-inset-bottom))]">
              <button
                type="button"
                onClick={closeForm}
                disabled={isSavingCustomer}
                className="h-10 px-4 rounded-lg text-[13px] font-semibold text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors"
              >
                {C.cancel}
              </button>
              <button
                type="submit"
                disabled={isSavingCustomer}
                className="h-10 px-5 rounded-lg bg-[#1E75BB] hover:bg-[#165B94] active:bg-[#124673] disabled:opacity-60 text-white text-[13px] font-semibold flex items-center gap-1.5 transition-colors"
              >
                {isSavingCustomer && <Loader2 className="w-4 h-4 animate-spin" />}
                {C.save}
              </button>
            </div>
          </form>
        </div>
      )}

      {selectedParcel && (
        <ParcelDetailModal
          parcel={selectedParcel}
          onClose={() => setSelectedParcel(null)}
          onUpdated={(fresh) => {
            if (!fresh) {
              setSelectedParcel(null);
            } else {
              setSelectedParcel(fresh);
            }
            refreshData();
          }}
        />
      )}

      {isMergeModalOpen && mergeData && (
        <CustomerMergeModal
          customers={mergeData.customers}
          parcels={mergeData.parcels}
          initialTargetCustomerId={selectedCustomerId}
          onClose={() => {
            setIsMergeModalOpen(false);
            setMergeData(null);
          }}
          onMerged={async () => {
            await refreshData();
          }}
        />
      )}
    </div>
  );
};

// Also export as LogsScreen for backward compatibility
export const LogsScreen = CustomersScreen;

// ---------------------------------------------------------------------------
// List pieces
// ---------------------------------------------------------------------------

/** Desktop table columns: customer · phone · address · parcels · weight */
const ROW_GRID = 'md:grid-cols-[minmax(0,2.2fr)_minmax(0,1.2fr)_minmax(0,2fr)_80px_110px] md:gap-4';

const CustomerRow: React.FC<{ customer: CustomerWithStats; onOpen: () => void }> = ({ customer: c, onOpen }) => {
  const contact = [c.phone, c.address].filter(Boolean).join(' · ');
  return (
    <button
      type="button"
      onClick={onOpen}
      className={`w-full text-left flex items-center gap-3 md:grid ${ROW_GRID} px-3 md:px-4 py-2.5 md:py-0 md:h-12 hover:bg-slate-50 dark:hover:bg-slate-800/50 active:bg-slate-100 dark:active:bg-slate-800 focus-visible:outline-none focus-visible:bg-[#E8F1FA]/60 transition-colors`}
    >
      {/* Name + code (+ contact on phone) */}
      <span className="min-w-0 flex-1">
        <span className="flex items-center gap-2 min-w-0">
          <span className="min-w-0 truncate text-sm font-semibold text-slate-900 dark:text-white" title={c.name}>{c.name}</span>
          <span className="shrink-0 inline-flex items-center h-5 px-1.5 rounded bg-[#E8F1FA] dark:bg-[#1E75BB]/20 text-[#1E75BB] dark:text-[#8CC4F0] text-[11px] font-semibold tabular-nums">
            {c.code}
          </span>
        </span>
        <span className="md:hidden block mt-0.5 truncate text-xs text-slate-500 dark:text-slate-400 tabular-nums">
          {contact || '\u00A0'}
        </span>
      </span>

      {/* Desktop columns */}
      <span className="hidden md:block truncate text-[13px] text-slate-700 dark:text-slate-200 tabular-nums">{c.phone || <Dash />}</span>
      <span className="hidden md:block truncate text-[13px] text-slate-500 dark:text-slate-400" title={c.address || undefined}>{c.address || <Dash />}</span>
      <span className="hidden md:block text-right text-[13px] text-slate-700 dark:text-slate-200 tabular-nums">{c.shipment_count.toLocaleString('en-US')}</span>
      <span className="hidden md:block text-right text-[13px] font-semibold text-slate-900 dark:text-white tabular-nums">{formatKg(c.total_weight_kg)}</span>

      {/* Phone: totals on the right */}
      <span className="md:hidden shrink-0 text-right tabular-nums">
        <span className="block text-[13px] font-semibold text-slate-900 dark:text-white">{formatKg(c.total_weight_kg)}</span>
        <span className="block text-xs text-slate-500 dark:text-slate-400">{C.parcelsN(c.shipment_count)}</span>
      </span>
    </button>
  );
};

const Dash: React.FC = () => <span className="text-slate-300 dark:text-slate-600">—</span>;

const RowsSkeleton: React.FC = () => (
  <div aria-label={strings.common.loading} className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-[10px] divide-y divide-slate-100 dark:divide-slate-800">
    {Array.from({ length: 8 }, (_, i) => (
      <div key={i} className="flex items-center gap-3 px-4 h-[58px] md:h-12 animate-pulse">
        <div className="flex-1 space-y-2">
          <div className="h-3 w-1/3 rounded bg-slate-100 dark:bg-slate-800" />
          <div className="h-2.5 w-1/2 rounded bg-slate-100 dark:bg-slate-800 md:hidden" />
        </div>
        <div className="h-3 w-16 rounded bg-slate-100 dark:bg-slate-800" />
      </div>
    ))}
  </div>
);
