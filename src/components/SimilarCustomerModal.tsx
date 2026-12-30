import React, { useEffect } from 'react';
import { Customer } from '../types';
import { strings } from '../strings';

interface SimilarCustomerModalProps {
  isOpen: boolean;
  typedName: string;
  similarCustomers: Customer[];
  onUseCustomer: (customer: Customer) => void;
  onCreateAnyway: (phone?: string) => void;
  onCancel: () => void;
}

const R = strings.receive;

export const SimilarCustomerModal: React.FC<SimilarCustomerModalProps> = ({
  isOpen,
  typedName,
  similarCustomers,
  onUseCustomer,
  onCreateAnyway,
  onCancel,
}) => {
  useEffect(() => {
    if (!isOpen) return;
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onCancel();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [isOpen, onCancel]);

  if (!isOpen) return null;

  return (
    <div className="fixed inset-0 z-[60] flex items-center justify-center p-4 font-ui">
      <div className="absolute inset-0 bg-slate-950/50 dark:bg-black/80 backdrop-blur-[2px] motion-safe:animate-fade-in" onClick={onCancel} aria-hidden />
      <div
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="similar-title"
        aria-describedby="similar-desc"
        className="relative w-full max-w-sm bg-white dark:bg-slate-900 rounded-xl shadow-2xl dark:ring-1 dark:ring-white/10 overflow-hidden text-slate-800 dark:text-slate-100 motion-safe:animate-sheet-up"
      >
        <div className="p-4 pb-3 border-l-[3px] border-l-amber-500">
          <h2 id="similar-title" className="text-base font-semibold text-slate-900 dark:text-white">
            {R.similarCustomersTitle}
          </h2>
          <p id="similar-desc" className="mt-1 text-[13px] text-slate-600 dark:text-slate-300">
            <span className="font-medium text-slate-900 dark:text-white">“{typedName}”</span> — {R.similarCustomersSubtitle}
          </p>
        </div>

        {/* Matches */}
        <ul className="max-h-56 overflow-y-auto border-y border-slate-200 dark:border-slate-800 divide-y divide-slate-100 dark:divide-slate-800">
          {similarCustomers.map((c) => (
            <li key={c.id} className="flex items-center gap-3 px-4 py-2">
              <span className="min-w-0 flex-1">
                <span className="flex items-center gap-1.5 min-w-0">
                  <span className="text-sm font-medium text-slate-900 dark:text-white truncate">{c.name}</span>
                  <span className="shrink-0 px-1.5 h-5 inline-flex items-center rounded bg-[#E8F1FA] dark:bg-[#1E75BB]/20 text-[11px] font-semibold tabular-nums text-[#1E75BB] dark:text-[#5BA3DC]">
                    {c.code}
                  </span>
                </span>
                <span className="block text-xs text-slate-500 dark:text-slate-400 truncate tabular-nums">{c.phone || R.noPhone}</span>
              </span>
              <button
                type="button"
                onClick={() => onUseCustomer(c)}
                className="shrink-0 h-9 px-4 rounded-lg bg-[#1E75BB] hover:bg-[#165B94] text-white text-[13px] font-semibold transition-colors"
              >
                {R.useThisCustomerButton}
              </button>
            </li>
          ))}
        </ul>

        <div className="p-3 flex justify-end gap-2">
          <button
            type="button"
            onClick={onCancel}
            className="h-10 px-4 rounded-lg text-sm font-medium text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors"
          >
            {strings.common.cancel}
          </button>
          <button
            type="button"
            onClick={() => onCreateAnyway()}
            className="h-10 px-4 rounded-lg border border-slate-300 dark:border-slate-700 text-sm font-medium text-slate-800 dark:text-slate-100 hover:bg-slate-50 dark:hover:bg-slate-800 transition-colors"
          >
            {R.createNewAnywayButton}
          </button>
        </div>
      </div>
    </div>
  );
};
