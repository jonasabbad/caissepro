import { dt } from '@/i18n';
import { formatInvoiceDay as day, formatMad as mad } from '@/utils/invoicePdf';
import { productSpecs } from '@/utils/productSpecs';

/**
 * "BON DE COMMANDE": the supplier order as sent to the supplier, in A4, with or without prices. Made from what the
 * page already shows; making it changes nothing on the order (no confirmation, no stock).
 */

const round2 = (n) => Math.round(n * 100) / 100;

/** What identifies a line for the supplier, after its name: barcode or reference, then its specs. */
export function lineDetails(item, t = dt) {
  const parts = [];
  if (item.itemType === 'unit') {
    const first = parseDetails(item.unitDetails)[0] || {};
    if (first.storage) parts.push(first.storage);
    if (first.color) parts.push(first.color);
    if (first.condition) parts.push(t(`soldUnits.conditions.${first.condition}`));
    return parts.join(' · ');
  }
  const ref = item.barcode || item.sku;
  if (ref) parts.push(t('doc.purchaseOrder.reference', { value: ref }));
  for (const s of productSpecs(item.specs, t)) if (s.key !== 'brand' && s.key !== 'marque') parts.push(`${s.label} : ${s.value}`);
  return parts.join(' · ');
}
function parseDetails(raw) {
  if (Array.isArray(raw)) return raw;
  try {
    return JSON.parse(raw || '[]') || [];
  } catch {
    return [];
  }
}

/**
 * The lines as ordered: the quantities and prices the order was placed with (a price changed on reception does not
 * rewrite what was asked of the supplier), and the grand total.
 */
export function orderSheet(order, t = dt) {
  const lines = (order.items || []).map((i) => {
    const unitPrice = i.orderedUnitCost ?? i.unitCost;
    return { name: i.productName, details: lineDetails(i, t), quantity: i.quantity, unitPrice, total: round2(i.quantity * unitPrice) };
  });
  return { lines, quantity: lines.reduce((n, l) => n + l.quantity, 0), total: round2(lines.reduce((s, l) => s + l.total, 0)) };
}

/** The PDF's file name: "Bon-de-commande-PO-…pdf". */
export const purchaseOrderFileName = (order) => `${dt('doc.purchaseOrder.fileName')}-${order.orderNumber}.pdf`;

/**
 * The A4 document. `store`: { name, phone, address, ice, rc, patente, identifiantFiscal } (see companyFromSettings);
 * `withPrices`: unit prices, line totals and the grand total, or quantities only. Returns a Blob.
 */
