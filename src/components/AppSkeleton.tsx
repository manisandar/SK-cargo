import React from 'react';
import { strings } from '../strings';

/**
 * Skeleton loaders shown while the app or a page is loading.
 * - AppShellSkeleton: whole app frame (before sign-in check finishes).
 * - PageSkeleton: page area only (while a page's code downloads).
 * Shapes match Layout.tsx and the list pages so nothing jumps when the real content arrives.
 */

const bar = 'rounded bg-slate-200 dark:bg-slate-800';
const soft = 'rounded bg-slate-200/60 dark:bg-slate-800/70';

export const PageSkeleton: React.FC = () => (
  <div role="status" aria-label={strings.common.loading} className="px-3 sm:px-5 lg:px-8 pt-3 lg:pt-6 font-ui motion-safe:animate-pulse">
    <span className="sr-only">{strings.common.loading}</span>

    {/* Title + action */}
    <div className="flex items-start justify-between gap-3">
      <div className="space-y-2 pt-1">
        <div className={`${bar} h-5 w-32`} />
        <div className={`${soft} h-3 w-44`} />
      </div>
      <div className={`${bar} h-9 w-28 rounded-lg`} />
    </div>

    {/* Search + tabs */}
    <div className={`${soft} mt-5 h-10 w-full max-w-[460px] rounded-lg`} />
    <div className="mt-4 flex gap-5 border-b border-slate-200 dark:border-slate-800 pb-2.5">
      {[40, 56, 48, 64].map((w) => (
        <div key={w} className={`${soft} h-3`} style={{ width: w }} />
      ))}
    </div>

    {/* Cards */}
    <div className="mt-3 grid grid-cols-1 gap-2 md:grid-cols-2 xl:grid-cols-3">
      {Array.from({ length: 9 }, (_, i) => (
        <div key={i} className="flex gap-3 h-[76px] rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-3">
          <div className={`${soft} w-12 h-12 rounded-md`} />
          <div className="flex-1 space-y-2 pt-1">
            <div className={`${soft} h-3 w-1/2`} />
            <div className={`${soft} h-2.5 w-1/3`} />
            <div className={`${soft} h-2.5 w-2/3`} />
          </div>
        </div>
      ))}
    </div>
  </div>
);

const Logo: React.FC<{ size: string }> = ({ size }) => (
  <span className={`${size} rounded-md bg-white ring-1 ring-slate-200 dark:ring-slate-700 flex items-center justify-center overflow-hidden shrink-0`}>
    <img src="/sk-logo.jpg" alt="" className="w-full h-full object-contain" />
  </span>
);

export const AppShellSkeleton: React.FC = () => (
  <div className="h-screen h-[100dvh] flex flex-col lg:flex-row overflow-hidden bg-[#FAF9F6] dark:bg-slate-950 w-full font-ui">
    {/* Desktop sidebar */}
    <aside className="hidden lg:flex flex-col w-60 shrink-0 bg-white dark:bg-slate-900 border-r border-slate-200 dark:border-slate-800">
      <div className="h-14 px-4 flex items-center gap-2.5 border-b border-slate-100 dark:border-slate-800">
        <Logo size="h-8 w-8" />
        <span className="text-[15px] font-semibold text-slate-900 dark:text-white">{strings.app.title}</span>
      </div>
      <div className="flex-1 px-2.5 py-3 space-y-1 motion-safe:animate-pulse">
        {[72, 64, 80, 68, 76, 60, 52].map((w, i) => (
          <div key={i} className="h-9 px-2.5 flex items-center gap-3">
            <div className={`${soft} h-4 w-4`} />
            <div className={`${soft} h-3`} style={{ width: w }} />
          </div>
        ))}
      </div>
      <div className="border-t border-slate-100 dark:border-slate-800 p-3 flex items-center gap-2.5 motion-safe:animate-pulse">
        <div className={`${soft} h-8 w-8 rounded-full`} />
        <div className="space-y-1.5">
          <div className={`${soft} h-3 w-24`} />
          <div className={`${soft} h-2.5 w-32`} />
        </div>
      </div>
    </aside>

    {/* Phone header */}
    <header className="lg:hidden shrink-0 bg-white dark:bg-slate-900 border-b border-slate-200 dark:border-slate-800 safe-top">
      <div className="h-12 pl-3 pr-3 flex items-center gap-2">
        <Logo size="h-7 w-7" />
        <span className="text-[15px] font-semibold text-slate-900 dark:text-white">{strings.app.title}</span>
        <div className={`${soft} ml-auto h-8 w-8 rounded-full motion-safe:animate-pulse`} />
      </div>
    </header>

    <div className="flex-1 flex flex-col h-full overflow-hidden w-full">
      <main className="flex-1 overflow-hidden">
        <PageSkeleton />
      </main>

      {/* Phone bottom tabs */}
      <nav aria-hidden className="lg:hidden shrink-0 nav-safe-bottom bg-white dark:bg-slate-900 border-t border-slate-200 dark:border-slate-800">
        <div className="max-w-md mx-auto flex motion-safe:animate-pulse">
          {Array.from({ length: 5 }, (_, i) => (
            <div key={i} className="flex-1 h-14 flex flex-col items-center justify-center gap-1.5">
              <div className={`${soft} h-5 w-5`} />
              <div className={`${soft} h-2 w-10`} />
            </div>
          ))}
        </div>
      </nav>
    </div>
  </div>
);

/** Plain background while the Login or Landing page code loads. */
export const BlankSkeleton: React.FC = () => <div className="min-h-screen bg-[#FAF9F6] dark:bg-slate-950" />;
