import React, { useRef, useEffect } from 'react';
import { CustomerSubName } from '../types';
import { strings } from '../strings';
import { compressPhoto } from '../utils/imageCompression';
import { logDevError } from '../utils/logger';
import { formatKg } from '../utils/format';
import { useDialog } from '../context/DialogContext';
import { X, Loader2, Trash2, Camera, ChevronDown, Pencil, Check, Image as ImageIcon } from 'lucide-react';
import { ContentsEditor, ContentLineForm, firstIncompleteLine, usedLineCount } from './ContentsEditor';
import { PhotoLightbox } from './PhotoLightbox';
import { PhotoInput, type PhotoInputHandle } from './PhotoInput';

export interface PackageFormData {
  id: string; // local temporary id
  item_name: string; // package name, e.g. "Clothes carton"
  is_custom_name: boolean; // false = Same as customer, true = New name
  custom_name: string; // Single new name for this package
  sub_name_id: string | null;
  weight_kg: string; // measured weight of the whole package
  contents: ContentLineForm[]; // optional item lines
  length_cm: string;
  width_cm: string;
  height_cm: string;
  size_note: string; // a word instead of L×W×H; empty = use the numbers
  photos: Blob[];
  photoUrls: string[];
  photoTags: (string | null)[]; // per photo: id of the item line it shows, or null = whole package
}

interface PackageCardProps {
  packageIndex: number;
  data: PackageFormData;
  customerName: string;
  savedSubNames?: CustomerSubName[];
  canRemove: boolean;
  isCollapsed: boolean;
  /** Show this package's own kg total (only useful when the lot has several packages) */
  showTotal?: boolean;
  error?: string | null;
  onUpdate: (updated: Partial<PackageFormData>) => void;
  onRemove: () => void;
  onExpand: () => void;
  onAddSubName?: (name: string) => Promise<CustomerSubName>;
}

const R = strings.receive;

/* Shared field styles. Phone inputs stay at 16px so iOS does not zoom in. */
export const fieldLabel = 'block text-xs font-medium text-slate-600 dark:text-slate-400 mb-1';
export const fieldInput =
  'w-full h-10 px-3 rounded-lg border bg-white dark:bg-slate-900 text-base md:text-sm text-slate-900 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-500 transition-colors focus:outline-none focus:ring-2 focus:ring-[#1E75BB]/20 focus:border-[#1E75BB] dark:focus:border-[#2D8AD1]';
export const fieldBorder = (invalid: boolean) =>
  invalid ? 'border-red-400 dark:border-red-500' : 'border-slate-300 dark:border-slate-700';
export const RequiredMark = () => <span className="text-red-500 ml-0.5" aria-hidden>*</span>;

/* Input limits keep numbers realistic and the layout intact */
export const QTY_RE = /^\d{0,4}$/; // up to 9,999 pcs
export const KG_RE = /^\d{0,5}(\.\d{0,2})?$/; // up to 99,999.99 kg per piece
export const SIZE_RE = /^\d{0,5}(\.\d?)?$/; // up to 99,999.9 cm
export const MAX_PHOTOS = 30; // per package

const SIZE_KEYS = { l: 'length_cm', w: 'width_cm', h: 'height_cm', note: 'size_note' } as const;

/** Form strings to saved size: a word wins and clears the numbers. */
export const sizeInput = (l: string, w: string, h: string, note: string) =>
  note.trim()
    ? { length_cm: 0, width_cm: 0, height_cm: 0, size_note: note.trim() }
    : { length_cm: parseFloat(l) || 0, width_cm: parseFloat(w) || 0, height_cm: parseFloat(h) || 0, size_note: null };

