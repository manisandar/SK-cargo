import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { useNavigate } from 'react-router-dom';
import { useRepository, AdminKPIData, DailyVolumeTrend, CourierWithDetails } from '../../data';
import { strings } from '../../strings';
import { getTodayIsoDate } from '../../utils/date';
import { logDevError } from '../../utils/logger';
import { formatKg, formatPkgs, formatTime, monthName, withWeekday } from '../../utils/format';
import { getLang } from '../../i18n';
import { dataQueryCache, getAdminKpiCacheKey } from '../../utils/inMemoryCache';
import { StatusTag, STATUS_STYLE, getCourierStatus } from '../../components/StatusTag';
import { Boxes, ChevronRight, MapPin, Truck, Warehouse } from 'lucide-react';

const D = strings.dashboard;

type Period = 'today' | '7d' | '30d' | 'month' | 'all' | 'custom';
type Metric = 'kg' | 'parcels' | 'pcs';
type Grain = 'day' | 'week' | 'month';

// Getters: labels are read when shown, so they follow the language switch.
const PERIODS: { id: Period; label: string; short: string }[] = [
  { id: 'today', get label() { return D.periodToday; }, get short() { return D.periodToday; } },
  { id: '7d', get label() { return D.period7; }, get short() { return getLang() === 'my' ? D.period7 : '7d'; } },
  { id: '30d', get label() { return D.period30; }, get short() { return getLang() === 'my' ? D.period30 : '30d'; } },
  { id: 'month', get label() { return D.periodMonth; }, get short() { return getLang() === 'my' ? D.periodMonth : 'Month'; } },
  { id: 'all', get label() { return D.periodAll; }, get short() { return getLang() === 'my' ? D.periodAll : 'All'; } },
  { id: 'custom', get label() { return D.periodCustom; }, get short() { return D.periodCustom; } },
];

// ---------------------------------------------------------------------------
// Date helpers (local dates as YYYY-MM-DD)
// ---------------------------------------------------------------------------

