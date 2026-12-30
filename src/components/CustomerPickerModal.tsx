import React, { useEffect, useMemo, useState } from 'react';
import { Customer } from '../types';
import { strings } from '../strings';
import { X, Search } from 'lucide-react';

interface CustomerPickerModalProps {
  isOpen: boolean;
  onClose: () => void;
  customers: Customer[];
  onSelectCustomer: (customer: Customer) => void;
}

const R = strings.receive;

export const CustomerPickerModal: React.FC<CustomerPickerModalProps> = ({
  isOpen,
  onClose,
  customers,
  onSelectCustomer,
}) => {
  const [search, setSearch] = useState('');

  // Fresh search each time it opens; Esc closes
  useEffect(() => {
    if (!isOpen) return;
    setSearch('');
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [isOpen, onClose]);

  const filtered = useMemo(() => {
    const q = search.toLowerCase().trim();
    if (!q) return customers;
    return customers.filter(
      (c) =>
        c.name.toLowerCase().includes(q) ||
        c.code.toLowerCase().includes(q) ||
        (c.phone && c.phone.toLowerCase().includes(q)) ||
        (c.address && c.address.toLowerCase().includes(q))
    );
  }, [customers, search]);

  if (!isOpen) return null;

  return (
    <div className="fixed inset-0 z-[60] flex flex-col justify-end sm:justify-center sm:items-center sm:p-6 font-ui">
      <div className="absolute inset-0 bg-slate-950/50 dark:bg-black/80 backdrop-blur-[2px] motion-safe:animate-fade-in" onClick={onClose} aria-hidden />
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="customer-picker-title"
        className="relative w-full sm:max-w-[440px] max-h-[85dvh] sm:max-h-[80vh] flex flex-col bg-white dark:bg-slate-900 rounded-t-2xl sm:rounded-xl shadow-2xl dark:ring-1 dark:ring-white/10 overflow-hidden text-slate-800 dark:text-slate-100 motion-safe:animate-sheet-up"
      >
        {/* Header + search */}
        <div className="shrink-0 border-b border-slate-200 dark:border-slate-800">
          <div className="sm:hidden mx-auto mt-1.5 h-1 w-8 rounded-full bg-slate-300 dark:bg-slate-700" aria-hidden />
          <div className="flex items-center gap-2 pl-4 pr-1.5 h-12">
            <h2 id="customer-picker-title" className="flex-1 text-[15px] font-semibold text-slate-900 dark:text-white">
              {R.savedCustomersTitle}
              <span className="ml-1.5 font-normal text-slate-400 tabular-nums">{customers.length}</span>
            </h2>
            <button
              type="button"
              onClick={onClose}
              aria-label={R.closeLabel}
              className="w-9 h-9 rounded-md flex items-center justify-center text-slate-400 hover:text-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 dark:hover:text-white transition-colors"
            >
              <X className="w-5 h-5" />
            </button>
          </div>
          <div className="px-3 pb-3">
            <div className="flex items-center h-10 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 focus-within:ring-2 focus-within:ring-[#1E75BB]/20 focus-within:border-[#1E75BB]">
              <Search className="ml-3 w-4 h-4 text-slate-400 shrink-0" aria-hidden />
              <input
                type="search"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder={R.searchCustomersPlaceholder}
                aria-label={R.searchCustomersPlaceholder}
                autoFocus
                autoComplete="off"
                enterKeyHint="search"
                className="min-w-0 flex-1 h-full px-2 bg-transparent text-base sm:text-sm text-slate-900 dark:text-slate-100 placeholder:text-slate-400 focus:outline-none [&::-webkit-search-cancel-button]:hidden"
              />
              {search && (
                <button
                  type="button"
                  onClick={() => setSearch('')}
                  aria-label={R.clearSearch}
                  className="w-9 h-full shrink-0 flex items-center justify-center text-slate-400 hover:text-slate-700"
                >
                  <X className="w-4 h-4" />
                </button>
              )}
            </div>
          </div>
        </div>

        {/* List */}
        <div className="flex-1 min-h-0 overflow-y-auto overscroll-contain py-1 pb-[max(0.25rem,env(safe-area-inset-bottom))]">
          {filtered.length === 0 ? (
            <p className="px-4 py-10 text-center text-[13px] text-slate-500 dark:text-slate-400">{R.noCustomerMatch(search.trim())}</p>
          ) : (
            <ul>
              {filtered.map((c) => (
                <li key={c.id}>
                  <button
                    type="button"
                    onClick={() => {
                      onSelectCustomer(c);
                      onClose();
                    }}
                    className="w-full min-h-[52px] px-4 py-1.5 flex items-center gap-3 text-left hover:bg-slate-50 dark:hover:bg-slate-800/70 focus:outline-none focus-visible:bg-slate-100 dark:focus-visible:bg-slate-800 transition-colors"
                  >
                    <span className="min-w-0 flex-1">
                      <span className="block text-sm font-medium text-slate-900 dark:text-white truncate">{c.name}</span>
                      <span className="block text-xs text-slate-500 dark:text-slate-400 truncate tabular-nums">
                        {c.phone || R.noPhone}
                        {c.address && <> · {c.address}</>}
                      </span>
                    </span>
                    <span className="shrink-0 px-1.5 h-5 inline-flex items-center rounded bg-[#E8F1FA] dark:bg-[#1E75BB]/20 text-[11px] font-semibold tabular-nums text-[#1E75BB] dark:text-[#5BA3DC]">
                      {c.code}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>
    </div>
  );
};
