import React, { useState, useEffect, useMemo, useCallback, useRef } from 'react';
import { useRepository, Customer, CustomerSubName } from '../data';
import { useAuth } from '../context/AuthContext';
import { strings } from '../strings';
import { getTodayIsoDate, isFutureDate } from '../utils/date';
import { logDevError } from '../utils/logger';
import { PackageCard, PackageFormData } from './PackageCard';
import { CustomerPickerModal } from './CustomerPickerModal';
import { SimilarCustomerModal } from './SimilarCustomerModal';
import { Calendar, AlertCircle, Plus, Loader2, Check, X, BookUser, UserPlus, ChevronDown } from 'lucide-react';
import { formatKg, formatPkgs, formatShortDate } from '../utils/format';
import { firstIncompleteLine, linesToInput } from './ContentsEditor';
import { fieldLabel, fieldBorder, RequiredMark, sizeInput } from './PackageCard';

const createEmptyPackage = (): PackageFormData => ({
  id: crypto.randomUUID(),
  item_name: '',
  is_custom_name: false,
  custom_name: '',
  sub_name_id: null,
  weight_kg: '',
  contents: [],
  length_cm: '',
  width_cm: '',
  height_cm: '',
  size_note: '',
  photos: [],
  photoUrls: [],
  photoTags: [],
});

const INVALID_PREFIXES = ['daw', 'ko', 'ma', 'u', 'mg', 'mr', 'ms', 'mrs'];

interface ReceiveSheetProps {
  isOpen: boolean;
  onClose: () => void;
  onSuccess: () => void;
}

