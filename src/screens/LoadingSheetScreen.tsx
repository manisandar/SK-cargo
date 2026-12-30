import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { ArrowLeft, Loader2, Printer } from 'lucide-react';
import { useRepository } from '../data';
import type { CourierWithDetails } from '../types';
import { strings } from '../strings';
import { logDevError } from '../utils/logger';
import { buildLoadingSheet, sheetNum, type LoadingSheet, type SheetRow } from '../utils/loadingSheet';

/* A4 at 96 dpi. Pages are split here (not by the browser) so every page repeats the title,
   the column heads and the customer cells, like the client's Excel sheet. */
const PAGE_W = 794;
const PAGE_H = 1123;
const PAD = 38;
const FOOT = 26;
const COLS = [24, 62, 116, 36, 32, 48, 214, 32, 34, 34, 34, 52]; // = PAGE_W - 2 * PAD

const GREEN = '#A9D08E';
const PALE = '#C6E0B4';
const cell: React.CSSProperties = {
  border: '1px solid #000',
  padding: '2px 3px',
  textAlign: 'center',
  verticalAlign: 'middle',
  fontSize: 11,
  lineHeight: 1.25,
  overflowWrap: 'anywhere',
};
const head: React.CSSProperties = { ...cell, fontWeight: 700, background: GREEN };

interface Slice { g: number; from: number; to: number } // rows [from, to) of group g
interface Page { slices: Slice[]; last: boolean }

const Cols = () => (
  <colgroup>
    {COLS.map((w, i) => <col key={i} style={{ width: w }} />)}
  </colgroup>
);

const Head: React.FC<{ sheet: LoadingSheet }> = ({ sheet }) => (
  <thead>
    <tr>
      <th colSpan={8} style={{ ...cell, fontSize: 20, fontWeight: 700, padding: '4px' }}>SK Cargo({sheet.code})</th>
      <th colSpan={4} style={{ ...cell, fontSize: 20, fontWeight: 700, padding: '4px' }}>{sheet.date}</th>
    </tr>
    <tr>
      <th rowSpan={2} style={head}>#</th>
      <th rowSpan={2} style={head}>Shipping Order</th>
      <th rowSpan={2} style={head}>Name</th>
      <th rowSpan={2} style={head}>City</th>
      <th rowSpan={2} style={head}>Qty</th>
      <th rowSpan={2} style={head}>Kg<br /><span style={{ fontWeight: 400 }}>လက်ခံ</span></th>
      <th rowSpan={2} style={head}>Shipping Items</th>
      <th rowSpan={2} style={head}>Qty</th>
      <th colSpan={3} style={head}>Measurement</th>
      <th rowSpan={2} style={head}>Volume</th>
    </tr>
    <tr>
      <th style={head}>L</th>
      <th style={head}>W</th>
      <th style={head}>H</th>
    </tr>
  </thead>
);

/** Kg … Volume cells of one row; `items` is left out when the cell above spans it. */
const RowCells: React.FC<{ r: SheetRow; itemsSpan: number }> = ({ r, itemsSpan }) => (
  <>
    <td style={cell}>{sheetNum(r.kg)}</td>
    {itemsSpan > 0 && <td rowSpan={itemsSpan} style={cell}>{r.items}</td>}
    <td style={{ ...cell, background: PALE }}>{r.qty}</td>
    {r.sizeNote ? (
      <td colSpan={4} style={cell}>{r.sizeNote}</td>
    ) : (
      <>
        <td style={cell}>{r.l ?? ''}</td>
        <td style={cell}>{r.w ?? ''}</td>
        <td style={cell}>{r.h ?? ''}</td>
        <td style={cell}>{r.volume != null ? r.volume.toFixed(2) : ''}</td>
      </>
    )}
  </>
);

