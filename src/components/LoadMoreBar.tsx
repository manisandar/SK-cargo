import React from 'react';
import { ChevronDown, Loader2 } from 'lucide-react';

interface LoadMoreBarProps {
  loadedCount: number;
  totalCount: number;
  hasMore: boolean;
  loadingMore: boolean;
  onLoadMore: () => void;
  itemLabel?: string;
  pageSize?: number;
}

export const LoadMoreBar: React.FC<LoadMoreBarProps> = ({
  loadedCount,
  totalCount,
  hasMore,
  loadingMore,
  onLoadMore,
  itemLabel = 'items',
  pageSize = 15,
}) => {
  // Automatically hide pagination bar if everything fits on 1 page
  if (totalCount <= pageSize && !hasMore) {
    return null;
  }

  const remaining = Math.max(0, totalCount - loadedCount);
  const nextBatch = Math.min(pageSize, remaining);

  return (
    <div className="pt-3 pb-1 flex flex-col items-center justify-center gap-2">
      <div className="text-[11px] font-semibold text-slate-400 dark:text-slate-500">
        {hasMore
          ? `Showing ${loadedCount} of ${totalCount} ${itemLabel}`
          : `Showing all ${totalCount} ${itemLabel}`}
      </div>

      {hasMore && (
        <button
          type="button"
          onClick={onLoadMore}
          disabled={loadingMore}
          className="px-5 py-2.5 bg-white dark:bg-slate-900 hover:bg-slate-50 dark:hover:bg-slate-800 border border-slate-200 dark:border-slate-700 text-[#1E75BB] dark:text-[#2D8AD1] rounded-xl text-xs font-extrabold shadow-xs transition-all flex items-center justify-center gap-1.5 min-h-[42px] min-w-[180px] disabled:opacity-60"
        >
          {loadingMore ? (
            <>
              <Loader2 className="w-3.5 h-3.5 animate-spin" />
              <span>Loading...</span>
            </>
          ) : (
            <>
              <ChevronDown className="w-4 h-4" />
              <span>Load More ({nextBatch} more)</span>
            </>
          )}
        </button>
      )}
    </div>
  );
};
