import { describe, expect, it } from 'vitest';
import { getDot } from './bitmap';
import { labelPages, PDF_DPI } from './labelPdf';
import { blocks, scan } from '../../test/labels';
import type { Bitmap } from './types';
import type { PaperLayout } from './labelPdf';

const MM = PDF_DPI / 25.4;
const phone = { lines: [{ role: 'name', text: 'Samsung Galaxy S24' }, { role: 'price', text: '3,200 DH' }], barcodeValue: '357155366133198', barcodeText: '357155366133198' };
const product = { lines: [{ role: 'name', text: 'Coque silicone' }, { role: 'price', text: '49 DH' }], barcodeValue: '2001234567893', barcodeText: '2 001234 567893' };
const other = { ...product, barcodeValue: '6111234567896', barcodeText: '6 111234 567896' };
const layout = (o: Partial<PaperLayout> = {}): PaperLayout => ({ width: 38.5, height: 24.5, paddingX: 2, paddingY: 1, fontSize: 8, priceSize: 8, lineSpacing: 1.35, barcodeHeight: 7.5, textPosition: 'above', align: 'center', paper: 'roll', columns: 1, gapX: 2, ...o });
const ink = (b: Bitmap, x0: number, y0: number, w: number, h: number) => {
  let [l, r, t, d] = [Infinity, -1, Infinity, -1];
  for (let y = y0; y < y0 + h; y++) for (let x = x0; x < x0 + w; x++) if (getDot(b, x, y)) [l, r, t, d] = [Math.min(l, x), Math.max(r, x), Math.min(t, y), Math.max(d, y)];
  return { l: l - x0, r: x0 + w - 1 - r, t: t - y0, d: y0 + h - 1 - d };
};
const crop = (b: Bitmap, x0: number, y0: number, w: number, h: number): Bitmap => {
  const out = { width: w, height: h, rowBytes: Math.ceil(w / 8), data: new Uint8Array(Math.ceil(w / 8) * h) };
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (getDot(b, x0 + x, y0 + y)) out.data[y * out.rowBytes + (x >> 3)]! |= 0x80 >> (x & 7);
  return out;
};

describe('label PDF', () => {
  it('has one page per label, of the exact label size, with every copy', () => {
    const pages = labelPages([{ layout: layout(), labels: [phone, phone, product] }], blocks);
    expect(pages.map((p) => [p.widthMm, p.heightMm, p.bitmap.width, p.bitmap.height])).toEqual(Array(3).fill([38.5, 24.5, Math.round(38.5 * MM), Math.round(24.5 * MM)]));
    expect(pages[0]!.bitmap).toBe(pages[0]!.bitmap);
    for (const [p, code] of [[pages[0]!, phone.barcodeValue], [pages[2]!, product.barcodeValue]] as const) {
      expect(scan(p.bitmap)).toBe(code);
      // Centred, inside the default margins (1.5 mm).
      const m = ink(p.bitmap, 0, 0, p.bitmap.width, p.bitmap.height);
      expect(Math.abs(m.l - m.r)).toBeLessThanOrEqual(1);
      expect(Math.min(m.l, m.r, m.t, m.d)).toBeGreaterThanOrEqual(Math.round(1.5 * MM) - 1);
    }
  });

  it('keeps each size of a job, and several labels side by side on a roll', () => {
    const pages = labelPages([{ layout: layout(), labels: [product] }, { layout: layout({ width: 40, height: 20, columns: 2, gapX: 2 }), labels: [product, other, product] }], blocks);
    expect(pages.map((p) => [p.widthMm, p.heightMm])).toEqual([[38.5, 24.5], [82, 20], [82, 20]]);
    const w = Math.round(40 * MM);
    expect(scan(crop(pages[1]!.bitmap, 0, 0, w, pages[1]!.bitmap.height))).toBe(product.barcodeValue);
    expect(scan(crop(pages[1]!.bitmap, Math.round(42 * MM), 0, w, pages[1]!.bitmap.height))).toBe(other.barcodeValue);
    // The last row has one label: the other place stays blank.
    expect(ink(pages[2]!.bitmap, Math.round(42 * MM), 0, w, pages[2]!.bitmap.height).l).toBe(Infinity);
  });

  it('puts A4 sheets of labels at their place on the sheet', () => {
    const l = layout({ paper: 'sheet', width: 63.5, height: 38.1, columns: 3, rows: 7, gapX: 2.5, gapY: 0, sheetMarginX: 7.2, sheetMarginY: 15.1 });
    const pages = labelPages([{ layout: l, labels: Array(22).fill(product) }], blocks);
    expect(pages.map((p) => [p.widthMm, p.heightMm])).toEqual([[210, 297], [210, 297]]);
    const cell = (col: number, row: number) => crop(pages[0]!.bitmap, Math.round((7.2 + col * 66) * MM), Math.round((15.1 + row * 38.1) * MM), Math.round(63.5 * MM), Math.round(38.1 * MM));
    expect([scan(cell(0, 0)), scan(cell(2, 6))]).toEqual([product.barcodeValue, product.barcodeValue]);
  });

  it('refuses a barcode too long to be read, rather than printing thin bars', () => {
    expect(() => labelPages([{ layout: layout({ width: 25, height: 15 }), labels: [phone] }], blocks)).toThrow('barcode-too-wide');
  });
});
