import React, { useState, useRef, useMemo, useEffect } from 'react';
import { logDevError } from '../utils/logger';
import {
  X,
  Plus,
  Loader2,
  Check,
  Trash2,
  Lock,
  RotateCcw,
  CheckCircle2,
  Share2,
  Pencil,
  ImageOff,
  AlertCircle,
  Camera,
  Scale,
} from 'lucide-react';
import { StatusTag, STATUS_STYLE, StatusTone, getParcelStatus } from './StatusTag';
import { formatKg, formatShortDate, packageLabel } from '../utils/format';
import { fieldLabel, fieldInput, fieldBorder, RequiredMark, KG_RE, MAX_PHOTOS, SizeField, sizeInput } from './PackageCard';
import { ContentsEditor, ContentLineForm, PackageContentsList, firstIncompleteLine, linesFromContents, linesToInput } from './ContentsEditor';
import { useRepository, ParcelWithDetails, ParcelItemWithDetails, ParcelStatus } from '../data';
import { packageState } from '../data/packageModel';
import { useAuth } from '../context/AuthContext';
import { useDialog } from '../context/DialogContext';
import { strings } from '../strings';
import { compressPhoto } from '../utils/imageCompression';
import { formatLocalDate } from '../utils/date';
import { PhotoLightbox, LightboxPhoto } from './PhotoLightbox';
import { PhotoInput, type PhotoInputHandle } from './PhotoInput';
import { ParcelVoucherModal } from './ParcelVoucherModal';

interface ParcelDetailModalProps {
  parcel: ParcelWithDetails | null;
  onClose: () => void;
  onUpdated: (updated: ParcelWithDetails) => void;
}

