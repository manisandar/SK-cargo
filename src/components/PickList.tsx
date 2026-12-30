import React, { useCallback, useMemo, useState } from 'react';
import { Check, Loader2, Minus, Plus } from 'lucide-react';
import type { ParcelItemWithDetails, ParcelWithDetails } from '../data';
import type { PackageContentWithDetails } from '../types';
import { strings } from '../strings';
import { formatKg, packageLabel } from '../utils/format';

/**
 * Shared "tick many, then add/load all" picker (Repacking and Couriers).
 * A package can be taken whole (everything still in it, with the carton) or some pieces of
 * its item lines. Ticking the whole package shows all its item lines ticked; unticking one of
 * them switches to "these lines only".
 */
const R = strings.repacking;
const P = strings.pkg;

/** Square tick box; "mixed" shows a dash when only some packages of a parcel are ticked. */
export const CheckButton: React.FC<{ checked: boolean; mixed?: boolean; onClick: () => void; label: string; disabled?: boolean }> = ({
  checked,
  mixed,
  onClick,
  label,
  disabled,
}) => (
  <button
    type="button"
    role="checkbox"
    aria-checked={checked ? true : mixed ? 'mixed' : false}
    aria-label={label}
    onClick={onClick}
    disabled={disabled}
    className="w-9 h-9 shrink-0 flex items-center justify-center rounded-md disabled:opacity-50"
  >
    <span
      className={`w-[18px] h-[18px] rounded-[4px] border flex items-center justify-center transition-colors ${
        checked || mixed
          ? 'bg-[#1E75BB] border-[#1E75BB] text-white'
          : 'bg-white dark:bg-slate-900 border-slate-300 dark:border-slate-600'
      }`}
      aria-hidden
    >
      {checked ? <Check className="w-3.5 h-3.5" strokeWidth={3} /> : mixed ? <Minus className="w-3.5 h-3.5" strokeWidth={3} /> : null}
    </span>
  </button>
);

// ---------------------------------------------------------------------------
// Selection state
// ---------------------------------------------------------------------------

export interface PickSel {
  key: string;
  parcel: ParcelWithDetails;
  item: ParcelItemWithDetails;
  contentId: string | null; // null = whole package
}

export const pickKey = (itemId: string, contentId: string | null) => (contentId ? `${itemId}:${contentId}` : itemId);

const lineOf = (sel: Pick<PickSel, 'item' | 'contentId'>): PackageContentWithDetails | undefined =>
  sel.contentId ? sel.item.contents.find((c) => c.id === sel.contentId) : undefined;

/** Packages of a parcel that are still (at least partly) in the warehouse. */
export const availablePackages = (p: ParcelWithDetails) => p.items.filter((it) => it.stored_qty > 0);