const SheetPage: React.FC<{ sheet: LoadingSheet; page: Page; index: number; count: number }> = ({ sheet, page, index, count }) => (
  <div className="sheet-page bg-white text-black shadow-md print:shadow-none" style={{ width: PAGE_W, height: PAGE_H, padding: PAD, position: 'relative' }}>
    <table style={{ width: '100%', tableLayout: 'fixed', borderCollapse: 'collapse' }}>
      <Cols />
      <Head sheet={sheet} />
      <tbody>
        {page.slices.map(({ g, from, to }) => {
          const group = sheet.groups[g];
          const rows = group.rows.slice(from, to);
          // Merge the item cell over rows with the same text (e.g. Plates in several sizes)
          const spans = rows.map((r, i) => {
            if (i > 0 && rows[i - 1].items === r.items) return 0;
            let n = 1;
            while (i + n < rows.length && rows[i + n].items === r.items) n++;
            return n;
          });
          return rows.map((r, i) => (
            <tr key={`${g}-${from + i}`}>
              {i === 0 && (
                <>
                  <td rowSpan={rows.length} style={cell}>{g + 1}</td>
                  <td rowSpan={rows.length} style={{ ...cell, whiteSpace: 'nowrap' }}>{sheet.code}</td>
                  <td rowSpan={rows.length} style={cell}>{group.name}</td>
                  <td rowSpan={rows.length} style={cell}>{group.city}</td>
                  <td rowSpan={rows.length} style={cell}>{group.qty}</td>
                </>
              )}
              <RowCells r={r} itemsSpan={spans[i]} />
            </tr>
          ));
        })}
        {page.last && <TotalRow sheet={sheet} />}
      </tbody>
    </table>
    <div style={{ position: 'absolute', left: 0, right: 0, bottom: PAD - 18, textAlign: 'center', fontSize: 10, color: '#555' }}>
      {sheet.code} · {index + 1} / {count}
    </div>
  </div>
);

const TotalRow: React.FC<{ sheet: LoadingSheet }> = ({ sheet }) => (
  <tr>
    <td colSpan={3} style={{ border: 'none' }} />
    <td style={{ ...cell, background: GREEN, fontWeight: 700, whiteSpace: 'nowrap', padding: '2px 1px' }}>Total</td>
    <td style={{ ...cell, background: GREEN, fontWeight: 700 }}>{sheet.totalQty}</td>
    <td style={{ ...cell, background: GREEN, fontWeight: 700 }}>{sheetNum(sheet.totalKg)}</td>
    <td colSpan={6} style={{ border: 'none' }} />
  </tr>
);

/** Split rows into pages from their measured heights. */
function paginate(sheet: LoadingSheet, rowH: number[][], headH: number, totalH: number): Page[] {
  const room = PAGE_H - 2 * PAD - FOOT - headH;
  const pages: Page[] = [];
  let slices: Slice[] = [];
  let used = 0;
  sheet.groups.forEach((g, gi) =>
    g.rows.forEach((_, ri) => {
      const h = rowH[gi]?.[ri] ?? 20;
      if (used + h > room && used > 0) {
        pages.push({ slices, last: false });
        slices = [];
        used = 0;
      }
      const lastSlice = slices[slices.length - 1];
      if (lastSlice && lastSlice.g === gi) lastSlice.to = ri + 1;
      else slices.push({ g: gi, from: ri, to: ri + 1 });
      used += h;
    })
  );
  if (used + totalH > room && used > 0) {
    pages.push({ slices, last: false });
    slices = [];
  }
  pages.push({ slices, last: true });
  return pages;
}