export async function purchaseOrderPdfBlob(order, store, { withPrices = true } = {}) {
  const { jsPDF } = await import('jspdf');
  const doc = new jsPDF({ orientation: 'portrait', unit: 'mm', format: 'a4' });
  const sheet = orderSheet(order);
  const L = 15;
  const R = 195;
  const W = R - L;
  const blue = [44, 82, 130];

  // ── Store (left) and document (right) ──
  let y = 20;
  doc.setTextColor(...blue).setFont('helvetica', 'bold').setFontSize(18);
  const storeName = doc.splitTextToSize(store?.name || '', 95);
  doc.text(storeName, L, y);
  let left = y + storeName.length * 7;
  doc.setTextColor(90).setFont('helvetica', 'normal').setFontSize(9);
  const info = [
    store?.address,
    store?.phone && dt('doc.invoice.phone', { value: store.phone }),
    [store?.ice && `ICE: ${store.ice}`, store?.rc && `RC: ${store.rc}`].filter(Boolean).join('  ·  '),
    [store?.identifiantFiscal && `IF: ${store.identifiantFiscal}`, store?.patente && dt('doc.invoice.patente', { value: store.patente })].filter(Boolean).join('  ·  '),
  ].filter(Boolean);
  for (const line of info) {
    const wrapped = doc.splitTextToSize(line, 95);
    doc.text(wrapped, L, left);
    left += wrapped.length * 4.5;
  }

  doc.setTextColor(...blue).setFont('helvetica', 'bold').setFontSize(20).text(dt('doc.purchaseOrder.title'), R, y, { align: 'right' });
  doc.setTextColor(40).setFont('helvetica', 'normal').setFontSize(10);
  doc.text(dt('doc.purchaseOrder.number', { number: order.orderNumber }), R, y + 8, { align: 'right' });
  doc.text(dt('doc.purchaseOrder.date', { date: day(order.orderedAt || order.createdAt) }), R, y + 13.5, { align: 'right' });

  // ── Supplier ──
  y = Math.max(left, y + 18) + 6;
  const supplierLines = [order.supplierName, order.supplierPhone && dt('doc.invoice.phone', { value: order.supplierPhone })].filter(Boolean);
  const boxH = 10 + supplierLines.length * 5.5;
  doc.setFillColor(243, 245, 248).roundedRect(110, y, 85, boxH, 2, 2, 'F');
  doc.setTextColor(110).setFontSize(8.5).setFont('helvetica', 'bold').text(dt('doc.purchaseOrder.supplier').toUpperCase(), 115, y + 6);
  doc.setTextColor(20).setFontSize(11);
  supplierLines.forEach((l, i) => {
    doc.setFont('helvetica', i === 0 ? 'bold' : 'normal').setFontSize(i === 0 ? 11 : 9.5);
    doc.text(doc.splitTextToSize(l, 75)[0], 115, y + 12 + i * 5.5);
  });
  y += boxH + 10;

  // ── Lines ──
  const cols = withPrices
    ? [
        { key: 'n', w: 9, align: 'center' },
        { key: 'name', w: 96, align: 'left' },
        { key: 'quantity', w: 17, align: 'center' },
        { key: 'unitPrice', w: 29, align: 'right' },
        { key: 'total', w: 29, align: 'right' },
      ]
    : [
        { key: 'n', w: 9, align: 'center' },
        { key: 'name', w: 146, align: 'left' },
        { key: 'quantity', w: 25, align: 'center' },
      ];
  const label = { n: '#', name: dt('doc.purchaseOrder.designation'), quantity: dt('doc.purchaseOrder.quantity'), unitPrice: dt('doc.purchaseOrder.unitPrice'), total: dt('doc.purchaseOrder.total') };
  const at = (c, x) => (c.align === 'right' ? x + c.w - 2 : c.align === 'center' ? x + c.w / 2 : x + 2);
  const head = () => {
    doc.setFillColor(...blue).rect(L, y - 5, W, 8, 'F');
    doc.setTextColor(255).setFont('helvetica', 'bold').setFontSize(9.5);
    let x = L;
    for (const c of cols) {
      doc.text(label[c.key], at(c, x), y, { align: c.align });
      x += c.w;
    }
    y += 6;
  };
  const BOTTOM = 270;
  head();
  sheet.lines.forEach((line, row) => {
    const nameW = cols[1].w - 4;
    doc.setFont('helvetica', 'bold').setFontSize(9.5);
    const name = doc.splitTextToSize(line.name, nameW);
    doc.setFont('helvetica', 'normal').setFontSize(8);
    const details = line.details ? doc.splitTextToSize(line.details, nameW) : [];
    const h = 3 + name.length * 4.2 + details.length * 3.6 + 1.5;
    if (y + h > BOTTOM) {
      doc.addPage();
      y = 20;
      head();
    }
    if (row % 2 === 1) doc.setFillColor(248, 249, 251).rect(L, y - 3.5, W, h, 'F');
    let x = L;
    for (const c of cols) {
      if (c.key === 'name') {
        doc.setTextColor(20).setFont('helvetica', 'bold').setFontSize(9.5).text(name, at(c, x), y + 0.5);
        if (details.length) doc.setTextColor(105).setFont('helvetica', 'normal').setFontSize(8).text(details, at(c, x), y + 0.5 + name.length * 4.2);
      } else {
        const v = c.key === 'n' ? String(row + 1) : c.key === 'quantity' ? String(line.quantity) : mad(line[c.key]);
        doc.setTextColor(30).setFont('helvetica', c.key === 'total' ? 'bold' : 'normal').setFontSize(9.5).text(v, at(c, x), y + 0.5, { align: c.align });
      }
      x += c.w;
    }
    y += h;
  });
  doc.setDrawColor(210).line(L, y - 2.5, R, y - 2.5);

  // ── Totals ──
  if (y + 30 > BOTTOM) {
    doc.addPage();
    y = 20;
  }
  y += 4;
  doc.setTextColor(60).setFont('helvetica', 'normal').setFontSize(9.5);
  doc.text(dt('doc.purchaseOrder.summary', { lines: sheet.lines.length, quantity: sheet.quantity }), L, y + 4);
  if (withPrices) {
    doc.setFillColor(...blue).roundedRect(120, y - 2, 75, 12, 2, 2, 'F');
    doc.setTextColor(255).setFont('helvetica', 'bold').setFontSize(10).text(dt('doc.purchaseOrder.grandTotal'), 124, y + 5.5);
    doc.setFontSize(12).text(mad(sheet.total), 191, y + 5.5, { align: 'right' });
  }
  y += 18;

  if (order.notes) {
    const notes = doc.splitTextToSize(order.notes, W - 10);
    if (y + 10 + notes.length * 4.5 > BOTTOM) {
      doc.addPage();
      y = 20;
    }
    doc.setTextColor(40).setFont('helvetica', 'bold').setFontSize(9.5).text(dt('doc.purchaseOrder.notes'), L, y);
    doc.setFont('helvetica', 'normal').text(notes, L, y + 5);
  }

  // ── Footer on every page ──
  const pages = doc.getNumberOfPages();
  for (let p = 1; p <= pages; p++) {
    doc.setPage(p);
    doc.setDrawColor(225).line(L, 282, R, 282);
    doc.setTextColor(130).setFont('helvetica', 'normal').setFontSize(8);
    doc.text(`${dt('doc.purchaseOrder.title')} ${order.orderNumber}`, L, 287);
    doc.text(dt('doc.purchaseOrder.page', { page: p, pages }), R, 287, { align: 'right' });
  }
  return doc.output('blob');
}

