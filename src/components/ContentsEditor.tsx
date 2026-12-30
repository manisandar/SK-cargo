import React, { useRef, useState } from 'react';
import { ChevronDown, Lock, Plus, X } from 'lucide-react';
import type { CreatePackageContentInput } from '../data/repository';
import type { PackageContent, PackageContentWithDetails } from '../types';
import { strings } from '../strings';
import { formatKg } from '../utils/format';

/**
 * Optional item lines inside one package ("Shirts · 10 pcs × 1 kg").
 * Used by the Receive form and the parcel pop-up. Items never have to add up to the
 * package weight: the difference is the carton / paper, shown as "+x packing".
 */

const P = strings.pkg;

export interface ContentLineForm {
  id: string;
  name: string;
  qty: string;
  kg: string; // kg per piece, may be empty
}

const LINE_QTY_RE = /^\d{0,4}$/;
const LINE_KG_RE = /^\d{0,5}(\.\d{0,3})?$/;

export const emptyLine = (): ContentLineForm => ({ id: crypto.randomUUID(), name: '', qty: '1', kg: '' });

export const linesFromContents = (contents: PackageContent[] | undefined): ContentLineForm[] =>
  (contents || []).map((c) => ({
    id: c.id,
    name: c.name,
    qty: String(c.qty),
    kg: c.weight_per_piece_kg == null ? '' : String(c.weight_per_piece_kg),
  }));

/** A line counts once something was typed in it (a lone "1" in pcs does not count). */
const isUsed = (l: ContentLineForm) => l.name.trim() !== '' || l.kg.trim() !== '' || (parseInt(l.qty, 10) || 1) > 1;

export const linesToInput = (lines: ContentLineForm[]): CreatePackageContentInput[] =>
  lines.filter(isUsed).map((l) => ({
    id: l.id,
    name: l.name.trim(),
    qty: Math.max(1, parseInt(l.qty, 10) || 1),
    weight_per_piece_kg: l.kg.trim() === '' ? null : parseFloat(l.kg) || 0,
  }));

const hasKg = (l: ContentLineForm) => parseFloat(l.kg) > 0;

/** Index of the first used line with no name or no kg, or -1. Kg is required so box and truck weights add up. */
export const firstIncompleteLine = (lines: ContentLineForm[]): number => lines.findIndex((l) => isUsed(l) && (!l.name.trim() || !hasKg(l)));

export const linesKg = (lines: ContentLineForm[]): number =>
  lines.reduce((s, l) => s + (l.kg.trim() === '' ? 0 : (parseFloat(l.kg) || 0) * Math.max(1, parseInt(l.qty, 10) || 1)), 0);

export const usedLineCount = (lines: ContentLineForm[]) => lines.filter(isUsed).length;

/** "Items 5.20 kg · +7.20 kg packing" under a package. */
export const ItemsWeightNote: React.FC<{ itemsKg: number; packageKg: number; className?: string }> = ({ itemsKg, packageKg, className = '' }) => {
  if (itemsKg <= 0) return null;
  const diff = Math.round((packageKg - itemsKg) * 100) / 100;
  return (
    <p className={`text-xs tabular-nums ${className}`}>
      <span className="text-slate-500 dark:text-slate-400">{P.itemsTotal(formatKg(itemsKg))}</span>
      {packageKg > 0 && diff > 0 && <span className="text-slate-400 dark:text-slate-500"> · {P.packing(formatKg(diff))}</span>}
      {packageKg > 0 && diff < 0 && <span className="text-amber-700 dark:text-amber-400"> · {P.itemsHeavier}</span>}
    </p>
  );
};

