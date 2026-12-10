import { describe, expect, it } from 'vitest';
import { getDot } from './bitmap';
import { defaultPlacement, fromBlanks, headWidthMm, measure, placementOf, rollStartMm, type Placement } from './calibration';
import { drawPage, layoutCell, planPage, type LabelLayout } from './labelImage';
import { profileOf } from './registry';
import type { Bitmap } from './types';
import { blocks } from '../../test/labels';

const m110 = profileOf('phomemo-m110');
const MM = 203 / 25.4;
const head = headWidthMm(m110);
const layout = (width: number, height = 24.5, o: Partial<LabelLayout> = {}): LabelLayout => ({ width, height, paddingX: 2, paddingY: 1, fontSize: 8, priceSize: 8, lineSpacing: 1.35, barcodeHeight: 7.5, textPosition: 'above', align: 'center', paper: 'roll', columns: 1, gapX: 2, ...o });
const product = { lines: [{ role: 'name', text: 'Coque silicone' }, { role: 'price', text: '49 DH' }], barcodeValue: '2001234567893', barcodeText: '2 001234 567893' };
const phone = { lines: [{ role: 'name', text: 'Samsung Galaxy S24' }, { role: 'details', text: 'New' }, { role: 'price', text: '3,200 DH' }], barcodeValue: '357155366133198', barcodeText: '357155366133198' };

/** The printer of the photo: the roll's backing paper is against the right end of the head, 1 mm beyond the label. */
const centreOf = (paperMm: number) => head - 1 - paperMm / 2;
/** How far the bars are from the middle of the real label, in mm (negative: to the left). */
function off(b: Bitmap, paperMm: number) {
  let [l, r] = [Infinity, -1];
  const y = b.height - Math.round(6 * MM); // through the bars
  for (let x = 0; x < b.width; x++) if (getDot(b, x, y)) [l, r] = [Math.min(l, x), Math.max(r, x)];
  return (l + r + 1) / 2 / MM - centreOf(paperMm);
}
const print = (label: object, w: number, c: Placement, h = 24.5) => drawPage(layout(w, h), [label as never], m110, c, blocks);
const DOT = 1 / MM;

describe('horizontal centring', () => {
  it('reproduces the photo: never calibrated, every label is 3 mm too far left', () => {
    for (const label of [product, phone]) expect(off(print(label, 38.5, defaultPlacement(m110)), 40)).toBeCloseTo(-3, 0);
  });

  it('is exact from the blank measured on each side of a printed barcode', () => {
    const before = defaultPlacement(m110);
    const bars = 23.8; // width of the printed barcode
    const left = 20 + off(print(product, 38.5, before), 40) - bars / 2;
    const found = fromBlanks(left, 40 - left - bars, 38.5, m110, before)!;
    expect(found.roll).toBe('right');
    for (const label of [product, phone]) expect(Math.abs(off(print(label, 38.5, { ...before, ...found }), 40))).toBeLessThan(DOT);
    // Once centred, measuring again changes nothing: the offset is not added twice.
    expect(fromBlanks(8, 8, 38.5, m110, { ...before, ...found })).toEqual(found);
    expect([fromBlanks(NaN, 3, 38.5, m110, before), fromBlanks(-1, 3, 38.5, m110, before), fromBlanks(30, 30, 38.5, m110, before)]).toEqual([null, null, null]);
  });

  it('is exact from the grid too, even when the template is a little narrower or wider than the paper', () => {
    for (const template of [38.5, 40, 41]) {
      const c = centreOf(40);
      const m = measure({ left: c - 20, right: c + 20, top: 0, bottom: 24.5 }, template, 24.5, m110, 'center')!;
      expect(m.wrongSize).toBe(false);
      expect(Math.abs(off(print(product, template, { ...defaultPlacement(m110), roll: m.roll, x: m.x }), 40)), String(template)).toBeLessThanOrEqual(DOT);
    }
  });

  it('carries over to every other label size of the printer, without calibrating again', () => {
    const c = centreOf(40);
    const m = measure({ left: c - 20, right: c + 20, top: 0, bottom: 30 }, 40, 30, m110, 'center')!;
    const printer = { roll: m.roll, calibrations: { '40x30': { x: m.x, y: 0.4, margins: defaultPlacement(m110).margins } } };
    for (const w of [30, 35, 38.5, 40, 45]) {
      const place = placementOf(printer, m110, w, 24.5);
      expect(place).toMatchObject({ x: m.x, y: 0.4, roll: 'right' });
      expect(Math.abs(off(print(product, w, place), w)), String(w)).toBeLessThanOrEqual(DOT);
    }
    // A size with its own calibration keeps it; several: the closest width speaks for the others.
    const two = { ...printer, calibrations: { ...printer.calibrations, '30x20': { x: 2, y: 0, margins: defaultPlacement(m110).margins } } };
    expect([placementOf(two, m110, 30, 20).x, placementOf(two, m110, 31, 20).x, placementOf(two, m110, 45, 20).x]).toEqual([2, 2, m.x]);
  });

  it('applies the offset exactly once', () => {
    const at = (x: number) => off(print(product, 38.5, { ...defaultPlacement(m110), x }), 40);
    for (const x of [-3, -1, 1, 2.5]) expect(at(x) - at(0)).toBeCloseTo(x, 0.5);
    expect(planPage(layout(38.5), m110, { ...defaultPlacement(m110), x: 2 }).x0).toBe(Math.round((rollStartMm('center', m110, 38.5) + 2) * MM));
  });

  it('keeps names, prices, bars and digits on the middle of the label, also when the head misses one side', () => {
    const ctx = blocks(1, 1).getContext('2d') as Parameters<typeof layoutCell>[0];
    for (const w of [30, 38.5, 40, 48, 50])
      for (const roll of ['left', 'center', 'right'] as const)
        for (const x of [-1.7, 0, 1.3]) {
          const plan = planPage(layout(w), m110, { ...defaultPlacement(m110), roll, x });
          const c = layoutCell(ctx, layout(w), w < 38 ? product : phone, plan, 0, 203);
          const middle = plan.pageWidth / 2;
          for (const t of [...c.texts, ...c.lines]) expect(Math.abs(t.x - middle), `${w} ${roll} ${x} ${t.text}`).toBeLessThanOrEqual(0.5);
          expect(Math.abs(c.code!.left + c.code!.width / 2 - middle)).toBeLessThanOrEqual(0.5);
        }
  });
});
