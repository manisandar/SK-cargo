import { ParcelWithDetails } from '../types';
import { formatLocalDate } from './date';

export interface GeneratedVoucher {
  blob: Blob;
  file: File;
  objectUrl: string;
  fileName: string;
  shareText: string;
  staffSignName: string;
}

interface VoucherRuleItem {
  num: string;
  lines: string[];
}

const VOUCHER_RULES_MY: VoucherRuleItem[] = [
  {
    num: '(၁)',
    lines: ['တရားမဝင် တားမြစ်ပစ္စည်းများ မသယ်ဆောင်ပါ။'],
  },
  {
    num: '(၂)',
    lines: ['ရန်သူမျိုး ငါးပါးကြောင့် ထိခိုက်ပျက်စီးမှုကို တာဝန်မယူပါ။'],
  },
  {
    num: '(၃)',
    lines: [
      'လမ်းခရီး အခြေအနေအမျိုးမျိုး၊ အခက်အခဲများကြောင့် ကုန်ပစ္စည်းများ',
      'ထိခိုက်ပျက်စီးပါက တန်ဆာခ (၃)ဆသာ ပေးလျော်ပါမည်။',
    ],
  },
  {
    num: '(၄)',
    lines: ['ပေးပို့သည့် ကုန်ပစ္စည်းကို ပြောဆိုပေးရပါမည်။'],
  },
  {
    num: '(၅)',
    lines: ['သက်ဆိုင်ရာ ဌာနမှ ဖွင့်ဖောက်စစ်ဆေးစဉ် ပျက်စီးဆုံးရှုံးခဲ့ပါက တာဝန်မယူပါ။'],
  },
];

const NAVY = '#164584';
const BRAND_BLUE = '#1E75BB';
const INK = '#0F172A';
const MUTED = '#475569';
const SOFT_BG = '#EBF3FA';
const BORDER = '#164584';
const ROW_LINE = '#CBD5E1';

const FONT_SANS = '"Plus Jakarta Sans", "Noto Serif Myanmar", system-ui, -apple-system, sans-serif';
const FONT_MY = '"Noto Serif Myanmar", "Plus Jakarta Sans", system-ui, sans-serif';

const SHORT_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function formatVoucherDate(iso?: string): string {
  const local = formatLocalDate(iso);
  if (!local) return '—';
  const [y, m, d] = local.split('-');
  const monthIdx = Number(m) - 1;
  if (!y || !d || monthIdx < 0 || monthIdx > 11) return local;
  return `${d.padStart(2, '0')} ${SHORT_MONTHS[monthIdx]} ${y}`;
}

function formatWeight(kg: number): string {
  const n = Number(kg || 0);
  if (!Number.isFinite(n)) return '0.00';
  return n.toFixed(2);
}

function loadImage(src: string): Promise<HTMLImageElement | null> {
  return new Promise((resolve) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => resolve(img);
    img.onerror = () => resolve(null);
    img.src = src;
  });
}

function wrapText(
  ctx: CanvasRenderingContext2D,
  text: string,
  maxWidth: number
): string[] {
  const clean = (text || '').trim();
  if (!clean) return ['—'];
  const words = clean.split(/\s+/);
  const lines: string[] = [];
  let current = '';

  const pushLongWord = (word: string) => {
    let chunk = '';
    for (const ch of Array.from(word)) {
      const test = chunk + ch;
      if (ctx.measureText(test).width > maxWidth && chunk) {
        lines.push(chunk);
        chunk = ch;
      } else {
        chunk = test;
      }
    }
    if (chunk) current = chunk;
  };

  for (const word of words) {
    const candidate = current ? `${current} ${word}` : word;
    if (ctx.measureText(candidate).width <= maxWidth) {
      current = candidate;
    } else {
      if (current) lines.push(current);
      if (ctx.measureText(word).width > maxWidth) {
        current = '';
        pushLongWord(word);
      } else {
        current = word;
      }
    }
  }
  if (current) lines.push(current);
  return lines.length > 0 ? lines : ['—'];
}

function drawDottedLine(
  ctx: CanvasRenderingContext2D,
  x1: number,
  y: number,
  x2: number
) {
  ctx.save();
  ctx.strokeStyle = '#64748B';
  ctx.lineWidth = 1.25;
  ctx.setLineDash([2, 3]);
  ctx.beginPath();
  ctx.moveTo(x1, y);
  ctx.lineTo(x2, y);
  ctx.stroke();
  ctx.restore();
}

function drawRoundedRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number
) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.lineTo(x + w - r, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + r);
  ctx.lineTo(x + w, y + h - r);
  ctx.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
  ctx.lineTo(x + r, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - r);
  ctx.lineTo(x, y + r);
  ctx.quadraticCurveTo(x, y, x + r, y);
  ctx.closePath();
}

/** "Shirts × 10" for each item line of a package. Item weights are left out: only the package weight counts. */
function contentLines(it: { contents?: { name: string; qty: number }[] }): string[] {
  return (it.contents || []).map((c) => `${c.name?.trim() || 'Item'} × ${c.qty}`);
}

export function buildVoucherShareText(
  parcel: ParcelWithDetails,
  staffSignName: string
): string {
  const customerName = parcel.customer?.name || 'Customer';
  const dateStr = formatVoucherDate(parcel.received_at);
  const items = parcel.items || [];
  const itemLines = items.map((it, idx) => {
    const desc = it.item_name?.trim() || it.name_on_parcel || `Package #${idx + 1}`;
    const recipientNote =
      it.item_name?.trim() &&
      it.name_on_parcel &&
      it.name_on_parcel.trim().toLowerCase() !== customerName.trim().toLowerCase()
        ? ` (${it.name_on_parcel.trim()})`
        : '';
    const lines = contentLines(it).map((l) => `   • ${l}`);
    return [`${idx + 1}. ${desc}${recipientNote} — ${it.qty} pcs (${formatWeight(it.weight_kg)} kg)`, ...lines].join('\n');
  });

  return [
    'SK Logistics & Trading Co.,Ltd',
    'THAI ⇄ MYANMAR CARGO',
    'PARCEL RECEIVED VOUCHER',
    `Inv No: ${parcel.parcel_code}`,
    `Date: ${dateStr}`,
    `Customer: ${customerName}`,
    '--------------------',
    ...itemLines,
    '--------------------',
    `Total: ${parcel.total_qty || 0} pcs | ${formatWeight(parcel.total_weight_kg || 0)} kg`,
    `Sign: ${staffSignName || '—'}`,
    'Yangon Ph: 09799810999 | Thai Ph: 0948160290, 0926391618',
  ].join('\n');
}

