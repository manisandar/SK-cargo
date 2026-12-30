import React from 'react';
import { ImageOff } from 'lucide-react';
import type { ParcelWithDetails } from '../data';
import { strings } from '../strings';
import { formatKg, formatPkgs, formatShortDate, packageLabel } from '../utils/format';
import { StatusTag, STATUS_STYLE, getParcelStatus } from './StatusTag';

/** Colour-coded parcel card used by the Parcels list and a customer's parcel history. */

// ---------------------------------------------------------------------------
// List pieces
// ---------------------------------------------------------------------------

const MAX_PACKAGES_SHOWN = 3;

/** Up to 3 packages are listed; beyond that the first 2 are shown plus "+N more". */
function splitPackages<T>(items: T[]): { shown: T[]; more: number } {
  if (items.length <= MAX_PACKAGES_SHOWN) return { shown: items, more: 0 };
  return { shown: items.slice(0, MAX_PACKAGES_SHOWN - 1), more: items.length - (MAX_PACKAGES_SHOWN - 1) };
}

function getPreview(p: ParcelWithDetails): { url: string | null; extra: number } {
  let url: string | null = null;
  let total = 0;
  for (const it of p.items || []) {
    total += it.photos_count || it.photo_urls?.length || 0;
    if (!url) url = it.thumbnail_urls?.[0] || it.photo_urls?.[0] || null;
  }
  return { url, extra: Math.max(0, total - 1) };
}

export const ParcelCard: React.FC<{
  parcel: ParcelWithDetails;
  showDate: boolean;
  onOpen: () => void;
  /** 'customer': used inside a customer's page, so the title is the received date instead of the name. */
  variant?: 'default' | 'customer';
}> = ({ parcel: p, showDate, onOpen, variant = 'default' }) => {
  const items = p.items || [];
  // One package: its weight is already the total, so the chip shows only a real name (no "Package 1").
  const single = items.length === 1;
  const { shown, more } = splitPackages(single && !items[0].item_name?.trim() ? [] : items);
  const status = getParcelStatus(p);
  const preview = getPreview(p);
  const isCustomer = variant === 'customer';
  const name = isCustomer ? formatShortDate(p.received_at) : p.customer?.name || strings.parcelsList.customerLabel;
  // Chip label: the package name, else "Package N"
  const itemLabel = (it: (typeof items)[number]) => packageLabel(it);

  return (
    <button
      type="button"
      onClick={onOpen}
      className="relative w-full h-full text-left flex gap-3 pl-3.5 pr-3 py-2.5 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg overflow-hidden hover:border-slate-300 dark:hover:border-slate-700 hover:shadow-[0_2px_6px_rgba(16,24,40,0.06)] active:bg-slate-50 dark:active:bg-slate-800/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#1E75BB] transition-[box-shadow,border-color] cursor-pointer"
    >
      {/* Status stripe */}
      <span aria-hidden="true" className={`absolute inset-y-0 left-0 w-[3px] ${STATUS_STYLE[status.tone].stripe}`} />

      {/* Photo, or an empty frame when none was taken */}
      {preview.url ? (
        <span className="relative w-12 h-12 shrink-0 rounded-md overflow-hidden bg-slate-100 dark:bg-slate-800">
          <img src={preview.url} alt="" loading="lazy" decoding="async" className="w-full h-full object-cover" />
          {preview.extra > 0 && (
            <span className="absolute bottom-0 right-0 bg-black/70 text-white text-[10px] font-semibold leading-none px-1 py-0.5 rounded-tl">
              +{preview.extra}
            </span>
          )}
        </span>
      ) : (
        <span
          title={strings.parcelsList.noPhoto}
          className="w-12 h-12 shrink-0 rounded-md border border-dashed border-slate-300 dark:border-slate-700 flex items-center justify-center"
        >
          <ImageOff className="w-4 h-4 text-slate-400 dark:text-slate-500" aria-label={strings.parcelsList.noPhoto} />
        </span>
      )}

      <div className="flex-1 min-w-0">
        {/* Line 1: customer · status */}
        <div className="flex items-center justify-between gap-2">
          <h3 className="min-w-0 text-sm font-semibold text-slate-900 dark:text-white truncate">{name}</h3>
          <StatusTag tone={status.tone} label={status.label} className="shrink-0" />
        </div>

        {/* Line 2: parcel code (+date) · pieces and weight */}
        <div className="mt-0.5 flex items-baseline justify-between gap-2 text-xs tabular-nums">
          <span className="text-slate-500 dark:text-slate-400 truncate">
            {p.parcel_code}
            {!isCustomer && showDate && ` · ${formatShortDate(p.received_at)}`}
          </span>
          <span className="shrink-0 text-slate-500 dark:text-slate-400">
            {formatPkgs(p.total_qty)} ·{' '}
            <span className="text-[13px] font-semibold text-slate-900 dark:text-white">{formatKg(p.total_weight_kg)}</span>
          </span>
        </div>

        {/* Line 3: package chips. A chip is only shortened ("…") when it is wider than the card;
            otherwise chips keep their size and wrap to a second line instead of squeezing each other. */}
        {(shown.length > 0 || more > 0) && <div className="mt-1.5 flex flex-wrap gap-1">
          {shown.map((it) => (
            <span
              key={it.id}
              className="inline-flex items-center gap-1.5 h-5 px-1.5 rounded bg-slate-100 dark:bg-slate-800 text-xs text-slate-600 dark:text-slate-300 max-w-full"
            >
              <span className="truncate" title={itemLabel(it)}>{itemLabel(it)}</span>
              {!single && <span className="shrink-0 pl-1.5 border-l border-slate-300 dark:border-slate-600 font-semibold text-slate-900 dark:text-white tabular-nums">{formatKg(it.weight_kg)}</span>}
            </span>
          ))}
          {more > 0 && (
            <span className="inline-flex items-center h-5 px-1.5 rounded border border-dashed border-slate-300 dark:border-slate-700 text-xs text-slate-500 dark:text-slate-400 shrink-0 whitespace-nowrap">
              {strings.ui.moreCount(more)}
            </span>
          )}
        </div>}
      </div>
    </button>
  );
};

export const ParcelCardSkeleton: React.FC<{ count?: number }> = ({ count = 8 }) => (
  <div aria-label={strings.common.loading} className="grid grid-cols-1 gap-2 md:grid-cols-2 xl:grid-cols-3">
    {Array.from({ length: count }, (_, i) => (
      <div key={i} className="flex gap-3 h-[76px] rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-3 animate-pulse">
        <div className="w-12 h-12 rounded-md bg-slate-100 dark:bg-slate-800" />
        <div className="flex-1 space-y-2 pt-1">
          <div className="h-3 w-1/2 rounded bg-slate-100 dark:bg-slate-800" />
          <div className="h-2.5 w-1/3 rounded bg-slate-100 dark:bg-slate-800" />
          <div className="h-2.5 w-2/3 rounded bg-slate-100 dark:bg-slate-800" />
        </div>
      </div>
    ))}
  </div>
);
