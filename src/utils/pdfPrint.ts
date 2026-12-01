import type {
  BusinessCardRecord,
  BusinessProfile,
  CustomerRecord,
  PaymentRecord,
  SaleRecord,
  StorefrontOrderRecord,
} from '../../shared/types.ts';

export interface PrintResult {
  ok: boolean;
  error?: string;
}

/**
 * Clones a target printable section for `#vv-print-portal`, stripping `.no-print`
 * controls and duplicate IDs while preserving rendered canvas bitmaps.
 */
export function createPrintPortalClone(target: HTMLElement): HTMLElement {
  const clone = target.cloneNode(true) as HTMLElement;
  const sourceId = target.getAttribute('id') || '';
  if (sourceId) {
    clone.setAttribute('data-vv-print-source-id', sourceId);
    clone.removeAttribute('id');
  }
  clone.classList.add('vv-print-portal-content');

  if (typeof clone.querySelectorAll === 'function') {
    clone.querySelectorAll('.no-print').forEach((node) => {
      node.remove();
    });

    const sourceCanvases = typeof target.querySelectorAll === 'function' ? target.querySelectorAll('canvas') : [];
    const clonedCanvases = clone.querySelectorAll('canvas');
    sourceCanvases.forEach((srcCanvas, idx) => {
      const dstCanvas = clonedCanvases[idx] as HTMLCanvasElement | undefined;
      if (!dstCanvas || typeof dstCanvas.getContext !== 'function') return;
      try {
        dstCanvas.width = (srcCanvas as HTMLCanvasElement).width;
        dstCanvas.height = (srcCanvas as HTMLCanvasElement).height;
        const ctx = dstCanvas.getContext('2d');
        if (ctx) {
          ctx.drawImage(srcCanvas as HTMLCanvasElement, 0, 0);
        }
      } catch {
        // Ignore tainted canvas copy errors during clone
      }
    });
  }

  return clone;
}

/**
 * Print ONLY the target DOM element via an isolated `#vv-print-portal` mounted directly
 * on `document.body`. Never falls back to printing the full dashboard shell on missing targets.
 */
export function printTargetOnly(elementId: string): PrintResult {
  if (typeof document === 'undefined' || typeof window === 'undefined') {
    return { ok: false, error: 'Printing is unavailable in this environment.' };
  }
  if (typeof window.print !== 'function') {
    return { ok: false, error: 'Your browser does not support direct printing. Please use Save PDF instead.' };
  }

  const target = document.getElementById(elementId);
  if (!target) {
    return {
      ok: false,
      error: 'Unable to find the document to print. Please select a record or refresh the page.',
    };
  }

  const textContent = (target.textContent || '').trim();
  const hasMedia =
    typeof target.querySelectorAll === 'function' &&
    target.querySelectorAll('img, canvas, svg').length > 0;
  if (!textContent && !hasMedia) {
    return { ok: false, error: 'There is no data to print right now.' };
  }

  const existingPortal = document.getElementById('vv-print-portal');
  if (existingPortal) {
    existingPortal.remove();
  }

  const portal = document.createElement('div');
  portal.id = 'vv-print-portal';
  portal.appendChild(createPrintPortalClone(target));

  document.body.appendChild(portal);
  document.body.classList.add('vv-printing-target');

  let cleaned = false;
  let printMediaQuery: MediaQueryList | null = null;
  let onMediaChange: ((event: MediaQueryListEvent) => void) | null = null;

  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    document.body.classList.remove('vv-printing-target');
    if (portal.parentNode) {
      portal.parentNode.removeChild(portal);
    }
    window.removeEventListener('afterprint', cleanup);
    if (printMediaQuery && onMediaChange && typeof printMediaQuery.removeEventListener === 'function') {
      printMediaQuery.removeEventListener('change', onMediaChange);
    }
  };

  window.addEventListener('afterprint', cleanup);
  if (typeof window.matchMedia === 'function') {
    try {
      printMediaQuery = window.matchMedia('print');
      if (printMediaQuery && typeof printMediaQuery.addEventListener === 'function') {
        onMediaChange = (event: MediaQueryListEvent) => {
          if (!event.matches) cleanup();
        };
        printMediaQuery.addEventListener('change', onMediaChange);
      }
    } catch {
      // Ignore matchMedia listener errors in restricted WebViews
    }
  }

  try {
    window.print();
    return { ok: true };
  } catch (err) {
    cleanup();
    return {
      ok: false,
      error: err instanceof Error ? err.message : 'Unable to open the print dialog. Please try Save PDF instead.',
    };
  }
}

function formatInr(amount: number): string {
  return `₹${Number(amount || 0).toLocaleString('en-IN', {
    minimumFractionDigits: 0,
    maximumFractionDigits: 2,
  })}`;
}

