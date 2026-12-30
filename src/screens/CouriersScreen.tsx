import { logDevError } from '../utils/logger';
import { linkPhotos } from '../utils/linkPhotos';
import { PhotoInput, type PhotoInputHandle } from '../components/PhotoInput';
import {
  AlertCircle,
  ArrowLeft,
  Boxes,
  Camera,
  Check,
  CheckCircle2,
  ImageOff,
  Loader2,
  ChevronRight,
  ChevronUp,
  FileText,
  Lock,
  MapPin,
  Pencil,
  Plus,
  RotateCcw,
  Search,
  Send,
  Trash2,
  Truck,
  X,
} from 'lucide-react';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { LightboxPhoto, PhotoLightbox } from '../components/PhotoLightbox';
import { DateNavigator } from '../components/DateNavigator';
import { CheckButton, PackagePickRows, availablePackages, usePackPicker } from '../components/PickList';
import { StatusTag, STATUS_STYLE, getCourierStatus, checkpointName } from '../components/StatusTag';
import { fieldBorder, fieldInput, fieldLabel, RequiredMark } from '../components/PackageCard';
import { useAuth } from '../context/AuthContext';
import { useDialog } from '../context/DialogContext';
import { useDateFilter } from '../context/DateFilterContext';
import { BoxWithDetails, CourierTabCounts, CourierWithDetails, PaginatedCouriersResult, ParcelWithDetails, useRepository } from '../data';
import { strings } from '../strings';
import { CourierStatus, CourierCheckpoint, COURIER_CHECKPOINTS } from '../types';
import { formatDisplayDate } from '../utils/date';
import { formatKg, formatPkgs, formatPkgsAndItems, formatShortDate, packageLabel } from '../utils/format';
import { compressPhoto } from '../utils/imageCompression';
import { dataQueryCache, getCouriersPageCacheKey } from '../utils/inMemoryCache';

