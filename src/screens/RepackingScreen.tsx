import { logDevError } from '../utils/logger';
import {
  ArrowLeft,
  Boxes,
  ImageOff,
  Loader2,
  Lock,
  PackagePlus,
  Plus,
  Search,
  Trash2,
  Truck,
  X,
} from 'lucide-react';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { LightboxPhoto, PhotoLightbox } from '../components/PhotoLightbox';
import { DateNavigator } from '../components/DateNavigator';
import { CheckButton, PackagePickRows, availablePackages, usePackPicker } from '../components/PickList';
import { StatusTag, STATUS_STYLE, getBoxStatus } from '../components/StatusTag';
import { BoxWeightEditor, type BoxDetailsInput } from '../components/BoxWeightPanel';
import { linkPhotos } from '../utils/linkPhotos';
import { PhotoInput, type PhotoInputHandle } from '../components/PhotoInput';
import { useAuth } from '../context/AuthContext';
import { useDialog } from '../context/DialogContext';
import { useDateFilter } from '../context/DateFilterContext';
import { BoxWithDetails, PaginatedResult, ParcelWithDetails, useRepository } from '../data';
import { strings } from '../strings';
import { formatDisplayDate } from '../utils/date';
import { formatKg, formatPkgsAndItems, formatShortDate, packageLabel } from '../utils/format';
import { compressPhoto } from '../utils/imageCompression';
import { dataQueryCache, getBoxesPageCacheKey } from '../utils/inMemoryCache';

const R = strings.repacking;
const PAGE_SIZE = 15;
/** Same limit as package photos (see HANDOVER.md: add server-side too). */
const MAX_BOX_PHOTOS = 10;