function wrapCanvasText(
  ctx: CanvasRenderingContext2D,
  text: string,
  maxWidth: number
): string[] {
  const words = String(text || '').split(/\s+/).filter(Boolean);
  if (words.length === 0) return [];
  const lines: string[] = [];
  let current = words[0];
  for (let i = 1; i < words.length; i++) {
    const candidate = `${current} ${words[i]}`;
    if (ctx.measureText(candidate).width <= maxWidth) {
      current = candidate;
    } else {
      lines.push(current);
      current = words[i];
    }
  }
  lines.push(current);
  return lines;
}

/**
 * Pure TypeScript multi-page PDF-1.4 generator embedding high-DPI JPEG canvases.
 * Preserves Unicode Devanagari/Gujarati/Kannada/Tamil/Telugu & Rupee symbols reliably across desktop & mobile.
 */
function canvasesToPdfBlob(
  canvases: HTMLCanvasElement[],
  pageWidthPt = 595,
  pageHeightPt = 842
): Blob {
  const encoder = new TextEncoder();
  const chunks: Uint8Array[] = [];
  const offsets: number[] = [];
  let byteLength = 0;

  const pushStr = (s: string) => {
    const b = encoder.encode(s);
    chunks.push(b);
    byteLength += b.length;
  };

  const pushBytes = (b: Uint8Array) => {
    chunks.push(b);
    byteLength += b.length;
  };

  pushStr('%PDF-1.4\n%\xE2\xE3\xCF\xD3\n');

  // Object 1: Catalog, Object 2: Pages
  // Each page uses 3 objects: Page (3 + i*3), Image XObject (4 + i*3), Content stream (5 + i*3)
  const pageObjIds: number[] = [];
  for (let i = 0; i < canvases.length; i++) {
    pageObjIds.push(3 + i * 3);
  }

  offsets.push(byteLength);
  pushStr('1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n');

  offsets.push(byteLength);
  pushStr(
    `2 0 obj\n<< /Type /Pages /Kids [${pageObjIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${canvases.length} >>\nendobj\n`
  );

  for (let i = 0; i < canvases.length; i++) {
    const canvas = canvases[i];
    const pageId = 3 + i * 3;
    const imgId = 4 + i * 3;
    const contentId = 5 + i * 3;

    const dataUrl = canvas.toDataURL('image/jpeg', 0.9);
    const base64 = dataUrl.split(',')[1] || '';
    const binaryStr = atob(base64);
    const imgBytes = new Uint8Array(binaryStr.length);
    for (let j = 0; j < binaryStr.length; j++) {
      imgBytes[j] = binaryStr.charCodeAt(j);
    }

    offsets.push(byteLength);
    pushStr(
      `${pageId} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${pageWidthPt} ${pageHeightPt}] /Resources << /XObject << /Im0 ${imgId} 0 R >> >> /Contents ${contentId} 0 R >>\nendobj\n`
    );

    offsets.push(byteLength);
    pushStr(
      `${imgId} 0 obj\n<< /Type /XObject /Subtype /Image /Width ${canvas.width} /Height ${canvas.height} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${imgBytes.length} >>\nstream\n`
    );
    pushBytes(imgBytes);
    pushStr('\nendstream\nendobj\n');

    const contentStream = `q\n${pageWidthPt} 0 0 ${pageHeightPt} 0 0 cm\n/Im0 Do\nQ\n`;
    offsets.push(byteLength);
    pushStr(
      `${contentId} 0 obj\n<< /Length ${contentStream.length} >>\nstream\n${contentStream}endstream\nendobj\n`
    );
  }

  const xrefOffset = byteLength;
  pushStr(`xref\n0 ${offsets.length + 1}\n0000000000 65535 f \n`);
  for (const off of offsets) {
    pushStr(`${String(off).padStart(10, '0')} 00000 n \n`);
  }
  pushStr(`trailer\n<< /Size ${offsets.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF`);

  const combined = new Uint8Array(byteLength);
  let pos = 0;
  for (const c of chunks) {
    combined.set(c, pos);
    pos += c.length;
  }
  return new Blob([combined], { type: 'application/pdf' });
}

function canvasToPdfBlob(canvas: HTMLCanvasElement, pageWidthPt = 595, pageHeightPt = 842): Blob {
  return canvasesToPdfBlob([canvas], pageWidthPt, pageHeightPt);
}

function triggerPdfDownload(blob: Blob, filename: string): void {
  const safeName = filename.replace(/[^a-zA-Z0-9._-]/g, '_');
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = safeName.endsWith('.pdf') ? safeName : `${safeName}.pdf`;
  link.style.display = 'none';
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  window.setTimeout(() => URL.revokeObjectURL(url), 15000);
}