const C = strings.couriers;
const PAGE_SIZE = 15;
const MAX_TRUCK_PHOTOS = 10;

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
  const { selectedDate, setSelectedDate, todayIso } = useDateFilter();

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
  const [savingCheckpoint, setSavingCheckpoint] = useState(false);
  const [borderMenuOpen, setBorderMenuOpen] = useState(false);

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
  const [loadingCargoId, setLoadingCargoId] = useState<string | null>(null);
  const [unloadingCargoId, setUnloadingCargoId] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const flash = (msg: string) => {
    setToast(msg);
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    toastTimerRef.current = setTimeout(() => setToast(null), 2500);
  };
  // Ticked items in the load pickers (kept while searching)
  const [selectedBoxIds, setSelectedBoxIds] = useState<Record<string, BoxWithDetails>>({});
  const loosePicker = usePackPicker();
  const [loadProgress, setLoadProgress] = useState<{ done: number; total: number } | null>(null);

  // Courier / Truck Photos upload (ONLY editable while truck is in Loading / draft status)
  const [isUploadingPhoto, setIsUploadingPhoto] = useState(false);
  const courierFileInputRef = useRef<PhotoInputHandle>(null);
  const isCourierPhotoEditable = Boolean(activeCourier && activeCourier.status === 'draft');

  const handleUploadCourierPhoto = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = e.target.files;
    if (!files || files.length === 0 || !activeCourier) return;
    if (activeCourier.status !== 'draft') {
      await showAlert(C.photosLocked, {
        title: C.photosLockedTitle,
        tone: 'warning',
      });
      if (courierFileInputRef.current) courierFileInputRef.current.value = '';
      return;
    }
    const room = MAX_TRUCK_PHOTOS - (activeCourier.photos || []).length;
    if (room <= 0) {
      await showAlert(C.truckPhotoLimit(MAX_TRUCK_PHOTOS), { title: C.truckPhotos, tone: 'warning' });
      if (courierFileInputRef.current) courierFileInputRef.current.value = '';
      return;
    }
    try {
      setIsUploadingPhoto(true);
      const blobs: Blob[] = [];
      for (let i = 0; i < Math.min(files.length, room); i++) {
        const compressed = await compressPhoto(files[i]);
        blobs.push(compressed);
      }
      const updated = await repository.addCourierPhotos(activeCourier.id, blobs);
      setActiveCourier(updated);
      if (files.length > room) {
        void showAlert(C.truckPhotoLimit(MAX_TRUCK_PHOTOS), { title: C.truckPhotos, tone: 'warning' });
      }
      setCouriers((prev) => prev.map((row) => (row.id === updated.id ? updated : row)));
      dataQueryCache.patchEntries<PaginatedCouriersResult>('couriers', (cached) =>
        cached && Array.isArray(cached.items)
          ? { ...cached, items: cached.items.map((row) => (row.id === updated.id ? updated : row)) }
          : cached
      );
    } catch (err: unknown) {
      logDevError('Failed to upload truck photo:', err);
      const msg = err instanceof Error ? err.message : C.failedGeneric;
      await showAlert(msg, { title: C.failedTitle, tone: 'danger' });
    } finally {
      setIsUploadingPhoto(false);
      if (courierFileInputRef.current) courierFileInputRef.current.value = '';
    }
  };

  const handleDeleteCourierPhoto = async (photoId: string) => {
    if (!activeCourier) return;
    if (activeCourier.status !== 'draft') {
      await showAlert(C.photosLocked, {
        title: C.photosLockedTitle,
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
      const msg = err instanceof Error ? err.message : C.failedGeneric;
      await showAlert(msg, { title: C.failedTitle, tone: 'danger' });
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
      setCreateError(C.truckRequired);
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
      await showAlert(C.truckRequired, { title: C.truckNo, tone: 'warning' });
      return;
    }
    setIsSavingTruckNo(true);
    try {
      const userId = user?.id || crypto.randomUUID();
      await repository.updateCourierTruckNo(activeCourier.id, trimmed, userId);
      setActiveCourier((prev) => (prev ? { ...prev, truck_no: trimmed } : prev));
      setCouriers((prev) => prev.map((c) => (c.id === activeCourier.id ? { ...c, truck_no: trimmed } : c)));
      setIsEditingTruckNo(false);
      flash(C.toastTruckSaved);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : C.failedGeneric;
      await showAlert(msg, { title: C.failedTitle, tone: 'danger' });
    } finally {
      setIsSavingTruckNo(false);
    }
  };

  // Delete Courier Run Handler (Allowed ONLY when in draft / loading stage)
  const handleDeleteCourierRun = async () => {
    if (!activeCourier) return;
    if (activeCourier.status !== 'draft') {
      await showAlert(C.cannotDelete, {
        title: C.cannotDeleteTitle,
        tone: 'warning',
      });
      return;
    }
    const confirmed = await showConfirm(C.deleteMsg, { title: C.deleteTitle, tone: 'danger', confirmText: C.deleteTruck });
    if (!confirmed) {
      return;
    }
    try {
      const userId = user?.id || crypto.randomUUID();
      const deletedTruckNo = activeCourier.truck_no;
      await repository.deleteCourier(activeCourier.id, userId);
      setSelectedCourierId(null);
      await loadCouriers();
      flash(C.toastDeleted(deletedTruckNo));
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : C.failedGeneric;
      await showAlert(msg, { title: C.failedTitle, tone: 'danger' });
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
    setSelectedBoxIds({});
    setModalView('load_box');
  };

  // Load every ticked box, one after another
  const handleLoadSelectedBoxes = async () => {
    const list = Object.values(selectedBoxIds);
    if (!activeCourier || loadProgress || list.length === 0) return;
    const userId = user?.id || crypto.randomUUID();
    let done = 0;
    setLoadProgress({ done, total: list.length });
    try {
      for (const b of list) {
        setLoadingCargoId(b.id);
        await repository.addBoxToCourier(activeCourier.id, b.id, userId);
        done += 1;
        setLoadProgress({ done, total: list.length });
        setSelectedBoxIds((prev) => {
          const next = { ...prev };
          delete next[b.id];
          return next;
        });
      }
      await loadCourierDetails(activeCourier.id);
      setModalView('details');
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : C.failedGeneric;
      await loadCourierDetails(activeCourier.id);
      void fetchAvailableBoxes({ offset: 0, append: false, query: boxPickerSearch });
      await showAlert(done > 0 ? `${C.loadedSome(done, list.length)} ${msg}` : msg, { title: C.failedTitle, tone: 'danger' });
    } finally {
      setLoadingCargoId(null);
      setLoadProgress(null);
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
      const msg = err instanceof Error ? err.message : C.failedGeneric;
      await showAlert(msg, { title: C.failedTitle, tone: 'danger' });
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
    loosePicker.clear();
    setModalView('load_parcel');
  };

  // Load every ticked package, one after another
  const handleLoadSelectedLoose = async () => {
    const list = loosePicker.list;
    if (!activeCourier || loadProgress || list.length === 0) return;
    const bad = loosePicker.firstInvalid;
    if (bad) {
      await showAlert(C.invalidQty(loosePicker.maxFor(bad)), { title: C.invalidQtyTitle, tone: 'warning' });
      return;
    }
    const userId = user?.id || crypto.randomUUID();
    let done = 0;
    setLoadProgress({ done, total: list.length });
    try {
      for (const sel of list) {
        setLoadingCargoId(sel.item.id);
        await repository.addLooseParcelItemPiecesToCourier(activeCourier.id, sel.parcel.id, sel.item.id, loosePicker.qtyFor(sel), userId, sel.contentId);
        done += 1;
        setLoadProgress({ done, total: list.length });
        loosePicker.remove(sel.key);
      }
      await loadCourierDetails(activeCourier.id);
      setModalView('details');
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : C.failedGeneric;
      await loadCourierDetails(activeCourier.id);
      void fetchAvailableParcels({ offset: 0, append: false, query: parcelPickerSearch });
      await showAlert(done > 0 ? `${C.loadedSome(done, list.length)} ${msg}` : msg, { title: C.failedTitle, tone: 'danger' });
    } finally {
      setLoadingCargoId(null);
      setLoadProgress(null);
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
      const msg = err instanceof Error ? err.message : C.failedGeneric;
      await showAlert(msg, { title: C.failedTitle, tone: 'danger' });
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
      flash(C.toastDispatched(targetTruckNo));
      void loadCouriers();
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : C.failedGeneric;
      await showAlert(msg, { title: C.failedTitle, tone: 'danger' });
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
      await showAlert(msg, { title: C.adminRequiredTitle, tone: 'warning' });
      return;
    }

    const confirmFor: Partial<Record<string, [string, string, 'info' | 'warning', string]>> = {
      'in_transit>in_ygn': [C.confirmInYgnTitle, C.confirmInYgnMsg(activeCourier.truck_no), 'info', C.markInYgn],
      'in_ygn>delivered': [C.confirmDeliveredTitle, C.confirmDeliveredMsg(activeCourier.total_pieces_count || 0), 'info', C.markDelivered],
      'delivered>in_ygn': [C.confirmBackTitle, C.confirmBackToYgn, 'warning', C.backToInYgn],
      'in_ygn>in_transit': [C.confirmBackTitle, C.confirmBackToTransit, 'warning', C.backToTransit],
      'delivered>in_transit': [C.confirmBackTitle, C.confirmBackToTransit, 'warning', C.backToTransit],
      'in_transit>draft': [C.confirmBackTitle, C.confirmBackToLoading, 'warning', C.backToLoading],
    };
    const ask = confirmFor[`${fromStatus}>${toStatus}`];
    if (ask) {
      const confirmed = await showConfirm(ask[1], { title: ask[0], tone: ask[2], confirmText: ask[3] });
      if (!confirmed) return;
    }

    const userId = user?.id || crypto.randomUUID();
    setUpdatingStatusTarget(toStatus);
    try {
      const updated = await repository.updateCourierStatus(activeCourier.id, toStatus, userId);
      setActiveCourier(updated);
      setCouriers((prev) => prev.map((c) => (c.id === updated.id ? updated : c)));
      flash(C.toastStatus(getCourierStatus(toStatus).label));
      void loadCouriers();
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : C.failedGeneric;
      await showAlert(msg, { title: C.failedTitle, tone: 'danger' });
    } finally {
      setUpdatingStatusTarget(null);
    }
  };

  /** In-transit truck reached a border town (staff and admin). */
  const handleSetCheckpoint = async (cp: CourierCheckpoint | null) => {
    if (!activeCourier || savingCheckpoint) return;
    setSavingCheckpoint(true);
    try {
      const updated = await repository.setCourierCheckpoint(activeCourier.id, cp, user?.id || crypto.randomUUID());
      setActiveCourier(updated);
      setCouriers((prev) => prev.map((c) => (c.id === updated.id ? updated : c)));
      if (cp) flash(C.toastReached(checkpointName(cp)));
    } catch (err: unknown) {
      await showAlert(err instanceof Error ? err.message : C.failedGeneric, { title: C.failedTitle, tone: 'danger' });
    } finally {
      setSavingCheckpoint(false);
    }
  };

  // ---------------------------------------------------------------------------
  // Render helpers
  // ---------------------------------------------------------------------------

  const isAllDates = selectedDate === 'all';
  const status = activeCourier ? getCourierStatus(activeCourier.status, activeCourier.checkpoint) : null;
  const isDraft = activeCourier?.status === 'draft';
  const photoCount = (activeCourier?.photos || []).length;

  // Every photo of the open truck: truck photos (deletable while loading), then box and loose cargo photos.
  const activePhotos: LightboxPhoto[] = useMemo(() => {
    if (!activeCourier) return [];
    const truck = activeCourier.truck_no || activeCourier.courier_code;
    return [
      ...(activeCourier.photos || []).map((cp, i) => ({
        id: isCourierPhotoEditable ? cp.id : undefined,
        url: cp.url,
        title: truck,
        subtitle: `${C.truckPhotos} · ${i + 1}`,
      })),
      ...(activeCourier.boxes || []).flatMap((b) =>
        (b.photos || []).map((bp, i) => ({ id: undefined, url: bp.url, title: b.box_code, subtitle: `${truck} · ${i + 1}` }))
      ),
      ...(activeCourier.loose_items || []).flatMap((li) => {
        const { photos } = linkPhotos(li.item, li.content?.id);
        return photos.map((ph) => ({
          id: undefined,
          url: ph.url,
          title: li.parcel?.customer?.name || li.parcel?.parcel_code || truck,
          subtitle: `${li.parcel?.parcel_code} · ${packageLabel(li.item)}`,
        }));
      }),
    ];
  }, [activeCourier, isCourierPhotoEditable]);

  const closeSheet = () => {
    setSelectedCourierId(null);
    setIsEditingTruckNo(false);
  };

  // Esc: closes the top-most layer
  useEffect(() => {
    if (isLightboxOpen) return;
    const onKey = (e: KeyboardEvent) => {
      // a confirm/alert (native <dialog>) on top handles its own Esc
      if (e.key !== 'Escape' || document.querySelector('dialog[open]')) return;
      if (dispatchTargetCourier) return !isDispatching && setDispatchTargetCourier(null);
      if (isCreateModalOpen) return !isCreating && setIsCreateModalOpen(false);
      if (!selectedCourierId) return;
      if (isEditingTruckNo) return setIsEditingTruckNo(false);
      if (modalView !== 'details') return setModalView('details');
      closeSheet();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  });

  // Infinite scroll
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

  const statusTabs: { id: 'all' | CourierStatus; label: string }[] = [
    { id: 'all', label: C.tabAll },
    { id: 'draft', label: C.tabLoading },
    { id: 'in_transit', label: C.tabInTransit },
    { id: 'in_ygn', label: C.tabInYgn },
    { id: 'delivered', label: C.tabDelivered },
  ];

  const searchBox = (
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
  );

  const iconBtn =
    'w-9 h-9 shrink-0 rounded-md flex items-center justify-center text-slate-400 hover:text-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 dark:hover:text-white transition-colors';
  const ghostBtn =
    'h-10 px-3 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 hover:bg-slate-50 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-200 text-[13px] font-semibold flex items-center gap-1.5 transition-colors disabled:opacity-60';
  const primaryBtn =
    'ml-auto h-10 px-4 whitespace-nowrap rounded-lg bg-[#1E75BB] hover:bg-[#165B94] active:bg-[#124673] disabled:opacity-60 text-white text-[13px] font-semibold flex items-center gap-1.5 transition-colors';
  const sheetFooter =
    'shrink-0 flex items-center gap-2 px-3 md:px-4 py-2.5 bg-white dark:bg-slate-900 border-t border-slate-200 dark:border-slate-800 pb-[max(0.625rem,env(safe-area-inset-bottom))]';

  /** Footer buttons for the truck sheet, by status and role (same rules as before). */
  const renderActions = () => {
    if (!activeCourier) return null;
    const busy = Boolean(updatingStatusTarget);
    const spin = (s: CourierStatus, Icon: React.ElementType) =>
      updatingStatusTarget === s ? <Loader2 className="w-4 h-4 animate-spin" /> : <Icon className="w-4 h-4" />;
    switch (activeCourier.status) {
      case 'draft':
        return (
          <div className={sheetFooter}>
            <button
              type="button"
              onClick={handleDeleteCourierRun}
              className="h-10 px-3 rounded-lg text-[13px] font-semibold text-red-600 bg-red-50 hover:bg-red-100 dark:bg-red-950/30 dark:hover:bg-red-950/60 dark:text-red-400 flex items-center gap-1.5 transition-colors"
            >
              <Trash2 className="w-4 h-4" />
              {C.deleteTruck}
            </button>
            <button type="button" onClick={() => handleOpenDispatchModal(activeCourier)} className={primaryBtn}>
              <Send className="w-4 h-4" />
              {C.dispatch}
            </button>
          </div>
        );
      case 'in_transit': {
        const cp = activeCourier.checkpoint || null;
        return (
          <div className={sheetFooter}>
            {/* Back: from a border town to In Transit, else to Loading */}
            {cp ? (
              <button type="button" onClick={() => handleSetCheckpoint(null)} disabled={busy || savingCheckpoint} aria-label={C.backToTransit} className={ghostBtn}>
                {savingCheckpoint ? <Loader2 className="w-4 h-4 animate-spin" /> : <RotateCcw className="w-4 h-4" />}
                <span className="max-sm:sr-only">{C.backToTransit}</span>
              </button>
            ) : (
              <button type="button" onClick={() => handleUpdateStatus('draft')} disabled={busy} aria-label={C.backToLoading} className={ghostBtn}>
                {spin('draft', RotateCcw)}
                <span className="max-sm:sr-only">{C.backToLoading}</span>
              </button>
            )}
            {cp ? (
              isAdmin && (
                <button type="button" onClick={() => handleUpdateStatus('in_ygn')} disabled={busy} className={primaryBtn}>
                  {spin('in_ygn', MapPin)}
                  {C.markInYgn}
                </button>
              )
            ) : (
              // Next step: one of three border towns (any order); Mark In YGN comes after
              <div className="relative ml-auto">
                <button
                  type="button"
                  onClick={() => setBorderMenuOpen((o) => !o)}
                  disabled={busy || savingCheckpoint}
                  aria-haspopup="menu"
                  aria-expanded={borderMenuOpen}
                  className={primaryBtn}
                >
                  {savingCheckpoint ? <Loader2 className="w-4 h-4 animate-spin" /> : <MapPin className="w-4 h-4" />}
                  {C.markIn}
                  <ChevronUp className={`w-4 h-4 transition-transform ${borderMenuOpen ? '' : 'rotate-180'}`} aria-hidden />
                </button>
                {borderMenuOpen && (
                  <>
                    <div className="fixed inset-0 z-10" onClick={() => setBorderMenuOpen(false)} aria-hidden />
                    <div role="menu" className="absolute right-0 bottom-full mb-2 z-20 min-w-[180px] py-1 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 shadow-lg">
                      {COURIER_CHECKPOINTS.map((place) => (
                        <button key={place} type="button" role="menuitem" onClick={() => { setBorderMenuOpen(false); void handleSetCheckpoint(place); }}
                          className="w-full h-11 px-3 text-left text-sm font-medium text-slate-800 dark:text-slate-100 hover:bg-slate-50 dark:hover:bg-slate-800">
                          {checkpointName(place)}
                        </button>
                      ))}
                    </div>
                  </>
                )}
              </div>
            )}
          </div>
        );
      }
      case 'in_ygn':
        return isAdmin ? (
          <div className={sheetFooter}>
            <button type="button" onClick={() => handleUpdateStatus('in_transit')} disabled={busy} aria-label={C.backToTransit} className={ghostBtn}>
              {spin('in_transit', RotateCcw)}
              <span className="max-sm:sr-only">{C.backToTransit}</span>
            </button>
            <button type="button" onClick={() => handleUpdateStatus('delivered')} disabled={busy} className={primaryBtn}>
              {spin('delivered', CheckCircle2)}
              {C.markDelivered}
            </button>
          </div>
        ) : null;
      case 'delivered':
        return isAdmin ? (
          <div className={sheetFooter}>
            <button type="button" onClick={() => handleUpdateStatus('in_ygn')} disabled={busy} className={ghostBtn}>
              {spin('in_ygn', RotateCcw)}
              {C.backToInYgn}
            </button>
          </div>
        ) : null;
      default:
        return null;
    }
  };

  const pickerHeader = (title: string, value: string, setValue: (v: string) => void, placeholder: string) => (
    <div className="shrink-0 bg-white dark:bg-slate-900 border-b border-slate-200 dark:border-slate-800">
      <div className="md:hidden mx-auto mt-1.5 h-1 w-8 rounded-full bg-slate-300 dark:bg-slate-700" aria-hidden />
      <div className="flex items-center gap-1 px-1.5 h-12">
        <button type="button" onClick={() => setModalView('details')} aria-label={C.back} className={`${iconBtn} text-slate-500`}>
          <ArrowLeft className="w-5 h-5" />
        </button>
        <h2 id="courier-sheet-title" className="flex-1 min-w-0 truncate text-[15px] font-semibold text-slate-900 dark:text-white">
          {title}
        </h2>
        <button type="button" onClick={closeSheet} aria-label={C.close} className={iconBtn}>
          <X className="w-5 h-5" />
        </button>
      </div>
      <div className="relative px-3 md:px-4 pb-3">
        <Search className="w-4 h-4 text-slate-400 absolute left-6 md:left-7 top-5 -translate-y-1/2 pointer-events-none" />
        <input
          type="search"
          value={value}
          onChange={(e) => setValue(e.target.value)}
          placeholder={placeholder}
          aria-label={placeholder}
          autoFocus
          className="w-full h-10 pl-9 pr-9 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-lg text-base md:text-[13px] text-slate-900 dark:text-slate-100 placeholder:text-slate-400 focus:outline-none focus:border-[#1E75BB] focus:ring-2 focus:ring-[#1E75BB]/20 [&::-webkit-search-cancel-button]:hidden"
        />
        {value && (
          <button
            type="button"
            onClick={() => setValue('')}
            aria-label={C.clearSearch}
            className="absolute right-4 md:right-5 top-5 -translate-y-1/2 w-8 h-8 flex items-center justify-center text-slate-400 hover:text-slate-700 dark:hover:text-slate-200"
          >
            <X className="w-4 h-4" />
          </button>
        )}
      </div>
    </div>
  );

  const pickerFooter = (opts: { count: number; detail: string; hint: string; onClear: () => void; onLoad: () => void }) => (
    <div className={`${sheetFooter} gap-3`}>
      <div className="min-w-0 flex-1 text-[13px] tabular-nums">
        {opts.count === 0 ? (
          <span className="text-slate-500 dark:text-slate-400">{opts.hint}</span>
        ) : (
          <>
            <div className="font-semibold text-slate-900 dark:text-white">{opts.detail}</div>
            <button
              type="button"
              onClick={opts.onClear}
              disabled={Boolean(loadProgress)}
              className="text-xs font-medium text-[#1E75BB] dark:text-[#5AA7E6] hover:underline disabled:opacity-50"
            >
              {C.clearSelection}
            </button>
          </>
        )}
      </div>
      <button
        type="button"
        onClick={opts.onLoad}
        disabled={opts.count === 0 || Boolean(loadProgress)}
        className="shrink-0 h-10 px-4 rounded-lg bg-[#1E75BB] hover:bg-[#165B94] active:bg-[#124673] disabled:bg-slate-300 dark:disabled:bg-slate-700 text-white text-[13px] font-semibold flex items-center gap-1.5 transition-colors"
      >
        {loadProgress ? <Loader2 className="w-4 h-4 animate-spin" /> : <Truck className="w-4 h-4" />}
        {loadProgress ? C.loading(loadProgress.done, loadProgress.total) : C.loadN}
      </button>
    </div>
  );

  const selectedBoxList = Object.values(selectedBoxIds);
  const selectedLooseList = loosePicker.list;

  return (
    <div className="font-ui px-3 sm:px-5 lg:px-8 pt-3 lg:pt-6 pb-4 max-w-7xl mx-auto w-full">
      {/* Page header */}
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <h1 className="text-xl font-semibold tracking-tight text-slate-900 dark:text-white flex items-center gap-2">
            {strings.couriers.title}
            {isSyncing && <Loader2 className="w-4 h-4 animate-spin text-slate-400" aria-label={strings.ui.syncing} />}
          </h1>
          <p className="text-[13px] text-slate-500 dark:text-slate-400 mt-0.5 tabular-nums">
            {loading ? '\u00A0' : C.countLabel(totalCount)}
          </p>
        </div>
        <button
          type="button"
          onClick={() => {
            setCreateError(null);
            setNewTruckNo('');
            setIsCreateModalOpen(true);
          }}
          className="h-9 px-3.5 shrink-0 bg-[#1E75BB] hover:bg-[#165B94] active:bg-[#124673] text-white rounded-lg text-[13px] font-semibold flex items-center gap-1.5 transition-colors"
        >
          <Plus className="w-4 h-4" />
          {C.newLong}
        </button>
      </div>

      {/* Phone: date bar pinned; search scrolls away */}
      <div className="md:hidden sticky top-0 z-20 -mx-3 sm:-mx-5 px-1.5 sm:px-3 mt-3 bg-[#FAF9F6]/95 dark:bg-slate-950/95 backdrop-blur-sm border-b border-slate-200/70 dark:border-slate-800">
        <DateNavigator />
      </div>
      <div className="md:hidden mt-3">{searchBox}</div>

      {/* Desktop: search + date, then status tabs */}
      <div className="hidden md:block mt-5">
        <div className="flex items-center justify-between gap-4">
          {searchBox}
          <DateNavigator />
        </div>
        <div role="tablist" aria-label={strings.ui.filterByStatus} className="flex gap-6 mt-3 border-b border-slate-200 dark:border-slate-800">
          {statusTabs.map((tab) => {
            const active = statusFilter === tab.id;
            const count = tabCounts[tab.id as keyof CourierTabCounts] ?? 0;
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

      {/* Truck cards */}
      <div className="mt-2.5 md:mt-3">
        {loading ? (
          <CourierCardSkeleton />
        ) : couriers.length === 0 ? (
          <div className="px-6 py-16 text-center bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-[10px]">
            <Truck className="w-10 h-10 text-slate-300 dark:text-slate-600 mx-auto" />
            <p className="mt-3 text-sm text-slate-600 dark:text-slate-300">
              {debouncedSearch
                ? C.emptySearch(debouncedSearch)
                : statusFilter !== 'all'
                ? C.emptyStatus
                : isAllDates
                ? C.emptyAllDates
                : C.emptyForDay(formatDisplayDate(selectedDate))}
            </p>
            <div className="mt-4 flex items-center justify-center gap-2">
              {debouncedSearch ? (
                <button type="button" onClick={() => setSearchQuery('')} className="h-10 px-4 rounded-lg text-sm font-semibold text-[#1E75BB] hover:bg-blue-50 dark:hover:bg-slate-800">
                  {C.clearSearch}
                </button>
              ) : (
                !isAllDates && (
                  <button type="button" onClick={() => setSelectedDate('all')} className="h-10 px-4 rounded-lg text-sm font-semibold text-[#1E75BB] hover:bg-blue-50 dark:hover:bg-slate-800">
                    {C.showAllDates}
                  </button>
                )
              )}
            </div>
          </div>
        ) : (
          <ul className="grid grid-cols-1 gap-2 md:grid-cols-2 xl:grid-cols-3">
            {couriers.map((c) => (
              <li key={c.id} className="min-w-0">
                <CourierCard courier={c} showDate={isAllDates || !!debouncedSearch} onOpen={() => handleOpenCourier(c)} />
              </li>
            ))}
          </ul>
        )}
      </div>

      {!loading && couriers.length > 0 && (
        <div className="py-5 text-center text-sm text-slate-500 dark:text-slate-400">
          {hasMore ? (
            <>
              <div ref={sentinelRef} />
              {loadingMore ? (
                <span className="inline-flex items-center gap-2">
                  <Loader2 className="w-4 h-4 animate-spin" />
                  {C.loadingMore}
                </span>
              ) : (
                <button type="button" onClick={handleLoadMore} className="h-10 px-4 rounded-lg font-semibold text-[#1E75BB] hover:bg-blue-50 dark:hover:bg-slate-800">
                  {C.loadMore} ({couriers.length} / {totalCount})
                </button>
              )}
            </>
          ) : (
            totalCount > PAGE_SIZE && C.allShown(totalCount)
          )}
        </div>
      )}

      {/* ---------- New truck ---------- */}
      {isCreateModalOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 font-ui">
          <div className="absolute inset-0 bg-slate-950/50 dark:bg-black/80 backdrop-blur-[2px] motion-safe:animate-fade-in" onClick={() => !isCreating && setIsCreateModalOpen(false)} aria-hidden />
          <form
            role="dialog"
            aria-modal="true"
            aria-labelledby="new-truck-title"
            onSubmit={(e) => {
              e.preventDefault();
              void handleCreateCourier();
            }}
            className="relative z-10 w-full max-w-sm bg-white dark:bg-slate-900 rounded-xl shadow-2xl dark:ring-1 dark:ring-white/10 overflow-hidden motion-safe:animate-sheet-up"
          >
            <div className="flex items-center justify-between h-12 pl-4 pr-1.5 border-b border-slate-200 dark:border-slate-800">
              <h2 id="new-truck-title" className="text-[15px] font-semibold text-slate-900 dark:text-white">{C.newTitle}</h2>
              <button type="button" onClick={() => setIsCreateModalOpen(false)} disabled={isCreating} aria-label={C.close} className={iconBtn}>
                <X className="w-5 h-5" />
              </button>
            </div>
            <div className="px-4 py-4">
              <label htmlFor="new-truck-no" className={fieldLabel}>
                {C.truckNo}
                <RequiredMark />
              </label>
              <input
                id="new-truck-no"
                type="text"
                value={newTruckNo}
                onChange={(e) => {
                  setNewTruckNo(e.target.value);
                  if (createError) setCreateError(null);
                }}
                placeholder={C.truckNoHint}
                autoFocus
                autoComplete="off"
                aria-invalid={Boolean(createError)}
                className={`${fieldInput} ${fieldBorder(Boolean(createError))}`}
              />
              {createError && (
                <p role="alert" className="mt-1 flex items-start gap-1 text-xs text-red-600 dark:text-red-400">
                  <AlertCircle className="w-3.5 h-3.5 mt-px shrink-0" aria-hidden />
                  {createError}
                </p>
              )}
            </div>
            <div className="flex items-center justify-end gap-2 px-4 py-2.5 border-t border-slate-200 dark:border-slate-800">
              <button type="button" onClick={() => setIsCreateModalOpen(false)} disabled={isCreating} className="h-10 px-4 rounded-lg text-[13px] font-semibold text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800">
                {C.cancel}
              </button>
              <button type="submit" disabled={isCreating} className="h-10 px-5 rounded-lg bg-[#1E75BB] hover:bg-[#165B94] disabled:opacity-60 text-white text-[13px] font-semibold flex items-center gap-1.5">
                {isCreating && <Loader2 className="w-4 h-4 animate-spin" />}
                {C.create}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* ---------- Truck sheet ---------- */}
      {selectedCourierId && (
        <div className="fixed inset-0 z-50 flex flex-col justify-end md:justify-center md:items-center md:p-6 font-ui">
          <div className="absolute inset-0 bg-slate-950/50 dark:bg-black/80 backdrop-blur-[2px] motion-safe:animate-fade-in" onClick={closeSheet} aria-hidden />
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="courier-sheet-title"
            className={`relative z-10 w-full md:max-w-[600px] ${
              modalView !== 'details' && activeCourier ? 'h-[94dvh] md:h-[88vh]' : 'max-h-[94dvh] md:max-h-[88vh]'
            } flex flex-col bg-[#F4F5F7] dark:bg-slate-950 rounded-t-2xl md:rounded-xl shadow-2xl dark:ring-1 dark:ring-white/10 overflow-hidden text-slate-800 dark:text-slate-100 motion-safe:animate-sheet-up`}
          >
            {!activeCourier ? (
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
                      {isEditingTruckNo ? (
                        <form
                          className="flex items-center gap-1 -ml-1"
                          onSubmit={(e) => {
                            e.preventDefault();
                            void handleSaveTruckNo();
                          }}
                        >
                          <input
                            type="text"
                            value={editedTruckNo}
                            onChange={(e) => setEditedTruckNo(e.target.value)}
                            aria-label={C.truckNo}
                            autoFocus
                            className="h-9 w-44 px-2.5 rounded-md border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-base md:text-[15px] font-semibold text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-[#1E75BB]/20 focus:border-[#1E75BB]"
                          />
                          <button type="submit" disabled={isSavingTruckNo} aria-label={C.saveTruck} className="w-9 h-9 rounded-md bg-[#1E75BB] hover:bg-[#165B94] text-white flex items-center justify-center">
                            {isSavingTruckNo ? <Loader2 className="w-4 h-4 animate-spin" /> : <Check className="w-4 h-4" />}
                          </button>
                          <button type="button" onClick={() => setIsEditingTruckNo(false)} aria-label={C.cancel} className={iconBtn}>
                            <X className="w-4 h-4" />
                          </button>
                        </form>
                      ) : (
                        <div className="flex items-center gap-2 min-w-0">
                          <h2 id="courier-sheet-title" className="min-w-0 truncate text-[17px] font-semibold text-slate-900 dark:text-white">
                            {activeCourier.truck_no}
                          </h2>
                          <button
                            type="button"
                            onClick={() => {
                              setEditedTruckNo(activeCourier.truck_no);
                              setIsEditingTruckNo(true);
                            }}
                            aria-label={C.editTruck}
                            className="-ml-1 w-8 h-8 shrink-0 rounded-md flex items-center justify-center text-[#1E75BB] dark:text-[#5BA3DC] hover:bg-slate-100 dark:hover:bg-slate-800"
                          >
                            <Pencil className="w-3.5 h-3.5" />
                          </button>
                          {status && <StatusTag tone={status.tone} label={status.label} className="shrink-0" />}
                          {loadingCourierDetails && <Loader2 className="w-3.5 h-3.5 animate-spin text-slate-400 shrink-0" aria-hidden />}
                        </div>
                      )}
                      <div className="mt-0.5 text-[13px] text-slate-500 dark:text-slate-400 tabular-nums">
                        {activeCourier.courier_code} ·{' '}
                        {!isDraft && activeCourier.dispatch_date
                          ? C.dispatchedOn(formatShortDate(activeCourier.dispatch_date))
                          : C.startedOn(formatShortDate(activeCourier.created_at))}
                      </div>
                    </div>
                    <button type="button" onClick={closeSheet} aria-label={C.close} className={iconBtn}>
                      <X className="w-5 h-5" />
                    </button>
                  </div>

                  {/* Progress */}
                  <StatusSteps status={activeCourier.status} checkpoint={activeCourier.checkpoint || null} />

                  {/* Totals */}
                  <dl className="grid grid-cols-4 mx-4 mt-2.5 mb-3 rounded-lg border border-slate-200 dark:border-slate-800 divide-x divide-slate-200 dark:divide-slate-800">
                    {[
                      [C.statBoxes, (activeCourier.total_boxes_count || 0).toLocaleString('en-US')],
                      [C.statLoose, (activeCourier.loose_items || []).length.toLocaleString('en-US')],
                      [C.statPieces, (activeCourier.total_pieces_count || 0).toLocaleString('en-US')],
                      [C.statWeight, formatKg(activeCourier.total_weight_kg)],
                    ].map(([label, value]) => (
                      <div key={label} className="px-2.5 py-1.5 min-w-0">
                        <dt className="text-[11px] text-slate-500 dark:text-slate-400 truncate">{label}</dt>
                        <dd className="text-sm font-semibold text-slate-900 dark:text-white tabular-nums truncate">{value}</dd>
                      </div>
                    ))}
                  </dl>
                </div>

                {/* Body */}
                <div className="flex-1 min-h-0 overflow-y-auto overscroll-contain px-3 py-3 md:px-4 space-y-3">
                  {!isDraft && (
                    <div className="flex items-start gap-2 px-3 py-2 rounded-lg bg-slate-200/60 dark:bg-slate-800 text-[13px] text-slate-700 dark:text-slate-300">
                      <Lock className="w-4 h-4 mt-px shrink-0" aria-hidden />
                      <span>
                        {C.lockedNote}
                        {!isAdmin && (activeCourier.status === 'in_ygn' || activeCourier.status === 'delivered') && ` ${C.adminOnlyNote}`}
                      </span>
                    </div>
                  )}

                  {!isDraft && (
                    <Link
                      to={`/couriers/${activeCourier.id}/sheet`}
                      className="flex items-center gap-3 px-3 h-12 rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 hover:bg-slate-50 dark:hover:bg-slate-800 text-sm font-medium text-slate-900 dark:text-white"
                    >
                      <FileText className="w-4 h-4 text-[#1E75BB] dark:text-[#5BA3DC] shrink-0" aria-hidden />
                      <span className="flex-1 min-w-0 truncate">{C.loadingSheet}</span>
                      <span className="text-xs text-slate-500 dark:text-slate-400 whitespace-nowrap">{C.sheetPrint}</span>
                      <ChevronRight className="w-4 h-4 text-slate-400 shrink-0" aria-hidden />
                    </Link>
                  )}

                  {/* Truck photos */}
                  {(isDraft || photoCount > 0) && (
                    <section className="rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-3">
                      <div className="flex items-center justify-between gap-2">
                        <h3 className="text-xs font-medium text-slate-600 dark:text-slate-400">
                          {C.truckPhotos}
                          {photoCount > 0 && (
                            <span className={`ml-1 tabular-nums ${photoCount >= MAX_TRUCK_PHOTOS ? 'text-amber-600 dark:text-amber-400' : 'text-slate-400'}`}>
                              {isCourierPhotoEditable ? `${photoCount}/${MAX_TRUCK_PHOTOS}` : photoCount}
                            </span>
                          )}
                        </h3>
                        {isCourierPhotoEditable && photoCount === 0 && (
                          <button
                            type="button"
                            onClick={() => courierFileInputRef.current?.click()}
                            disabled={isUploadingPhoto}
                            className="-my-1 h-8 px-2.5 rounded-md border border-dashed border-slate-300 dark:border-slate-700 text-[13px] font-medium text-slate-600 dark:text-slate-300 hover:border-[#1E75BB] hover:text-[#1E75BB] flex items-center gap-1.5 transition-colors disabled:opacity-60"
                          >
                            {isUploadingPhoto ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Camera className="w-3.5 h-3.5" />}
                            {C.addPhoto}
                          </button>
                        )}
                      </div>
                      {isCourierPhotoEditable && (
                        <PhotoInput ref={courierFileInputRef} onChange={handleUploadCourierPhoto} />
                      )}
                      {photoCount > 0 && (
                        <div className="mt-2 flex gap-2 overflow-x-auto scrollbar-none -mx-1 px-1 pt-1.5">
                          {isCourierPhotoEditable && photoCount < MAX_TRUCK_PHOTOS && (
                            <button
                              type="button"
                              onClick={() => courierFileInputRef.current?.click()}
                              disabled={isUploadingPhoto}
                              className="w-16 h-16 shrink-0 rounded-md border border-dashed border-slate-300 dark:border-slate-700 text-slate-500 dark:text-slate-400 hover:border-[#1E75BB] hover:text-[#1E75BB] hover:bg-[#E8F1FA]/60 dark:hover:bg-[#1E75BB]/10 flex flex-col items-center justify-center gap-0.5 text-[11px] font-medium transition-colors disabled:opacity-60"
                            >
                              {isUploadingPhoto ? <Loader2 className="w-4 h-4 animate-spin" /> : <Camera className="w-4 h-4" />}
                              {C.addPhoto}
                            </button>
                          )}
                          {(activeCourier.photos || []).map((p, i) => (
                            <div key={p.id} className="relative w-16 h-16 shrink-0 mr-1">
                              <button
                                type="button"
                                onClick={() => handleOpenLightbox(activePhotos, i)}
                                aria-label={C.viewPhoto(i + 1)}
                                className="w-full h-full rounded-md overflow-hidden bg-slate-100 dark:bg-slate-800 ring-1 ring-slate-200 dark:ring-slate-700"
                              >
                                <img src={p.thumbnail_url || p.url} alt="" loading="lazy" className="w-full h-full object-cover" />
                              </button>
                              {isCourierPhotoEditable && (
                                <button
                                  type="button"
                                  onClick={async () => {
                                    const ok = await showConfirm(C.deletePhotoMsg, { title: C.deletePhotoTitle, tone: 'danger', confirmText: C.deleteTruck });
                                    if (ok) void handleDeleteCourierPhoto(p.id);
                                  }}
                                  aria-label={C.deletePhoto}
                                  className="absolute -top-1.5 -right-1.5 w-6 h-6 rounded-full bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 shadow-sm text-slate-500 hover:text-red-600 flex items-center justify-center"
                                >
                                  <X className="w-3.5 h-3.5" />
                                </button>
                              )}
                            </div>
                          ))}
                        </div>
                      )}
                    </section>
                  )}

                  {/* Big boxes */}
                  <CargoSection
                    title={C.bigBoxes}
                    count={activeCourier.boxes.length}
                    actionLabel={isDraft ? C.loadBoxes : undefined}
                    onAction={handleOpenLoadBoxView}
                    empty={C.noBoxes}
                  >
                    {activeCourier.boxes.map((b) => {
                      const thumb = b.photos?.[0]?.thumbnail_url || b.photos?.[0]?.url || (b.items || []).map((bi) => linkPhotos(bi.item, bi.content?.id).photos[0]?.thumbnailUrl).find(Boolean) || null;
                      const customers = new Set((b.items || []).map((bi) => bi.parcel?.customer_id)).size;
                      return (
                        <CargoRow
                          key={b.id}
                          thumb={thumb}
                          icon={<Boxes className="w-3.5 h-3.5" />}
                          title={b.box_code}
                          sub={`${C.customersN(customers)} · ${formatPkgsAndItems(b.total_pieces, b.content_pieces)} · ${formatKg(b.total_weight_kg)}`}
                          onOpenPhoto={
                            b.photos?.length
                              ? () => handleOpenLightbox(b.photos!.map((bp, i) => ({ url: bp.url, title: b.box_code, subtitle: `${activeCourier.truck_no} · ${i + 1}` })), 0)
                              : undefined
                          }
                          onRemove={isDraft ? () => handleUnloadBox(b.id) : undefined}
                          removeLabel={C.unload(b.box_code)}
                          removing={unloadingCargoId === b.id}
                          disabled={Boolean(unloadingCargoId)}
                        />
                      );
                    })}
                  </CargoSection>

                  {/* Loose parcels */}
                  <CargoSection
                    title={C.looseParcels}
                    count={activeCourier.loose_items.length}
                    actionLabel={isDraft ? C.loadParcels : undefined}
                    onAction={handleOpenLoadParcelView}
                    empty={C.noLoose}
                  >
                    {activeCourier.loose_items.map((li) => {
                      const pkgName = packageLabel(li.item);
                      const label = li.content ? `${li.qty} × ${li.content.name || strings.pkg.itemName}` : pkgName;
                      // Some items only: that item's photos, else the package photo (labelled as such)
                      const shown = linkPhotos(li.item, li.content?.id);
                      return (
                        <CargoRow
                          key={li.id}
                          thumb={shown.photos[0]?.thumbnailUrl || null}
                          title={label}
                          sub={`${li.parcel.parcel_code} · ${li.parcel.customer?.name || ''} · ${li.content ? strings.pkg.fromPackage(pkgName) : li.item?.opened ? strings.pkg.restOfPackage : strings.pkg.wholePackage} · ${li.weight_known ? formatKg(li.weight_kg) : strings.pkg.noKg}`}
                          onOpenPhoto={
                            shown.photos.length
                              ? () => handleOpenLightbox(shown.photos.map((ph) => ({ url: ph.url, thumbnailUrl: ph.thumbnailUrl, title: li.parcel.customer?.name || li.parcel.parcel_code, subtitle: `${li.parcel.parcel_code} · ${label}` })), 0)
                              : undefined
                          }
                          onRemove={isDraft ? () => handleUnloadParcel(li.id) : undefined}
                          removeLabel={C.unload(`${li.parcel.parcel_code} ${label}`)}
                          removing={unloadingCargoId === li.id}
                          disabled={Boolean(unloadingCargoId)}
                        />
                      );
                    })}
                  </CargoSection>
                </div>

                {renderActions()}
              </>
            ) : modalView === 'load_box' ? (
              /* ---------- Load boxes ---------- */
              <>
                {pickerHeader(C.loadBoxesTitle(activeCourier.truck_no), boxPickerSearch, setBoxPickerSearch, C.boxSearch)}
                <div className="flex-1 min-h-0 overflow-y-auto overscroll-contain px-3 py-3 md:px-4">
                  {loadingBoxes ? (
                    <div className="py-16 flex justify-center">
                      <Loader2 className="w-6 h-6 animate-spin text-[#1E75BB]" aria-label={strings.common.loading} />
                    </div>
                  ) : availableBoxes.length === 0 ? (
                    <div className="px-4 py-12 text-center text-sm text-slate-500 dark:text-slate-400">
                      {boxPickerSearch.trim() ? C.noFreeBoxesMatch(boxPickerSearch.trim()) : C.noFreeBoxes}
                    </div>
                  ) : (
                    <ul className="rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 divide-y divide-slate-100 dark:divide-slate-800 overflow-hidden">
                      {availableBoxes.map((b) => {
                        const on = Boolean(selectedBoxIds[b.id]);
                        const toggle = () =>
                          setSelectedBoxIds((prev) => {
                            const next = { ...prev };
                            if (next[b.id]) delete next[b.id];
                            else next[b.id] = b;
                            return next;
                          });
                        const customers = new Set((b.items || []).map((bi) => bi.parcel?.customer_id)).size;
                        return (
                          <li key={b.id} className={`flex items-center gap-1 pl-1.5 pr-3 py-1.5 transition-colors ${on ? 'bg-[#E8F1FA]/70 dark:bg-[#1E75BB]/10' : ''}`}>
                            <CheckButton checked={on} onClick={toggle} label={C.selectBox(b.box_code)} disabled={Boolean(loadProgress)} />
                            <button type="button" onClick={toggle} disabled={Boolean(loadProgress)} className="min-w-0 flex-1 text-left py-0.5">
                              <span className="flex items-center gap-1.5">
                                <span className="text-sm font-semibold text-slate-900 dark:text-white tabular-nums">{b.box_code}</span>
                                {loadingCargoId === b.id && <Loader2 className="w-3.5 h-3.5 animate-spin text-[#1E75BB]" aria-hidden />}
                              </span>
                              <span className="block text-xs text-slate-500 dark:text-slate-400 tabular-nums truncate">
                                {C.customersN(customers)} · {formatShortDate(b.created_at)}
                              </span>
                            </button>
                            <span className="shrink-0 text-right text-xs text-slate-500 dark:text-slate-400 tabular-nums">
                              {formatPkgsAndItems(b.total_pieces, b.content_pieces)}
                              <span className="block text-[13px] font-semibold text-slate-900 dark:text-white">{formatKg(b.total_weight_kg)}</span>
                            </span>
                          </li>
                        );
                      })}
                    </ul>
                  )}
                  {!loadingBoxes && boxPickerHasMore && (
                    <button
                      type="button"
                      disabled={boxPickerLoadingMore}
                      onClick={() => void fetchAvailableBoxes({ offset: boxPickerOffset, append: true, query: boxPickerSearch })}
                      className="mt-2 w-full h-10 rounded-lg text-sm font-semibold text-[#1E75BB] hover:bg-blue-50 dark:hover:bg-slate-800 flex items-center justify-center gap-2"
                    >
                      {boxPickerLoadingMore && <Loader2 className="w-4 h-4 animate-spin" />}
                      {C.loadMoreItems(availableBoxes.length, boxPickerTotal)}
                    </button>
                  )}
                </div>
                {pickerFooter({
                  count: selectedBoxList.length,
                  detail: `${C.boxesN(selectedBoxList.length)} · ${formatKg(selectedBoxList.reduce((n, b) => n + (b.total_weight_kg || 0), 0))}`,
                  hint: C.tickBoxes,
                  onClear: () => setSelectedBoxIds({}),
                  onLoad: handleLoadSelectedBoxes,
                })}
              </>
            ) : (
              /* ---------- Load loose parcels ---------- */
              <>
                {pickerHeader(C.loadParcelsTitle(activeCourier.truck_no), parcelPickerSearch, setParcelPickerSearch, C.parcelSearch)}
                <div className="flex-1 min-h-0 overflow-y-auto overscroll-contain px-3 py-3 md:px-4 space-y-2">
                  {loadingParcels ? (
                    <div className="py-16 flex justify-center">
                      <Loader2 className="w-6 h-6 animate-spin text-[#1E75BB]" aria-label={strings.common.loading} />
                    </div>
                  ) : availableParcels.length === 0 ? (
                    <div className="px-4 py-12 text-center text-sm text-slate-500 dark:text-slate-400">
                      {parcelPickerSearch.trim() ? C.noFreeParcelsMatch(parcelPickerSearch.trim()) : C.noFreeParcels}
                    </div>
                  ) : (
                    availableParcels.map((p) => {
                      const items = availablePackages(p);
                      if (items.length === 0) return null;
                      const ps = loosePicker.parcelState(p);
                      return (
                        <article key={p.id} className="rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 overflow-hidden">
                          <div className="flex items-center gap-2 pl-1.5 pr-3 pt-1.5 pb-1">
                            <CheckButton
                              checked={ps.checked}
                              mixed={ps.mixed}
                              label={C.selectParcel(p.parcel_code)}
                              disabled={Boolean(loadProgress)}
                              onClick={() => loosePicker.toggleParcel(p)}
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
                            {items.map((it) => (
                              <PackagePickRows
                                key={it.id}
                                parcel={p}
                                item={it}
                                picker={loosePicker}
                                busyItemId={loadingCargoId}
                                disabled={Boolean(loadProgress)}
                              />
                            ))}
                          </ul>
                        </article>
                      );
                    })
                  )}
                  {!loadingParcels && parcelPickerHasMore && (
                    <button
                      type="button"
                      disabled={parcelPickerLoadingMore}
                      onClick={() => void fetchAvailableParcels({ offset: parcelPickerOffset, append: true, query: parcelPickerSearch })}
                      className="w-full h-10 rounded-lg text-sm font-semibold text-[#1E75BB] hover:bg-blue-50 dark:hover:bg-slate-800 flex items-center justify-center gap-2"
                    >
                      {parcelPickerLoadingMore && <Loader2 className="w-4 h-4 animate-spin" />}
                      {C.loadMoreItems(availableParcels.length, parcelPickerTotal)}
                    </button>
                  )}
                </div>
                {pickerFooter({
                  count: selectedLooseList.length,
                  detail: formatPkgsAndItems(loosePicker.wholeCount, loosePicker.itemPieces),
                  hint: C.tickParcels,
                  onClear: () => loosePicker.clear(),
                  onLoad: handleLoadSelectedLoose,
                })}
              </>
            )}
          </div>
        </div>
      )}

      {/* ---------- Dispatch ---------- */}
      {dispatchTargetCourier && (
        <div className="fixed inset-0 z-[60] flex items-center justify-center p-4 font-ui">
          <div className="absolute inset-0 bg-slate-950/50 dark:bg-black/80 backdrop-blur-[2px] motion-safe:animate-fade-in" onClick={() => !isDispatching && setDispatchTargetCourier(null)} aria-hidden />
          <form
            role="dialog"
            aria-modal="true"
            aria-labelledby="dispatch-title"
            onSubmit={handleConfirmDispatch}
            className="relative z-10 w-full max-w-sm bg-white dark:bg-slate-900 rounded-xl shadow-2xl dark:ring-1 dark:ring-white/10 overflow-hidden motion-safe:animate-sheet-up"
          >
            <div className="flex items-center justify-between h-12 pl-4 pr-1.5 border-b border-slate-200 dark:border-slate-800">
              <h2 id="dispatch-title" className="text-[15px] font-semibold text-slate-900 dark:text-white truncate">
                {C.dispatchTitle} <span className="font-normal text-slate-500 dark:text-slate-400">{dispatchTargetCourier.truck_no}</span>
              </h2>
              <button type="button" onClick={() => setDispatchTargetCourier(null)} disabled={isDispatching} aria-label={C.close} className={iconBtn}>
                <X className="w-5 h-5" />
              </button>
            </div>
            <div className="px-4 py-4 space-y-3">
              <p className="text-[13px] text-slate-600 dark:text-slate-300 tabular-nums">
                {C.boxesN(dispatchTargetCourier.total_boxes_count || 0)} · {C.looseN((dispatchTargetCourier.loose_items || []).length)} ·{' '}
                {formatPkgs(dispatchTargetCourier.total_pieces_count)} ·{' '}
                <span className="font-semibold text-slate-900 dark:text-white">{formatKg(dispatchTargetCourier.total_weight_kg)}</span>
              </p>
              <div>
                <label htmlFor="dispatch-date" className={fieldLabel}>{C.dispatchDate}</label>
                <input
                  id="dispatch-date"
                  type="date"
                  value={selectedDispatchDate}
                  onChange={(e) => setSelectedDispatchDate(e.target.value)}
                  required
                  className={`${fieldInput} ${fieldBorder(false)}`}
                />
                <p className="mt-1.5 text-xs text-slate-500 dark:text-slate-400">{C.dispatchHint}</p>
              </div>
            </div>
            <div className="flex items-center justify-end gap-2 px-4 py-2.5 border-t border-slate-200 dark:border-slate-800">
              <button type="button" onClick={() => setDispatchTargetCourier(null)} disabled={isDispatching} className="h-10 px-4 rounded-lg text-[13px] font-semibold text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800">
                {C.cancel}
              </button>
              <button type="submit" disabled={isDispatching || !selectedDispatchDate} className="h-10 px-5 rounded-lg bg-[#1E75BB] hover:bg-[#165B94] disabled:opacity-60 text-white text-[13px] font-semibold flex items-center gap-1.5">
                {isDispatching ? <Loader2 className="w-4 h-4 animate-spin" /> : <Send className="w-4 h-4" />}
                {C.dispatch}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Toast */}
      {toast && (
        <div role="status" aria-live="polite" className="fixed z-[70] left-1/2 -translate-x-1/2 bottom-20 lg:bottom-6 px-3.5 h-9 rounded-full bg-slate-900 dark:bg-slate-800 dark:ring-1 dark:ring-white/10 text-white text-[13px] font-medium shadow-lg flex items-center gap-2 font-ui motion-safe:animate-fade-in">
          <CheckCircle2 className="w-4 h-4 text-green-400" aria-hidden />
          {toast}
        </div>
      )}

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

// ---------------------------------------------------------------------------
// Pieces
// ---------------------------------------------------------------------------

const STEP_ORDER: CourierStatus[] = ['draft', 'in_transit', 'in_ygn', 'delivered'];

/** Loading → In Transit → In YGN → Delivered, with the current step highlighted. */
const StatusSteps: React.FC<{ status: CourierStatus; checkpoint: CourierCheckpoint | null }> = ({ status, checkpoint }) => {
  const at = STEP_ORDER.indexOf(status);
  return (
    <ol aria-label={strings.ui.progress} className="grid grid-cols-4 gap-1 mx-4 mt-2.5">
      {C.steps.map((label, i) => {
        const done = i < at;
        const current = i === at;
        // The In Transit step names the border town once one is reached
        const text = i === 1 && checkpoint ? checkpointName(checkpoint) : label;
        return (
          <li key={label} aria-current={current ? 'step' : undefined} className="min-w-0">
            <span className={`block h-1 rounded-full ${done || current ? STATUS_STYLE[getCourierStatus(STEP_ORDER[i]).tone].stripe : 'bg-slate-200 dark:bg-slate-800'}`} />
            <span
              className={`mt-1 block truncate text-[11px] ${
                current ? 'font-semibold text-slate-900 dark:text-white' : done ? 'text-slate-600 dark:text-slate-300' : 'text-slate-400 dark:text-slate-500'
              }`}
            >
              {text}
            </span>
          </li>
        );
      })}
    </ol>
  );
};

const CargoSection: React.FC<{
  title: string;
  count: number;
  actionLabel?: string;
  onAction: () => void;
  empty: string;
  children: React.ReactNode;
}> = ({ title, count, actionLabel, onAction, empty, children }) => (
  <section>
    <div className="flex items-center justify-between gap-2 px-1 mb-1.5 min-h-[32px]">
      <h3 className="text-xs font-medium text-slate-600 dark:text-slate-400">
        {title}
        {count > 0 && <span className="ml-1 text-slate-400 tabular-nums">{count}</span>}
      </h3>
      {actionLabel && (
        <button
          type="button"
          onClick={onAction}
          className="h-8 px-2.5 -mr-1 rounded-md text-[13px] font-semibold text-[#1E75BB] dark:text-[#5AA7E6] hover:bg-[#E8F1FA] dark:hover:bg-[#1E75BB]/10 flex items-center gap-1"
        >
          <Plus className="w-3.5 h-3.5" />
          {actionLabel}
        </button>
      )}
    </div>
    {count === 0 ? (
      <div className="rounded-lg border border-dashed border-slate-300 dark:border-slate-700 px-4 py-4 text-center text-[13px] text-slate-500 dark:text-slate-400">
        {empty}
      </div>
    ) : (
      <ul className="rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 divide-y divide-slate-100 dark:divide-slate-800 overflow-hidden">
        {children}
      </ul>
    )}
  </section>
);

const CargoRow: React.FC<{
  thumb: string | null;
  icon?: React.ReactNode;
  title: string;
  sub: string;
  onOpenPhoto?: () => void;
  onRemove?: () => void;
  removeLabel: string;
  removing: boolean;
  disabled: boolean;
}> = ({ thumb, icon, title, sub, onOpenPhoto, onRemove, removeLabel, removing, disabled }) => (
  <li className="flex items-center gap-3 pl-3 pr-1.5 py-2">
    {thumb ? (
      <button
        type="button"
        onClick={onOpenPhoto}
        disabled={!onOpenPhoto}
        tabIndex={onOpenPhoto ? 0 : -1}
        className="w-10 h-10 shrink-0 rounded-md overflow-hidden bg-slate-100 dark:bg-slate-800 ring-1 ring-slate-200 dark:ring-slate-700"
      >
        <img src={thumb} alt="" loading="lazy" className="w-full h-full object-cover" />
      </button>
    ) : (
      <span className="w-10 h-10 shrink-0 rounded-md border border-dashed border-slate-300 dark:border-slate-700 flex items-center justify-center text-slate-400 dark:text-slate-500" aria-hidden>
        {icon || <ImageOff className="w-3.5 h-3.5" />}
      </span>
    )}
    <div className="min-w-0 flex-1">
      <div className="truncate text-sm font-medium text-slate-900 dark:text-white tabular-nums" title={title}>{title}</div>
      <div className="truncate text-xs text-slate-500 dark:text-slate-400 tabular-nums" title={sub}>{sub}</div>
    </div>
    {onRemove && (
      <button
        type="button"
        onClick={onRemove}
        disabled={disabled}
        aria-label={removeLabel}
        className="w-9 h-9 shrink-0 rounded-md flex items-center justify-center text-red-500 bg-red-50 hover:bg-red-100 dark:bg-red-950/30 dark:hover:bg-red-950/60 dark:text-red-400 disabled:opacity-50 transition-colors"
      >
        {removing ? <Loader2 className="w-4 h-4 animate-spin" /> : <Trash2 className="w-4 h-4" />}
      </button>
    )}
  </li>
);

/** First photo for a truck card: truck photo, else box photo, else cargo photo. */
function courierPreview(c: CourierWithDetails): { url: string | null; total: number } {
  const truck = (c.photos || []).map((p) => p.thumbnail_url || p.url);
  const boxes = (c.boxes || []).flatMap((b) => (b.photos || []).map((p) => p.thumbnail_url || p.url));
  const loose = (c.loose_items || []).flatMap((li) => linkPhotos(li.item, li.content?.id).photos.map((p) => p.thumbnailUrl));
  const all = [...truck, ...boxes, ...loose];
  return { url: all[0] || null, total: all.length };
}

const CourierCard: React.FC<{ courier: CourierWithDetails; showDate: boolean; onOpen: () => void }> = ({ courier: c, showDate, onOpen }) => {
  const st = getCourierStatus(c.status, c.checkpoint);
  const preview = courierPreview(c);
  const boxes = c.boxes || [];
  const looseCount = (c.loose_items || []).length;
  const shownBoxes = boxes.length <= 3 ? boxes : boxes.slice(0, 2);
  const moreBoxes = boxes.length - shownBoxes.length;
  const date = c.status !== 'draft' && c.dispatch_date ? C.dispatchedOn(formatShortDate(c.dispatch_date)) : showDate ? formatShortDate(c.created_at) : '';

  return (
    <button
      type="button"
      onClick={onOpen}
      className="relative w-full h-full text-left flex gap-3 pl-3.5 pr-3 py-2.5 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg overflow-hidden hover:border-slate-300 dark:hover:border-slate-700 hover:shadow-[0_2px_6px_rgba(16,24,40,0.06)] active:bg-slate-50 dark:active:bg-slate-800/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#1E75BB] transition-[box-shadow,border-color] cursor-pointer"
    >
      <span aria-hidden="true" className={`absolute inset-y-0 left-0 w-[3px] ${STATUS_STYLE[st.tone].stripe}`} />

      {preview.url ? (
        <span className="relative w-12 h-12 shrink-0 rounded-md overflow-hidden bg-slate-100 dark:bg-slate-800">
          <img src={preview.url} alt="" loading="lazy" decoding="async" className="w-full h-full object-cover" />
          {preview.total > 1 && (
            <span className="absolute bottom-0 right-0 bg-black/70 text-white text-[10px] font-semibold leading-none px-1 py-0.5 rounded-tl">+{preview.total - 1}</span>
          )}
        </span>
      ) : (
        <span className="w-12 h-12 shrink-0 rounded-md border border-dashed border-slate-300 dark:border-slate-700 flex items-center justify-center" aria-hidden>
          <Truck className="w-4 h-4 text-slate-400 dark:text-slate-500" />
        </span>
      )}

      <div className="flex-1 min-w-0">
        <div className="flex items-center justify-between gap-2">
          <h3 className="min-w-0 text-sm font-semibold text-slate-900 dark:text-white truncate" title={c.truck_no}>{c.truck_no}</h3>
          <StatusTag tone={st.tone} label={st.label} className="shrink-0" />
        </div>
        <div className="mt-0.5 flex items-center justify-between gap-2 text-xs tabular-nums">
          <span className="min-w-0 truncate text-slate-500 dark:text-slate-400">
            {c.courier_code}
            {date && ` · ${date}`}
          </span>
          <span className="shrink-0 text-slate-500 dark:text-slate-400">
            {formatPkgs(c.total_pieces_count)} ·{' '}
            <span className="text-[13px] font-semibold text-slate-900 dark:text-white">{formatKg(c.total_weight_kg)}</span>
          </span>
        </div>
        <div className="mt-1.5 flex gap-1 overflow-hidden">
          {boxes.length === 0 && looseCount === 0 ? (
            <span className="text-xs text-slate-400 dark:text-slate-500">{C.nothingLoaded}</span>
          ) : (
            <>
              {shownBoxes.map((b) => (
                <span key={b.id} className="shrink-0 inline-flex items-center gap-1.5 h-5 px-1.5 rounded bg-slate-100 dark:bg-slate-800 text-xs text-slate-600 dark:text-slate-300 tabular-nums">
                  {b.box_code}
                  <span className="pl-1.5 border-l border-slate-300 dark:border-slate-600 font-semibold text-slate-900 dark:text-white">{kgShort(b.total_weight_kg || 0)}</span>
                </span>
              ))}
              {moreBoxes > 0 && (
                <span className="shrink-0 inline-flex items-center h-5 px-1.5 rounded border border-dashed border-slate-300 dark:border-slate-700 text-xs text-slate-500 dark:text-slate-400 whitespace-nowrap">
                  {strings.ui.moreCount(moreBoxes)}
                </span>
              )}
              {looseCount > 0 && (
                <span className="shrink-0 inline-flex items-center h-5 px-1.5 rounded bg-[#E8F1FA] dark:bg-[#1E75BB]/20 text-xs text-[#1E75BB] dark:text-[#8CC4F0] whitespace-nowrap">
                  {C.looseN(looseCount)}
                </span>
              )}
            </>
          )}
        </div>
      </div>
    </button>
  );
};

const CourierCardSkeleton: React.FC = () => (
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

/** Short kg for chips: "12.4 kg", "130 kg". */
function kgShort(kg: number) {
  return `${kg >= 100 ? Math.round(kg).toLocaleString('en-US') : (Math.round(kg * 10) / 10).toString()} kg`;
}
