import React, { useEffect, useRef, useState } from 'react';
import { X, Share2, Download, Check, Printer, Loader2 } from 'lucide-react';
import { ParcelWithDetails } from '../types';
import { GeneratedVoucher, generateParcelVoucherImage } from '../utils/voucherGenerator';
import { logDevError } from '../utils/logger';
import { strings } from '../strings';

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
  const previewRef = useRef<HTMLDivElement>(null);
  const [voucher, setVoucher] = useState<GeneratedVoucher | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState<string>('');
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
    // Start on the voucher, not the close button (avoids a focus box on open; Tab still reaches every button)
    previewRef.current?.focus({ preventScroll: true });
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
          setError(strings.ui.voucherFailed);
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
    announce(strings.ui.saved);
  };

  /**
   * Share: the phone's share sheet with the voucher image (Viber, Telegram, Messenger, Gmail…).
   * Browsers only offer it on https (or localhost) and on phones / some desktops. Where it is
   * missing, the image is saved instead so it can be sent by hand.
   */
  const handleShare = async () => {
    if (!voucher) return;
    const title = `SK Cargo Voucher • ${parcel.parcel_code}`;
    try {
      if (supportsFileShare) {
        await navigator.share({ files: [voucher.file], title });
        announce(strings.ui.shared);
        return;
      }
    } catch (err) {
      if (err instanceof Error && err.name === 'AbortError') return; // user closed the share sheet
      logDevError('Share failed:', err);
    }
    handleDownload();
    // On plain http (e.g. http://192.168.x.x while testing) browsers switch sharing off completely
    announce(typeof window !== 'undefined' && !window.isSecureContext ? strings.ui.shareNeedsHttps : strings.ui.shareUnavailable);
  };

  /** Print through a hidden frame (used when the browser blocks the print window). */
  const printInFrame = () => {
    if (!voucher) return;
    const frame = document.createElement('iframe');
    frame.setAttribute('aria-hidden', 'true');
    frame.style.cssText = 'position:fixed;right:0;bottom:0;width:0;height:0;border:0;';
    document.body.appendChild(frame);
    const doc = frame.contentDocument;
    if (!doc || !frame.contentWindow) {
      frame.remove();
      announce(strings.ui.popupBlocked);
      return;
    }
    doc.open();
    doc.write(`<!doctype html><html><head><meta charset="utf-8"><style>@page{size:A4 portrait;margin:0}body{margin:0}img{width:210mm;height:auto;display:block}</style></head><body><img src="${voucher.objectUrl}"></body></html>`);
    doc.close();
    const img = doc.querySelector('img');
    const go = () => {
      frame.contentWindow?.focus();
      frame.contentWindow?.print();
      window.setTimeout(() => frame.remove(), 60_000);
    };
    if (img && !img.complete) img.onload = go;
    else window.setTimeout(go, 150);
  };

  const handlePrint = () => {
    if (!voucher) return;
    const printWin = window.open('', '_blank', 'width=900,height=1100');
    if (!printWin) {
      printInFrame();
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

  // Backdrop click fallback for browsers without closedby="any"
  const handleBackdropClick = (e: React.MouseEvent<HTMLDialogElement>) => {
    if (e.target === dialogRef.current) {
      onClose();
    }
  };

  const secondaryBtn =
    'h-10 px-3 shrink-0 rounded-lg border border-slate-300 dark:border-slate-700 text-[13px] font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 disabled:opacity-50 flex items-center justify-center gap-1.5 transition-colors';

  return (
    <dialog
      ref={dialogRef}
      {...({ closedby: 'any' } as Record<string, unknown>)}
      onClose={handleDialogClose}
      onClick={handleBackdropClick}
      aria-label={strings.ui.voucherLabel(parcel.parcel_code)}
      className="voucher-dialog bg-transparent border-0 open:flex items-center justify-center overflow-hidden font-ui"
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="relative flex flex-col w-full max-w-[34rem] max-h-full rounded-xl bg-white dark:bg-slate-900 text-slate-800 dark:text-slate-100 shadow-2xl dark:ring-1 dark:ring-white/10 overflow-hidden motion-safe:animate-sheet-up"
      >
        {/* Header */}
        <div className="shrink-0 flex items-center gap-2 pl-4 pr-1.5 h-12 border-b border-slate-200 dark:border-slate-800">
          <h2 className="flex-1 min-w-0 truncate text-[15px] font-semibold text-slate-900 dark:text-white">
            Voucher <span className="font-normal text-slate-500 dark:text-slate-400 tabular-nums">· {parcel.parcel_code}</span>
          </h2>
          <button
            type="button"
            onClick={onClose}
            aria-label={strings.ui.voucherClose}
            className="w-9 h-9 rounded-md flex items-center justify-center text-slate-400 hover:text-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 dark:hover:text-white transition-colors"
          >
            <X className="w-5 h-5" aria-hidden="true" />
          </button>
        </div>

        {/* Voucher preview (the client's design, shown as generated). Gets first focus instead of the close button. */}
        <div ref={previewRef} tabIndex={-1} className="outline-none flex-1 min-h-0 overflow-y-auto p-3 sm:p-4 bg-[#F4F5F7] dark:bg-slate-950 flex justify-center">
          {loading ? (
            <div className="w-full max-w-[440px] aspect-[210/297] rounded-md bg-white dark:bg-slate-900 flex flex-col items-center justify-center gap-2 text-[13px] text-slate-500 dark:text-slate-400">
              <Loader2 className="w-6 h-6 animate-spin text-[#1E75BB]" aria-hidden="true" />
              <span>{strings.ui.voucherMaking}</span>
            </div>
          ) : error ? (
            <div role="alert" className="self-start w-full px-3 py-2 rounded-lg bg-red-50 dark:bg-red-950/40 text-[13px] text-red-700 dark:text-red-300">
              {error}
            </div>
          ) : voucher ? (
            <img
              src={voucher.objectUrl}
              alt={strings.ui.voucherAlt(parcel.parcel_code)}
              className="self-start w-full max-w-[440px] h-auto rounded-md bg-white shadow-[0_1px_3px_rgba(15,23,42,0.12),0_8px_24px_rgba(15,23,42,0.08)] select-none"
            />
          ) : null}
        </div>

        {/* Short status message */}
        <div role="status" aria-live="polite" className="relative">
          {statusMessage && (
            <span className="absolute -top-11 left-1/2 -translate-x-1/2 whitespace-nowrap px-3 h-8 inline-flex items-center gap-1.5 rounded-full bg-slate-900/90 dark:bg-white/90 text-white dark:text-slate-900 text-xs font-medium shadow-lg motion-safe:animate-fade-in">
              <Check className="w-3.5 h-3.5" aria-hidden="true" />
              {statusMessage}
            </span>
          )}
        </div>

        {/* Actions */}
        <div className="shrink-0 border-t border-slate-200 dark:border-slate-800 px-3 sm:px-4 py-2.5 flex items-center gap-2">
          <button type="button" onClick={handleDownload} disabled={!voucher} className={secondaryBtn} aria-label={strings.ui.saveImage}>
            <Download className="w-4 h-4" aria-hidden="true" />
            <span>{strings.ui.save}</span>
          </button>
          <button type="button" onClick={handlePrint} disabled={!voucher} className={secondaryBtn} aria-label={strings.ui.print}>
            <Printer className="w-4 h-4" aria-hidden="true" />
            <span>{strings.ui.print}</span>
          </button>
          <button
            type="button"
            onClick={handleShare}
            disabled={!voucher || loading}
            className="ml-auto flex-1 sm:flex-none h-10 min-w-[104px] px-4 rounded-lg bg-[#1E75BB] hover:bg-[#165B94] active:bg-[#124673] disabled:opacity-50 text-white text-sm font-semibold flex items-center justify-center gap-2 transition-colors"
          >
            <Share2 className="w-4 h-4" aria-hidden="true" />
            {strings.ui.share}
          </button>
        </div>
      </div>
    </dialog>
  );
};