export function getInvoicePaymentStatus(sale: SaleRecord): {
  label: 'Paid' | 'Partial' | 'Unpaid (Udhaar)' | 'Cancelled';
  paidAmount: number;
  outstandingAmount: number;
} {
  if (sale.status === 'cancelled') {
    return { label: 'Cancelled', paidAmount: 0, outstandingAmount: 0 };
  }
  const net = Math.max(0, Number(sale.netAmount) || 0);
  const paid = Math.min(net, Math.max(0, Number(sale.paidAmount) || 0));
  const outstanding = Math.max(0, Math.round((net - paid) * 100) / 100);
  if (outstanding <= 0.01) {
    return { label: 'Paid', paidAmount: paid, outstandingAmount: 0 };
  }
  if (paid > 0.01) {
    return { label: 'Partial', paidAmount: paid, outstandingAmount: outstanding };
  }
  return { label: 'Unpaid (Udhaar)', paidAmount: 0, outstandingAmount: outstanding };
}

export function downloadInvoicePdf(business: BusinessProfile, sale: SaleRecord): void {
  const width = 1240;
  const height = 1754; // A4 @ 150 DPI
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;

  const fontStack = '"DM Sans", "Noto Sans Devanagari", "Noto Sans Gujarati", "Noto Sans Kannada", "Noto Sans Telugu", "Noto Sans Tamil", sans-serif';
  const monoFont = '"JetBrains Mono", monospace';

  ctx.fillStyle = '#FFFFFF';
  ctx.fillRect(0, 0, width, height);

  // Top accent bar
  ctx.fillStyle = '#EA580C';
  ctx.fillRect(0, 0, width, 16);

  let y = 78;
  const left = 72;
  const right = width - 72;

  ctx.fillStyle = '#291D14';
  ctx.font = `700 36px ${fontStack}`;
  ctx.fillText(business.name, left, y);

  ctx.textAlign = 'right';
  ctx.fillStyle = '#C2410C';
  ctx.font = `700 20px ${fontStack}`;
  ctx.fillText('TAX / RETAIL INVOICE', right, y - 6);

  ctx.textAlign = 'left';
  y += 32;
  ctx.fillStyle = '#5C4328';
  ctx.font = `400 20px ${fontStack}`;
  ctx.fillText(business.address || business.location || '', left, y);

  ctx.textAlign = 'right';
  ctx.fillStyle = '#291D14';
  ctx.font = `700 26px ${monoFont}`;
  ctx.fillText(sale.invoiceNumber, right, y);

  ctx.textAlign = 'left';
  y += 28;
  ctx.fillStyle = '#5C4328';
  ctx.font = `400 18px ${fontStack}`;
  if (business.phone) ctx.fillText(`Phone: ${business.phone}`, left, y);

  ctx.textAlign = 'right';
  ctx.fillText(`Date: ${sale.saleDate}`, right, y);
  ctx.textAlign = 'left';

  if (business.gstRegistered && business.gstin) {
    y += 26;
    ctx.fillStyle = '#291D14';
    ctx.font = `600 18px ${monoFont}`;
    ctx.fillText(`GSTIN: ${business.gstin}`, left, y);
  }

  y += 26;
  ctx.strokeStyle = '#E5E7EB';
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(left, y);
  ctx.lineTo(right, y);
  ctx.stroke();

  y += 34;
  const payInfo = getInvoicePaymentStatus(sale);

  // Customer + Payment Summary Box
  ctx.fillStyle = '#FFFBEB';
  ctx.fillRect(left, y, right - left, 94);
  ctx.strokeStyle = '#FCD34D';
  ctx.strokeRect(left, y, right - left, 94);

  ctx.fillStyle = '#6B7280';
  ctx.font = `500 17px ${fontStack}`;
  ctx.fillText('Billed To:', left + 20, y + 32);
  ctx.fillStyle = '#111827';
  ctx.font = `700 21px ${fontStack}`;
  ctx.fillText(sale.customerName || 'Walk-in Customer', left + 20, y + 64);

  ctx.textAlign = 'right';
  ctx.fillStyle = '#6B7280';
  ctx.font = `500 17px ${fontStack}`;
  ctx.fillText(`Mode: ${sale.paymentMode}  ·  Status: ${payInfo.label}`, right - 20, y + 34);
  ctx.fillStyle = '#C2410C';
  ctx.font = `700 20px ${fontStack}`;
  ctx.fillText(`Paid: ${formatInr(payInfo.paidAmount)}   |   Due: ${formatInr(payInfo.outstandingAmount)}`, right - 20, y + 66);
  ctx.textAlign = 'left';

  y += 130;

  // Table header
  ctx.fillStyle = '#F3F4F6';
  ctx.fillRect(left, y, right - left, 44);
  ctx.fillStyle = '#374151';
  ctx.font = `700 18px ${fontStack}`;
  ctx.fillText('Item Description', left + 14, y + 29);
  ctx.textAlign = 'right';
  ctx.fillText('Qty', right - 340, y + 29);
  ctx.fillText('Rate', right - 180, y + 29);
  ctx.fillText('Line Total', right - 14, y + 29);
  ctx.textAlign = 'left';

  y += 58;
  for (const item of sale.items.slice(0, 22)) {
    ctx.fillStyle = '#111827';
    ctx.font = `600 19px ${fontStack}`;
    ctx.fillText(item.productName.slice(0, 44), left + 14, y);
    ctx.textAlign = 'right';
    ctx.font = `400 18px ${monoFont}`;
    ctx.fillText(`${item.quantity} ${item.unit}`, right - 340, y);
    ctx.fillText(formatInr(item.unitPrice), right - 180, y);
    ctx.font = `700 18px ${monoFont}`;
    ctx.fillText(formatInr(item.lineTotal), right - 14, y);
    ctx.textAlign = 'left';

    y += 14;
    ctx.strokeStyle = '#F3F4F6';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(left, y);
    ctx.lineTo(right, y);
    ctx.stroke();
    y += 30;
  }

  y += 24;
  const summaryLeft = right - 420;
  const drawSummaryRow = (label: string, val: string, bold = false, color = '#111827') => {
    ctx.fillStyle = bold ? color : '#4B5563';
    ctx.font = `${bold ? '700 22px' : '500 18px'} ${fontStack}`;
    ctx.textAlign = 'left';
    ctx.fillText(label, summaryLeft, y);
    ctx.textAlign = 'right';
    ctx.fillStyle = color;
    ctx.font = `${bold ? '700 22px' : '600 18px'} ${monoFont}`;
    ctx.fillText(val, right - 14, y);
    ctx.textAlign = 'left';
    y += 34;
  };

  drawSummaryRow('Gross Subtotal', formatInr(sale.grossAmount));
  if (sale.discountAmount > 0) drawSummaryRow('Discount', `-${formatInr(sale.discountAmount)}`);
  if (sale.taxAmount > 0) drawSummaryRow('Tax / GST', `+${formatInr(sale.taxAmount)}`);

  ctx.strokeStyle = '#D1D5DB';
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(summaryLeft, y - 16);
  ctx.lineTo(right, y - 16);
  ctx.stroke();
  y += 10;

  drawSummaryRow('Net Total', formatInr(sale.netAmount), true, '#111827');
  drawSummaryRow('Paid Amount', formatInr(payInfo.paidAmount), false, '#065F46');
  drawSummaryRow('Outstanding Balance', formatInr(payInfo.outstandingAmount), true, payInfo.outstandingAmount > 0 ? '#C2410C' : '#065F46');

  if (sale.notes) {
    y += 24;
    ctx.fillStyle = '#6B7280';
    ctx.font = `400 17px ${fontStack}`;
    for (const line of wrapCanvasText(ctx, `Notes: ${sale.notes}`, right - left).slice(0, 3)) {
      ctx.fillText(line, left, y);
      y += 24;
    }
  }

  ctx.fillStyle = '#9CA3AF';
  ctx.font = `400 15px ${fontStack}`;
  ctx.textAlign = 'center';
  ctx.fillText(`Generated by VyapaarVoice · ${business.name}`, width / 2, height - 42);

  triggerPdfDownload(canvasToPdfBlob(canvas), `Invoice_${sale.invoiceNumber}.pdf`);
}

