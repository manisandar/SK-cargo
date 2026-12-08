import React, { useEffect, useRef, useState } from 'react';
import {
  X,
  Share2,
  Download,
  Copy,
  Check,
  Printer,
  MessageCircle,
  Loader2,
  ChevronUp,
} from 'lucide-react';
import { ParcelWithDetails } from '../types';
import { GeneratedVoucher, generateParcelVoucherImage } from '../utils/voucherGenerator';
import { logDevError } from '../utils/logger';

interface ParcelVoucherModalProps {
  parcel: ParcelWithDetails;
  fallbackStaffName?: string;
  onClose: () => void;
}

export const ParcelVoucherModal: React.FC<ParcelVoucherModalProps> = ({
  parcel,
  fallbackStaffName,
  onClose,
}) => {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [voucher, setVoucher] = useState<GeneratedVoucher | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState<string>('');
  const [showShareOptions, setShowShareOptions] = useState(false);
  const [copiedState, setCopiedState] = useState<'idle' | 'copied' | 'failed'>('idle');
  const lastAnnouncementRef = useRef('');
  const statusTimerRef = useRef<number | null>(null);

  const announce = (msg: string) => {
    if (statusTimerRef.current) window.clearTimeout(statusTimerRef.current);
    // Append NBSP on repeated identical messages so VoiceOver re-announces cleanly
    const nextMsg = msg === lastAnnouncementRef.current ? `${msg}\u00A0` : msg;
    lastAnnouncementRef.current = nextMsg;
    setStatusMessage(nextMsg);
    statusTimerRef.current = window.setTimeout(() => {
      setStatusMessage('');
      setCopiedState('idle');
    }, 3200);
  };

  // Open top-layer native <dialog>.
  // Do NOT call dialog.close() in effect cleanup: in React StrictMode, close()
  // queues an async 'close' event that fires AFTER the remounted showModal() and
  // would immediately dismiss the modal. Unmounting <dialog> removes it cleanly.
  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (!dialog.open) {
      try {
        dialog.showModal();
      } catch {
        dialog.setAttribute('open', '');
      }
    }
    return () => {
      if (statusTimerRef.current) window.clearTimeout(statusTimerRef.current);
    };
  }, []);

  const handleDialogClose = () => {
    if (dialogRef.current?.open) return;
    onClose();
  };

  // Generate high-DPI A4 PNG voucher whenever parcel changes
  useEffect(() => {
    let cancelled = false;
    let createdUrl: string | null = null;
    setLoading(true);
    setError(null);

    generateParcelVoucherImage(parcel, fallbackStaffName)
      .then((res) => {
        if (cancelled) {
          URL.revokeObjectURL(res.objectUrl);
          return;
        }
        createdUrl = res.objectUrl;
        setVoucher(res);
      })
      .catch((err) => {
        logDevError('Voucher generation failed:', err);
        if (!cancelled) {
          setError(err instanceof Error ? err.message : 'Could not generate parcel voucher.');
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
      if (createdUrl) URL.revokeObjectURL(createdUrl);
    };
  }, [parcel, fallbackStaffName]);

  const supportsFileShare = Boolean(
    voucher &&
      typeof navigator !== 'undefined' &&
      typeof navigator.share === 'function' &&
      typeof navigator.canShare === 'function' &&
      (() => {
        try {
          return navigator.canShare({ files: [voucher.file] });
        } catch {
          return false;
        }
      })()
  );

  const handleDownload = () => {
    if (!voucher) return;
    const link = document.createElement('a');
    link.href = voucher.objectUrl;
    link.download = voucher.fileName;
    document.body.appendChild(link);
    link.click();
    link.remove();
    announce(`Downloaded ${voucher.fileName}`);
  };

  const handleCopyImage = async () => {
    if (!voucher) return;
    setShowShareOptions(false);
    try {
      if (
        typeof navigator !== 'undefined' &&
        navigator.clipboard &&
        typeof navigator.clipboard.write === 'function' &&
        typeof ClipboardItem !== 'undefined'
      ) {
        await navigator.clipboard.write([
          new ClipboardItem({ 'image/png': voucher.blob }),
        ]);
        setCopiedState('copied');
        announce('Voucher image copied — paste into Viber or any chat!');
        return;
      }
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(voucher.shareText);
        setCopiedState('copied');
        announce('Receipt text copied to clipboard');
        return;
      }
      throw new Error('Clipboard unavailable');
    } catch {
      try {
        await navigator.clipboard.writeText(voucher.shareText);
        setCopiedState('copied');
        announce('Receipt text copied to clipboard');
      } catch {
        setCopiedState('failed');
        announce('Copy failed — use Voucher download instead');
      }
    }
  };

  const handleNativeShareApps = async () => {
    if (!voucher) return;
    setShowShareOptions(false);
    if (supportsFileShare) {
      try {
        await navigator.share({
          files: [voucher.file],
          title: `SK Cargo Voucher • ${parcel.parcel_code}`,
          text: `SK Cargo Parcel Received Voucher (${parcel.parcel_code})`,
        });
        announce('Voucher shared');
        return;
      } catch (err) {
        if (err instanceof Error && err.name === 'AbortError') return;
      }
    }
    await handleCopyImage();
    handleDownload();
  };

  const handleShareViber = async () => {
    if (!voucher) return;
    setShowShareOptions(false);
    if (supportsFileShare) {
      await handleNativeShareApps();
      return;
    }
    try {
      if (
        navigator.clipboard &&
        typeof navigator.clipboard.write === 'function' &&
        typeof ClipboardItem !== 'undefined'
      ) {
        await navigator.clipboard.write([
          new ClipboardItem({ 'image/png': voucher.blob }),
        ]);
      }
    } catch {
      // Non-fatal
    }
    const viberUrl = `viber://forward?text=${encodeURIComponent(voucher.shareText)}`;
    window.open(viberUrl, '_blank', 'noopener,noreferrer');
    announce('Opening Viber (voucher image also copied — paste into chat)');
  };

  const handlePrint = () => {
    if (!voucher) return;
    setShowShareOptions(false);
    const printWin = window.open('', '_blank', 'width=900,height=1100');
    if (!printWin) {
      announce('Pop-up blocked — download Voucher to print');
      return;
    }
    const safeTitle = `SK Cargo Voucher ${parcel.parcel_code}`.replace(/[<>&"]/g, '');
    printWin.document.write(`<!doctype html>
<html>
  <head>
    <meta charset="utf-8" />
    <title>${safeTitle}</title>
    <style>
      @page { size: A4 portrait; margin: 0; }
      body { margin: 0; display: flex; justify-content: center; align-items: flex-start; background: #fff; }
      img { width: 210mm; height: auto; max-width: 100%; display: block; }
    </style>
  </head>
  <body>
    <img src="${voucher.objectUrl}" alt="${safeTitle}" />
  </body>
</html>`);
    printWin.document.close();
    const imgEl = printWin.document.querySelector('img');
    const triggerPrint = () => {
      printWin.focus();
      printWin.print();
    };
    if (imgEl && !imgEl.complete) {
      imgEl.onload = triggerPrint;
    } else {
      window.setTimeout(triggerPrint, 150);
    }
  };

  // Primary Share button: opens native OS share sheet when supported, otherwise toggles share options menu
  const handleShareClick = async () => {
    if (!voucher) return;
    if (supportsFileShare) {
      await handleNativeShareApps();
      return;
    }
    setShowShareOptions((prev) => !prev);
  };

  // Backdrop click fallback for browsers without closedby="any"
  const handleBackdropClick = (e: React.MouseEvent<HTMLDialogElement>) => {
    if (e.target === dialogRef.current) {
      onClose();
    }
  };

  return (
    <dialog
      ref={dialogRef}
      {...({ closedby: 'any' } as Record<string, unknown>)}
      onClose={handleDialogClose}
      onClick={handleBackdropClick}
      aria-label={`Parcel Received Voucher ${parcel.parcel_code}`}
      className="voucher-dialog bg-transparent border-0 open:flex items-center justify-center overflow-hidden"
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="relative flex flex-col w-full max-w-[38rem] max-h-full rounded-2xl border border-slate-200 dark:border-slate-700/80 bg-white dark:bg-slate-900 text-slate-800 dark:text-slate-100 shadow-2xl overflow-hidden"
      >
        {/* Floating Close Button (no top bar) */}
        <button
          type="button"
          onClick={onClose}
          aria-label="Close voucher preview"
          className="absolute top-2.5 right-2.5 z-10 p-1.5 rounded-full bg-white/95 dark:bg-slate-900/95 text-slate-500 hover:text-slate-800 dark:text-slate-300 dark:hover:text-white border border-slate-200/80 dark:border-slate-700 shadow-sm transition-colors min-w-[34px] min-h-[34px] flex items-center justify-center"
        >
          <X className="w-4 h-4" aria-hidden="true" />
        </button>

        {/* A4 Voucher Preview Area */}
        <div className="flex-1 min-h-0 overflow-y-auto p-3 sm:p-4 bg-slate-100/90 dark:bg-slate-950/70 flex flex-col items-center justify-start">
          {loading ? (
            <div className="py-20 flex flex-col items-center gap-2 text-xs font-semibold text-slate-500 dark:text-slate-400">
              <Loader2 className="w-7 h-7 animate-spin text-[#1E75BB]" />
              <span>Generating A4 voucher...</span>
            </div>
          ) : error ? (
            <div className="p-4 rounded-xl bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-900 text-red-700 dark:text-red-300 text-xs font-semibold">
              {error}
            </div>
          ) : voucher ? (
            <img
              src={voucher.objectUrl}
              alt={`SK Cargo A4 Parcel Received Voucher for ${parcel.parcel_code}`}
              className="w-full max-w-[520px] h-auto rounded-lg shadow-lg border border-slate-200 dark:border-slate-800 bg-white select-none"
            />
          ) : null}
        </div>

        {/* Live Status Announcement (Sighted + Screen Readers) */}
        <div
          role="status"
          aria-live="polite"
          className={`px-4 text-center text-xs font-bold text-emerald-700 dark:text-emerald-300 transition-opacity duration-150 ${
            statusMessage
              ? 'py-1.5 bg-emerald-50 dark:bg-emerald-950/40 border-t border-emerald-100 dark:border-emerald-900/50 opacity-100'
              : 'h-0 overflow-hidden opacity-0'
          }`}
        >
          {statusMessage}
        </div>

        {/* Share Options Popover (shown when Share is tapped on desktop browsers without native file share) */}
        {showShareOptions && voucher && (
          <div className="px-3 sm:px-4 pt-2.5 pb-1 border-t border-slate-100 dark:border-slate-800 bg-slate-50/90 dark:bg-slate-800/60">
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
              <button
                type="button"
                onClick={handleShareViber}
                className="py-2 px-2.5 bg-[#7360F2] hover:bg-[#5E4BD6] text-white rounded-xl text-xs font-bold flex items-center justify-center gap-1.5 min-h-[38px] transition-colors"
              >
                <MessageCircle className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                <span>Viber</span>
              </button>

              <button
                type="button"
                onClick={handleCopyImage}
                data-copied={copiedState === 'copied' ? '' : undefined}
                data-failed={copiedState === 'failed' ? '' : undefined}
                className="py-2 px-2.5 bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-200 border border-slate-200 dark:border-slate-700 rounded-xl text-xs font-bold flex items-center justify-center gap-1.5 min-h-[38px] transition-colors"
              >
                {copiedState === 'copied' ? (
                  <Check className="w-3.5 h-3.5 text-emerald-600 shrink-0" aria-hidden="true" />
                ) : (
                  <Copy className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                )}
                <span>{copiedState === 'copied' ? 'Copied' : 'Copy Image'}</span>
              </button>

              <button
                type="button"
                onClick={() => {
                  setShowShareOptions(false);
                  handleDownload();
                }}
                className="py-2 px-2.5 bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-200 border border-slate-200 dark:border-slate-700 rounded-xl text-xs font-bold flex items-center justify-center gap-1.5 min-h-[38px] transition-colors"
              >
                <Download className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                <span>Save PNG</span>
              </button>

              <button
                type="button"
                onClick={handlePrint}
                className="py-2 px-2.5 bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-200 border border-slate-200 dark:border-slate-700 rounded-xl text-xs font-bold flex items-center justify-center gap-1.5 min-h-[38px] transition-colors"
              >
                <Printer className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                <span>Print A4</span>
              </button>
            </div>
          </div>
        )}

        {/* Single Share Button Footer */}
        <div className="p-3 sm:p-4 border-t border-slate-100 dark:border-slate-800 bg-white dark:bg-slate-900 shrink-0">
          <button
            type="button"
            onClick={handleShareClick}
            disabled={!voucher || loading}
            aria-expanded={!supportsFileShare ? showShareOptions : undefined}
            className="w-full py-2.5 px-4 bg-[#1E75BB] hover:bg-[#165B94] active:bg-[#124673] disabled:opacity-50 text-white rounded-xl text-xs font-extrabold shadow-xs flex items-center justify-center gap-2 min-h-[44px] transition-colors"
          >
            <Share2 className="w-4 h-4 shrink-0" aria-hidden="true" />
            <span>Share</span>
            {!supportsFileShare && showShareOptions && (
              <ChevronUp className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
            )}
          </button>
        </div>
      </div>
    </dialog>
  );
};
