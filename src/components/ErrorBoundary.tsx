import { Component, ErrorInfo, ReactNode } from 'react';
import { AlertTriangle, RefreshCw, Trash2 } from 'lucide-react';
import { logDevError } from '../utils/logger';

interface Props {
  children: ReactNode;
}

interface State {
  hasError: boolean;
  error: Error | null;
  errorInfo: ErrorInfo | null;
  confirmingClear: boolean;
}

export class ErrorBoundary extends Component<Props, State> {
  public state: State = {
    hasError: false,
    error: null,
    errorInfo: null,
    confirmingClear: false,
  };

  public static getDerivedStateFromError(error: Error): State {
    return { hasError: true, error, errorInfo: null, confirmingClear: false };
  }

  public componentDidCatch(error: Error, errorInfo: ErrorInfo) {
    logDevError('Unhandled Application Error caught by ErrorBoundary:', { error, errorInfo });
    this.setState({ errorInfo });
  }

  private handleReload = () => {
    window.location.reload();
  };

  private handleClearSessionAndReload = async () => {
    if (!this.state.confirmingClear) {
      this.setState({ confirmingClear: true });
      return;
    }
    try {
      if (import.meta.env.DEV) {
        const { db } = await import('../data/db');
        await db.delete();
      }
      if (typeof caches !== 'undefined') {
        const keys = await caches.keys();
        await Promise.all(keys.map((k) => caches.delete(k).catch(() => {})));
      }
      localStorage.clear();
      sessionStorage.clear();
      window.location.href = '/';
    } catch (err) {
      logDevError('Failed to clear local session:', err);
      window.location.reload();
    }
  };

  public render() {
    if (this.state.hasError) {
      const displayMessage = import.meta.env.DEV
        ? this.state.error?.message || 'Unknown render error'
        : 'An unexpected error occurred while displaying this screen. Please reload the page.';

      return (
        <div className="min-h-screen bg-[#FAF9F6] dark:bg-slate-950 flex items-center justify-center p-4">
          <div className="w-full max-w-md bg-white dark:bg-slate-900 rounded-2xl shadow-xl border border-red-200 dark:border-red-900/50 overflow-hidden p-6 space-y-4">
            <div className="flex items-center gap-3 text-red-600 dark:text-red-400">
              <div className="p-3 bg-red-100 dark:bg-red-950/60 rounded-xl">
                <AlertTriangle className="w-6 h-6" />
              </div>
              <div>
                <h1 className="text-base font-extrabold text-[#1F3A5F] dark:text-slate-100">Application Error</h1>
                <p className="text-xs text-slate-500 dark:text-slate-400 font-medium">
                  An error occurred while loading this view.
                </p>
              </div>
            </div>

            <div className="p-3 bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-900/50 rounded-xl text-xs text-red-800 dark:text-red-300 font-mono overflow-x-auto max-h-36">
              {displayMessage}
            </div>

            <div className="flex flex-col gap-2 pt-2">
              <button
                type="button"
                onClick={this.handleReload}
                className="w-full py-2.5 bg-[#1F3A5F] hover:bg-[#162A45] text-white rounded-xl text-xs font-bold flex items-center justify-center gap-2 shadow-sm transition-colors min-h-[42px]"
              >
                <RefreshCw className="w-4 h-4" />
                <span>Reload Page</span>
              </button>

              {this.state.confirmingClear ? (
                <div className="p-3 bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-800 rounded-xl space-y-2">
                  <p className="text-xs font-semibold text-amber-800 dark:text-amber-200">
                    Clear local cached session data and reload the app?
                  </p>
                  <div className="flex items-center justify-end gap-2">
                    <button
                      type="button"
                      onClick={() => this.setState({ confirmingClear: false })}
                      className="px-3 py-1.5 bg-white dark:bg-slate-800 text-slate-700 dark:text-slate-200 border border-slate-200 dark:border-slate-700 rounded-lg text-xs font-bold"
                    >
                      Cancel
                    </button>
                    <button
                      type="button"
                      onClick={this.handleClearSessionAndReload}
                      className="px-3 py-1.5 bg-red-600 hover:bg-red-700 text-white rounded-lg text-xs font-bold"
                    >
                      Confirm Clear
                    </button>
                  </div>
                </div>
              ) : (
                <button
                  type="button"
                  onClick={this.handleClearSessionAndReload}
                  className="w-full py-2 bg-slate-100 dark:bg-slate-800 hover:bg-red-50 dark:hover:bg-red-950/50 hover:text-red-700 dark:hover:text-red-300 text-slate-700 dark:text-slate-200 border border-slate-200 dark:border-slate-700 rounded-xl text-xs font-bold flex items-center justify-center gap-2 transition-colors min-h-[38px]"
                >
                  <Trash2 className="w-3.5 h-3.5 text-red-500" />
                  <span>Clear Local Session & Restart</span>
                </button>
              )}
            </div>
          </div>
        </div>
      );
    }

    return this.props.children;
  }
}