export interface ReceiptBalanceSummary {
  receiptNumber: string;
  relatedInvoiceNumber?: string;
  previousBalance?: number;
  remainingBalance?: number;
}

export function downloadReceiptPdf(
  business: BusinessProfile,
  payment: PaymentRecord,
  summary: ReceiptBalanceSummary
): void {
  const width = 1240;
  const height = 1754;
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;

  const fontStack = '"DM Sans", "Noto Sans Devanagari", "Noto Sans Gujarati", "Noto Sans Kannada", "Noto Sans Telugu", "Noto Sans Tamil", sans-serif';
  const monoFont = '"JetBrains Mono", monospace';

  ctx.fillStyle = '#FFFFFF';
  ctx.fillRect(0, 0, width, height);
  ctx.fillStyle = '#EA580C';
  ctx.fillRect(0, 0, width, 16);

  const left = 96;
  const right = width - 96;
  let y = 92;

  ctx.fillStyle = '#C2410C';
  ctx.font = `700 20px ${fontStack}`;
  ctx.fillText('OFFICIAL PAYMENT RECEIPT', left, y);

  ctx.textAlign = 'right';
  ctx.fillStyle = '#111827';
  ctx.font = `700 24px ${monoFont}`;
  ctx.fillText(summary.receiptNumber, right, y);
  ctx.textAlign = 'left';

  y += 46;
  ctx.fillStyle = '#291D14';
  ctx.font = `700 36px ${fontStack}`;
  ctx.fillText(business.name, left, y);

  y += 32;
  ctx.fillStyle = '#5C4328';
  ctx.font = `400 19px ${fontStack}`;
  ctx.fillText(
    [business.address || business.location, business.phone ? `Ph: ${business.phone}` : '']
      .filter(Boolean)
      .join('  ·  '),
    left,
    y
  );

  y += 40;
  ctx.fillStyle = '#FFFBEB';
  ctx.fillRect(left, y, right - left, 540);
  ctx.strokeStyle = '#F59E0B';
  ctx.lineWidth = 2;
  ctx.strokeRect(left, y, right - left, 540);

  let rowY = y + 54;
  const addRow = (label: string, value: string, bold = false, color = '#111827') => {
    ctx.fillStyle = '#6B7280';
    ctx.font = `500 20px ${fontStack}`;
    ctx.fillText(label, left + 36, rowY);
    ctx.textAlign = 'right';
    ctx.fillStyle = color;
    ctx.font = `${bold ? '700 24px' : '600 20px'} ${fontStack}`;
    ctx.fillText(value, right - 36, rowY);
    ctx.textAlign = 'left';
    rowY += 54;
  };

  addRow('Date & Time', `${payment.paymentDate} · ${new Date(payment.createdAt).toLocaleTimeString('en-IN')}`);
  addRow('Customer / Party', payment.customerName || 'Counter Settlement');
  addRow('Payment Mode', payment.paymentMode, false, '#C2410C');
  addRow('Transaction Status', payment.paymentDirection === 'outgoing_refund' ? 'Outgoing Refund' : 'Payment Received');
  if (summary.relatedInvoiceNumber) addRow('Related Invoice #', summary.relatedInvoiceNumber);
  if (payment.referenceNumber) addRow('Reference / UTR #', payment.referenceNumber);
  if (summary.previousBalance !== undefined) {
    addRow('Previous Outstanding Balance', formatInr(summary.previousBalance));
  }
  addRow('Amount Received', formatInr(payment.amount), true, '#065F46');
  if (summary.remainingBalance !== undefined) {
    addRow(
      'Remaining Outstanding Balance',
      formatInr(summary.remainingBalance),
      true,
      summary.remainingBalance > 0 ? '#C2410C' : '#065F46'
    );
  }

  y += 580;
  if (payment.note) {
    ctx.fillStyle = '#4B5563';
    ctx.font = `500 19px ${fontStack}`;
    ctx.fillText(`Note: ${payment.note}`, left, y);
  }

  ctx.fillStyle = '#9CA3AF';
  ctx.font = `400 15px ${fontStack}`;
  ctx.textAlign = 'center';
  ctx.fillText(`Verified Receipt · VyapaarVoice · ${business.name}`, width / 2, height - 48);

  triggerPdfDownload(canvasToPdfBlob(canvas), `Receipt_${summary.receiptNumber}.pdf`);
}