function toIso(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
function fromIso(s: string): Date {
  const [y, m, d] = s.split('-').map(Number);
  return new Date(y, m - 1, d);
}
function addDays(s: string, n: number): string {
  const d = fromIso(s);
  d.setDate(d.getDate() + n);
  return toIso(d);
}
function daysBetween(a: string, b: string): number {
  return Math.round((fromIso(b).getTime() - fromIso(a).getTime()) / 86400000);
}
function shortDate(s: string, withYear = false): string {
  const d = fromIso(s);
  const base = `${d.getDate()} ${monthName(d.getMonth())}`;
  return withYear || d.getFullYear() !== new Date().getFullYear() ? `${base} ${d.getFullYear()}` : base;
}

function rangeFor(period: Period, customFrom: string, customTo: string): { from: string; to: string } | undefined {
  const today = getTodayIsoDate();
  switch (period) {
    case 'today':
      return { from: today, to: today };
    case '7d':
      return { from: addDays(today, -6), to: today };
    case '30d':
      return { from: addDays(today, -29), to: today };
    case 'month':
      return { from: `${today.slice(0, 8)}01`, to: today };
    case 'custom': {
      const a = customFrom || today;
      const b = customTo || today;
      return a <= b ? { from: a, to: b } : { from: b, to: a };
    }
    default:
      return undefined; // all time
  }
}

// ---------------------------------------------------------------------------
// Trend series: fill the empty days (the server only sends days with intake),
// then group by week or month when the range is long.
// ---------------------------------------------------------------------------

interface Bucket {
  key: string; // first day of the bucket
  label: string; // axis label
  longLabel: string; // tooltip / table label
  kg: number;
  parcels: number;
  pcs: number;
  deliveredParcels: number;
}

function buildSeries(trends: DailyVolumeTrend[], range: { from: string; to: string } | undefined): { grain: Grain; buckets: Bucket[] } {
  if (trends.length === 0) return { grain: 'day', buckets: [] };
  const byDay = new Map(trends.map((t) => [t.date, t]));
  const from = range?.from || trends[0].date;
  const to = range?.to || getTodayIsoDate();
  const span = daysBetween(from, to) + 1;
  const grain: Grain = span <= 45 ? 'day' : span <= 182 ? 'week' : 'month';

  const out: Bucket[] = [];
  const index = new Map<string, Bucket>();
  for (let day = from; day <= to; day = addDays(day, 1)) {
    const d = fromIso(day);
    let key: string;
    let label: string;
    let longLabel: string;
    if (grain === 'day') {
      key = day;
      label = shortDate(day);
      longLabel = withWeekday(d, shortDate(day));
    } else if (grain === 'week') {
      const monday = new Date(d);
      monday.setDate(d.getDate() - ((d.getDay() + 6) % 7));
      key = toIso(monday);
      label = shortDate(key);
      longLabel = D.weekOf(shortDate(key));
    } else {
      key = `${day.slice(0, 7)}-01`;
      label = `${monthName(d.getMonth())} ${String(d.getFullYear()).slice(2)}`;
      longLabel = `${monthName(d.getMonth())} ${d.getFullYear()}`;
    }
    let b = index.get(key);
    if (!b) {
      b = { key, label, longLabel, kg: 0, parcels: 0, pcs: 0, deliveredParcels: 0 };
      index.set(key, b);
      out.push(b);
    }
    const t = byDay.get(day);
    if (t) {
      b.kg += t.weightKg || 0;
      b.parcels += t.lotsCount || 0;
      b.pcs += t.pieces || 0;
      b.deliveredParcels += t.deliveredLotsCount || 0;
    }
  }
  return { grain, buckets: out };
}

function valueOf(b: Bucket, m: Metric): number {
  return m === 'kg' ? b.kg : m === 'parcels' ? b.parcels : b.pcs;
}

/** Round axis maximum up to a clean step (1, 2, 2.5, 5 × 10^n), 4 steps. */
function niceScale(max: number): { top: number; ticks: number[] } {
  if (max <= 0) return { top: 4, ticks: [0, 1, 2, 3, 4] };
  const raw = max / 4;
  const pow = Math.pow(10, Math.floor(Math.log10(raw)));
  const step = [1, 2, 2.5, 5, 10].map((f) => f * pow).find((s) => s >= raw) || 10 * pow;
  const top = step * 4;
  return { top, ticks: [0, 1, 2, 3, 4].map((i) => i * step) };
}

/**
 * Pick the y-axis so one huge day doesn't flatten the rest.
 * If a few bars are far above the usual level (over 4x the 80th percentile),
 * the axis is sized for the normal bars and the tall ones are drawn cut,
 * with their real number on top.
 */
function chartScale(values: number[], avg: number): { top: number; ticks: number[]; cut: boolean } {
  const pos = values.filter((v) => v > 0).sort((a, b) => a - b);
  const max = pos.length ? pos[pos.length - 1] : 0;
  if (pos.length >= 4) {
    const q = pos[Math.floor((pos.length - 1) * 0.8)];
    const limit = q * 4;
    if (q > 0 && max > limit) {
      const normalMax = Math.max(...pos.filter((v) => v <= limit));
      // Keep the average line on the chart too.
      return { ...niceScale(Math.max(normalMax * 1.1, avg * 1.15)), cut: true };
    }
  }
  return { ...niceScale(max), cut: false };
}

function compact(n: number): string {
  if (n >= 10000) return `${(n / 1000).toLocaleString('en-US', { maximumFractionDigits: 1 })}K`;
  return n.toLocaleString('en-US', { maximumFractionDigits: n < 10 ? 1 : 0 });
}

function metricText(n: number, m: Metric): string {
  if (m === 'kg') return formatKg(n);
  if (m === 'pcs') return formatPkgs(n);
  return D.parcelsN(n);
}

/** Big standalone kg number: 1,234.5 (no trailing .00 at display size). */
function bigKg(n: number): string {
  return n.toLocaleString('en-US', { maximumFractionDigits: n >= 1000 ? 0 : 1 });
}

// ---------------------------------------------------------------------------

export const AdminDashboardScreen: React.FC = () => {
  const repository = useRepository();
  const navigate = useNavigate();

  const [period, setPeriod] = useState<Period>('7d');
  const [customFrom, setCustomFrom] = useState<string>(addDays(getTodayIsoDate(), -6));
  const [customTo, setCustomTo] = useState<string>(getTodayIsoDate());
  const [metric, setMetric] = useState<Metric>('kg');
  const [view, setView] = useState<'chart' | 'table'>('chart');

  const initialPeek = dataQueryCache.peek<AdminKPIData>(getAdminKpiCacheKey(rangeFor('7d', '', '')));

  const [kpis, setKpis] = useState<AdminKPIData | null>(() => initialPeek?.data ?? null);
  const [loading, setLoading] = useState(() => !initialPeek);
  const [isSyncing, setIsSyncing] = useState(false);
  const [updatedAt, setUpdatedAt] = useState<Date | null>(() => (initialPeek ? new Date() : null));

  const calculateDateRange = useCallback(() => rangeFor(period, customFrom, customTo), [period, customFrom, customTo]);

  const loadMetrics = useCallback(
    async (force: boolean = false) => {
      const range = calculateDateRange();
      const cacheKey = getAdminKpiCacheKey(range);

      if (force) {
        dataQueryCache.markStale('kpi');
      }

      const peeked = !force ? dataQueryCache.peek<AdminKPIData>(cacheKey) : null;
      if (peeked) {
        setKpis(peeked.data);
        setLoading(false);
        if (!peeked.isStale) {
          setIsSyncing(false);
          return;
        }
      }

      if (peeked || force || kpis) {
        setIsSyncing(true);
      } else {
        setLoading(true);
      }

      try {
        const data = await repository.getAdminKPIs(range);
        setKpis(data);
        setUpdatedAt(new Date());
      } catch (err) {
        logDevError('Failed to load KPIs:', err);
      } finally {
        setLoading(false);
        setIsSyncing(false);
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [repository, calculateDateRange]
  );

  useEffect(() => {
    loadMetrics(false);
  }, [loadMetrics]);

  // -------------------------------------------------------------------------
  // Derived numbers
  // -------------------------------------------------------------------------

  const range = calculateDateRange();
  const periodLabel = PERIODS.find((p) => p.id === period)?.label || '';
  const rangeLabel =
    period === 'custom' && range ? (range.from === range.to ? shortDate(range.from) : `${shortDate(range.from)} – ${shortDate(range.to)}`) : periodLabel;

  const live = useMemo(() => {
    const trucks = kpis?.activeCouriers || [];
    const pick = (s: CourierWithDetails['status']) => {
      const list = trucks.filter((c) => c.status === s);
      return {
        count: list.length,
        kg: list.reduce((n, c) => n + (c.total_weight_kg || 0), 0),
        boxes: list.reduce((n, c) => n + (c.total_boxes_count ?? c.boxes?.length ?? 0), 0),
      };
    };
    return { loading: pick('draft'), transit: pick('in_transit'), ygn: pick('in_ygn') };
  }, [kpis?.activeCouriers]);

  const series = useMemo(() => buildSeries(kpis?.dailyTrends || [], range), [kpis?.dailyTrends, range?.from, range?.to]); // eslint-disable-line react-hooks/exhaustive-deps

  const intake = kpis?.intakeCount || 0;
  const outcome = useMemo(() => {
    const delivered = kpis?.deliveredParcelsCount || 0;
    const toReturn = kpis?.toBeReturnedCount || 0;
    const returned = kpis?.returnedCount || 0;
    const notYet = Math.max(0, intake - delivered - toReturn - returned);
    return [
      { key: 'delivered', label: D.delivered, value: delivered, fill: 'bg-[#16A34A]', text: 'text-white' },
      { key: 'notYet', label: D.notYet, value: notYet, fill: 'bg-[#1E75BB] dark:bg-[#3B8FD6]', text: 'text-white' },
      { key: 'toReturn', label: D.toReturn, value: toReturn, fill: 'bg-[#EA580C]', text: 'text-white' },
      { key: 'returned', label: D.returned, value: returned, fill: 'bg-[#94A3B8] dark:bg-[#64748B]', text: 'text-slate-900 dark:text-white' },
    ];
  }, [kpis, intake]);

  const stats = useMemo(() => {
    const b = series.buckets;
    if (b.length === 0) return null;
    const total = b.reduce((n, x) => n + valueOf(x, metric), 0);
    const busiest = b.reduce((best, x) => (valueOf(x, metric) > valueOf(best, metric) ? x : best), b[0]);
    return { avg: total / b.length, busiest };
  }, [series, metric]);

  const avgLabel = series.grain === 'day' ? D.perDay : series.grain === 'week' ? D.perWeek : D.perMonth;
  const chartTitle = series.grain === 'day' ? D.chartTitleDay : series.grain === 'week' ? D.chartTitleWeek : D.chartTitleMonth;

  const trucks = useMemo(() => {
    const order: Record<string, number> = { in_transit: 0, in_ygn: 1, draft: 2 };
    return [...(kpis?.activeCouriers || [])].sort((a, b) => (order[a.status] ?? 9) - (order[b.status] ?? 9));
  }, [kpis?.activeCouriers]);

  const customers = useMemo(
    () => [...(kpis?.topCustomers || [])].sort((a, b) => b.totalWeightKg - a.totalWeightKg || b.parcelsCount - a.parcelsCount).slice(0, 5),
    [kpis?.topCustomers]
  );
  const maxCustomerKg = Math.max(...customers.map((c) => c.totalWeightKg), 0);

  // -------------------------------------------------------------------------
  // Render
  // -------------------------------------------------------------------------

  const card = 'rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900';
  const segBtn = (on: boolean) =>
    `h-8 px-3 rounded-md text-[13px] whitespace-nowrap transition-colors ${
      on ? 'bg-white dark:bg-slate-700 text-slate-900 dark:text-white font-semibold shadow-sm' : 'text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white font-medium'
    }`;
  const dateClass =
    'h-9 px-2.5 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-lg text-base md:text-[13px] text-slate-900 dark:text-slate-100 focus:outline-none focus:border-[#1E75BB] focus:ring-2 focus:ring-[#1E75BB]/20 dark:[color-scheme:dark]';

  return (
    <div className="font-ui px-3 sm:px-5 lg:px-8 pt-3 lg:pt-6 pb-6 max-w-7xl mx-auto w-full">
      {/* Header */}
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <h1 className="text-xl font-semibold tracking-tight text-slate-900 dark:text-white">{D.title}</h1>
          <p className="text-[13px] text-slate-500 dark:text-slate-400 mt-0.5">
            {updatedAt ? D.updated(formatTime(updatedAt)) : '\u00A0'}
          </p>
        </div>
      </div>

      {/* Right now (live, not affected by the period) */}
      <section aria-labelledby="dash-now" className="mt-4 md:mt-5">
        <h2 id="dash-now" className="text-xs font-medium text-slate-500 dark:text-slate-400 mb-2 flex items-center gap-1.5">
          <span className="relative flex w-1.5 h-1.5">
            <span className="absolute inline-flex w-full h-full rounded-full bg-green-500 opacity-60 motion-safe:animate-ping" />
            <span className="relative inline-flex w-1.5 h-1.5 rounded-full bg-green-500" />
          </span>
          {D.rightNow}
        </h2>
        {loading && !kpis ? (
          <div className="grid grid-cols-2 lg:grid-cols-4 gap-2">
            {[0, 1, 2, 3].map((i) => (
              <div key={i} className={`${card} h-[92px] animate-pulse`} />
            ))}
          </div>
        ) : (
          <div className="grid grid-cols-2 lg:grid-cols-4 gap-2">
            <LiveTile
              tone="stored"
              icon={Warehouse}
              label={D.inWarehouse}
              value={bigKg(kpis?.storedWeightKg || 0)}
              unit="kg"
              sub={`${D.parcelsN(kpis?.storedParcelsCount || 0)} · ${formatPkgs(kpis?.storedPieces || 0)}${kpis?.storedBoxesCount ? ` · ${D.boxesN(kpis.storedBoxesCount)}` : ''}`}
              onClick={() => navigate('/parcels')}
            />
            <LiveTile
              tone="loading"
              icon={Boxes}
              label={D.loading}
              value={bigKg(live.loading.kg)}
              unit="kg"
              sub={`${D.trucksN(live.loading.count)} · ${D.boxesN(live.loading.boxes)}`}
              onClick={() => navigate('/couriers')}
            />
            <LiveTile
              tone="in_transit"
              icon={Truck}
              label={D.inTransit}
              value={bigKg(live.transit.kg)}
              unit="kg"
              sub={`${D.trucksN(live.transit.count)} · ${D.boxesN(live.transit.boxes)}`}
              onClick={() => navigate('/couriers')}
            />
            <LiveTile
              tone="in_ygn"
              icon={MapPin}
              label={D.inYgn}
              value={bigKg(live.ygn.kg)}
              unit="kg"
              sub={`${D.trucksN(live.ygn.count)} · ${D.boxesN(live.ygn.boxes)}`}
              onClick={() => navigate('/couriers')}
            />
          </div>
        )}
        {/* Weighed boxes count their scale reading, so live totals can be a little more than what was received */}
        {Math.abs(kpis?.packingWeightKg || 0) >= 0.01 && (
          <p className="mt-1.5 text-xs text-slate-500 dark:text-slate-400 tabular-nums">{D.packingIncluded(formatKg(kpis?.packingWeightKg || 0))}</p>
        )}
      </section>

      {/* Period filter: one row, scopes everything below */}
      <div className="mt-5 flex flex-wrap items-center gap-2">
        <div role="radiogroup" aria-label={strings.ui.period} className="flex max-sm:w-full max-w-full overflow-x-auto scrollbar-none p-0.5 rounded-lg bg-slate-100 dark:bg-slate-800">
          {PERIODS.map((p) => (
            <button key={p.id} type="button" role="radio" aria-checked={period === p.id} aria-label={p.label} onClick={() => setPeriod(p.id)} className={`${segBtn(period === p.id)} max-sm:flex-1 max-sm:px-1`}>
              <span className="sm:hidden">{p.short}</span>
              <span className="max-sm:hidden">{p.label}</span>
            </button>
          ))}
        </div>
        {period === 'custom' && (
          <div className="flex items-center gap-1.5">
            <input type="date" value={customFrom} max={customTo || undefined} onChange={(e) => setCustomFrom(e.target.value)} aria-label={D.from} className={dateClass} />
            <span className="text-slate-400" aria-hidden>
              –
            </span>
            <input type="date" value={customTo} min={customFrom || undefined} onChange={(e) => setCustomTo(e.target.value)} aria-label={D.to} className={dateClass} />
          </div>
        )}
      </div>

      {/* Period card */}
      {loading && !kpis ? (
        <div className={`${card} mt-2 h-[420px] animate-pulse`} />
      ) : (
        <section aria-label={D.receivedIn(rangeLabel)} className={`${card} mt-2 transition-opacity ${isSyncing ? 'opacity-60' : ''}`}>
          <div className="grid md:grid-cols-[minmax(0,1fr)_minmax(0,1.4fr)] md:divide-x divide-slate-200 dark:divide-slate-800">
            {/* Received (hero) */}
            <div className="p-4">
              <div className="text-[13px] text-slate-500 dark:text-slate-400">{D.receivedIn(rangeLabel)}</div>
              <div className="mt-1 flex items-baseline gap-1.5">
                <span className="text-[40px] md:text-5xl leading-none font-semibold tracking-tight text-slate-900 dark:text-white">{bigKg(kpis?.intakeWeightKg || 0)}</span>
                <span className="text-base font-medium text-slate-500 dark:text-slate-400">kg</span>
              </div>
              <div className="mt-1.5 text-[13px] text-slate-600 dark:text-slate-300">
                {D.parcelsN(intake)} · {formatPkgs(kpis?.intakePieces || 0)}
              </div>
              {period !== 'today' && stats && intake > 0 && (
                <dl className="mt-4 grid grid-cols-2 gap-3 text-[13px]">
                  <div className="min-w-0">
                    <dt className="text-xs text-slate-500 dark:text-slate-400">{avgLabel}</dt>
                    <dd className="font-semibold text-slate-900 dark:text-white truncate">{metricText(Math.round(stats.avg * 10) / 10, metric)}</dd>
                  </div>
                  <div className="min-w-0">
                    <dt className="text-xs text-slate-500 dark:text-slate-400">{D.busiest}</dt>
                    <dd className="font-semibold text-slate-900 dark:text-white truncate">
                      {stats.busiest.longLabel}
                      <span className="font-normal text-slate-500 dark:text-slate-400"> · {compact(valueOf(stats.busiest, metric))}</span>
                    </dd>
                  </div>
                </dl>
              )}
            </div>

            {/* Outcome of the parcels received in this period */}
            <div className="p-4 border-t md:border-t-0 border-slate-200 dark:border-slate-800">
              <div className="text-[13px] text-slate-500 dark:text-slate-400">{D.outcomeTitle}</div>
              {intake === 0 ? (
                <p className="mt-3 text-[13px] text-slate-500 dark:text-slate-400">{D.noIntake}</p>
              ) : (
                <>
                  <div
                    role="img"
                    aria-label={outcome.map((o) => `${o.label} ${o.value}`).join(', ')}
                    className="mt-3 flex gap-[2px] h-7"
                  >
                    {outcome
                      .filter((o) => o.value > 0)
                      .map((o) => {
                        const pct = (o.value / intake) * 100;
                        return (
                          <div
                            key={o.key}
                            title={`${o.label}: ${o.value} (${Math.round(pct)}%)`}
                            style={{ width: `${pct}%` }}
                            className={`${o.fill} rounded min-w-[4px] flex items-center px-2 text-xs font-semibold ${o.text} tabular-nums`}
                          >
                            {pct >= 12 && `${Math.round(pct)}%`}
                          </div>
                        );
                      })}
                  </div>
                  <ul className="mt-3 grid grid-cols-2 gap-x-4 gap-y-2">
                    {outcome.map((o) => (
                      <li key={o.key} className="flex items-center gap-2 min-w-0 text-[13px]">
                        <span className={`w-2.5 h-2.5 rounded-sm shrink-0 ${o.fill}`} aria-hidden />
                        <span className="min-w-0 truncate text-slate-600 dark:text-slate-300">{o.label}</span>
                        <span className="ml-auto shrink-0 font-semibold text-slate-900 dark:text-white tabular-nums">{o.value.toLocaleString('en-US')}</span>
                      </li>
                    ))}
                  </ul>
                </>
              )}
            </div>
          </div>

          {/* Trend */}
          <div className="border-t border-slate-200 dark:border-slate-800 p-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-sm font-semibold text-slate-900 dark:text-white">{chartTitle}</h3>
              {period !== 'today' && (
                <div className="flex items-center gap-2">
                  <div role="radiogroup" aria-label={strings.ui.measure} className="flex p-0.5 rounded-lg bg-slate-100 dark:bg-slate-800">
                    {(
                      [
                        ['kg', D.metricKg],
                        ['parcels', D.metricParcels],
                        ['pcs', D.metricPcs],
                      ] as [Metric, string][]
                    ).map(([id, label]) => (
                      <button key={id} type="button" role="radio" aria-checked={metric === id} onClick={() => setMetric(id)} className={segBtn(metric === id)}>
                        {label}
                      </button>
                    ))}
                  </div>
                  <div role="radiogroup" aria-label={strings.ui.view} className="flex p-0.5 rounded-lg bg-slate-100 dark:bg-slate-800">
                    {(
                      [
                        ['chart', D.chart],
                        ['table', D.table],
                      ] as ['chart' | 'table', string][]
                    ).map(([id, label]) => (
                      <button key={id} type="button" role="radio" aria-checked={view === id} onClick={() => setView(id)} className={segBtn(view === id)}>
                        {label}
                      </button>
                    ))}
                  </div>
                </div>
              )}
            </div>
            {period === 'today' ? (
              <p className="mt-3 text-[13px] text-slate-500 dark:text-slate-400">{D.todayHint}</p>
            ) : series.buckets.length === 0 ? (
              <p className="mt-3 text-[13px] text-slate-500 dark:text-slate-400">{D.noIntake}</p>
            ) : view === 'chart' ? (
              <BarChart buckets={series.buckets} metric={metric} avg={stats?.avg || 0} busiestKey={stats?.busiest.key} />
            ) : (
              <TrendTable buckets={series.buckets} />
            )}
          </div>
        </section>
      )}

      {/* Trucks + customers */}
      <div className={`mt-3 grid grid-cols-1 lg:grid-cols-2 gap-3 transition-opacity ${isSyncing ? 'opacity-60' : ''}`}>
        <section aria-labelledby="dash-trucks" className={card}>
          <div className="flex items-center justify-between gap-2 px-4 h-12 border-b border-slate-200 dark:border-slate-800">
            <h3 id="dash-trucks" className="text-sm font-semibold text-slate-900 dark:text-white">
              {D.trucksTitle}
              {trucks.length > 0 && <span className="ml-1.5 font-normal text-slate-400 tabular-nums">{trucks.length}</span>}
            </h3>
            <button type="button" onClick={() => navigate('/couriers')} className="h-8 px-2 -mr-2 rounded-md text-[13px] font-semibold text-[#1E75BB] dark:text-[#5AA7E6] hover:bg-[#E8F1FA] dark:hover:bg-[#1E75BB]/10 flex items-center gap-0.5">
              {D.viewAll}
              <ChevronRight className="w-4 h-4" />
            </button>
          </div>
          {loading && !kpis ? (
            <div className="h-40 animate-pulse" />
          ) : trucks.length === 0 ? (
            <p className="px-4 py-8 text-center text-[13px] text-slate-500 dark:text-slate-400">{D.noTrucks}</p>
          ) : (
            <ul className="divide-y divide-slate-100 dark:divide-slate-800">
              {trucks.slice(0, 6).map((c) => {
                const st = getCourierStatus(c.status, c.checkpoint);
                return (
                  <li key={c.id}>
                    <button type="button" onClick={() => navigate('/couriers')} className="w-full flex items-center gap-3 px-4 py-2.5 text-left hover:bg-slate-50 dark:hover:bg-slate-800/50 transition-colors">
                      <span className={`w-[3px] self-stretch rounded-full ${STATUS_STYLE[st.tone].stripe}`} aria-hidden />
                      <span className="min-w-0 flex-1">
                        <span className="flex items-center gap-2 min-w-0">
                          <span className="truncate text-sm font-semibold text-slate-900 dark:text-white">{c.truck_no}</span>
                          <StatusTag tone={st.tone} label={st.label} className="shrink-0" />
                        </span>
                        <span className="block truncate text-xs text-slate-500 dark:text-slate-400 tabular-nums">
                          {c.courier_code} · {D.boxesN(c.total_boxes_count ?? c.boxes?.length ?? 0)} · {formatPkgs(c.total_pieces_count)}
                        </span>
                      </span>
                      <span className="shrink-0 text-[13px] font-semibold text-slate-900 dark:text-white tabular-nums">{formatKg(c.total_weight_kg)}</span>
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </section>

        <section aria-labelledby="dash-customers" className={card}>
          <div className="flex items-center justify-between gap-2 px-4 h-12 border-b border-slate-200 dark:border-slate-800">
            <h3 id="dash-customers" className="text-sm font-semibold text-slate-900 dark:text-white">{D.topCustomers}</h3>
            <span className="text-xs text-slate-500 dark:text-slate-400">{rangeLabel}</span>
          </div>
          {loading && !kpis ? (
            <div className="h-40 animate-pulse" />
          ) : customers.length === 0 ? (
            <p className="px-4 py-8 text-center text-[13px] text-slate-500 dark:text-slate-400">{D.noCustomers}</p>
          ) : (
            <ol className="px-4 py-2">
              {customers.map((cu, i) => (
                <li key={cu.id}>
                  <button type="button" onClick={() => navigate('/customers')} className="w-full py-2 text-left group">
                    <span className="flex items-center gap-2 min-w-0">
                      <span className="w-4 shrink-0 text-xs text-slate-400 tabular-nums">{i + 1}</span>
                      <span className="min-w-0 truncate text-sm font-medium text-slate-900 dark:text-white group-hover:underline" title={cu.name}>
                        {cu.name}
                      </span>
                      {cu.code && (
                        <span className="shrink-0 inline-flex items-center h-5 px-1.5 rounded bg-[#E8F1FA] dark:bg-[#1E75BB]/20 text-[#1E75BB] dark:text-[#8CC4F0] text-[11px] font-semibold tabular-nums">
                          {cu.code}
                        </span>
                      )}
                      <span className="ml-auto shrink-0 text-[13px] font-semibold text-slate-900 dark:text-white tabular-nums">{formatKg(cu.totalWeightKg)}</span>
                    </span>
                    <span className="mt-1.5 ml-6 flex items-center gap-2">
                      <span className="flex-1 h-1.5 rounded-full bg-[#E8F1FA] dark:bg-slate-800 overflow-hidden">
                        <span
                          className="block h-full rounded-full bg-[#1E75BB] dark:bg-[#3B8FD6]"
                          style={{ width: `${maxCustomerKg > 0 ? Math.max(2, (cu.totalWeightKg / maxCustomerKg) * 100) : 0}%` }}
                        />
                      </span>
                      <span className="shrink-0 w-20 text-right text-xs text-slate-500 dark:text-slate-400 tabular-nums">{D.parcelsN(cu.parcelsCount)}</span>
                    </span>
                  </button>
                </li>
              ))}
            </ol>
          )}
        </section>
      </div>
    </div>
  );
};

// ---------------------------------------------------------------------------
// Pieces
// ---------------------------------------------------------------------------

const LiveTile: React.FC<{
  tone: keyof typeof STATUS_STYLE;
  icon: React.ElementType;
  label: string;
  value: string;
  unit: string;
  sub: string;
  onClick: () => void;
}> = ({ tone, icon: Icon, label, value, unit, sub, onClick }) => (
  <button
    type="button"
    onClick={onClick}
    className="relative text-left rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 pl-3.5 pr-3 py-3 overflow-hidden hover:border-slate-300 dark:hover:border-slate-700 hover:shadow-[0_2px_6px_rgba(16,24,40,0.06)] transition-[box-shadow,border-color] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#1E75BB]"
  >
    <span aria-hidden className={`absolute inset-y-0 left-0 w-[3px] ${STATUS_STYLE[tone].stripe}`} />
    <span className="flex items-center gap-1.5 text-xs font-medium text-slate-500 dark:text-slate-400">
      <Icon className="w-3.5 h-3.5" aria-hidden />
      {label}
    </span>
    <span className="mt-1 flex items-baseline gap-1">
      <span className="text-2xl font-semibold tracking-tight text-slate-900 dark:text-white">{value}</span>
      <span className="text-[13px] text-slate-500 dark:text-slate-400">{unit}</span>
    </span>
    <span className="mt-0.5 block truncate text-xs text-slate-500 dark:text-slate-400">{sub}</span>
  </button>
);

const PLOT_H = 192; // px

const BarChart: React.FC<{ buckets: Bucket[]; metric: Metric; avg: number; busiestKey?: string }> = ({ buckets, metric, avg, busiestKey }) => {
  const [hover, setHover] = useState<number | null>(null);
  const plotRef = useRef<HTMLDivElement>(null);
  const values = buckets.map((b) => valueOf(b, metric));
  const { top, ticks, cut } = chartScale(values, avg);
  // When bars are cut, the scale uses the lower 84% of the plot; cut bars rise to 90% with their value above.
  const scaleH = cut ? 84 : 100;
  const at = (v: number) => (top > 0 ? Math.min(v / top, 1) * scaleH : 0);
  const n = buckets.length;
  const maxLabels = typeof window !== 'undefined' && window.innerWidth < 640 ? 5 : 10;
  const every = Math.max(1, Math.ceil(n / maxLabels));
  const avgPct = at(avg);
  const showAvg = avg > 0;
  const h = hover !== null ? buckets[hover] : null;

  return (
    <div className="mt-4">
      <div className="flex">
        {/* Y axis */}
        <div className="relative w-10 shrink-0 mr-2" style={{ height: PLOT_H }} aria-hidden>
          {ticks.map((t) => (
            <span key={t} className="absolute right-0 translate-y-1/2 text-[11px] text-slate-400 dark:text-slate-500 tabular-nums" style={{ bottom: `${at(t)}%` }}>
              {compact(t)}
            </span>
          ))}
        </div>

        {/* Plot */}
        <div className="relative flex-1 min-w-0" style={{ height: PLOT_H }} ref={plotRef} onMouseLeave={() => setHover(null)}>
          {ticks.map((t) => (
            <span key={t} aria-hidden className={`absolute inset-x-0 h-px ${t === 0 ? 'bg-slate-300 dark:bg-slate-700' : 'bg-slate-100 dark:bg-slate-800'}`} style={{ bottom: `${at(t)}%` }} />
          ))}

          <div className="absolute inset-0 flex items-end">
            {buckets.map((b, i) => {
              const v = values[i];
              const isCut = cut && v > top;
              const pct = isCut ? 90 : at(v);
              const isHover = hover === i;
              return (
                <button
                  key={b.key}
                  type="button"
                  onMouseEnter={() => setHover(i)}
                  onFocus={() => setHover(i)}
                  onBlur={() => setHover(null)}
                  onClick={() => setHover((x) => (x === i ? null : i))}
                  aria-label={`${b.longLabel}: ${metricText(Math.round(v * 100) / 100, metric)}`}
                  className="relative flex-1 h-full flex items-end justify-center px-px focus:outline-none group"
                >
                  {isHover && <span aria-hidden className="absolute inset-y-0 inset-x-px bg-slate-500/[0.06] dark:bg-white/[0.04] rounded-sm" />}
                  {v > 0 && (
                    <span
                      className={`relative w-full max-w-[24px] rounded-t-[4px] transition-colors ${
                        isHover ? 'bg-[#165B94] dark:bg-[#5AA7E6]' : 'bg-[#1E75BB] dark:bg-[#3B8FD6]'
                      } group-focus-visible:ring-2 group-focus-visible:ring-offset-1 group-focus-visible:ring-[#1E75BB]`}
                      style={{ height: `${Math.max(pct, 0.8)}%` }}
                    >
                      {isCut && (
                        <span aria-hidden className="absolute -inset-x-1 h-[3px] bg-white dark:bg-slate-900 -skew-y-[20deg]" style={{ bottom: `${(80 / 90) * 100}%` }} />
                      )}
                    </span>
                  )}
                  {(isCut || (b.key === busiestKey && !cut && n <= 31)) && v > 0 && hover === null && (
                    <span className="absolute left-1/2 -translate-x-1/2 text-[11px] font-semibold text-slate-700 dark:text-slate-200 tabular-nums whitespace-nowrap" style={{ bottom: `calc(${pct}% + 4px)` }}>
                      {compact(v)}
                    </span>
                  )}
                </button>
              );
            })}
          </div>

          {/* Average reference line */}
          {showAvg && (
            <div aria-hidden className="absolute inset-x-0 pointer-events-none" style={{ bottom: `${avgPct}%` }}>
              <div className="border-t-[1.5px] border-dashed border-slate-500 dark:border-slate-400" />
              <span className="absolute left-0 -top-[18px] px-1 rounded bg-white/90 dark:bg-slate-900/90 text-[11px] text-slate-600 dark:text-slate-300 tabular-nums">
                {D.avg} {compact(Math.round(avg * 10) / 10)}
              </span>
            </div>
          )}

          {/* Tooltip */}
          {h && (
            <div
              role="status"
              className="absolute z-10 -translate-x-1/2 pointer-events-none min-w-[140px] px-3 py-2 rounded-lg bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 shadow-lg text-xs"
              style={{
                left: `clamp(72px, ${((hover! + 0.5) / n) * 100}%, calc(100% - 72px))`,
                bottom: `calc(${Math.min(at(values[hover!]), 70)}% + 12px)`,
              }}
            >
              <div className="text-slate-500 dark:text-slate-400">{h.longLabel}</div>
              <div className="mt-0.5 text-sm font-semibold text-slate-900 dark:text-white tabular-nums">{metricText(Math.round(valueOf(h, metric) * 100) / 100, metric)}</div>
              <div className="mt-1 space-y-0.5 text-slate-600 dark:text-slate-300 tabular-nums">
                {metric !== 'kg' && <div>{formatKg(h.kg)}</div>}
                {metric !== 'parcels' && <div>{D.parcelsN(h.parcels)}</div>}
                {metric !== 'pcs' && <div>{formatPkgs(h.pcs)}</div>}
                <div className="text-slate-500 dark:text-slate-400">
                  {D.delivered}: {h.deliveredParcels.toLocaleString('en-US')}
                </div>
              </div>
            </div>
          )}
        </div>
      </div>

      {/* X axis */}
      <div className="flex ml-12 h-5 mt-1" aria-hidden>
        {buckets.map((b, i) => (
          <span key={b.key} className="relative flex-1">
            {(i % every === 0 || i === n - 1) && (i === n - 1 || n - 1 - i >= every) && (
              <span className={`absolute top-0 whitespace-nowrap ${n > 8 && i === n - 1 ? 'right-0' : 'left-1/2 -translate-x-1/2'} text-[11px] tabular-nums ${hover === i ? 'text-slate-900 dark:text-white font-semibold' : 'text-slate-500 dark:text-slate-400'}`}>
                {b.label}
              </span>
            )}
          </span>
        ))}
      </div>
    </div>
  );
};

const TrendTable: React.FC<{ buckets: Bucket[] }> = ({ buckets }) => (
  <div className="mt-3 max-h-80 overflow-auto rounded-md border border-slate-200 dark:border-slate-800">
    <table className="w-full text-[13px] tabular-nums">
      <thead className="sticky top-0 bg-slate-50 dark:bg-slate-800 text-xs text-slate-500 dark:text-slate-400">
        <tr>
          <th className="text-left font-medium px-3 max-sm:px-2 h-8">{D.colDate}</th>
          <th className="text-right font-medium px-3 max-sm:px-2">{D.colReceived}</th>
          <th className="text-right font-medium px-3 max-sm:px-2">{D.colParcels}</th>
          <th className="text-right font-medium px-3 max-sm:px-2 hidden sm:table-cell">{D.colPcs}</th>
          <th className="text-right font-medium px-3 max-sm:px-2">{D.colDelivered}</th>
        </tr>
      </thead>
      <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
        {[...buckets].reverse().map((b) => (
          <tr key={b.key} className={b.parcels === 0 ? 'text-slate-400 dark:text-slate-500' : 'text-slate-700 dark:text-slate-300'}>
            <td className="px-3 max-sm:px-2 h-8 whitespace-nowrap">{b.longLabel}</td>
            <td className="px-3 max-sm:px-2 text-right font-semibold whitespace-nowrap text-slate-900 dark:text-white">{formatKg(b.kg)}</td>
            <td className="px-3 max-sm:px-2 text-right">{b.parcels.toLocaleString('en-US')}</td>
            <td className="px-3 max-sm:px-2 text-right hidden sm:table-cell">{b.pcs.toLocaleString('en-US')}</td>
            <td className="px-3 max-sm:px-2 text-right">{b.deliveredParcels.toLocaleString('en-US')}</td>
          </tr>
        ))}
      </tbody>
    </table>
  </div>
);