export const ParcelDetailModal: React.FC<ParcelDetailModalProps> = ({
  parcel: initialParcel,
  onClose,
  onUpdated,
}) => {
  const repository = useRepository();
  const { user } = useAuth();
  const { showAlert, showConfirm } = useDialog();

  // Immediately render with list-view data (thumbnails), then upgrade to full-res signed photos on open
  const [fullParcel, setFullParcel] = useState<ParcelWithDetails | null>(initialParcel);
  const parcel = fullParcel || initialParcel;

  useEffect(() => {
    setFullParcel(initialParcel);
    if (!initialParcel?.id) return;
    let cancelled = false;
    repository
      .getParcelById(initialParcel.id)
      .then((detailed) => {
        if (!cancelled && detailed) {
          setFullParcel(detailed);
        }
      })
      .catch(() => {
        // Keep initialParcel on transient failure
      });
    return () => {
      cancelled = true;
    };
  }, [initialParcel, repository]);

  const [selectedItemToEdit, setSelectedItemToEdit] = useState<ParcelItemWithDetails | null>(null);
  const [editMode, setEditMode] = useState<EditMode>('full');
  const [editItemName, setEditItemName] = useState('');
  const [editRecipientName, setEditRecipientName] = useState('');
  const [editItemWeight, setEditItemWeight] = useState('');
  const [editLines, setEditLines] = useState<ContentLineForm[]>([]);
  const [editItemLength, setEditItemLength] = useState('');
  const [editItemWidth, setEditItemWidth] = useState('');
  const [editItemHeight, setEditItemHeight] = useState('');
  const [editItemSizeNote, setEditItemSizeNote] = useState('');
  const [newPhotos, setNewPhotos] = useState<Blob[]>([]);
  const [newPhotoUrls, setNewPhotoUrls] = useState<string[]>([]);
  const [isCompressingPhoto, setIsCompressingPhoto] = useState(false);
  const [isCompressingNewItemPhoto, setIsCompressingNewItemPhoto] = useState(false);

  const [isSavingEdit, setIsSavingEdit] = useState(false);
  const [editError, setEditError] = useState<string | null>(null);
  // Re-weigh an opened package (inline under the package row)
  const [reweighId, setReweighId] = useState<string | null>(null);
  const [reweighValue, setReweighValue] = useState('');
  const [reweighSaving, setReweighSaving] = useState(false);

  // Lightbox State
  const [lightboxIndex, setLightboxIndex] = useState<number | null>(null);
  const [showVoucherModal, setShowVoucherModal] = useState(false);

  // Date Editing State
  const [isEditingDate, setIsEditingDate] = useState(false);
  const [editDateValue, setEditDateValue] = useState(
    formatLocalDate(parcel?.received_at) || ''
  );
  const [isSavingDate, setIsSavingDate] = useState(false);

  // Add Package Item State
  const [isAddingItem, setIsAddingItem] = useState(false);
  const [newItemName, setNewItemName] = useState('');
  const [newItemRecipient, setNewItemRecipient] = useState(parcel?.customer?.name || '');
  const [newItemWeight, setNewItemWeight] = useState('');
  const [newLines, setNewLines] = useState<ContentLineForm[]>([]);
  const [newItemLength, setNewItemLength] = useState('');
  const [newItemWidth, setNewItemWidth] = useState('');
  const [newItemHeight, setNewItemHeight] = useState('');
  const [newItemSizeNote, setNewItemSizeNote] = useState('');
  const [newItemPhotos, setNewItemPhotos] = useState<Blob[]>([]);
  const [newItemPhotoUrls, setNewItemPhotoUrls] = useState<string[]>([]);
  const [isSavingNewItem, setIsSavingNewItem] = useState(false);
  const newItemFileInputRef = useRef<PhotoInputHandle>(null);

  // Parcel Deletion State
  const [showDeleteConfirm, setShowDeleteConfirm] = useState(false);
  const [isSoleParcelForCustomer, setIsSoleParcelForCustomer] = useState(false);
  const [alsoDeleteCustomer, setAlsoDeleteCustomer] = useState(false);
  const [isDeletingParcel, setIsDeletingParcel] = useState(false);

  const fileInputRef = useRef<PhotoInputHandle>(null);

  const isStoredOnly =
    parcel?.status === 'stored' &&
    (parcel?.breakdown.packed_qty || 0) === 0 &&
    (parcel?.breakdown.in_transit_qty || 0) === 0 &&
    (parcel?.breakdown.delivered_qty || 0) === 0;

  // Flatten all photos from this parcel lot for the unified Lightbox
  // Photo deletion is ONLY permitted when the parcel is strictly in Stored status
  const allParcelPhotos: LightboxPhoto[] = useMemo(() => {
    if (!parcel) return [];
    const list: LightboxPhoto[] = [];
    for (const item of parcel.items || []) {
      const title = packageLabel(item);
      const subtitle = `${strings.parcelsList.packageN(item.item_index)} · ${formatKg(item.weight_kg)}`;
      if (item.photos && item.photos.length > 0) {
        const lines = item.contents || [];
        for (const ph of item.photos) {
          const line = lines.find((c) => c.id === ph.content_id);
          list.push({
            id: isStoredOnly ? ph.id : undefined,
            url: ph.url,
            thumbnailUrl: ph.thumbnail_url || ph.url,
            title,
            subtitle: line ? `${subtitle} · ${line.name || strings.pkg.itemName}` : subtitle,
            // Packages with item lines: staff can say which item the photo shows
            tag: lines.length
              ? {
                  photoId: ph.id,
                  value: line ? line.id : null,
                  options: [
                    { id: null, label: strings.pkg.wholePackage },
                    ...lines.map((c) => ({ id: c.id, label: c.name || strings.pkg.itemName })),
                  ],
                }
              : undefined,
          });
        }
      } else if (item.photo_urls && item.photo_urls.length > 0) {
        for (const u of item.photo_urls) {
          list.push({
            url: u,
            title,
            subtitle,
          });
        }
      }
    }
    return list;
  }, [parcel, isStoredOnly]);

  const [isUpdatingStatus, setIsUpdatingStatus] = useState(false);

  if (!parcel) return null;

  const handleOpenLightbox = (targetUrl: string) => {
    const idx = allParcelPhotos.findIndex((p) => p.url === targetUrl);
    setLightboxIndex(idx >= 0 ? idx : 0);
  };

  const handleDeleteExistingPhoto = async (photoId: string, skipConfirm: boolean = false) => {
    if (!isStoredOnly) {
      setEditError('Photos can only be deleted while the parcel is in Stored status.');
      return;
    }
    if (!skipConfirm) {
      const confirmed = await showConfirm(strings.parcelsList.deletePhotoConfirm, {
        title: strings.ui.deletePhoto,
        tone: 'danger',
        confirmText: strings.ui.delete,
      });
      if (!confirmed) return;
    }
    try {
      await repository.deleteParcelPhoto(photoId);
      const fresh = await repository.getParcelById(parcel.id);
      if (fresh) {
        onUpdated(fresh);
        if (selectedItemToEdit) {
          const updatedItem = fresh.items.find((it) => it.id === selectedItemToEdit.id);
          if (updatedItem) setSelectedItemToEdit(updatedItem);
        }
      }
    } catch (err) {
      logDevError('Failed to delete photo:', err);
      const msg = err instanceof Error ? err.message : 'Could not delete photo. Please retry.';
      setEditError(msg);
    }
  };

  const handleInitiateDeleteParcel = async () => {
    if (!parcel) return;
    if (parcel.breakdown.packed_qty > 0 || parcel.breakdown.in_transit_qty > 0 || parcel.breakdown.delivered_qty > 0) {
      await showAlert(strings.ui.pdCannotDeleteMsg, {
        title: strings.ui.pdCannotDeleteTitle,
        tone: 'warning',
      });
      return;
    }
    try {
      const allCustomerParcels = await repository.getParcels({ customerId: parcel.customer_id });
      const otherParcels = allCustomerParcels.filter((p) => p.id !== parcel.id);
      const isSole = otherParcels.length === 0;
      setIsSoleParcelForCustomer(isSole);
      setAlsoDeleteCustomer(isSole);
      setShowDeleteConfirm(true);
    } catch (err) {
      logDevError('Failed to check customer parcels:', err);
      setShowDeleteConfirm(true);
    }
  };

  const handleConfirmDeleteParcel = async () => {
    if (!parcel) return;
    setIsDeletingParcel(true);
    try {
      await repository.deleteParcel(parcel.id, alsoDeleteCustomer, user?.id);
      setShowDeleteConfirm(false);
      onClose();
      onUpdated(undefined as unknown as ParcelWithDetails);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Failed to delete parcel';
      setEditError(msg);
      setShowDeleteConfirm(false);
    } finally {
      setIsDeletingParcel(false);
    }
  };

  const isToBeReturned = parcel?.status === 'to_be_returned';
  const isReturned = parcel?.status === 'returned';
  const isStaff = user?.role === 'staff';
  const isAdmin = user?.role === 'admin';

  // If parcel is in a return status, staff is completely locked out of editing/adding
  const isStaffLocked = isStaff && (isToBeReturned || isReturned);
  const isParcelLocked =
    isStaffLocked ||
    !isStoredOnly;

  /** How far a package can be edited (null = locked): untouched = all, partly moved = safe edits, left = admin names/size/photos. */
  const editModeOf = (it: ParcelItemWithDetails): EditMode | null => {
    if (isStaffLocked) return null;
    const state = isToBeReturned || isReturned ? 'out' : packageState(it);
    if (state === 'untouched') return 'full';
    if (state === 'partly') return 'safe';
    return isAdmin ? 'text' : null;
  };

  const handleRemovePackage = async () => {
    if (!parcel || !selectedItemToEdit) return;
    const name = packageLabel(selectedItemToEdit);
    const ok = await showConfirm(strings.pkg.removePackageConfirm(name), {
      title: strings.pkg.removePackageConfirmTitle,
      tone: 'danger',
      confirmText: strings.pkg.removePackage,
    });
    if (!ok) return;
    setIsSavingEdit(true);
    try {
      const updated = await repository.removePackage(selectedItemToEdit.id, user?.id || crypto.randomUUID());
      handleCancelEditItem();
      onUpdated(updated);
    } catch (err: unknown) {
      setEditError(err instanceof Error ? err.message : String(err));
    } finally {
      setIsSavingEdit(false);
    }
  };

  const isPackedOrInTransit =
    (parcel?.breakdown.packed_qty || 0) > 0 ||
    (parcel?.breakdown.in_transit_qty || 0) > 0 ||
    parcel?.status === 'packed' ||
    parcel?.status === 'in_transit';


  const handleAdminChangeStatus = async (toStatus: ParcelStatus, note?: string) => {
    if (!parcel) return;
    if (
      (toStatus === 'to_be_returned' || toStatus === 'returned') &&
      parcel.status !== 'to_be_returned' &&
      (!isStoredOnly || isPackedOrInTransit)
    ) {
      setEditError('Return status is only allowed when parcel is in stored status (not packed in a box or on a truck).');
      return;
    }
    setIsUpdatingStatus(true);
    try {
      const userId = user?.id || crypto.randomUUID();
      const updated = await repository.updateParcelStatus(parcel.id, toStatus, userId, note);
      onUpdated(updated);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Could not update parcel status.';
      logDevError('Failed to update parcel status:', err);
      setEditError(msg);
    } finally {
      setIsUpdatingStatus(false);
    }
  };

  const handleStaffMarkAsReturned = async () => {
    if (!parcel) return;
    const confirmed = await showConfirm(strings.parcelsList.markAsReturnedConfirm, {
      title: strings.ui.pdConfirmReturnTitle,
      tone: 'warning',
      confirmText: strings.ui.pdMarkReturned,
    });
    if (!confirmed) return;
    setIsUpdatingStatus(true);
    try {
      const userId = user?.id || crypto.randomUUID();
      const updated = await repository.markParcelAsReturned(parcel.id, userId);
      onUpdated(updated);
      onClose();
    } catch (err) {
      logDevError('Failed to mark parcel as returned:', err);
      setEditError('Could not update status to Returned.');
    } finally {
      setIsUpdatingStatus(false);
    }
  };

  const handleSaveDate = async () => {
    if (!editDateValue || !parcel) return;
    if (isParcelLocked) {
      setEditError('Cannot change receive date once packages are packed in Big Box or dispatched.');
      return;
    }
    setIsSavingDate(true);
    setEditError(null);
    try {
      const userId = user?.id || crypto.randomUUID();
      const updated = await repository.updateParcelDetails(
        parcel.id,
        { received_at: editDateValue },
        userId
      );
      setIsEditingDate(false);
      onUpdated(updated);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Failed to update date';
      setEditError(msg);
    } finally {
      setIsSavingDate(false);
    }
  };

  const handleNewItemPhotoSelect = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = e.target.files;
    if (!files || files.length === 0) return;
    const room = MAX_PHOTOS - newItemPhotos.length;
    if (room <= 0) return;
    try {
      setIsCompressingNewItemPhoto(true);
      const addedBlobs: Blob[] = [];
      const addedUrls: string[] = [];
      for (let i = 0; i < Math.min(files.length, room); i++) {
        const compressed = await compressPhoto(files[i]);
        addedBlobs.push(compressed);
        addedUrls.push(URL.createObjectURL(compressed));
      }
      setNewItemPhotos((prev) => [...prev, ...addedBlobs]);
      setNewItemPhotoUrls((prev) => [...prev, ...addedUrls]);
    } catch (err: unknown) {
      logDevError('Failed to compress photo:', err);
      const msg = err instanceof Error ? err.message : strings.receive.photoCaptureFailed;
      setEditError(msg);
    } finally {
      setIsCompressingNewItemPhoto(false);
      if (newItemFileInputRef.current) newItemFileInputRef.current.value = '';
    }
  };

  const handleRemoveNewItemPhoto = (idx: number) => {
    URL.revokeObjectURL(newItemPhotoUrls[idx]);
    setNewItemPhotoUrls((prev) => prev.filter((_, i) => i !== idx));
    setNewItemPhotos((prev) => prev.filter((_, i) => i !== idx));
  };

  const handleSaveNewItem = async () => {
    if (!parcel) return;
    const pkgKg = parseFloat(newItemWeight);
    if (!pkgKg || pkgKg <= 0) {
      setEditError(strings.pkg.validationWeight);
      return;
    }
    if (firstIncompleteLine(newLines) >= 0) {
      setEditError(strings.pkg.validationItemName);
      return;
    }

    setIsSavingNewItem(true);
    setEditError(null);
    try {
      const userId = user?.id || crypto.randomUUID();
      let subNameId: string | null = null;
      const recipient = newItemRecipient.trim() || parcel.customer?.name || 'Customer';
      if (recipient !== parcel.customer?.name) {
        const newSub = await repository.createSubName(parcel.customer_id, recipient);
        subNameId = newSub.id;
      }

      const updated = await repository.addPackageItemToParcel(
        parcel.id,
        {
          item_name: newItemName.trim(),
          sub_name_id: subNameId,
          name_on_parcel: recipient,
          qty: 1,
          weight_per_piece_kg: pkgKg,
          weight_kg: Number(pkgKg.toFixed(2)),
          contents: linesToInput(newLines),
          ...sizeInput(newItemLength, newItemWidth, newItemHeight, newItemSizeNote),
          photos: newItemPhotos,
        },
        userId
      );

      newItemPhotoUrls.forEach((u) => URL.revokeObjectURL(u));
      setNewItemPhotoUrls([]);
      setNewItemPhotos([]);
      setNewItemName('');
      setNewItemWeight('');
      setNewLines([]);
      setNewItemLength('');
      setNewItemWidth('');
      setNewItemHeight('');
      setNewItemSizeNote('');
      setIsAddingItem(false);
      onUpdated(updated);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Failed to add package';
      setEditError(msg);
    } finally {
      setIsSavingNewItem(false);
    }
  };

  const handleReweigh = (item: ParcelItemWithDetails) => {
    setReweighId(item.id);
    setReweighValue(String(item.reweigh_kg ?? item.remaining_weight_kg ?? ''));
    setEditError(null);
  };

  const saveReweigh = async (item: ParcelItemWithDetails) => {
    const kg = parseFloat(reweighValue);
    if (!kg || kg <= 0) {
      setEditError(strings.pkg.reweighInvalid);
      return;
    }
    setReweighSaving(true);
    try {
      const updated = await repository.updateParcelItemDetails(item.id, { reweigh_kg: Number(kg.toFixed(2)) }, user?.id || crypto.randomUUID());
      setReweighId(null);
      onUpdated(updated);
    } catch (err: unknown) {
      setEditError(err instanceof Error ? err.message : 'Could not save weight');
    } finally {
      setReweighSaving(false);
    }
  };

  const handleStartEditItem = (item: ParcelItemWithDetails) => {
    const mode = editModeOf(item);
    if (mode) {
      openItemEditor(item, mode);
      return;
    }
    if (item.delivered_qty > 0) {
      void showAlert(strings.ui.pdLockedDelivered, { title: strings.ui.pdLockedTitle, tone: 'warning' });
      return;
    }
    if (item.in_transit_qty > 0) {
      void showAlert(strings.ui.pdLockedTransit, { title: strings.ui.pdLockedTitle, tone: 'warning' });
      return;
    }
    if (item.packed_qty > 0) {
      const boxLoc = (item.locations || []).find((l) => l.type === 'box');
      const courierLoc = (item.locations || []).find((l) => l.type === 'courier');
      if (boxLoc) {
        void showAlert(strings.ui.pdLockedInBox(boxLoc.label), { title: strings.ui.pdLockedTitle, tone: 'warning' });
      } else if (courierLoc) {
        void showAlert(strings.ui.pdLockedOnTruck(courierLoc.label), { title: strings.ui.pdLockedTitle, tone: 'warning' });
      } else {
        void showAlert(strings.ui.pdLockedPacked, { title: strings.ui.pdLockedTitle, tone: 'warning' });
      }
      return;
    }
  };

  const openItemEditor = (item: ParcelItemWithDetails, mode: EditMode) => {
    setEditMode(mode);
    setSelectedItemToEdit(item);
    setEditItemName(item.item_name || '');
    setEditRecipientName(item.name_on_parcel || '');
    setEditItemWeight(item.weight_kg ? String(item.weight_kg) : '');
    setEditLines(linesFromContents(item.contents));
    setEditItemLength(item.length_cm ? String(item.length_cm) : '');
    setEditItemWidth(item.width_cm ? String(item.width_cm) : '');
    setEditItemHeight(item.height_cm ? String(item.height_cm) : '');
    setEditItemSizeNote(item.size_note || '');
    setNewPhotos([]);
    newPhotoUrls.forEach((u) => URL.revokeObjectURL(u));
    setNewPhotoUrls([]);
    setEditError(null);
  };

  const handleCancelEditItem = () => {
    newPhotoUrls.forEach((u) => URL.revokeObjectURL(u));
    setNewPhotoUrls([]);
    setNewPhotos([]);
    setSelectedItemToEdit(null);
    setEditError(null);
  };

  const handlePhotoSelect = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = e.target.files;
    if (!files || files.length === 0) return;

    const room = MAX_PHOTOS - (selectedItemToEdit?.photos?.length || 0) - newPhotos.length;
    if (room <= 0) return;
    setIsCompressingPhoto(true);
    try {
      const addedBlobs: Blob[] = [];
      const addedUrls: string[] = [];

      for (let i = 0; i < Math.min(files.length, room); i++) {
        const compressed = await compressPhoto(files[i]);
        addedBlobs.push(compressed);
        addedUrls.push(URL.createObjectURL(compressed));
      }

      setNewPhotos((prev) => [...prev, ...addedBlobs]);
      setNewPhotoUrls((prev) => [...prev, ...addedUrls]);
    } catch (err: unknown) {
      logDevError('Failed to compress photo:', err);
      const msg = err instanceof Error ? err.message : strings.receive.photoCaptureFailed;
      setEditError(msg);
    } finally {
      setIsCompressingPhoto(false);
      if (fileInputRef.current) fileInputRef.current.value = '';
    }
  };

  const handleRemoveNewPhoto = (idx: number) => {
    URL.revokeObjectURL(newPhotoUrls[idx]);
    setNewPhotoUrls((prev) => prev.filter((_, i) => i !== idx));
    setNewPhotos((prev) => prev.filter((_, i) => i !== idx));
  };

  const handleSaveItemEdit = async () => {
    if (!selectedItemToEdit) return;
    const pkgKg = parseFloat(editItemWeight);
    if (!pkgKg || pkgKg <= 0) {
      setEditError(strings.pkg.validationWeight);
      return;
    }
    if (firstIncompleteLine(editLines) >= 0) {
      setEditError(strings.pkg.validationItemName);
      return;
    }

    setIsSavingEdit(true);
    setEditError(null);
    try {
      const userId = user?.id || crypto.randomUUID();

      let subNameId = selectedItemToEdit.sub_name_id;
      const trimmedRecipient = editRecipientName.trim() || parcel.customer?.name || 'Customer';

      if (
        trimmedRecipient !== parcel.customer?.name &&
        trimmedRecipient !== selectedItemToEdit.name_on_parcel
      ) {
        const newSub = await repository.createSubName(parcel.customer_id, trimmedRecipient);
        subNameId = newSub.id;
      }

      const updated = await repository.updateParcelItemDetails(
        selectedItemToEdit.id,
        {
          item_name: editItemName.trim(),
          sub_name_id: subNameId,
          name_on_parcel: trimmedRecipient,
          weight_kg: Number(pkgKg.toFixed(2)),
          contents: linesToInput(editLines),
          ...sizeInput(editItemLength, editItemWidth, editItemHeight, editItemSizeNote),
          new_photos: newPhotos.length > 0 ? newPhotos : undefined,
        },
        userId
      );

      newPhotoUrls.forEach((u) => URL.revokeObjectURL(u));
      setNewPhotoUrls([]);
      setNewPhotos([]);
      setSelectedItemToEdit(null);
      onUpdated(updated);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Failed to update package';
      setEditError(msg);
    } finally {
      setIsSavingEdit(false);
    }
  };

  const D = strings.parcelDetail;
  const status = getParcelStatus(parcel);
  const items = parcel.items || [];
  const customerName = parcel.customer?.name || '';
  // Packages can still be added until the parcel is delivered or flagged for return
  const canAddPackage = !isStaffLocked && !['delivered', 'to_be_returned', 'returned'].includes(parcel.status);
  const showWhere = !['stored', 'to_be_returned', 'returned'].includes(status.tone);

  const cancelAddItem = () => {
    setIsAddingItem(false);
    newItemPhotoUrls.forEach((u) => URL.revokeObjectURL(u));
    setNewItemPhotoUrls([]);
    setNewItemPhotos([]);
    setEditError(null);
  };

  const openDateEditor = () => {
    if (isParcelLocked) {
      void showAlert(D.dateLocked, { title: D.locked, tone: 'warning' });
      return;
    }
    setEditDateValue(formatLocalDate(parcel.received_at) || '');
    setIsEditingDate(true);
  };

  const adminBtn =
    'h-9 px-3 rounded-lg border text-[13px] font-medium flex items-center gap-1.5 transition-colors disabled:opacity-60';

  return (
    <>
      <div className="fixed inset-0 z-50 flex flex-col justify-end md:justify-center md:items-center md:p-6 font-ui">
        <div className="absolute inset-0 bg-slate-950/50 dark:bg-black/80 backdrop-blur-[2px] motion-safe:animate-fade-in" onClick={onClose} aria-hidden />

        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="parcel-detail-title"
          className="relative z-10 w-full md:max-w-[600px] max-h-[94dvh] md:max-h-[88vh] flex flex-col bg-[#F4F5F7] dark:bg-slate-950 rounded-t-2xl md:rounded-xl shadow-2xl dark:ring-1 dark:ring-white/10 overflow-hidden text-slate-800 dark:text-slate-100 motion-safe:animate-sheet-up"
        >
          {/* ---------- Header ---------- */}
          <div className="shrink-0 bg-white dark:bg-slate-900 border-b border-slate-200 dark:border-slate-800">
            <div className="md:hidden mx-auto mt-1.5 h-1 w-8 rounded-full bg-slate-300 dark:bg-slate-700" aria-hidden />
            <div className="flex items-start gap-2 pl-4 pr-1.5 pt-2.5">
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2 min-w-0">
                  <h2 id="parcel-detail-title" className="min-w-0 truncate text-[17px] font-semibold text-slate-900 dark:text-white">
                    {customerName || strings.parcelsList.customerLabel}
                  </h2>
                  <StatusTag tone={status.tone} label={status.label} className="shrink-0" />
                </div>

                {/* Codes + received date */}
                <div className="mt-0.5 flex items-center gap-1.5 text-[13px] text-slate-500 dark:text-slate-400 tabular-nums min-h-[32px]">
                  <span className="font-medium text-slate-700 dark:text-slate-200">{parcel.parcel_code}</span>
                  {parcel.customer?.code && <><span aria-hidden>·</span><span>{parcel.customer.code}</span></>}
                  <span aria-hidden>·</span>
                  {!isEditingDate ? (
                    <button
                      type="button"
                      onClick={openDateEditor}
                      title={isParcelLocked ? D.dateLocked : D.editDate}
                      aria-label={`${formatShortDate(parcel.received_at)}. ${isParcelLocked ? D.dateLocked : D.editDate}`}
                      className="h-8 -my-1 -ml-1 px-1 rounded-md inline-flex items-center gap-1 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors"
                    >
                      <span>{formatShortDate(parcel.received_at)}</span>
                      {isParcelLocked ? (
                        <Lock className="w-3 h-3 text-slate-400" aria-hidden />
                      ) : (
                        <Pencil className="w-3 h-3 text-[#1E75BB] dark:text-[#5BA3DC]" aria-hidden />
                      )}
                    </button>
                  ) : (
                    <span className="inline-flex items-center gap-1">
                      <input
                        type="date"
                        value={editDateValue}
                        max={formatLocalDate(new Date().toISOString())}
                        onChange={(e) => setEditDateValue(e.target.value)}
                        aria-label={D.editDate}
                        className="h-8 px-2 rounded-md border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-[13px] text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-[#1E75BB]/20 focus:border-[#1E75BB]"
                      />
                      <button
                        type="button"
                        onClick={handleSaveDate}
                        disabled={isSavingDate}
                        aria-label={D.saveDate}
                        className="w-8 h-8 rounded-md bg-[#1E75BB] hover:bg-[#165B94] text-white flex items-center justify-center"
                      >
                        {isSavingDate ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Check className="w-4 h-4" />}
                      </button>
                      <button
                        type="button"
                        onClick={() => setIsEditingDate(false)}
                        aria-label={D.cancel}
                        className="w-8 h-8 rounded-md text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800 flex items-center justify-center"
                      >
                        <X className="w-4 h-4" />
                      </button>
                    </span>
                  )}
                </div>
              </div>
              <button
                type="button"
                onClick={onClose}
                aria-label={D.close}
                className="w-9 h-9 shrink-0 rounded-md flex items-center justify-center text-slate-400 hover:text-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 dark:hover:text-white transition-colors"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            {/* Totals */}
            <dl className="grid grid-cols-3 mx-4 mt-2 mb-3 rounded-lg border border-slate-200 dark:border-slate-800 divide-x divide-slate-200 dark:divide-slate-800">
              {[
                [D.packages, items.length.toLocaleString('en-US')],
                [strings.pkg.itemsShort, items.reduce((n, it) => n + it.contents.reduce((m, c) => m + c.qty, 0), 0).toLocaleString('en-US')],
                [D.weight, formatKg(parcel.total_weight_kg)],
              ].map(([label, value]) => (
                <div key={label} className="px-3 py-1.5 min-w-0">
                  <dt className="text-[11px] text-slate-500 dark:text-slate-400">{label}</dt>
                  <dd className="text-sm font-semibold text-slate-900 dark:text-white tabular-nums truncate">{value}</dd>
                </div>
              ))}
            </dl>
          </div>

          {/* ---------- Body ---------- */}
          <div className="flex-1 min-h-0 overflow-y-auto overscroll-contain px-3 py-3 md:px-4 space-y-2">
            {editError && !selectedItemToEdit && !isAddingItem && (
              <div role="alert" className="flex items-start gap-2 px-3 py-2 rounded-lg bg-red-50 dark:bg-red-950/40 text-[13px] text-red-700 dark:text-red-300">
                <AlertCircle className="w-4 h-4 mt-px shrink-0" aria-hidden />
                <span>{editError}</span>
              </div>
            )}

            {/* Staff notices */}
            {isStaff && (isToBeReturned || isReturned) && (
              <div
                className={`flex items-center gap-2 px-3 py-2 rounded-lg text-[13px] ${
                  isToBeReturned
                    ? 'bg-orange-50 text-orange-800 dark:bg-orange-950/40 dark:text-orange-300'
                    : 'bg-slate-200/70 text-slate-700 dark:bg-slate-800 dark:text-slate-300'
                }`}
              >
                <Lock className="w-4 h-4 shrink-0" aria-hidden />
                <span>{isToBeReturned ? strings.parcelsList.toBeReturnedNotice : strings.parcelsList.returnedNotice}</span>
              </div>
            )}

            {/* Admin: change status */}
            {isAdmin && (isStoredOnly || isToBeReturned || isReturned) && (
              <section className="rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-3">
                <h3 className="text-xs font-medium text-slate-500 dark:text-slate-400 mb-2">{strings.parcelsList.adminStatusControlsTitle}</h3>
                <div className="flex flex-wrap items-center gap-2">
                  {isStoredOnly && (
                    <button
                      type="button"
                      onClick={() => handleAdminChangeStatus('to_be_returned', 'Flagged as To Be Returned by Admin')}
                      disabled={isUpdatingStatus}
                      className={`${adminBtn} border-orange-300 text-orange-700 hover:bg-orange-50 dark:border-orange-800 dark:text-orange-300 dark:hover:bg-orange-950/40`}
                    >
                      <RotateCcw className="w-3.5 h-3.5" />
                      {strings.parcelsList.adminSetToBeReturned}
                    </button>
                  )}
                  {(isStoredOnly || parcel.status === 'to_be_returned') && (
                    <button
                      type="button"
                      onClick={() => handleAdminChangeStatus('returned', 'Flagged as Returned by Admin')}
                      disabled={isUpdatingStatus}
                      className={`${adminBtn} border-slate-300 text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-200 dark:hover:bg-slate-800`}
                    >
                      <CheckCircle2 className="w-3.5 h-3.5" />
                      {strings.parcelsList.adminSetReturned}
                    </button>
                  )}
                  {(parcel.status === 'to_be_returned' || parcel.status === 'returned') && (
                    <button
                      type="button"
                      onClick={() => handleAdminChangeStatus('stored', 'Reverted back to stored warehouse stock by Admin')}
                      disabled={isUpdatingStatus}
                      className={`${adminBtn} border-[#1E75BB]/40 text-[#1E75BB] hover:bg-[#E8F1FA] dark:text-[#5BA3DC] dark:hover:bg-[#1E75BB]/10`}
                    >
                      {strings.parcelsList.adminRevertToStored}
                    </button>
                  )}
                  {isUpdatingStatus && <Loader2 className="w-4 h-4 animate-spin text-slate-400" aria-hidden />}
                </div>
              </section>
            )}

            {/* Packages */}
            {items.map((it) => {
              if (selectedItemToEdit?.id === it.id) {
                return (
                  <ItemForm
                    key={it.id}
                    title={D.editPackage(it.item_index)}
                    mode={editMode}
                    moved={Object.fromEntries(it.contents.map((c) => [c.id, editMode === 'safe' ? c.qty - c.stored_qty : 0]))}
                    onRemove={editMode === 'full' && items.length > 1 ? handleRemovePackage : undefined}
                    customerName={customerName}
                    itemName={editItemName} setItemName={setEditItemName}
                    recipient={editRecipientName} setRecipient={setEditRecipientName}
                    kg={editItemWeight} setKg={setEditItemWeight}
                    lines={editLines} setLines={setEditLines}
                    l={editItemLength} setL={setEditItemLength}
                    w={editItemWidth} setW={setEditItemWidth}
                    h={editItemHeight} setH={setEditItemHeight}
                    note={editItemSizeNote} setNote={setEditItemSizeNote}
                    existingPhotos={(it.photos || []).map((ph) => ({ id: ph.id, url: ph.url, thumb: ph.thumbnail_url || ph.url }))}
                    onOpenPhoto={handleOpenLightbox}
                    onDeleteExisting={(id) => handleDeleteExistingPhoto(id)}
                    newUrls={newPhotoUrls}
                    onRemoveNew={handleRemoveNewPhoto}
                    onPick={handlePhotoSelect}
                    fileRef={fileInputRef}
                    compressing={isCompressingPhoto}
                    saving={isSavingEdit}
                    error={editError}
                    onSave={handleSaveItemEdit}
                    onCancel={handleCancelEditItem}
                  />
                );
              }

              const isLocked = editModeOf(it) === null;
              const photoUrls = it.photo_urls || [];
              const thumbs = it.thumbnail_urls || [];
              const title = packageLabel(it);
              const otherName = it.name_on_parcel && it.name_on_parcel !== customerName ? it.name_on_parcel : '';
              const size = it.size_note || (it.length_cm > 0 ? `${it.length_cm}×${it.width_cm}×${it.height_cm} cm` : '');

              return (
                <article
                  key={it.id}
                  className="rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-2.5 flex gap-3"
                >
                  {/* Photo */}
                  {photoUrls.length > 0 ? (
                    <button
                      type="button"
                      onClick={() => handleOpenLightbox(photoUrls[0])}
                      aria-label={D.viewPhotos(photoUrls.length)}
                      className="relative w-14 h-14 shrink-0 rounded-md overflow-hidden bg-slate-100 dark:bg-slate-800 ring-1 ring-slate-200 dark:ring-slate-700"
                    >
                      <img src={thumbs[0] || photoUrls[0]} alt="" loading="lazy" className="w-full h-full object-cover" />
                      {photoUrls.length > 1 && (
                        <span className="absolute bottom-0 right-0 px-1 h-4 rounded-tl bg-slate-900/75 text-white text-[10px] font-semibold tabular-nums flex items-center">
                          +{photoUrls.length - 1}
                        </span>
                      )}
                    </button>
                  ) : (
                    <div className="w-14 h-14 shrink-0 rounded-md border border-dashed border-slate-300 dark:border-slate-700 flex items-center justify-center text-slate-300 dark:text-slate-600" aria-hidden>
                      <ImageOff className="w-4 h-4" />
                    </div>
                  )}

                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2">
                      <span className="shrink-0 w-5 h-5 rounded bg-slate-100 dark:bg-slate-800 text-[11px] font-semibold text-slate-600 dark:text-slate-300 tabular-nums flex items-center justify-center">
                        {it.item_index}
                      </span>
                      <h3 className="min-w-0 flex-1 truncate text-sm font-medium text-slate-900 dark:text-white" title={title}>
                        {title}
                      </h3>
                      {isLocked ? (
                        <span title={D.lockedHint} className="shrink-0 inline-flex items-center gap-1 text-xs text-slate-400">
                          <Lock className="w-3 h-3" aria-hidden />
                          {D.locked}
                        </span>
                      ) : (
                        <button
                          type="button"
                          onClick={() => handleStartEditItem(it)}
                          className="shrink-0 -my-1 h-8 px-2 rounded-md inline-flex items-center gap-1 text-[13px] font-medium text-[#1E75BB] dark:text-[#5BA3DC] hover:bg-[#E8F1FA] dark:hover:bg-[#1E75BB]/15 transition-colors"
                        >
                          <Pencil className="w-3.5 h-3.5" aria-hidden />
                          {D.edit}
                        </button>
                      )}
                    </div>

                    <p className="mt-1 text-xs text-slate-500 dark:text-slate-400 tabular-nums">
                      <span className="font-semibold text-slate-800 dark:text-slate-100">{formatKg(it.weight_kg)}</span>
                      {size && <> · {size}</>}
                      {it.contents.length > 0 && <> · {strings.pkg.itemsN(it.contents.reduce((n, c) => n + c.qty, 0))}</>}
                    </p>
                    <PackageContentsList item={it} />
                    {otherName && (
                      <p className="text-xs text-slate-500 dark:text-slate-400 truncate">{D.forName(otherName)}</p>
                    )}

                    {/* Where the pieces are (only useful once some have left the shelf) */}
                    {showWhere && <div className="mt-1.5 flex flex-wrap gap-1">
                      {it.stored_qty > 0 && (
                        <span className={`inline-flex items-center h-5 px-1.5 rounded-[3px] text-[11px] font-medium tabular-nums ${STATUS_STYLE.stored.tag}`}>
                          {D.stored}
                          {it.opened && <> · {strings.pkg.left(formatKg(it.remaining_weight_kg))}</>}
                          {it.opened && it.reweigh_kg != null && <> · {strings.pkg.reweighed(formatKg(it.reweigh_kg))}</>}
                        </span>
                      )}
                      {(it.locations || []).map((loc, li) => {
                        const tone: StatusTone =
                          loc.status === 'in_transit' ? 'in_transit'
                          : loc.status === 'in_ygn' ? 'in_ygn'
                          : loc.status === 'delivered' ? 'delivered'
                          : loc.type === 'courier' ? 'loading' : 'packed';
                        const word =
                          tone === 'in_transit' ? D.inTransit : tone === 'in_ygn' ? D.inYgn : tone === 'delivered' ? D.delivered : tone === 'loading' ? D.loading : D.packed;
                        return (
                          <span
                            key={li}
                            title={loc.label}
                            className={`inline-flex items-center h-5 px-1.5 rounded-[3px] text-[11px] font-medium tabular-nums max-w-full ${STATUS_STYLE[tone].tag}`}
                          >
                            <span className="shrink-0">{loc.content_name !== undefined ? `${loc.qty} × ${loc.content_name || strings.pkg.itemName}` : it.opened ? strings.pkg.restOfPackage : strings.pkg.wholePackage} · {word}</span>
                            <span className="ml-1 opacity-70 truncate">· {loc.label}</span>
                          </span>
                        );
                      })}
                    </div>}
                    {reweighId === it.id ? (
                      <div className="mt-1.5 flex items-center gap-1.5">
                        <label className="sr-only" htmlFor={`rw-${it.id}`}>{strings.pkg.reweighLabel}</label>
                        <div className="flex items-center h-9 w-32 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 focus-within:ring-2 focus-within:ring-[#1E75BB]/20 focus-within:border-[#1E75BB]">
                          <input
                            id={`rw-${it.id}`}
                            type="text"
                            inputMode="decimal"
                            autoFocus
                            value={reweighValue}
                            onChange={(e) => {
                              const v = e.target.value.replace(',', '.');
                              if (KG_RE.test(v)) setReweighValue(v);
                            }}
                            onKeyDown={(e) => e.key === 'Enter' && saveReweigh(it)}
                            className="min-w-0 flex-1 h-full pl-2.5 bg-transparent text-base md:text-sm font-medium tabular-nums focus:outline-none"
                          />
                          <span className="px-2 text-xs text-slate-400">kg</span>
                        </div>
                        <button type="button" onClick={() => saveReweigh(it)} disabled={reweighSaving} aria-label={D.save}
                          className="w-9 h-9 rounded-lg bg-[#1E75BB] hover:bg-[#165B94] text-white flex items-center justify-center disabled:opacity-70">
                          {reweighSaving ? <Loader2 className="w-4 h-4 animate-spin" /> : <Check className="w-4 h-4" />}
                        </button>
                        <button type="button" onClick={() => setReweighId(null)} aria-label={D.cancel}
                          className="w-9 h-9 rounded-lg flex items-center justify-center text-slate-400 hover:text-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800">
                          <X className="w-4 h-4" />
                        </button>
                      </div>
                    ) : it.opened && it.stored_qty > 0 && !isStaffLocked && (
                      <button
                        type="button"
                        onClick={() => handleReweigh(it)}
                        className="mt-0.5 -ml-1.5 h-8 px-1.5 rounded-md inline-flex items-center gap-1 text-[13px] font-medium text-[#1E75BB] dark:text-[#5BA3DC] hover:bg-[#E8F1FA] dark:hover:bg-[#1E75BB]/15"
                      >
                        <Scale className="w-3.5 h-3.5" aria-hidden />
                        {strings.pkg.reweigh}
                      </button>
                    )}
                  </div>
                </article>
              );
            })}

            {isAddingItem ? (
              <ItemForm
                title={D.newPackage(items.length + 1)}
                customerName={customerName}
                itemName={newItemName} setItemName={setNewItemName}
                recipient={newItemRecipient} setRecipient={setNewItemRecipient}
                kg={newItemWeight} setKg={setNewItemWeight}
                lines={newLines} setLines={setNewLines}
                l={newItemLength} setL={setNewItemLength}
                w={newItemWidth} setW={setNewItemWidth}
                h={newItemHeight} setH={setNewItemHeight}
                note={newItemSizeNote} setNote={setNewItemSizeNote}
                existingPhotos={[]}
                onOpenPhoto={() => undefined}
                onDeleteExisting={() => undefined}
                newUrls={newItemPhotoUrls}
                onRemoveNew={handleRemoveNewItemPhoto}
                onPick={handleNewItemPhotoSelect}
                fileRef={newItemFileInputRef}
                compressing={isCompressingNewItemPhoto}
                saving={isSavingNewItem}
                error={editError}
                onSave={handleSaveNewItem}
                onCancel={cancelAddItem}
              />
            ) : (
              canAddPackage && !selectedItemToEdit && (
                <button
                  type="button"
                  onClick={() => {
                    setNewItemRecipient(customerName);
                    setEditError(null);
                    setIsAddingItem(true);
                  }}
                  className="w-full h-10 rounded-lg border border-dashed border-[#1E75BB]/40 dark:border-[#2D8AD1]/40 text-[13px] font-medium text-[#1E75BB] dark:text-[#5BA3DC] hover:border-[#1E75BB] hover:bg-[#E8F1FA]/60 dark:hover:bg-[#1E75BB]/10 flex items-center justify-center gap-1.5 transition-colors"
                >
                  <Plus className="w-4 h-4" />
                  {D.addPackage}
                </button>
              )
            )}
          </div>

          {/* ---------- Footer ---------- */}
          <div className="shrink-0 bg-white dark:bg-slate-900 border-t border-slate-200 dark:border-slate-800 px-3 md:px-4 pt-2 pb-[max(0.5rem,env(safe-area-inset-bottom))] flex items-center gap-2">
            {isStaff && isToBeReturned ? (
              <button
                type="button"
                onClick={handleStaffMarkAsReturned}
                disabled={isUpdatingStatus}
                className="h-10 px-4 rounded-lg bg-orange-600 hover:bg-orange-700 text-white text-sm font-semibold flex items-center gap-2 transition-colors disabled:opacity-70"
              >
                {isUpdatingStatus ? <Loader2 className="w-4 h-4 animate-spin" /> : <RotateCcw className="w-4 h-4" />}
                {strings.parcelsList.markAsReturnedButton}
              </button>
            ) : isStaff && isReturned ? (
              <span className="inline-flex items-center gap-1.5 text-[13px] text-slate-500 dark:text-slate-400">
                <CheckCircle2 className="w-4 h-4" aria-hidden />
                {D.returnedDone}
              </span>
            ) : parcel.breakdown.locations.length > 0 || parcel.status === 'delivered' ? (
              // Something is packed, on a truck or delivered: the parcel can't be deleted
              <span />
            ) : (
              <button
                type="button"
                onClick={handleInitiateDeleteParcel}
                className="h-10 px-3 rounded-lg text-[13px] font-medium text-red-500 hover:text-red-600 hover:bg-red-50 dark:text-red-400 dark:hover:bg-red-950/40 flex items-center gap-1.5 transition-colors"
              >
                <Trash2 className="w-4 h-4" />
                {strings.parcelsList.deleteParcelButton}
              </button>
            )}
            <button
              type="button"
              onClick={() => setShowVoucherModal(true)}
              className="ml-auto h-10 px-4 rounded-lg border border-slate-300 dark:border-slate-700 text-sm font-medium text-slate-800 dark:text-slate-100 hover:bg-slate-50 dark:hover:bg-slate-800 flex items-center gap-2 transition-colors"
            >
              <Share2 className="w-4 h-4 text-[#1E75BB] dark:text-[#5BA3DC]" />
              {D.voucher}
            </button>
          </div>
        </div>
      </div>

      {/* Delete confirmation */}
      {showDeleteConfirm && (
        <div className="fixed inset-0 z-[65] flex items-center justify-center p-4 font-ui">
          <div className="absolute inset-0 bg-slate-950/50 dark:bg-black/80 backdrop-blur-[2px] motion-safe:animate-fade-in" onClick={() => !isDeletingParcel && setShowDeleteConfirm(false)} aria-hidden />
          <div
            role="alertdialog"
            aria-modal="true"
            aria-labelledby="delete-parcel-title"
            className="relative w-full max-w-sm bg-white dark:bg-slate-900 rounded-xl shadow-2xl dark:ring-1 dark:ring-white/10 p-4 text-slate-800 dark:text-slate-100 motion-safe:animate-sheet-up"
          >
            <h3 id="delete-parcel-title" className="text-base font-semibold text-slate-900 dark:text-white">
              {strings.parcelsList.deleteParcelConfirmTitle}
            </h3>
            <p className="mt-1 text-[13px] text-slate-600 dark:text-slate-300">
              {strings.parcelsList.deleteParcelConfirmMsg(parcel.parcel_code)}
            </p>

            {isSoleParcelForCustomer && (
              <label className="mt-3 flex items-start gap-2.5 p-2.5 rounded-lg bg-slate-50 dark:bg-slate-800 cursor-pointer select-none">
                <input
                  type="checkbox"
                  checked={alsoDeleteCustomer}
                  onChange={(e) => setAlsoDeleteCustomer(e.target.checked)}
                  className="mt-0.5 w-4 h-4 rounded accent-red-600"
                />
                <span className="text-[13px]">
                  {strings.parcelsList.alsoDeleteCustomerOption(customerName || 'Customer', parcel.customer?.code || '')}
                  <span className="block text-xs text-slate-500 dark:text-slate-400">{D.noOtherParcels}</span>
                </span>
              </label>
            )}

            <div className="mt-4 flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setShowDeleteConfirm(false)}
                disabled={isDeletingParcel}
                className="h-10 px-4 rounded-lg border border-slate-300 dark:border-slate-700 text-sm font-medium hover:bg-slate-50 dark:hover:bg-slate-800"
              >
                {strings.common.cancel}
              </button>
              <button
                type="button"
                onClick={handleConfirmDeleteParcel}
                disabled={isDeletingParcel}
                className="h-10 px-4 rounded-lg bg-red-600 hover:bg-red-700 text-white text-sm font-semibold flex items-center gap-1.5 disabled:opacity-70"
              >
                {isDeletingParcel && <Loader2 className="w-4 h-4 animate-spin" />}
                {strings.parcelsList.deleteParcelButton}
              </button>
            </div>
          </div>
        </div>
      )}

      {lightboxIndex !== null && allParcelPhotos.length > 0 && (
        <PhotoLightbox
          photos={allParcelPhotos}
          initialIndex={lightboxIndex}
          onClose={() => setLightboxIndex(null)}
          onDeletePhoto={isStoredOnly ? (photoId) => handleDeleteExistingPhoto(photoId, true) : undefined}
          onTagPhoto={isStaffLocked ? undefined : async (photoId, contentId) => {
            await repository.setParcelPhotoContent(photoId, contentId);
            const fresh = await repository.getParcelById(parcel.id);
            if (fresh) onUpdated(fresh);
          }}
        />
      )}

      {showVoucherModal && (
        <ParcelVoucherModal
          parcel={parcel}
          fallbackStaffName={parcel.created_by === user?.id ? user?.name : undefined}
          onClose={() => setShowVoucherModal(false)}
        />
      )}
    </>
  );
};

