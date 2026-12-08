import { logDevError } from '../utils/logger';
import {
  AlertCircle,
  ArrowLeft,
  Boxes,
  Calendar,
  Camera,
  ChevronLeft,
  ChevronRight,
  Edit2,
  Layers,
  Loader2,
  Lock,
  Plus,
  Search,
  Trash2,
  Truck,
  X,
} from 'lucide-react';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { LightboxPhoto, PhotoLightbox } from '../components/PhotoLightbox';
import { LoadMoreBar } from '../components/LoadMoreBar';
import { useAuth } from '../context/AuthContext';
import { useDialog } from '../context/DialogContext';
import { useDateFilter } from '../context/DateFilterContext';
import { BoxWithDetails, PaginatedResult, ParcelItemWithDetails, ParcelWithDetails, useRepository } from '../data';
import { strings } from '../strings';
import { formatDisplayDate, formatLocalDate } from '../utils/date';
import { compressPhoto } from '../utils/imageCompression';
import { dataQueryCache, getBoxesPageCacheKey } from '../utils/inMemoryCache';

const getCourierBadgeStyle = (status?: string) => {
  switch (status) {
    case 'draft':
      return 'bg-amber-50 text-[#ED7D24] border-amber-200 dark:bg-amber-950/40 dark:text-amber-400 dark:border-amber-900/50';
    case 'in_transit':
      return 'bg-blue-50 text-[#1E75BB] border-blue-200 dark:bg-blue-950/40 dark:text-blue-400 dark:border-blue-900/50';
    case 'in_ygn':
      return 'bg-indigo-50 text-indigo-700 border-indigo-200 dark:bg-indigo-950/40 dark:text-indigo-300 dark:border-indigo-900/50';
    case 'delivered':
      return 'bg-emerald-50 text-emerald-700 border-emerald-200 dark:bg-emerald-950/40 dark:text-emerald-400 dark:border-emerald-900/50';
    default:
      return 'bg-slate-100 text-slate-700 border-slate-200 dark:bg-slate-800 dark:text-slate-300 dark:border-slate-700';
  }
};

const PAGE_SIZE = 15;