export async function generateParcelVoucherImage(
  parcel: ParcelWithDetails,
  fallbackStaffName?: string
): Promise<GeneratedVoucher> {
  if (typeof document !== 'undefined' && 'fonts' in document) {
    try {
      await document.fonts.ready;
    } catch {
      // Proceed with fallback fonts if font loading throws
    }
  }

  const staffSignName =
    parcel.created_by_name?.trim() || fallbackStaffName?.trim() || '—';
  const customerName = parcel.customer?.name?.trim() || 'Customer';
  const customerAddressOrPhone =
    [parcel.customer?.address?.trim(), parcel.customer?.phone?.trim()]
      .filter(Boolean)
      .join(' • ') || '—';
  const dateStr = formatVoucherDate(parcel.received_at);
  const items = parcel.items || [];

  // Exact A4 proportions (210mm x 297mm -> 840 x 1188 logical px @ 2x DPR = 1680 x 2376 px)
  const W = 840;
  const A4_H = 1188;
  const PAD = 38;
  const INNER_W = W - PAD * 2;
  const DPR = 2;

  // Table column widths: Sr | Description | Qty | Weight (Kg) — NO Rate, NO Amount
  const colSrW = 64;
  const colQtyW = 108;
  const colKgW = 126;
  const colDescW = INNER_W - colSrW - colQtyW - colKgW;

  // Pre-measure wrapped item rows
  const measureCanvas = document.createElement('canvas');
  const mctx = measureCanvas.getContext('2d');
  if (!mctx) {
    throw new Error('Could not initialize canvas for voucher rendering.');
  }

  interface MeasuredRow {
    sr: string;
    titleLines: string[];
    subLines: string[];
    qty: string;
    kg: string;
    height: number;
  }

  const measuredRows: MeasuredRow[] = items.map((it, idx) => {
    const mainDesc = it.item_name?.trim() || it.name_on_parcel?.trim() || `Package #${idx + 1}`;
    const showSubRecipient =
      Boolean(it.item_name?.trim()) &&
      Boolean(it.name_on_parcel?.trim()) &&
      it.name_on_parcel.trim().toLowerCase() !== customerName.toLowerCase();

    mctx.font = `700 17px ${FONT_SANS}`;
    const titleLines = wrapText(mctx, mainDesc, colDescW - 28);

    mctx.font = `500 13px ${FONT_SANS}`;
    const subLines = showSubRecipient
      ? wrapText(mctx, `Name on parcel: ${it.name_on_parcel.trim()}`, colDescW - 28)
      : [];
    // Items inside the package (small lines, same style as the name-on-parcel line)
    for (const line of contentLines(it)) subLines.push(...wrapText(mctx, `• ${line}`, colDescW - 28));

    const textBlockH = titleLines.length * 24 + (subLines.length > 0 ? subLines.length * 18 + 4 : 0);
    const height = Math.max(48, textBlockH + 22);

    return {
      sr: `${idx + 1}.`,
      titleLines,
      subLines,
      qty: String(it.qty || 1),
      kg: formatWeight(it.weight_kg || 0),
      height,
    };
  });

  // Fixed A4 vertical layout sections; table body fills remaining A4 space (and expands only if items exceed 1 page)
  const headerTop = 26;
  const headerH = 104;
  const dividerY = headerTop + headerH + 10;
  const titleY = dividerY + 32;
  const metaTop = titleY + 18;
  const metaH = 82;
  const tableTop = metaTop + metaH + 16;
  const tableHeaderH = 44;
  const totalBarH = 46;
  const footerGap = 22;
  const footerH = 176;
  const bottomGap = 24;
  const bottomBarH = 18;

  const fixedNonBodyH =
    tableTop + tableHeaderH + totalBarH + footerGap + footerH + bottomGap + bottomBarH;
  const minA4TableBodyH = A4_H - fixedNonBodyH;
  const rowsContentHeight = measuredRows.reduce((sum, r) => sum + r.height, 0);
  const tableBodyH = Math.max(minA4TableBodyH, rowsContentHeight + 24);

  const totalTop = tableTop + tableHeaderH + tableBodyH;
  const footerTop = totalTop + totalBarH + footerGap;
  const H = footerTop + footerH + bottomGap + bottomBarH;

  const canvas = document.createElement('canvas');
  canvas.width = W * DPR;
  canvas.height = H * DPR;
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    throw new Error('Could not initialize canvas 2D context.');
  }
  ctx.scale(DPR, DPR);

  // 1. Crisp white A4 background & subtle top tint
  ctx.fillStyle = '#FFFFFF';
  ctx.fillRect(0, 0, W, H);

  const headerGrad = ctx.createLinearGradient(0, 0, 0, dividerY);
  headerGrad.addColorStop(0, '#F1F6FC');
  headerGrad.addColorStop(1, '#FFFFFF');
  ctx.fillStyle = headerGrad;
  ctx.fillRect(0, 0, W, dividerY);

  // Subtle outer frame
  ctx.strokeStyle = '#CBD5E1';
  ctx.lineWidth = 2;
  ctx.strokeRect(1, 1, W - 2, H - 2);

  // 2. Top Header Bar — Equally balanced Logo (left) & Company Text (centered in remaining area)
  const logoImg = (await loadImage('/sk-voucher-logo.png')) || (await loadImage('/sk-logo.png'));

  const logoAreaW = 192;
  if (logoImg) {
    const maxLogoW = logoAreaW;
    const maxLogoH = headerH;
    const scale = Math.min(maxLogoW / logoImg.width, maxLogoH / logoImg.height);
    const drawW = logoImg.width * scale;
    const drawH = logoImg.height * scale;
    const logoX = PAD + (logoAreaW - drawW) / 2;
    const logoY = headerTop + (headerH - drawH) / 2;
    ctx.drawImage(logoImg, logoX, logoY, drawW, drawH);
  } else {
    ctx.fillStyle = NAVY;
    ctx.font = `800 34px ${FONT_SANS}`;
    ctx.textAlign = 'left';
    ctx.fillText('SK', PAD + 12, headerTop + 60);
  }

  // Equally spaced company title + phone numbers centered in the space to the right of the logo
  const textAreaStart = PAD + logoAreaW + 18;
  const textAreaEnd = W - PAD;
  const textCenterX = (textAreaStart + textAreaEnd) / 2;
  const headerCenterY = headerTop + headerH / 2;

  ctx.fillStyle = NAVY;
  ctx.font = `800 28px ${FONT_SANS}`;
  ctx.textAlign = 'center';
  ctx.fillText('SK Logistics & Trading Co.,Ltd', textCenterX, headerCenterY - 8);

  ctx.fillStyle = INK;
  ctx.font = `700 14.5px ${FONT_SANS}`;
  ctx.fillText(
    'Yangon Ph - 09799810999    |    Thai Ph - 0948160290 , 0926391618',
    textCenterX,
    headerCenterY + 22
  );

  // Thin divider under company header
  ctx.strokeStyle = '#BFDBFE';
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  ctx.moveTo(PAD, dividerY);
  ctx.lineTo(W - PAD, dividerY);
  ctx.stroke();

  // 3. Centered Voucher Title (compact refined font size)
  ctx.fillStyle = NAVY;
  ctx.font = `800 17.5px ${FONT_SANS}`;
  ctx.textAlign = 'center';
  ctx.fillText('PARCEL RECEIVED VOUCHER', W / 2, titleY);

  // 4. Metadata Grid (Customer Name without ID, Address / Ph | Inv No., Date)
  const leftLabelX = PAD;
  const leftValX = PAD + 140;
  const leftEndX = PAD + 462;
  const rightLabelX = PAD + 492;
  const rightValX = PAD + 566;
  const rightEndX = W - PAD;

  const row1Y = metaTop + 26;
  const row2Y = metaTop + 66;

  ctx.textAlign = 'left';
  ctx.fillStyle = INK;
  ctx.font = `700 14.5px ${FONT_SANS}`;
  ctx.fillText('Customer Name', leftLabelX, row1Y);
  ctx.fillText('Address / Ph', leftLabelX, row2Y);
  ctx.fillText('Inv No.', rightLabelX, row1Y);
  ctx.fillText('Date', rightLabelX, row2Y);

  drawDottedLine(ctx, leftValX - 6, row1Y + 5, leftEndX);
  drawDottedLine(ctx, leftValX - 6, row2Y + 5, leftEndX);
  drawDottedLine(ctx, rightValX - 6, row1Y + 5, rightEndX);
  drawDottedLine(ctx, rightValX - 6, row2Y + 5, rightEndX);

  // Customer Name value (no customer ID)
  ctx.fillStyle = NAVY;
  ctx.font = `700 16.5px ${FONT_SANS}`;
  const clippedCustomer = wrapText(ctx, customerName, leftEndX - leftValX)[0];
  ctx.fillText(clippedCustomer, leftValX, row1Y - 1);

  // Address / Phone value
  ctx.fillStyle = INK;
  ctx.font = `600 14px ${FONT_SANS}`;
  const clippedAddr = wrapText(ctx, customerAddressOrPhone, leftEndX - leftValX)[0];
  ctx.fillText(clippedAddr, leftValX, row2Y - 1);

  // Inv No. (Parcel ID — same font size as Customer Name)
  ctx.fillStyle = NAVY;
  ctx.font = `700 16.5px ${FONT_SANS}`;
  ctx.textAlign = 'center';
  ctx.fillText(parcel.parcel_code || '—', (rightValX + rightEndX) / 2, row1Y - 1);

  // Date value
  ctx.fillStyle = INK;
  ctx.font = `700 16.5px ${FONT_SANS}`;
  ctx.fillText(dateStr, (rightValX + rightEndX) / 2, row2Y - 1);

  // 5. Items Table Frame (Sr | Description | Qty | Weight (Kg))
  const col1X = PAD;
  const col2X = col1X + colSrW;
  const col3X = col2X + colDescW;
  const col4X = col3X + colQtyW;
  const colEndX = PAD + INNER_W;

  // Table header bar
  ctx.fillStyle = NAVY;
  ctx.fillRect(col1X, tableTop, INNER_W, tableHeaderH);

  ctx.fillStyle = '#FFFFFF';
  ctx.font = `700 15.5px ${FONT_SANS}`;
  ctx.textAlign = 'center';
  ctx.fillText('Sr', col1X + colSrW / 2, tableTop + 28);
  ctx.textAlign = 'left';
  ctx.fillText('Description (Items)', col2X + 14, tableTop + 28);
  ctx.textAlign = 'center';
  ctx.fillText('Qty', col3X + colQtyW / 2, tableTop + 28);
  ctx.fillText('Weight (Kg)', col4X + colKgW / 2, tableTop + 28);

  // Header vertical separators
  ctx.strokeStyle = 'rgba(255,255,255,0.45)';
  ctx.lineWidth = 1.25;
  for (const x of [col2X, col3X, col4X]) {
    ctx.beginPath();
    ctx.moveTo(x, tableTop);
    ctx.lineTo(x, tableTop + tableHeaderH);
    ctx.stroke();
  }

  // Table Body & Subtle Center SK Watermark
  const bodyTop = tableTop + tableHeaderH;
  ctx.fillStyle = '#FFFFFF';
  ctx.fillRect(col1X, bodyTop, INNER_W, tableBodyH);

  ctx.save();
  ctx.beginPath();
  ctx.rect(col1X, bodyTop, INNER_W, tableBodyH);
  ctx.clip();
  const wmCenterX = col1X + INNER_W / 2;
  const wmCenterY = bodyTop + tableBodyH / 2;
  if (logoImg) {
    ctx.globalAlpha = 0.09;
    const wmW = 360;
    const wmH = (logoImg.height / logoImg.width) * wmW;
    ctx.drawImage(logoImg, wmCenterX - wmW / 2, wmCenterY - wmH / 2, wmW, wmH);
  }
  ctx.restore();

  // Render Item Rows
  let curY = bodyTop;
  for (let i = 0; i < measuredRows.length; i++) {
    const row = measuredRows[i];

    if (i % 2 === 1) {
      ctx.fillStyle = 'rgba(235, 243, 250, 0.35)';
      ctx.fillRect(col1X, curY, INNER_W, row.height);
    }

    // Sr
    ctx.fillStyle = MUTED;
    ctx.font = `700 15.5px ${FONT_SANS}`;
    ctx.textAlign = 'center';
    ctx.fillText(row.sr, col1X + colSrW / 2, curY + 30);

    // Description
    ctx.fillStyle = INK;
    ctx.font = `700 16.5px ${FONT_SANS}`;
    ctx.textAlign = 'left';
    let textY = curY + 30;
    for (const line of row.titleLines) {
      ctx.fillText(line, col2X + 14, textY);
      textY += 24;
    }
    if (row.subLines.length > 0) {
      ctx.fillStyle = MUTED;
      ctx.font = `500 13px ${FONT_SANS}`;
      textY += 2;
      for (const sline of row.subLines) {
        ctx.fillText(sline, col2X + 14, textY);
        textY += 18;
      }
    }

    // Qty
    ctx.fillStyle = NAVY;
    ctx.font = `800 16.5px ${FONT_SANS}`;
    ctx.textAlign = 'center';
    ctx.fillText(row.qty, col3X + colQtyW / 2, curY + 30);

    // Kg
    ctx.fillStyle = INK;
    ctx.font = `700 16.5px ${FONT_SANS}`;
    ctx.textAlign = 'center';
    ctx.fillText(row.kg, col4X + colKgW / 2, curY + 30);

    curY += row.height;

    ctx.strokeStyle = ROW_LINE;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(col1X, curY);
    ctx.lineTo(colEndX, curY);
    ctx.stroke();
  }

  // Table Outer & Vertical Borders
  ctx.strokeStyle = BORDER;
  ctx.lineWidth = 1.8;
  ctx.strokeRect(col1X, tableTop, INNER_W, tableHeaderH + tableBodyH + totalBarH);

  ctx.lineWidth = 1.4;
  for (const x of [col2X, col3X, col4X]) {
    ctx.beginPath();
    ctx.moveTo(x, bodyTop);
    ctx.lineTo(x, totalTop + totalBarH);
    ctx.stroke();
  }

  // 6. Total Row (Total Qty & Total Weight ONLY)
  ctx.fillStyle = SOFT_BG;
  ctx.fillRect(col1X + 1, totalTop, INNER_W - 2, totalBarH - 1);

  ctx.strokeStyle = BORDER;
  ctx.lineWidth = 1.6;
  ctx.beginPath();
  ctx.moveTo(col1X, totalTop);
  ctx.lineTo(colEndX, totalTop);
  ctx.stroke();

  ctx.lineWidth = 1.4;
  for (const x of [col3X, col4X]) {
    ctx.beginPath();
    ctx.moveTo(x, totalTop);
    ctx.lineTo(x, totalTop + totalBarH);
    ctx.stroke();
  }

  ctx.fillStyle = NAVY;
  ctx.font = `800 15.5px ${FONT_SANS}`;
  ctx.textAlign = 'right';
  ctx.fillText('TOTAL', col3X - 16, totalTop + 29);

  ctx.textAlign = 'center';
  ctx.font = `800 16.5px ${FONT_SANS}`;
  ctx.fillText(`${parcel.total_qty || 0} pcs`, col3X + colQtyW / 2, totalTop + 29);
  ctx.fillText(`${formatWeight(parcel.total_weight_kg || 0)} kg`, col4X + colKgW / 2, totalTop + 29);

  // 7. Footer: Terms Box (Left, pixel-aligned indentation) + Received By / Sign (Right, single name)
  const termsW = 524;
  drawRoundedRect(ctx, PAD, footerTop, termsW, footerH, 12);
  ctx.fillStyle = SOFT_BG;
  ctx.fill();
  ctx.strokeStyle = '#BFDBFE';
  ctx.lineWidth = 1.25;
  ctx.stroke();

  ctx.fillStyle = '#1E293B';
  ctx.font = `600 11.8px ${FONT_MY}`;
  ctx.textAlign = 'left';

  const termsPadX = PAD + 14;
  const noteLabel = 'မှတ်ချက်';
  const noteLabelW = ctx.measureText(`${noteLabel} `).width;
  const numX = termsPadX + noteLabelW;
  const numColW = Math.max(
    ctx.measureText('(၁) ').width,
    ctx.measureText('(၂) ').width,
    ctx.measureText('(၃) ').width,
    ctx.measureText('(၄) ').width,
    ctx.measureText('(၅) ').width
  );
  const bodyX = numX + numColW;

  let termY = footerTop + 28;
  const termLineStep = 24.5;

  // Draw "မှတ်ချက်" aligned with rule (၁)
  ctx.fillText(noteLabel, termsPadX, termY);

  for (const rule of VOUCHER_RULES_MY) {
    ctx.fillText(rule.num, numX, termY);
    for (let li = 0; li < rule.lines.length; li++) {
      ctx.fillText(rule.lines[li], bodyX, termY);
      termY += termLineStep;
    }
  }

  // Right Side: Signature Box ("Received by" + "Sign: <Name>" — single name, no role label)
  const signBoxX = PAD + termsW + 18;
  const signBoxW = INNER_W - termsW - 18;
  drawRoundedRect(ctx, signBoxX, footerTop, signBoxW, footerH, 12);
  ctx.fillStyle = '#F8FAFC';
  ctx.fill();
  ctx.strokeStyle = '#CBD5E1';
  ctx.lineWidth = 1.25;
  ctx.stroke();

  ctx.fillStyle = NAVY;
  ctx.font = `700 14.5px ${FONT_SANS}`;
  ctx.textAlign = 'center';
  ctx.fillText('Received by', signBoxX + signBoxW / 2, footerTop + 56);

  // Single-row "Sign: <Name>" over dotted line
  const signLineY = footerTop + 118;
  const signLabelX = signBoxX + 16;
  ctx.fillStyle = INK;
  ctx.font = `700 14.5px ${FONT_SANS}`;
  ctx.textAlign = 'left';
  ctx.fillText('Sign:', signLabelX, signLineY);

  const lineStartX = signLabelX + ctx.measureText('Sign: ').width + 4;
  const lineEndX = signBoxX + signBoxW - 16;
  drawDottedLine(ctx, lineStartX, signLineY + 5, lineEndX);

  ctx.fillStyle = BRAND_BLUE;
  ctx.font = `700 15.5px ${FONT_SANS}`;
  ctx.textAlign = 'center';
  const signNameFit = wrapText(ctx, staffSignName, lineEndX - lineStartX - 4)[0];
  ctx.fillText(signNameFit, (lineStartX + lineEndX) / 2, signLineY - 1);

  // 8. Bottom Royal Blue Accent Strip
  ctx.fillStyle = NAVY;
  ctx.fillRect(0, H - bottomBarH, W, bottomBarH);

  // Export PNG Blob
  const blob: Blob = await new Promise((resolve, reject) => {
    canvas.toBlob(
      (b) => {
        if (b) resolve(b);
        else reject(new Error('Failed to generate voucher PNG image.'));
      },
      'image/png',
      1.0
    );
  });

  const safeCode = (parcel.parcel_code || 'voucher').replace(/[^a-zA-Z0-9_-]/g, '-');
  const fileName = `SK-Voucher-${safeCode}.png`;
  const file = new File([blob], fileName, { type: 'image/png' });
  const objectUrl = URL.createObjectURL(blob);
  const shareText = buildVoucherShareText(parcel, staffSignName);

  return {
    blob,
    file,
    objectUrl,
    fileName,
    shareText,
    staffSignName,
  };
}