/* ---------- Add / edit package form (same look as the Receive form) ---------- */
type EditMode = 'full' | 'safe' | 'text';

interface ItemFormProps {
  title: string;
  /** full = everything; safe = weight + moved items locked; text = names, size and photos only */
  mode?: EditMode;
  moved?: Record<string, number>;
  onRemove?: () => void;
  customerName: string;
  itemName: string; setItemName: (v: string) => void;
  recipient: string; setRecipient: (v: string) => void;
  kg: string; setKg: (v: string) => void;
  lines: ContentLineForm[]; setLines: (v: ContentLineForm[]) => void;
  l: string; setL: (v: string) => void;
  w: string; setW: (v: string) => void;
  h: string; setH: (v: string) => void;
  note: string; setNote: (v: string) => void;
  existingPhotos: { id: string; url: string; thumb: string }[];
  onOpenPhoto: (url: string) => void;
  onDeleteExisting: (id: string) => void;
  newUrls: string[];
  onRemoveNew: (idx: number) => void;
  onPick: (e: React.ChangeEvent<HTMLInputElement>) => void;
  fileRef: React.RefObject<PhotoInputHandle | null>;
  compressing: boolean;
  saving: boolean;
  error: string | null;
  onSave: () => void;
  onCancel: () => void;
}

