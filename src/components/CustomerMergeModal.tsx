import React, { useEffect, useMemo, useState } from 'react';
import { useRepository, Customer, ParcelWithDetails } from '../data';
import { useAuth } from '../context/AuthContext';
import { useDialog } from '../context/DialogContext';
import { strings } from '../strings';
import { formatKg } from '../utils/format';
import { AlertCircle, ArrowDown, Loader2, Search, X } from 'lucide-react';

const C = strings.customers;
const MAX_RESULTS = 8;

interface CustomerMergeModalProps {
  customers: Customer[];
  parcels: ParcelWithDetails[];
  initialTargetCustomerId?: string | null;
  onClose: () => void;
  onMerged: () => void;
}

type Stats = { parcels: number; kg: number };

export const CustomerMergeModal: React.FC<CustomerMergeModalProps> = ({
  customers,
  parcels,
  initialTargetCustomerId,
  onClose,
  onMerged,
}) => {
  const repository = useRepository();
  const { user } = useAuth();
  const { showConfirm } = useDialog();

  // Nothing is pre-picked (except a customer the page was already showing), so a wrong pair can't be merged by accident.
  const [targetId, setTargetId] = useState<string>(initialTargetCustomerId || '');
  const [sourceId, setSourceId] = useState<string>('');
  const [openSlot, setOpenSlot] = useState<'source' | 'target' | null>('source');
  const [isMerging, setIsMerging] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const stats = useMemo(() => {
    const map = new Map<string, Stats>();
    for (const p of parcels) {
      const s = map.get(p.customer_id) || { parcels: 0, kg: 0 };
      s.parcels += 1;
      s.kg += p.total_weight_kg || 0;
      map.set(p.customer_id, s);
    }
    return map;
  }, [parcels]);
  const statsFor = (id: string): Stats => stats.get(id) || { parcels: 0, kg: 0 };

  const source = customers.find((c) => c.id === sourceId);
  const target = customers.find((c) => c.id === targetId);
  const s = statsFor(sourceId);
  const t = statsFor(targetId);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || isMerging || document.querySelector('dialog[open]')) return;
      onClose();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [isMerging, onClose]);

  const handleMerge = async () => {
    if (!source || !target || source.id === target.id) return;
    const ok = await showConfirm(C.mergeConfirmMsg(source.name, target.name, s.parcels, formatKg(s.kg)), {
      title: C.mergeConfirmTitle,
      tone: 'danger',
      confirmText: C.mergeConfirmButton,
    });
    if (!ok) return;

    setIsMerging(true);
    setError(null);
    try {
      const userId = user?.id || crypto.randomUUID();
      await repository.mergeCustomers(source.id, target.id, userId);
      onMerged();
      onClose();
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : C.mergeFailed);
    } finally {
      setIsMerging(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex flex-col justify-end md:justify-center md:items-center md:p-6 font-ui">
      <div className="absolute inset-0 bg-slate-950/50 dark:bg-black/80 backdrop-blur-[2px] motion-safe:animate-fade-in" onClick={() => !isMerging && onClose()} aria-hidden />
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="merge-title"
        className="relative z-10 w-full md:max-w-[520px] max-h-[94dvh] md:max-h-[88vh] flex flex-col bg-white dark:bg-slate-900 rounded-t-2xl md:rounded-xl shadow-2xl dark:ring-1 dark:ring-white/10 overflow-hidden text-slate-800 dark:text-slate-100 motion-safe:animate-sheet-up"
      >
        {/* Header */}
        <div className="shrink-0 border-b border-slate-200 dark:border-slate-800">
          <div className="md:hidden mx-auto mt-1.5 h-1 w-8 rounded-full bg-slate-300 dark:bg-slate-700" aria-hidden />
          <div className="flex items-start gap-2 pl-4 pr-1.5 pt-2.5 pb-3">
            <div className="min-w-0 flex-1">
              <h2 id="merge-title" className="text-[17px] font-semibold text-slate-900 dark:text-white">
                {C.mergeTitle}
              </h2>
              <p className="mt-0.5 text-[13px] text-slate-500 dark:text-slate-400">{C.mergeSub}</p>
            </div>
            <button
              type="button"
              onClick={onClose}
              disabled={isMerging}
              aria-label={strings.common.cancel}
              className="w-9 h-9 shrink-0 rounded-md flex items-center justify-center text-slate-400 hover:text-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 dark:hover:text-white"
            >
              <X className="w-5 h-5" />
            </button>
          </div>
        </div>

        {/* Body */}
        <div className="flex-1 min-h-0 overflow-y-auto overscroll-contain px-4 py-4 bg-[#F4F5F7] dark:bg-slate-950">
          <CustomerSlot
            label={C.mergeDuplicate}
            tag={C.mergeDeleteTag}
            tone="delete"
            customers={customers}
            excludeId={targetId}
            value={source}
            stats={s}
            statsFor={statsFor}
            open={openSlot === 'source'}
            onOpen={() => setOpenSlot('source')}
            onPick={(id) => {
              setSourceId(id);
              setOpenSlot(targetId ? null : 'target');
              setError(null);
            }}
            disabled={isMerging}
          />

          <div className="flex items-center gap-2 py-2 pl-4 text-xs text-slate-500 dark:text-slate-400" aria-hidden>
            <ArrowDown className="w-4 h-4" />
            {C.mergeInto}
          </div>

          <CustomerSlot
            label={C.mergeKeep}
            tag={C.mergeKeepTag}
            tone="keep"
            customers={customers}
            excludeId={sourceId}
            value={target}
            stats={t}
            statsFor={statsFor}
            open={openSlot === 'target'}
            onOpen={() => setOpenSlot('target')}
            onPick={(id) => {
              setTargetId(id);
              setOpenSlot(sourceId ? null : 'source');
              setError(null);
            }}
            disabled={isMerging}
          />

          {source && target && (
            <div className="mt-3 flex items-center justify-between gap-3 px-3 py-2.5 rounded-lg bg-[#E8F1FA] dark:bg-[#1E75BB]/15 text-[13px]">
              <span className="text-slate-600 dark:text-slate-300 shrink-0">{C.mergeAfter}</span>
              <span className="min-w-0 truncate text-right tabular-nums">
                <span className="font-medium text-slate-900 dark:text-white">{target.name}</span>
                <span className="text-slate-500 dark:text-slate-400">
                  {' · '}
                  {C.parcelsN(s.parcels + t.parcels)} ·{' '}
                </span>
                <span className="font-semibold text-slate-900 dark:text-white">{formatKg(s.kg + t.kg)}</span>
              </span>
            </div>
          )}

          {error && (
            <p role="alert" className="mt-3 flex items-start gap-1.5 text-[13px] text-red-600 dark:text-red-400">
              <AlertCircle className="w-4 h-4 mt-px shrink-0" aria-hidden />
              {error}
            </p>
          )}
        </div>

        {/* Footer */}
        <div className="shrink-0 flex items-center gap-3 px-4 py-2.5 border-t border-slate-200 dark:border-slate-800 pb-[max(0.625rem,env(safe-area-inset-bottom))]">
          <span className="min-w-0 flex-1 text-xs text-slate-500 dark:text-slate-400">{C.mergeUndo}</span>
          <button
            type="button"
            onClick={onClose}
            disabled={isMerging}
            className="h-10 px-4 rounded-lg text-[13px] font-semibold text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800"
          >
            {strings.common.cancel}
          </button>
          <button
            type="button"
            onClick={handleMerge}
            disabled={isMerging || !source || !target || source.id === target.id}
            className="h-10 px-5 rounded-lg bg-red-600 hover:bg-red-700 disabled:bg-slate-300 dark:disabled:bg-slate-700 text-white text-[13px] font-semibold flex items-center gap-1.5 transition-colors"
          >
            {isMerging && <Loader2 className="w-4 h-4 animate-spin" />}
            {C.mergeButton}
          </button>
        </div>
      </div>
    </div>
  );
};

