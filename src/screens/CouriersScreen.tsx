import { logDevError } from '../utils/logger';
import {
  ArrowLeft,
  Boxes,
  Calendar,
  Camera,
  Check,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Edit2,
  Layers,
  Loader2,
  MapPin,
  PackageSearch,
  Plus,
  RotateCcw,
  Search,
  Send,
  Trash2,
  Truck,
  X,
} from 'lucide-react';
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { LightboxPhoto, PhotoLightbox } from '../components/PhotoLightbox';
import { LoadMoreBar } from '../components/LoadMoreBar';
import { useAuth } from '../context/AuthContext';
import { useDialog } from '../context/DialogContext';
import { useDateFilter } from '../context/DateFilterContext';
import { BoxWithDetails, CourierTabCounts, CourierWithDetails, PaginatedCouriersResult, ParcelItemWithDetails, ParcelWithDetails, useRepository } from '../data';
import { strings } from '../strings';
import { CourierStatus } from '../types';
import { formatDisplayDate, formatLocalDate } from '../utils/date';
import { compressPhoto } from '../utils/imageCompression';
import { dataQueryCache, getCouriersPageCacheKey } from '../utils/inMemoryCache';

const PAGE_SIZE = 15;

const EMPTY_COURIER_COUNTS: CourierTabCounts = {
  all: 0,
  draft: 0,
  in_transit: 0,
  in_ygn: 0,
  delivered: 0,
};