async function loadImageForCanvas(src?: string): Promise<HTMLImageElement | null> {
  if (!src) return null;
  return new Promise((resolve) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    const timer = window.setTimeout(() => resolve(null), 3500);
    img.onload = () => {
      window.clearTimeout(timer);
      resolve(img);
    };
    img.onerror = () => {
      window.clearTimeout(timer);
      resolve(null);
    };
    img.src = src;
  });
}

async function renderBusinessCardCanvas(
  business: BusinessProfile,
  card: BusinessCardRecord,
  qrDataUrl: string
): Promise<HTMLCanvasElement | null> {
  const width = 1240;
  const height = 780;
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;

  const fontStack =
    '"DM Sans", "Plus Jakarta Sans", "Noto Sans Devanagari", "Noto Sans Gujarati", "Noto Sans Kannada", "Noto Sans Telugu", "Noto Sans Tamil", sans-serif';

  const grad = ctx.createLinearGradient(0, 0, width, height);
  if (card.templateId === 'charcoal-amber') {
    grad.addColorStop(0, '#9A3412');
    grad.addColorStop(0.5, '#C2410C');
    grad.addColorStop(1, '#D97706');
  } else if (card.templateId === 'saffron-classic') {
    grad.addColorStop(0, '#F97316');
    grad.addColorStop(0.5, '#FBBF24');
    grad.addColorStop(1, '#FDE047');
  } else {
    grad.addColorStop(0, '#FDE7B2');
    grad.addColorStop(0.5, '#FDD399');
    grad.addColorStop(1, '#FBB876');
  }
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, width, height);

  const isDarkBg = card.templateId === 'charcoal-amber';
  const textColor = isDarkBg ? '#FFFDF5' : '#291D14';
  const subColor = isDarkBg ? '#FEF3C7' : '#5C4328';

  const left = 72;
  const logoUrl = card.logoUrl || business.logoUrl || '';
  const logoImg = await loadImageForCanvas(logoUrl);

  let titleStartX = left;
  if (logoImg) {
    ctx.save();
    ctx.beginPath();
    ctx.roundRect(left, 64, 96, 96, 20);
    ctx.clip();
    ctx.drawImage(logoImg, left, 64, 96, 96);
    ctx.restore();
    ctx.strokeStyle = isDarkBg ? 'rgba(255,253,245,0.45)' : 'rgba(154,52,18,0.25)';
    ctx.lineWidth = 3;
    ctx.beginPath();
    ctx.roundRect(left, 64, 96, 96, 20);
    ctx.stroke();
    titleStartX = left + 120;
  }

  let y = 92;
  ctx.fillStyle = subColor;
  ctx.font = `700 18px ${fontStack}`;
  ctx.fillText(business.businessType.toUpperCase(), titleStartX, y);

  y += 52;
  ctx.fillStyle = textColor;
  ctx.font = `700 44px ${fontStack}`;
  const titleMaxWidth = logoImg ? 640 : 740;
  for (const line of wrapCanvasText(ctx, business.name, titleMaxWidth).slice(0, 2)) {
    ctx.fillText(line, titleStartX, y);
    y += 52;
  }

  y = Math.max(y + 10, logoImg ? 196 : y + 8);
  const ownerDisplay = card.shopkeeperName || business.ownerName;
  if (ownerDisplay) {
    ctx.fillStyle = subColor;
    ctx.font = `600 20px ${fontStack}`;
    ctx.fillText(`Shopkeeper: ${ownerDisplay}`, left, y);
    y += 34;
  }

  if (card.tagline) {
    ctx.fillStyle = subColor;
    ctx.font = `600 25px ${fontStack}`;
    for (const line of wrapCanvasText(ctx, card.tagline, 740).slice(0, 2)) {
      ctx.fillText(line, left, y);
      y += 32;
    }
  }

  if (card.description) {
    y += 10;
    ctx.fillStyle = textColor;
    ctx.font = `400 19px ${fontStack}`;
    for (const line of wrapCanvasText(ctx, card.description, 740).slice(0, 3)) {
      ctx.fillText(line, left, y);
      y += 27;
    }
  }

  const contactLines: string[] = [
    `Hours: ${card.openingHours || '8:00 AM - 9:30 PM'}`,
    `Call: ${card.contactNumber || business.phone || 'Contact on visit'}${
      card.whatsappNumber || business.whatsappNumber
        ? `  ·  WhatsApp: ${card.whatsappNumber || business.whatsappNumber}`
        : ''
    }`,
    `Address: ${card.address || business.address || business.location}`,
  ];
  y = height - 48 - (contactLines.length - 1) * 34;
  ctx.fillStyle = subColor;
  ctx.font = `600 19px ${fontStack}`;
  for (const line of contactLines) {
    ctx.fillText(line.slice(0, 74), left, y);
    y += 34;
  }

  if (qrDataUrl) {
    const qrImg = await loadImageForCanvas(qrDataUrl);
    if (qrImg) {
      ctx.fillStyle = '#FFFDF5';
      ctx.beginPath();
      ctx.roundRect(width - 352, height - 372, 280, 316, 22);
      ctx.fill();
      ctx.drawImage(qrImg, width - 332, height - 352, 240, 240);
      ctx.fillStyle = '#4A321F';
      ctx.font = `700 17px ${fontStack}`;
      ctx.textAlign = 'center';
      ctx.fillText('Scan for Mini Store', width - 212, height - 80);
      ctx.textAlign = 'left';
    }
  }

  return canvas;
}