// ---------------------------------------------------------------------------

const CustomerSlot: React.FC<{
  label: string;
  tag: string;
  tone: 'delete' | 'keep';
  customers: Customer[];
  excludeId: string;
  value: Customer | undefined;
  stats: Stats;
  statsFor: (id: string) => Stats;
  open: boolean;
  onOpen: () => void;
  onPick: (id: string) => void;
  disabled: boolean;
}> = ({ label, tag, tone, customers, excludeId, value, stats, statsFor, open, onOpen, onPick, disabled }) => {
  const [query, setQuery] = useState('');
  useEffect(() => {
    if (open) setQuery('');
  }, [open]);

  const matches = useMemo(() => {
    const q = query.trim().toLowerCase();
    const list = customers.filter(
      (c) =>
        c.id !== excludeId &&
        (!q || c.name.toLowerCase().includes(q) || c.code?.toLowerCase().includes(q) || (c.phone || '').includes(q))
    );
    return list.sort((a, b) => a.name.localeCompare(b.name));
  }, [customers, excludeId, query]);

  const tagClass =
    tone === 'delete'
      ? 'bg-red-50 text-red-700 dark:bg-red-950/40 dark:text-red-300'
      : 'bg-[#E8F1FA] text-[#1E75BB] dark:bg-[#1E75BB]/20 dark:text-[#8CC4F0]';

  return (
    <section className="rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 overflow-hidden">
      <div className="flex items-center justify-between gap-2 px-3 pt-2.5">
        <h3 className="text-xs font-medium text-slate-600 dark:text-slate-400">{label}</h3>
        <span className={`inline-flex items-center h-5 px-1.5 rounded text-[11px] font-semibold uppercase tracking-wide [text-box:trim-both_cap_alphabetic] ${tagClass}`}>
          {tag}
        </span>
      </div>

      {!open && !value ? (
        <div className="px-3 pt-1.5 pb-2.5">
          <button
            type="button"
            onClick={onOpen}
            disabled={disabled}
            className="w-full h-10 px-3 rounded-lg border border-dashed border-slate-300 dark:border-slate-700 text-[13px] font-medium text-slate-500 dark:text-slate-400 hover:border-[#1E75BB] hover:text-[#1E75BB] flex items-center gap-2"
          >
            <Search className="w-4 h-4" />
            {C.mergeChoose}
          </button>
        </div>
      ) : value && !open ? (
        <div className="flex items-center gap-3 px-3 pt-1.5 pb-2.5">
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-1.5 min-w-0">
              <span className="min-w-0 truncate text-sm font-semibold text-slate-900 dark:text-white" title={value.name}>
                {value.name}
              </span>
              <CodeTag code={value.code} />
            </div>
            <div className="mt-0.5 truncate text-xs text-slate-500 dark:text-slate-400 tabular-nums">
              {value.phone ? `${value.phone} · ` : ''}
              {C.parcelsN(stats.parcels)} · {formatKg(stats.kg)}
            </div>
          </div>
          <button
            type="button"
            onClick={onOpen}
            disabled={disabled}
            className="shrink-0 h-8 px-2.5 rounded-md text-[13px] font-semibold text-[#1E75BB] dark:text-[#5AA7E6] hover:bg-[#E8F1FA] dark:hover:bg-[#1E75BB]/10"
          >
            {C.mergeChange}
          </button>
        </div>
      ) : (
        <div className="pt-2">
          <div className="relative px-3">
            <Search className="w-4 h-4 text-slate-400 absolute left-6 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={C.mergeSearch}
              aria-label={`${label}: ${C.mergeSearch}`}
              disabled={disabled}
              autoFocus
              className="w-full h-10 pl-9 pr-3 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-lg text-base md:text-[13px] text-slate-900 dark:text-slate-100 placeholder:text-slate-400 focus:outline-none focus:border-[#1E75BB] focus:ring-2 focus:ring-[#1E75BB]/20 [&::-webkit-search-cancel-button]:hidden"
            />
          </div>
          <ul className="mt-2 border-t border-slate-100 dark:border-slate-800 divide-y divide-slate-100 dark:divide-slate-800">
            {matches.length === 0 ? (
              <li className="px-3 py-4 text-center text-[13px] text-slate-500 dark:text-slate-400">{C.mergeNoMatch}</li>
            ) : (
              matches.slice(0, MAX_RESULTS).map((c) => {
                const st = statsFor(c.id);
                return (
                  <li key={c.id}>
                    <button
                      type="button"
                      onClick={() => {
                        onPick(c.id);
                      }}
                      className={`w-full flex items-center gap-3 px-3 py-2 text-left hover:bg-slate-50 dark:hover:bg-slate-800/60 ${
                        value?.id === c.id ? 'bg-[#E8F1FA]/70 dark:bg-[#1E75BB]/10' : ''
                      }`}
                    >
                      <span className="min-w-0 flex-1">
                        <span className="flex items-center gap-1.5 min-w-0">
                          <span className="min-w-0 truncate text-sm font-medium text-slate-900 dark:text-white">{c.name}</span>
                          <CodeTag code={c.code} />
                        </span>
                        {c.phone && <span className="block truncate text-xs text-slate-500 dark:text-slate-400 tabular-nums">{c.phone}</span>}
                      </span>
                      <span className="shrink-0 text-right text-xs text-slate-500 dark:text-slate-400 tabular-nums">
                        {C.parcelsN(st.parcels)}
                        <span className="block text-[13px] font-semibold text-slate-900 dark:text-white">{formatKg(st.kg)}</span>
                      </span>
                    </button>
                  </li>
                );
              })
            )}
            {matches.length > MAX_RESULTS && (
              <li className="px-3 py-2 text-xs text-slate-500 dark:text-slate-400">{C.mergeMore(matches.length - MAX_RESULTS)}</li>
            )}
          </ul>
        </div>
      )}
    </section>
  );
};

const CodeTag: React.FC<{ code?: string | null }> = ({ code }) =>
  code ? (
    <span className="shrink-0 inline-flex items-center h-5 px-1.5 rounded bg-[#E8F1FA] dark:bg-[#1E75BB]/20 text-[#1E75BB] dark:text-[#8CC4F0] text-[11px] font-semibold tabular-nums">
      {code}
    </span>
  ) : null;
