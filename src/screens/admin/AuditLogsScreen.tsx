import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { useRepository, EnrichedStatusHistory, StaffUser } from '../../data';
import { strings } from '../../strings';
import { logDevError } from '../../utils/logger';
import { formatTime, monthName, withWeekday } from '../../utils/format';
import { StatusTag, StatusTone } from '../../components/StatusTag';
import {
  ArrowRight,
  Boxes,
  ChevronDown,
  Download,
  FileText,
  Loader2,
  Package,
  RefreshCw,
  Search,
  SlidersHorizontal,
  Truck,
  Users,
  UserCog,
  X,
} from 'lucide-react';

const A = strings.audit;
/** How many rows the server returns (unchanged from before). */
const FETCH_LIMIT = 300;
/** Rows rendered at a time; more appear as you scroll. */
const RENDER_STEP = 60;

type EntityFilter = 'all' | 'parcel' | 'box' | 'courier' | 'customer' | 'staff';

// Getters: labels are read when shown, so they follow the language switch.
const ENTITY_TABS: { id: EntityFilter; label: string }[] = [
  { id: 'all', get label() { return A.typeAll; } },
  { id: 'parcel', get label() { return A.typeParcel; } },
  { id: 'box', get label() { return A.typeBox; } },
  { id: 'courier', get label() { return A.typeCourier; } },
  { id: 'customer', get label() { return A.typeCustomer; } },
  { id: 'staff', get label() { return A.typeStaff; } },
];

const ENTITY_ICON: Record<string, React.ElementType> = {
  parcel: Package,
  box: Boxes,
  courier: Truck,
  customer: Users,
  staff: UserCog,
};

const STATUS_TONE: Record<string, StatusTone> = {
  stored: 'stored',
  partial: 'partial',
  packed: 'packed',
  in_transit: 'in_transit',
  in_ygn: 'in_ygn',
  delivered: 'delivered',
  to_be_returned: 'to_be_returned',
  returned: 'returned',
  draft: 'loading',
  loading: 'loading',
  deleted: 'deleted',
  ranong: 'in_transit',
  mae_sot: 'in_transit',
  payathonzu: 'in_transit',
};

function statusLabel(s: string): string {
  const U = strings.ui;
  const known: Record<string, string> = {
    draft: U.stLoading,
    loading: U.stLoading,
    stored: U.stStored,
    packed: U.stPacked,
    in_transit: U.stInTransit,
    in_ygn: U.stInYgn,
    delivered: U.stDelivered,
    to_be_returned: U.stToReturn,
    returned: U.stReturned,
    deleted: U.stDeleted,
    ranong: U.cpRanong,
    mae_sot: U.cpMaeSot,
    payathonzu: U.cpPayathonzu,
  };
  if (known[s]) return known[s];
  if (/^[A-Z]\d+$/.test(s)) return s; // customer codes from merges, e.g. C0012
  return s.replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
}

const Status: React.FC<{ value: string; muted?: boolean }> = ({ value, muted }) => (
  <StatusTag tone={muted ? 'neutral' : STATUS_TONE[value] || 'neutral'} label={statusLabel(value)} className="shrink-0" />
);

