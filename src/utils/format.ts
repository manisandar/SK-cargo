import { getLang } from '../i18n';
import { strings } from '../strings';

/** Package title: its own name, else "Package 2". Never the customer / name on parcel. */
export function packageLabel(item: { item_name?: string | null; item_index?: number | null } | null | undefined): string {
  return item?.item_name?.trim() || strings.parcelsList.packageN(item?.item_index || 1);
}

/** "1 pc", "5 pcs", "1,250 pcs" (Burmese: "5 ခု") */
export function formatPcs(qty: number | null | undefined): string {
  const n = qty || 0;
  if (getLang() === 'my') return `${n.toLocaleString('en-US')} ခု`;
  return `${n.toLocaleString('en-US')} ${n === 1 ? 'pc' : 'pcs'}`;
}

/** "3 pkgs" / "3 ထုပ်" — counts packages (cartons). */
export function formatPkgs(n: number | null | undefined): string {
  const v = n || 0;
  if (getLang() === 'my') return `${v.toLocaleString('en-US')} ထုပ်`;
  return `${v.toLocaleString('en-US')} ${v === 1 ? 'pkg' : 'pkgs'}`;
}

/** "2 pkgs + 4 items" for a box or truck that holds whole packages and loose item pieces. */
export function formatPkgsAndItems(pkgs: number, items: number): string {
  if (!items) return formatPkgs(pkgs);
  const it = getLang() === 'my' ? `ပစ္စည်း ${items.toLocaleString('en-US')} ခု` : `${items.toLocaleString('en-US')} ${items === 1 ? 'item' : 'items'}`;
  return pkgs ? `${formatPkgs(pkgs)} + ${it}` : it;
}

/** "8.25 kg" */
export function formatKg(kg: number | null | undefined): string {
  return `${(kg || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} kg`;
}

const MONTHS_EN = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const MONTHS_MY = ['ဇန်နဝါရီ', 'ဖေဖော်ဝါရီ', 'မတ်', 'ဧပြီ', 'မေ', 'ဇွန်', 'ဇူလိုင်', 'ဩဂုတ်', 'စက်တင်ဘာ', 'အောက်တိုဘာ', 'နိုဝင်ဘာ', 'ဒီဇင်ဘာ'];
const WEEKDAYS_EN = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

/** Month name for index 0-11: "Dec" / "ဒီဇင်ဘာ" */
export function monthName(m: number): string {
  return (getLang() === 'my' ? MONTHS_MY : MONTHS_EN)[m];
}

/** "Thu, 24 Dec". Burmese leaves the weekday out (agreed with the client): "24 ဒီဇင်ဘာ". */
export function withWeekday(date: Date, text: string): string {
  return getLang() === 'my' ? text : `${WEEKDAYS_EN[date.getDay()]}, ${text}`;
}

/** "2:30 PM" / "ညနေ 2:30" */
export function formatTime(date: Date): string {
  if (getLang() !== 'my') return date.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
  const h = date.getHours();
  const part = h < 12 ? 'မနက်' : h < 16 ? 'နေ့လယ်' : h < 19 ? 'ညနေ' : 'ည';
  const h12 = h % 12 === 0 ? 12 : h % 12;
  return `${part} ${h12}:${String(date.getMinutes()).padStart(2, '0')}`;
}

/** "24 Dec" for this year, "24 Dec 2025" for other years. Uses local time. */
export function formatShortDate(isoOrDate: string | null | undefined): string {
  if (!isoOrDate) return '';
  let y: number, m: number, d: number;
  if (/^\d{4}-\d{2}-\d{2}$/.test(isoOrDate)) {
    [y, m, d] = isoOrDate.split('-').map(Number);
    m -= 1;
  } else {
    const dt = new Date(isoOrDate);
    if (isNaN(dt.getTime())) return isoOrDate;
    y = dt.getFullYear();
    m = dt.getMonth();
    d = dt.getDate();
  }
  const base = `${d} ${monthName(m)}`;
  return y === new Date().getFullYear() ? base : `${base} ${y}`;
}