export function usePackPicker() {
  const [selected, setSelected] = useState<Record<string, PickSel>>({});
  const [qtyMap, setQtyMap] = useState<Record<string, string>>({});

  const maxFor = useCallback((sel: Pick<PickSel, 'item' | 'contentId'>) => (sel.contentId ? lineOf(sel)?.stored_qty ?? 0 : 1), []);
  const qtyFor = useCallback(
    (sel: Pick<PickSel, 'item' | 'contentId'>) => {
      if (!sel.contentId) return 1;
      const raw = qtyMap[pickKey(sel.item.id, sel.contentId)];
      const n = raw === undefined || raw.trim() === '' ? maxFor(sel) : parseInt(raw, 10);
      return Number.isNaN(n) ? 0 : n;
    },
    [qtyMap, maxFor]
  );

  /** Tick / untick the whole package (drops any ticked item lines of it). */
  const toggleWhole = (parcel: ParcelWithDetails, item: ParcelItemWithDetails) =>
    setSelected((prev) => {
      const next = { ...prev };
      const k = pickKey(item.id, null);
      if (next[k]) delete next[k];
      else {
        for (const key of Object.keys(next)) if (next[key].item.id === item.id) delete next[key];
        next[k] = { key: k, parcel, item, contentId: null };
      }
      return next;
    });

  /**
   * Tick / untick one item line. While the whole package is ticked every line shows ticked, so
   * unticking one keeps the other lines (all their pieces) and drops the whole-package tick.
   */
  const toggleLine = (parcel: ParcelWithDetails, item: ParcelItemWithDetails, contentId: string) => {
    setSelected((prev) => {
      const next = { ...prev };
      const k = pickKey(item.id, contentId);
      const wholeKey = pickKey(item.id, null);
      if (next[wholeKey]) {
        delete next[wholeKey];
        for (const c of item.contents) {
          if (c.stored_qty > 0 && c.id !== contentId) {
            const ck = pickKey(item.id, c.id);
            next[ck] = { key: ck, parcel, item, contentId: c.id };
          }
        }
      } else if (next[k]) delete next[k];
      else next[k] = { key: k, parcel, item, contentId };
      return next;
    });
    if (selected[pickKey(item.id, null)]) {
      // start the kept lines at "all pieces"
      setQtyMap((prev) => {
        const n = { ...prev };
        for (const c of item.contents) delete n[pickKey(item.id, c.id)];
        return n;
      });
    }
  };

  /** Parcel tick: all its packages whole, or nothing. */
  const toggleParcel = (parcel: ParcelWithDetails) =>
    setSelected((prev) => {
      const next = { ...prev };
      const pkgs = availablePackages(parcel);
      const allOn = pkgs.every((it) => next[pickKey(it.id, null)]);
      for (const key of Object.keys(next)) if (next[key].parcel.id === parcel.id) delete next[key];
      if (!allOn) pkgs.forEach((it) => (next[pickKey(it.id, null)] = { key: pickKey(it.id, null), parcel, item: it, contentId: null }));
      return next;
    });

  const parcelState = (parcel: ParcelWithDetails) => {
    const pkgs = availablePackages(parcel);
    const any = Object.values(selected).some((s) => s.parcel.id === parcel.id);
    return { checked: pkgs.length > 0 && pkgs.every((it) => selected[pickKey(it.id, null)]), mixed: any };
  };

  const list = useMemo(() => Object.values(selected), [selected]);
  const wholeCount = list.filter((s) => !s.contentId).length;
  const itemPieces = list.reduce((n, s) => n + (s.contentId ? Math.max(0, qtyFor(s)) : 0), 0);
  const firstInvalid = list.find((s) => qtyFor(s) < 1 || qtyFor(s) > maxFor(s));

  const remove = (key: string) =>
    setSelected((prev) => {
      const next = { ...prev };
      delete next[key];
      return next;
    });
  const clear = () => setSelected({});
  const setQty = (key: string, v: string) => setQtyMap((prev) => ({ ...prev, [key]: v }));

  return {
    selected, list, wholeCount, itemPieces, firstInvalid,
    qtyMap, setQty, qtyFor, maxFor,
    toggleWhole, toggleLine, toggleParcel, parcelState, remove, clear,
  };
}

export type PackPicker = ReturnType<typeof usePackPicker>;

// ---------------------------------------------------------------------------
// Rows
// ---------------------------------------------------------------------------

const Stepper: React.FC<{ value: string; max: number; label: string; disabled: boolean; onChange: (v: string) => void }> = ({
  value,
  max,
  label,
  disabled,
  onChange,
}) => {
  const n = parseInt(value, 10);
  const current = Number.isNaN(n) ? 0 : n;
  const set = (v: number) => onChange(String(Math.min(max, Math.max(1, v))));
  const stepBtn =
    'w-8 h-9 flex items-center justify-center text-slate-500 hover:text-slate-900 dark:hover:text-white disabled:opacity-30 disabled:pointer-events-none';
  return (
    <div className="shrink-0 flex items-center h-9 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900">
      <button type="button" onClick={() => set(current - 1)} disabled={disabled || current <= 1} aria-label={R.fewer} className={stepBtn}>
        <Minus className="w-3.5 h-3.5" />
      </button>
      <input
        type="text"
        inputMode="numeric"
        value={value}
        disabled={disabled}
        aria-label={R.qtyAria(label)}
        onFocus={(e) => e.currentTarget.select()}
        onChange={(e) => {
          const raw = e.target.value.replace(/\D/g, '');
          if (raw === '') return onChange('');
          onChange(String(Math.min(max, parseInt(raw, 10))));
        }}
        onBlur={() => set(current || 1)}
        className="w-9 h-9 text-center bg-transparent text-sm font-semibold text-slate-900 dark:text-white tabular-nums focus:outline-none"
      />
      <button type="button" onClick={() => set(current + 1)} disabled={disabled || current >= max} aria-label={R.more} className={stepBtn}>
        <Plus className="w-3.5 h-3.5" />
      </button>
    </div>
  );
};

