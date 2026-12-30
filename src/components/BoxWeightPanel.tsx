import React, { useState } from 'react';
import { Loader2 } from 'lucide-react';
import type { BoxWithDetails } from '../data';
import { strings } from '../strings';
import { KG_RE, SizeField, sizeInput } from './PackageCard';
import { formatKg } from '../utils/format';

/**
 * Form for the box weight (scale reading) and size, both optional and editable any time.
 * Opened from the Weight figure in the box header. Empty weight = the items weight is used.
 */
const P = strings.pkg;

export type BoxDetailsInput = { weight_kg: number | null; length_cm: number | null; width_cm: number | null; height_cm: number | null; size_note: string | null };

export const BoxWeightEditor: React.FC<{
  box: BoxWithDetails;
  onSave: (data: BoxDetailsInput) => Promise<void>;
  onClose: () => void;
}> = ({ box, onSave, onClose }) => {
  const weighed = box.weight_kg != null && box.weight_kg > 0;
  const [saving, setSaving] = useState(false);
  const [kg, setKg] = useState(weighed ? String(box.weight_kg) : '');
  const [size, setSize] = useState({
    l: box.length_cm ? String(box.length_cm) : '',
    w: box.width_cm ? String(box.width_cm) : '',
    h: box.height_cm ? String(box.height_cm) : '',
    note: box.size_note || '',
  });
  // remount SizeField on Clear so it drops back to L×W×H
  const [sizeKey, setSizeKey] = useState(0);

  const num = (v: string) => (v.trim() === '' ? null : parseFloat(v) || null);
  const save = async () => {
    setSaving(true);
    try {
      const s = sizeInput(size.l, size.w, size.h, size.note);
      await onSave({ weight_kg: num(kg), length_cm: s.length_cm || null, width_cm: s.width_cm || null, height_cm: s.height_cm || null, size_note: s.size_note });
      onClose();
    } catch {
      // the screen already showed the error; keep the form open
    } finally {
      setSaving(false);
    }
  };

    return (
      <div className="space-y-3 rounded-lg border border-[#1E75BB]/40 bg-white dark:bg-slate-900 p-3">
        <div className="grid grid-cols-[minmax(0,2fr)_minmax(0,3fr)] gap-3">
          <label className="min-w-0 block">
            <span className="block text-xs font-medium text-slate-600 dark:text-slate-400 mb-1">{P.boxWeight}</span>
            <span className="flex items-center h-10 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 focus-within:ring-2 focus-within:ring-[#1E75BB]/20 focus-within:border-[#1E75BB]">
              <input
                type="text"
                inputMode="decimal"
                autoFocus
                value={kg}
                placeholder={box.contents_weight_kg ? box.contents_weight_kg.toFixed(2) : '0.00'}
                onChange={(e) => {
                  const v = e.target.value.replace(',', '.');
                  if (KG_RE.test(v)) setKg(v);
                }}
                className="min-w-0 flex-1 h-full pl-3 bg-transparent text-base md:text-sm font-medium tabular-nums focus:outline-none"
              />
              <span className="px-2.5 text-xs text-slate-400">kg</span>
            </span>
          </label>
          <SizeField
            key={sizeKey}
            label={P.boxSize}
            l={size.l} w={size.w} h={size.h} note={size.note}
            onChange={(k, v) => setSize((d) => ({ ...d, [k]: v }))}
          />
        </div>
        {/* Likely a typo: warn, but still allow saving */}
        {parseFloat(kg) > 0 && parseFloat(kg) < box.contents_weight_kg && (
          <p role="status" className="text-xs text-amber-700 dark:text-amber-400">{P.boxLighterThanItems(formatKg(box.contents_weight_kg))}</p>
        )}
        <div className="flex items-center justify-end gap-2">
          {(weighed || (box.length_cm || 0) > 0 || !!box.size_note) && (
            <button
              type="button"
              onClick={() => {
                setKg('');
                setSize({ l: '', w: '', h: '', note: '' });
                setSizeKey((n) => n + 1);
              }}
              className="mr-auto h-9 px-2 rounded-lg text-[13px] font-medium text-slate-500 hover:text-slate-800 dark:hover:text-slate-200"
            >
              {P.clear}
            </button>
          )}
          <button type="button" onClick={onClose} className="h-9 px-3.5 rounded-lg text-[13px] font-medium text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800">
            {strings.parcelDetail.cancel}
          </button>
          <button
            type="button"
            onClick={save}
            disabled={saving}
            className="h-9 min-w-[80px] px-4 rounded-lg bg-[#1E75BB] hover:bg-[#165B94] text-white text-[13px] font-semibold flex items-center justify-center gap-1.5 disabled:opacity-70"
          >
            {saving && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
            {strings.parcelDetail.save}
          </button>
        </div>
      </div>
    );
};