export const CouriersScreen: React.FC = () => {
  const repository = useRepository();
  const { user } = useAuth();
  const { showAlert, showConfirm } = useDialog();
  const isAdmin = user?.role === 'admin';

  // Sticky Date Bar from Context
  const { selectedDate, setSelectedDate, stepDate, todayIso } = useDateFilter();

  // Seed initial state synchronously from SWR cache (0ms instant tab return!)
  const initialPeek = dataQueryCache.peek<PaginatedCouriersResult>(
    getCouriersPageCacheKey({ date: selectedDate, status: 'all', query: '', limit: PAGE_SIZE, offset: 0 })
  );

  const [couriers, setCouriers] = useState<CourierWithDetails[]>(() => initialPeek?.data.items ?? []);
  const [totalCount, setTotalCount] = useState(() => initialPeek?.data.total ?? 0);
  const [hasMore, setHasMore] = useState(() => initialPeek?.data.hasMore ?? false);
  const [tabCounts, setTabCounts] = useState<CourierTabCounts>(() => initialPeek?.data.counts ?? EMPTY_COURIER_COUNTS);
  const [loading, setLoading] = useState(() => !initialPeek);
  const [isSyncing, setIsSyncing] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState<'all' | CourierStatus>('all');

  const dateInputRef = useRef<HTMLInputElement>(null);
  const requestIdRef = useRef(0);
  const loadedCountRef = useRef(0);
  loadedCountRef.current = couriers.length;

  // Lightbox State
  const [lightboxPhotos, setLightboxPhotos] = useState<LightboxPhoto[]>([]);
  const [lightboxIndex, setLightboxIndex] = useState(0);
  const [isLightboxOpen, setIsLightboxOpen] = useState(false);

  const handleOpenLightbox = (photos: LightboxPhoto[], index: number = 0) => {
    setLightboxPhotos(photos);
    setLightboxIndex(index);
    setIsLightboxOpen(true);
  };

  // Create Courier Modal
  const [isCreateModalOpen, setIsCreateModalOpen] = useState(false);
  const [newTruckNo, setNewTruckNo] = useState('');
  const [isCreating, setIsCreating] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);

  // Manage Courier Modal
  const [selectedCourierId, setSelectedCourierId] = useState<string | null>(null);
  const [activeCourier, setActiveCourier] = useState<CourierWithDetails | null>(null);
  const [loadingCourierDetails, setLoadingCourierDetails] = useState(false);
  const skipNextFetchCourierIdRef = useRef<string | null>(null);
  const courierDetailReqIdRef = useRef(0);

  // Edit Truck Number State
  const [isEditingTruckNo, setIsEditingTruckNo] = useState(false);
  const [editedTruckNo, setEditedTruckNo] = useState('');
  const [isSavingTruckNo, setIsSavingTruckNo] = useState(false);

  // Dispatch Date Chooser Modal State (all roles)
  const [dispatchTargetCourier, setDispatchTargetCourier] = useState<CourierWithDetails | null>(null);
  const [selectedDispatchDate, setSelectedDispatchDate] = useState<string>(todayIso);
  const [isDispatching, setIsDispatching] = useState(false);
  const [updatingStatusTarget, setUpdatingStatusTarget] = useState<CourierStatus | null>(null);

  // Manage Modal View State: 'details' | 'load_box' | 'load_parcel'
  const [modalView, setModalView] = useState<'details' | 'load_box' | 'load_parcel'>('details');

  // Load Boxes list (server-side searchable + paginated)
  const PICKER_PAGE_SIZE = 50;
  const [availableBoxes, setAvailableBoxes] = useState<BoxWithDetails[]>([]);
  const [loadingBoxes, setLoadingBoxes] = useState(false);
  const [boxPickerLoadingMore, setBoxPickerLoadingMore] = useState(false);
  const [boxPickerHasMore, setBoxPickerHasMore] = useState(false);
  const [boxPickerTotal, setBoxPickerTotal] = useState(0);
  const [boxPickerOffset, setBoxPickerOffset] = useState(0);
  const [boxPickerSearch, setBoxPickerSearch] = useState('');
  const boxPickerReqIdRef = useRef(0);

  // Load Loose Parcels list (server-side searchable + paginated)
  const [availableParcels, setAvailableParcels] = useState<ParcelWithDetails[]>([]);
  const [loadingParcels, setLoadingParcels] = useState(false);
  const [parcelPickerLoadingMore, setParcelPickerLoadingMore] = useState(false);
  const [parcelPickerHasMore, setParcelPickerHasMore] = useState(false);
  const [parcelPickerTotal, setParcelPickerTotal] = useState(0);
  const [parcelPickerOffset, setParcelPickerOffset] = useState(0);
  const [parcelPickerSearch, setParcelPickerSearch] = useState('');
  const parcelPickerReqIdRef = useRef(0);
  const [looseQtyMap, setLooseQtyMap] = useState<Record<string, string>>({});
  const [loadingCargoId, setLoadingCargoId] = useState<string | null>(null);
  const [unloadingCargoId, setUnloadingCargoId] = useState<string | null>(null);
  const [actionSuccess, setActionSuccess] = useState<string | null>(null);

  // Courier / Truck Photos upload (ONLY editable while truck is in Loading / draft status)
  const [isUploadingPhoto, setIsUploadingPhoto] = useState(false);
  const courierFileInputRef = useRef<HTMLInputElement>(null);
  const isCourierPhotoEditable = Boolean(activeCourier && activeCourier.status === 'draft');

  const handleUploadCourierPhoto = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = e.target.files;
    if (!files || files.length === 0 || !activeCourier) return;
    if (activeCourier.status !== 'draft') {
      await showAlert('Photos can only be added while the courier truck is in Loading (draft) status.', {
        title: 'Photos Locked',
        tone: 'warning',
      });
      if (courierFileInputRef.current) courierFileInputRef.current.value = '';
      return;
    }
    try {
      setIsUploadingPhoto(true);
      const blobs: Blob[] = [];
      for (let i = 0; i < files.length; i++) {
        const compressed = await compressPhoto(files[i]);
        blobs.push(compressed);
      }
      const updated = await repository.addCourierPhotos(activeCourier.id, blobs);
      setActiveCourier(updated);
      setCouriers((prev) => prev.map((row) => (row.id === updated.id ? updated : row)));
      dataQueryCache.patchEntries<PaginatedCouriersResult>('couriers', (cached) =>
        cached && Array.isArray(cached.items)
          ? { ...cached, items: cached.items.map((row) => (row.id === updated.id ? updated : row)) }
          : cached
      );
    } catch (err: unknown) {
      logDevError('Failed to upload truck photo:', err);
      const msg = err instanceof Error ? err.message : 'Failed to upload photo. Please retry.';
      await showAlert(msg, { title: 'Photo Upload Failed', tone: 'danger' });
    } finally {
      setIsUploadingPhoto(false);
      if (courierFileInputRef.current) courierFileInputRef.current.value = '';
    }
  };

  const handleDeleteCourierPhoto = async (photoId: string) => {
    if (!activeCourier) return;
    if (activeCourier.status !== 'draft') {
      await showAlert('Photos can only be deleted while the courier truck is in Loading (draft) status.', {
        title: 'Photos Locked',
        tone: 'warning',
      });
      return;
    }
    try {
      await repository.deleteCourierPhoto(photoId);
      const updated: CourierWithDetails = {
        ...activeCourier,
        photos: (activeCourier.photos || []).filter((p) => p.id !== photoId),
      };
      setActiveCourier(updated);
      setCouriers((prev) => prev.map((row) => (row.id === updated.id ? updated : row)));
      dataQueryCache.patchEntries<PaginatedCouriersResult>('couriers', (cached) =>
        cached && Array.isArray(cached.items)
          ? { ...cached, items: cached.items.map((row) => (row.id === updated.id ? updated : row)) }
          : cached
      );
    } catch (err: unknown) {
      logDevError('Failed to delete photo:', err);
      const msg = err instanceof Error ? err.message : 'Failed to delete photo.';
      await showAlert(msg, { title: 'Delete Failed', tone: 'danger' });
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

  const fetchCouriers = useCallback(
    async (options: { offset?: number; limit?: number; append?: boolean; force?: boolean } = {}) => {
      const { offset = 0, limit = PAGE_SIZE, append = false, force = false } = options;
      const reqId = ++requestIdRef.current;

      const cacheKey = getCouriersPageCacheKey({
        date: selectedDate,
        query: debouncedSearch || undefined,
        status: statusFilter !== 'all' ? statusFilter : undefined,
        limit,
        offset,
      });

      const peeked = !append ? dataQueryCache.peek<PaginatedCouriersResult>(cacheKey) : null;

      if (peeked && !force) {
        setCouriers(peeked.data.items);
        setTotalCount(peeked.data.total);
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
        const res = await repository.getCouriersPaginated({
          date: selectedDate,
          query: debouncedSearch || undefined,
          status: statusFilter !== 'all' ? statusFilter : undefined,
          limit,
          offset,
        });
        if (reqId !== requestIdRef.current) return;
        setCouriers((prev) => (append ? [...prev, ...res.items] : res.items));
        setTotalCount(res.total);
        setHasMore(res.hasMore);
        setTabCounts(res.counts);
      } catch (err) {
        logDevError('Failed to load couriers:', err);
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

  const loadCouriers = useCallback(async () => {
    const currentCount = Math.max(PAGE_SIZE, loadedCountRef.current);
    await fetchCouriers({ offset: 0, limit: currentCount, append: false, force: true });
  }, [fetchCouriers]);

  useEffect(() => {
    fetchCouriers({ offset: 0, limit: PAGE_SIZE, append: false });
  }, [fetchCouriers]);

  const handleLoadMore = () => {
    if (loadingMore || !hasMore) return;
    fetchCouriers({ offset: couriers.length, limit: PAGE_SIZE, append: true });
  };

  // Load detailed courier when selected (and sync matching card in list in-place)
  const loadCourierDetails = useCallback(async (courierId: string) => {
    const reqId = ++courierDetailReqIdRef.current;
    setLoadingCourierDetails(true);
    try {
      const c = await repository.getCourierById(courierId);
      if (reqId === courierDetailReqIdRef.current) {
        setActiveCourier(c);
        if (c) {
          setCouriers((prev) => prev.map((row) => (row.id === c.id ? c : row)));
          dataQueryCache.patchEntries<PaginatedCouriersResult>('couriers', (cached) =>
            cached && Array.isArray(cached.items)
              ? { ...cached, items: cached.items.map((row) => (row.id === c.id ? c : row)) }
              : cached
          );
        }
      }
    } catch (err) {
      logDevError('Failed to load courier details:', err);
    } finally {
      if (reqId === courierDetailReqIdRef.current) {
        setLoadingCourierDetails(false);
      }
    }
  }, [repository]);

  const handleOpenCourier = (courier: CourierWithDetails) => {
    setActiveCourier(courier);
    setModalView('details');
    setSelectedCourierId(courier.id);
  };

  useEffect(() => {
    if (selectedCourierId) {
      setModalView('details');
      if (skipNextFetchCourierIdRef.current === selectedCourierId) {
        skipNextFetchCourierIdRef.current = null;
        return;
      }
      loadCourierDetails(selectedCourierId);
    } else {
      courierDetailReqIdRef.current++;
      setLoadingCourierDetails(false);
      setActiveCourier(null);
    }
  }, [selectedCourierId, loadCourierDetails]);

  // Handle Create Courier Run
  const handleCreateCourier = async () => {
    const trimmedTruck = newTruckNo.trim();
    if (!trimmedTruck) {
      setCreateError('Please enter a truck number or vehicle identifier.');
      return;
    }

    setIsCreating(true);
    setCreateError(null);
    try {
      const userId = user?.id || crypto.randomUUID();
      const created = await repository.createCourier(
        {
          truck_no: trimmedTruck,
        },
        userId
      );

      setIsCreateModalOpen(false);
      setNewTruckNo('');
      // Open immediately with returned object (no extra roundtrip wait)
      skipNextFetchCourierIdRef.current = created.id;
      setActiveCourier(created);
      setModalView('details');
      setSelectedCourierId(created.id);
      if ((selectedDate === 'all' || selectedDate === todayIso) && (statusFilter === 'all' || statusFilter === 'draft')) {
        setCouriers((prev) => [created, ...prev.filter((c) => c.id !== created.id)]);
        setTotalCount((prev) => prev + 1);
      }
      void loadCouriers();
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Failed to create courier';
      setCreateError(msg);
    } finally {
      setIsCreating(false);
    }
  };

  // Edit Truck Number Handler (Allowed across all stages)
  const handleSaveTruckNo = async () => {
    if (!activeCourier) return;
    const trimmed = editedTruckNo.trim();
    if (!trimmed) {
      await showAlert('Please enter a valid truck number.', { title: 'Invalid Truck Number', tone: 'warning' });
      return;
    }
    setIsSavingTruckNo(true);
    try {
      const userId = user?.id || crypto.randomUUID();
      await repository.updateCourierTruckNo(activeCourier.id, trimmed, userId);
      setActiveCourier((prev) => (prev ? { ...prev, truck_no: trimmed } : prev));
      setCouriers((prev) => prev.map((c) => (c.id === activeCourier.id ? { ...c, truck_no: trimmed } : c)));
      setIsEditingTruckNo(false);
      setActionSuccess(`Updated truck number to "${trimmed}"`);
      setTimeout(() => setActionSuccess(null), 3000);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Failed to update truck number';
      await showAlert(msg, { title: 'Update Failed', tone: 'danger' });
    } finally {
      setIsSavingTruckNo(false);
    }
  };

  // Delete Courier Run Handler (Allowed ONLY when in draft / loading stage)
  const handleDeleteCourierRun = async () => {
    if (!activeCourier) return;
    if (activeCourier.status !== 'draft') {
      await showAlert('Cannot delete courier while in transit, in YGN, or delivered.', {
        title: 'Cannot Delete Courier',
        tone: 'warning',
      });
      return;
    }
    const confirmed = await showConfirm(
      `Are you sure you want to delete courier truck "${activeCourier.truck_no}"? Any loaded boxes and loose cargo will return to warehouse storage.`,
      { title: 'Delete Truck Run', tone: 'danger', confirmText: 'Delete' }
    );
    if (!confirmed) {
      return;
    }
    try {
      const userId = user?.id || crypto.randomUUID();
      const deletedTruckNo = activeCourier.truck_no;
      await repository.deleteCourier(activeCourier.id, userId);
      setSelectedCourierId(null);
      await loadCouriers();
      setActionSuccess(`Deleted truck run "${deletedTruckNo}"`);
      setTimeout(() => setActionSuccess(null), 3000);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Failed to delete courier';
      await showAlert(msg, { title: 'Delete Failed', tone: 'danger' });
    }
  };

  // Fetch unassigned active boxes (server-side search + pagination, never capped at 200)
  const fetchAvailableBoxes = useCallback(
    async (opts: { offset?: number; append?: boolean; query?: string } = {}) => {
      const { offset = 0, append = false, query = boxPickerSearch } = opts;
      const reqId = ++boxPickerReqIdRef.current;
      if (append) setBoxPickerLoadingMore(true);
      else setLoadingBoxes(true);
      try {
        const res = await repository.getBoxesPaginated({
          unassignedOnly: true,
          query: query.trim() || undefined,
          limit: PICKER_PAGE_SIZE,
          offset,
        });
        if (reqId !== boxPickerReqIdRef.current) return;
        const unassigned = res.items.filter((b) => !b.courier_id);
        setAvailableBoxes((prev) =>
          append
            ? [...prev, ...unassigned.filter((b) => !prev.some((existing) => existing.id === b.id))]
            : unassigned
        );
        setBoxPickerHasMore(res.hasMore);
        setBoxPickerTotal(res.total);
        setBoxPickerOffset(offset + res.items.length);
      } catch (err) {
        logDevError('Failed to load unassigned boxes:', err);
      } finally {
        if (reqId === boxPickerReqIdRef.current) {
          setLoadingBoxes(false);
          setBoxPickerLoadingMore(false);
        }
      }
    },
    [repository, boxPickerSearch]
  );

  useEffect(() => {
    if (modalView !== 'load_box') return;
    const timer = setTimeout(() => {
      void fetchAvailableBoxes({ offset: 0, append: false, query: boxPickerSearch });
    }, 200);
    return () => clearTimeout(timer);
  }, [modalView, boxPickerSearch, fetchAvailableBoxes]);

  // Switch to Load Boxes View
  const handleOpenLoadBoxView = () => {
    setBoxPickerSearch('');
    setModalView('load_box');
  };

  // Execute loading box
  const handleLoadBox = async (boxId: string) => {
    if (!activeCourier || loadingCargoId) return;
    setLoadingCargoId(boxId);
    try {
      const userId = user?.id || crypto.randomUUID();
      await repository.addBoxToCourier(activeCourier.id, boxId, userId);
      await loadCourierDetails(activeCourier.id);
      setModalView('details');
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Failed to load box';
      await showAlert(msg, { title: 'Load Box Failed', tone: 'danger' });
    } finally {
      setLoadingCargoId(null);
    }
  };

  // Unload box from courier
  const handleUnloadBox = async (boxId: string) => {
    if (!activeCourier || unloadingCargoId) return;
    setUnloadingCargoId(boxId);
    try {
      const userId = user?.id || crypto.randomUUID();
      await repository.removeBoxFromCourier(activeCourier.id, boxId, userId);
      await loadCourierDetails(activeCourier.id);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Failed to remove box';
      await showAlert(msg, { title: 'Unload Failed', tone: 'danger' });
    } finally {
      setUnloadingCargoId(null);
    }
  };

  // Fetch stored loose parcels (server-side search + pagination, never capped at 200)
  const fetchAvailableParcels = useCallback(
    async (opts: { offset?: number; append?: boolean; query?: string } = {}) => {
      const { offset = 0, append = false, query = parcelPickerSearch } = opts;
      const reqId = ++parcelPickerReqIdRef.current;
      if (append) setParcelPickerLoadingMore(true);
      else setLoadingParcels(true);
      try {
        const res = await repository.getParcelsPaginated({
          status: 'stored',
          query: query.trim() || undefined,
          limit: PICKER_PAGE_SIZE,
          offset,
        });
        if (reqId !== parcelPickerReqIdRef.current) return;
        const available = res.items.filter((p) => p.breakdown.stored_qty > 0);
        setAvailableParcels((prev) =>
          append
            ? [...prev, ...available.filter((p) => !prev.some((existing) => existing.id === p.id))]
            : available
        );
        setParcelPickerHasMore(res.hasMore);
        setParcelPickerTotal(res.total);
        setParcelPickerOffset(offset + res.items.length);

        setLooseQtyMap((prev) => {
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
        logDevError('Failed to load loose parcels:', err);
      } finally {
        if (reqId === parcelPickerReqIdRef.current) {
          setLoadingParcels(false);
          setParcelPickerLoadingMore(false);
        }
      }
    },
    [repository, parcelPickerSearch]
  );

  useEffect(() => {
    if (modalView !== 'load_parcel') return;
    const timer = setTimeout(() => {
      void fetchAvailableParcels({ offset: 0, append: false, query: parcelPickerSearch });
    }, 200);
    return () => clearTimeout(timer);
  }, [modalView, parcelPickerSearch, fetchAvailableParcels]);

  // Switch to Load Loose Parcels View
  const handleOpenLoadParcelView = () => {
    setParcelPickerSearch('');
    setModalView('load_parcel');
  };

  // Execute load loose parcel item
  const handleLoadLooseParcel = async (parcel: ParcelWithDetails, item: ParcelItemWithDetails) => {
    if (!activeCourier || loadingCargoId) return;
    const rawQty = looseQtyMap[item.id];
    const parsedQty = rawQty === undefined || rawQty.trim() === '' ? item.stored_qty : parseInt(rawQty, 10);
    const qtyToLoad = Number.isNaN(parsedQty) ? 0 : parsedQty;
    if (qtyToLoad <= 0 || qtyToLoad > item.stored_qty) {
      await showAlert(`Please enter a quantity between 1 and ${item.stored_qty}.`, {
        title: 'Invalid Quantity',
        tone: 'warning',
      });
      return;
    }

    setLoadingCargoId(item.id);
    try {
      const userId = user?.id || crypto.randomUUID();
      await repository.addLooseParcelItemPiecesToCourier(activeCourier.id, parcel.id, item.id, qtyToLoad, userId);
      await loadCourierDetails(activeCourier.id);
      setModalView('details');
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Failed to load parcel';
      await showAlert(msg, { title: 'Load Failed', tone: 'danger' });
    } finally {
      setLoadingCargoId(null);
    }
  };

  // Unload loose parcel item
  const handleUnloadParcel = async (itemId: string) => {
    if (!activeCourier || unloadingCargoId) return;
    setUnloadingCargoId(itemId);
    try {
      const userId = user?.id || crypto.randomUUID();
      await repository.removeLooseParcelItemPiecesFromCourier(activeCourier.id, itemId, userId);
      await loadCourierDetails(activeCourier.id);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Failed to remove parcel';
      await showAlert(msg, { title: 'Unload Failed', tone: 'danger' });
    } finally {
      setUnloadingCargoId(null);
    }
  };

  // Open Dispatch Date Chooser Box (for all roles)
  const handleOpenDispatchModal = (courier: CourierWithDetails) => {
    setSelectedDispatchDate(courier.dispatch_date || todayIso);
    setDispatchTargetCourier(courier);
  };

  // Confirm Dispatch with Selected Date
  const handleConfirmDispatch = async (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    if (!dispatchTargetCourier || !selectedDispatchDate || isDispatching) return;

    setIsDispatching(true);
    const userId = user?.id || crypto.randomUUID();
    const targetTruckNo = dispatchTargetCourier.truck_no;
    const targetId = dispatchTargetCourier.id;
    const chosenDate = selectedDispatchDate;
    try {
      const updated = await repository.updateCourierStatus(
        targetId,
        'in_transit',
        userId,
        undefined,
        chosenDate
      );
      if (activeCourier && activeCourier.id === targetId) {
        setActiveCourier(updated);
      }
      setCouriers((prev) => prev.map((c) => (c.id === updated.id ? updated : c)));
      setDispatchTargetCourier(null);
      setActionSuccess(`Truck ${targetTruckNo} dispatched (${formatLocalDate(chosenDate)})`);
      setTimeout(() => setActionSuccess(null), 3000);
      void loadCouriers();
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Failed to dispatch truck';
      await showAlert(msg, { title: 'Dispatch Failed', tone: 'danger' });
    } finally {
      setIsDispatching(false);
    }
  };

  // Status transitions
  // 1. Loading (draft) & 2. In Transit (in_transit): Staff & Admin
  // 3. In YGN (in_ygn) & 4. Delivered (delivered): Admin ONLY (both entering and reverting)
  const handleUpdateStatus = async (toStatus: CourierStatus) => {
    if (!activeCourier || updatingStatusTarget) return;

    const fromStatus = activeCourier.status;
    const isAdminOnlyTransition =
      toStatus === 'in_ygn' ||
      toStatus === 'delivered' ||
      fromStatus === 'in_ygn' ||
      fromStatus === 'delivered';

    if (isAdminOnlyTransition && !isAdmin) {
      const msg =
        toStatus === 'delivered'
          ? strings.couriers.onlyAdminCanDeliver
          : toStatus === 'in_ygn'
          ? strings.couriers.onlyAdminCanInYgn
          : strings.couriers.onlyAdminCanRevertAdminStatus;
      await showAlert(msg, { title: 'Admin Required', tone: 'warning' });
      return;
    }

    if (toStatus === 'in_ygn' && fromStatus === 'in_transit') {
      const confirmMsg = `Mark truck ${activeCourier.truck_no} (${activeCourier.courier_code}) as IN YGN?\n\nCargo has arrived at the Yangon hub and is ready for final delivery.`;
      const confirmed = await showConfirm(confirmMsg, {
        title: 'Mark Arrived in YGN',
        tone: 'info',
        confirmText: 'Mark In YGN',
      });
      if (!confirmed) return;
    } else if (toStatus === 'in_ygn' && fromStatus === 'delivered') {
      const confirmMsg = `Revert truck ${activeCourier.truck_no} back to IN YGN?\n\nThis will change all cargo contents from Delivered back to In YGN.`;
      const confirmed = await showConfirm(confirmMsg, {
        title: 'Revert to In YGN',
        tone: 'warning',
        confirmText: 'Revert to In YGN',
      });
      if (!confirmed) return;
    } else if (toStatus === 'delivered') {
      const confirmMsg = `Mark truck ${activeCourier.truck_no} (${activeCourier.courier_code}) as DELIVERED?\n\nThis will mark all ${activeCourier.total_pieces_count || 0} cargo pieces on this truck as Delivered.`;
      const confirmed = await showConfirm(confirmMsg, {
        title: 'Mark Truck Delivered',
        tone: 'info',
        confirmText: 'Mark Delivered',
      });
      if (!confirmed) return;
    } else if (toStatus === 'in_transit' && (fromStatus === 'in_ygn' || fromStatus === 'delivered')) {
      const confirmMsg = `Revert truck ${activeCourier.truck_no} back to IN TRANSIT?\n\nThis will restore the truck and cargo back to In Transit status.`;
      const confirmed = await showConfirm(confirmMsg, {
        title: 'Revert to In Transit',
        tone: 'warning',
        confirmText: 'Revert',
      });
      if (!confirmed) return;
    } else if (toStatus === 'draft') {
      const confirmMsg = `Revert truck ${activeCourier.truck_no} back to LOADING (Draft)?\n\nThis will allow adding or removing cargo again.`;
      const confirmed = await showConfirm(confirmMsg, {
        title: 'Revert to Loading',
        tone: 'warning',
        confirmText: 'Revert to Loading',
      });
      if (!confirmed) return;
    }

    const userId = user?.id || crypto.randomUUID();
    setUpdatingStatusTarget(toStatus);
    try {
      const updated = await repository.updateCourierStatus(activeCourier.id, toStatus, userId);
      setActiveCourier(updated);
      setCouriers((prev) => prev.map((c) => (c.id === updated.id ? updated : c)));
      setActionSuccess(`Courier status updated to ${strings.statuses[toStatus] || toStatus}`);
      setTimeout(() => setActionSuccess(null), 3000);
      void loadCouriers();
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Failed to update courier status';
      await showAlert(msg, { title: 'Status Update Failed', tone: 'danger' });
    } finally {
      setUpdatingStatusTarget(null);
    }
  };

  const getStatusBadge = (status: CourierStatus) => {
    switch (status) {
      case 'draft':
        return 'bg-amber-50 text-[#ED7D24] border-amber-200 dark:bg-amber-950/40 dark:text-amber-400 dark:border-amber-900/50';
      case 'in_transit':
        return 'bg-blue-50 text-[#1E75BB] border-blue-200 dark:bg-blue-950/40 dark:text-blue-400 dark:border-blue-900/50';
      case 'in_ygn':
        return 'bg-indigo-50 text-indigo-700 border-indigo-200 dark:bg-indigo-950/40 dark:text-indigo-300 dark:border-indigo-900/50';
      case 'delivered':
        return 'bg-emerald-50 text-emerald-800 border-emerald-200 dark:bg-emerald-950/40 dark:text-emerald-300 dark:border-emerald-900/50';
      default:
        return 'bg-slate-100 text-slate-700 border-slate-200 dark:bg-slate-800 dark:text-slate-300 dark:border-slate-700';
    }
  };

  return (
    <div className="p-3 sm:p-5 lg:p-8 space-y-2.5 sm:space-y-3.5 max-w-7xl mx-auto w-full">
      {/* Header */}
      <div className="flex items-center justify-between gap-2 flex-wrap">
        <div>
          <h2 className="text-xl font-black text-[#1E75BB] dark:text-[#2D8AD1] flex items-center gap-2">
            <Truck className="w-6 h-6 text-[#1E75BB] dark:text-[#2D8AD1]" />
            <span>{strings.couriers.title}</span>
            {isSyncing && (
              <Loader2 className="w-3.5 h-3.5 animate-spin text-slate-400 dark:text-slate-500" aria-label="Syncing" />
            )}
          </h2>
          <p className="text-xs text-slate-500 dark:text-slate-400 font-medium mt-0.5">
            {strings.couriers.subtitle}
          </p>
        </div>

        <button
          onClick={() => setIsCreateModalOpen(true)}
          className="px-3.5 py-2 bg-[#1E75BB] hover:bg-[#165B94] active:bg-[#124673] text-white rounded-xl text-xs font-bold shadow-md hover:shadow-lg transition-all flex items-center gap-2 min-h-[38px]"
        >
          <Plus className="w-4 h-4" />
          <span>{strings.couriers.createCourierButton}</span>
        </button>
      </div>

      {actionSuccess && (
        <div className="p-3 bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-800 text-emerald-800 dark:text-emerald-300 rounded-xl text-xs font-bold flex items-center gap-2 animate-in fade-in">
          <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
          <span>{actionSuccess}</span>
        </div>
      )}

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

      {/* Search Bar & Desktop Status Filter Tabs */}
      <div className="bg-white dark:bg-slate-900 rounded-xl p-2.5 sm:p-3 border border-slate-200 dark:border-slate-800 shadow-xs space-y-2 transition-colors">
        <div className="relative">
          <Search className="w-4 h-4 absolute left-3.5 top-1/2 -translate-y-1/2 text-slate-400" />
          <input
            type="text"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder={strings.couriers.searchPlaceholder}
            className="w-full pl-9 pr-9 py-2 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl text-xs font-medium text-slate-800 dark:text-slate-100 placeholder-slate-400 focus:outline-none focus:bg-white dark:focus:bg-slate-800 focus:border-[#1E75BB] shadow-xs min-h-[40px] transition-colors"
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

        {/* Status Filter Tabs (Desktop / Web view only - Hidden on mobile) */}
        <div className="hidden md:flex items-center gap-1.5 overflow-x-auto no-scrollbar pt-0.5 text-xs select-none">
          {[
            { id: 'all', label: strings.couriers.filterAll },
            { id: 'draft', label: strings.couriers.filterLoading },
            { id: 'in_transit', label: strings.couriers.filterInTransit },
            { id: 'in_ygn', label: strings.couriers.filterInYgn },
            { id: 'delivered', label: strings.couriers.filterDelivered },
          ].map((tab) => {
            const active = statusFilter === tab.id;
            const count = tabCounts[tab.id as keyof CourierTabCounts] ?? 0;
            return (
              <button
                key={tab.id}
                onClick={() => setStatusFilter(tab.id as 'all' | CourierStatus)}
                className={`px-3 py-1.5 rounded-xl font-bold whitespace-nowrap transition-all text-xs flex items-center gap-1.5 ${active
                  ? 'bg-[#1E75BB] text-white shadow-xs'
                  : 'bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300 hover:bg-slate-200 dark:hover:bg-slate-700'
                  }`}
              >
                <span>{tab.label}</span>
                <span
                  className={`text-[10px] px-1.5 py-0.2 rounded-full font-bold ${
                    active
                      ? 'bg-white/20 text-white'
                      : 'bg-white dark:bg-slate-900 text-slate-500 dark:text-slate-400'
                  }`}
                >
                  {count}
                </span>
              </button>
            );
          })}
        </div>
      </div>

      {/* Couriers List - Responsive Grid on Laptop */}
      {loading ? (
        <div className="p-16 text-center text-xs text-slate-400 flex flex-col items-center gap-2">
          <Loader2 className="w-7 h-7 animate-spin text-[#1E75BB]" />
          <span>{strings.common.loading}</span>
        </div>
      ) : couriers.length === 0 ? (
        <div className="p-12 text-center bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 space-y-3 transition-colors">
          <Truck className="w-12 h-12 text-slate-300 dark:text-slate-600 mx-auto" />
          <p className="text-xs text-slate-500 dark:text-slate-400 font-medium max-w-sm mx-auto">
            {strings.couriers.emptyCouriers}
          </p>
          <button
            onClick={() => setIsCreateModalOpen(true)}
            className="px-4 py-2 bg-[#1E75BB] text-white rounded-xl text-xs font-bold shadow-xs hover:bg-[#165B94]"
          >
            {strings.couriers.createCourierButton}
          </button>
        </div>
      ) : (
        <>
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-2.5 sm:gap-3">
            {couriers.map((c) => {
            const courierPhotos: LightboxPhoto[] = [];
            // 1. Truck Run / Courier's own photos first (read-only preview on list card)
            (c.photos || []).forEach((cp, pi) => {
              courierPhotos.push({
                url: cp.url,
                title: `${c.truck_no || c.courier_code} • Truck Photo`,
                subtitle: `Truck Photo ${pi + 1}`,
              });
            });
            // 2. Big box photos and box contents photos (read-only)
            (c.boxes || []).forEach((b) => {
              (b.photos || []).forEach((bp, pi) => {
                courierPhotos.push({
                  url: bp.url,
                  title: `${c.courier_code} • Box ${b.box_code} • Master Carton`,
                  subtitle: `Box Photo ${pi + 1}`,
                });
              });
              (b.items || []).forEach((bi) => {
                (bi.item?.photo_urls || []).forEach((u, pi) => {
                  courierPhotos.push({
                    url: u,
                    title: `${c.courier_code} • ${b.box_code} • ${bi.parcel?.customer?.name || 'Customer'}`,
                    subtitle: `${bi.item?.item_name || bi.item?.name_on_parcel || 'Package'} #${bi.item?.item_index || pi + 1}`,
                  });
                });
              });
            });
            // 3. Loose cargo items photos
            (c.loose_items || []).forEach((li) => {
              (li.item?.photo_urls || []).forEach((u, pi) => {
                courierPhotos.push({
                  url: u,
                  title: `${c.courier_code} • Loose Cargo • ${li.parcel?.customer?.name || 'Customer'}`,
                  subtitle: `${li.item?.item_name || li.item?.name_on_parcel || 'Package'} #${li.item?.item_index || pi + 1}`,
                });
              });
            });

            return (
              <div
                key={c.id}
                onClick={() => handleOpenCourier(c)}
                className="bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 p-3 sm:p-3.5 shadow-xs space-y-2.5 hover:border-[#1E75BB] dark:hover:border-[#2D8AD1] transition-all cursor-pointer flex flex-col justify-between group"
              >
                <div className="space-y-3">
                  <div className="flex items-center justify-between">
                    <div className="flex items-center gap-2">
                      <span className="font-black text-base text-slate-900 dark:text-white group-hover:text-[#1E75BB] dark:group-hover:text-[#2D8AD1] transition-colors">
                        {c.courier_code}
                      </span>
                      <span
                        className={`px-2 py-0.5 rounded-full text-[10px] font-bold uppercase border ${getStatusBadge(
                          c.status
                        )}`}
                      >
                        {strings.statuses[c.status] || c.status}
                      </span>
                    </div>

                    <button
                      onClick={(e) => {
                        e.stopPropagation();
                        handleOpenCourier(c);
                      }}
                      className="px-2.5 py-1 bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-200 rounded-lg text-xs font-bold flex items-center gap-1 transition-colors min-h-[36px]"
                    >
                      <Edit2 className="w-3.5 h-3.5" />
                      <span>{strings.common.view}</span>
                    </button>
                  </div>

                  {/* Truck Info */}
                  <div className="text-xs font-bold text-slate-800 dark:text-slate-200 flex items-center gap-2">
                    <Truck className="w-4 h-4 text-[#1E75BB] dark:text-[#2D8AD1]" />
                    <span>{c.truck_no}</span>
                  </div>

                  {/* Cargo Summary Bar */}
                  <div className="bg-slate-50 dark:bg-slate-800/60 p-2.5 rounded-xl border border-slate-100 dark:border-slate-800 flex items-center justify-between text-xs">
                    <div className="flex items-center gap-2 font-bold text-slate-900 dark:text-slate-100">
                      <span className="flex items-center gap-1">
                        <Boxes className="w-3.5 h-3.5 text-[#ED7D24]" />
                        <span>{c.total_boxes_count} boxes</span>
                      </span>
                      <span className="text-slate-300 dark:text-slate-600">•</span>
                      <span className="flex items-center gap-1">
                        <Layers className="w-3.5 h-3.5 text-[#1E75BB] dark:text-[#2D8AD1]" />
                        <span>{c.total_pieces_count} pieces</span>
                      </span>
                    </div>

                    <div className="font-extrabold text-[#1E75BB] dark:text-[#2D8AD1]">
                      {(c.total_weight_kg || 0).toFixed(2)} kg total
                    </div>
                  </div>

                  {/* Photo Thumbnails */}
                  {courierPhotos.length > 0 && (
                    <div
                      className="flex items-center gap-1.5 pt-0.5 overflow-hidden"
                      onClick={(e) => e.stopPropagation()}
                    >
                      {(() => {
                        const signedCourierPhotos = courierPhotos.filter((p) => Boolean(p.url));
                        return signedCourierPhotos.slice(0, 3).map((ph, pi) => {
                          const isTruckPhoto = pi < (c.photos || []).length;
                          const isOverflowTile = pi === 2 && courierPhotos.length > 3;
                          return (
                            <div
                              key={pi}
                              onClick={() =>
                                isOverflowTile
                                  ? handleOpenCourier(c)
                                  : handleOpenLightbox(signedCourierPhotos, pi)
                              }
                              className={`relative w-11 h-11 rounded-lg border overflow-hidden bg-slate-50 dark:bg-slate-800 cursor-pointer hover:opacity-90 shrink-0 shadow-2xs ${isTruckPhoto ? 'border-[#1E75BB] ring-1 ring-[#1E75BB]/30' : 'border-slate-200 dark:border-slate-700'
                                }`}
                              title={isTruckPhoto ? 'Truck Photo' : 'Cargo Photo'}
                            >
                              <img
                                src={ph.thumbnailUrl || ph.url}
                                alt={ph.title || `Courier photo ${pi + 1}`}
                                loading="lazy"
                                decoding="async"
                                className="w-full h-full object-cover"
                              />
                              {isTruckPhoto && (
                                <span className="absolute bottom-0 inset-x-0 bg-[#1E75BB]/90 text-[7px] text-white font-black text-center py-0.5 tracking-tighter uppercase leading-none">
                                  Truck
                                </span>
                              )}
                              {isOverflowTile && (
                                <div className="absolute inset-0 bg-black/60 text-white font-black text-[10px] flex items-center justify-center">
                                  +{courierPhotos.length - 3}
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
                  <span>
                    {c.status !== 'draft' && c.dispatch_date
                      ? `Dispatched ${formatLocalDate(c.dispatch_date)}`
                      : 'Status: Loading'}
                  </span>
                  <span>Created {formatLocalDate(c.created_at)}</span>
                </div>
              </div>
            );
          })}
          </div>

          <LoadMoreBar
            loadedCount={couriers.length}
            totalCount={totalCount}
            hasMore={hasMore}
            loadingMore={loadingMore}
            onLoadMore={handleLoadMore}
            itemLabel="couriers"
            pageSize={PAGE_SIZE}
          />
        </>
      )}

      {/* Create Courier Modal - Prompt only Truck Number */}
      {isCreateModalOpen && (
        <div className="fixed inset-0 z-50 overflow-y-auto flex items-center justify-center bg-black/60 backdrop-blur-xs p-4 animate-in fade-in">
          <div className="w-full max-w-sm bg-white dark:bg-slate-900 rounded-2xl shadow-2xl border border-slate-200 dark:border-slate-800 overflow-hidden p-5 space-y-4 animate-in zoom-in-95">
            <div className="flex items-center justify-between pb-2 border-b border-slate-100 dark:border-slate-800">
              <div className="flex items-center gap-2">
                <Truck className="w-5 h-5 text-[#1E75BB] dark:text-[#2D8AD1]" />
                <h3 className="font-extrabold text-sm text-slate-900 dark:text-white">
                  {strings.couriers.createCourierButton}
                </h3>
              </div>
              <button
                onClick={() => setIsCreateModalOpen(false)}
                className="p-1 rounded-full text-slate-400 hover:text-slate-600 dark:hover:text-slate-200"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {createError && (
              <div className="p-2.5 bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-900/50 text-red-700 dark:text-red-300 text-xs rounded-xl font-medium">
                {createError}
              </div>
            )}

            <div className="space-y-3 text-xs">
              <div>
                <label className="block text-slate-700 dark:text-slate-300 font-bold mb-1">
                  {strings.couriers.truckNoLabel}
                </label>
                <input
                  type="text"
                  value={newTruckNo}
                  onChange={(e) => setNewTruckNo(e.target.value)}
                  placeholder={strings.couriers.truckNoPlaceholder}
                  className="w-full px-3 py-2 border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 rounded-xl text-xs font-bold text-slate-900 dark:text-slate-100 focus:outline-none focus:border-[#1E75BB] focus:ring-2 focus:ring-[#1E75BB]/20 min-h-[44px]"
                  autoFocus
                />
              </div>
            </div>

            <div className="flex items-center justify-end gap-2 pt-2 border-t border-slate-100 dark:border-slate-800">
              <button
                type="button"
                onClick={() => setIsCreateModalOpen(false)}
                className="px-3 py-2 border border-slate-300 dark:border-slate-700 rounded-xl text-xs font-bold text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800 min-h-[44px]"
              >
                {strings.common.cancel}
              </button>

              <button
                type="button"
                onClick={handleCreateCourier}
                disabled={isCreating}
                className="px-4 py-2 bg-[#1E75BB] hover:bg-[#165B94] text-white rounded-xl text-xs font-bold shadow-sm transition-all min-h-[44px] flex items-center gap-1.5"
              >
                {isCreating && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                <span>{strings.couriers.saveCourierButton}</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Manage Courier Details Modal */}
      {selectedCourierId && (
        <div className="fixed inset-0 z-50 overflow-y-auto flex items-center justify-center bg-black/60 backdrop-blur-xs p-4 animate-in fade-in">
          <div className="w-full max-w-xl bg-white dark:bg-slate-900 rounded-2xl shadow-2xl border border-slate-200 dark:border-slate-800 overflow-hidden space-y-4 p-5 max-h-[92vh] flex flex-col animate-in zoom-in-95">
            {!activeCourier ? (
              <div className="p-12 text-center text-xs text-slate-400 dark:text-slate-500 flex flex-col items-center gap-2.5">
                <Loader2 className="w-6 h-6 animate-spin text-[#1E75BB]" />
                <span>Loading courier details...</span>
              </div>
            ) : (
            /* View 1: Main Courier Manifest View */
            modalView === 'details' ? (
              <>
                {/* Modal Header */}
                <div className="flex items-center justify-between pb-2 border-b border-slate-100 dark:border-slate-800 shrink-0">
                  <div className="flex items-center gap-2">
                    <span className="font-black text-base text-slate-900 dark:text-white">
                      {activeCourier.courier_code}
                    </span>
                    <span
                      className={`px-2 py-0.5 rounded-full text-[10px] font-bold uppercase border ${getStatusBadge(
                        activeCourier.status
                      )}`}
                    >
                      {strings.statuses[activeCourier.status]}
                    </span>
                    {loadingCourierDetails && (
                      <Loader2 className="w-3.5 h-3.5 animate-spin text-[#1E75BB]" />
                    )}
                  </div>
                  <button
                    onClick={() => {
                      setSelectedCourierId(null);
                      setIsEditingTruckNo(false);
                    }}
                    className="p-1 rounded-full text-slate-400 hover:text-slate-600 dark:hover:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800"
                  >
                    <X className="w-5 h-5" />
                  </button>
                </div>

                {/* Truck Info Banner with Edit Truck Number (All stages) */}
                <div className="p-3 bg-slate-50 dark:bg-slate-800/80 rounded-xl border border-slate-200 dark:border-slate-700 text-xs flex items-center justify-between shrink-0">
                  <div className="flex-1 min-w-0 mr-2">
                    {isEditingTruckNo ? (
                      <div className="flex items-center gap-1.5 flex-wrap">
                        <input
                          type="text"
                          value={editedTruckNo}
                          onChange={(e) => setEditedTruckNo(e.target.value)}
                          placeholder="Truck No"
                          className="px-2.5 py-1 bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-600 rounded-lg text-xs font-bold text-slate-900 dark:text-slate-100 focus:outline-none focus:border-[#1E75BB] w-40"
                          autoFocus
                        />
                        <button
                          type="button"
                          onClick={handleSaveTruckNo}
                          disabled={isSavingTruckNo}
                          className="px-2.5 py-1 bg-[#1E75BB] hover:bg-[#165B94] text-white rounded-lg text-xs font-bold flex items-center gap-1 min-h-[30px]"
                        >
                          {isSavingTruckNo ? (
                            <Loader2 className="w-3 h-3 animate-spin" />
                          ) : (
                            <Check className="w-3 h-3" />
                          )}
                          <span>Save</span>
                        </button>
                        <button
                          type="button"
                          onClick={() => setIsEditingTruckNo(false)}
                          className="px-2 py-1 bg-slate-200 dark:bg-slate-700 hover:bg-slate-300 text-slate-700 dark:text-slate-300 rounded-lg text-xs font-semibold min-h-[30px]"
                        >
                          Cancel
                        </button>
                      </div>
                    ) : (
                      <div className="flex items-center gap-1.5">
                        <span className="font-black text-sm text-slate-900 dark:text-white truncate">
                          {activeCourier.truck_no}
                        </span>
                        <button
                          type="button"
                          onClick={() => {
                            setIsEditingTruckNo(true);
                            setEditedTruckNo(activeCourier.truck_no);
                          }}
                          className="p-1 text-slate-400 hover:text-[#1E75BB] dark:hover:text-[#2D8AD1] transition-colors rounded"
                          title="Edit Truck Number"
                        >
                          <Edit2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    )}

                    <div className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5">
                      {activeCourier.status !== 'draft' && activeCourier.dispatch_date ? (
                        <span>Dispatch Date: {formatLocalDate(activeCourier.dispatch_date)}</span>
                      ) : (
                        <span className="italic">Status: Loading</span>
                      )}
                    </div>
                  </div>

                  <div className="text-right shrink-0">
                    <div className="font-extrabold text-[#1E75BB] dark:text-[#2D8AD1]">
                      {activeCourier.total_pieces_count || 0} pieces ({(activeCourier.total_weight_kg || 0).toFixed(2)} kg)
                    </div>
                    <div className="text-[11px] text-slate-500 dark:text-slate-400">
                      {activeCourier.total_boxes_count || 0} boxes • {(activeCourier.loose_items || []).length} parcels
                    </div>
                  </div>
                </div>

                {/* Truck Photos Section */}
                <div className="bg-slate-50 dark:bg-slate-800/60 p-3 rounded-xl border border-slate-200 dark:border-slate-700 space-y-2 shrink-0">
                  <div className="flex items-center justify-between">
                    <div className="flex items-center gap-1.5">
                      <Camera className="w-3.5 h-3.5 text-[#1E75BB] dark:text-[#2D8AD1]" />
                      <span className="text-xs font-bold text-slate-800 dark:text-slate-200">
                        Truck Photos ({(activeCourier.photos || []).length})
                      </span>
                    </div>
                    {isCourierPhotoEditable && (
                      <div>
                        <input
                          ref={courierFileInputRef}
                          type="file"
                          accept="image/*"
                          capture="environment"
                          multiple
                          className="hidden"
                          onChange={handleUploadCourierPhoto}
                        />
                        <button
                          type="button"
                          onClick={() => courierFileInputRef.current?.click()}
                          disabled={isUploadingPhoto}
                          className="px-2.5 py-1 bg-white dark:bg-slate-800 hover:bg-slate-100 dark:hover:bg-slate-700 border border-slate-300 dark:border-slate-600 text-[#1E75BB] dark:text-[#2D8AD1] rounded-lg text-xs font-bold flex items-center gap-1 transition-colors min-h-[32px] shadow-2xs"
                        >
                          {isUploadingPhoto ? (
                            <Loader2 className="w-3.5 h-3.5 animate-spin" />
                          ) : (
                            <Plus className="w-3.5 h-3.5" />
                          )}
                          <span>Add Photo</span>
                        </button>
                      </div>
                    )}
                  </div>

                  {(activeCourier.photos || []).length === 0 ? (
                    <p className="text-[11px] text-slate-400 dark:text-slate-500 italic">
                      {isCourierPhotoEditable
                        ? 'Tap "+ Add Photo" to upload vehicle photos.'
                        : 'Photos are locked once the truck is In Transit or Delivered.'}
                    </p>
                  ) : (
                    <div className="flex items-center gap-2 overflow-x-auto py-1">
                      {(activeCourier.photos || []).map((p, pIdx) => (
                        <div
                          key={p.id}
                          className="relative w-16 h-16 rounded-xl border border-slate-200 dark:border-slate-700 overflow-hidden shrink-0 group bg-white dark:bg-slate-800 shadow-2xs"
                        >
                          <img
                            src={p.thumbnail_url || p.url}
                            alt="Truck photo"
                            loading="lazy"
                            className="w-full h-full object-cover cursor-pointer hover:opacity-90 transition-opacity"
                            onClick={() => {
                              const allPhotos: LightboxPhoto[] = [
                                ...(activeCourier.photos || []).map((cp, i) => ({
                                  id: isCourierPhotoEditable ? cp.id : undefined,
                                  url: cp.url,
                                  title: `${activeCourier.truck_no || activeCourier.courier_code} • Truck Run`,
                                  subtitle: `Truck Photo ${i + 1}`,
                                })),
                                ...((activeCourier.boxes || []).flatMap((b) =>
                                  (b.photos || []).map((bp, i) => ({
                                    id: undefined,
                                    url: bp.url,
                                    title: `${activeCourier.courier_code} • Box ${b.box_code}`,
                                    subtitle: `Master Box Photo ${i + 1}`,
                                  }))
                                )),
                                ...((activeCourier.loose_items || []).flatMap((li) =>
                                  (li.item?.photo_urls || []).map((u, i) => ({
                                    id: undefined,
                                    url: u,
                                    title: `${activeCourier.courier_code} • Loose Cargo • ${li.parcel?.customer?.name || 'Customer'}`,
                                    subtitle: `${li.item?.item_name || li.item?.name_on_parcel || 'Package'} #${li.item?.item_index || i + 1}`,
                                  }))
                                )),
                              ];
                              handleOpenLightbox(allPhotos, pIdx);
                            }}
                          />
                          {isCourierPhotoEditable && (
                            <button
                              type="button"
                              onClick={async (e) => {
                                e.stopPropagation();
                                const confirmed = await showConfirm('Delete this photo of the truck run?', {
                                  title: 'Delete Truck Photo',
                                  tone: 'danger',
                                  confirmText: 'Delete',
                                });
                                if (confirmed) {
                                  void handleDeleteCourierPhoto(p.id);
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

                {/* Status Transition Actions & Delete Truck Run */}
                <div className="shrink-0 flex items-center gap-2">
                  {activeCourier.status === 'draft' && (
                    <>
                      <button
                        type="button"
                        onClick={() => handleOpenDispatchModal(activeCourier)}
                        className="flex-1 py-2.5 bg-[#1E75BB] hover:bg-[#165B94] text-white rounded-xl text-xs font-bold shadow-xs flex items-center justify-center gap-1.5 min-h-[44px]"
                      >
                        <Send className="w-4 h-4" />
                        <span>{strings.couriers.dispatchButton}</span>
                      </button>

                      {/* Delete Truck Run - Allowed ONLY when in draft / loading */}
                      <button
                        type="button"
                        onClick={handleDeleteCourierRun}
                        className="px-3.5 py-2.5 border border-red-200 dark:border-red-900/50 bg-red-50 dark:bg-red-950/30 text-red-600 dark:text-red-400 hover:bg-red-100 dark:hover:bg-red-900/50 rounded-xl text-xs font-bold transition-colors min-h-[44px] flex items-center gap-1.5"
                        title="Delete Truck Run"
                      >
                        <Trash2 className="w-4 h-4" />
                        <span>{strings.couriers.deleteTruckButton}</span>
                      </button>
                    </>
                  )}

                  {activeCourier.status === 'in_transit' && (
                    <>
                      {isAdmin ? (
                        <>
                          <button
                            type="button"
                            onClick={() => handleUpdateStatus('in_ygn')}
                            disabled={Boolean(updatingStatusTarget)}
                            className="flex-1 py-2.5 bg-indigo-600 hover:bg-indigo-700 active:bg-indigo-800 disabled:opacity-60 text-white rounded-xl text-xs font-bold shadow-xs flex items-center justify-center gap-1.5 min-h-[44px] transition-all"
                            title="Mark truck run as arrived in Yangon (Admin only)"
                          >
                            {updatingStatusTarget === 'in_ygn' ? (
                              <Loader2 className="w-4 h-4 animate-spin" />
                            ) : (
                              <MapPin className="w-4 h-4" />
                            )}
                            <span>{strings.couriers.markInYgnButton}</span>
                          </button>

                          <button
                            type="button"
                            onClick={() => handleUpdateStatus('draft')}
                            disabled={Boolean(updatingStatusTarget)}
                            className="px-3.5 py-2.5 bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 disabled:opacity-60 text-slate-700 dark:text-slate-200 rounded-xl text-xs font-bold transition-colors min-h-[44px] flex items-center gap-1.5 shrink-0"
                            title="Revert back to loading stage"
                          >
                            {updatingStatusTarget === 'draft' ? (
                              <Loader2 className="w-3.5 h-3.5 animate-spin" />
                            ) : (
                              <RotateCcw className="w-3.5 h-3.5" />
                            )}
                            <span>{strings.couriers.revertToDraftButton}</span>
                          </button>
                        </>
                      ) : (
                        <button
                          type="button"
                          onClick={() => handleUpdateStatus('draft')}
                          disabled={Boolean(updatingStatusTarget)}
                          className="w-full py-2.5 bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 disabled:opacity-60 text-slate-700 dark:text-slate-200 rounded-xl text-xs font-bold transition-colors min-h-[44px] flex items-center justify-center gap-1.5"
                          title="Revert back to loading stage"
                        >
                          {updatingStatusTarget === 'draft' ? (
                            <Loader2 className="w-3.5 h-3.5 animate-spin" />
                          ) : (
                            <RotateCcw className="w-3.5 h-3.5" />
                          )}
                          <span>{strings.couriers.revertToDraftButton}</span>
                        </button>
                      )}
                    </>
                  )}

                  {activeCourier.status === 'in_ygn' && (
                    <>
                      {isAdmin ? (
                        <>
                          <button
                            type="button"
                            onClick={() => handleUpdateStatus('delivered')}
                            disabled={Boolean(updatingStatusTarget)}
                            className="flex-1 py-2.5 bg-emerald-600 hover:bg-emerald-700 active:bg-emerald-800 disabled:opacity-60 text-white rounded-xl text-xs font-bold shadow-xs flex items-center justify-center gap-1.5 min-h-[44px] transition-all"
                            title="Mark truck run as delivered and update all cargo contents to Delivered (Admin only)"
                          >
                            {updatingStatusTarget === 'delivered' ? (
                              <Loader2 className="w-4 h-4 animate-spin" />
                            ) : (
                              <CheckCircle2 className="w-4 h-4" />
                            )}
                            <span>{strings.couriers.markDeliveredButton}</span>
                          </button>

                          <button
                            type="button"
                            onClick={() => handleUpdateStatus('in_transit')}
                            disabled={Boolean(updatingStatusTarget)}
                            className="px-3.5 py-2.5 bg-amber-50 hover:bg-amber-100 dark:bg-amber-950/40 dark:hover:bg-amber-900/60 disabled:opacity-60 text-[#ED7D24] dark:text-amber-400 border border-amber-200 dark:border-amber-900/50 rounded-xl text-xs font-bold transition-colors min-h-[44px] flex items-center gap-1.5 shrink-0"
                            title="Revert back to In Transit (Admin only)"
                          >
                            {updatingStatusTarget === 'in_transit' ? (
                              <Loader2 className="w-3.5 h-3.5 animate-spin" />
                            ) : (
                              <RotateCcw className="w-3.5 h-3.5" />
                            )}
                            <span>{strings.couriers.revertToTransitButton}</span>
                          </button>
                        </>
                      ) : (
                        <div className="flex items-center gap-1.5 text-xs font-bold text-indigo-700 dark:text-indigo-300 bg-indigo-50 dark:bg-indigo-950/40 border border-indigo-200 dark:border-indigo-800/60 px-3 py-2.5 rounded-xl w-full">
                          <MapPin className="w-4 h-4 text-indigo-600 dark:text-indigo-400 shrink-0" />
                          <span>{strings.couriers.inYgnArrivedBadge}</span>
                        </div>
                      )}
                    </>
                  )}

                  {activeCourier.status === 'delivered' && (
                    <div className="flex items-center justify-between w-full gap-2 flex-wrap">
                      <div className="flex items-center gap-1.5 text-xs font-bold text-emerald-700 dark:text-emerald-400 bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-800/60 px-3 py-2.5 rounded-xl flex-1">
                        <CheckCircle2 className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0" />
                        <span>{strings.couriers.deliveredCompletedBadge}</span>
                      </div>
                      {isAdmin && (
                        <button
                          type="button"
                          onClick={() => handleUpdateStatus('in_ygn')}
                          disabled={Boolean(updatingStatusTarget)}
                          className="px-3.5 py-2.5 bg-indigo-50 hover:bg-indigo-100 dark:bg-indigo-950/40 dark:hover:bg-indigo-900/60 disabled:opacity-60 text-indigo-700 dark:text-indigo-300 border border-indigo-200 dark:border-indigo-900/50 rounded-xl text-xs font-bold transition-colors min-h-[44px] flex items-center gap-1.5"
                          title="Revert back to In YGN if marked delivered by mistake"
                        >
                          {updatingStatusTarget === 'in_ygn' ? (
                            <Loader2 className="w-3.5 h-3.5 animate-spin" />
                          ) : (
                            <RotateCcw className="w-3.5 h-3.5" />
                          )}
                          <span>{strings.couriers.revertToInYgnButton}</span>
                        </button>
                      )}
                    </div>
                  )}
                </div>

                {/* Scrollable Cargo Sections */}
                <div className="flex-1 overflow-y-auto space-y-4 pr-1">

                  {/* Section 1: Loaded Big Boxes */}
                  <div className="space-y-2">
                    <div className="flex items-center justify-between">
                      <h4 className="text-xs font-extrabold text-[#1F3A5F] flex items-center gap-1.5">
                        <Boxes className="w-4 h-4 text-[#D9822B]" />
                        <span>{strings.couriers.loadedBoxesSection} ({activeCourier.boxes.length})</span>
                      </h4>

                      {activeCourier.status === 'draft' && (
                        <button
                          onClick={handleOpenLoadBoxView}
                          className="text-xs font-bold text-[#2F6FB3] hover:underline flex items-center gap-1"
                        >
                          <Plus className="w-3.5 h-3.5" />
                          <span>{strings.couriers.loadRepackedBoxesTitle}</span>
                        </button>
                      )}
                    </div>

                    {activeCourier.boxes.length === 0 ? (
                      <div className="p-4 text-center bg-slate-50 dark:bg-slate-800/60 rounded-xl text-xs text-slate-400 dark:text-slate-500">
                        {strings.couriers.noBoxesLoaded}
                      </div>
                    ) : (
                      <div className="space-y-1.5">
                        {activeCourier.boxes.map((b) => {
                          const bPhotos: LightboxPhoto[] = [];
                          (b.items || []).forEach((bi) => {
                            (bi.item?.photo_urls || []).forEach((u, pi) => {
                              bPhotos.push({
                                url: u,
                                title: `${b.box_code} • ${bi.parcel?.customer?.name || 'Customer'}`,
                                subtitle: `${bi.item?.item_name || bi.item?.name_on_parcel || 'Package'} #${bi.item?.item_index || pi + 1}`,
                              });
                            });
                          });

                          return (
                            <div
                              key={b.id}
                              className="p-2.5 bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl flex items-center justify-between text-xs shadow-2xs gap-2"
                            >
                              <div className="flex items-center gap-2 min-w-0">
                                {bPhotos.length > 0 && (
                                  <img
                                    src={bPhotos[0].thumbnailUrl || bPhotos[0].url}
                                    alt="Box photo thumbnail"
                                    loading="lazy"
                                    onClick={() => handleOpenLightbox(bPhotos, 0)}
                                    className="w-10 h-10 object-cover rounded-lg border border-slate-200 dark:border-slate-700 cursor-pointer hover:opacity-90 shrink-0 shadow-2xs"
                                  />
                                )}
                                <div className="min-w-0">
                                  <div className="font-bold text-[#1E75BB] dark:text-[#2D8AD1]">
                                    <span>{b.box_code}</span>
                                  </div>
                                  <div className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5">
                                    {b.total_pieces || 0} pieces ({b.parcels_count || 0} packages) • {(b.total_weight_kg || 0).toFixed(2)} kg
                                  </div>
                                </div>
                              </div>

                              {activeCourier.status === 'draft' && (
                                <button
                                  onClick={() => handleUnloadBox(b.id)}
                                  disabled={Boolean(unloadingCargoId)}
                                  title={strings.couriers.removeCargo}
                                  className="p-1.5 text-red-500 hover:text-red-700 dark:text-red-400 dark:hover:text-red-300 hover:bg-red-50 dark:hover:bg-red-950/40 disabled:opacity-50 rounded-lg text-[11px] font-semibold flex items-center gap-1 shrink-0 transition-colors"
                                >
                                  {unloadingCargoId === b.id ? (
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
                    )}
                  </div>

                  {/* Section 2: Loaded Loose Parcels */}
                  <div className="space-y-2">
                    <div className="flex items-center justify-between">
                      <h4 className="text-xs font-extrabold text-[#1E75BB] dark:text-[#2D8AD1] flex items-center gap-1.5">
                        <PackageSearch className="w-4 h-4 text-[#1E75BB] dark:text-[#2D8AD1]" />
                        <span>{strings.couriers.loadedLooseSection} ({activeCourier.loose_items.length})</span>
                      </h4>

                      {activeCourier.status === 'draft' && (
                        <button
                          onClick={handleOpenLoadParcelView}
                          className="text-xs font-bold text-[#1E75BB] dark:text-[#2D8AD1] hover:underline flex items-center gap-1"
                        >
                          <Plus className="w-3.5 h-3.5" />
                          <span>{strings.couriers.loadLooseParcelsTitle}</span>
                        </button>
                      )}
                    </div>

                    {activeCourier.loose_items.length === 0 ? (
                      <div className="p-4 text-center bg-slate-50 dark:bg-slate-800/60 rounded-xl text-xs text-slate-400 dark:text-slate-500">
                        {strings.couriers.noLooseLoaded}
                      </div>
                    ) : (
                      <div className="space-y-1.5">
                        {activeCourier.loose_items.map((li) => {
                          const liPhotos = (li.item?.photo_urls || []).map((u, pi) => ({
                            url: u,
                            title: `${li.parcel.parcel_code} (${li.item.name_on_parcel})`,
                            subtitle: `Photo ${pi + 1}`,
                          }));

                          return (
                            <div
                              key={li.id}
                              className="p-2.5 bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl flex items-center justify-between text-xs shadow-2xs gap-2"
                            >
                              <div className="flex items-center gap-2 min-w-0">
                                {liPhotos.length > 0 && (
                                  <img
                                    src={liPhotos[0].url}
                                    alt="Loose item thumbnail"
                                    loading="lazy"
                                    onClick={() => handleOpenLightbox(liPhotos, 0)}
                                    className="w-10 h-10 object-cover rounded-lg border border-slate-200 dark:border-slate-700 cursor-pointer hover:opacity-90 shrink-0 shadow-2xs"
                                  />
                                )}
                                <div className="min-w-0">
                                  <div className="flex items-center gap-1.5 font-bold text-[#1E75BB] dark:text-[#2D8AD1] flex-wrap">
                                    <span>{li.parcel.parcel_code}</span>
                                    <span className="text-[11px] text-slate-600 dark:text-slate-300 font-medium">
                                      (Pkg #{li.item.item_index}: {li.item.item_name || li.item.name_on_parcel})
                                    </span>
                                  </div>
                                  <div className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5">
                                    {li.qty} pcs • {li.item?.weight_per_piece_kg || 0} kg/pc ({(li.weight_kg || 0).toFixed(2)} kg)
                                  </div>
                                </div>
                              </div>

                              {activeCourier.status === 'draft' && (
                                <button
                                  onClick={() => handleUnloadParcel(li.id)}
                                  disabled={Boolean(unloadingCargoId)}
                                  title={strings.couriers.removeCargo}
                                  className="p-1.5 text-red-500 hover:text-red-700 dark:text-red-400 dark:hover:text-red-300 hover:bg-red-50 dark:hover:bg-red-950/40 disabled:opacity-50 rounded-lg text-[11px] font-semibold flex items-center gap-1 shrink-0 transition-colors"
                                >
                                  {unloadingCargoId === li.id ? (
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
                    )}
                  </div>
                </div>
              </>
            ) : modalView === 'load_box' ? (
              /* View 2: Load Repack Box View */
              <>
                <div className="flex items-center justify-between pb-2 border-b border-slate-100 dark:border-slate-800 shrink-0">
                  <button
                    onClick={() => setModalView('details')}
                    className="flex items-center gap-1.5 text-xs font-bold text-[#1E75BB] dark:text-[#2D8AD1] hover:underline min-h-[36px]"
                  >
                    <ArrowLeft className="w-4 h-4" />
                    <span>{strings.couriers.backToCourier}</span>
                  </button>

                  <h3 className="font-extrabold text-sm text-[#1E75BB] dark:text-[#2D8AD1]">
                    Load Big Box
                  </h3>

                  <button
                    onClick={() => setSelectedCourierId(null)}
                    className="p-1 rounded-full text-slate-400 hover:text-slate-600 dark:hover:text-slate-200"
                  >
                    <X className="w-4 h-4" />
                  </button>
                </div>

                <p className="text-xs text-slate-500 dark:text-slate-400 shrink-0">
                  Pick an available big box to load onto truck {activeCourier.truck_no}:
                </p>

                <div className="relative shrink-0">
                  <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
                  <input
                    type="text"
                    value={boxPickerSearch}
                    onChange={(e) => setBoxPickerSearch(e.target.value)}
                    placeholder="Search box code, customer, or parcel..."
                    className="w-full pl-8 pr-8 py-2 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl text-xs text-slate-800 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-[#1E75BB]/30"
                  />
                  {boxPickerSearch && (
                    <button
                      type="button"
                      onClick={() => setBoxPickerSearch('')}
                      className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600"
                    >
                      <X className="w-3.5 h-3.5" />
                    </button>
                  )}
                </div>

                <div className="flex-1 overflow-y-auto space-y-2 pr-1">
                  {loadingBoxes ? (
                    <div className="p-8 text-center text-xs text-slate-400 dark:text-slate-500">Loading available boxes...</div>
                  ) : availableBoxes.length === 0 ? (
                    <div className="p-6 text-center bg-slate-50 dark:bg-slate-800/60 rounded-xl text-xs text-slate-400 dark:text-slate-500">
                      No unassigned big boxes available.
                    </div>
                  ) : (
                    availableBoxes.map((b) => (
                      <div
                        key={b.id}
                        className="p-3 border border-slate-200 dark:border-slate-700 rounded-xl bg-white dark:bg-slate-800 flex items-center justify-between hover:border-[#1E75BB] dark:hover:border-[#2D8AD1] transition-all"
                      >
                        <div>
                          <div className="font-black text-xs text-[#1E75BB] dark:text-[#2D8AD1]">{b.box_code}</div>
                          <div className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5">
                            {b.total_pieces || 0} pieces ({b.parcels_count || 0} packages) • {(b.total_weight_kg || 0).toFixed(2)} kg
                          </div>
                        </div>

                        <button
                          type="button"
                          onClick={() => handleLoadBox(b.id)}
                          disabled={Boolean(loadingCargoId)}
                          className="px-4 py-1.5 bg-[#1E75BB] hover:bg-[#165B94] disabled:opacity-60 text-white rounded-lg text-xs font-bold min-h-[36px] transition-colors flex items-center gap-1"
                        >
                          {loadingCargoId === b.id && <Loader2 className="w-3 h-3 animate-spin" />}
                          <span>Load</span>
                        </button>
                      </div>
                    ))
                  )}
                  {!loadingBoxes && boxPickerHasMore && (
                    <button
                      type="button"
                      disabled={boxPickerLoadingMore}
                      onClick={() =>
                        void fetchAvailableBoxes({
                          offset: boxPickerOffset,
                          append: true,
                          query: boxPickerSearch,
                        })
                      }
                      className="w-full py-2.5 bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-200 rounded-xl text-xs font-bold flex items-center justify-center gap-2 transition-colors"
                    >
                      {boxPickerLoadingMore && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                      <span>
                        Load more big boxes ({availableBoxes.length} of {boxPickerTotal})
                      </span>
                    </button>
                  )}
                </div>
              </>
            ) : (
              /* View 3: Load Loose Parcels View */
              <>
                <div className="flex items-center justify-between pb-2 border-b border-slate-100 dark:border-slate-800 shrink-0">
                  <button
                    onClick={() => setModalView('details')}
                    className="flex items-center gap-1.5 text-xs font-bold text-[#1E75BB] dark:text-[#2D8AD1] hover:underline min-h-[36px]"
                  >
                    <ArrowLeft className="w-4 h-4" />
                    <span>{strings.couriers.backToCourier}</span>
                  </button>

                  <h3 className="font-extrabold text-sm text-[#1E75BB] dark:text-[#2D8AD1]">
                    Load Parcel
                  </h3>

                  <button
                    onClick={() => setSelectedCourierId(null)}
                    className="p-1 rounded-full text-slate-400 hover:text-slate-600 dark:hover:text-slate-200"
                  >
                    <X className="w-4 h-4" />
                  </button>
                </div>

                <p className="text-xs text-slate-500 dark:text-slate-400 shrink-0">
                  Select available stored packages to load directly onto truck {activeCourier.truck_no}:
                </p>

                <div className="relative shrink-0">
                  <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
                  <input
                    type="text"
                    value={parcelPickerSearch}
                    onChange={(e) => setParcelPickerSearch(e.target.value)}
                    placeholder="Search parcel code, customer, or item..."
                    className="w-full pl-8 pr-8 py-2 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl text-xs text-slate-800 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-[#1E75BB]/30"
                  />
                  {parcelPickerSearch && (
                    <button
                      type="button"
                      onClick={() => setParcelPickerSearch('')}
                      className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600"
                    >
                      <X className="w-3.5 h-3.5" />
                    </button>
                  )}
                </div>

                <div className="flex-1 overflow-y-auto space-y-3 pr-1">
                  {loadingParcels ? (
                    <div className="p-8 text-center text-xs text-slate-400 dark:text-slate-500">Loading loose parcels...</div>
                  ) : availableParcels.length === 0 ? (
                    <div className="p-6 text-center bg-slate-50 dark:bg-slate-800/60 rounded-xl text-xs text-slate-400 dark:text-slate-500">
                      No loose stored parcels available.
                    </div>
                  ) : (
                    availableParcels.map((p) => {
                      const availableItems = p.items.filter((it) => it.stored_qty > 0);
                      if (availableItems.length === 0) return null;

                      return (
                        <div
                          key={p.id}
                          className="border border-slate-200 dark:border-slate-700 rounded-xl bg-white dark:bg-slate-800 p-3 space-y-2.5 shadow-2xs"
                        >
                          <div className="flex items-center justify-between border-b border-slate-100 dark:border-slate-700 pb-1.5">
                            <div className="flex items-center gap-2">
                              <span className="font-black text-xs text-[#1E75BB] dark:text-[#2D8AD1]">
                                {p.parcel_code}
                              </span>
                              <span className="font-bold text-xs text-slate-800 dark:text-slate-100">
                                {p.customer?.name}
                              </span>
                            </div>
                            <span className="text-[10px] text-slate-400 dark:text-slate-500">
                              {p.breakdown.stored_qty} pcs stored
                            </span>
                          </div>

                          <div className="space-y-2">
                            {availableItems.map((it) => {
                              const selectedQty = looseQtyMap[it.id] ?? String(it.stored_qty);
                              const isThisLoading = loadingCargoId === it.id;

                              return (
                                <div
                                  key={it.id}
                                  className="p-2.5 bg-slate-50 dark:bg-slate-700/50 rounded-lg flex items-center justify-between gap-2 text-xs"
                                >
                                  <div>
                                    <div className="font-bold text-slate-800 dark:text-slate-100 flex items-center gap-1.5">
                                      <span className="text-[10px] bg-slate-200 dark:bg-slate-600 text-slate-600 dark:text-slate-200 px-1 py-0.5 rounded font-mono">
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
                                          setLooseQtyMap((prev) => ({ ...prev, [it.id]: '' }));
                                          return;
                                        }
                                        const parsed = parseInt(raw, 10);
                                        if (!Number.isNaN(parsed)) {
                                          setLooseQtyMap((prev) => ({
                                            ...prev,
                                            [it.id]: String(Math.min(it.stored_qty, Math.max(0, parsed))),
                                          }));
                                        }
                                      }}
                                      onBlur={() => {
                                        const parsed = parseInt(looseQtyMap[it.id] ?? '', 10);
                                        const clamped = Number.isNaN(parsed) || parsed < 1 ? 1 : Math.min(it.stored_qty, parsed);
                                        setLooseQtyMap((prev) => ({ ...prev, [it.id]: String(clamped) }));
                                      }}
                                      className="w-16 px-2 py-1 border border-slate-300 dark:border-slate-600 rounded-lg text-xs font-bold text-slate-800 dark:text-slate-100 text-center bg-white dark:bg-slate-900"
                                    />

                                    <button
                                      type="button"
                                      onClick={() => handleLoadLooseParcel(p, it)}
                                      disabled={Boolean(loadingCargoId)}
                                      className="px-3.5 py-1.5 bg-[#1E75BB] hover:bg-[#165B94] disabled:opacity-60 text-white rounded-lg text-xs font-bold shadow-xs transition-all flex items-center gap-1 min-h-[34px]"
                                    >
                                      {isThisLoading && <Loader2 className="w-3 h-3 animate-spin" />}
                                      <span>Load</span>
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
                  {!loadingParcels && parcelPickerHasMore && (
                    <button
                      type="button"
                      disabled={parcelPickerLoadingMore}
                      onClick={() =>
                        void fetchAvailableParcels({
                          offset: parcelPickerOffset,
                          append: true,
                          query: parcelPickerSearch,
                        })
                      }
                      className="w-full py-2.5 bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-200 rounded-xl text-xs font-bold flex items-center justify-center gap-2 transition-colors"
                    >
                      {parcelPickerLoadingMore && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                      <span>
                        Load more stored parcels ({availableParcels.length} of {parcelPickerTotal})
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

      {/* Dispatch Date Chooser Modal (All Roles) */}
      {dispatchTargetCourier && (
        <div
          className="fixed inset-0 z-[60] overflow-y-auto flex items-center justify-center bg-black/60 backdrop-blur-xs p-4 animate-in fade-in"
          onClick={() => {
            if (!isDispatching) setDispatchTargetCourier(null);
          }}
        >
          <form
            onSubmit={handleConfirmDispatch}
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-sm bg-white dark:bg-slate-900 rounded-2xl shadow-2xl border border-slate-200 dark:border-slate-800 overflow-hidden p-5 space-y-4 animate-in zoom-in-95"
          >
            <div className="flex items-center justify-between pb-2 border-b border-slate-100 dark:border-slate-800">
              <div className="flex items-center gap-2 min-w-0">
                <Send className="w-4 h-4 text-[#1E75BB] dark:text-[#2D8AD1] shrink-0" />
                <h3 className="font-extrabold text-sm text-slate-900 dark:text-white truncate">
                  {strings.couriers.dispatchButton}
                </h3>
                <span className="px-2 py-0.5 bg-blue-50 dark:bg-blue-950/50 text-[#1E75BB] dark:text-[#2D8AD1] border border-blue-200 dark:border-blue-900/50 rounded-md text-[10px] font-black shrink-0">
                  {dispatchTargetCourier.courier_code}
                </span>
              </div>
              <button
                type="button"
                disabled={isDispatching}
                onClick={() => setDispatchTargetCourier(null)}
                className="p-1 rounded-full text-slate-400 hover:text-slate-600 dark:hover:text-slate-200"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="p-3 bg-slate-50 dark:bg-slate-800/70 rounded-xl border border-slate-200 dark:border-slate-700 text-xs space-y-1">
              <div className="font-bold text-slate-900 dark:text-white flex items-center gap-1.5">
                <Truck className="w-3.5 h-3.5 text-[#1E75BB] dark:text-[#2D8AD1]" />
                <span>{dispatchTargetCourier.truck_no}</span>
              </div>
              <div className="text-[11px] text-slate-500 dark:text-slate-400">
                {dispatchTargetCourier.total_boxes_count || 0} boxes •{' '}
                {dispatchTargetCourier.total_pieces_count || 0} pieces (
                {(dispatchTargetCourier.total_weight_kg || 0).toFixed(2)} kg)
              </div>
            </div>

            <div className="space-y-1.5 text-xs">
              <label className="flex items-center gap-1.5 text-slate-700 dark:text-slate-300 font-bold">
                <Calendar className="w-3.5 h-3.5 text-[#1E75BB] dark:text-[#2D8AD1]" />
                <span>{strings.couriers.selectDispatchDateLabel}</span>
              </label>
              <div className="relative w-full overflow-hidden rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 focus-within:border-[#1E75BB] focus-within:ring-2 focus-within:ring-[#1E75BB]/20 transition-all">
                <div className="w-full px-3.5 py-2.5 min-h-[44px] flex items-center justify-between gap-2 text-sm font-bold text-slate-900 dark:text-slate-100 pointer-events-none select-none">
                  <span className="truncate">
                    {selectedDispatchDate ? formatDisplayDate(selectedDispatchDate) : 'Select dispatch date'}
                  </span>
                  <Calendar className="w-4 h-4 text-[#1E75BB] dark:text-[#2D8AD1] shrink-0" />
                </div>
                <input
                  type="date"
                  value={selectedDispatchDate}
                  onChange={(e) => setSelectedDispatchDate(e.target.value)}
                  required
                  aria-label={strings.couriers.selectDispatchDateLabel}
                  className="absolute inset-0 w-full h-full opacity-0 cursor-pointer z-10"
                />
              </div>
            </div>

            <div className="flex items-center justify-end gap-2 pt-2 border-t border-slate-100 dark:border-slate-800">
              <button
                type="button"
                disabled={isDispatching}
                onClick={() => setDispatchTargetCourier(null)}
                className="px-3.5 py-2 border border-slate-300 dark:border-slate-700 rounded-xl text-xs font-bold text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800 min-h-[44px]"
              >
                {strings.common.cancel}
              </button>
              <button
                type="submit"
                disabled={isDispatching || !selectedDispatchDate}
                className="px-4 py-2 bg-[#1E75BB] hover:bg-[#165B94] disabled:opacity-50 text-white rounded-xl text-xs font-bold shadow-sm transition-all min-h-[44px] flex items-center gap-1.5"
              >
                {isDispatching ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <Send className="w-3.5 h-3.5" />
                )}
                <span>{strings.couriers.confirmDispatchButton}</span>
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Photo Lightbox */}
      {isLightboxOpen && (
        <PhotoLightbox
          photos={lightboxPhotos}
          initialIndex={lightboxIndex}
          onClose={() => setIsLightboxOpen(false)}
          onDeletePhoto={
            isCourierPhotoEditable
              ? async (photoId) => {
                  await handleDeleteCourierPhoto(photoId);
                  setIsLightboxOpen(false);
                }
              : undefined
          }
        />
      )}
    </div>
  );
};
