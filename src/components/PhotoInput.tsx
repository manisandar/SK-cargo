import React, { forwardRef, useEffect, useImperativeHandle, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Camera, Images } from 'lucide-react';
import { strings } from '../strings';

/** Same calls the screens already used on a plain file input: `ref.current.click()` and `ref.current.value = ''`. */
export interface PhotoInputHandle {
  click(): void;
  value: string;
}

/** Phones and tablets: some browsers open only the camera for a photo input, so let staff choose. */
const isTouchDevice = () => typeof window !== 'undefined' && window.matchMedia?.('(pointer: coarse)').matches;

/**
 * Hidden photo input.
 * - Phone / tablet: `click()` opens a small menu: Take photo (camera) or Choose from gallery.
 * - Laptop / desktop: `click()` opens the file window straight away.
 */
export const PhotoInput = forwardRef<PhotoInputHandle, { onChange: (e: React.ChangeEvent<HTMLInputElement>) => void; multiple?: boolean }>(
  ({ onChange, multiple = true }, ref) => {
    const cameraRef = useRef<HTMLInputElement>(null);
    const galleryRef = useRef<HTMLInputElement>(null);
    const [menuOpen, setMenuOpen] = useState(false);

    const open = (el: HTMLInputElement | null) => {
      setMenuOpen(false);
      if (!el) return;
      el.value = ''; // picking the same photo again still counts as a change
      el.click();
    };

    useImperativeHandle(ref, () => ({
      click() {
        if (isTouchDevice()) setMenuOpen(true);
        else open(galleryRef.current);
      },
      get value() {
        return galleryRef.current?.value || '';
      },
      set value(v: string) {
        if (cameraRef.current) cameraRef.current.value = v;
        if (galleryRef.current) galleryRef.current.value = v;
      },
    }), []);

    useEffect(() => {
      if (!menuOpen) return;
      const onKey = (e: KeyboardEvent) => {
        if (e.key === 'Escape') {
          e.stopPropagation();
          setMenuOpen(false);
        }
      };
      window.addEventListener('keydown', onKey, true);
      return () => window.removeEventListener('keydown', onKey, true);
    }, [menuOpen]);

    const option =
      'w-full h-14 px-4 flex items-center gap-3 rounded-xl bg-white dark:bg-slate-800 text-[15px] font-medium text-slate-900 dark:text-white active:bg-slate-100 dark:active:bg-slate-700 transition-colors';

    return (
      <>
        <input ref={cameraRef} type="file" accept="image/*" capture="environment" onChange={onChange} className="hidden" />
        <input ref={galleryRef} type="file" accept="image/*" multiple={multiple} onChange={onChange} className="hidden" />
        {menuOpen &&
          createPortal(
            <div className="fixed inset-0 z-[90] flex flex-col justify-end font-ui" role="dialog" aria-modal="true" aria-label={strings.ui.addPhotoFrom}>
              <div className="absolute inset-0 bg-slate-950/50 motion-safe:animate-fade-in" onClick={() => setMenuOpen(false)} aria-hidden />
              <div className="relative p-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] space-y-2 motion-safe:animate-fade-in">
                <div className="rounded-2xl bg-slate-100 dark:bg-slate-900 p-2 space-y-1.5">
                  <button type="button" className={option} onClick={() => open(cameraRef.current)}>
                    <Camera className="w-5 h-5 text-[#1E75BB]" aria-hidden />
                    {strings.ui.takePhoto}
                  </button>
                  <button type="button" className={option} onClick={() => open(galleryRef.current)}>
                    <Images className="w-5 h-5 text-[#1E75BB]" aria-hidden />
                    {strings.ui.chooseFromGallery}
                  </button>
                </div>
                <button
                  type="button"
                  onClick={() => setMenuOpen(false)}
                  className="w-full h-12 rounded-2xl bg-white dark:bg-slate-800 text-[15px] font-semibold text-slate-700 dark:text-slate-200"
                >
                  {strings.common.cancel}
                </button>
              </div>
            </div>,
            document.body
          )}
      </>
    );
  }
);
PhotoInput.displayName = 'PhotoInput';
