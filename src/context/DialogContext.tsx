import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useId,
  useRef,
  useState,
} from 'react';
import { AlertCircle, AlertTriangle, CheckCircle2, Info, X } from 'lucide-react';

export type DialogTone = 'info' | 'warning' | 'danger' | 'success';

export interface AlertDialogOptions {
  title?: string;
  tone?: DialogTone;
  confirmText?: string;
}

export interface ConfirmDialogOptions {
  title?: string;
  tone?: DialogTone;
  confirmText?: string;
  cancelText?: string;
}

interface DialogRequest {
  kind: 'alert' | 'confirm';
  title: string;
  message: string;
  tone: DialogTone;
  confirmText: string;
  cancelText: string;
  resolve: (result: boolean) => void;
}

interface DialogContextType {
  showAlert: (message: string, options?: AlertDialogOptions) => Promise<void>;
  showConfirm: (message: string, options?: ConfirmDialogOptions) => Promise<boolean>;
}

const DialogContext = createContext<DialogContextType | undefined>(undefined);

function normalizeMessageAndTone(
  rawMessage: string,
  explicitTone: DialogTone | undefined,
  kind: 'alert' | 'confirm'
): { message: string; tone: DialogTone } {
  const cleaned = rawMessage.replace(/^⚠️\s*/u, '').trim();
  if (explicitTone) {
    return { message: cleaned, tone: explicitTone };
  }
  const lower = cleaned.toLowerCase();
  if (rawMessage.includes('⚠️')) {
    return { message: cleaned, tone: 'warning' };
  }
  if (
    lower.includes('permanently delete') ||
    lower.includes('are you sure you want to delete') ||
    lower.includes('cannot be undone') ||
    lower.startsWith('delete ')
  ) {
    return { message: cleaned, tone: 'danger' };
  }
  if (
    lower.startsWith('cannot ') ||
    lower.includes('not permitted') ||
    lower.includes('only an administrator') ||
    lower.includes('only administrators') ||
    lower.includes('failed') ||
    lower.includes('could not') ||
    lower.includes('please enter') ||
    lower.includes('revert ')
  ) {
    return { message: cleaned, tone: 'warning' };
  }
  return { message: cleaned, tone: kind === 'confirm' ? 'info' : 'warning' };
}

function defaultTitleFor(tone: DialogTone, kind: 'alert' | 'confirm'): string {
  if (kind === 'confirm') {
    if (tone === 'danger') return 'Confirm Delete';
    if (tone === 'warning') return 'Confirm Action';
    return 'Please Confirm';
  }
  if (tone === 'danger') return 'Error';
  if (tone === 'success') return 'Success';
  if (tone === 'warning') return 'Notice';
  return 'SK Cargo';
}

