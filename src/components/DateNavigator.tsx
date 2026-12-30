import React, { useRef } from 'react';
import { CalendarDays, ChevronLeft, ChevronRight } from 'lucide-react';
import { useDateFilter } from '../context/DateFilterContext';
import { formatDisplayDate } from '../utils/date';
import { formatShortDate, withWeekday } from '../utils/format';
import { strings } from '../strings';

/** "Thu, 24 Dec" on phones (year only when it is not this year). */
function formatPhoneDate(iso: string): string {
  const [y, m, d] = iso.split('-').map(Number);
  return withWeekday(new Date(y, m - 1, d), formatShortDate(iso));
}

/**
 * ← [ 📅 Thu, 24 Dec 2026 · Today ] →   [All dates]
 *
 * One switch on the right always offers the most useful next step:
 *  - on today        → "All dates"
 *  - on another day  → "Today"
 *  - on all dates    → "Today" (arrows are hidden: there is no day to step)
 */
export const DateNavigator: React.FC<{ className?: string }> = ({ className = '' }) => {
  const { selectedDate, setSelectedDate, stepDate, todayIso } = useDateFilter();
  const inputRef = useRef<HTMLInputElement>(null);
  const isAll = selectedDate === 'all';
  const isToday = selectedDate === todayIso;

  const openPicker = () => {
    try {
      inputRef.current?.showPicker?.();
    } catch {
      inputRef.current?.focus();
    }
  };

  const arrow =
    'w-10 h-10 shrink-0 rounded-lg flex items-center justify-center text-slate-500 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800 hover:text-slate-900 dark:hover:text-white transition-colors';

  return (
    <div className={`flex items-center gap-1 ${className}`}>
      {!isAll && (
        <button type="button" onClick={() => stepDate(-1)} aria-label={strings.ui.prevDay} className={arrow}>
          <ChevronLeft className="w-5 h-5" />
        </button>
      )}

      <div className="relative flex-1 min-w-0 md:flex-none">
        <button
          type="button"
          onClick={openPicker}
          aria-label={strings.ui.chooseDate}
          className="w-full h-10 px-3 rounded-lg flex items-center justify-center gap-2 text-[13px] font-semibold text-slate-900 dark:text-white hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors whitespace-nowrap"
        >
          <CalendarDays className="w-4 h-4 text-slate-400 shrink-0" />
          {isAll ? (
            <span className="truncate">{strings.ui.allDates}</span>
          ) : (
            <>
              <span className="truncate md:hidden">{formatPhoneDate(selectedDate)}</span>
              <span className="truncate hidden md:inline">{formatDisplayDate(selectedDate)}</span>
            </>
          )}
          {isToday && <span className="text-xs font-medium text-[#ED7D24]">{strings.ui.today}</span>}
        </button>
        <input
          ref={inputRef}
          type="date"
          value={isAll ? '' : selectedDate}
          onChange={(e) => e.target.value && setSelectedDate(e.target.value)}
          className="sr-only"
          tabIndex={-1}
          aria-hidden="true"
        />
      </div>

      {!isAll && (
        <button type="button" onClick={() => stepDate(1)} aria-label={strings.ui.nextDay} className={arrow}>
          <ChevronRight className="w-5 h-5" />
        </button>
      )}

      <button
        type="button"
        onClick={() => setSelectedDate(isToday ? 'all' : todayIso)}
        className="h-10 px-3 shrink-0 rounded-lg text-[13px] font-semibold text-[#1E75BB] dark:text-[#5AA7E6] hover:bg-blue-50 dark:hover:bg-slate-800 transition-colors whitespace-nowrap"
      >
        {isToday ? strings.ui.allDates : strings.ui.today}
      </button>
    </div>
  );
};
