import type { BoxItemWithParcel, CourierLooseItemWithParcel, CourierWithDetails } from '../types';

/**
 * Truck loading sheet, laid out like the client's Excel sheet (SK065):
 * one group per customer, one row per carton (identical cartons merged), size, volume = (L+W+H) / 90.
 */

export interface SheetRow {
  kg: number;
  items: string;
  qty: number; // cartons on this row
  l: number | null;
  w: number | null;
  h: number | null;
  sizeNote: string | null; // a word instead of L×W×H
  volume: number | null;
}

export interface SheetGroup {
  name: string;
  city: string;
  qty: number;
  rows: SheetRow[];
}

export interface LoadingSheet {
  code: string;
  date: string; // DD.MM.YYYY
  groups: SheetGroup[];
  totalQty: number;
  totalKg: number;
}

type Link = BoxItemWithParcel | CourierLooseItemWithParcel;

interface Carton {
  customerId: string;
  customerName: string;
  kg: number;
  lines: Map<string, number | null>; // item name -> pieces (null = package name only, no count)
  l: number | null;
  w: number | null;
  h: number | null;
  sizeNote: string | null;
  tag: string; // e.g. "shared box B-008"
}

const round2 = (n: number) => Math.round(n * 100) / 100;
const CITY = 'YGN'; // shortcut: every customer is in Yangon today; add a customer city field when that changes

/**
 * Weight rule for the sheet: what each customer's goods weighed when received
 * (package kg, or the item lines' kg for goods repacked into a box). Box scale readings are NOT used,
 * so a box's packing is left out. Change only this function to switch rules.
 */
const receivedKg = (link: Link) => link.weight_kg;

/** What a link puts in the carton: the item line, or what is left of the whole package. */
function addLines(lines: Map<string, number | null>, link: Link) {
  const it = link.item;
  const pkgName = it.item_name?.trim() || it.name_on_parcel || 'Package';
  const add = (name: string, qty: number | null) => {
    const prev = lines.get(name);
    lines.set(name, qty == null && prev == null ? null : (prev ?? 0) + (qty ?? 0));
  };
  if (link.content) {
    add(link.content.name?.trim() || pkgName, link.qty);
    return;
  }
  // Whole package: its lines minus pieces that went somewhere else on their own
  const rest = it.contents
    .map((c) => ({ name: c.name?.trim() || pkgName, qty: c.qty - c.locations.reduce((n, l) => n + l.qty, 0) }))
    .filter((c) => c.qty > 0);
  if (rest.length === 0) add(pkgName, null);
  else rest.forEach((c) => add(c.name, c.qty));
}

const linesText = (lines: Map<string, number | null>) =>
  [...lines].map(([name, qty]) => (qty != null && qty > 1 ? `${name}(${qty})` : name)).join('/ ');

const dims = (l?: number | null, w?: number | null, h?: number | null) =>
  l && w && h ? { l, w, h } : { l: null, w: null, h: null };

function cartonsOf(courier: CourierWithDetails): Carton[] {
  const out: Carton[] = [];
  const customer = (link: Link) => ({
    customerId: link.parcel.customer_id,
    customerName: link.parcel.customer?.name || link.parcel.customer_id,
  });

  // A box gives one carton per customer inside it
  for (const box of courier.boxes) {
    const byCustomer = new Map<string, Link[]>();
    for (const link of box.items) byCustomer.set(link.parcel.customer_id, [...(byCustomer.get(link.parcel.customer_id) || []), link]);
    for (const links of byCustomer.values()) {
      const lines = new Map<string, number | null>();
      links.forEach((l) => addLines(lines, l));
      out.push({
        ...customer(links[0]),
        kg: links.reduce((s, l) => s + receivedKg(l), 0),
        lines,
        ...dims(box.length_cm, box.width_cm, box.height_cm),
        sizeNote: box.size_note || null,
        tag: byCustomer.size > 1 ? `shared box ${box.box_code}` : '',
      });
    }
  }

  // Loose goods: one carton per package (its own size), item pieces without their carton have no size
  const byPackage = new Map<string, Link[]>();
  for (const link of courier.loose_items) byPackage.set(link.parcel_item_id, [...(byPackage.get(link.parcel_item_id) || []), link]);
  for (const links of byPackage.values()) {
    const it = links[0].item;
    const whole = links.some((l) => !l.content);
    const lines = new Map<string, number | null>();
    links.forEach((l) => addLines(lines, l));
    out.push({
      ...customer(links[0]),
      kg: links.reduce((s, l) => s + receivedKg(l), 0),
      lines,
      ...(whole && !it.size_note ? dims(it.length_cm, it.width_cm, it.height_cm) : dims()),
      sizeNote: whole ? it.size_note || null : null,
      tag: '',
    });
  }
  return out;
}

const isoToDots = (iso: string) => {
  const [y, m, d] = iso.slice(0, 10).split('-');
  return y && m && d ? `${d}.${m}.${y}` : iso;
};

type BuildRow = Omit<SheetRow, 'items'> & { lines: Map<string, number | null>; tag: string };

export function buildLoadingSheet(courier: CourierWithDetails): LoadingSheet {
  const groups = new Map<string, { name: string; rows: Map<string, BuildRow> }>();

  for (const c of cartonsOf(courier)) {
    const g = groups.get(c.customerId) || { name: c.customerName, rows: new Map<string, BuildRow>() };
    groups.set(c.customerId, g);
    // Identical cartons (same items, same size) share one row, like "Shoes(192) · 8 cartons"
    const key = [c.l, c.w, c.h, c.sizeNote, c.tag, [...c.lines.keys()].sort().join('|')].join('#');
    const row = g.rows.get(key);
    if (!row) {
      g.rows.set(key, {
        kg: c.kg, qty: 1, l: c.l, w: c.w, h: c.h, sizeNote: c.sizeNote, tag: c.tag, lines: new Map(c.lines),
        volume: c.l && c.w && c.h ? round2((c.l + c.w + c.h) / 90) : null,
      });
      continue;
    }
    row.qty += 1;
    row.kg += c.kg;
    for (const [name, q] of c.lines) {
      const prev = row.lines.get(name);
      row.lines.set(name, q == null && prev == null ? null : (prev ?? 0) + (q ?? 0));
    }
  }

  const sheetGroups: SheetGroup[] = [...groups.values()]
    .map((g) => {
      const rows = [...g.rows.values()]
        .map(({ lines, tag, ...r }): SheetRow => ({ ...r, kg: round2(r.kg), items: linesText(lines) + (tag ? ` (${tag})` : '') }))
        // Same item text next to each other so the sheet can merge that cell
        .sort((a, b) => a.items.localeCompare(b.items) || b.kg - a.kg);
      return { name: g.name, city: CITY, qty: rows.reduce((n, r) => n + r.qty, 0), rows };
    })
    .sort((a, b) => a.name.localeCompare(b.name));

  return {
    code: courier.courier_code,
    date: isoToDots(courier.dispatch_date || courier.created_at),
    groups: sheetGroups,
    totalQty: sheetGroups.reduce((n, g) => n + g.qty, 0),
    totalKg: round2(sheetGroups.reduce((s, g) => s + g.rows.reduce((t, r) => t + r.kg, 0), 0)),
  };
}

/** Kg the way the client writes it: 3.4, 160, 1324.2 */
export const sheetNum = (n: number) => String(round2(n));