export async function downloadBusinessCardPng(
  business: BusinessProfile,
  card: BusinessCardRecord,
  qrDataUrl: string
): Promise<void> {
  const canvas = await renderBusinessCardCanvas(business, card, qrDataUrl);
  if (!canvas) return;
  const safeSlug = (card.publicSlug || business.slug || 'store').replace(/[^a-zA-Z0-9._-]/g, '_');
  const url = canvas.toDataURL('image/png');
  const link = document.createElement('a');
  link.href = url;
  link.download = `BusinessCard_${safeSlug}.png`;
  link.style.display = 'none';
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
}

export async function downloadBusinessCardPdf(
  business: BusinessProfile,
  card: BusinessCardRecord,
  qrDataUrl: string
): Promise<void> {
  const canvas = await renderBusinessCardCanvas(business, card, qrDataUrl);
  if (!canvas) return;
  const blob = canvasToPdfBlob(canvas, 842, Math.round((842 * canvas.height) / canvas.width));
  triggerPdfDownload(blob, `BusinessCard_${card.publicSlug || business.slug || 'store'}.pdf`);
}

export interface StructuredPdfColumn {
  label: string;
  align?: 'left' | 'right';
  widthFraction?: number;
}

export interface StructuredReportPdfOptions {
  title: string;
  subtitle?: string;
  business: BusinessProfile;
  summaryCards?: Array<{ label: string; value: string }>;
  columns: StructuredPdfColumn[];
  rows: string[][];
  filename: string;
  footerNote?: string;
}

/**
 * Reliable multi-page A4 PDF generator for Sales, Expenses, P&L, Financial Reports,
 * Inventory, Business Ledger, and Customer Ledger statements.
 */