export const RepackingScreen: React.FC = () => {
  const repository = useRepository();
  const { user } = useAuth();
  const { showAlert, showConfirm } = useDialog();

  // Sticky Date Bar from Context
  const { selectedDate, setSelectedDate, todayIso } = useDateFilter();

  // Seed initial state synchronously from SWR cache (0ms instant tab return!)
  const initialPeek = dataQueryCache.peek<PaginatedResult<BoxWithDetails>>(
    getBoxesPageCacheKey({ date: selectedDate, query: '', limit: PAGE_SIZE, offset: 0 })
  );

  const [boxes, setBoxes] = useState<BoxWithDetails[]>(() => initialPeek?.data.items ?? []);
  const [totalCount, setTotalCount] = useState(() => initialPeek?.data.total ?? 0);
  const [hasMore, setHasMore] = useState(() => initialPeek?.data.hasMore ?? false);
  const [loading, setLoading] = useState(() => !initialPeek);
  const [isSyncing, setIsSyncing] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');

  const requestIdRef = useRef(0);
  const loadedCountRef = useRef(0);
  loadedCountRef.current = boxes.length;

  // Lightbox State
  const [lightboxPhotos, setLightboxPhotos] = useState<LightboxPhoto[]>([]);
  const [lightboxIndex, setLightboxIndex] = useState(0);
  const [isLightboxOpen, setIsLightboxOpen] = useState(false);

  const handleOpenLightbox = (photos: LightboxPhoto[], index: number = 0) => {
    setLightboxPhotos(photos);
    setLightboxIndex(index);
    setIsLightboxOpen(true);
  };

  // Selected Box for Manage Modal
  const [selectedBoxId, setSelectedBoxId] = useState<string | null>(null);
  const [activeBox, setActiveBox] = useState<BoxWithDetails | null>(null);
  const [loadingBoxDetails, setLoadingBoxDetails] = useState(false);
  const [isCreatingBox, setIsCreatingBox] = useState(false);
  const skipNextFetchBoxIdRef = useRef<string | null>(null);
  const boxDetailReqIdRef = useRef(0);

  // Modal View: 'details' or 'add_parcels'
  const [modalView, setModalView] = useState<'details' | 'add_parcels'>('details');

  // Stored parcels available to pack (server-side searchable + paginated)
  const PICKER_PAGE_SIZE = 50;
  const [storedParcels, setStoredParcels] = useState<ParcelWithDetails[]>([]);
  const [loadingStoredParcels, setLoadingStoredParcels] = useState(false);
  const [pickerLoadingMore, setPickerLoadingMore] = useState(false);
  const [pickerHasMore, setPickerHasMore] = useState(false);
  const [pickerTotal, setPickerTotal] = useState(0);
  const [pickerSearch, setPickerSearch] = useState('');
  const [pickerOffset, setPickerOffset] = useState(0);
  const pickerReqIdRef = useRef(0);
  const [packingItemId, setPackingItemId] = useState<string | null>(null);
  // Packages / item pieces ticked in the add-parcels view (kept while searching)
  const picker = usePackPicker();
  const [packProgress, setPackProgress] = useState<{ done: number; total: number } | null>(null);
  const [removingBoxItemId, setRemovingBoxItemId] = useState<string | null>(null);

  // Repacked Box Photos upload
  const [isUploadingPhoto, setIsUploadingPhoto] = useState(false);
  const boxFileInputRef = useRef<PhotoInputHandle>(null);

  const isBoxLocked = useMemo(() => {
    if (!activeBox) return false;
    return (
      Boolean(activeBox.courier_id || activeBox.courier) ||
      activeBox.status === 'in_transit' ||
      activeBox.status === 'in_ygn' ||
      activeBox.status === 'delivered'
    );
  }, [activeBox]);

  const isBoxDelivered = useMemo(() => {
    if (!activeBox) return false;
    return activeBox.status === 'delivered' || activeBox.courier?.status === 'delivered';
  }, [activeBox]);

  const isBoxInYgn = useMemo(() => {
    if (!activeBox) return false;
    return activeBox.status === 'in_ygn' || activeBox.courier?.status === 'in_ygn';
  }, [activeBox]);

  const isBoxOnLoadingTruck = useMemo(() => {
    if (!activeBox) return false;
    return Boolean(activeBox.courier_id || activeBox.courier) && activeBox.courier?.status === 'draft';
  }, [activeBox]);

  const lockMessage = useMemo(() => {
    const truck = activeBox?.courier?.truck_no || activeBox?.courier?.courier_code || '—';
    if (isBoxDelivered) return R.lockDelivered;
    if (isBoxInYgn) return R.lockInYgn(truck);
    if (isBoxOnLoadingTruck) return R.lockOnTruck(truck);
    return R.lockInTransit(truck);
  }, [activeBox, isBoxDelivered, isBoxInYgn, isBoxOnLoadingTruck]);

  const showLocked = () => showAlert(lockMessage, { title: R.lockedTitle, tone: 'warning' });

  const handleUploadBoxPhoto = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = e.target.files;
    if (!files || files.length === 0 || !activeBox) return;
    if (isBoxLocked) {
      await showLocked();
      return;
    }
    const room = MAX_BOX_PHOTOS - (activeBox.photos || []).length;
    if (room <= 0) {
      await showAlert(R.boxPhotoLimit(MAX_BOX_PHOTOS), { title: R.boxPhotos, tone: 'warning' });
      if (boxFileInputRef.current) boxFileInputRef.current.value = '';
      return;
    }
    try {
      setIsUploadingPhoto(true);
      const blobs: Blob[] = [];
      for (let i = 0; i < Math.min(files.length, room); i++) {
        const compressed = await compressPhoto(files[i]);
        blobs.push(compressed);
      }
      const updated = await repository.addBoxPhotos(activeBox.id, blobs);
      setActiveBox(updated);
      if (files.length > room) {
        void showAlert(R.boxPhotoLimit(MAX_BOX_PHOTOS), { title: R.boxPhotos, tone: 'warning' });
      }
      setBoxes((prev) => prev.map((b) => (b.id === updated.id ? updated : b)));
      dataQueryCache.patchEntries<PaginatedResult<BoxWithDetails>>('boxes', (cached) =>
        cached && Array.isArray(cached.items)
          ? { ...cached, items: cached.items.map((b) => (b.id === updated.id ? updated : b)) }
          : cached
      );
    } catch (err: unknown) {
      logDevError('Failed to upload box photo:', err);
      const msg = err instanceof Error ? err.message : R.uploadFailed;
      await showAlert(msg, { title: R.failedTitle, tone: 'danger' });
    } finally {
      setIsUploadingPhoto(false);
      if (boxFileInputRef.current) boxFileInputRef.current.value = '';
    }
  };

  const handleDeleteBoxPhoto = async (photoId: string) => {
    if (!activeBox) return;
    if (isBoxLocked) {
      await showLocked();
      return;
    }
    try {
      await repository.deleteBoxPhoto(photoId);
      const updated: BoxWithDetails = {
        ...activeBox,
        photos: (activeBox.photos || []).filter((p) => p.id !== photoId),
      };
      setActiveBox(updated);
      setBoxes((prev) => prev.map((b) => (b.id === updated.id ? updated : b)));
      dataQueryCache.patchEntries<PaginatedResult<BoxWithDetails>>('boxes', (cached) =>
        cached && Array.isArray(cached.items)
          ? { ...cached, items: cached.items.map((b) => (b.id === updated.id ? updated : b)) }
          : cached
      );
    } catch (err: unknown) {
      logDevError('Failed to delete photo:', err);
      await showAlert(R.deletePhotoFailed, { title: R.failedTitle, tone: 'danger' });
    }
  };

  // Debounce search input (250ms)
  useEffect(() => {
    const trimmed = searchQuery.trim();
    if (!trimmed) {
      setDebouncedSearch('');
      return;
    }
    const timer = setTimeout(() => setDebouncedSearch(trimmed), 250);
    return () => clearTimeout(timer);
  }, [searchQuery]);

  const fetchBoxes = useCallback(
    async (options: { offset?: number; limit?: number; append?: boolean; force?: boolean } = {}) => {
      const { offset = 0, limit = PAGE_SIZE, append = false, force = false } = options;
      const reqId = ++requestIdRef.current;

      const cacheKey = getBoxesPageCacheKey({
        date: selectedDate,
        query: debouncedSearch || undefined,
        limit,
        offset,
      });

      const peeked = !append ? dataQueryCache.peek<PaginatedResult<BoxWithDetails>>(cacheKey) : null;

      if (peeked && !force) {
        setBoxes(peeked.data.items);
        setTotalCount(peeked.data.total);
        setHasMore(peeked.data.hasMore);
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
        const res = await repository.getBoxesPaginated({
          date: selectedDate,
          query: debouncedSearch || undefined,
          limit,
          offset,
        });
        if (reqId !== requestIdRef.current) return;
        setBoxes((prev) => (append ? [...prev, ...res.items] : res.items));
        setTotalCount(res.total);
        setHasMore(res.hasMore);
      } catch (err) {
        logDevError('Failed to load boxes:', err);
      } finally {
        if (reqId === requestIdRef.current) {
          setLoading(false);
          setIsSyncing(false);
          setLoadingMore(false);
        }
      }
    },
    [repository, selectedDate, debouncedSearch]
  );

  const loadBoxes = useCallback(async () => {
    const currentCount = Math.max(PAGE_SIZE, loadedCountRef.current);
    await fetchBoxes({ offset: 0, limit: currentCount, append: false, force: true });
  }, [fetchBoxes]);

  useEffect(() => {
    fetchBoxes({ offset: 0, limit: PAGE_SIZE, append: false });
  }, [fetchBoxes]);

  const handleLoadMore = () => {
    if (loadingMore || !hasMore) return;
    fetchBoxes({ offset: boxes.length, limit: PAGE_SIZE, append: true });
  };

  // Load detailed box when selected (and sync matching card in list in-place)
  const loadBoxDetails = useCallback(async (boxId: string) => {
    const reqId = ++boxDetailReqIdRef.current;
    setLoadingBoxDetails(true);
    try {
      const box = await repository.getBoxById(boxId);
      if (reqId === boxDetailReqIdRef.current) {
        setActiveBox(box);
        if (box) {
          setBoxes((prev) => prev.map((b) => (b.id === box.id ? box : b)));
          dataQueryCache.patchEntries<PaginatedResult<BoxWithDetails>>('boxes', (cached) =>
            cached && Array.isArray(cached.items)
              ? { ...cached, items: cached.items.map((b) => (b.id === box.id ? box : b)) }
              : cached
          );
        }
      }
    } catch (err) {
      logDevError('Failed to load box details:', err);
    } finally {
      if (reqId === boxDetailReqIdRef.current) {
        setLoadingBoxDetails(false);
      }
    }
  }, [repository]);

  const handleOpenBox = (box: BoxWithDetails) => {
    setActiveBox(box);
    setModalView('details');
    setSelectedBoxId(box.id);
  };

  useEffect(() => {
    if (selectedBoxId) {
      setModalView('details');
      if (skipNextFetchBoxIdRef.current === selectedBoxId) {
        skipNextFetchBoxIdRef.current = null;
        return;
      }
      loadBoxDetails(selectedBoxId);
    } else {
      boxDetailReqIdRef.current++;
      setLoadingBoxDetails(false);
      setActiveBox(null);
    }
  }, [selectedBoxId, loadBoxDetails]);

  // Load available stored parcels to pack (server-side search + pagination, never capped at 200)
  const loadAvailableStoredParcels = useCallback(
    async (opts: { offset?: number; append?: boolean; query?: string } = {}) => {
      const { offset = 0, append = false, query = pickerSearch } = opts;
      const reqId = ++pickerReqIdRef.current;
      try {
        if (append) setPickerLoadingMore(true);
        else setLoadingStoredParcels(true);

        const res = await repository.getParcelsPaginated({
          status: 'stored',
          query: query.trim() || undefined,
          limit: PICKER_PAGE_SIZE,
          offset,
        });
        if (reqId !== pickerReqIdRef.current) return;

        // Only parcels that have pieces remaining in warehouse storage
        const available = res.items.filter((p) => p.breakdown.stored_qty > 0);
        setStoredParcels((prev) =>
          append
            ? [...prev, ...available.filter((p) => !prev.some((existing) => existing.id === p.id))]
            : available
        );
        setPickerHasMore(res.hasMore);
        setPickerTotal(res.total);
        setPickerOffset(offset + res.items.length);

      } catch (err) {
        logDevError('Failed to load stored parcels:', err);
      } finally {
        if (reqId === pickerReqIdRef.current) {
          setLoadingStoredParcels(false);
          setPickerLoadingMore(false);
        }
      }
    },
    [repository, pickerSearch]
  );

  // Debounced picker search while in 'add_parcels' view
  useEffect(() => {
    if (modalView !== 'add_parcels') return;
    const timer = setTimeout(() => {
      void loadAvailableStoredParcels({ offset: 0, append: false, query: pickerSearch });
    }, 200);
    return () => clearTimeout(timer);
  }, [modalView, pickerSearch, loadAvailableStoredParcels]);

  const handleOpenAddParcelsView = () => {
    if (isBoxLocked) {
      void showLocked();
      return;
    }
    setPickerSearch('');
    picker.clear();
    setModalView('add_parcels');
  };

  // Create new box
  const handleCreateBox = async () => {
    if (isCreatingBox) return;
    setIsCreatingBox(true);
    try {
      const userId = user?.id || crypto.randomUUID();
      const newBox = await repository.createBox(userId);
      // Open modal immediately using returned newBox (no extra roundtrip needed)
      skipNextFetchBoxIdRef.current = newBox.id;
      setActiveBox(newBox);
      setModalView('details');
      setSelectedBoxId(newBox.id);
      if (selectedDate === 'all' || selectedDate === todayIso) {
        setBoxes((prev) => [newBox, ...prev.filter((b) => b.id !== newBox.id)]);
        setTotalCount((prev) => prev + 1);
      }
      void loadBoxes();
    } catch (err) {
      logDevError('Failed to create box:', err);
      await showAlert(R.createFailed, { title: R.failedTitle, tone: 'danger' });
    } finally {
      setIsCreatingBox(false);
    }
  };

  const selectedList = picker.list;

  // Add every ticked package to the box, one after another
  const handleAddSelectedToBox = async () => {
    if (!activeBox || packProgress || selectedList.length === 0) return;
    if (isBoxLocked) {
      await showLocked();
      return;
    }
    const bad = picker.firstInvalid;
    if (bad) {
      await showAlert(R.invalidQty(picker.maxFor(bad)), { title: R.invalidQtyTitle, tone: 'warning' });
      return;
    }

    const userId = user?.id || crypto.randomUUID();
    let done = 0;
    setPackProgress({ done, total: selectedList.length });
    try {
      for (const sel of selectedList) {
        setPackingItemId(sel.item.id);
        await repository.addParcelItemPiecesToBox(activeBox.id, sel.parcel.id, sel.item.id, picker.qtyFor(sel), userId, sel.contentId);
        done += 1;
        setPackProgress({ done, total: selectedList.length });
        picker.remove(sel.key);
      }
      await loadBoxDetails(activeBox.id);
      setModalView('details');
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : R.packFailed;
      await loadBoxDetails(activeBox.id);
      void loadAvailableStoredParcels({ offset: 0, append: false, query: pickerSearch });
      await showAlert(done > 0 ? `${R.addedSome(done, selectedList.length)} ${msg}` : msg, {
        title: R.failedTitle,
        tone: 'danger',
      });
    } finally {
      setPackingItemId(null);
      setPackProgress(null);
    }
  };

  const [editingWeight, setEditingWeight] = useState(false);
  useEffect(() => setEditingWeight(false), [selectedBoxId]);

  const handleSaveBoxDetails = async (data: BoxDetailsInput) => {
    if (!activeBox) return;
    try {
      const updated = await repository.updateBoxDetails(activeBox.id, data, user?.id || crypto.randomUUID());
      setActiveBox(updated);
      setBoxes((prev) => prev.map((b) => (b.id === updated.id ? updated : b)));
    } catch (err: unknown) {
      await showAlert(err instanceof Error ? err.message : R.failedTitle, { title: R.failedTitle, tone: 'danger' });
      throw err;
    }
  };

  // Remove parcel piece entry from box
  const handleRemoveFromBox = async (boxItemId: string) => {
    if (!activeBox || removingBoxItemId) return;
    if (isBoxLocked) {
      await showLocked();
      return;
    }
    setRemovingBoxItemId(boxItemId);
    try {
      const userId = user?.id || crypto.randomUUID();
      await repository.removeParcelItemPiecesFromBox(activeBox.id, boxItemId, userId);
      await loadBoxDetails(activeBox.id);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : R.removeFailed;
      await showAlert(msg, { title: R.failedTitle, tone: 'danger' });
    } finally {
      setRemovingBoxItemId(null);
    }
  };

  // Delete box
  const handleDeleteBox = async () => {
    if (!activeBox) return;
    if (activeBox.courier_id || activeBox.courier || activeBox.status !== 'active') {
      await showAlert(lockMessage, { title: R.cannotDeleteTitle, tone: 'warning' });
      return;
    }

    const confirmed = await showConfirm(R.deleteConfirmMsg, {
      title: R.deleteConfirmTitle,
      tone: 'danger',
      confirmText: R.deleteBox,
    });
    if (!confirmed) {
      return;
    }

    try {
      const userId = user?.id || crypto.randomUUID();
      await repository.deleteBox(activeBox.id, userId);
      setSelectedBoxId(null);
      await loadBoxes();
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : R.deleteFailed;
      await showAlert(msg, { title: R.failedTitle, tone: 'danger' });
    }
  };

  // Group box parcels by customer
  const groupedContents = useMemo(() => {
    if (!activeBox?.items) return [];
    const map = new Map<
      string,
      {
        customerName: string;
        customerCode: string;
        items: typeof activeBox.items;
        totalPieces: number;
        itemPieces: number;
        totalWeight: number;
      }
    >();

    for (const it of activeBox.items) {
      const p = it.parcel;
      const custId = p.customer_id;
      const custName = p.customer?.name || 'Unknown';
      const custCode = p.customer?.code || '';

      if (!map.has(custId)) {
        map.set(custId, {
          customerName: custName,
          customerCode: custCode,
          items: [],
          totalPieces: 0,
          itemPieces: 0,
          totalWeight: 0,
        });
      }

      const entry = map.get(custId)!;
      entry.items.push(it);
      if (it.content) entry.itemPieces += it.qty;
      else entry.totalPieces += 1;
      entry.totalWeight += it.weight_kg;
    }

    return Array.from(map.values());
  }, [activeBox?.items]);

  // ---------------------------------------------------------------------------
  // Render helpers
  // ---------------------------------------------------------------------------

  const isAllDates = selectedDate === 'all';
  const canDelete = Boolean(activeBox) && !activeBox?.courier_id && !activeBox?.courier && activeBox?.status === 'active';
  const activeStatus = activeBox ? getBoxStatus(activeBox) : null;
  const boxPhotoCount = (activeBox?.photos || []).length;
  const activeTruck = activeBox?.courier?.truck_no || activeBox?.courier?.courier_code || '';

  // All photos of the open box: box photos first (deletable when unlocked), then contents photos.
  const activeBoxPhotos: LightboxPhoto[] = useMemo(() => {
    if (!activeBox) return [];
    return [
      ...(activeBox.photos || []).map((bp, i) => ({
        id: !isBoxLocked ? bp.id : undefined,
        url: bp.url,
        title: activeBox.box_code,
        subtitle: `${R.boxPhotos} · ${i + 1}`,
      })),
      ...(activeBox.items || []).flatMap((it) => {
        const { photos } = linkPhotos(it.item, it.content?.id);
        return photos.map((ph) => ({
          id: undefined,
          url: ph.url,
          title: it.parcel?.customer?.name || it.parcel?.parcel_code || activeBox.box_code,
          subtitle: `${it.parcel?.parcel_code} · ${packageLabel(it.item)}`,
        }));
      }),
    ];
  }, [activeBox, isBoxLocked]);

  // Close the box sheet with Esc (the lightbox handles its own Esc first)
  useEffect(() => {
    if (!selectedBoxId || isLightboxOpen) return;
    const onKey = (e: KeyboardEvent) => {
      // a confirm/alert (native <dialog>) on top handles its own Esc
      if (e.key !== 'Escape' || document.querySelector('dialog[open]')) return;
      if (modalView === 'add_parcels') setModalView('details');
      else setSelectedBoxId(null);
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [selectedBoxId, isLightboxOpen, modalView]);

  // Auto-load the next page when the end of the list scrolls into view.
  const loadMoreRef = useRef(handleLoadMore);
  loadMoreRef.current = handleLoadMore;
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

  const searchBox = (
    <div className="relative flex-1 md:max-w-md">
      <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
      <input
        type="search"
        value={searchQuery}
        onChange={(e) => setSearchQuery(e.target.value)}
        placeholder={R.searchBoxes}
        aria-label={R.searchBoxes}
        className="w-full h-10 pl-9 pr-9 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-lg text-base md:text-[13px] text-slate-900 dark:text-slate-100 placeholder:text-slate-400 focus:outline-none focus:border-[#1E75BB] focus:ring-2 focus:ring-[#1E75BB]/20 [&::-webkit-search-cancel-button]:hidden"
      />
      {searchQuery && (
        <button
          type="button"
          onClick={() => setSearchQuery('')}
          aria-label={R.clearSearch}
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
            {R.title}
            {isSyncing && <Loader2 className="w-4 h-4 animate-spin text-slate-400" aria-label={strings.ui.syncing} />}
          </h1>
          <p className="text-[13px] text-slate-500 dark:text-slate-400 mt-0.5 tabular-nums">
            {loading ? '\u00A0' : R.boxesCount(totalCount)}
          </p>
        </div>
        <button
          type="button"
          onClick={handleCreateBox}
          disabled={isCreatingBox}
          className="h-9 px-3.5 shrink-0 bg-[#1E75BB] hover:bg-[#165B94] active:bg-[#124673] disabled:opacity-60 text-white rounded-lg text-[13px] font-semibold flex items-center gap-1.5 transition-colors"
        >
          {isCreatingBox ? <Loader2 className="w-4 h-4 animate-spin" /> : <Plus className="w-4 h-4" />}
          <span className="md:hidden">{R.newBoxShort}</span>
          <span className="hidden md:inline">{R.newBoxLong}</span>
        </button>
      </div>

      {/* Phone: date bar stays pinned; search scrolls away */}
      <div className="md:hidden sticky top-0 z-20 -mx-3 sm:-mx-5 px-1.5 sm:px-3 mt-3 bg-[#FAF9F6]/95 dark:bg-slate-950/95 backdrop-blur-sm border-b border-slate-200/70 dark:border-slate-800">
        <DateNavigator />
      </div>
      <div className="md:hidden mt-3">{searchBox}</div>

      {/* Desktop: search + date on one row */}
      <div className="hidden md:flex items-center justify-between gap-4 mt-5 pb-3 border-b border-slate-200 dark:border-slate-800">
        {searchBox}
        <DateNavigator />
      </div>

      {/* Box cards */}
      <div className="mt-2.5 md:mt-3">
        {loading ? (
          <BoxCardSkeleton />
        ) : boxes.length === 0 ? (
          <div className="px-6 py-16 text-center bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-[10px]">
            <Boxes className="w-10 h-10 text-slate-300 dark:text-slate-600 mx-auto" />
            <p className="mt-3 text-sm text-slate-600 dark:text-slate-300">
              {debouncedSearch
                ? R.emptySearch(debouncedSearch)
                : isAllDates
                ? R.emptyAllDates
                : R.emptyForDay(formatDisplayDate(selectedDate))}
            </p>
            <div className="mt-4 flex items-center justify-center gap-2">
              {debouncedSearch ? (
                <button type="button" onClick={() => setSearchQuery('')} className="h-10 px-4 rounded-lg text-sm font-semibold text-[#1E75BB] hover:bg-blue-50 dark:hover:bg-slate-800">
                  {R.clearSearch}
                </button>
              ) : (
                <>
                  {!isAllDates && (
                    <button type="button" onClick={() => setSelectedDate('all')} className="h-10 px-4 rounded-lg text-sm font-semibold text-[#1E75BB] hover:bg-blue-50 dark:hover:bg-slate-800">
                      {R.showAllDates}
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={handleCreateBox}
                    disabled={isCreatingBox}
                    className="h-10 px-4 rounded-lg text-sm font-semibold bg-[#1E75BB] hover:bg-[#165B94] text-white disabled:opacity-60 inline-flex items-center gap-1.5"
                  >
                    {isCreatingBox ? <Loader2 className="w-4 h-4 animate-spin" /> : <Plus className="w-4 h-4" />}
                    {R.newBoxLong}
                  </button>
                </>
              )}
            </div>
          </div>
        ) : (
          <ul className="grid grid-cols-1 gap-2 md:grid-cols-2 xl:grid-cols-3">
            {boxes.map((box) => (
              <li key={box.id} className="min-w-0">
                <BoxCard box={box} showDate={isAllDates || !!debouncedSearch} onOpen={() => handleOpenBox(box)} />
              </li>
            ))}
          </ul>
        )}
      </div>

      {/* Infinite scroll footer */}
      {!loading && boxes.length > 0 && (
        <div className="py-5 text-center text-sm text-slate-500 dark:text-slate-400">
          {hasMore ? (
            <>
              <div ref={sentinelRef} />
              {loadingMore ? (
                <span className="inline-flex items-center gap-2">
                  <Loader2 className="w-4 h-4 animate-spin" />
                  {R.loadingMore}
                </span>
              ) : (
                <button type="button" onClick={handleLoadMore} className="h-10 px-4 rounded-lg font-semibold text-[#1E75BB] hover:bg-blue-50 dark:hover:bg-slate-800">
                  {R.loadMore} ({boxes.length} / {totalCount})
                </button>
              )}
            </>
          ) : (
            totalCount > PAGE_SIZE && R.allShown(totalCount)
          )}
        </div>
      )}

      {/* ---------- Box sheet ---------- */}
      {selectedBoxId && (
        <div className="fixed inset-0 z-50 flex flex-col justify-end md:justify-center md:items-center md:p-6 font-ui">
          <div className="absolute inset-0 bg-slate-950/50 dark:bg-black/80 backdrop-blur-[2px] motion-safe:animate-fade-in" onClick={() => setSelectedBoxId(null)} aria-hidden />

          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="box-sheet-title"
            className={`relative z-10 w-full md:max-w-[600px] ${modalView === 'add_parcels' && activeBox ? 'h-[94dvh] md:h-[88vh]' : 'max-h-[94dvh] md:max-h-[88vh]'} flex flex-col bg-[#F4F5F7] dark:bg-slate-950 rounded-t-2xl md:rounded-xl shadow-2xl dark:ring-1 dark:ring-white/10 overflow-hidden text-slate-800 dark:text-slate-100 motion-safe:animate-sheet-up`}
          >
            {!activeBox ? (
              <div className="flex-1 py-20 flex items-center justify-center">
                <Loader2 className="w-6 h-6 animate-spin text-[#1E75BB]" aria-label={strings.common.loading} />
              </div>
            ) : modalView === 'details' ? (
              <>
                {/* Header */}
                <div className="shrink-0 bg-white dark:bg-slate-900 border-b border-slate-200 dark:border-slate-800">
                  <div className="md:hidden mx-auto mt-1.5 h-1 w-8 rounded-full bg-slate-300 dark:bg-slate-700" aria-hidden />
                  <div className="flex items-start gap-2 pl-4 pr-1.5 pt-2.5">
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2 min-w-0">
                        <h2 id="box-sheet-title" className="truncate text-[17px] font-semibold text-slate-900 dark:text-white tabular-nums">
                          {activeBox.box_code}
                        </h2>
                        {activeStatus && <StatusTag tone={activeStatus.tone} label={activeStatus.label} className="shrink-0" />}
                        {loadingBoxDetails && <Loader2 className="w-3.5 h-3.5 animate-spin text-slate-400 shrink-0" aria-hidden />}
                      </div>
                      <div className="mt-0.5 flex items-center gap-1.5 text-[13px] text-slate-500 dark:text-slate-400 tabular-nums">
                        <span>{formatShortDate(activeBox.created_at)}</span>
                        {(activeBox.size_note || (activeBox.length_cm || 0) > 0) && (
                          <>
                            <span aria-hidden>·</span>
                            <span className="whitespace-nowrap">{activeBox.size_note || `${activeBox.length_cm}×${activeBox.width_cm}×${activeBox.height_cm} cm`}</span>
                          </>
                        )}
                        {activeTruck && (
                          <>
                            <span aria-hidden>·</span>
                            <span className="inline-flex items-center gap-1 min-w-0">
                              <Truck className="w-3.5 h-3.5 shrink-0" aria-hidden />
                              <span className="truncate">{activeTruck}</span>
                            </span>
                          </>
                        )}
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={() => setSelectedBoxId(null)}
                      aria-label={R.close}
                      className="w-9 h-9 shrink-0 rounded-md flex items-center justify-center text-slate-400 hover:text-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 dark:hover:text-white transition-colors"
                    >
                      <X className="w-5 h-5" />
                    </button>
                  </div>

                </div>

                {/* Body */}
                <div className="flex-1 min-h-0 overflow-y-auto overscroll-contain px-3 py-3 md:px-4 space-y-3">
                  {isBoxLocked && (
                    <div className="flex items-start gap-2 px-3 py-2 rounded-lg bg-amber-50 text-amber-900 dark:bg-amber-950/40 dark:text-amber-200 text-[13px]">
                      <Lock className="w-4 h-4 mt-px shrink-0" aria-hidden />
                      <span>{lockMessage}</span>
                    </div>
                  )}

                  {/* Box card: weight on top, photos below. "Add photo" stays first so it never scrolls out of reach. */}
                  {(() => {
                    const hasItems = (activeBox.items?.length || 0) > 0;
                    const weighed = (activeBox.weight_kg || 0) > 0;
                    const canWeigh = !isBoxLocked && hasItems;
                    // The size is shown next to the date in the header
                    const caption = !hasItems ? '' : weighed ? strings.pkg.weighed : strings.pkg.notWeighedItemsTotal;
                    return (
                  <section className="rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900">
                    <div className="flex items-center gap-3 px-3 py-2.5">
                      <div className="min-w-0 flex-1">
                        <p className="text-[13px] text-slate-500 dark:text-slate-400">{R.weight}</p>
                        <p className="flex items-baseline gap-2 min-w-0">
                          <span className="text-lg font-semibold text-slate-900 dark:text-white tabular-nums">{formatKg(activeBox.total_weight_kg)}</span>
                          {caption && (
                            <span className={`text-xs truncate ${weighed ? 'text-emerald-700 dark:text-emerald-400' : 'text-slate-500 dark:text-slate-400'}`}>{caption}</span>
                          )}
                        </p>
                      </div>
                      {canWeigh && !editingWeight && (
                        <button
                          type="button"
                          onClick={() => setEditingWeight(true)}
                          aria-label={weighed ? strings.pkg.editBoxWeight : strings.pkg.weighBox}
                          className="h-9 px-3 rounded-md text-sm font-semibold text-[#1E75BB] dark:text-[#5BA3DC] hover:bg-[#E8F1FA] dark:hover:bg-[#1E75BB]/15 transition-colors"
                        >
                          {weighed ? strings.pkg.editShort : strings.pkg.weigh}
                        </button>
                      )}
                    </div>
                    {editingWeight && canWeigh && (
                      <div className="px-3 pb-3">
                        <BoxWeightEditor box={activeBox} onSave={handleSaveBoxDetails} onClose={() => setEditingWeight(false)} />
                      </div>
                    )}
                  {(!isBoxLocked || boxPhotoCount > 0) && (
                    <div className="border-t border-slate-100 dark:border-slate-800 p-3">
                      <div className="flex items-center justify-between gap-2">
                        <h3 className="text-[13px] text-slate-500 dark:text-slate-400">
                          {R.boxPhotos}
                          {boxPhotoCount > 0 && (
                            <span className={`ml-1 tabular-nums ${boxPhotoCount >= MAX_BOX_PHOTOS ? 'text-amber-600 dark:text-amber-400' : 'text-slate-400'}`}>
                              {isBoxLocked ? boxPhotoCount : `${boxPhotoCount}/${MAX_BOX_PHOTOS}`}
                            </span>
                          )}
                        </h3>
                        {!isBoxLocked && boxPhotoCount === 0 && (
                          <button
                            type="button"
                            onClick={() => boxFileInputRef.current?.click()}
                            disabled={isUploadingPhoto}
                            className="-my-1 h-8 px-2.5 rounded-md text-[13px] font-semibold text-[#1E75BB] dark:text-[#5BA3DC] hover:bg-[#E8F1FA] dark:hover:bg-[#1E75BB]/15 flex items-center gap-1.5 transition-colors disabled:opacity-60"
                          >
                            {isUploadingPhoto && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                            {R.addPhoto}
                          </button>
                        )}
                      </div>
                      {!isBoxLocked && (
                        <PhotoInput ref={boxFileInputRef} onChange={handleUploadBoxPhoto} />
                      )}
                      {boxPhotoCount > 0 && (
                        <div className="mt-2 flex gap-2 overflow-x-auto scrollbar-none -mx-1 px-1 pt-1.5">
                          {!isBoxLocked && boxPhotoCount < MAX_BOX_PHOTOS && (
                            <button
                              type="button"
                              onClick={() => boxFileInputRef.current?.click()}
                              disabled={isUploadingPhoto}
                              className="w-16 h-16 shrink-0 rounded-md border border-dashed border-slate-300 dark:border-slate-700 text-slate-500 dark:text-slate-400 hover:border-[#1E75BB] hover:text-[#1E75BB] hover:bg-[#E8F1FA]/60 dark:hover:bg-[#1E75BB]/10 flex flex-col items-center justify-center gap-0.5 text-[11px] font-medium transition-colors disabled:opacity-60"
                            >
                              {isUploadingPhoto ? <Loader2 className="w-4 h-4 animate-spin" /> : <span className="text-lg leading-none">+</span>}
                              {R.addPhoto}
                            </button>
                          )}
                          {(activeBox.photos || []).map((p, pIdx) => (
                            <div key={p.id} className="relative w-16 h-16 shrink-0 mr-1">
                              <button
                                type="button"
                                onClick={() => handleOpenLightbox(activeBoxPhotos, pIdx)}
                                aria-label={R.viewPhoto(pIdx + 1)}
                                className="w-full h-full rounded-md overflow-hidden bg-slate-100 dark:bg-slate-800 ring-1 ring-slate-200 dark:ring-slate-700"
                              >
                                <img src={p.thumbnail_url || p.url} alt="" loading="lazy" className="w-full h-full object-cover" />
                              </button>
                              {!isBoxLocked && (
                                <button
                                  type="button"
                                  onClick={async () => {
                                    const ok = await showConfirm(R.deletePhotoConfirmMsg, {
                                      title: R.deletePhotoConfirmTitle,
                                      tone: 'danger',
                                      confirmText: R.deleteBox,
                                    });
                                    if (ok) void handleDeleteBoxPhoto(p.id);
                                  }}
                                  aria-label={R.deletePhoto}
                                  className="absolute -top-1.5 -right-1.5 w-6 h-6 rounded-full bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 shadow-sm text-slate-500 hover:text-red-600 flex items-center justify-center"
                                >
                                  <X className="w-3.5 h-3.5" />
                                </button>
                              )}
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  )}
                  </section>
                    );
                  })()}

                  {/* Contents, grouped by customer */}
                  {groupedContents.length === 0 ? (
                    <div className="rounded-lg border border-dashed border-slate-300 dark:border-slate-700 px-4 py-8 text-center">
                      <p className="text-sm text-slate-500 dark:text-slate-400">{R.emptyBox}</p>
                      {!isBoxLocked && (
                        <button
                          type="button"
                          onClick={handleOpenAddParcelsView}
                          className="mt-3 h-10 px-4 rounded-lg bg-[#1E75BB] hover:bg-[#165B94] text-white text-sm font-semibold inline-flex items-center gap-1.5"
                        >
                          <PackagePlus className="w-4 h-4" />
                          {R.addParcels}
                        </button>
                      )}
                    </div>
                  ) : (
                    <section className="space-y-2">
                      <h3 className="px-1 text-xs font-medium text-slate-600 dark:text-slate-400">{R.contents}</h3>
                      {groupedContents.map((group, gIdx) => (
                        <div key={gIdx} className="rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 overflow-hidden">
                          <div className="flex items-center gap-2 px-3 h-10 border-b border-slate-100 dark:border-slate-800">
                            <span className="min-w-0 truncate text-sm font-semibold text-slate-900 dark:text-white" title={group.customerName}>
                              {group.customerName}
                            </span>
                            {group.customerCode && (
                              <span className="shrink-0 inline-flex items-center h-5 px-1.5 rounded bg-[#E8F1FA] dark:bg-[#1E75BB]/20 text-[#1E75BB] dark:text-[#8CC4F0] text-[11px] font-semibold tabular-nums">
                                {group.customerCode}
                              </span>
                            )}
                            <span className="ml-auto shrink-0 text-xs text-slate-500 dark:text-slate-400 tabular-nums">
                              {formatPkgsAndItems(group.totalPieces, group.itemPieces)} ·{' '}
                              <span className="font-semibold text-slate-900 dark:text-white">{formatKg(group.totalWeight)}</span>
                            </span>
                          </div>
                          <ul className="divide-y divide-slate-100 dark:divide-slate-800">
                            {group.items.map((it) => {
                              const pkgName = packageLabel(it.item);
                              // Some items only: that item's photos, else the package photo (labelled as such)
                              const shown = linkPhotos(it.item, it.content?.id);
                              const photos = shown.photos.map((ph) => ({
                                url: ph.url,
                                thumbnailUrl: ph.thumbnailUrl,
                                title: it.parcel.customer?.name || it.parcel.parcel_code,
                                subtitle: `${it.parcel.parcel_code} · ${it.content ? it.content.name || pkgName : pkgName}`,
                              }));
                              const label = it.content ? `${it.qty} × ${it.content.name || strings.pkg.itemName}` : pkgName;
                              return (
                                <li key={it.id} className="flex items-center gap-3 pl-3 pr-1.5 py-2">
                                  {photos.length > 0 ? (
                                    <button
                                      type="button"
                                      onClick={() => handleOpenLightbox(photos, 0)}
                                      aria-label={R.viewPhoto(1)}
                                      className="relative w-10 h-10 shrink-0 rounded-md overflow-hidden bg-slate-100 dark:bg-slate-800 ring-1 ring-slate-200 dark:ring-slate-700"
                                    >
                                      <img src={photos[0].thumbnailUrl} alt="" loading="lazy" className="w-full h-full object-cover" />
                                      {photos.length > 1 && (
                                        <span className="absolute bottom-0 right-0 px-0.5 h-3.5 rounded-tl bg-slate-900/75 text-white text-[9px] font-semibold tabular-nums flex items-center">
                                          +{photos.length - 1}
                                        </span>
                                      )}
                                    </button>
                                  ) : (
                                    <span className="w-10 h-10 shrink-0 rounded-md border border-dashed border-slate-300 dark:border-slate-700 flex items-center justify-center text-slate-300 dark:text-slate-600" aria-hidden>
                                      <ImageOff className="w-3.5 h-3.5" />
                                    </span>
                                  )}
                                  <div className="min-w-0 flex-1">
                                    <div className="truncate text-sm font-medium text-slate-900 dark:text-white" title={label}>
                                      {label}
                                    </div>
                                    <div className="text-xs text-slate-500 dark:text-slate-400 tabular-nums truncate">
                                      {it.parcel.parcel_code} · {it.content ? strings.pkg.fromPackage(pkgName) : it.item?.opened ? strings.pkg.restOfPackage : strings.pkg.wholePackage} ·{' '}
                                      {it.weight_known ? formatKg(it.weight_kg) : strings.pkg.noKg}
                                    </div>
                                  </div>
                                  {!isBoxLocked && (
                                    <button
                                      type="button"
                                      onClick={() => handleRemoveFromBox(it.id)}
                                      disabled={Boolean(removingBoxItemId)}
                                      aria-label={R.removeItem(`${it.parcel.parcel_code} ${label}`)}
                                      title={strings.repacking.removeParcelFromBox}
                                      className="w-9 h-9 shrink-0 rounded-md flex items-center justify-center text-red-500 bg-red-50 hover:bg-red-100 dark:bg-red-950/30 dark:hover:bg-red-950/60 dark:text-red-400 disabled:opacity-50 transition-colors"
                                    >
                                      {removingBoxItemId === it.id ? <Loader2 className="w-4 h-4 animate-spin" /> : <Trash2 className="w-4 h-4" />}
                                    </button>
                                  )}
                                </li>
                              );
                            })}
                          </ul>
                        </div>
                      ))}
                    </section>
                  )}
                </div>

                {/* Footer */}
                {!isBoxLocked && (
                  <div className="shrink-0 flex items-center gap-2 px-3 md:px-4 py-2.5 bg-white dark:bg-slate-900 border-t border-slate-200 dark:border-slate-800 pb-[max(0.625rem,env(safe-area-inset-bottom))]">
                    {canDelete && (
                      <button
                        type="button"
                        onClick={handleDeleteBox}
                        className="h-10 px-3 rounded-lg text-[13px] font-semibold text-red-600 bg-red-50 hover:bg-red-100 dark:bg-red-950/30 dark:hover:bg-red-950/60 dark:text-red-400 flex items-center gap-1.5 transition-colors"
                      >
                        <Trash2 className="w-4 h-4" />
                        {R.deleteBox}
                      </button>
                    )}
                    {groupedContents.length > 0 && (
                      <button
                        type="button"
                        onClick={handleOpenAddParcelsView}
                        className="ml-auto h-10 px-4 rounded-lg bg-[#1E75BB] hover:bg-[#165B94] active:bg-[#124673] text-white text-[13px] font-semibold flex items-center gap-1.5 transition-colors"
                      >
                        <PackagePlus className="w-4 h-4" />
                        {R.addParcels}
                      </button>
                    )}
                  </div>
                )}
              </>
            ) : (
              /* ---------- Add parcels view ---------- */
              <>
                <div className="shrink-0 bg-white dark:bg-slate-900 border-b border-slate-200 dark:border-slate-800">
                  <div className="md:hidden mx-auto mt-1.5 h-1 w-8 rounded-full bg-slate-300 dark:bg-slate-700" aria-hidden />
                  <div className="flex items-center gap-1 px-1.5 h-12">
                    <button
                      type="button"
                      onClick={() => setModalView('details')}
                      aria-label={R.back}
                      className="w-9 h-9 shrink-0 rounded-md flex items-center justify-center text-slate-500 hover:text-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 dark:hover:text-white transition-colors"
                    >
                      <ArrowLeft className="w-5 h-5" />
                    </button>
                    <h2 id="box-sheet-title" className="flex-1 min-w-0 truncate text-[15px] font-semibold text-slate-900 dark:text-white">
                      {R.addTo(activeBox.box_code)}
                    </h2>
                    <button
                      type="button"
                      onClick={() => setSelectedBoxId(null)}
                      aria-label={R.close}
                      className="w-9 h-9 shrink-0 rounded-md flex items-center justify-center text-slate-400 hover:text-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 dark:hover:text-white transition-colors"
                    >
                      <X className="w-5 h-5" />
                    </button>
                  </div>
                  <div className="relative px-3 md:px-4 pb-3">
                    <Search className="w-4 h-4 text-slate-400 absolute left-6 md:left-7 top-5 -translate-y-1/2 pointer-events-none" />
                    <input
                      type="search"
                      value={pickerSearch}
                      onChange={(e) => setPickerSearch(e.target.value)}
                      placeholder={R.pickerSearch}
                      aria-label={R.pickerSearch}
                      autoFocus
                      className="w-full h-10 pl-9 pr-9 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-lg text-base md:text-[13px] text-slate-900 dark:text-slate-100 placeholder:text-slate-400 focus:outline-none focus:border-[#1E75BB] focus:ring-2 focus:ring-[#1E75BB]/20 [&::-webkit-search-cancel-button]:hidden"
                    />
                    {pickerSearch && (
                      <button
                        type="button"
                        onClick={() => setPickerSearch('')}
                        aria-label={R.clearSearch}
                        className="absolute right-4 md:right-5 top-5 -translate-y-1/2 w-8 h-8 flex items-center justify-center text-slate-400 hover:text-slate-700 dark:hover:text-slate-200"
                      >
                        <X className="w-4 h-4" />
                      </button>
                    )}
                  </div>
                </div>

                <div className="flex-1 min-h-0 overflow-y-auto overscroll-contain px-3 py-3 md:px-4 space-y-2">
                  {loadingStoredParcels ? (
                    <div className="py-16 flex justify-center">
                      <Loader2 className="w-6 h-6 animate-spin text-[#1E75BB]" aria-label={strings.common.loading} />
                    </div>
                  ) : storedParcels.length === 0 ? (
                    <div className="px-4 py-12 text-center text-sm text-slate-500 dark:text-slate-400">
                      {pickerSearch.trim() ? R.noStoredMatch(pickerSearch.trim()) : R.noStored}
                    </div>
                  ) : (
                    storedParcels.map((p) => {
                      const availableItems = availablePackages(p);
                      if (availableItems.length === 0) return null;
                      const ps = picker.parcelState(p);
                      return (
                        <article key={p.id} className="rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 overflow-hidden">
                          <div className="flex items-center gap-2 pl-1.5 pr-3 pt-1.5 pb-1">
                            <CheckButton
                              checked={ps.checked}
                              mixed={ps.mixed}
                              onClick={() => picker.toggleParcel(p)}
                              label={R.selectParcel(p.parcel_code)}
                              disabled={Boolean(packProgress)}
                            />
                            <span className="min-w-0 truncate text-sm font-semibold text-slate-900 dark:text-white" title={p.customer?.name}>
                              {p.customer?.name || strings.parcelsList.customerLabel}
                            </span>
                            {p.customer?.code && (
                              <span className="shrink-0 inline-flex items-center h-5 px-1.5 rounded bg-[#E8F1FA] dark:bg-[#1E75BB]/20 text-[#1E75BB] dark:text-[#8CC4F0] text-[11px] font-semibold tabular-nums">
                                {p.customer.code}
                              </span>
                            )}
                            <span className="ml-auto shrink-0 text-xs text-slate-500 dark:text-slate-400 tabular-nums">
                              {p.parcel_code} · {formatShortDate(p.received_at)}
                            </span>
                          </div>
                          <ul className="divide-y divide-slate-100 dark:divide-slate-800">
                            {availableItems.map((it) => (
                              <PackagePickRows
                                key={it.id}
                                parcel={p}
                                item={it}
                                picker={picker}
                                busyItemId={packingItemId}
                                disabled={Boolean(packProgress)}
                              />
                            ))}
                          </ul>
                        </article>
                      );
                    })
                  )}
                  {!loadingStoredParcels && pickerHasMore && (
                    <button
                      type="button"
                      disabled={pickerLoadingMore}
                      onClick={() => void loadAvailableStoredParcels({ offset: pickerOffset, append: true, query: pickerSearch })}
                      className="w-full h-10 rounded-lg text-sm font-semibold text-[#1E75BB] hover:bg-blue-50 dark:hover:bg-slate-800 flex items-center justify-center gap-2"
                    >
                      {pickerLoadingMore && <Loader2 className="w-4 h-4 animate-spin" />}
                      {R.loadMoreParcels(storedParcels.length, pickerTotal)}
                    </button>
                  )}
                </div>

                {/* Add-all bar */}
                <div className="shrink-0 flex items-center gap-3 px-3 md:px-4 py-2.5 bg-white dark:bg-slate-900 border-t border-slate-200 dark:border-slate-800 pb-[max(0.625rem,env(safe-area-inset-bottom))]">
                  <div className="min-w-0 flex-1 text-[13px] tabular-nums">
                    {selectedList.length === 0 ? (
                      <span className="text-slate-500 dark:text-slate-400">{R.tickHint}</span>
                    ) : (
                      <>
                        <div className="font-semibold text-slate-900 dark:text-white">{formatPkgsAndItems(picker.wholeCount, picker.itemPieces)}</div>
                        <div className="text-xs text-slate-500 dark:text-slate-400">
                          <button
                            type="button"
                            onClick={() => picker.clear()}
                            disabled={Boolean(packProgress)}
                            className="ml-2 font-medium text-[#1E75BB] dark:text-[#5AA7E6] hover:underline disabled:opacity-50"
                          >
                            {R.clearSelection}
                          </button>
                        </div>
                      </>
                    )}
                  </div>
                  <button
                    type="button"
                    onClick={handleAddSelectedToBox}
                    disabled={selectedList.length === 0 || Boolean(packProgress)}
                    className="shrink-0 h-10 px-4 rounded-lg bg-[#1E75BB] hover:bg-[#165B94] active:bg-[#124673] disabled:bg-slate-300 dark:disabled:bg-slate-700 disabled:text-white/90 text-white text-[13px] font-semibold flex items-center gap-1.5 transition-colors"
                  >
                    {packProgress ? <Loader2 className="w-4 h-4 animate-spin" /> : <PackagePlus className="w-4 h-4" />}
                    {packProgress ? R.adding(packProgress.done, packProgress.total) : R.addToBox}
                  </button>
                </div>
              </>
            )}
          </div>
        </div>
      )}

      {/* Photo Lightbox */}
      {isLightboxOpen && (
        <PhotoLightbox
          photos={lightboxPhotos}
          initialIndex={lightboxIndex}
          onClose={() => setIsLightboxOpen(false)}
          onDeletePhoto={
            activeBox && !isBoxLocked
              ? async (photoId) => {
                  await handleDeleteBoxPhoto(photoId);
                  setIsLightboxOpen(false);
                }
              : undefined
          }
        />
      )}
    </div>
  );
};

// ---------------------------------------------------------------------------
// List pieces
// ---------------------------------------------------------------------------

const MAX_CUSTOMERS_SHOWN = 3;

/** Customers in a box, heaviest first, with their kg (packages and item pieces mixed). */
function customerChips(box: BoxWithDetails): { name: string; kg: number }[] {
  const map = new Map<string, { name: string; kg: number }>();
  for (const it of box.items || []) {
    const id = it.parcel?.customer_id || it.parcel_id;
    const entry = map.get(id) || { name: it.parcel?.customer?.name || it.parcel?.parcel_code || '—', kg: 0 };
    entry.kg += it.weight_kg || 0;
    map.set(id, entry);
  }
  return [...map.values()].sort((a, b) => b.kg - a.kg);
}

/** Short kg for chips: "12.4 kg", "130 kg". */
const kgShort = (kg: number) => `${kg >= 100 ? Math.round(kg).toLocaleString('en-US') : (Math.round(kg * 10) / 10).toString()} kg`;

/** First photo to show on the card: a box photo, else a contents photo. */
function boxPreview(box: BoxWithDetails): { url: string | null; total: number } {
  const boxPhotos = box.photos || [];
  const contents = (box.items || []).flatMap((it) => linkPhotos(it.item, it.content?.id).photos.map((p) => p.thumbnailUrl));
  const url = boxPhotos[0]?.thumbnail_url || boxPhotos[0]?.url || contents[0] || null;
  return { url, total: boxPhotos.length + contents.length };
}

const BoxCard: React.FC<{ box: BoxWithDetails; showDate: boolean; onOpen: () => void }> = ({ box, showDate, onOpen }) => {
  const status = getBoxStatus(box);
  const chips = customerChips(box);
  // Three chips only when the names are short enough to fit on one line; otherwise two + "+N more".
  const fitsThree = chips.length <= MAX_CUSTOMERS_SHOWN && chips.reduce((n, c) => n + c.name.length, 0) <= 26;
  const shown = chips.length <= 2 || fitsThree ? chips : chips.slice(0, 2);
  const more = chips.length - shown.length;
  const preview = boxPreview(box);
  const truck = box.courier?.truck_no || box.courier?.courier_code;

  return (
    <button
      type="button"
      onClick={onOpen}
      className="relative w-full h-full text-left flex gap-3 pl-3.5 pr-3 py-2.5 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg overflow-hidden hover:border-slate-300 dark:hover:border-slate-700 hover:shadow-[0_2px_6px_rgba(16,24,40,0.06)] active:bg-slate-50 dark:active:bg-slate-800/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#1E75BB] transition-[box-shadow,border-color] cursor-pointer"
    >
      <span aria-hidden="true" className={`absolute inset-y-0 left-0 w-[3px] ${STATUS_STYLE[status.tone].stripe}`} />

      {preview.url ? (
        <span className="relative w-12 h-12 shrink-0 rounded-md overflow-hidden bg-slate-100 dark:bg-slate-800">
          <img src={preview.url} alt="" loading="lazy" decoding="async" className="w-full h-full object-cover" />
          {preview.total > 1 && (
            <span className="absolute bottom-0 right-0 bg-black/70 text-white text-[10px] font-semibold leading-none px-1 py-0.5 rounded-tl">
              +{preview.total - 1}
            </span>
          )}
        </span>
      ) : (
        <span className="w-12 h-12 shrink-0 rounded-md border border-dashed border-slate-300 dark:border-slate-700 flex items-center justify-center" aria-hidden>
          <Boxes className="w-4 h-4 text-slate-400 dark:text-slate-500" />
        </span>
      )}

      <div className="flex-1 min-w-0">
        {/* Line 1: box code · status */}
        <div className="flex items-center justify-between gap-2">
          <h3 className="min-w-0 text-sm font-semibold text-slate-900 dark:text-white truncate tabular-nums">{box.box_code}</h3>
          <StatusTag tone={status.tone} label={status.label} className="shrink-0" />
        </div>

        {/* Line 2: packages (+truck, +date) · pieces and weight */}
        <div className="mt-0.5 flex items-center justify-between gap-2 text-xs tabular-nums">
          <span className="min-w-0 flex items-center gap-1 text-slate-500 dark:text-slate-400">
            {truck && <Truck className="w-3.5 h-3.5 shrink-0 self-center" aria-hidden />}
            <span className="truncate">
              {[truck, showDate ? formatShortDate(box.created_at) : '', !truck && !showDate && (box.parcels_count || 0) > 0 ? R.packagesN(box.parcels_count || 0) : '']
                .filter(Boolean)
                .join(' · ')}
            </span>
          </span>
          <span className="shrink-0 text-slate-500 dark:text-slate-400">
            {formatPkgsAndItems(box.total_pieces, box.content_pieces)} ·{' '}
            <span className="text-[13px] font-semibold text-slate-900 dark:text-white">{formatKg(box.total_weight_kg)}</span>
          </span>
        </div>

        {/* Line 3: customers inside */}
        <div className="mt-1.5 flex gap-1 overflow-hidden">
          {chips.length === 0 ? (
            <span className="text-xs text-slate-400 dark:text-slate-500">{R.emptyBoxCard}</span>
          ) : (
            <>
              {shown.map((c, i) => (
                <span key={i} className={`min-w-0 inline-flex items-center gap-1.5 h-5 px-1.5 rounded bg-slate-100 dark:bg-slate-800 text-xs text-slate-600 dark:text-slate-300 ${shown.length > 1 ? 'max-w-[45%]' : 'max-w-full'}`}>
                  <span className="truncate" title={c.name}>{c.name}</span>
                  <span className="shrink-0 pl-1.5 border-l border-slate-300 dark:border-slate-600 font-semibold text-slate-900 dark:text-white tabular-nums">{kgShort(c.kg)}</span>
                </span>
              ))}
              {more > 0 && (
                <span className="inline-flex items-center h-5 px-1.5 rounded border border-dashed border-slate-300 dark:border-slate-700 text-xs text-slate-500 dark:text-slate-400 shrink-0 whitespace-nowrap">
                  {strings.ui.moreCount(more)}
                </span>
              )}
            </>
          )}
        </div>
      </div>
    </button>
  );
};

const BoxCardSkeleton: React.FC = () => (
  <div aria-label={strings.common.loading} className="grid grid-cols-1 gap-2 md:grid-cols-2 xl:grid-cols-3">
    {Array.from({ length: 6 }, (_, i) => (
      <div key={i} className="flex gap-3 h-[76px] rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-3 animate-pulse">
        <div className="w-12 h-12 rounded-md bg-slate-100 dark:bg-slate-800" />
        <div className="flex-1 space-y-2 pt-1">
          <div className="h-3 w-1/3 rounded bg-slate-100 dark:bg-slate-800" />
          <div className="h-2.5 w-1/2 rounded bg-slate-100 dark:bg-slate-800" />
          <div className="h-2.5 w-2/3 rounded bg-slate-100 dark:bg-slate-800" />
        </div>
      </div>
    ))}
  </div>
);