export const LoadingSheetScreen: React.FC = () => {
  const C = strings.couriers;
  const { id = '' } = useParams();
  const navigate = useNavigate();
  const repository = useRepository();
  const [courier, setCourier] = useState<CourierWithDetails | null | undefined>(undefined);
  const [pages, setPages] = useState<Page[] | null>(null);
  const [zoom, setZoom] = useState(1);
  const measureRef = useRef<HTMLTableElement>(null);

  useEffect(() => {
    let alive = true;
    repository.getCourierById(id)
      .then((c) => alive && setCourier(c))
      .catch((err) => {
        logDevError('Failed to load truck for the sheet:', err);
        if (alive) setCourier(null);
      });
    return () => { alive = false; };
  }, [repository, id]);

  const sheet = useMemo(() => (courier ? buildLoadingSheet(courier) : null), [courier]);

  // Measure every row once, at print width, then split into pages
  useLayoutEffect(() => {
    if (!sheet || !measureRef.current) return;
    const table = measureRef.current;
    const measure = () => {
      const headH = table.tHead?.getBoundingClientRect().height ?? 80;
      const trs = Array.from(table.tBodies[0].rows);
      const rowH: number[][] = [];
      let k = 0;
      sheet.groups.forEach((g, gi) => {
        rowH[gi] = g.rows.map(() => trs[k++]?.getBoundingClientRect().height ?? 20);
      });
      const totalH = trs[k]?.getBoundingClientRect().height ?? 20;
      setPages(paginate(sheet, rowH, headH, totalH));
    };
    document.fonts?.ready ? document.fonts.ready.then(measure) : measure();
  }, [sheet]);

  useEffect(() => {
    const fit = () => setZoom(Math.min(1, (window.innerWidth - 16) / PAGE_W));
    fit();
    window.addEventListener('resize', fit);
    return () => window.removeEventListener('resize', fit);
  }, []);

  useEffect(() => {
    if (sheet) document.title = `SK Cargo ${sheet.code.replace('/', '-')} loading sheet`;
  }, [sheet]);

  const empty = sheet && sheet.groups.length === 0;

  return (
    <div className="sheet-root min-h-screen bg-slate-200 dark:bg-slate-950 font-ui">
      <style>{`
        @page { size: A4 portrait; margin: 0; }
        @media print {
          html, body, .sheet-root { background: #fff !important; }
          .sheet-zoom { zoom: 1 !important; }
          .sheet-page { break-after: page; margin: 0 !important; }
          .sheet-page:last-child { break-after: auto; }
          * { -webkit-print-color-adjust: exact; print-color-adjust: exact; }
        }
      `}</style>

      <div className="print:hidden sticky top-0 z-10 bg-white dark:bg-slate-900 border-b border-slate-200 dark:border-slate-800">
        <div className="max-w-[820px] mx-auto px-3 h-14 flex items-center gap-2">
          <button type="button" onClick={() => navigate('/couriers')} aria-label={C.sheetBack}
            className="w-10 h-10 -ml-1 rounded-lg flex items-center justify-center text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800">
            <ArrowLeft className="w-5 h-5" />
          </button>
          <div className="min-w-0 flex-1">
            <p className="text-sm font-semibold text-slate-900 dark:text-white truncate">
              {C.loadingSheet}{courier ? ` · ${courier.courier_code}` : ''}
            </p>
            {pages && !empty && <p className="text-xs text-slate-500 dark:text-slate-400 truncate">{C.sheetPages(pages.length)} · {C.sheetHint}</p>}
          </div>
          <button type="button" onClick={() => window.print()} disabled={!pages || !!empty}
            className="h-10 px-3.5 rounded-lg bg-[#1E75BB] hover:bg-[#1A67A5] text-white text-sm font-semibold flex items-center gap-1.5 whitespace-nowrap disabled:opacity-50">
            <Printer className="w-4 h-4" aria-hidden />
            <span className="max-sm:sr-only">{C.sheetPrint}</span>
          </button>
        </div>
      </div>

      {courier === undefined ? (
        <p className="print:hidden py-16 flex items-center justify-center gap-2 text-sm text-slate-500"><Loader2 className="w-4 h-4 animate-spin" />{C.sheetLoading}</p>
      ) : courier === null ? (
        <p className="print:hidden py-16 text-center text-sm text-slate-500">{C.sheetNotFound}</p>
      ) : empty ? (
        <p className="print:hidden py-16 text-center text-sm text-slate-500">{C.sheetEmpty}</p>
      ) : (
        <>
          {/* Hidden copy at print width, only for measuring row heights */}
          {sheet && !pages && (
            <div aria-hidden style={{ position: 'absolute', left: -10000, top: 0, width: PAGE_W - 2 * PAD, visibility: 'hidden' }}>
              <table ref={measureRef} style={{ width: '100%', tableLayout: 'fixed', borderCollapse: 'collapse' }}>
                <Cols />
                <Head sheet={sheet} />
                <tbody>
                  {sheet.groups.map((g, gi) => g.rows.map((r, ri) => (
                    <tr key={`${gi}-${ri}`}>
                      <td style={cell} />
                      <td style={cell} />
                      <td style={cell}>{ri === 0 ? g.name : ''}</td>
                      <td style={cell} />
                      <td style={cell} />
                      <RowCells r={r} itemsSpan={1} />
                    </tr>
                  )))}
                  <TotalRow sheet={sheet} />
                </tbody>
              </table>
            </div>
          )}
          {sheet && pages && (
            <div className="sheet-zoom py-4 print:py-0 flex flex-col items-center gap-4 print:gap-0" style={{ zoom }}>
              {pages.map((p, i) => <SheetPage key={i} sheet={sheet} page={p} index={i} count={pages.length} />)}
            </div>
          )}
        </>
      )}
    </div>
  );
};