export function downloadStructuredReportPdf(opts: StructuredReportPdfOptions): boolean {
  if (typeof document === 'undefined') return false;
  const width = 1240;
  const height = 1754; // A4 @ 150 DPI
  const left = 64;
  const right = width - 64;
  const usableWidth = right - left;
  const fontStack =
    '"DM Sans", "Noto Sans Devanagari", "Noto Sans Gujarati", "Noto Sans Kannada", "Noto Sans Telugu", "Noto Sans Tamil", sans-serif';
  const monoFont = '"JetBrains Mono", monospace';

  const pages: HTMLCanvasElement[] = [];

  const createPageCanvas = (pageIndex: number) => {
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;

    ctx.fillStyle = '#FFFFFF';
    ctx.fillRect(0, 0, width, height);
    ctx.fillStyle = '#EA580C';
    ctx.fillRect(0, 0, width, 14);

    let y = 70;
    ctx.fillStyle = '#291D14';
    ctx.font = `700 30px ${fontStack}`;
    ctx.fillText(opts.business.name, left, y);

    ctx.textAlign = 'right';
    ctx.fillStyle = '#C2410C';
    ctx.font = `700 18px ${fontStack}`;
    ctx.fillText(opts.title.toUpperCase(), right, y - 4);
    ctx.textAlign = 'left';

    y += 30;
    ctx.fillStyle = '#5C4328';
    ctx.font = `400 17px ${fontStack}`;
    ctx.fillText(
      [opts.business.address || opts.business.location, opts.business.phone ? `Ph: ${opts.business.phone}` : '']
        .filter(Boolean)
        .join('  ·  '),
      left,
      y
    );

    ctx.textAlign = 'right';
    ctx.fillText(`Generated: ${new Date().toLocaleDateString('en-IN')}`, right, y);
    ctx.textAlign = 'left';

    if (opts.subtitle && pageIndex === 0) {
      y += 28;
      ctx.fillStyle = '#4B5563';
      ctx.font = `500 16px ${fontStack}`;
      ctx.fillText(opts.subtitle.slice(0, 110), left, y);
    }

    y += 22;
    ctx.strokeStyle = '#E5E7EB';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(left, y);
    ctx.lineTo(right, y);
    ctx.stroke();

    return { canvas, ctx, y: y + 26 };
  };

  let current = createPageCanvas(0);
  if (!current) return false;
  pages.push(current.canvas);
  let { ctx, y } = current;

  if (opts.summaryCards && opts.summaryCards.length > 0) {
    const cards = opts.summaryCards.slice(0, 4);
    const gap = 16;
    const cardW = (usableWidth - gap * (cards.length - 1)) / cards.length;
    cards.forEach((card, i) => {
      const cx = left + i * (cardW + gap);
      ctx.fillStyle = '#FFFBEB';
      ctx.fillRect(cx, y, cardW, 78);
      ctx.strokeStyle = '#FCD34D';
      ctx.lineWidth = 1.5;
      ctx.strokeRect(cx, y, cardW, 78);

      ctx.fillStyle = '#6B7280';
      ctx.font = `600 15px ${fontStack}`;
      ctx.fillText(card.label.slice(0, 26), cx + 14, y + 28);

      ctx.fillStyle = '#111827';
      ctx.font = `700 21px ${monoFont}`;
      ctx.fillText(card.value.slice(0, 22), cx + 14, y + 58);
    });
    y += 104;
  }

  // Compute column layout positions
  const totalFraction = opts.columns.reduce((acc, col) => acc + (col.widthFraction || 1), 0) || 1;
  const colPositions: Array<{ xStart: number; width: number; align: 'left' | 'right' }> = [];
  let cursorX = left;
  for (const col of opts.columns) {
    const w = (usableWidth * (col.widthFraction || 1)) / totalFraction;
    colPositions.push({ xStart: cursorX, width: w, align: col.align || 'left' });
    cursorX += w;
  }

  const drawTableHeader = () => {
    ctx.fillStyle = '#F3F4F6';
    ctx.fillRect(left, y, usableWidth, 40);
    ctx.fillStyle = '#374151';
    ctx.font = `700 16px ${fontStack}`;
    opts.columns.forEach((col, i) => {
      const pos = colPositions[i];
      if (pos.align === 'right') {
        ctx.textAlign = 'right';
        ctx.fillText(col.label, pos.xStart + pos.width - 10, y + 26);
      } else {
        ctx.textAlign = 'left';
        ctx.fillText(col.label, pos.xStart + 10, y + 26);
      }
    });
    ctx.textAlign = 'left';
    y += 54;
  };

  drawTableHeader();

  for (const row of opts.rows) {
    if (y > height - 110) {
      current = createPageCanvas(pages.length);
      if (!current) break;
      pages.push(current.canvas);
      ctx = current.ctx;
      y = current.y;
      drawTableHeader();
    }

    opts.columns.forEach((_col, i) => {
      const pos = colPositions[i];
      const cellText = String(row[i] ?? '').slice(0, Math.max(8, Math.floor(pos.width / 10)));
      const isRight = pos.align === 'right';
      ctx.fillStyle = isRight ? '#111827' : '#1F2937';
      ctx.font = isRight ? `600 16px ${monoFont}` : `500 16px ${fontStack}`;
      if (isRight) {
        ctx.textAlign = 'right';
        ctx.fillText(cellText, pos.xStart + pos.width - 10, y);
      } else {
        ctx.textAlign = 'left';
        ctx.fillText(cellText, pos.xStart + 10, y);
      }
    });
    ctx.textAlign = 'left';

    y += 12;
    ctx.strokeStyle = '#F3F4F6';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(left, y);
    ctx.lineTo(right, y);
    ctx.stroke();
    y += 28;
  }

  pages.forEach((pageCanvas, idx) => {
    const pCtx = pageCanvas.getContext('2d');
    if (!pCtx) return;
    pCtx.fillStyle = '#9CA3AF';
    pCtx.font = `400 14px ${fontStack}`;
    pCtx.textAlign = 'center';
    const note = opts.footerNote || `VyapaarVoice · ${opts.business.name}`;
    pCtx.fillText(`${note} · Page ${idx + 1} of ${pages.length}`, width / 2, height - 38);
  });

  triggerPdfDownload(canvasesToPdfBlob(pages), opts.filename);
  return true;
}

