import type { ParcelItemWithDetails } from '../types';

export interface LinkPhoto {
  id?: string;
  url: string;
  thumbnailUrl: string;
  /** Item line the photo shows; null = the whole package. */
  contentId: string | null;
}

/** All photos of a package, with the item line each one is tagged to (if any). */
export function packagePhotos(item?: Pick<ParcelItemWithDetails, 'photos' | 'photo_urls' | 'thumbnail_urls' | 'contents'> | null): LinkPhoto[] {
  if (!item) return [];
  const lineIds = new Set((item.contents || []).map((c) => c.id));
  if (item.photos?.length) {
    return item.photos.map((p) => ({
      id: p.id,
      url: p.url,
      thumbnailUrl: p.thumbnail_url || p.url,
      // A tag pointing at a deleted item line counts as a package photo
      contentId: p.content_id && lineIds.has(p.content_id) ? p.content_id : null,
    }));
  }
  return (item.photo_urls || []).map((u, i) => ({ url: u, thumbnailUrl: item.thumbnail_urls?.[i] || u, contentId: null }));
}

/**
 * Photos to show for a box / truck entry.
 * - Whole package: every photo of the package.
 * - Some pieces of one item line: the photos tagged to that line. If there are none, the package's own
 *   (untagged) photos, with `wholePackage: true` so the screen can say they show the whole package.
 */
export function linkPhotos(
  item: Parameters<typeof packagePhotos>[0],
  contentId?: string | null
): { photos: LinkPhoto[]; wholePackage: boolean } {
  const all = packagePhotos(item);
  if (!contentId) return { photos: all, wholePackage: false };
  const own = all.filter((p) => p.contentId === contentId);
  if (own.length) return { photos: own, wholePackage: false };
  const pkg = all.filter((p) => !p.contentId);
  return { photos: pkg.length ? pkg : all, wholePackage: all.length > 0 };
}
