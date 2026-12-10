import { beforeAll, describe, expect, it } from 'vitest';
import { createBitmap, fillRect, getDot } from '@/printing/bitmap';
import { defaultPlacement, placementOf } from '@/printing/calibration';
import { drawPage, drawPages, layoutCell, planPage, windowCell } from '@/printing/labelImage';
import { profileOf } from '@/printing/registry';
import { blocks, scan } from '../../test/labels';
import { barcodeTooLong, normalizeLayout, productLabel, renderLabelsDocument } from './labelRenderer';

const m110 = profileOf('phomemo-m110');
const ctx = blocks(1, 1).getContext('2d');
beforeAll(() => {
  globalThis.document = { createElement: () => blocks(1, 1) };
});

// What the server gives every category once phones are set up (server/test/labelTemplates.test.ts), and other sizes.
const PHONES = { width: 38.5, height: 24.5, paddingX: 2, paddingY: 1, fontSize: 8, priceSize: 8, barcodeHeight: 7.5, align: 'center' };
const PRODUCTS = {
  'Coques & Protections': { name: 'Coque silicone MagSafe iPhone 15 Pro Max bleu nuit', retailPrice: 149, barcode: '2001234567893' },
  'Chargeurs & Câbles': { name: 'Chargeur rapide 65W USB-C + câble tressé 2 m', retailPrice: 249.5, barcode: '2000000000015' },
  Audio: { name: 'Écouteurs Bluetooth AirPods Pro 2 USB-C', retailPrice: 2890, barcode: '0194253397168' },
  'Batteries & Power Banks': { name: 'Power Bank Anker 20 000 mAh 30W', retailPrice: 399, barcode: 'PB-20K' },
  'Supports & Accessoires Auto': { name: 'Support voiture magnétique grille de ventilation', retailPrice: 89, barcode: '2000000000022' },
  'Montres & Wearables': { name: 'Apple Watch Series 9 45 mm GPS', retailPrice: 4990, barcode: '2000000000039' },
  Réparation: { name: 'Écran LCD complet Samsung A52', retailPrice: 650, barcode: '2000000000046' },
  'Autres Accessoires': { name: 'Stylet', retailPrice: 35, barcode: '2000000000053' },
  Tablettes: { name: 'Étui clavier iPad 10', retailPrice: 320, barcode: '2000000000060' },
  Smartphones: { name: 'Film hydrogel', retailPrice: 1234567.89, barcode: '2000000000077' },
  'Catégorie créée plus tard': { name: 'غلاف سيليكون شفاف لهاتف آيفون 15 برو ماكس مع حماية الكاميرا', retailPrice: 99, barcode: '2000000000084' },
};
const SIZES = [[38.5, 24.5], [40, 25], [40, 30], [50, 25], [50, 30], [58, 40], [40, 20], [30, 20], [33, 15], [48, 80]];
const STYLES = [{}, { lineSpacing: 1.35 }, { align: 'start', fontSize: 7.5, priceSize: 10, barcodeHeight: 8 }, { textPosition: 'below' }, { fontSize: 14, priceSize: 20, barcodeHeight: 30 }];
// "PB-20K" needs 30.3 mm with its blank margins: refused on a 30 mm label, which is tested on its own below.
const every = (fn) => {
  for (const [category, product] of Object.entries(PRODUCTS))
    for (const [width, height] of SIZES) for (const style of STYLES) for (const company of [false, true]) {
      if (product.barcode === 'PB-20K' && width === 30) continue;
      const l = normalizeLayout({ ...PHONES, width, height, ...style });
      fn(l, productLabel(product, { includeCompany: company }, { storeName: 'Electro 36' }), `${category} ${width}×${height} ${JSON.stringify(style)} ${company}`, product);
    }
};

/** Nothing over an edge, nothing over something else, the price whole and the bars free of text. */
function check(c, safe, l, label, at) {
  const perMm = 203 / 25.4;
  const runs = [...c.texts, ...c.lines].map((x) => ({ text: x.text, left: x.align === 'center' ? x.x - x.width / 2 : x.x, right: x.align === 'center' ? x.x + x.width / 2 : x.x + x.width, top: x.y - x.size * 0.75, bottom: x.y + x.size * 0.1 }));
  const bars = { text: 'bars', left: c.code.left + (c.code.width - c.code.bars.modules.length * c.code.dots) / 2, top: c.code.y, bottom: c.code.y + c.code.h };
  bars.right = bars.left + c.code.bars.modules.length * c.code.dots;
  const boxes = [...runs, bars];
  for (const b of boxes) {
    expect(b.left, `${at}: ${b.text}`).toBeGreaterThanOrEqual(safe.left - 1);
    expect(b.right, `${at}: ${b.text}`).toBeLessThanOrEqual(safe.right + 1);
    expect(b.top, `${at}: ${b.text}`).toBeGreaterThanOrEqual(safe.top - 1);
    expect(b.bottom, `${at}: ${b.text}`).toBeLessThanOrEqual(safe.bottom + 1);
  }
  const rows = [...boxes].sort((a, b) => a.top - b.top);
  rows.slice(1).forEach((b, i) => expect(b.top, `${at}: ${rows[i].text} / ${b.text}`).toBeGreaterThanOrEqual(rows[i].bottom - 1));
  // Blank on both sides of the bars, up to the edges of the label.
  expect(Math.min(bars.left, l.width * perMm - bars.right), at).toBeGreaterThanOrEqual(c.code.bars.quiet * c.code.dots - 1);
  expect(c.code.h, at).toBeGreaterThanOrEqual(3 * perMm - 1);
  const price = label.lines.find((x) => x?.role === 'price').text.replace(/\s+/g, ' ');
  expect(c.lines.map((x) => x.text), at).toContain(price);
}