export function downloadCustomerLedgerPdf(
  business: BusinessProfile,
  customer: CustomerRecord,
  rows: Array<{ date: string; kind: string; note: string; amount: number; isCredit: boolean }>
): boolean {
  return downloadStructuredReportPdf({
    title: `Customer Ledger — ${customer.name}`,
    subtitle: `Phone: ${customer.phone || 'Not saved'}  ·  Address: ${customer.address || 'Not saved'}`,
    business,
    summaryCards: [
      { label: 'Total Credit Given', value: formatInr(customer.totalCredit) },
      { label: 'Total Payments Paid', value: formatInr(customer.totalPaid) },
      { label: 'Adjustments', value: formatInr(customer.totalAdjustments) },
      { label: 'Net Outstanding Due', value: formatInr(customer.outstandingBalance) },
    ],
    columns: [
      { label: 'Date', widthFraction: 1.1 },
      { label: 'Entry Type', widthFraction: 1.4 },
      { label: 'Notes / Particulars', widthFraction: 2.8 },
      { label: 'Amount', align: 'right', widthFraction: 1.2 },
    ],
    rows: rows.map((r) => [
      r.date,
      r.kind,
      r.note || 'Ledger entry',
      `${r.isCredit ? '+' : '-'}${formatInr(r.amount)}`,
    ]),
    filename: `CustomerLedger_${customer.name}_${new Date().toISOString().slice(0, 10)}.pdf`,
  });
}

export function downloadOrderSlipPdf(business: BusinessProfile, order: StorefrontOrderRecord): boolean {
  const subtotal =
    order.subtotalAmount !== undefined ? Number(order.subtotalAmount) : Number(order.totalAmount);
  const deliveryFee = Number(order.deliveryFee || 0);
  const footerParts: string[] = [];
  if (order.customerAddress) {
    footerParts.push(
      `Address: ${order.customerAddress}${order.landmark ? ` (Landmark: ${order.landmark})` : ''}`
    );
  }
  if (order.customerEmail) footerParts.push(`Email: ${order.customerEmail}`);
  if (order.paymentStatus) footerParts.push(`Payment Status: ${order.paymentStatus.toUpperCase()}`);

  return downloadStructuredReportPdf({
    title: `Online Order Slip · ${order.orderCode}`,
    subtitle: `Customer: ${order.customerName} (${order.customerPhone}) · ${
      order.fulfillmentType === 'delivery' ? 'Home Delivery' : 'Store Pickup'
    } · Status: ${order.status.replace(/_/g, ' ').toUpperCase()}`,
    business,
    summaryCards: [
      { label: 'Order Code', value: order.orderCode },
      { label: 'Subtotal', value: formatInr(subtotal) },
      { label: 'Delivery Fee', value: deliveryFee > 0 ? formatInr(deliveryFee) : 'Free' },
      { label: 'Order Total', value: formatInr(order.totalAmount) },
    ],
    columns: [
      { label: 'Product Item', widthFraction: 3 },
      { label: 'Quantity', align: 'right', widthFraction: 1.2 },
      { label: 'Unit Price', align: 'right', widthFraction: 1.2 },
      { label: 'Line Total', align: 'right', widthFraction: 1.2 },
    ],
    rows: order.items.map((it) => [
      it.productName,
      `${it.quantity} ${it.unit}`,
      formatInr(it.unitPrice),
      formatInr(it.lineTotal),
    ]),
    filename: `Order_${order.orderCode}.pdf`,
    footerNote: footerParts.length > 0 ? footerParts.join(' · ') : undefined,
  });
}

