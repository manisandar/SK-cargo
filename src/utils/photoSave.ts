/**
 * Save a photo with a small SK Cargo logo in its bottom-right corner.
 * Phones: opens the share sheet (it has "Save Image" / "Save to Photos"), so the photo lands in the gallery.
 * Computers, or phones without a share sheet: downloads a JPG.
 */

const LOGO_URL = '/sk-logo.png';

function loadImage(src: string, crossOrigin = false): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    if (crossOrigin) img.crossOrigin = 'anonymous';
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('Could not load the photo'));
    img.src = src;
  });
}

/** Load the photo so it can be drawn on a canvas (fetch first, so remote photos don't taint the canvas). */
async function loadPhoto(url: string): Promise<HTMLImageElement> {
  if (url.startsWith('blob:') || url.startsWith('data:')) return loadImage(url);
  try {
    const res = await fetch(url, { mode: 'cors' });
    if (!res.ok) throw new Error(String(res.status));
    const objectUrl = URL.createObjectURL(await res.blob());
    try {
      return await loadImage(objectUrl);
    } finally {
      // the image is decoded once loaded; free the URL a little later
      setTimeout(() => URL.revokeObjectURL(objectUrl), 10_000);
    }
  } catch {
    return loadImage(url, true);
  }
}

export async function makeWatermarkedPhoto(url: string): Promise<Blob> {
  const [photo, logo] = await Promise.all([loadPhoto(url), loadImage(LOGO_URL)]);
  const w = photo.naturalWidth;
  const h = photo.naturalHeight;
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Canvas not available');
  ctx.drawImage(photo, 0, 0, w, h);

  // Small white logo with no background, about 12% of the shorter side; a soft shadow keeps it readable on bright photos
  const short = Math.min(w, h);
  const logoW = Math.max(48, Math.round(short * 0.12));
  const logoH = Math.round((logo.naturalHeight / logo.naturalWidth) * logoW);
  const margin = Math.max(8, Math.round(short * 0.03));
  const x = w - logoW - margin;
  const y = h - logoH - margin;

  // Turn the blue logo white: keep its shape, fill it with white
  const white = document.createElement('canvas');
  white.width = logoW;
  white.height = logoH;
  const wctx = white.getContext('2d');
  if (!wctx) throw new Error('Canvas not available');
  wctx.drawImage(logo, 0, 0, logoW, logoH);
  wctx.globalCompositeOperation = 'source-in';
  wctx.fillStyle = '#ffffff';
  wctx.fillRect(0, 0, logoW, logoH);

  ctx.save();
  ctx.globalAlpha = 0.92;
  ctx.shadowColor = 'rgba(0, 0, 0, 0.45)';
  ctx.shadowBlur = Math.max(2, Math.round(logoW * 0.05));
  ctx.shadowOffsetY = Math.max(1, Math.round(logoW * 0.01));
  ctx.drawImage(white, x, y);
  ctx.restore();

  return new Promise((resolve, reject) =>
    canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('Could not make the image'))), 'image/jpeg', 0.92)
  );
}

export function photoFileName(title: string | undefined, index: number): string {
  const base = (title || 'photo').replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'photo';
  return `SK-Cargo-${base}-${index}.jpg`;
}

/** Returns 'shared' (phone share sheet), 'downloaded', or 'cancelled'. */
export async function saveWatermarkedPhoto(url: string, fileName: string): Promise<'shared' | 'downloaded' | 'cancelled'> {
  const blob = await makeWatermarkedPhoto(url);
  const file = new File([blob], fileName, { type: 'image/jpeg' });
  const isPhone = typeof window !== 'undefined' && window.matchMedia?.('(pointer: coarse)').matches;
  if (isPhone && typeof navigator.share === 'function' && navigator.canShare?.({ files: [file] })) {
    try {
      await navigator.share({ files: [file] });
      return 'shared';
    } catch (err) {
      if (err instanceof Error && err.name === 'AbortError') return 'cancelled';
      // fall through to a normal download
    }
  }
  const href = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = href;
  a.download = fileName;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(href), 30_000);
  return 'downloaded';
}