describe('product labels of every category', () => {
  it('fit a label printer at every size, whatever the template', () => {
    let n = 0;
    every((l, label, at) => {
      if (l.width > m110.media.maxWidthMm) return;
      const place = { ...defaultPlacement(m110), roll: l.width <= 48 ? 'right' : 'center' };
      const plan = planPage(l, m110, place);
      check(layoutCell(ctx, l, label, plan, 0, 203), plan.safe, l, label, at);
      n++;
    });
    expect(n).toBeGreaterThan(700);
  });
  it('fit in the print window the same way', () => {
    every((l, label, at) => {
      const c = windowCell(ctx, l, label);
      expect(c.code.thin, at).toBe(false);
      check(c, { left: 12, top: 12, right: c.width - 12, bottom: c.height - 12 }, l, label, at);
    });
  });
  it('are laid out alike over Bluetooth, on screen and in the print window', () => {
    for (const product of Object.values(PRODUCTS)) {
      const l = normalizeLayout(PHONES);
      const label = productLabel(product, {}, {});
      const direct = layoutCell(ctx, l, label, planPage(l, m110), 0, 203);
      const { width: _w, height: _h, ...page } = windowCell(ctx, l, label);
      expect(page).toEqual(direct);
    }
  });
  it('have barcodes that scan, from the dots and from the print window', () => {
    for (const [category, product] of Object.entries(PRODUCTS))
      for (const [width, height] of [[38.5, 24.5], [40, 30], [50, 25]]) {
        const l = normalizeLayout({ ...PHONES, width, height });
        const label = productLabel(product, {}, {});
        expect(scan(drawPage(l, [label], m110, defaultPlacement(m110), blocks)).padStart(product.barcode.length, '0'), category).toBe(product.barcode); // 0… is read as UPC-A, without its 0
        const html = renderLabelsDocument([{ layout: l, labels: [label] }]);
        const [, w, h] = /viewBox="0 0 (\d+) (\d+)"/.exec(html).map(Number);
        const page = createBitmap(w, h);
        for (const [, x, y, a, b] of /<path d="([^"]+)"/.exec(html)[1].matchAll(/M([\d.]+) ([\d.]+)h([\d.]+)v([\d.]+)/g)) fillRect(page, +x, +y, +a, +b);
        expect(scan(page).padStart(product.barcode.length, '0'), category).toBe(product.barcode);
      }
  });
  it('use one calibration per printer and size, shared with phones', () => {
    const l = normalizeLayout(PHONES);
    const printer = { roll: 'right', calibrations: { '38.5x24.5': { x: 1, y: 0.5, margins: { top: 2, right: 2, bottom: 2, left: 2 } } } };
    const place = (w, h) => placementOf(printer, m110, w, h);
    const phone = { lines: [{ role: 'name', text: 'iPhone 15 Pro Max' }, { role: 'price', text: '15 500 DH' }], barcodeValue: '353456789012345', barcodeText: '353456789012345' };
    const groups = [{ layout: l, labels: [phone] }, ...Object.values(PRODUCTS).map((p) => ({ layout: l, labels: [productLabel(p, {}, {})] }))];
    const { pages } = drawPages(groups, m110, place, blocks);
    const plan = planPage(l, m110, place(38.5, 24.5));
    for (const b of pages) {
      let [left, right, top, bottom] = [Infinity, -1, Infinity, -1];
      for (let y = 0; y < b.height; y++) for (let x = 0; x < b.width; x++) if (getDot(b, x, y)) [left, right, top, bottom] = [Math.min(left, x), Math.max(right, x), Math.min(top, y), Math.max(bottom, y)];
      expect(left).toBeGreaterThanOrEqual(plan.x0 + plan.safe.left - 1);
      expect(right).toBeLessThanOrEqual(plan.x0 + plan.safe.right);
      expect(top).toBeGreaterThanOrEqual(plan.y0 + plan.safe.top - 1);
      expect(bottom).toBeLessThanOrEqual(plan.y0 + plan.safe.bottom);
    }
  });
  it('say when a barcode is too long; the print window still prints it whole', () => {
    const label = productLabel({ name: 'Câble', retailPrice: 10, barcode: 'ABCDEFGHIJKLMNOPQRS' }, {}, {});
    const l = normalizeLayout(PHONES);
    expect([barcodeTooLong(label, l), barcodeTooLong(label, { ...l, width: 80 }), barcodeTooLong(productLabel({ name: 'x', barcode: 'هاتف' }, {}, {}), l)]).toEqual([true, false, false]);
    expect(barcodeTooLong(productLabel(PRODUCTS['Batteries & Power Banks'], {}, {}), { ...l, width: 30 })).toBe(true);
    expect(() => drawPage(l, [label], m110, defaultPlacement(m110), blocks)).toThrow();
    const c = windowCell(ctx, l, label);
    expect(c.code.bars.modules.length * c.code.dots).toBeLessThanOrEqual(c.code.width + 0.01);
  });
  it('copies, several labels per row and sheets keep the page sizes', () => {
    const label = productLabel(PRODUCTS.Audio, {}, {});
    const html = (o, n) => renderLabelsDocument([{ layout: normalizeLayout({ ...PHONES, ...o }), labels: Array(n).fill(label) }]);
    expect(html({}, 3).match(/<section/g)).toHaveLength(3);
    expect(html({ columns: 2 }, 3).match(/<section/g)).toHaveLength(2);
    expect(html({ columns: 2 }, 3)).toContain('size: 79mm 24.5mm');
    expect(html({ paper: 'sheet', columns: 3, rows: 8 }, 30).match(/<section/g)).toHaveLength(2);
  });
});
