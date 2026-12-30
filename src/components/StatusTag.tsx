import React from 'react';
import type { BoxWithDetails, ParcelWithDetails } from '../types';
import { strings } from '../strings';

/**
 * Shared status colours. One colour per status, used for the card stripe and the status tag,
 * so Parcels, Repacking, Couriers and Dashboard all speak the same colour language.
 */
export type StatusTone =
  | 'stored'
  | 'partial'
  | 'packed'
  | 'in_transit'
  | 'in_ygn'
  | 'delivered'
  | 'to_be_returned'
  | 'returned'
  | 'loading'
  | 'deleted'
  | 'neutral';

interface ToneStyle {
  /** Card stripe / solid accent */
  stripe: string;
  /** Tag background + text */
  tag: string;
}

export const STATUS_STYLE: Record<StatusTone, ToneStyle> = {
  stored: {
    stripe: 'bg-[#1E75BB]',
    tag: 'bg-[#1E75BB]/10 text-[#155A92] dark:bg-[#1E75BB]/25 dark:text-[#8CC4F0]',
  },
  partial: {
    stripe: 'bg-amber-500',
    tag: 'bg-amber-500/10 text-amber-800 dark:bg-amber-500/20 dark:text-amber-300',
  },
  packed: {
    stripe: 'bg-violet-600',
    tag: 'bg-violet-600/10 text-violet-800 dark:bg-violet-500/25 dark:text-violet-300',
  },
  in_transit: {
    stripe: 'bg-cyan-600',
    tag: 'bg-cyan-600/10 text-cyan-800 dark:bg-cyan-500/20 dark:text-cyan-300',
  },
  in_ygn: {
    stripe: 'bg-teal-600',
    tag: 'bg-teal-600/10 text-teal-800 dark:bg-teal-500/20 dark:text-teal-300',
  },
  delivered: {
    stripe: 'bg-green-600',
    tag: 'bg-green-600/10 text-green-800 dark:bg-green-500/20 dark:text-green-300',
  },
  to_be_returned: {
    stripe: 'bg-orange-600',
    tag: 'bg-orange-600/10 text-orange-800 dark:bg-orange-500/20 dark:text-orange-300',
  },
  returned: {
    stripe: 'bg-slate-500',
    tag: 'bg-slate-500/10 text-slate-700 dark:bg-slate-400/20 dark:text-slate-300',
  },
  loading: {
    stripe: 'bg-amber-500',
    tag: 'bg-amber-500/10 text-amber-800 dark:bg-amber-500/20 dark:text-amber-300',
  },
  deleted: {
    stripe: 'bg-red-600',
    tag: 'bg-red-600/10 text-red-700 dark:bg-red-500/20 dark:text-red-300',
  },
  neutral: {
    stripe: 'bg-slate-300 dark:bg-slate-600',
    tag: 'bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-300',
  },
};

/** Small square-cornered status tag, e.g. STORED */
export const StatusTag: React.FC<{ tone: StatusTone; label: string; className?: string }> = ({
  tone,
  label,
  className = '',
}) => (
  <span
    className={`inline-flex items-center h-5 px-1.5 rounded-[3px] text-[11px] font-semibold uppercase tracking-[0.04em] whitespace-nowrap [text-box:trim-both_cap_alphabetic] ${STATUS_STYLE[tone].tag} ${className}`}
  >
    {label}
  </span>
);

/** Works out the single status to show for a parcel lot (same rules as the deployed app). */
export function getParcelStatus(p: ParcelWithDetails): { tone: StatusTone; label: string } {
  const b = p.breakdown;
  if (p.status === 'to_be_returned') return { tone: 'to_be_returned', label: strings.ui.stToReturn };
  if (p.status === 'returned') return { tone: 'returned', label: strings.ui.stReturned };
  if (b.delivered_qty > 0 && b.stored_qty === 0 && b.packed_qty === 0 && b.in_transit_qty === 0) return { tone: 'delivered', label: strings.ui.stDelivered };
  if (b.stored_qty > 0 && (b.packed_qty > 0 || b.in_transit_qty > 0 || b.delivered_qty > 0)) {
    return { tone: 'partial', label: strings.ui.stPartial(b.stored_qty) };
  }
  if (b.stored_qty === p.total_qty) return { tone: 'stored', label: strings.ui.stStored };
  if (b.in_transit_qty > 0) {
    const allInYangon =
      b.locations.some((l) => l.status === 'in_ygn') && !b.locations.some((l) => l.status === 'in_transit');
    return allInYangon ? { tone: 'in_ygn', label: strings.ui.stInYgn } : { tone: 'in_transit', label: strings.ui.stInTransit };
  }
  if (b.packed_qty > 0) return { tone: 'packed', label: strings.ui.stPacked };
  return { tone: 'neutral', label: '—' };
}

/** Single status for a big box (Repacking, Couriers). */
export function getBoxStatus(box: BoxWithDetails): { tone: StatusTone; label: string } {
  const c = box.courier;
  if (box.status === 'delivered' || c?.status === 'delivered') return { tone: 'delivered', label: strings.ui.stDelivered };
  if (box.status === 'in_ygn' || c?.status === 'in_ygn') return { tone: 'in_ygn', label: strings.ui.stInYgn };
  if (box.status === 'in_transit' || c?.status === 'in_transit') return { tone: 'in_transit', label: strings.ui.stInTransit };
  if (box.courier_id || c) return { tone: 'loading', label: strings.ui.stOnTruck };
  // Anything inside counts: whole packages or only some items of a package
  if ((box.items?.length || 0) > 0 || (box.total_pieces || 0) > 0 || (box.content_pieces || 0) > 0)
    return { tone: 'packed', label: strings.ui.stPacking };
  return { tone: 'neutral', label: strings.ui.stEmpty };
}

/** Status of a courier truck run. */
/** Name of a border town (Ranong / Mae Sot / Payathonzu). */
export function checkpointName(cp: string): string {
  const U = strings.ui;
  return cp === 'ranong' ? U.cpRanong : cp === 'mae_sot' ? U.cpMaeSot : cp === 'payathonzu' ? U.cpPayathonzu : cp;
}

/** Truck status tag. An in-transit truck at a border town reads "At Mae Sot". */
export function getCourierStatus(status: string, checkpoint?: string | null): { tone: StatusTone; label: string } {
  switch (status) {
    case 'in_transit':
      return { tone: 'in_transit', label: checkpoint ? strings.ui.atPlace(checkpointName(checkpoint)) : strings.ui.stInTransit };
    case 'in_ygn':
      return { tone: 'in_ygn', label: strings.ui.stInYgn };
    case 'delivered':
      return { tone: 'delivered', label: strings.ui.stDelivered };
    default:
      return { tone: 'loading', label: strings.ui.stLoading };
  }
}