/** L×W×H in cm, or a word when the goods have no box shape (e.g. ကော်ပုံး). */
export const SizeField: React.FC<{
  l: string; w: string; h: string; note: string;
  label?: string;
  onChange: (key: 'l' | 'w' | 'h' | 'note', value: string) => void;
}> = ({ l, w, h, note, label = R.sizeShort, onChange }) => {
  const [word, setWord] = React.useState(() => !!note.trim());
  const toggle = () => {
    if (word) onChange('note', '');
    setWord(!word);
  };
  const num = (key: 'l' | 'w' | 'h') => (e: React.ChangeEvent<HTMLInputElement>) => {
    const v = e.target.value.replace(',', '.');
    if (SIZE_RE.test(v)) onChange(key, v);
  };
  return (
    <div className="min-w-0">
      <div className="flex items-baseline justify-between gap-1">
        <span className={fieldLabel}>{word ? R.sizeWordLabel : label}</span>
        <button type="button" onClick={toggle} aria-label={word ? R.sizeUseLwhAria : R.sizeUseWordAria}
          className="mb-1 text-xs font-medium text-[#1E75BB] dark:text-[#5AA9E6] hover:underline">
          {word ? R.sizeUseLwh : R.sizeUseWord}
        </button>
      </div>
      {word ? (
        <input type="text" value={note} maxLength={40} onChange={(e) => onChange('note', e.target.value)}
          placeholder={R.sizeWordPlaceholder} aria-label={R.sizeWordLabel}
          className={`${fieldInput} ${fieldBorder(false)}`} />
      ) : (
        <div className="flex items-center gap-1">
          {([[l, 'l', 'L', R.lengthAria], [w, 'w', 'W', R.widthAria], [h, 'h', 'H', R.heightAria]] as const).map(([v, key, ph, aria], i) => (
            <React.Fragment key={key}>
              {i > 0 && <span className="text-slate-300 dark:text-slate-600 text-xs" aria-hidden>×</span>}
              <input type="text" inputMode="decimal" value={v} onChange={num(key)} placeholder={ph} aria-label={aria}
                className={`${fieldInput} ${fieldBorder(false)} min-w-0 flex-1 px-1 text-center tabular-nums`} />
            </React.Fragment>
          ))}
        </div>
      )}
    </div>
  );
};

type ErrorField = 'weight' | 'name' | 'line' | null;
const P = strings.pkg;