export const ContentsEditor: React.FC<{
  idBase: string;
  lines: ContentLineForm[];
  onChange: (lines: ContentLineForm[]) => void;
  packageKg: number;
  /** Index of a line whose name is missing (validation) */
  invalidLine?: number;
  /** Pcs already packed per line id: those lines keep their kg, can't be removed, and pcs can't go below it */
  moved?: Record<string, number>;
  /** Only names can change: no pcs / kg changes, no adding or removing lines */
  readOnly?: boolean;
}> = ({ idBase, lines, onChange, packageKg, invalidLine = -1, moved = {}, readOnly = false }) => {
  const anyMoved = lines.some((l) => (moved[l.id] || 0) > 0);
  const listRef = useRef<HTMLDivElement>(null);
  const update = (i: number, patch: Partial<ContentLineForm>) => onChange(lines.map((l, j) => (j === i ? { ...l, ...patch } : l)));
  const remove = (i: number) => onChange(lines.filter((_, j) => j !== i));
  const add = () => {
    onChange([...lines, emptyLine()]);
    // Focus the new line's name
    requestAnimationFrame(() => {
      const inputs = listRef.current?.querySelectorAll<HTMLInputElement>('input[data-line-name]');
      inputs?.[inputs.length - 1]?.focus();
    });
  };

  const box =
    'h-10 min-w-0 rounded-lg border text-base md:text-sm text-slate-900 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-500 focus:outline-none focus:ring-2 focus:ring-[#1E75BB]/20 focus:border-[#1E75BB]';
  const border = (bad: boolean) => (bad ? 'border-red-400 dark:border-red-500' : 'border-slate-300 dark:border-slate-700');
  const lockedCls = 'bg-slate-100 dark:bg-slate-800 text-slate-500 dark:text-slate-400';
  const openCls = 'bg-white dark:bg-slate-900';

  return (
    <div className="min-w-0">
      <div className="flex items-baseline justify-between gap-2 mb-1">
        <span className="text-xs font-medium text-slate-600 dark:text-slate-400">
          {P.itemsLabel} <span className="font-normal text-slate-400 dark:text-slate-500">· {P.optional}</span>
        </span>
      </div>

      {lines.length > 0 && (
        <div ref={listRef} className="space-y-1.5 mb-1.5">
          {/* Column labels (once) */}
          <div className="grid grid-cols-[minmax(0,1fr)_3.5rem_4.75rem_2rem] gap-1.5 text-[11px] text-slate-400 dark:text-slate-500 px-0.5" aria-hidden>
            <span>{P.itemName}</span>
            <span className="text-center">{P.itemQty}</span>
            <span className="text-center">{P.itemKg}</span>
            <span />
          </div>
          {lines.map((l, i) => (
            <div key={l.id} className="grid grid-cols-[minmax(0,1fr)_3.5rem_4.75rem_2rem] gap-1.5 items-center">
              <input
                data-line-name
                id={`${idBase}-line-${i}`}
                type="text"
                value={l.name}
                onChange={(e) => update(i, { name: e.target.value })}
                placeholder={P.itemNamePlaceholder}
                maxLength={60}
                autoComplete="off"
                aria-label={`${P.itemName} ${i + 1}`}
                aria-invalid={invalidLine === i && !l.name.trim()}
                className={`${box} ${border(invalidLine === i && !l.name.trim())} ${openCls} px-2.5`}
              />
              <input
                type="text"
                inputMode="numeric"
                value={l.qty}
                onChange={(e) => LINE_QTY_RE.test(e.target.value) && update(i, { qty: e.target.value })}
                onFocus={(e) => e.target.select()}
                onBlur={() => {
                  const min = Math.max(1, moved[l.id] || 0);
                  if (!(parseInt(l.qty, 10) >= min)) update(i, { qty: String(min) });
                }}
                readOnly={readOnly}
                aria-label={`${P.itemQty} ${i + 1}`}
                className={`${box} ${border(false)} px-1 text-center tabular-nums ${readOnly ? lockedCls : openCls}`}
              />
              <input
                type="text"
                inputMode="decimal"
                value={l.kg}
                onChange={(e) => {
                  const v = e.target.value.replace(',', '.');
                  if (LINE_KG_RE.test(v)) update(i, { kg: v });
                }}
                id={`${idBase}-line-${i}-kg`}
                placeholder="0.00"
                readOnly={readOnly || (moved[l.id] || 0) > 0}
                title={(moved[l.id] || 0) > 0 ? P.movedLineHint(moved[l.id]) : undefined}
                aria-label={`${P.itemKg} ${i + 1}`}
                aria-invalid={invalidLine === i && !hasKg(l)}
                className={`${box} ${border(invalidLine === i && !hasKg(l))} px-1 text-center tabular-nums ${readOnly || (moved[l.id] || 0) > 0 ? lockedCls : openCls}`}
              />
              {readOnly || (moved[l.id] || 0) > 0 ? (
                <span title={P.movedLineHint(moved[l.id] || parseInt(l.qty, 10) || 1)} className="w-8 h-10 flex items-center justify-center text-slate-300 dark:text-slate-600">
                  <Lock className="w-3.5 h-3.5" aria-label={P.movedLineHint(moved[l.id] || parseInt(l.qty, 10) || 1)} />
                </span>
              ) : (
                <button
                  type="button"
                  onClick={() => remove(i)}
                  aria-label={P.removeItem(i + 1)}
                  className="w-8 h-10 flex items-center justify-center rounded-md text-slate-400 hover:text-red-600 hover:bg-red-50 dark:hover:bg-red-950/40"
                >
                  <X className="w-4 h-4" />
                </button>
              )}
            </div>
          ))}
        </div>
      )}

      {anyMoved && !readOnly && <p className="mb-1 text-xs text-slate-500 dark:text-slate-400">{P.movedLinesNote}</p>}
      <div className="flex items-center justify-between gap-2 flex-wrap">
        {!readOnly && <button
          type="button"
          onClick={add}
          className="inline-flex items-center gap-1.5 h-9 px-2.5 -ml-1 rounded-md text-[13px] font-medium text-[#1E75BB] dark:text-[#5BA3DC] hover:bg-[#E8F1FA] dark:hover:bg-[#1E75BB]/15"
        >
          <Plus className="w-4 h-4" aria-hidden />
          {P.addItem}
        </button>}
        <ItemsWeightNote itemsKg={linesKg(lines)} packageKg={packageKg} />
      </div>
      {invalidLine >= 0 && <p className="mt-1 text-xs text-red-600 dark:text-red-400">{P.validationItemName}</p>}
    </div>
  );
};