export const DialogProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [queue, setQueue] = useState<DialogRequest[]>([]);
  const active = queue[0] ?? null;

  const dialogRef = useRef<HTMLDialogElement>(null);
  const activeRef = useRef<DialogRequest | null>(null);
  activeRef.current = active;

  const titleId = useId();

  const enqueue = useCallback((req: DialogRequest) => {
    setQueue((prev) => [...prev, req]);
  }, []);

  const showAlert = useCallback(
    (rawMessage: string, options?: AlertDialogOptions): Promise<void> => {
      const { message, tone } = normalizeMessageAndTone(rawMessage, options?.tone, 'alert');
      return new Promise<void>((resolve) => {
        enqueue({
          kind: 'alert',
          title: options?.title || defaultTitleFor(tone, 'alert'),
          message,
          tone,
          confirmText: options?.confirmText || 'OK',
          cancelText: 'Cancel',
          resolve: () => resolve(),
        });
      });
    },
    [enqueue]
  );

  const showConfirm = useCallback(
    (rawMessage: string, options?: ConfirmDialogOptions): Promise<boolean> => {
      const { message, tone } = normalizeMessageAndTone(rawMessage, options?.tone, 'confirm');
      return new Promise<boolean>((resolve) => {
        enqueue({
          kind: 'confirm',
          title: options?.title || defaultTitleFor(tone, 'confirm'),
          message,
          tone,
          confirmText: options?.confirmText || (tone === 'danger' ? 'Delete' : 'Confirm'),
          cancelText: options?.cancelText || 'Cancel',
          resolve,
        });
      });
    },
    [enqueue]
  );

  // Open the native modal <dialog> in the browser top layer whenever an active request appears
  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;

    if (active && !dialog.open) {
      dialog.returnValue = '';
      dialog.showModal();
    } else if (!active && dialog.open) {
      dialog.close();
    }
  }, [active]);

  // Listen for native close event (covers submit buttons, Esc key, mobile back gesture, light dismiss)
  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;

    const handleClose = () => {
      const confirmed = dialog.returnValue === 'confirm';
      dialog.returnValue = '';
      const current = activeRef.current;
      if (current) {
        current.resolve(confirmed);
        setQueue((prev) => prev.slice(1));
      }
    };

    dialog.addEventListener('close', handleClose);
    return () => dialog.removeEventListener('close', handleClose);
  }, []);

  // Fallback light-dismiss for Safari (where `<dialog closedby="any">` is not yet supported)
  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog || typeof HTMLDialogElement === 'undefined') return;
    if ('closedBy' in HTMLDialogElement.prototype) return;

    const isOutside = (e: PointerEvent) => {
      const r = dialog.getBoundingClientRect();
      return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
    };

    let pressedOutside = false;
    const onPointerDown = (e: PointerEvent) => {
      pressedOutside = isOutside(e);
    };
    const onPointerUp = (e: PointerEvent) => {
      if (pressedOutside && isOutside(e) && dialog.open) {
        dialog.close('cancel');
      }
      pressedOutside = false;
    };

    dialog.addEventListener('pointerdown', onPointerDown);
    dialog.addEventListener('pointerup', onPointerUp);
    return () => {
      dialog.removeEventListener('pointerdown', onPointerDown);
      dialog.removeEventListener('pointerup', onPointerUp);
    };
  }, []);

  const toneStyles = (() => {
    switch (active?.tone) {
      case 'danger':
        return {
          iconBg: 'bg-red-50 dark:bg-red-950/60 text-red-600 dark:text-red-400 border-red-200 dark:border-red-900/60',
          confirmBtn: 'bg-red-600 hover:bg-red-700 active:bg-red-800 text-white focus-visible:ring-red-500/40',
          Icon: AlertTriangle,
        };
      case 'warning':
        return {
          iconBg: 'bg-amber-50 dark:bg-amber-950/60 text-[#ED7D24] dark:text-amber-400 border-amber-200 dark:border-amber-900/60',
          confirmBtn: 'bg-[#1E75BB] hover:bg-[#165B94] active:bg-[#124673] text-white focus-visible:ring-[#1E75BB]/40',
          Icon: AlertCircle,
        };
      case 'success':
        return {
          iconBg: 'bg-emerald-50 dark:bg-emerald-950/60 text-emerald-600 dark:text-emerald-400 border-emerald-200 dark:border-emerald-900/60',
          confirmBtn: 'bg-emerald-600 hover:bg-emerald-700 active:bg-emerald-800 text-white focus-visible:ring-emerald-500/40',
          Icon: CheckCircle2,
        };
      default:
        return {
          iconBg: 'bg-blue-50 dark:bg-blue-950/60 text-[#1E75BB] dark:text-[#2D8AD1] border-blue-200 dark:border-blue-900/60',
          confirmBtn: 'bg-[#1E75BB] hover:bg-[#165B94] active:bg-[#124673] text-white focus-visible:ring-[#1E75BB]/40',
          Icon: Info,
        };
    }
  })();

  const Icon = toneStyles.Icon;
  const isDestructiveConfirm = active?.kind === 'confirm' && active.tone === 'danger';

  return (
    <DialogContext.Provider value={{ showAlert, showConfirm }}>
      {children}

      {/* Native top-layer modal dialog (renders above every modal/lightbox z-index) */}
      <dialog
        ref={dialogRef}
        aria-labelledby={titleId}
        {...({ closedby: 'any' } as Record<string, string>)}
        className="sk-dialog m-auto w-[calc(100%-2rem)] max-w-sm rounded-2xl p-0 bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-slate-800 shadow-2xl overflow-hidden"
      >
        {active && (
          <form method="dialog" className="p-5 space-y-4">
            <div className="flex items-start justify-between gap-3">
              <div className="flex items-center gap-3 min-w-0">
                <div
                  className={`w-10 h-10 rounded-xl border flex items-center justify-center shrink-0 ${toneStyles.iconBg}`}
                >
                  <Icon className="w-5 h-5" />
                </div>
                <div className="min-w-0">
                  <h1
                    id={titleId}
                    className="text-sm font-extrabold text-slate-900 dark:text-white leading-snug"
                  >
                    {active.title}
                  </h1>
                  <p className="text-[11px] font-semibold text-slate-400 dark:text-slate-500">
                    SK Cargo
                  </p>
                </div>
              </div>
              <button
                type="submit"
                value="cancel"
                aria-label="Close dialog"
                className="p-1.5 rounded-lg text-slate-400 hover:text-slate-600 dark:hover:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors shrink-0"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <p className="text-xs sm:text-[13px] text-slate-600 dark:text-slate-300 font-medium leading-relaxed whitespace-pre-line">
              {active.message}
            </p>

            <div className="flex items-center justify-end gap-2 pt-2 border-t border-slate-100 dark:border-slate-800">
              {active.kind === 'confirm' && (
                <button
                  type="submit"
                  value="cancel"
                  autoFocus={isDestructiveConfirm}
                  className="px-4 py-2 bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-200 rounded-xl text-xs font-bold transition-colors min-h-[40px] focus:outline-none focus-visible:ring-2 focus-visible:ring-slate-400/50"
                >
                  {active.cancelText}
                </button>
              )}
              <button
                type="submit"
                value="confirm"
                autoFocus={!isDestructiveConfirm}
                className={`px-4 py-2 rounded-xl text-xs font-bold shadow-xs transition-colors min-h-[40px] focus:outline-none focus-visible:ring-2 ${toneStyles.confirmBtn}`}
              >
                {active.confirmText}
              </button>
            </div>
          </form>
        )}
      </dialog>
    </DialogContext.Provider>
  );
};

export const useDialog = (): DialogContextType => {
  const ctx = useContext(DialogContext);
  if (!ctx) {
    throw new Error('useDialog must be used within a DialogProvider');
  }
  return ctx;
};