/** A Moroccan number as WhatsApp takes it: 06… → 2126…, +212… / 00212… → 212…; anything else as typed. */
export function whatsappNumber(phone) {
  let d = String(phone || '').replace(/[^\d+]/g, '');
  if (d.startsWith('+')) d = d.slice(1);
  else if (d.startsWith('00')) d = d.slice(2);
  else if (/^0[5-7]\d{8}$/.test(d)) d = `212${d.slice(1)}`;
  return d.replace(/\D/g, '');
}

/** Saves the file on the device. */
export function downloadFile(file) {
  const a = Object.assign(document.createElement('a'), { href: URL.createObjectURL(file), download: file.name });
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 60_000);
}

/**
 * Sends the PDF: the device's share sheet with the file (WhatsApp, mail… on phones, and on computers that have one).
 * Where files cannot be shared, the PDF is downloaded and WhatsApp opens on the supplier's chat with a short message,
 * the file then attached by hand. Returns 'shared' | 'cancelled' | 'whatsapp'.
 */
export async function sharePurchaseOrder(file, { phone, text }) {
  if (typeof navigator !== 'undefined' && navigator.canShare?.({ files: [file] })) {
    try {
      await navigator.share({ files: [file], title: file.name, text });
      return 'shared';
    } catch (e) {
      if (e?.name === 'AbortError') return 'cancelled';
      if (e?.name !== 'NotAllowedError') throw e;
      // Too long after the tap for the share sheet: WhatsApp instead.
    }
  }
  downloadFile(file);
  const to = whatsappNumber(phone);
  window.open(`https://wa.me/${to}?text=${encodeURIComponent(text)}`, '_blank', 'noopener');
  return 'whatsapp';
}