export const PackageCard: React.FC<PackageCardProps> = ({
  packageIndex,
  data,
  customerName,
  canRemove,
  isCollapsed,
  showTotal,
  error,
  onUpdate,
  onRemove,
  onExpand,
}) => {
  const { showAlert } = useDialog();
  const [isCompressing, setIsCompressing] = React.useState(false);
  const [renaming, setRenaming] = React.useState(false);
  const fileInputRef = useRef<PhotoInputHandle>(null);
  const cardRef = useRef<HTMLDivElement>(null);
  const newNameInputRef = useRef<HTMLInputElement>(null);
  const weightRef = useRef<HTMLInputElement>(null);
  const idBase = `pkg-${data.id}`;

  // Which field the validation message belongs to, so it sits under that field
  const errorField: ErrorField =
    error === P.validationWeight ? 'weight'
    : error === R.validationErrorNameOnParcel ? 'name'
    : error === P.validationItemName ? 'line'
    : null;

  // On a validation error, bring the card into view and focus the field to fix
  useEffect(() => {
    if (!error || isCollapsed) return;
    cardRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    if (errorField === 'line') {
      const i = firstIncompleteLine(data.contents);
      const suffix = data.contents[i]?.name.trim() ? '-kg' : '';
      cardRef.current?.querySelector<HTMLInputElement>(`#${idBase}-line-${i}${suffix}`)?.focus({ preventScroll: true });
      return;
    }
    const target = errorField === 'weight' ? weightRef : errorField === 'name' ? newNameInputRef : null;
    target?.current?.focus({ preventScroll: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [error, isCollapsed]);

  // Focus the name input when switching to "Other name"
  const prevCustom = useRef(data.is_custom_name);
  useEffect(() => {
    if (data.is_custom_name && !prevCustom.current) newNameInputRef.current?.focus();
    prevCustom.current = data.is_custom_name;
  }, [data.is_custom_name]);

  const handlePhotoSelect = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = e.target.files;
    if (!files || files.length === 0) return;
    const room = MAX_PHOTOS - data.photos.length;
    if (room <= 0) return;

    setIsCompressing(true);
    try {
      const newBlobs: Blob[] = [];
      const newUrls: string[] = [];

      for (let i = 0; i < Math.min(files.length, room); i++) {
        const compressed = await compressPhoto(files[i]);
        newBlobs.push(compressed);
        newUrls.push(URL.createObjectURL(compressed));
      }

      onUpdate({
        photos: [...data.photos, ...newBlobs],
        photoUrls: [...data.photoUrls, ...newUrls],
        photoTags: [...tagsOf(data), ...newBlobs.map(() => null)],
      });
      if (files.length > room) {
        await showAlert(R.photoLimitReached(MAX_PHOTOS), { title: strings.ui.photo, tone: 'warning' });
      }
    } catch (err: unknown) {
      logDevError('Photo compression error:', err);
      await showAlert(R.photoCaptureFailed, { title: strings.ui.photo, tone: 'warning' });
    } finally {
      setIsCompressing(false);
      if (fileInputRef.current) fileInputRef.current.value = '';
    }
  };

  const handleRemovePhoto = (index: number) => {
    const newPhotos = [...data.photos];
    const newUrls = [...data.photoUrls];
    const newTags = [...tagsOf(data)];
    URL.revokeObjectURL(newUrls[index]);
    newPhotos.splice(index, 1);
    newUrls.splice(index, 1);
    newTags.splice(index, 1);
    onUpdate({ photos: newPhotos, photoUrls: newUrls, photoTags: newTags });
  };

  // Which item a new photo shows: picked in the photo viewer (only named item lines can be picked)
  const [viewing, setViewing] = React.useState<number | null>(null);
  const namedLines = data.contents.filter((l) => l.name.trim());
  const lineName = (id: string | null) => (id ? namedLines.find((l) => l.id === id)?.name.trim() || '' : '');
  const tagOptions = [{ id: null, label: strings.pkg.wholePackage }, ...namedLines.map((l) => ({ id: l.id, label: l.name.trim() }))];

  /** Only accept values matching the pattern (keeps what was there otherwise) */
  const setNum = (key: keyof PackageFormData, re: RegExp) => (e: React.ChangeEvent<HTMLInputElement>) => {
    const v = e.target.value.replace(',', '.');
    if (re.test(v)) onUpdate({ [key]: v } as Partial<PackageFormData>);
  };

  // Calculations
  const totalKg = parseFloat(data.weight_kg) || 0;
  const lineCount = usedLineCount(data.contents);
  const itemName = data.item_name.trim();
  const otherName = data.is_custom_name ? data.custom_name.trim() : '';

  /* ---------- Collapsed: one tappable summary row ---------- */
  if (isCollapsed) {
    return (
      <div
        ref={cardRef}
        className={`rounded-lg border bg-white dark:bg-slate-900 ${
          error ? 'border-red-300 dark:border-red-800' : 'border-slate-200 dark:border-slate-800'
        }`}
      >
        <button
          type="button"
          onClick={onExpand}
          aria-label={R.editPackageAria(packageIndex)}
          className="w-full min-h-[48px] px-3 py-1.5 flex items-center gap-2.5 text-left rounded-lg hover:bg-slate-50 dark:hover:bg-slate-800/60 transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-[#1E75BB]/40"
        >
          <span
            className={`shrink-0 w-5 h-5 rounded text-[11px] font-semibold tabular-nums flex items-center justify-center ${
              error ? 'bg-red-100 text-red-700 dark:bg-red-950 dark:text-red-300' : 'bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-300'
            }`}
          >
            {packageIndex}
          </span>
          <span className="min-w-0 flex-1">
            <span
              className={`block text-sm truncate ${
                itemName ? 'font-medium text-slate-900 dark:text-slate-100' : 'text-slate-400 dark:text-slate-500'
              }`}
            >
              {itemName || R.packageIndex(packageIndex)}
            </span>
            {error ? (
              <span className="block text-xs text-red-600 dark:text-red-400 truncate">{error}</span>
            ) : (
              <span className="flex items-center gap-1.5 text-xs text-slate-500 dark:text-slate-400 tabular-nums min-w-0">
                <span className="shrink-0">{formatKg(totalKg)}</span>
                {lineCount > 0 && <span className="shrink-0">· {P.itemsN(lineCount)}</span>}
                {data.photos.length > 0 && (
                  <span className="shrink-0 inline-flex items-center gap-0.5">
                    · <ImageIcon className="w-3 h-3" aria-hidden />{data.photos.length}
                  </span>
                )}
                {otherName && <span className="truncate">· {otherName}</span>}
              </span>
            )}
          </span>
          <ChevronDown className="w-4 h-4 text-slate-400 shrink-0" aria-hidden />
        </button>
      </div>
    );
  }

  /* ---------- Expanded ---------- */
  const numInput =
    'no-spin min-w-0 flex-1 h-full bg-transparent text-base md:text-sm font-medium tabular-nums text-slate-900 dark:text-slate-100 placeholder:text-slate-400 placeholder:font-normal focus:outline-none';
  const groupBox = (invalid: boolean) =>
    `flex items-center h-10 rounded-lg border bg-white dark:bg-slate-900 focus-within:ring-2 focus-within:ring-[#1E75BB]/20 focus-within:border-[#1E75BB] ${fieldBorder(invalid)}`;

  return (
    <div
      ref={cardRef}
      className={`rounded-lg border border-l-[3px] bg-white dark:bg-slate-900 text-slate-800 dark:text-slate-100 shadow-[0_1px_2px_rgba(15,23,42,0.04)] ${
        error
          ? 'border-red-300 border-l-red-500 dark:border-red-800'
          : 'border-slate-200 border-l-[#1E75BB] dark:border-slate-800 dark:border-l-[#2D8AD1]'
      }`}
    >
      {/* Header: number + package name box (+ remove) */}
      <div className={`flex items-center gap-2 pl-3 pt-3 pb-3 ${canRemove ? 'pr-1.5' : 'pr-3'}`}>
        <span
          className={`shrink-0 w-5 h-5 rounded text-[11px] font-semibold tabular-nums flex items-center justify-center ${
            error ? 'bg-red-100 text-red-700 dark:bg-red-950 dark:text-red-300' : 'bg-[#E8F1FA] text-[#1E75BB] dark:bg-[#1E75BB]/15 dark:text-[#5BA3DC]'
          }`}
          aria-hidden
        >
          {packageIndex}
        </span>
        {/* Package name: one box like "Name on parcel". Shows "Package 1" until renamed; Edit is inside the box. */}
        <div
          className={`min-w-0 flex-1 flex items-center h-10 rounded-lg border focus-within:ring-2 focus-within:ring-[#1E75BB]/20 focus-within:border-[#1E75BB] transition-colors ${fieldBorder(false)} ${
            renaming || itemName ? 'bg-white dark:bg-slate-900' : 'bg-slate-50 dark:bg-slate-800/60'
          }`}
        >
          {renaming ? (
            <>
              <label htmlFor={`${idBase}-item`} className="sr-only">{P.nameLabel}</label>
              <input
                id={`${idBase}-item`}
                type="text"
                autoFocus
                value={data.item_name || ''}
                onChange={(e) => onUpdate({ item_name: e.target.value })}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === 'Escape') {
                    e.preventDefault();
                    setRenaming(false);
                  }
                }}
                onBlur={() => setRenaming(false)}
                placeholder={R.packageIndex(packageIndex)}
                maxLength={80}
                enterKeyHint="done"
                autoComplete="off"
                className="min-w-0 flex-1 h-full pl-3 bg-transparent text-base md:text-sm font-medium text-slate-900 dark:text-slate-100 placeholder:text-slate-400 placeholder:font-normal focus:outline-none"
              />
              <button
                type="button"
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => setRenaming(false)}
                aria-label={P.done}
                className="w-9 h-full shrink-0 flex items-center justify-center text-[#1E75BB] dark:text-[#5BA3DC] rounded-r-lg"
              >
                <Check className="w-4 h-4" />
              </button>
            </>
          ) : (
            <button
              type="button"
              onClick={() => setRenaming(true)}
              aria-label={P.renameAria(packageIndex)}
              className="w-full h-full pl-3 pr-2 flex items-center gap-2 text-left rounded-lg focus:outline-none"
            >
              <span
                className={`min-w-0 flex-1 truncate text-base md:text-sm ${
                  error ? 'text-red-600 dark:text-red-400' : itemName ? 'font-medium text-slate-900 dark:text-white' : 'text-slate-600 dark:text-slate-300'
                }`}
                title={itemName || R.packageIndex(packageIndex)}
              >
                {itemName || R.packageIndex(packageIndex)}
              </span>
              <span className="shrink-0 inline-flex items-center gap-1 h-7 px-2 rounded-md text-[13px] font-medium text-[#1E75BB] dark:text-[#5BA3DC] hover:bg-[#E8F1FA] dark:hover:bg-[#1E75BB]/15">
                <Pencil className="w-3.5 h-3.5" aria-hidden />
                {strings.parcelDetail.edit}
              </span>
            </button>
          )}
        </div>
        {showTotal && totalKg > 0 && !renaming && (
          <span className="shrink-0 text-xs font-medium text-slate-600 dark:text-slate-300 tabular-nums">{formatKg(totalKg)}</span>
        )}
        {canRemove && (
          <button
            type="button"
            onClick={onRemove}
            aria-label={R.removePackageAria(packageIndex)}
            title={R.removePackage}
            className="w-8 h-8 shrink-0 rounded-md flex items-center justify-center text-red-400 hover:text-red-600 hover:bg-red-50 dark:text-red-400/80 dark:hover:bg-red-950/40 transition-colors"
          >
            <Trash2 className="w-4 h-4" />
          </button>
        )}
      </div>

      <div className="px-3 pb-3 space-y-3">
        <div className="grid gap-3 md:grid-cols-2">
          {/* Name on parcel: one box. Shows the customer name; tap "Other name" to type a different one. */}
          <div className="min-w-0">
            <label htmlFor={`${idBase}-name`} className={fieldLabel}>{R.nameOnParcelLabel}</label>
            <div
              className={`flex items-center h-10 rounded-lg border focus-within:ring-2 focus-within:ring-[#1E75BB]/20 focus-within:border-[#1E75BB] transition-colors ${fieldBorder(errorField === 'name')} ${
                data.is_custom_name ? 'bg-white dark:bg-slate-900' : 'bg-slate-50 dark:bg-slate-800/60'
              }`}
            >
              {data.is_custom_name ? (
                <>
                  <input
                    ref={newNameInputRef}
                    id={`${idBase}-name`}
                    type="text"
                    aria-invalid={errorField === 'name'}
                    aria-describedby={errorField === 'name' ? `${idBase}-err` : undefined}
                    value={data.custom_name || ''}
                    onChange={(e) => onUpdate({ custom_name: e.target.value })}
                    placeholder={R.differentNamePlaceholder}
                    maxLength={80}
                    autoComplete="off"
                    className="min-w-0 flex-1 h-full pl-3 bg-transparent text-base md:text-sm text-slate-900 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-500 focus:outline-none"
                  />
                  <button
                    type="button"
                    onClick={() => onUpdate({ is_custom_name: false, custom_name: '' })}
                    aria-label={R.useCustomerName}
                    title={R.useCustomerName}
                    className="w-9 h-full shrink-0 flex items-center justify-center text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 rounded-r-lg"
                  >
                    <X className="w-4 h-4" />
                  </button>
                </>
              ) : (
                <button
                  id={`${idBase}-name`}
                  type="button"
                  onClick={() => onUpdate({ is_custom_name: true })}
                  className="w-full h-full pl-3 pr-2 flex items-center gap-2 text-left rounded-lg focus:outline-none"
                >
                  <span className={`min-w-0 flex-1 truncate text-base md:text-sm ${customerName ? 'text-slate-700 dark:text-slate-200' : 'text-slate-400 dark:text-slate-500'}`}>
                    {customerName || R.sameAsCustomer}
                  </span>
                  <span className="shrink-0 inline-flex items-center gap-1 h-7 px-2 rounded-md text-[13px] font-medium text-[#1E75BB] dark:text-[#5BA3DC] hover:bg-[#E8F1FA] dark:hover:bg-[#1E75BB]/15">
                    <Pencil className="w-3.5 h-3.5" aria-hidden />
                    {R.differentName}
                  </span>
                </button>
              )}
            </div>
            {errorField === 'name' && <FieldError id={`${idBase}-err`} text={error!} />}
          </div>
        </div>

        {/* Package weight + size */}
        <div className="grid grid-cols-[minmax(0,2fr)_minmax(0,3fr)] gap-3">
          <div className="min-w-0">
            <label htmlFor={`${idBase}-weight`} className={fieldLabel}>{P.weightLabel}<RequiredMark /></label>
            <div className={groupBox(errorField === 'weight')}>
              <input
                ref={weightRef}
                id={`${idBase}-weight`}
                type="text"
                inputMode="decimal"
                value={data.weight_kg}
                onChange={setNum('weight_kg', KG_RE)}
                placeholder="0.00"
                aria-invalid={errorField === 'weight'}
                aria-describedby={errorField === 'weight' ? `${idBase}-err` : undefined}
                className={`${numInput} pl-3`}
              />
              <span className="px-2.5 text-xs text-slate-400 select-none">kg</span>
            </div>
          </div>

          <SizeField
            l={data.length_cm} w={data.width_cm} h={data.height_cm} note={data.size_note}
            onChange={(k, v) => onUpdate({ [SIZE_KEYS[k]]: v })}
          />
        </div>
        {errorField === 'weight' && <FieldError id={`${idBase}-err`} text={error!} />}

        {/* Error not tied to one field */}
        {error && !errorField && <FieldError id={`${idBase}-err`} text={error} />}

        {/* Optional item lines */}
        <ContentsEditor
          idBase={idBase}
          lines={data.contents}
          onChange={(contents) => onUpdate({ contents })}
          packageKg={totalKg}
          invalidLine={errorField === 'line' ? firstIncompleteLine(data.contents) : -1}
        />

        <div>
          {/* Photos */}
          <div className="min-w-0">
            <span className={fieldLabel}>
              {R.photosLabel}
              {data.photoUrls.length > 0 && (
                <span className="ml-1 text-slate-400 tabular-nums">{data.photoUrls.length}/{MAX_PHOTOS}</span>
              )}
            </span>
            <div className="flex flex-wrap items-center gap-1.5">
              {data.photoUrls.map((url, idx) => (
                <div
                  key={url}
                  className="relative w-10 h-10 rounded-md overflow-hidden ring-1 ring-slate-200 dark:ring-slate-700 bg-slate-100 dark:bg-slate-800"
                >
                  <button type="button" onClick={() => setViewing(idx)} aria-label={R.viewPhotoN(idx + 1)} className="block w-full h-full">
                    <img src={url} alt="" className="w-full h-full object-cover" />
                    {lineName(tagsOf(data)[idx]) && (
                      <span className="absolute inset-x-0 bottom-0 px-0.5 bg-slate-900/70 text-white text-[8px] leading-[12px] font-medium truncate">
                        {lineName(tagsOf(data)[idx])}
                      </span>
                    )}
                  </button>
                  <button
                    type="button"
                    onClick={() => handleRemovePhoto(idx)}
                    aria-label={R.removePhoto(idx + 1)}
                    className="absolute -top-px -right-px w-[18px] h-[18px] flex items-center justify-center bg-slate-900/70 hover:bg-red-600 text-white rounded-bl-md transition-colors after:absolute after:-inset-2 after:content-['']"
                  >
                    <X className="w-3 h-3" />
                  </button>
                </div>
              ))}

              {data.photoUrls.length < MAX_PHOTOS && <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                disabled={isCompressing}
                aria-label={R.addPhoto}
                className={`h-10 rounded-md border border-dashed border-slate-300 dark:border-slate-600 hover:border-[#1E75BB] hover:text-[#1E75BB] dark:hover:border-[#2D8AD1] dark:hover:text-[#2D8AD1] text-slate-500 dark:text-slate-400 flex items-center justify-center gap-1.5 transition-colors disabled:opacity-60 ${
                  data.photoUrls.length ? 'w-10' : 'px-3'
                }`}
              >
                {isCompressing ? <Loader2 className="w-4 h-4 animate-spin" /> : <Camera className="w-4 h-4" />}
                {!data.photoUrls.length && <span className="text-[13px]">{R.addPhoto}</span>}
              </button>}

              <PhotoInput ref={fileInputRef} onChange={handlePhotoSelect} />
            </div>
            {namedLines.length > 0 && data.photoUrls.length > 0 && (
              <p className="mt-1 text-[11px] text-slate-500 dark:text-slate-400">{R.tapPhotoToTag}</p>
            )}
            {viewing !== null && data.photoUrls[viewing] && (
              <PhotoLightbox
                photos={data.photoUrls.map((u, i) => {
                  const tag = tagsOf(data)[i];
                  const value = tag && namedLines.some((l) => l.id === tag) ? tag : null;
                  return {
                    id: u,
                    url: u,
                    title: data.item_name.trim() || strings.parcelsList.packageN(packageIndex),
                    subtitle: lineName(value) || undefined,
                    tag: namedLines.length ? { photoId: u, value, options: tagOptions } : undefined,
                  };
                })}
                initialIndex={viewing}
                onClose={() => setViewing(null)}
                onDeletePhoto={(u) => {
                  const i = data.photoUrls.indexOf(u);
                  if (i >= 0) handleRemovePhoto(i);
                }}
                onTagPhoto={async (u, contentId) => {
                  const i = data.photoUrls.indexOf(u);
                  if (i < 0) return;
                  const next = [...tagsOf(data)];
                  next[i] = contentId;
                  onUpdate({ photoTags: next });
                }}
              />
            )}
          </div>
        </div>
      </div>
    </div>
  );
};

/** Tags for each photo (older drafts may not have the list yet). */
const tagsOf = (d: PackageFormData): (string | null)[] => d.photoUrls.map((_, i) => d.photoTags?.[i] ?? null);

const FieldError: React.FC<{ id: string; text: string }> = ({ id, text }) => (
  <p id={id} className="mt-1 text-xs text-red-600 dark:text-red-400">{text}</p>
);
