import { Component, ErrorInfo, ReactNode } from 'react';
import { AlertTriangle, RefreshCw } from 'lucide-react';
import { logDevError } from '../utils/logger';
import { strings } from '../strings';

interface Props {
  children: ReactNode;
}

interface State {
  hasError: boolean;
  error: Error | null;
  errorInfo: ErrorInfo | null;
  confirmingClear: boolean;
}

/**
 * Full-page fallback when a screen crashes.
 * Logic is unchanged from the original; only the look was redesigned.
 * Renders outside ThemeProvider: dark mode still works because index.html sets the `dark` class early.
 */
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
    if (!this.state.hasError) return this.props.children;

    const devMessage = import.meta.env.DEV ? this.state.error?.message || 'Unknown render error' : null;
    const { confirmingClear } = this.state;

    return (
      <div className="min-h-screen min-h-[100dvh] bg-[#FAF9F6] dark:bg-slate-950 flex items-center justify-center px-4 py-10 font-ui text-slate-800 dark:text-slate-100">
        <div role="alert" className="w-full max-w-[380px] rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-5 sm:p-6 shadow-sm">
          <span className="h-10 w-10 rounded-full bg-red-50 dark:bg-red-950/50 text-red-600 dark:text-red-400 flex items-center justify-center">
            <AlertTriangle className="w-5 h-5" aria-hidden />
          </span>
          <h1 className="mt-4 text-lg font-semibold text-slate-900 dark:text-white">{strings.ui.errTitle}</h1>
          <p className="mt-1 text-[13px] text-slate-600 dark:text-slate-400">
            {strings.ui.errBody}
          </p>

          {devMessage && (
            <details className="mt-4 group">
              <summary className="cursor-pointer text-xs font-medium text-slate-500 dark:text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 select-none">
                Error details (dev only)
              </summary>
              <pre className="mt-2 max-h-36 overflow-auto rounded-lg bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 p-2.5 text-[11px] leading-relaxed text-red-700 dark:text-red-300 whitespace-pre-wrap break-words">
                {devMessage}
              </pre>
            </details>
          )}

          <button
            type="button"
            onClick={this.handleReload}
            autoFocus
            className="mt-5 w-full h-10 rounded-lg bg-[#1E75BB] hover:bg-[#165B94] text-white text-sm font-semibold flex items-center justify-center gap-2 transition-colors"
          >
            <RefreshCw className="w-4 h-4" aria-hidden />
            {strings.ui.errReload}
          </button>

          {confirmingClear ? (
            <div className="mt-3 rounded-lg border border-slate-200 dark:border-slate-800 p-3">
              <p className="text-[13px] text-slate-700 dark:text-slate-300">
                {strings.ui.errClearAsk}
              </p>
              <div className="mt-3 flex gap-2">
                <button
                  type="button"
                  onClick={() => this.setState({ confirmingClear: false })}
                  className="flex-1 h-9 rounded-lg border border-slate-200 dark:border-slate-700 text-[13px] font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800"
                >
                  {strings.ui.cancel}
                </button>
                <button
                  type="button"
                  onClick={this.handleClearSessionAndReload}
                  className="flex-1 h-9 rounded-lg bg-red-600 hover:bg-red-700 text-white text-[13px] font-semibold"
                >
                  {strings.ui.errClear}
                </button>
              </div>
            </div>
          ) : (
            <button
              type="button"
              onClick={this.handleClearSessionAndReload}
              className="mt-2 w-full h-9 rounded-lg text-[13px] font-medium text-slate-500 dark:text-slate-400 hover:text-red-600 dark:hover:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/30 transition-colors"
            >
              {strings.ui.errStillBroken}
            </button>
          )}
        </div>
      </div>
    );
  }
}