const ItemForm: React.FC<ItemFormProps> = (f) => {
  const R = strings.receive;
  const D = strings.parcelDetail;
  const [custom, setCustom] = useState(() => !!f.recipient.trim() && f.recipient.trim() !== f.customerName);
  const nameRef = useRef<HTMLInputElement>(null);
  const P = strings.pkg;
  const photoCount = f.existingPhotos.length + f.newUrls.length;
  const weightLocked = (f.mode || 'full') !== 'full';
  const num = (set: (v: string) => void, re: RegExp) => (e: React.ChangeEvent<HTMLInputElement>) => {
    const v = e.target.value.replace(',', '.');
    if (re.test(v)) set(v);
  };
  const errorField =
    f.error === P.validationWeight ? 'weight' : f.error === P.validationItemName ? 'line' : f.error ? 'other' : null;
  const box = (invalid: boolean, locked = false) =>
    `flex items-center h-10 rounded-lg border ${locked ? 'bg-slate-100 dark:bg-slate-800' : 'bg-white dark:bg-slate-900'} focus-within:ring-2 focus-within:ring-[#1E75BB]/20 focus-within:border-[#1E75BB] ${fieldBorder(invalid)}`;
  const numInput =
    'no-spin min-w-0 flex-1 h-full bg-transparent text-base md:text-sm font-medium tabular-nums text-slate-900 dark:text-slate-100 placeholder:text-slate-400 placeholder:font-normal focus:outline-none';

  return (
    <div className="rounded-lg border border-l-[3px] border-slate-200 border-l-[#1E75BB] dark:border-slate-800 dark:border-l-[#2D8AD1] bg-white dark:bg-slate-900">
      <div className="flex items-center pl-3 pr-1 h-9">
        <h3 className="flex-1 text-[11px] font-semibold uppercase tracking-[0.06em] text-[#1E75BB] dark:text-[#5BA3DC]">{f.title}</h3>
        <button
          type="button"
          onClick={f.onCancel}
          aria-label={D.cancel}
          className="w-8 h-8 rounded-md flex items-center justify-center text-slate-400 hover:text-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800"
        >
          <X className="w-4 h-4" />
        </button>
      </div>

      <div className="px-3 pb-3 space-y-3">
        <div className="grid gap-3 md:grid-cols-2">
          <div className="min-w-0">
            <label className={fieldLabel}>
              {strings.pkg.nameLabel}
              <input
                type="text"
                value={f.itemName}
                onChange={(e) => f.setItemName(e.target.value)}
                placeholder={strings.pkg.namePlaceholder}
                maxLength={80}
                autoComplete="off"
                className={`${fieldInput} ${fieldBorder(false)} mt-1 font-normal`}
              />
            </label>
          </div>

          {/* Name on parcel: one box */}
          <div className="min-w-0">
            <span className={fieldLabel}>{R.nameOnParcelLabel}</span>
            <div className={`${box(false)} ${custom ? '' : 'bg-slate-50 dark:bg-slate-800/60'}`}>
              {custom ? (
                <>
                  <input
                    ref={nameRef}
                    type="text"
                    aria-label={R.nameOnParcelLabel}
                    value={f.recipient}
                    onChange={(e) => f.setRecipient(e.target.value)}
                    placeholder={R.differentNamePlaceholder}
                    maxLength={80}
                    autoComplete="off"
                    className="min-w-0 flex-1 h-full pl-3 bg-transparent text-base md:text-sm text-slate-900 dark:text-slate-100 placeholder:text-slate-400 focus:outline-none"
                  />
                  <button
                    type="button"
                    onClick={() => {
                      setCustom(false);
                      f.setRecipient(f.customerName);
                    }}
                    aria-label={R.useCustomerName}
                    className="w-9 h-full shrink-0 flex items-center justify-center text-slate-400 hover:text-slate-700"
                  >
                    <X className="w-4 h-4" />
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  onClick={() => {
                    setCustom(true);
                    f.setRecipient('');
                    setTimeout(() => nameRef.current?.focus(), 0);
                  }}
                  className="w-full h-full pl-3 pr-2 flex items-center gap-2 text-left focus:outline-none"
                >
                  <span className="min-w-0 flex-1 truncate text-base md:text-sm text-slate-700 dark:text-slate-200">{f.customerName}</span>
                  <span className="shrink-0 inline-flex items-center gap-1 h-7 px-2 rounded-md text-[13px] font-medium text-[#1E75BB] dark:text-[#5BA3DC] hover:bg-[#E8F1FA] dark:hover:bg-[#1E75BB]/15">
                    <Pencil className="w-3.5 h-3.5" aria-hidden />
                    {R.differentName}
                  </span>
                </button>
              )}
            </div>
          </div>
        </div>

        <div className="grid grid-cols-[minmax(0,2fr)_minmax(0,3fr)] gap-3">
          <div className="min-w-0">
            <span className={fieldLabel}>{P.weightLabel}<RequiredMark /></span>
            <div className={box(errorField === 'weight', weightLocked)}>
              <input type="text" inputMode="decimal" aria-label={P.weightLabel} value={f.kg} onChange={num(f.setKg, KG_RE)} placeholder="0.00"
                readOnly={weightLocked} title={weightLocked ? P.weightLockedHint : undefined}
                className={`${numInput} pl-3 ${weightLocked ? 'text-slate-500 dark:text-slate-400' : ''}`} />
              <span className="px-2.5 text-xs text-slate-400 select-none">kg</span>
            </div>
          </div>
          <SizeField l={f.l} w={f.w} h={f.h} note={f.note}
            onChange={(k, v) => ({ l: f.setL, w: f.setW, h: f.setH, note: f.setNote })[k](v)} />
        </div>
        {errorField === 'weight' && <p className="-mt-2 text-xs text-red-600 dark:text-red-400">{f.error}</p>}
        {weightLocked && <p className="-mt-2 text-xs text-slate-500 dark:text-slate-400">{P.weightLockedHint}</p>}

        <ContentsEditor
          idBase={`pd-${f.title.replace(/\W+/g, '-')}`}
          lines={f.lines}
          onChange={f.setLines}
          packageKg={parseFloat(f.kg) || 0}
          invalidLine={errorField === 'line' ? firstIncompleteLine(f.lines) : -1}
          moved={f.moved}
          readOnly={f.mode === 'text'}
        />

        <div>
          <div className="min-w-0">
            <span className={fieldLabel}>
              {D.photos}
              {photoCount > 0 && <span className="ml-1 text-slate-400 tabular-nums">{photoCount}/{MAX_PHOTOS}</span>}
            </span>
            <div className="flex flex-wrap items-center gap-1.5">
              {f.existingPhotos.map((ph, i) => (
                <div key={ph.id || i} className="relative w-10 h-10 rounded-md overflow-hidden ring-1 ring-slate-200 dark:ring-slate-700 bg-slate-100 dark:bg-slate-800">
                  <img src={ph.thumb} alt={`Photo ${i + 1}`} loading="lazy" onClick={() => f.onOpenPhoto(ph.url)} className="w-full h-full object-cover cursor-pointer" />
                  {ph.id && (
                    <button type="button" onClick={() => f.onDeleteExisting(ph.id)} aria-label={R.removePhoto(i + 1)}
                      className="absolute -top-px -right-px w-[18px] h-[18px] flex items-center justify-center bg-slate-900/70 hover:bg-red-600 text-white rounded-bl-md after:absolute after:-inset-2 after:content-['']">
                      <X className="w-3 h-3" />
                    </button>
                  )}
                </div>
              ))}
              {f.newUrls.map((url, i) => (
                <div key={url} className="relative w-10 h-10 rounded-md overflow-hidden ring-2 ring-[#1E75BB]/50 bg-slate-100">
                  <img src={url} alt={`New photo ${i + 1}`} className="w-full h-full object-cover" />
                  <button type="button" onClick={() => f.onRemoveNew(i)} aria-label={R.removePhoto(f.existingPhotos.length + i + 1)}
                    className="absolute -top-px -right-px w-[18px] h-[18px] flex items-center justify-center bg-slate-900/70 hover:bg-red-600 text-white rounded-bl-md after:absolute after:-inset-2 after:content-['']">
                    <X className="w-3 h-3" />
                  </button>
                </div>
              ))}
              {photoCount < MAX_PHOTOS && (
                <button
                  type="button"
                  onClick={() => f.fileRef.current?.click()}
                  disabled={f.compressing}
                  aria-label={R.addPhoto}
                  className={`h-10 rounded-md border border-dashed border-slate-300 dark:border-slate-600 hover:border-[#1E75BB] hover:text-[#1E75BB] text-slate-500 dark:text-slate-400 flex items-center justify-center gap-1.5 transition-colors disabled:opacity-60 ${photoCount ? 'w-10' : 'px-3'}`}
                >
                  {f.compressing ? <Loader2 className="w-4 h-4 animate-spin" /> : <Camera className="w-4 h-4" />}
                  {!photoCount && <span className="text-[13px]">{R.addPhoto}</span>}
                </button>
              )}
              <PhotoInput ref={f.fileRef} onChange={f.onPick} />
            </div>
          </div>
        </div>

        {errorField === 'other' && (
          <p role="alert" className="text-xs text-red-600 dark:text-red-400">{f.error}</p>
        )}

        <div className="flex justify-end gap-2 pt-0.5">
          {f.onRemove && (
            <button type="button" onClick={f.onRemove} disabled={f.saving}
              className="mr-auto h-9 px-2.5 rounded-lg inline-flex items-center gap-1.5 text-[13px] font-medium text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/40 disabled:opacity-60">
              <Trash2 className="w-3.5 h-3.5" aria-hidden />
              {P.removePackage}
            </button>
          )}
          <button type="button" onClick={f.onCancel} className="h-9 px-3.5 rounded-lg text-[13px] font-medium text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800">
            {D.cancel}
          </button>
          <button
            type="button"
            onClick={f.onSave}
            disabled={f.saving}
            className="h-9 min-w-[88px] px-4 rounded-lg bg-[#1E75BB] hover:bg-[#165B94] text-white text-[13px] font-semibold flex items-center justify-center gap-1.5 disabled:opacity-70"
          >
            {f.saving && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
            {D.save}
          </button>
        </div>
      </div>
    </div>
  );
};
