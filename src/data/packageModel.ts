import type { BoxItem, CourierLooseItem, PackageContent, ParcelItem, ParcelItemWithDetails } from '../types';
import type { CreatePackageContentInput } from './repository';

/**
 * Package model helpers.
 *
 * A package is one carton with its own measured kg and size. It may hold item lines
 * ("Shirts · 10 × 1 kg"). Boxes and trucks hold either a whole package (content_id null)
 * or some pieces of one item line (content_id set).
 */

const round2 = (n: number) => Math.round(n * 100) / 100;

/** Weight of `qty` pieces of an item line, or null when the line has no kg. */
export function contentWeight(c: Pick<PackageContent, 'weight_per_piece_kg'>, qty: number): number | null {
  return c.weight_per_piece_kg == null ? null : round2(qty * c.weight_per_piece_kg);
}

/** Sum of the item lines that have a kg. */
export function contentsWeight(contents: PackageContent[] | undefined): number {
  return round2((contents || []).reduce((s, c) => s + (contentWeight(c, c.qty) ?? 0), 0));
}

/** True when the record was saved before packages had item lines. */
export function isLegacyItem(it: ParcelItem): boolean {
  return it.contents === undefined;
}

/**
 * Convert a package saved the old way (qty × kg per piece) to the new shape.
 * Old "Shirts 10 × 1 kg" becomes a 10 kg package holding one item line "Shirts 10 × 1 kg".
 * A single piece just becomes the package itself (no item line).
 * `packagingKg` lets the demo seed add a realistic carton weight; real data uses 0.
 */
export function migrateLegacyItem(it: ParcelItem, packagingKg = 0): ParcelItem {
  if (!isLegacyItem(it)) return it;
  const qty = Math.max(1, it.qty || 1);
  const perPiece = it.weight_per_piece_kg || (qty > 0 ? (it.weight_kg || 0) / qty : 0);
  const itemsKg = round2(qty * perPiece);
  const weight = round2(itemsKg + (qty > 1 ? packagingKg : 0));
  const contents: PackageContent[] =
    qty > 1
      ? [{ id: crypto.randomUUID(), name: it.item_name?.trim() || '', qty, weight_per_piece_kg: perPiece || null }]
      : [];
  return { ...it, qty: 1, weight_kg: weight, weight_per_piece_kg: weight, contents, reweigh_kg: null };
}

/**
 * Convert an old box / truck link (pieces of a package) to the new shape.
 * All pieces → the whole package. Some pieces → that many pieces of the package's item line.
 */
export function migrateLegacyLink<T extends BoxItem | CourierLooseItem>(link: T, oldQty: number, migrated: ParcelItem): T {
  if (link.content_id !== undefined) return link;
  const line = migrated.contents?.[0];
  if (!line || link.qty >= oldQty) return { ...link, content_id: null, qty: 1 };
  return { ...link, content_id: line.id, qty: link.qty };
}

/**
 * Where a package stands for edit locks:
 * untouched = nothing moved; partly = some item lines are in a box / on a truck, the rest still here; out = nothing left here.
 */
export function packageState(it: { locations?: unknown[]; stored_qty: number }): 'untouched' | 'partly' | 'out' {
  if (!it.locations || it.locations.length === 0) return 'untouched';
  return it.stored_qty > 0 ? 'partly' : 'out';
}

export const RETURN_STATES = ['to_be_returned', 'returned'];

/**
 * Edit rules for one package (the screens follow the same rules):
 * - untouched: anything. Staff can't edit a parcel flagged for return.
 * - partly: package weight locked; moved item lines keep their kg, can't be removed, pcs can't go below what was moved.
 * - out (or a return-flagged parcel, admin): admins may fix names, size and photos only; staff can't edit.
 */
export function checkPackageEdit(
  item: ParcelItemWithDetails,
  parcelStatus: string,
  role: string | undefined,
  data: { weight_kg?: number; contents?: CreatePackageContentInput[]; reweigh_kg?: number | null }
) {
  const state = RETURN_STATES.includes(parcelStatus) ? 'out' : packageState(item);
  if (state === 'untouched') return;
  const pkg = item.item_name?.trim() || `Package ${item.item_index}`;
  if (state === 'out' && role !== 'admin') throw new Error(`${pkg} has left the warehouse and is locked.`);
  if (data.weight_kg !== undefined && Math.abs(Number(data.weight_kg) - item.weight_kg) > 0.001) {
    throw new Error(`The weight of ${pkg} is locked: items from it are already packed.`);
  }
  if (state === 'out' && data.reweigh_kg !== undefined && data.reweigh_kg !== (item.reweigh_kg ?? null)) {
    throw new Error(`${pkg} has left the warehouse and is locked.`);
  }
  if (data.contents === undefined) return;
  const input = new Map(data.contents.filter((c) => c.id).map((c) => [c.id!, c]));
  for (const c of item.contents) {
    const moved = state === 'out' ? c.qty : c.qty - c.stored_qty;
    if (moved <= 0) continue;
    const next = input.get(c.id);
    const name = c.name || 'An item';
    if (!next) throw new Error(`${name} is already packed and can't be removed.`);
    if (Math.max(1, Math.floor(Number(next.qty) || 1)) < moved) throw new Error(`${name}: ${moved} pcs are already packed, so pcs can't go below ${moved}.`);
    if (state === 'out' && Number(next.qty) !== c.qty) throw new Error(`${pkg} has left the warehouse: pcs are locked.`);
    if ((next.weight_per_piece_kg ?? null) !== (c.weight_per_piece_kg ?? null)) throw new Error(`${name} is already packed, so its kg is locked.`);
  }
  if (state === 'out' && data.contents.some((c) => !c.id || !item.contents.some((x) => x.id === c.id))) {
    throw new Error(`${pkg} has left the warehouse: items can't be added.`);
  }
}

/** Clean item lines from a form: drop empty rows, keep ids of lines that already exist. */
export function normalizeContents(
  input: CreatePackageContentInput[] | undefined,
  existing?: PackageContent[],
  keepNewIds = false
): PackageContent[] {
  const known = new Set((existing || []).map((c) => c.id));
  const seen = new Set<string>();
  // A new package keeps the form's line ids, so photos tagged in the form still point at their line
  const keep = (id?: string) => Boolean(id && !seen.has(id) && (known.has(id) || (keepNewIds && /^[0-9a-f-]{36}$/i.test(id))));
  return (input || [])
    .map((c) => ({
      id: keep(c.id) ? (seen.add(c.id!), c.id!) : crypto.randomUUID(),
      name: (c.name || '').trim(),
      qty: Math.max(1, Math.floor(Number(c.qty) || 1)),
      weight_per_piece_kg: c.weight_per_piece_kg == null || Number.isNaN(Number(c.weight_per_piece_kg)) ? null : Number(c.weight_per_piece_kg),
    }))
    .filter((c) => c.name || c.weight_per_piece_kg != null || c.qty > 1);
}