/** One package in the list, plus its item lines (each can be ticked with a count). */
export const PackagePickRows: React.FC<{
  parcel: ParcelWithDetails;
  item: ParcelItemWithDetails;
  picker: PackPicker;
  busyItemId: string | null;
  disabled: boolean;
}> = ({ parcel, item, picker, busyItemId, disabled }) => {
  const label = packageLabel(item);
  const wholeOn = Boolean(picker.selected[pickKey(item.id, null)]);
  const lines = item.contents.filter((c) => c.stored_qty > 0);
  const someLinesOn = !wholeOn && lines.some((c) => picker.selected[pickKey(item.id, c.id)]);
  const toggleWhole = () => picker.toggleWhole(parcel, item);

  return (
    <li className="py-0.5">
      {/* Whole package */}
      <div className={`flex items-center gap-1 pl-1.5 pr-2 py-1 transition-colors ${wholeOn ? 'bg-[#E8F1FA]/70 dark:bg-[#1E75BB]/10' : ''}`}>
        <CheckButton checked={wholeOn} mixed={someLinesOn} onClick={toggleWhole} label={label} disabled={disabled} />
        <button type="button" onClick={toggleWhole} disabled={disabled} className="min-w-0 flex-1 text-left py-0.5">
          <span className="flex items-center gap-1.5 min-w-0">
            <span className="shrink-0 w-5 h-5 rounded bg-slate-100 dark:bg-slate-800 text-[11px] font-semibold text-slate-600 dark:text-slate-300 tabular-nums flex items-center justify-center">
              {item.item_index}
            </span>
            <span className="min-w-0 truncate text-sm font-medium text-slate-900 dark:text-white" title={label}>{label}</span>
            {busyItemId === item.id && <Loader2 className="w-3.5 h-3.5 animate-spin text-[#1E75BB] shrink-0" aria-hidden />}
          </span>
          <span className="block mt-0.5 text-xs text-slate-500 dark:text-slate-400 tabular-nums">
            {item.opened ? (
              <>
                <span className="font-medium text-amber-700 dark:text-amber-400">{P.restOfPackage}</span> · {P.left(formatKg(item.remaining_weight_kg))}
              </>
            ) : (
              <>
                <span className="font-medium text-slate-700 dark:text-slate-200">{P.wholePackage}</span> · {formatKg(item.weight_kg)}
              </>
            )}
          </span>
        </button>
      </div>

      {/* Item lines: take only some pieces */}
      {lines.length > 0 && (
        <ul className="ml-11 mr-2 mb-1 border-l border-slate-200 dark:border-slate-700">
          {lines.map((c) => {
            const k = pickKey(item.id, c.id);
            const on = wholeOn || Boolean(picker.selected[k]);
            const own = Boolean(picker.selected[k]);
            const name = c.name || P.itemName;
            const toggle = () => picker.toggleLine(parcel, item, c.id);
            return (
              <li key={c.id} className={`flex items-center gap-1 pl-1 pr-0 py-0.5 rounded-r-md transition-colors ${on ? 'bg-[#E8F1FA]/70 dark:bg-[#1E75BB]/10' : ''}`}>
                <CheckButton checked={on} onClick={toggle} label={`${label}: ${name}`} disabled={disabled} />
                <button type="button" onClick={toggle} disabled={disabled} className="min-w-0 flex-1 text-left">
                  <span className="block truncate text-[13px] text-slate-800 dark:text-slate-100">{name}</span>
                  <span className="block text-xs text-slate-500 dark:text-slate-400 tabular-nums">
                    {wholeOn ? P.allPieces(c.stored_qty) : R.piecesLeft(c.stored_qty)}
                    {c.weight_per_piece_kg != null && <> · {R.perPiece(c.weight_per_piece_kg)}</>}
                  </span>
                </button>
                {own && (
                  <Stepper
                    value={picker.qtyMap[k] ?? String(c.stored_qty)}
                    max={c.stored_qty}
                    label={name}
                    disabled={disabled}
                    onChange={(v) => picker.setQty(k, v)}
                  />
                )}
              </li>
            );
          })}
        </ul>
      )}
    </li>
  );
};