export const ReceiveSheet: React.FC<ReceiveSheetProps> = ({ isOpen, onClose, onSuccess }) => {
  const repository = useRepository();
  const { user } = useAuth();

  // State: Customer
  const [customers, setCustomers] = useState<Customer[]>([]);
  const [selectedCustomer, setSelectedCustomer] = useState<Customer | null>(null);
  const [customerNameInput, setCustomerNameInput] = useState<string>('');
  const [isCustomerModalOpen, setIsCustomerModalOpen] = useState(false);
  const [showLiveSuggestions, setShowLiveSuggestions] = useState(false);
  const customerInputRef = useRef<HTMLInputElement>(null);
  const suggestionsRef = useRef<HTMLDivElement>(null);

  // State: Similar Customer Check
  const [similarMatches, setSimilarMatches] = useState<Customer[]>([]);
  const [isSimilarModalOpen, setIsSimilarModalOpen] = useState(false);
  const [hasConfirmedSimilar, setHasConfirmedSimilar] = useState(false);
  const [pendingPhone, setPendingPhone] = useState<string | undefined>(undefined);

  // State: Date received
  const [dateReceived, setDateReceived] = useState<string>(getTodayIsoDate());
  const [dateError, setDateError] = useState<string | null>(null);
  const dateInputRef = useRef<HTMLInputElement>(null);

  // State: Packages
  const [packages, setPackages] = useState<PackageFormData[]>([createEmptyPackage()]);
  const [activePackageId, setActivePackageId] = useState<string>(packages[0].id);
  const [packageErrors, setPackageErrors] = useState<Record<string, string>>({});

  // State: Submission
  const [isSaving, setIsSaving] = useState(false);
  const [globalError, setGlobalError] = useState<string | null>(null);
  const [customerError, setCustomerError] = useState<string | null>(null);
  const [highlightIndex, setHighlightIndex] = useState(-1);

  // Load existing customers
  const loadCustomers = useCallback(async () => {
    try {
      const list = await repository.getCustomers();
      setCustomers(list);
    } catch (err) {
      logDevError('Failed to load customers:', err);
    }
  }, [repository]);

  useEffect(() => {
    if (isOpen) {
      loadCustomers();
    }
  }, [isOpen, loadCustomers]);

  // Reset form when sheet opens
  useEffect(() => {
    if (isOpen) {
      setSelectedCustomer(null);
      setCustomerNameInput('');
      setDateReceived(getTodayIsoDate());
      setDateError(null);
      setPackages([createEmptyPackage()]);
      setPackageErrors({});
      setGlobalError(null);
      setCustomerError(null);
      setHasConfirmedSimilar(false);
      setPendingPhone(undefined);
    }
  }, [isOpen]);

  // Close live suggestions on outside click
  useEffect(() => {
    const handleClickOutside = (e: MouseEvent) => {
      if (
        suggestionsRef.current &&
        !suggestionsRef.current.contains(e.target as Node) &&
        customerInputRef.current &&
        !customerInputRef.current.contains(e.target as Node)
      ) {
        setShowLiveSuggestions(false);
      }
    };
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, []);

  // Filter matching customers as user types
  const liveCustomerMatches = useMemo(() => {
    const q = customerNameInput.trim().toLowerCase();
    if (!q || selectedCustomer?.name.toLowerCase() === q) return [];
    return customers
      .filter(
        (c) =>
          c.name.toLowerCase().includes(q) ||
          c.code.toLowerCase().includes(q) ||
          (c.phone && c.phone.toLowerCase().includes(q))
      )
      .slice(0, 5);
  }, [customers, customerNameInput, selectedCustomer]);

  // Date change handler
  const handleDateChange = (val: string) => {
    setDateReceived(val);
    if (isFutureDate(val)) {
      setDateError(strings.receive.futureDateError);
    } else {
      setDateError(null);
    }
  };

  // Customer selection from picker modal or live dropdown
  const handleSelectCustomer = (customer: Customer) => {
    setSelectedCustomer(customer);
    setCustomerNameInput(customer.name);
    setShowLiveSuggestions(false);
    setHighlightIndex(-1);
    setCustomerError(null);
    setHasConfirmedSimilar(true);
    setSimilarMatches([]);
  };

  // Check customer when typing finishes or on blur
  const handleCustomerBlur = async () => {
    // Do not silently override typed name; exact case-insensitive matches are confirmed on Save
  };

  // Package Handlers
  const handleUpdatePackage = (index: number, updated: Partial<PackageFormData>) => {
    setPackages((prev) => {
      const next = [...prev];
      next[index] = { ...next[index], ...updated };
      return next;
    });

    const pkgId = packages[index].id;
    if (packageErrors[pkgId]) {
      setPackageErrors((prev) => {
        const next = { ...prev };
        delete next[pkgId];
        return next;
      });
    }
  };

  const handleAddPackage = () => {
    const newPkg = createEmptyPackage();
    setPackages((prev) => [...prev, newPkg]);
    setActivePackageId(newPkg.id);
  };

  const handleRemovePackage = (index: number) => {
    if (packages.length <= 1) return;
    const removedPkg = packages[index];
    removedPkg.photoUrls.forEach((u) => URL.revokeObjectURL(u));

    setPackages((prev) => {
      const next = [...prev];
      next.splice(index, 1);
      return next;
    });

    if (activePackageId === removedPkg.id) {
      const remainingIndex = Math.max(0, index - 1);
      setActivePackageId(packages[remainingIndex]?.id || '');
    }
  };

  // Running totals
  const totalWeight = useMemo(() => {
    return packages.reduce((sum, p) => sum + (parseFloat(p.weight_kg) || 0), 0);
  }, [packages]);

  // Validation
  const validateForm = (): boolean => {
    setGlobalError(null);
    const errors: Record<string, string> = {};
    const trimmedCustomer = customerNameInput.trim();

    setCustomerError(null);
    if (!trimmedCustomer) {
      setCustomerError(strings.receive.validationErrorCustomer);
      customerInputRef.current?.focus();
      return false;
    }

    const lowerCustomer = trimmedCustomer.toLowerCase();
    if (INVALID_PREFIXES.includes(lowerCustomer) || trimmedCustomer.length < 3) {
      setCustomerError(strings.receive.validationErrorCustomerTooShort);
      customerInputRef.current?.focus();
      return false;
    }

    if (isFutureDate(dateReceived)) {
      setDateError(strings.receive.futureDateError);
      return false;
    }

    if (packages.length === 0) {
      setGlobalError(strings.receive.validationErrorNoPackages);
      return false;
    }

    let firstInvalidId: string | null = null;

    packages.forEach((p) => {
      const kg = parseFloat(p.weight_kg);

      if (!kg || kg <= 0) {
        errors[p.id] = strings.pkg.validationWeight;
      } else if (firstIncompleteLine(p.contents) >= 0) {
        errors[p.id] = strings.pkg.validationItemName;
      } else if (p.is_custom_name && !p.custom_name.trim()) {
        errors[p.id] = strings.receive.validationErrorNameOnParcel;
      }

      if (errors[p.id] && !firstInvalidId) {
        firstInvalidId = p.id;
      }
    });

    setPackageErrors(errors);

    if (firstInvalidId) {
      setActivePackageId(firstInvalidId);
      return false;
    }

    return true;
  };

  // Save handler
  const handleSave = async (overrideCustomer?: Customer, forceCreateNew?: boolean) => {
    if (isSaving) return;

    if (!validateForm()) {
      return;
    }

    const trimmedCustomer = customerNameInput.trim();
    const activeCust = overrideCustomer ?? selectedCustomer;
    const confirmedNew = forceCreateNew ?? hasConfirmedSimilar;

    // If user typed a name without selecting from dropdown, check if exact name (case-insensitive) exists
    if (!activeCust && !confirmedNew) {
      const exactMatches = await repository.findSimilarCustomers(trimmedCustomer);
      if (exactMatches.length > 0) {
        setSimilarMatches(exactMatches);
        setIsSimilarModalOpen(true);
        return;
      }
    }

    setIsSaving(true);
    try {
      const currentUserId = user?.id || crypto.randomUUID();

      // 1. Ensure Customer exists
      let finalCustomer = activeCust;
      if (!finalCustomer) {
        finalCustomer = await repository.createCustomer({
          name: trimmedCustomer,
          phone: pendingPhone,
        });
        setSelectedCustomer(finalCustomer);
      }

      // Timestamp with current time
      const todayTime = new Date();
      const [y, m, d] = dateReceived.split('-').map(Number);
      const receivedDateTime = new Date(
        y,
        m - 1,
        d,
        todayTime.getHours(),
        todayTime.getMinutes(),
        todayTime.getSeconds()
      ).toISOString();

      // 2. Prepare Package Items for this single arrival lot
      const packageItems = [];
      for (const pkg of packages) {
        let subNameId: string | null = null;
        let displayName = finalCustomer.name;

        if (pkg.is_custom_name && pkg.custom_name.trim()) {
          const createdSub = await repository.createSubName(
            finalCustomer.id,
            pkg.custom_name.trim()
          );
          subNameId = createdSub.id;
          displayName = pkg.custom_name.trim();
        }

        const pkgKg = Number((parseFloat(pkg.weight_kg) || 0).toFixed(2));

        packageItems.push({
          item_name: pkg.item_name.trim(),
          sub_name_id: subNameId,
          name_on_parcel: displayName,
          qty: 1,
          weight_per_piece_kg: pkgKg,
          weight_kg: pkgKg,
          contents: linesToInput(pkg.contents),
          ...sizeInput(pkg.length_cm, pkg.width_cm, pkg.height_cm, pkg.size_note),
          photos: pkg.photos,
          photo_content_ids: pkg.photoTags,
        });
      }

      // Create ONE parcel lot record containing all packages entered
      await repository.createParcel(
        {
          customer_id: finalCustomer.id,
          received_at: receivedDateTime,
          status: 'stored',
          items: packageItems,
        },
        currentUserId
      );

      // Clean up object URLs
      packages.forEach((p) => p.photoUrls.forEach((u) => URL.revokeObjectURL(u)));

      onSuccess();
      onClose();
    } catch (err: unknown) {
      logDevError('Save failed:', err);
      const message = err instanceof Error ? err.message : 'Unknown error';
      setGlobalError(`Save failed: ${message}`);
    } finally {
      setIsSaving(false);
    }
  };

  const handleSubNameCreated = async (name: string): Promise<CustomerSubName> => {
    if (!selectedCustomer) throw new Error('No customer selected');
    return repository.createSubName(selectedCustomer.id, name);
  };

  // Arrow keys / Enter / Escape in the customer suggestions
  const handleCustomerKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (!showLiveSuggestions || liveCustomerMatches.length === 0) return;
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setHighlightIndex((i) => (i + 1) % liveCustomerMatches.length);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setHighlightIndex((i) => (i <= 0 ? liveCustomerMatches.length - 1 : i - 1));
    } else if (e.key === 'Enter' && highlightIndex >= 0) {
      e.preventDefault();
      handleSelectCustomer(liveCustomerMatches[highlightIndex]);
    } else if (e.key === 'Escape') {
      e.stopPropagation();
      setShowLiveSuggestions(false);
    }
  };


  if (!isOpen) return null;

  const R = strings.receive;
  const trimmedName = customerNameInput.trim();
  const isToday = dateReceived === getTodayIsoDate();
  const packageErrorCount = Object.keys(packageErrors).length;
  const suggestionsOpen = showLiveSuggestions && liveCustomerMatches.length > 0;

  return (
    <div className="fixed inset-0 z-50 flex flex-col justify-end md:justify-center md:items-center md:p-6 font-ui">
      {/* Backdrop */}
      <div className="absolute inset-0 bg-slate-950/50 dark:bg-black/80 backdrop-blur-[2px] motion-safe:animate-fade-in" onClick={onClose} aria-hidden />

      {/* Phone: bottom sheet. Desktop: centred dialog. */}
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="receive-title"
        className="relative z-10 w-full md:max-w-[600px] max-h-[94dvh] md:max-h-[88vh] flex flex-col bg-[#F4F5F7] dark:bg-slate-950 rounded-t-2xl md:rounded-xl shadow-2xl dark:ring-1 dark:ring-white/10 overflow-hidden text-slate-800 dark:text-slate-100 motion-safe:animate-sheet-up"
      >
        {/* Header: title, date, close — then the customer */}
        <div className="relative z-20 shrink-0 bg-white dark:bg-slate-900 border-b border-slate-200 dark:border-slate-800 rounded-t-2xl md:rounded-t-xl">
          <div className="md:hidden mx-auto mt-1.5 h-1 w-8 rounded-full bg-slate-300 dark:bg-slate-700" aria-hidden />
          <div className="flex items-center gap-2 pl-4 pr-1.5 h-12">
            <h2 id="receive-title" className="flex-1 min-w-0 truncate text-[15px] font-semibold text-slate-900 dark:text-white">
              {R.sheetTitle}
            </h2>

            {/* Date received: compact pill over a native date input */}
            <div className="relative shrink-0">
              <div
                className={`h-8 pl-2 pr-1.5 rounded-md border flex items-center gap-1.5 text-[13px] tabular-nums pointer-events-none ${
                  dateError
                    ? 'border-red-400 text-red-700 dark:text-red-300'
                    : 'border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200'
                }`}
                aria-hidden
              >
                <Calendar className="w-3.5 h-3.5 text-slate-400" />
                {isToday && <span className="font-medium text-[#ED7D24]">{R.todayTag}</span>}
                <span>{formatShortDate(dateReceived)}</span>
                <ChevronDown className="w-3.5 h-3.5 text-slate-400" />
              </div>
              <input
                ref={dateInputRef}
                type="date"
                value={dateReceived}
                onChange={(e) => handleDateChange(e.target.value)}
                onClick={(e) => {
                  try {
                    (e.target as HTMLInputElement).showPicker?.();
                  } catch {
                    // iOS opens native date picker on tap
                  }
                }}
                max={getTodayIsoDate()}
                aria-label={R.dateLabel}
                aria-invalid={!!dateError}
                className="absolute inset-0 w-full h-full opacity-0 cursor-pointer"
              />
            </div>

            <button
              type="button"
              onClick={onClose}
              aria-label={R.closeLabel}
              className="w-9 h-9 shrink-0 rounded-md flex items-center justify-center text-slate-400 hover:text-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 dark:hover:text-white transition-colors"
            >
              <X className="w-5 h-5" />
            </button>
          </div>
          {dateError && <p className="px-4 -mt-1 pb-1 text-xs text-right text-red-600 dark:text-red-400">{dateError}</p>}

          {/* Customer */}
          <div className="px-3 md:px-4 pb-3">
            <label htmlFor="receive-customer" className={fieldLabel}>
              {R.customerLabel}<RequiredMark />
            </label>
            <div className="relative">
              <div
                className={`flex h-10 rounded-lg border bg-white dark:bg-slate-900 focus-within:ring-2 focus-within:ring-[#1E75BB]/20 focus-within:border-[#1E75BB] ${fieldBorder(!!customerError)}`}
              >
                <input
                  ref={customerInputRef}
                  id="receive-customer"
                  type="text"
                  role="combobox"
                  aria-expanded={suggestionsOpen}
                  aria-controls="receive-customer-list"
                  aria-autocomplete="list"
                  aria-activedescendant={highlightIndex >= 0 ? `receive-cust-${highlightIndex}` : undefined}
                  aria-invalid={!!customerError}
                  aria-describedby="receive-customer-hint"
                  autoComplete="off"
                  enterKeyHint="next"
                  maxLength={80}
                  value={customerNameInput}
                  onChange={(e) => {
                    setCustomerNameInput(e.target.value);
                    setSelectedCustomer(null);
                    setShowLiveSuggestions(true);
                    setHighlightIndex(-1);
                    if (customerError) setCustomerError(null);
                  }}
                  onFocus={() => setShowLiveSuggestions(true)}
                  onBlur={handleCustomerBlur}
                  onKeyDown={handleCustomerKeyDown}
                  placeholder={R.customerPlaceholder}
                  className="min-w-0 flex-1 h-full pl-3 bg-transparent text-base md:text-sm text-slate-900 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-500 focus:outline-none"
                />
                {selectedCustomer && (
                  <span className="self-center mr-1.5 px-1.5 h-5 inline-flex items-center rounded bg-[#E8F1FA] dark:bg-[#1E75BB]/20 text-[11px] font-semibold tabular-nums text-[#1E75BB] dark:text-[#5BA3DC] shrink-0">
                    {selectedCustomer.code}
                  </span>
                )}
                <button
                  type="button"
                  onClick={() => setIsCustomerModalOpen(true)}
                  aria-label={R.browseCustomers}
                  title={R.browseCustomers}
                  className="w-10 shrink-0 flex items-center justify-center border-l border-slate-200 dark:border-slate-700 text-slate-500 hover:text-[#1E75BB] hover:bg-slate-50 dark:hover:bg-slate-800 rounded-r-lg transition-colors"
                >
                  <BookUser className="w-4 h-4" />
                </button>
              </div>

              {/* Live suggestions */}
              {suggestionsOpen && (
                <div
                  ref={suggestionsRef}
                  id="receive-customer-list"
                  role="listbox"
                  className="absolute left-0 right-0 top-full mt-1 z-30 max-h-60 overflow-y-auto rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 shadow-lg py-1"
                >
                  {liveCustomerMatches.map((c, i) => (
                    <button
                      key={c.id}
                      id={`receive-cust-${i}`}
                      type="button"
                      role="option"
                      aria-selected={i === highlightIndex}
                      onMouseDown={(e) => {
                        e.preventDefault();
                        handleSelectCustomer(c);
                      }}
                      onMouseEnter={() => setHighlightIndex(i)}
                      className={`w-full min-h-[40px] px-3 py-1 flex items-center gap-3 text-left transition-colors ${
                        i === highlightIndex ? 'bg-slate-100 dark:bg-slate-800' : ''
                      }`}
                    >
                      <span className="min-w-0 flex-1 text-sm text-slate-900 dark:text-white truncate">{c.name}</span>
                      <span className="shrink-0 text-xs tabular-nums text-slate-400">{c.code}</span>
                    </button>
                  ))}
                </div>
              )}
            </div>

            {/* One short line under the field */}
            <div id="receive-customer-hint" className="text-xs [&>p]:mt-1">
              {customerError ? (
                <p className="text-red-600 dark:text-red-400">{customerError}</p>
              ) : selectedCustomer ? (
                <p className="flex items-center gap-1 text-emerald-700 dark:text-emerald-400">
                  <Check className="w-3.5 h-3.5 shrink-0" aria-hidden />
                  {R.savedCustomerHint}
                </p>
              ) : trimmedName.length >= 3 && !suggestionsOpen ? (
                <p className="flex items-center gap-1 text-slate-500 dark:text-slate-400">
                  <UserPlus className="w-3.5 h-3.5 shrink-0" aria-hidden />
                  {R.newCustomerHint}
                </p>
              ) : null}
            </div>
          </div>
        </div>

        {/* Scrollable packages */}
        <div className="flex-1 min-h-0 overflow-y-auto overscroll-contain px-3 py-3 md:px-4 space-y-2">
          {(globalError || packageErrorCount > 0) && (
            <div
              role="alert"
              className="flex items-center gap-2 px-3 h-9 rounded-lg bg-red-50 dark:bg-red-950/40 text-[13px] text-red-700 dark:text-red-300"
            >
              <AlertCircle className="w-4 h-4 shrink-0" aria-hidden />
              <span className="truncate">{globalError || R.errorSummary(packageErrorCount)}</span>
            </div>
          )}

          {packages.map((pkg, idx) => {
            const isCollapsed = pkg.id !== activePackageId && packages.length > 1;
            return (
              <PackageCard
                key={pkg.id}
                packageIndex={idx + 1}
                data={pkg}
                customerName={trimmedName}
                canRemove={packages.length > 1}
                isCollapsed={isCollapsed}
                showTotal={packages.length > 1}
                error={packageErrors[pkg.id]}
                onUpdate={(upd) => handleUpdatePackage(idx, upd)}
                onRemove={() => handleRemovePackage(idx)}
                onExpand={() => setActivePackageId(pkg.id)}
                onAddSubName={handleSubNameCreated}
              />
            );
          })}

          <button
            type="button"
            onClick={handleAddPackage}
            className="w-full h-10 rounded-lg border border-dashed border-[#1E75BB]/40 dark:border-[#2D8AD1]/40 text-[13px] font-medium text-[#1E75BB] dark:text-[#5BA3DC] hover:border-[#1E75BB] hover:bg-[#E8F1FA]/60 dark:hover:bg-[#1E75BB]/10 flex items-center justify-center gap-1.5 transition-colors"
          >
            <Plus className="w-4 h-4" />
            {R.addAnotherPackage}
          </button>
        </div>

        {/* Footer: lot totals + save */}
        <div className="shrink-0 bg-white dark:bg-slate-900 border-t border-slate-200 dark:border-slate-800 px-3 md:px-4 pt-2 pb-[max(0.5rem,env(safe-area-inset-bottom))] flex items-center gap-3">
          <div className="min-w-0 flex-1 leading-tight">
            <p className="text-xs text-slate-500 dark:text-slate-400 tabular-nums truncate">
              {formatPkgs(packages.length)}
            </p>
            <p className="text-[15px] font-semibold text-slate-900 dark:text-white tabular-nums truncate">
              {formatKg(totalWeight)}
            </p>
          </div>
          <button
            type="button"
            onClick={() => handleSave()}
            disabled={isSaving}
            aria-busy={isSaving}
            className="h-10 min-w-[112px] px-5 shrink-0 rounded-lg bg-[#1E75BB] hover:bg-[#165B94] active:bg-[#124673] disabled:opacity-70 text-white text-sm font-semibold flex items-center justify-center gap-2 transition-colors"
          >
            {isSaving ? (
              <>
                <Loader2 className="w-4 h-4 animate-spin" aria-hidden />
                <span>{R.savingText}</span>
              </>
            ) : (
              <span>{R.saveShort}</span>
            )}
          </button>
        </div>
      </div>

      {/* Customer Picker Modal */}
      <CustomerPickerModal
        isOpen={isCustomerModalOpen}
        customers={customers}
        onSelectCustomer={(c: Customer) => {
          handleSelectCustomer(c);
          setIsCustomerModalOpen(false);
        }}
        onClose={() => setIsCustomerModalOpen(false)}
      />

      {/* Exact Match Customer Confirmation Modal */}
      <SimilarCustomerModal
        isOpen={isSimilarModalOpen}
        typedName={trimmedName}
        similarCustomers={similarMatches}
        onUseCustomer={(c: Customer) => {
          handleSelectCustomer(c);
          setIsSimilarModalOpen(false);
          setTimeout(() => handleSave(c, false), 50);
        }}
        onCreateAnyway={(phone?: string) => {
          setHasConfirmedSimilar(true);
          setPendingPhone(phone);
          setIsSimilarModalOpen(false);
          setTimeout(() => handleSave(undefined, true), 50);
        }}
        onCancel={() => setIsSimilarModalOpen(false)}
      />
    </div>
  );
};