function dayKey(iso: string): string {
  const d = new Date(iso);
  if (isNaN(d.getTime())) return iso.slice(0, 10);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function dayLabel(key: string): string {
  const today = dayKey(new Date().toISOString());
  const y = new Date();
  y.setDate(y.getDate() - 1);
  if (key === today) return A.today;
  if (key === dayKey(y.toISOString())) return A.yesterday;
  const [yy, mm, dd] = key.split('-').map(Number);
  const d = new Date(yy, mm - 1, dd);
  const text = `${dd} ${monthName(mm - 1)}${yy !== new Date().getFullYear() ? ` ${yy}` : ''}`;
  return withWeekday(d, text);
}

function timeLabel(iso: string): string {
  const d = new Date(iso);
  if (isNaN(d.getTime())) return '';
  return formatTime(d);
}

const ROW_GRID = 'md:grid md:grid-cols-[72px_minmax(0,1.3fr)_minmax(0,1.6fr)_minmax(0,1fr)_minmax(0,2fr)] md:gap-4 md:items-center';

export const AuditLogsScreen: React.FC = () => {
  const repository = useRepository();

  const [logs, setLogs] = useState<EnrichedStatusHistory[]>([]);
  const [staffUsers, setStaffUsers] = useState<StaffUser[]>([]);
  const [loading, setLoading] = useState(true);
  const [hasLoaded, setHasLoaded] = useState(false);
  const [loadError, setLoadError] = useState(false);

  // Filters
  const [selectedStaffId, setSelectedStaffId] = useState<string>('all');
  const [selectedEntityType, setSelectedEntityType] = useState<EntityFilter>('all');
  const [dateFrom, setDateFrom] = useState<string>('');
  const [dateTo, setDateTo] = useState<string>('');
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [showFilters, setShowFilters] = useState(false);
  const [visibleCount, setVisibleCount] = useState(RENDER_STEP);

  const loadData = useCallback(async () => {
    setLoading(true);
    setLoadError(false);
    try {
      const [historyData, usersData] = await Promise.all([
        repository.getAllStatusHistory({
          staffId: selectedStaffId !== 'all' ? selectedStaffId : undefined,
          entityType: selectedEntityType !== 'all' ? selectedEntityType : undefined,
          dateFrom: dateFrom || undefined,
          dateTo: dateTo || undefined,
          limit: FETCH_LIMIT,
        }),
        repository.getStaffUsers(),
      ]);
      setLogs(historyData);
      setStaffUsers(usersData);
    } catch (err) {
      logDevError('Failed to load audit logs:', err);
      setLoadError(true);
    } finally {
      setLoading(false);
      setHasLoaded(true);
    }
  }, [repository, selectedStaffId, selectedEntityType, dateFrom, dateTo]);

  useEffect(() => {
    loadData();
  }, [loadData]);

  // Client-side text search across entity label, staff name, note
  const filteredLogs = useMemo(() => {
    if (!searchQuery.trim()) return logs;
    const q = searchQuery.trim().toLowerCase();
    return logs.filter((log) => {
      const labelMatch = (log.entity_label || '').toLowerCase().includes(q);
      const noteMatch = (log.note || '').toLowerCase().includes(q);
      const staffMatch = (log.changed_by_name || '').toLowerCase().includes(q);
      const statusMatch = `${log.from_status || ''} ${log.to_status}`.toLowerCase().includes(q);
      return labelMatch || noteMatch || staffMatch || statusMatch;
    });
  }, [logs, searchQuery]);

  useEffect(() => setVisibleCount(RENDER_STEP), [filteredLogs]);

  const groups = useMemo(() => {
    const out: { key: string; rows: EnrichedStatusHistory[] }[] = [];
    for (const log of filteredLogs.slice(0, visibleCount)) {
      const key = dayKey(log.changed_at);
      const last = out[out.length - 1];
      if (last && last.key === key) last.rows.push(log);
      else out.push({ key, rows: [log] });
    }
    return out;
  }, [filteredLogs, visibleCount]);

  const activeFilterCount =
    (selectedStaffId !== 'all' ? 1 : 0) + (selectedEntityType !== 'all' ? 1 : 0) + (dateFrom ? 1 : 0) + (dateTo ? 1 : 0);

  const clearFilters = () => {
    setSelectedStaffId('all');
    setSelectedEntityType('all');
    setDateFrom('');
    setDateTo('');
  };

  const handleExportCSV = () => {
    if (filteredLogs.length === 0) return;
    const headers = ['Timestamp', 'Staff Member', 'Entity Type', 'Entity Label', 'From Status', 'To Status', 'Note'];
    const rows = filteredLogs.map((l) => [
      `"${l.changed_at}"`,
      `"${l.changed_by_name}"`,
      `"${l.entity_type}"`,
      `"${l.entity_label || l.entity_id}"`,
      `"${l.from_status || 'Initial'}"`,
      `"${l.to_status}"`,
      `"${(l.note || '').replace(/"/g, '""')}"`,
    ]);

    const csvContent = 'data:text/csv;charset=utf-8,' + [headers.join(','), ...rows.map((e) => e.join(','))].join('\n');
    const encodedUri = encodeURI(csvContent);
    const link = document.createElement('a');
    link.setAttribute('href', encodedUri);
    link.setAttribute('download', `sk_cargo_audit_logs_${new Date().toISOString().split('T')[0]}.csv`);
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
  };

  // Render more rows as the user scrolls
  const moreRef = useRef(() => setVisibleCount((n) => n + RENDER_STEP));
  const observerRef = useRef<IntersectionObserver | null>(null);
  const sentinelRef = useCallback((el: HTMLDivElement | null) => {
    observerRef.current?.disconnect();
    observerRef.current = null;
    if (!el) return;
    observerRef.current = new IntersectionObserver((entries) => {
      if (entries.some((e) => e.isIntersecting)) moreRef.current();
    }, { rootMargin: '600px 0px' });
    observerRef.current.observe(el);
  }, []);
  useEffect(() => () => observerRef.current?.disconnect(), []);

  const selectClass =
    'w-full h-10 appearance-none pl-3 pr-8 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-lg text-base md:text-[13px] text-slate-900 dark:text-slate-100 focus:outline-none focus:border-[#1E75BB] focus:ring-2 focus:ring-[#1E75BB]/20 cursor-pointer';
  const dateClass =
    'w-full h-10 px-2.5 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-lg text-base md:text-[13px] text-slate-900 dark:text-slate-100 focus:outline-none focus:border-[#1E75BB] focus:ring-2 focus:ring-[#1E75BB]/20 dark:[color-scheme:dark]';
  const iconBtn =
    'w-10 h-10 shrink-0 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white hover:bg-slate-50 dark:hover:bg-slate-800 flex items-center justify-center transition-colors disabled:opacity-50';

  const staffSelect = (
    <div className="relative">
      <select value={selectedStaffId} onChange={(e) => setSelectedStaffId(e.target.value)} aria-label={A.staff} className={selectClass}>
        <option value="all">{A.allStaff}</option>
        {staffUsers.map((u) => (
          <option key={u.id} value={u.id}>
            {u.name}
          </option>
        ))}
      </select>
      <ChevronDown className="w-4 h-4 text-slate-400 absolute right-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
    </div>
  );

  const dateInputs = (
    <div className="grid grid-cols-2 gap-2">
      <label className="block">
        <input type="date" value={dateFrom} max={dateTo || undefined} onChange={(e) => setDateFrom(e.target.value)} aria-label={A.from} className={dateClass} />
      </label>
      <label className="block">
        <input type="date" value={dateTo} min={dateFrom || undefined} onChange={(e) => setDateTo(e.target.value)} aria-label={A.to} className={dateClass} />
      </label>
    </div>
  );

  const searchBox = (
    <div className="relative flex-1 min-w-0">
      <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
      <input
        type="search"
        placeholder={A.search}
        aria-label={A.search}
        value={searchQuery}
        onChange={(e) => setSearchQuery(e.target.value)}
        className="w-full h-10 pl-9 pr-9 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-lg text-base md:text-[13px] text-slate-900 dark:text-slate-100 placeholder:text-slate-400 focus:outline-none focus:border-[#1E75BB] focus:ring-2 focus:ring-[#1E75BB]/20 [&::-webkit-search-cancel-button]:hidden"
      />
      {searchQuery && (
        <button
          type="button"
          onClick={() => setSearchQuery('')}
          aria-label={A.clearSearch}
          className="absolute right-1 top-1/2 -translate-y-1/2 w-8 h-8 flex items-center justify-center text-slate-400 hover:text-slate-700 dark:hover:text-slate-200"
        >
          <X className="w-4 h-4" />
        </button>
      )}
    </div>
  );

  const typeTabs = (
    <div role="tablist" aria-label={A.type} className="flex gap-5 md:gap-6 overflow-x-auto scrollbar-none border-b border-slate-200 dark:border-slate-800">
      {ENTITY_TABS.map((tab) => {
        const active = selectedEntityType === tab.id;
        return (
          <button
            key={tab.id}
            type="button"
            role="tab"
            aria-selected={active}
            onClick={() => setSelectedEntityType(tab.id)}
            className={`-mb-px py-2 border-b-2 text-[13px] whitespace-nowrap transition-colors ${
              active
                ? 'border-[#1E75BB] text-[#1E75BB] dark:text-[#5AA7E6] dark:border-[#5AA7E6] font-semibold'
                : 'border-transparent text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white font-medium'
            }`}
          >
            {tab.label}
          </button>
        );
      })}
    </div>
  );

  const capped = logs.length >= FETCH_LIMIT;

  return (
    <div className="font-ui px-3 sm:px-5 lg:px-8 pt-3 lg:pt-6 pb-6 max-w-7xl mx-auto w-full">
      {/* Header */}
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <h1 className="text-xl font-semibold tracking-tight text-slate-900 dark:text-white">{A.title}</h1>
          <p className="text-[13px] text-slate-500 dark:text-slate-400 mt-0.5 tabular-nums">
            {!hasLoaded
              ? '\u00A0'
              : searchQuery.trim()
              ? A.shownOf(filteredLogs.length, logs.length)
              : A.countLabel(logs.length, capped)}
          </p>
        </div>
        <div className="flex items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={handleExportCSV}
            disabled={filteredLogs.length === 0}
            className="h-9 px-3 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 hover:bg-slate-50 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-200 text-[13px] font-semibold flex items-center gap-1.5 transition-colors disabled:opacity-50"
          >
            <Download className="w-4 h-4" />
            <span className="hidden sm:inline">{A.exportCsv}</span>
            <span className="sm:hidden">CSV</span>
          </button>
          <button type="button" onClick={loadData} disabled={loading} aria-label={A.refresh} title={A.refresh} className={`${iconBtn} !h-9 !w-9`}>
            <RefreshCw className={`w-4 h-4 ${loading && hasLoaded ? 'animate-spin' : ''}`} />
          </button>
        </div>
      </div>

      {/* Phone: search + filters button, filter panel */}
      <div className="md:hidden mt-3">
        <div className="flex gap-2">
          {searchBox}
          <button
            type="button"
            onClick={() => setShowFilters((v) => !v)}
            aria-expanded={showFilters}
            aria-label={A.filters}
            className={`${iconBtn} relative ${showFilters ? '!border-[#1E75BB] !text-[#1E75BB]' : ''}`}
          >
            <SlidersHorizontal className="w-4 h-4" />
            {activeFilterCount > 0 && (
              <span className="absolute -top-1.5 -right-1.5 min-w-[18px] h-[18px] px-1 rounded-full bg-[#1E75BB] text-white text-[11px] font-semibold flex items-center justify-center tabular-nums">
                {activeFilterCount}
              </span>
            )}
          </button>
        </div>
        {showFilters && (
          <div className="mt-2 p-3 rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 space-y-2.5">
            {staffSelect}
            {dateInputs}
            {activeFilterCount > 0 && (
              <button type="button" onClick={clearFilters} className="text-[13px] font-semibold text-[#1E75BB] dark:text-[#5AA7E6]">
                {A.clearFilters}
              </button>
            )}
          </div>
        )}
        <div className="mt-2">{typeTabs}</div>
      </div>

      {/* Desktop: one filter row + type tabs */}
      <div className="hidden md:block mt-5">
        <div className="flex items-center gap-2">
          <div className="flex-1 max-w-md">{searchBox}</div>
          <div className="w-48">{staffSelect}</div>
          <div className="w-72">{dateInputs}</div>
          {activeFilterCount > 0 && (
            <button type="button" onClick={clearFilters} className="h-10 px-3 rounded-lg text-[13px] font-semibold text-[#1E75BB] dark:text-[#5AA7E6] hover:bg-[#E8F1FA] dark:hover:bg-[#1E75BB]/10">
              {A.clearFilters}
            </button>
          )}
        </div>
        <div className="mt-3">{typeTabs}</div>
      </div>

      {/* List */}
      <div className="mt-3">
        {!hasLoaded ? (
          <RowsSkeleton />
        ) : loadError && logs.length === 0 ? (
          <EmptyState text={A.loadFailed} />
        ) : filteredLogs.length === 0 ? (
          <EmptyState
            text={searchQuery.trim() || activeFilterCount > 0 ? A.empty : A.emptyAll}
            action={
              activeFilterCount > 0 || searchQuery.trim()
                ? {
                    label: A.clearFilters,
                    onClick: () => {
                      clearFilters();
                      setSearchQuery('');
                    },
                  }
                : undefined
            }
          />
        ) : (
          <div className={`rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 overflow-clip transition-opacity ${loading ? 'opacity-60' : ''}`}>
            <div className={`hidden ${ROW_GRID} px-4 h-9 bg-slate-50 dark:bg-slate-800/60 border-b border-slate-200 dark:border-slate-800 text-xs font-medium text-slate-500 dark:text-slate-400`}>
              <span>{A.colTime}</span>
              <span>{A.colItem}</span>
              <span>{A.colChange}</span>
              <span>{A.colBy}</span>
              <span>{A.colNote}</span>
            </div>
            {groups.map((g) => (
              <section key={g.key} aria-label={dayLabel(g.key)}>
                <h2 className="sticky top-0 md:static z-10 px-4 h-8 flex items-center bg-slate-50/95 dark:bg-slate-800/80 backdrop-blur-sm border-b border-slate-200 dark:border-slate-800 text-xs font-semibold text-slate-600 dark:text-slate-300">
                  {dayLabel(g.key)}
                  <span className="ml-1.5 font-normal text-slate-400 tabular-nums">{g.rows.length}</span>
                </h2>
                <ul className="divide-y divide-slate-100 dark:divide-slate-800">
                  {g.rows.map((log) => (
                    <LogRow key={log.id} log={log} />
                  ))}
                </ul>
              </section>
            ))}
            {visibleCount < filteredLogs.length && (
              <div ref={sentinelRef} className="py-4 flex items-center justify-center gap-2 text-[13px] text-slate-500 dark:text-slate-400 border-t border-slate-100 dark:border-slate-800">
                <Loader2 className="w-4 h-4 animate-spin" />
                {A.loadingMore}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
};

// ---------------------------------------------------------------------------

const LogRow: React.FC<{ log: EnrichedStatusHistory }> = ({ log }) => {
  const Icon = ENTITY_ICON[log.entity_type] || FileText;
  const label = log.entity_label || log.entity_id;
  const change = (
    <span className="flex items-center gap-1.5 min-w-0 flex-wrap">
      {log.from_status && (
        <>
          <Status value={log.from_status} muted />
          <ArrowRight className="w-3 h-3 text-slate-400 shrink-0" aria-label="to" />
        </>
      )}
      <Status value={log.to_status} />
    </span>
  );

  return (
    <li className={`px-4 py-2.5 ${ROW_GRID}`}>
      {/* Phone */}
      <div className="md:hidden">
        <div className="flex items-center gap-2">
          <Icon className="w-3.5 h-3.5 text-slate-400 shrink-0" aria-hidden />
          <span className="min-w-0 truncate text-sm font-semibold text-slate-900 dark:text-white tabular-nums" title={label}>
            {label}
          </span>
          <span className="ml-auto shrink-0 text-xs text-slate-500 dark:text-slate-400 tabular-nums">{timeLabel(log.changed_at)}</span>
        </div>
        <div className="mt-1 flex items-center justify-between gap-2">
          {change}
          <span className="shrink-0 max-w-[45%] truncate text-xs text-slate-500 dark:text-slate-400">{A.by(log.changed_by_name)}</span>
        </div>
        {log.note && <p className="mt-1 text-xs text-slate-500 dark:text-slate-400 line-clamp-2">{log.note}</p>}
      </div>

      {/* Desktop */}
      <span className="hidden md:block text-xs text-slate-500 dark:text-slate-400 tabular-nums">{timeLabel(log.changed_at)}</span>
      <span className="hidden md:flex items-center gap-2 min-w-0">
        <Icon className="w-3.5 h-3.5 text-slate-400 shrink-0" aria-hidden />
        <span className="truncate text-[13px] font-semibold text-slate-900 dark:text-white tabular-nums" title={label}>
          {label}
        </span>
      </span>
      <span className="hidden md:block min-w-0">{change}</span>
      <span className="hidden md:block truncate text-[13px] text-slate-700 dark:text-slate-300" title={log.changed_by_name}>
        {log.changed_by_name}
      </span>
      <span className="hidden md:block truncate text-[13px] text-slate-500 dark:text-slate-400" title={log.note || undefined}>
        {log.note || '—'}
      </span>
    </li>
  );
};

const EmptyState: React.FC<{ text: string; action?: { label: string; onClick: () => void } }> = ({ text, action }) => (
  <div className="px-6 py-16 text-center bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg">
    <FileText className="w-10 h-10 text-slate-300 dark:text-slate-600 mx-auto" />
    <p className="mt-3 text-sm text-slate-600 dark:text-slate-300">{text}</p>
    {action && (
      <button type="button" onClick={action.onClick} className="mt-4 h-10 px-4 rounded-lg text-sm font-semibold text-[#1E75BB] hover:bg-blue-50 dark:hover:bg-slate-800">
        {action.label}
      </button>
    )}
  </div>
);

const RowsSkeleton: React.FC = () => (
  <div aria-label={strings.common.loading} className="rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 divide-y divide-slate-100 dark:divide-slate-800 overflow-hidden">
    {Array.from({ length: 8 }, (_, i) => (
      <div key={i} className="px-4 py-3 space-y-2 animate-pulse">
        <div className="h-3 w-1/3 rounded bg-slate-100 dark:bg-slate-800" />
        <div className="h-2.5 w-1/2 rounded bg-slate-100 dark:bg-slate-800" />
      </div>
    ))}
  </div>
);