/** Read-only item lines under a package: "Shirts  10 × 0.25 kg" (+ how many are left when some moved).
 * Identical lines (same name and kg each) are shown as one; long lists show 3 lines and a "Show all" button. */
export const PackageContentsList: React.FC<{
  item: { contents: PackageContentWithDetails[]; weight_kg: number; contents_weight_kg: number; opened: boolean };
  className?: string;
  max?: number;
}> = ({ item, className = '', max = 3 }) => {
  const [open, setOpen] = useState(false);
  if (!item.contents.length) return null;

  const groups: { key: string; name: string; kg: number | null; qty: number; stored: number }[] = [];
  for (const c of item.contents) {
    const key = `${(c.name || '').trim().toLowerCase()}|${c.weight_per_piece_kg ?? ''}`;
    const g = groups.find((x) => x.key === key);
    if (g) {
      g.qty += c.qty;
      g.stored += c.stored_qty;
    } else groups.push({ key, name: c.name || P.itemName, kg: c.weight_per_piece_kg, qty: c.qty, stored: c.stored_qty });
  }
  const shown = open ? groups : groups.slice(0, max);
  const hidden = groups.length - shown.length;
  const diff = Math.round((item.weight_kg - item.contents_weight_kg) * 100) / 100;

  return (
    <div className={`mt-1.5 rounded-md bg-slate-50 dark:bg-slate-800/50 px-2 py-1.5 ${className}`}>
      <ul className="space-y-0.5">
        {shown.map((g) => {
          const moved = item.opened && g.stored < g.qty;
          return (
            <li key={g.key} className="flex items-baseline gap-2 text-xs min-w-0">
              <span className="min-w-0 flex-1 truncate text-slate-700 dark:text-slate-200">{g.name}</span>
              <span className="shrink-0 tabular-nums text-slate-500 dark:text-slate-400">
                {g.qty} × {g.kg == null ? P.noKg : formatKg(g.kg)}
              </span>
              {moved && <span className="shrink-0 tabular-nums text-amber-700 dark:text-amber-400">{strings.repacking.piecesLeft(g.stored)}</span>}
            </li>
          );
        })}
      </ul>
      {(hidden > 0 || open) && groups.length > max && (
        <button
          type="button"
          onClick={() => setOpen((v) => !v)}
          aria-expanded={open}
          className="mt-0.5 -ml-1 h-7 px-1 rounded text-xs font-medium text-[#1E75BB] dark:text-[#5BA3DC] inline-flex items-center gap-0.5 hover:underline"
        >
          {open ? P.showLess : P.showAllItems(groups.length)}
          <ChevronDown className={`w-3.5 h-3.5 transition-transform ${open ? 'rotate-180' : ''}`} aria-hidden />
        </button>
      )}
      {item.contents_weight_kg > 0 && item.weight_kg > 0 && diff < 0 && (
        <p className="mt-0.5 text-xs text-amber-700 dark:text-amber-400 tabular-nums">
          {P.itemsTotal(formatKg(item.contents_weight_kg))} · {P.itemsHeavier}
        </p>
      )}
    </div>
  );
};
