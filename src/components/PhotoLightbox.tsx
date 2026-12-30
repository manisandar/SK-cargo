import React, { useState, useEffect, useRef, useCallback } from 'react';
import { X, ChevronLeft, ChevronRight, Trash2, Loader2, Download, Check } from 'lucide-react';
import { photoFileName, saveWatermarkedPhoto } from '../utils/photoSave';
import { strings } from '../strings';
import { logDevError } from '../utils/logger';
import { useDialog } from '../context/DialogContext';

export interface LightboxPhoto {
  id?: string;
  url: string;
  thumbnailUrl?: string;
  title?: string;
  subtitle?: string;
  /** Lets staff say which item of the package the photo shows (packages with item lines only). */
  tag?: { photoId: string; value: string | null; options: { id: string | null; label: string }[] };
}

interface PhotoLightboxProps {
  photos: LightboxPhoto[];
  initialIndex?: number;
  onClose: () => void;
  onDeletePhoto?: (photoId: string) => Promise<void> | void;
  onTagPhoto?: (photoId: string, contentId: string | null) => Promise<void>;
}

export const PhotoLightbox: React.FC<PhotoLightboxProps> = ({
  photos,
  initialIndex = 0,
  onClose,
  onDeletePhoto,
  onTagPhoto,
}) => {
  const { showConfirm } = useDialog();
  const [currentIndex, setCurrentIndex] = useState(
    Math.min(Math.max(0, initialIndex), Math.max(0, photos.length - 1))
  );
  const [isDeleting, setIsDeleting] = useState(false);
  const [saveState, setSaveState] = useState<'idle' | 'saving' | 'saved' | 'failed'>('idle');
  const saveTimer = useRef<number | null>(null);
  // Tag chosen here, shown at once while it saves
  const [tagPicked, setTagPicked] = useState<Record<string, string | null>>({});
  const [tagError, setTagError] = useState(false);
  useEffect(() => () => { if (saveTimer.current) window.clearTimeout(saveTimer.current); }, []);

  // Touch tracking for swipe / sliding gestures
  const touchStartX = useRef<number | null>(null);
  const touchEndX = useRef<number | null>(null);

  const activePhoto = photos[currentIndex];
  const stripRef = useRef<HTMLDivElement>(null);

  // Keep the active thumbnail visible, and warm up the next/previous photo
  useEffect(() => {
    const strip = stripRef.current;
    const el = strip?.children[currentIndex] as HTMLElement | undefined;
    if (strip && el) {
      strip.scrollTo({ left: el.offsetLeft - strip.clientWidth / 2 + el.clientWidth / 2, behavior: 'smooth' });
    }
    [currentIndex + 1, currentIndex - 1].forEach((i) => {
      const ph = photos[(i + photos.length) % photos.length];
      if (ph) new Image().src = ph.url;
    });
  }, [currentIndex, photos]);

  const handlePrev = useCallback(() => {
    if (photos.length <= 1) return;
    setCurrentIndex((prev) => (prev > 0 ? prev - 1 : photos.length - 1));
  }, [photos.length]);

  const handleNext = useCallback(() => {
    if (photos.length <= 1) return;
    setCurrentIndex((prev) => (prev < photos.length - 1 ? prev + 1 : 0));
  }, [photos.length]);

  // Keyboard navigation: Left/Right arrows, Escape
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'ArrowLeft') {
        handlePrev();
      } else if (e.key === 'ArrowRight') {
        handleNext();
      } else if (e.key === 'Escape') {
        onClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [handlePrev, handleNext, onClose]);

  // Touch gestures for mobile swipe
  const handleTouchStart = (e: React.TouchEvent) => {
    touchStartX.current = e.touches[0].clientX;
    touchEndX.current = null;
  };

  const handleTouchMove = (e: React.TouchEvent) => {
    touchEndX.current = e.touches[0].clientX;
  };

  const handleTouchEnd = () => {
    if (touchStartX.current === null || touchEndX.current === null) return;
    const diff = touchStartX.current - touchEndX.current;
    const minSwipeDistance = 45; // pixels
    if (diff > minSwipeDistance) {
      handleNext();
    } else if (diff < -minSwipeDistance) {
      handlePrev();
    }
    touchStartX.current = null;
    touchEndX.current = null;
  };

  const handleDelete = async () => {
    if (!activePhoto?.id || !onDeletePhoto) return;
    const confirmed = await showConfirm(strings.parcelsList.deletePhotoConfirm, {
      title: strings.ui.deletePhoto,
      tone: 'danger',
      confirmText: strings.ui.delete,
    });
    if (!confirmed) return;

    try {
      setIsDeleting(true);
      await onDeletePhoto(activePhoto.id);
      if (photos.length <= 1) {
        onClose();
      } else {
        setCurrentIndex((prev) => Math.min(prev, photos.length - 2));
      }
    } catch (err) {
      logDevError('Failed to delete photo:', err);
    } finally {
      setIsDeleting(false);
    }
  };

  // Save the photo with a small SK Cargo logo in the corner
  const handleSave = async () => {
    if (!activePhoto || saveState === 'saving') return;
    setSaveState('saving');
    try {
      const res = await saveWatermarkedPhoto(activePhoto.url, photoFileName(activePhoto.title, currentIndex + 1));
      setSaveState(res === 'cancelled' ? 'idle' : 'saved');
    } catch (err) {
      logDevError('Failed to save photo:', err);
      setSaveState('failed');
    }
    if (saveTimer.current) window.clearTimeout(saveTimer.current);
    saveTimer.current = window.setTimeout(() => setSaveState('idle'), 2500);
  };

  const handleTag = async (photoId: string, contentId: string | null) => {
    if (!onTagPhoto) return;
    setTagError(false);
    setTagPicked((m) => ({ ...m, [photoId]: contentId }));
    try {
      await onTagPhoto(photoId, contentId);
    } catch (err) {
      logDevError('Failed to tag photo:', err);
      setTagPicked((m) => {
        const next = { ...m };
        delete next[photoId];
        return next;
      });
      setTagError(true);
    }
  };

  if (!activePhoto) return null;
  const tag = onTagPhoto ? activePhoto.tag : undefined;
  const tagValue = tag ? (tag.photoId in tagPicked ? tagPicked[tag.photoId] : tag.value) : null;

  const many = photos.length > 1;
  const arrowBtn =
    'absolute top-1/2 -translate-y-1/2 z-20 hidden md:flex w-11 h-11 rounded-full bg-white/10 hover:bg-white/20 text-white items-center justify-center transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-white/70';

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={activePhoto.title || strings.ui.photo}
      className="fixed inset-0 z-[70] bg-[#0B0C0E] flex flex-col select-none font-ui motion-safe:animate-fade-in"
      onClick={onClose}
    >
      {/* Top bar */}
      <div
        className="shrink-0 header-safe-top pl-4 pr-2 flex items-center gap-3 text-white"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="min-w-0 flex-1">
          {activePhoto.title && <p className="text-sm font-medium truncate">{activePhoto.title}</p>}
          <p className="text-xs text-white/60 tabular-nums truncate">
            {many && <span>{currentIndex + 1} / {photos.length}</span>}
            {many && activePhoto.subtitle && <span> · </span>}
            {activePhoto.subtitle}
          </p>
        </div>
        <button
          type="button"
          onClick={handleSave}
          disabled={saveState === 'saving'}
          aria-label={strings.ui.savePhoto}
          title={strings.ui.savePhoto}
          className="h-11 px-3 rounded-full flex items-center gap-1.5 text-sm font-medium text-white/85 hover:text-white hover:bg-white/10 transition-colors disabled:opacity-60"
        >
          {saveState === 'saving' ? <Loader2 className="w-5 h-5 animate-spin" /> : saveState === 'saved' ? <Check className="w-5 h-5 text-emerald-400" /> : <Download className="w-5 h-5" />}
          <span className="hidden sm:inline">{saveState === 'saved' ? strings.ui.saved : strings.ui.save}</span>
        </button>
        {onDeletePhoto && activePhoto.id && (
          <button
            type="button"
            onClick={handleDelete}
            disabled={isDeleting}
            aria-label={strings.ui.deletePhoto}
            title={strings.ui.deletePhoto}
            className="w-11 h-11 rounded-full flex items-center justify-center text-white/80 hover:text-white hover:bg-red-600/80 transition-colors disabled:opacity-60"
          >
            {isDeleting ? <Loader2 className="w-5 h-5 animate-spin" /> : <Trash2 className="w-5 h-5" />}
          </button>
        )}
        <button
          type="button"
          onClick={onClose}
          aria-label={strings.common.close}
          className="w-11 h-11 rounded-full flex items-center justify-center text-white/80 hover:text-white hover:bg-white/10 transition-colors"
        >
          <X className="w-6 h-6" />
        </button>
      </div>

      {saveState === 'failed' && (
        <p role="alert" className="shrink-0 mx-4 mb-1 px-3 py-1.5 rounded-md bg-red-600/90 text-white text-xs text-center">{strings.ui.savePhotoFailed}</p>
      )}

      {/* Photo */}
      <div
        className="relative flex-1 min-h-0 flex items-center justify-center px-2 md:px-20"
        onTouchStart={handleTouchStart}
        onTouchMove={handleTouchMove}
        onTouchEnd={handleTouchEnd}
      >
        {many && (
          <button
            type="button"
            onClick={(e) => { e.stopPropagation(); handlePrev(); }}
            aria-label={strings.ui.prevPhoto}
            className={`${arrowBtn} left-4`}
          >
            <ChevronLeft className="w-6 h-6" />
          </button>
        )}

        <img
          key={activePhoto.url}
          src={activePhoto.url}
          alt={activePhoto.title || `Photo ${currentIndex + 1}`}
          onClick={(e) => e.stopPropagation()}
          className="max-w-full max-h-full w-auto h-auto object-contain motion-safe:animate-fade-in"
          draggable={false}
        />

        {many && (
          <button
            type="button"
            onClick={(e) => { e.stopPropagation(); handleNext(); }}
            aria-label={strings.ui.nextPhoto}
            className={`${arrowBtn} right-4`}
          >
            <ChevronRight className="w-6 h-6" />
          </button>
        )}
      </div>

      {/* Which item the photo shows, then thumbnails */}
      {(many || tag) && (
        <div className="shrink-0 nav-safe-bottom" onClick={(e) => e.stopPropagation()}>
          {tag && (
            <div className={`px-4 pt-3 ${many ? '' : 'pb-3'}`}>
              <p className="text-[11px] text-white/60 text-center mb-1.5">{tagError ? strings.ui.photoTagFailed : strings.ui.photoShows}</p>
              <div role="radiogroup" aria-label={strings.ui.photoShows} className="flex gap-1.5 overflow-x-auto scrollbar-none [&>*:first-child]:ml-auto [&>*:last-child]:mr-auto">
                {tag.options.map((o) => {
                  const on = tagValue === o.id;
                  return (
                    <button
                      key={o.id ?? 'pkg'}
                      type="button"
                      role="radio"
                      aria-checked={on}
                      onClick={() => !on && handleTag(tag.photoId, o.id)}
                      className={`shrink-0 h-8 max-w-[11rem] px-3 rounded-full text-[13px] font-medium truncate transition-colors ${
                        on ? 'bg-white text-slate-900' : 'bg-white/10 text-white/85 hover:bg-white/20'
                      }`}
                    >
                      {o.label}
                    </button>
                  );
                })}
              </div>
            </div>
          )}
          {many && (
          <div ref={stripRef} className="flex gap-1.5 overflow-x-auto px-4 py-3 scrollbar-none [&>*:first-child]:ml-auto [&>*:last-child]:mr-auto">
            {photos.map((ph, idx) => {
              const isActive = idx === currentIndex;
              return (
                <button
                  key={ph.id || idx}
                  type="button"
                  onClick={() => setCurrentIndex(idx)}
                  aria-label={`Photo ${idx + 1}`}
                  aria-current={isActive}
                  className={`relative shrink-0 w-12 h-12 rounded-md overflow-hidden transition-opacity ${
                    isActive ? 'ring-2 ring-white opacity-100' : 'opacity-45 hover:opacity-80'
                  }`}
                >
                  <img src={ph.thumbnailUrl || ph.url} alt="" loading="lazy" className="w-full h-full object-cover" draggable={false} />
                </button>
              );
            })}
          </div>
          )}
        </div>
      )}
    </div>
  );
};