export const RepackingScreen: React.FC = () => {
  const repository = useRepository();
  const { user } = useAuth();
  const { showAlert, showConfirm } = useDialog();

  // Sticky Date Bar from Context
  const { selectedDate, setSelectedDate, stepDate, todayIso } = useDateFilter();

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

  const dateInputRef = useRef<HTMLInputElement>(null);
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
  const [packQtyMap, setPackQtyMap] = useState<Record<string, string>>({});
  const [packingItemId, setPackingItemId] = useState<string | null>(null);
  const [removingBoxItemId, setRemovingBoxItemId] = useState<string | null>(null);

  // Repacked Box Photos upload
  const [isUploadingPhoto, setIsUploadingPhoto] = useState(false);
  const boxFileInputRef = useRef<HTMLInputElement>(null);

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

  const boxLockReason = useMemo(() => {
    if (!activeBox) return 'locked';
    if (isBoxDelivered) return 'delivered';
    if (isBoxInYgn) {
      return `arrived in YGN on truck (${activeBox.courier?.truck_no || activeBox.courier?.courier_code || 'In YGN'})`;
    }
    if (isBoxOnLoadingTruck) {
      return `loaded on truck (${activeBox.courier?.truck_no || activeBox.courier?.courier_code || 'Loading'}) in Loading stage. Unload it from the courier first`;
    }
    return `in transit on truck (${activeBox.courier?.truck_no || activeBox.courier?.courier_code || 'dispatched'})`;
  }, [activeBox, isBoxDelivered, isBoxInYgn, isBoxOnLoadingTruck]);

  const boxLockShortBadge = useMemo(() => {
    if (isBoxDelivered) return 'Delivered';
    if (isBoxInYgn) return 'In YGN';
    if (isBoxOnLoadingTruck) return 'Loaded on Truck';
    return 'In Transit';
  }, [isBoxDelivered, isBoxInYgn, isBoxOnLoadingTruck]);

  const handleUploadBoxPhoto = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = e.target.files;
    if (!files || files.length === 0 || !activeBox) return;
    if (isBoxLocked) {
      await showAlert(`Big Box is ${boxLockReason}. Adding photos is not permitted.`, {
        title: 'Big Box Locked',
        tone: 'warning',
      });
      return;
    }
    try {
      setIsUploadingPhoto(true);
      const blobs: Blob[] = [];
      for (let i = 0; i < files.length; i++) {
        const compressed = await compressPhoto(files[i]);
        blobs.push(compressed);
      }
      const updated = await repository.addBoxPhotos(activeBox.id, blobs);
      setActiveBox(updated);
      setBoxes((prev) => prev.map((b) => (b.id === updated.id ? updated : b)));
      dataQueryCache.patchEntries<PaginatedResult<BoxWithDetails>>('boxes', (cached) =>
        cached && Array.isArray(cached.items)
          ? { ...cached, items: cached.items.map((b) => (b.id === updated.id ? updated : b)) }
          : cached
      );
    } catch (err: unknown) {
      logDevError('Failed to upload box photo:', err);
      const msg = err instanceof Error ? err.message : 'Failed to upload photo. Please retry.';
      await showAlert(msg, { title: 'Photo Upload Failed', tone: 'danger' });
    } finally {
      setIsUploadingPhoto(false);
      if (boxFileInputRef.current) boxFileInputRef.current.value = '';
    }
  };

  const handleDeleteBoxPhoto = async (photoId: string) => {
    if (!activeBox) return;
    if (isBoxLocked) {
      await showAlert(`Big Box is ${boxLockReason}. Modifying photos is not permitted.`, {
        title: 'Big Box Locked',
        tone: 'warning',
      });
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
      await showAlert('Failed to delete photo.', { title: 'Delete Failed', tone: 'danger' });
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

        // Initialize default quantities to pack per item (preserving any user edits)
        setPackQtyMap((prev) => {
          const next = append ? { ...prev } : {};
          available.forEach((p) => {
            p.items.forEach((it) => {
              if (it.stored_qty > 0 && next[it.id] === undefined) {
                next[it.id] = String(it.stored_qty);
              }
            });
          });
          return next;
        });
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
      void showAlert(`Big Box is ${boxLockReason}. Modifying is not permitted.`, {
        title: 'Big Box Locked',
        tone: 'warning',
      });
      return;
    }
    setPickerSearch('');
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
      await showAlert('Could not create box. Please retry.', { title: 'Create Failed', tone: 'danger' });
    } finally {
      setIsCreatingBox(false);
    }
  };

  // Execute packing pieces from a specific package item into box
  const handleAddPiecesToBox = async (parcel: ParcelWithDetails, item: ParcelItemWithDetails) => {
    if (!activeBox || packingItemId) return;
    if (isBoxLocked) {
      await showAlert(`Big Box is ${boxLockReason}. Modifying cargo pieces or adding parcels is not permitted.`, {
        title: 'Big Box Locked',
        tone: 'warning',
      });
      return;
    }
    const rawQty = packQtyMap[item.id];
    const parsedQty = rawQty === undefined || rawQty.trim() === '' ? item.stored_qty : parseInt(rawQty, 10);
    const qtyToTake = Number.isNaN(parsedQty) ? 0 : parsedQty;
    if (qtyToTake <= 0 || qtyToTake > item.stored_qty) {
      await showAlert(`Please enter a quantity between 1 and ${item.stored_qty}.`, {
        title: 'Invalid Quantity',
        tone: 'warning',
      });
      return;
    }

    setPackingItemId(item.id);
    try {
      const userId = user?.id || crypto.randomUUID();
      await repository.addParcelItemPiecesToBox(activeBox.id, parcel.id, item.id, qtyToTake, userId);

      // Refresh box details (which also updates the card in list in-place)
      await loadBoxDetails(activeBox.id);
      setModalView('details');
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Failed to pack parcel';
      await showAlert(msg, { title: 'Packing Failed', tone: 'danger' });
    } finally {
      setPackingItemId(null);
    }
  };

  // Remove parcel piece entry from box
  const handleRemoveFromBox = async (boxItemId: string) => {
    if (!activeBox || removingBoxItemId) return;
    if (isBoxLocked) {
      await showAlert(`Big Box is ${boxLockReason}. Modifying cargo pieces or removing items is not permitted.`, {
        title: 'Big Box Locked',
        tone: 'warning',
      });
      return;
    }
    setRemovingBoxItemId(boxItemId);
    try {
      const userId = user?.id || crypto.randomUUID();
      await repository.removeParcelItemPiecesFromBox(activeBox.id, boxItemId, userId);
      await loadBoxDetails(activeBox.id);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Failed to remove from box';
      await showAlert(msg, { title: 'Remove Failed', tone: 'danger' });
    } finally {
      setRemovingBoxItemId(null);
    }
  };

  // Delete box
  const handleDeleteBox = async () => {
    if (!activeBox) return;
    if (activeBox.courier_id || activeBox.courier || activeBox.status !== 'active') {
      await showAlert(
        `Cannot delete this big box while loaded on a courier truck (${activeBox.courier?.truck_no || activeBox.courier?.courier_code || 'in transit'}). Please unload it from the courier run first.`,
        { title: 'Cannot Delete Big Box', tone: 'warning' }
      );
      return;
    }

    const confirmed = await showConfirm(
      'Are you sure you want to delete this big box? Any items inside will return to stored warehouse inventory.',
      { title: 'Delete Big Box', tone: 'danger', confirmText: 'Delete' }
    );
    if (!confirmed) {
      return;
    }

    try {
      const userId = user?.id || crypto.randomUUID();
      await repository.deleteBox(activeBox.id, userId);
      setSelectedBoxId(null);
      await loadBoxes();
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Failed to delete box';
      await showAlert(msg, { title: 'Delete Failed', tone: 'danger' });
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
          totalWeight: 0,
        });
      }

      const entry = map.get(custId)!;
      entry.items.push(it);
      entry.totalPieces += it.qty;
      entry.totalWeight += it.weight_kg;
    }

    return Array.from(map.values());
  }, [activeBox?.items]);

  return (
    <div className="p-3 sm:p-5 lg:p-8 space-y-2.5 sm:space-y-3.5 max-w-7xl mx-auto w-full">
      {/* Header */}
      <div className="flex items-center justify-between gap-2 flex-wrap">
        <div>
          <h2 className="text-xl font-black text-[#1E75BB] dark:text-[#2D8AD1] flex items-center gap-2">
            <Boxes className="w-6 h-6 text-[#1E75BB] dark:text-[#2D8AD1]" />
            <span>{strings.repacking.title}</span>
            {isSyncing && (
              <Loader2 className="w-3.5 h-3.5 animate-spin text-slate-400 dark:text-slate-500" aria-label="Syncing" />
            )}
          </h2>
          <p className="text-xs text-slate-500 dark:text-slate-400 font-medium mt-0.5">
            {strings.repacking.subtitle}
          </p>
        </div>

        <button
          onClick={handleCreateBox}
          disabled={isCreatingBox}
          className="px-3.5 py-2 bg-[#1E75BB] hover:bg-[#165B94] active:bg-[#124673] disabled:opacity-60 text-white rounded-xl text-xs font-bold shadow-md hover:shadow-lg transition-all flex items-center gap-2 min-h-[38px]"
        >
          {isCreatingBox ? <Loader2 className="w-4 h-4 animate-spin" /> : <Plus className="w-4 h-4" />}
          <span>{strings.repacking.createNewBoxButton}</span>
        </button>
      </div>

      {/* Sticky Date Navigation Bar - Fixed at top when scrolling */}
      <div className="sticky top-0 z-20 bg-[#FAF9F6]/95 dark:bg-slate-950/95 backdrop-blur-xs py-1 -mx-3 px-3 sm:-mx-5 sm:px-5 lg:-mx-8 lg:px-8">
        <div className="bg-white dark:bg-slate-900 p-1 sm:p-1.5 rounded-xl border border-slate-200 dark:border-slate-800 shadow-xs flex items-center justify-between gap-1 w-full select-none transition-colors">
          <div className="flex items-center gap-1 flex-1 min-w-0">
            <button
              type="button"
              onClick={() => stepDate(-1)}
              title="Previous Day"
              className="p-1.5 rounded-xl border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-600 dark:text-slate-300 transition-colors flex items-center justify-center shrink-0 min-h-[34px] min-w-[34px]"
            >
              <ChevronLeft className="w-3.5 h-3.5 sm:w-4 sm:h-4" />
            </button>

            <div className="relative flex-1 min-w-0">
              <button
                type="button"
                onClick={() => {
                  try {
                    dateInputRef.current?.showPicker?.();
                  } catch {
                    dateInputRef.current?.focus();
                  }
                }}
                title="Click to choose a date"
                className="w-full px-2 py-1.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 hover:bg-slate-100 dark:hover:bg-slate-700 text-[11px] sm:text-xs font-bold text-[#1E75BB] dark:text-[#2D8AD1] flex items-center justify-center gap-1 min-h-[34px] truncate transition-colors"
              >
                <Calendar className="w-3.5 h-3.5 text-[#1E75BB] dark:text-[#2D8AD1] shrink-0" />
                <span className="truncate">
                  {selectedDate === 'all' ? (
                    strings.parcelsList.allDates
                  ) : (
                    <>
                      <span>{formatDisplayDate(selectedDate)}</span>
                      {selectedDate === todayIso && (
                        <span className="ml-1 text-[9px] sm:text-[10px] font-extrabold text-[#ED7D24] bg-amber-50 dark:bg-amber-950/40 px-1 py-0.5 rounded border border-amber-200 dark:border-amber-900/50 shrink-0">
                          Today
                        </span>
                      )}
                    </>
                  )}
                </span>
              </button>

              <input
                ref={dateInputRef}
                type="date"
                value={selectedDate === 'all' ? '' : selectedDate}
                onChange={(e) => {
                  if (e.target.value) {
                    setSelectedDate(e.target.value);
                  }
                }}
                className="sr-only"
                tabIndex={-1}
                aria-hidden="true"
              />
            </div>

            <button
              type="button"
              onClick={() => stepDate(1)}
              title="Next Day"
              className="p-1.5 rounded-xl border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-600 dark:text-slate-300 transition-colors flex items-center justify-center shrink-0 min-h-[34px] min-w-[34px]"
            >
              <ChevronRight className="w-3.5 h-3.5 sm:w-4 sm:h-4" />
            </button>
          </div>

          <button
            type="button"
            onClick={() => setSelectedDate(selectedDate === 'all' ? todayIso : 'all')}
            className={`px-3 py-1.5 rounded-xl text-[11px] sm:text-xs font-bold border transition-colors shrink-0 min-h-[34px] ${selectedDate === 'all'
              ? 'bg-[#1E75BB] text-white border-[#1E75BB]'
              : 'bg-white dark:bg-slate-800 text-slate-600 dark:text-slate-300 border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-700'
              }`}
          >
            {strings.parcelsList.allDates}
          </button>
        </div>
      </div>

      {/* Search Bar - Below Date Bar, scrolls naturally with content */}
      <div className="relative">
        <Search className="w-4 h-4 absolute left-3.5 top-1/2 -translate-y-1/2 text-slate-400" />
        <input
          type="text"
          value={searchQuery}
          onChange={(e) => setSearchQuery(e.target.value)}
          placeholder={strings.repacking.searchPlaceholder}
          className="w-full pl-9 pr-9 py-2 bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 rounded-xl text-xs text-slate-800 dark:text-slate-100 placeholder-slate-400 focus:outline-none focus:border-[#1E75BB] focus:ring-2 focus:ring-[#1E75BB]/20 shadow-xs min-h-[40px] transition-colors"
        />
        {searchQuery && (
          <button
            onClick={() => setSearchQuery('')}
            className="absolute right-3 top-1/2 -translate-y-1/2 p-1 text-slate-400 hover:text-slate-600 dark:hover:text-slate-200"
          >
            <X className="w-4 h-4" />
          </button>
        )}
      </div>

      {/* Big Boxes List - Responsive Grid */}
      {loading ? (
        <div className="p-16 text-center text-xs text-slate-400 flex flex-col items-center gap-2">
          <Loader2 className="w-7 h-7 animate-spin text-[#1E75BB]" />
          <span>{strings.common.loading}</span>
        </div>
      ) : boxes.length === 0 ? (
        <div className="p-12 text-center bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 space-y-3 transition-colors">
          <Boxes className="w-12 h-12 text-slate-300 dark:text-slate-600 mx-auto" />
          <p className="text-xs text-slate-500 dark:text-slate-400 font-medium max-w-sm mx-auto">
            {strings.repacking.emptyBoxes}
          </p>
          <button
            onClick={handleCreateBox}
            disabled={isCreatingBox}
            className="px-4 py-2 bg-[#1E75BB] text-white rounded-xl text-xs font-bold shadow-xs hover:bg-[#165B94] disabled:opacity-60 inline-flex items-center gap-1.5"
          >
            {isCreatingBox && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
            <span>{strings.repacking.createNewBoxButton}</span>
          </button>
        </div>
      ) : (
        <>
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-2.5 sm:gap-3">
            {boxes.map((box) => {
            const boxPhotos: LightboxPhoto[] = [];
            // 1. Repacked Master Box's own photos first (read-only preview on list card)
            (box.photos || []).forEach((bp, pi) => {
              boxPhotos.push({
                url: bp.url,
                title: `${box.box_code} • Repacked Master Box`,
                subtitle: `Box Photo ${pi + 1}`,
              });
            });
            // 2. Contents photos
            (box.items || []).forEach((it) => {
              (it.item?.photo_urls || []).forEach((u, pi) => {
                boxPhotos.push({
                  url: u,
                  title: `${box.box_code} • ${it.parcel?.customer?.name || 'Customer'}`,
                  subtitle: `${it.item?.item_name || it.item?.name_on_parcel || 'Package'} #${it.item?.item_index || pi + 1}`,
                });
              });
            });

            return (
              <div
                key={box.id}
                onClick={() => handleOpenBox(box)}
                className="bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 p-3 sm:p-3.5 shadow-xs space-y-2.5 hover:border-[#1E75BB] dark:hover:border-[#2D8AD1] transition-all cursor-pointer flex flex-col justify-between group"
              >
                <div className="space-y-3">
                  <div className="flex items-center justify-between">
                    <span className="font-black text-base text-slate-900 dark:text-white group-hover:text-[#1E75BB] dark:group-hover:text-[#2D8AD1] transition-colors">
                      {box.box_code}
                    </span>

                    <button
                      onClick={(e) => {
                        e.stopPropagation();
                        handleOpenBox(box);
                      }}
                      className="px-2.5 py-1 bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-200 rounded-lg text-xs font-bold flex items-center gap-1 transition-colors min-h-[36px]"
                    >
                      <Edit2 className="w-3.5 h-3.5" />
                      <span>{strings.common.edit}</span>
                    </button>
                  </div>

                  <div className="bg-slate-50 dark:bg-slate-800/60 p-2.5 rounded-xl border border-slate-100 dark:border-slate-800 flex items-center justify-between text-xs">
                    <div className="flex items-center gap-1.5 font-bold text-slate-900 dark:text-slate-100">
                      <Layers className="w-4 h-4 text-[#1E75BB] dark:text-[#2D8AD1]" />
                      <span>{box.total_pieces} pieces</span>
                      <span className="text-slate-400 dark:text-slate-500 font-normal">({box.parcels_count} packages)</span>
                    </div>
                    <div className="font-extrabold text-[#1E75BB] dark:text-[#2D8AD1]">
                      {(box.total_weight_kg || 0).toFixed(2)} kg total
                    </div>
                  </div>

                  {/* Photo Thumbnails */}
                  {boxPhotos.length > 0 && (
                    <div
                      className="flex items-center gap-1.5 pt-0.5 overflow-hidden"
                      onClick={(e) => e.stopPropagation()}
                    >
                      {(() => {
                        const signedBoxPhotos = boxPhotos.filter((p) => Boolean(p.url));
                        return signedBoxPhotos.slice(0, 3).map((ph, pi) => {
                          const isBoxPhoto = pi < (box.photos || []).length;
                          const isOverflowTile = pi === 2 && boxPhotos.length > 3;
                          return (
                            <div
                              key={pi}
                              onClick={() =>
                                isOverflowTile
                                  ? handleOpenBox(box)
                                  : handleOpenLightbox(signedBoxPhotos, pi)
                              }
                              className={`relative w-11 h-11 rounded-lg border overflow-hidden bg-slate-50 dark:bg-slate-800 cursor-pointer hover:opacity-90 shrink-0 shadow-2xs ${isBoxPhoto ? 'border-[#1E75BB] ring-1 ring-[#1E75BB]/30' : 'border-slate-200 dark:border-slate-700'
                                }`}
                              title={isBoxPhoto ? 'Repacked Master Box Photo' : 'Contents Photo'}
                            >
                              <img
                                src={ph.thumbnailUrl || ph.url}
                                alt={ph.title || `Box photo ${pi + 1}`}
                                loading="lazy"
                                decoding="async"
                                className="w-full h-full object-cover"
                              />
                              {isBoxPhoto && (
                                <span className="absolute bottom-0 inset-x-0 bg-[#1E75BB]/90 text-[7px] text-white font-black text-center py-0.5 tracking-tighter uppercase leading-none">
                                  Box
                                </span>
                              )}
                              {isOverflowTile && (
                                <div className="absolute inset-0 bg-black/60 text-white font-black text-[10px] flex items-center justify-center">
                                  +{boxPhotos.length - 3}
                                </div>
                              )}
                            </div>
                          );
                        });
                      })()}
                    </div>
                  )}
                </div>

                <div className="flex items-center justify-between text-[11px] text-slate-400 dark:text-slate-500 pt-2 border-t border-slate-100 dark:border-slate-800">
                  <span>Created {formatLocalDate(box.created_at)}</span>
                  {box.courier && (
                    <span
                      className={`inline-flex items-center gap-1 text-[10px] font-bold px-2 py-0.5 rounded-full border ${getCourierBadgeStyle(
                        box.courier.status
                      )}`}
                    >
                      <Truck className="w-3 h-3" />
                      <span>{box.courier.truck_no || box.courier.courier_code}</span>
                    </span>
                  )}
                </div>
              </div>
            );
          })}
          </div>

          <LoadMoreBar
            loadedCount={boxes.length}
            totalCount={totalCount}
            hasMore={hasMore}
            loadingMore={loadingMore}
            onLoadMore={handleLoadMore}
            itemLabel="boxes"
            pageSize={PAGE_SIZE}
          />
        </>
      )}

      {/* Manage Box Modal */}
      {selectedBoxId && (
        <div className="fixed inset-0 z-50 overflow-y-auto flex items-center justify-center bg-black/60 backdrop-blur-xs p-4 animate-in fade-in">
          <div className="w-full max-w-xl bg-white dark:bg-slate-900 rounded-2xl shadow-2xl border border-slate-200 dark:border-slate-800 overflow-hidden space-y-4 p-5 max-h-[92vh] flex flex-col animate-in zoom-in-95 text-slate-800 dark:text-slate-100">
            {!activeBox ? (
              <div className="p-12 text-center text-xs text-slate-400 dark:text-slate-500 flex flex-col items-center gap-2.5">
                <Loader2 className="w-6 h-6 animate-spin text-[#1E75BB]" />
                <span>Loading big box details...</span>
              </div>
            ) : (
            /* View 1: Box Details & Contents */
            modalView === 'details' ? (
              <>
                {/* Header */}
                <div className="flex items-center justify-between pb-2 border-b border-slate-100 dark:border-slate-800 shrink-0">
                  <div className="flex items-center gap-2">
                    <span className="font-black text-lg text-[#1E75BB] dark:text-[#2D8AD1]">
                      {activeBox.box_code}
                    </span>
                    <span className="text-xs text-slate-400 dark:text-slate-500 font-medium">
                      (Created {activeBox.created_at?.split('T')[0]})
                    </span>
                    {loadingBoxDetails && (
                      <Loader2 className="w-3.5 h-3.5 animate-spin text-[#1E75BB]" />
                    )}
                  </div>
                  <button
                    onClick={() => setSelectedBoxId(null)}
                    className="p-1 rounded-full text-slate-400 hover:text-slate-600 dark:hover:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800"
                  >
                    <X className="w-5 h-5" />
                  </button>
                </div>

                {/* Warning message if Box is Loaded on Truck, In Transit, or Delivered */}
                {isBoxLocked && (
                  <div className="p-3 bg-amber-50 dark:bg-amber-950/50 border border-amber-200 dark:border-amber-800 text-amber-800 dark:text-amber-300 rounded-xl text-xs font-bold flex items-center gap-2 shrink-0">
                    <AlertCircle className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0" />
                    <span>
                      ⚠️ Big box is {boxLockReason}. Modifying contents is not permitted.
                    </span>
                  </div>
                )}

                {/* Quick Box Stats */}
                <div className="p-3 bg-slate-50 dark:bg-slate-800/60 rounded-xl border border-slate-200 dark:border-slate-800 flex items-center justify-between text-xs shrink-0 font-bold text-[#1E75BB] dark:text-[#2D8AD1]">
                  <div>
                    Total Cargo: <span className="text-[#1E75BB] dark:text-[#2D8AD1]">{activeBox.total_pieces || 0} pcs</span> ({activeBox.parcels_count || 0} packages)
                  </div>
                  <div>
                    Weight: <span className="text-[#1E75BB] dark:text-[#2D8AD1]">{(activeBox.total_weight_kg || 0).toFixed(2)} kg</span>
                  </div>
                </div>

                {/* Repacked Master Box Photos Section */}
                <div className="bg-slate-50 dark:bg-slate-800/60 p-3 rounded-xl border border-slate-200 dark:border-slate-800 space-y-2 shrink-0">
                  <div className="flex items-center justify-between">
                    <div className="flex items-center gap-1.5">
                      <Camera className="w-3.5 h-3.5 text-[#1E75BB] dark:text-[#2D8AD1]" />
                      <span className="text-xs font-bold text-slate-800 dark:text-slate-200">
                        Repacked Box Photos ({(activeBox.photos || []).length})
                      </span>
                    </div>
                    {!isBoxLocked && (
                      <div>
                        <input
                          ref={boxFileInputRef}
                          type="file"
                          accept="image/*"
                          capture="environment"
                          multiple
                          className="hidden"
                          onChange={handleUploadBoxPhoto}
                        />
                        <button
                          type="button"
                          onClick={() => boxFileInputRef.current?.click()}
                          disabled={isUploadingPhoto}
                          className="px-2.5 py-1 bg-white dark:bg-slate-800 hover:bg-slate-100 dark:hover:bg-slate-700 border border-slate-300 dark:border-slate-700 text-[#1E75BB] dark:text-[#2D8AD1] rounded-lg text-xs font-bold flex items-center gap-1 transition-colors min-h-[32px] shadow-2xs"
                        >
                          {isUploadingPhoto ? (
                            <Loader2 className="w-3.5 h-3.5 animate-spin" />
                          ) : (
                            <Plus className="w-3.5 h-3.5" />
                          )}
                          <span>Add Box Photo</span>
                        </button>
                      </div>
                    )}
                  </div>

                  {(activeBox.photos || []).length === 0 ? (
                    <p className="text-[11px] text-slate-400 dark:text-slate-500 italic">
                      {isBoxLocked
                        ? `Photos are locked while this box is ${boxLockReason}.`
                        : 'Tap "+ Add Box Photo" to upload carton photos.'}
                    </p>
                  ) : (
                    <div className="flex items-center gap-2 overflow-x-auto py-1">
                      {(activeBox.photos || []).map((p, pIdx) => (
                        <div
                          key={p.id}
                          className="relative w-16 h-16 rounded-xl border border-slate-200 dark:border-slate-700 overflow-hidden shrink-0 group bg-white dark:bg-slate-800 shadow-2xs"
                        >
                          <img
                            src={p.thumbnail_url || p.url}
                            alt="Repacked box"
                            loading="lazy"
                            className="w-full h-full object-cover cursor-pointer hover:opacity-90 transition-opacity"
                            onClick={() => {
                              const allPhotos: LightboxPhoto[] = [
                                ...(activeBox.photos || []).map((bp, i) => ({
                                  id: !isBoxLocked ? bp.id : undefined,
                                  url: bp.url,
                                  title: `${activeBox.box_code} • Repacked Master Box`,
                                  subtitle: `Box Photo ${i + 1}`,
                                })),
                                ...((activeBox.items || []).flatMap((it) =>
                                  (it.item?.photo_urls || []).map((u, i) => ({
                                    id: undefined,
                                    url: u,
                                    title: `${activeBox.box_code} • ${it.parcel?.customer?.name || 'Customer'}`,
                                    subtitle: `${it.item?.item_name || it.item?.name_on_parcel || 'Package'} #${it.item?.item_index || i + 1}`,
                                  }))
                                )),
                              ];
                              handleOpenLightbox(allPhotos, pIdx);
                            }}
                          />
                          {!isBoxLocked && (
                            <button
                              type="button"
                              onClick={async (e) => {
                                e.stopPropagation();
                                const confirmed = await showConfirm('Delete this photo of the repacked box?', {
                                  title: 'Delete Box Photo',
                                  tone: 'danger',
                                  confirmText: 'Delete',
                                });
                                if (confirmed) {
                                  void handleDeleteBoxPhoto(p.id);
                                }
                              }}
                              className="absolute top-1 right-1 p-1 bg-black/70 hover:bg-red-600 text-white rounded-md transition-colors"
                              title="Delete photo"
                            >
                              <Trash2 className="w-3 h-3" />
                            </button>
                          )}
                        </div>
                      ))}
                    </div>
                  )}
                </div>

                {/* Add Parcels Button or Locked Indicator */}
                {isBoxLocked ? (
                  <div className="w-full py-2.5 bg-slate-100 dark:bg-slate-800 text-slate-400 dark:text-slate-500 rounded-xl text-xs font-bold flex items-center justify-center gap-1.5 min-h-[44px] shrink-0 border border-slate-200 dark:border-slate-700 select-none">
                    <Lock className="w-4 h-4 text-amber-500" />
                    <span>Packing Locked ({boxLockShortBadge})</span>
                  </div>
                ) : (
                  <button
                    onClick={handleOpenAddParcelsView}
                    className="w-full py-2.5 bg-[#1E75BB] hover:bg-[#165B94] active:bg-[#124673] text-white rounded-xl text-xs font-bold shadow-xs flex items-center justify-center min-h-[44px] shrink-0 transition-colors"
                  >
                    <span>{strings.repacking.addParcelsTitle}</span>
                  </button>
                )}

                {/* Grouped Contents By Customer */}
                <div className="flex-1 overflow-y-auto space-y-3 pr-1">
                  <h4 className="text-xs font-extrabold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                    {strings.repacking.groupedByCustomer}
                  </h4>

                  {groupedContents.length === 0 ? (
                    <div className="p-8 text-center bg-slate-50 dark:bg-slate-800/60 rounded-xl text-xs text-slate-400 dark:text-slate-500">
                      This big box is empty. Tap &quot;+ Add Stored Parcels&quot; above to pack.
                    </div>
                  ) : (
                    groupedContents.map((group, gIdx) => (
                      <div
                        key={gIdx}
                        className="border border-slate-200 dark:border-slate-800 rounded-xl overflow-hidden bg-white dark:bg-slate-900 shadow-2xs"
                      >
                        <div className="bg-slate-100/80 dark:bg-slate-800 px-3 py-2 flex items-center justify-between text-xs font-bold text-slate-800 dark:text-slate-200 border-b border-slate-200 dark:border-slate-700">
                          <div>
                            <span>{group.customerName}</span>{' '}
                            <span className="font-mono text-[10px] text-slate-500 dark:text-slate-400 font-normal">
                              ({group.customerCode})
                            </span>
                          </div>
                          <div className="text-[11px] text-slate-600 dark:text-slate-300">
                            {group.totalPieces} pcs • {(group.totalWeight || 0).toFixed(2)} kg
                          </div>
                        </div>

                        <div className="divide-y divide-slate-100 dark:divide-slate-800 p-2 space-y-1">
                          {group.items.map((it) => {
                            const itemPhotos = (it.item?.photo_urls || []).map((u, pi) => ({
                              url: u,
                              thumbnailUrl: it.item?.thumbnail_urls?.[pi] || u,
                              title: `${it.parcel.parcel_code} • ${it.item?.item_name || it.item?.name_on_parcel}`,
                              subtitle: `Photo ${pi + 1}`,
                            }));

                            return (
                              <div
                                key={it.id}
                                className="flex items-center justify-between py-2 px-2 text-xs hover:bg-slate-50 dark:hover:bg-slate-800/60 rounded-lg gap-2 transition-colors"
                              >
                                <div className="flex items-start gap-2 min-w-0">
                                  {itemPhotos.length > 0 && (
                                    <img
                                      src={itemPhotos[0].thumbnailUrl || itemPhotos[0].url}
                                      alt="Item thumbnail"
                                      loading="lazy"
                                      onClick={() => handleOpenLightbox(itemPhotos, 0)}
                                      className="w-10 h-10 object-cover rounded-lg border border-slate-200 dark:border-slate-700 cursor-pointer hover:opacity-90 shrink-0 mt-0.5 shadow-2xs"
                                    />
                                  )}
                                  <div className="min-w-0">
                                    <div className="flex items-center gap-1.5 font-bold text-[#1E75BB] dark:text-[#2D8AD1] flex-wrap">
                                      <span>{it.parcel.parcel_code}</span>
                                      <span className="text-[11px] text-slate-500 dark:text-slate-400 font-normal">
                                        (Pkg #{it.item?.item_index || 1}: {it.item?.item_name || it.item?.name_on_parcel || 'Item'})
                                      </span>
                                    </div>
                                    <div className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5">
                                      {it.qty} pcs • {it.item?.weight_per_piece_kg || 0} kg/pc ({(it.weight_kg || 0).toFixed(2)} kg)
                                    </div>
                                  </div>
                                </div>

                                {isBoxLocked ? (
                                  <span className="text-[11px] font-bold text-slate-400 dark:text-slate-500 flex items-center gap-1 shrink-0 px-2 py-1">
                                    <Lock className="w-3 h-3 text-amber-500" />
                                    <span>Locked</span>
                                  </span>
                                ) : (
                                  <button
                                    onClick={() => handleRemoveFromBox(it.id)}
                                    disabled={Boolean(removingBoxItemId)}
                                    title={strings.repacking.removeParcelFromBox}
                                    className="p-1.5 text-red-500 hover:text-red-700 dark:text-red-400 dark:hover:text-red-300 hover:bg-red-50 dark:hover:bg-red-950/40 disabled:opacity-50 rounded-lg transition-colors flex items-center gap-1 text-[11px] font-semibold shrink-0"
                                  >
                                    {removingBoxItemId === it.id ? (
                                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                                    ) : (
                                      <Trash2 className="w-3.5 h-3.5" />
                                    )}
                                    <span>Remove</span>
                                  </button>
                                )}
                              </div>
                            );
                          })}
                        </div>
                      </div>
                    ))
                  )}
                </div>

                {/* Footer Actions: Delete Big Box Guard */}
                <div className="pt-2 border-t border-slate-100 dark:border-slate-800 shrink-0 flex items-center justify-between">
                  {activeBox.courier_id || activeBox.courier || activeBox.status !== 'active' ? (
                    <div className="text-xs font-semibold text-slate-500 dark:text-slate-400 bg-slate-100 dark:bg-slate-800 px-3 py-2 rounded-xl flex items-center gap-1.5 border border-slate-200 dark:border-slate-700">
                      <Truck className="w-3.5 h-3.5 text-[#1E75BB] dark:text-[#2D8AD1] shrink-0" />
                      <span>
                        Loaded on truck ({activeBox.courier?.truck_no || activeBox.courier?.courier_code || 'In transit'}) — Cannot delete
                      </span>
                    </div>
                  ) : (
                    <button
                      type="button"
                      onClick={handleDeleteBox}
                      className="text-xs font-bold text-red-600 dark:text-red-400 hover:text-red-700 hover:bg-red-50 dark:hover:bg-red-950/30 px-3 py-2 rounded-xl transition-colors min-h-[44px]"
                    >
                      {strings.repacking.deleteBoxButton}
                    </button>
                  )}
                </div>
              </>
            ) : (
              /* View 2: Add Stored Parcels View */
              <>
                <div className="flex items-center justify-between pb-2 border-b border-slate-100 dark:border-slate-800 shrink-0">
                  <button
                    onClick={() => setModalView('details')}
                    className="flex items-center gap-1.5 text-xs font-bold text-[#1E75BB] dark:text-[#2D8AD1] hover:underline min-h-[36px]"
                  >
                    <ArrowLeft className="w-4 h-4" />
                    <span>{strings.repacking.backToBox}</span>
                  </button>

                  <h3 className="font-extrabold text-sm text-[#1E75BB] dark:text-[#2D8AD1]">
                    Pack into {activeBox.box_code}
                  </h3>

                  <button
                    onClick={() => setSelectedBoxId(null)}
                    className="p-1 rounded-full text-slate-400 hover:text-slate-600 dark:hover:text-slate-200"
                  >
                    <X className="w-4 h-4" />
                  </button>
                </div>

                <p className="text-xs text-slate-500 dark:text-slate-400 shrink-0">
                  Select available stored packages to pack into {activeBox.box_code}:
                </p>

                <div className="relative shrink-0">
                  <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
                  <input
                    type="text"
                    value={pickerSearch}
                    onChange={(e) => setPickerSearch(e.target.value)}
                    placeholder="Search parcel code, customer, or item..."
                    className="w-full pl-8 pr-8 py-2 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl text-xs text-slate-800 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-[#1E75BB]/30"
                  />
                  {pickerSearch && (
                    <button
                      type="button"
                      onClick={() => setPickerSearch('')}
                      className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600"
                    >
                      <X className="w-3.5 h-3.5" />
                    </button>
                  )}
                </div>

                <div className="flex-1 overflow-y-auto space-y-3 pr-1">
                  {loadingStoredParcels ? (
                    <div className="p-12 text-center text-xs text-slate-400 dark:text-slate-500 flex flex-col items-center gap-2">
                      <Loader2 className="w-6 h-6 animate-spin text-[#1E75BB]" />
                      <span>Loading stored parcels...</span>
                    </div>
                  ) : storedParcels.length === 0 ? (
                    <div className="p-8 text-center bg-slate-50 dark:bg-slate-800/60 rounded-xl text-xs text-slate-500 dark:text-slate-400">
                      {strings.repacking.noStoredParcelsAvailable}
                    </div>
                  ) : (
                    storedParcels.map((p) => {
                      const availableItems = p.items.filter((it) => it.stored_qty > 0);
                      if (availableItems.length === 0) return null;

                      return (
                        <div
                          key={p.id}
                          className="border border-slate-200 dark:border-slate-800 rounded-xl bg-white dark:bg-slate-900 p-3 space-y-2.5 shadow-2xs"
                        >
                          <div className="flex items-center justify-between border-b border-slate-100 dark:border-slate-800 pb-1.5">
                            <div className="flex items-center gap-2">
                              <span className="font-black text-xs text-[#1E75BB] dark:text-[#2D8AD1]">
                                {p.parcel_code}
                              </span>
                              <span className="font-bold text-xs text-slate-800 dark:text-slate-200">
                                {p.customer?.name}
                              </span>
                            </div>
                            <span className="text-[10px] text-slate-400 dark:text-slate-500">
                              {p.breakdown.stored_qty} pcs stored total
                            </span>
                          </div>

                          {/* List of items in this parcel lot */}
                          <div className="space-y-2">
                            {availableItems.map((it) => {
                              const selectedQty = packQtyMap[it.id] ?? String(it.stored_qty);
                              const isThisPacking = packingItemId === it.id;

                              return (
                                <div
                                  key={it.id}
                                  className="p-2.5 bg-slate-50 dark:bg-slate-800/60 rounded-lg flex items-center justify-between gap-2 text-xs"
                                >
                                  <div>
                                    <div className="font-bold text-slate-800 dark:text-slate-200 flex items-center gap-1.5">
                                      <span className="text-[10px] bg-slate-200 dark:bg-slate-700 text-slate-600 dark:text-slate-300 px-1 py-0.5 rounded font-mono">
                                        #{it.item_index}
                                      </span>
                                      <span>{it.item_name || it.name_on_parcel}</span>
                                    </div>
                                    <div className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5">
                                      Available: <strong>{it.stored_qty} pcs</strong> ({it.weight_per_piece_kg} kg/pc)
                                    </div>
                                  </div>

                                  <div className="flex items-center gap-2">
                                    <input
                                      type="number"
                                      inputMode="numeric"
                                      min="1"
                                      max={it.stored_qty}
                                      value={selectedQty}
                                      onFocus={(e) => e.currentTarget.select()}
                                      onClick={(e) => e.currentTarget.select()}
                                      onChange={(e) => {
                                        const raw = e.target.value;
                                        if (raw === '') {
                                          setPackQtyMap((prev) => ({ ...prev, [it.id]: '' }));
                                          return;
                                        }
                                        const parsed = parseInt(raw, 10);
                                        if (!Number.isNaN(parsed)) {
                                          setPackQtyMap((prev) => ({
                                            ...prev,
                                            [it.id]: String(Math.min(it.stored_qty, Math.max(0, parsed))),
                                          }));
                                        }
                                      }}
                                      onBlur={() => {
                                        const parsed = parseInt(packQtyMap[it.id] ?? '', 10);
                                        const clamped = Number.isNaN(parsed) || parsed < 1 ? 1 : Math.min(it.stored_qty, parsed);
                                        setPackQtyMap((prev) => ({ ...prev, [it.id]: String(clamped) }));
                                      }}
                                      className="w-16 px-2 py-1 border border-slate-300 dark:border-slate-700 rounded-lg text-xs font-bold text-slate-800 dark:text-slate-100 text-center bg-white dark:bg-slate-900"
                                    />

                                    <button
                                      type="button"
                                      onClick={() => handleAddPiecesToBox(p, it)}
                                      disabled={Boolean(packingItemId)}
                                      className="px-3.5 py-1.5 bg-[#1E75BB] hover:bg-[#165B94] disabled:opacity-60 text-white rounded-lg text-xs font-bold shadow-xs transition-all flex items-center gap-1 min-h-[34px]"
                                    >
                                      {isThisPacking && <Loader2 className="w-3 h-3 animate-spin" />}
                                      <span>Pack</span>
                                    </button>
                                  </div>
                                </div>
                              );
                            })}
                          </div>
                        </div>
                      );
                    })
                  )}
                  {!loadingStoredParcels && pickerHasMore && (
                    <button
                      type="button"
                      disabled={pickerLoadingMore}
                      onClick={() =>
                        void loadAvailableStoredParcels({
                          offset: pickerOffset,
                          append: true,
                          query: pickerSearch,
                        })
                      }
                      className="w-full py-2.5 bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-200 rounded-xl text-xs font-bold flex items-center justify-center gap-2 transition-colors"
                    >
                      {pickerLoadingMore && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                      <span>
                        Load more stored parcels ({storedParcels.length} of {pickerTotal})
                      </span>
                    </button>
                  )}
                </div>
              </>
            )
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
