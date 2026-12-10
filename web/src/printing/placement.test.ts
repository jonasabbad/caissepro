import { describe, expect, it } from 'vitest';
import { createBitmap, getDot } from './bitmap';
import { cleanCalibration, defaultPlacement, headWidthMm, measure, rollStartMm, type Placement } from './calibration';
import { drawPage, drawPages, gridPage, planPage, testPage, type LabelLayout } from './labelImage';
import { profileOf } from './registry';
import type { Bitmap } from './types';
import { blocks, scan } from '../../test/labels';

const m110 = profileOf('phomemo-m110');
const MM = 203 / 25.4;
const layout = (o: Partial<LabelLayout> = {}): LabelLayout => ({ width: 40, height: 30, paddingX: 2, paddingY: 1, fontSize: 8.5, priceSize: 9.5, lineSpacing: 1.1, barcodeHeight: 7, textPosition: 'above', align: 'start', paper: 'roll', columns: 1, gapX: 2, ...o });
const product = { lines: [{ role: 'name', text: 'Coque silicone iPhone' }, { role: 'price', text: '49 DH' }], barcodeValue: '2001234567893', barcodeText: '2001234567893', footer: 'Ma boutique' };
const place = (o: Partial<Placement> = {}): Placement => ({ ...defaultPlacement(m110), ...o });

/** What ends up on a real label lying `startMm` from the left of the head, printed `lowMm` too low. */
function onPaper(b: Bitmap, startMm: number, widthMm: number, heightMm: number, lowMm = 0): Bitmap {
  const out = createBitmap(Math.round(widthMm * MM), Math.round(heightMm * MM));
  const [dx, dy] = [Math.round(startMm * MM), Math.round(lowMm * MM)];
  for (let y = 0; y < out.height; y++) for (let x = 0; x < out.width; x++) if (getDot(b, x + dx, y - dy)) out.data[y * out.rowBytes + (x >> 3)]! |= 0x80 >> (x & 7);
  return out;
}
function ink(b: Bitmap) {
  const r = { left: Infinity, top: Infinity, right: -1, bottom: -1, dots: 0 };
  for (let y = 0; y < b.height; y++)
    for (let x = 0; x < b.width; x++)
      if (getDot(b, x, y)) {
        r.left = Math.min(r.left, x); r.right = Math.max(r.right, x); r.top = Math.min(r.top, y); r.bottom = Math.max(r.bottom, y);
        r.dots++;
      }
  return r;
}
/** Blank left around the print, in mm. */
const blank = (b: Bitmap) => {
  const i = ink(b);
  return [i.left, b.width - 1 - i.right, i.top, b.height - 1 - i.bottom].map((n) => Math.round((n / MM) * 10) / 10);
};
describe('a roll held against the right side of the head', () => {
  const start = headWidthMm(m110) - 40; // 8 mm, where a centred roll is at 4

  it('reproduces the reported label: cut on the left and blank on the right when the roll is believed centred', () => {
    const b = testPage(m110, 40, 30, 'M110', place(), blocks);
    const paper = onPaper(b, start, 40, 30);
    expect(ink(paper).dots).toBeLessThan(ink(b).dots);
    const [left, right] = blank(paper);
    expect(left).toBe(0);
    expect(right).toBeCloseTo(4, 0);
  });
  it('is found from the grid, and the label then comes out whole and centred', () => {
    // At the edges of the label the grid shows 8 and 48 (the end of the head).
    const found = measure({ left: 8, right: 48, top: 0, bottom: 30 }, 40, 30, m110, 'center')!;
    expect(found).toMatchObject({ roll: 'right', x: 0, y: 0, wrongSize: false });
    const c = place(found);
    const b = drawPage(layout(), [product], m110, c, blocks);
    const paper = onPaper(b, start, 40, 30);
    expect(ink(paper).dots).toBe(ink(b).dots);
    for (const mm of blank(paper)) expect(mm).toBeGreaterThanOrEqual(1.5);
    expect(scan(paper)).toBe('2001234567893');
    // Centre marks of the test label: the same blank on both sides, none cut.
    const test = onPaper(testPage(m110, 40, 30, 'M110', c, blocks), start, 40, 30);
    expect(blank(test)).toEqual([0, 0, 0, 0]);
    expect(scan(test)).toBe('CP-1');
  });
});

describe('finding the label from the grid', () => {
  const read = (left: number, right: number, top: number, bottom: number, w = 40, h = 30) => measure({ left, right, top, bottom }, w, h, m110, 'center');
  it('names the side the roll is held on, with what remains as an offset', () => {
    expect(read(4, 44, 0, 30)).toMatchObject({ roll: 'center', x: 0, y: 0, widthMm: 40 });
    expect(read(0, 40, 0, 30)).toMatchObject({ roll: 'left', x: 0 });
    expect(read(7.5, 47.5, 0, 30)).toMatchObject({ roll: 'right', x: -0.5 });
    expect(measure({ left: 7.5, right: 47.5, top: 0, bottom: 30 }, 40, 30, m110, 'center', true)).toMatchObject({ roll: 'center', x: 3.5 });
    expect(read(0, 48, 0, 25, 50, 25)).toMatchObject({ x: 0, wrongSize: false }); // wider than the head
  });
  it('handles a print that comes out too high or too low', () => {
    expect(read(4, 44, 2, 30)!.y).toBe(2);
    expect(read(4, 44, 0, 28.5)!.y).toBe(-1.5);
  });
  it('concludes nothing when the label loaded is not the size chosen, or the readings make no sense', () => {
    expect(read(4, 44, 0, 25, 50, 25)).toMatchObject({ widthMm: 40, wrongSize: true });
    expect(read(0, 48, 0, 20, 30, 20)!.wrongSize).toBe(true);
    for (const [l, r, t, b] of [[10, 5, 0, 30], [0, 60, 0, 30], [NaN, 40, 0, 30], [0, 40, -1, 30], [0, 40, 0, 45]]) expect(read(l!, r!, t!, b!)).toBeNull();
  });
  it('corrects whatever the position: the print then fits the paper', () => {
    for (const [from, low] of [[1.2, 0], [4, 1.8], [6.3, -1.4], [8, 2.5]] as const) {
      const r = { left: from, right: from + 40, top: Math.max(0, -low), bottom: Math.min(30, 30 - low) };
      const b = drawPage(layout(), [product], m110, place(measure(r, 40, 30, m110, 'center')!), blocks);
      const paper = onPaper(b, from, 40, 30, low);
      expect(ink(paper).dots, `${from}/${low}`).toBe(ink(b).dots);
      for (const mm of blank(paper)) expect(mm).toBeGreaterThanOrEqual(1.3);
      expect(scan(paper)).toBe('2001234567893');
    }
  });
});

describe('placing labels', () => {
  it('keeps everything inside the margins, for every size, side and offset', () => {
    for (const [w, h] of [[50, 25], [40, 25], [40, 30], [30, 20], [45.5, 32]] as const)
      for (const roll of ['left', 'center', 'right'] as const)
        for (const [x, y] of [[0, 0], [1, 1], [-1.5, -1.5]] as const) {
          const c = place({ roll, x, y, margins: { top: 2, right: 1.5, bottom: 2, left: 1.5 } });
          const b = drawPage(layout({ width: w, height: h }), [product], m110, c, blocks);
          expect([b.width, b.height]).toEqual([384, Math.round(h * MM)]); // always the whole head, one label long
          const start = rollStartMm(roll, m110, w) + x;
          const paper = onPaper(b, start, w, h, -y);
          const [l, r, t, u] = blank(paper) as [number, number, number, number];
          expect(Math.min(l, r), `${w}x${h} ${roll} ${x}`).toBeGreaterThanOrEqual(1.4);
          expect(Math.min(t, u), `${w}x${h} ${roll} ${y}`).toBeGreaterThanOrEqual(1.9);
          expect(scan(paper)).toBe('2001234567893');
        }
  });
  it('refuses settings that leave no room, rather than printing half a label', () => {
    expect(() => planPage(layout(), m110, place({ margins: { top: 10, right: 10, bottom: 10, left: 10 } }))).not.toThrow();
    expect(() => planPage(layout({ height: 20 }), m110, place({ margins: { top: 10, right: 1, bottom: 10, left: 1 } }))).toThrow('no-room');
    expect(() => planPage(layout(), m110, place({ x: 25, roll: 'right' }))).not.toThrow();
    expect(() => planPage(layout({ width: 30 }), m110, place({ x: 25, roll: 'right' }))).toThrow('no-room');
  });
  it('places each size of a job with its own settings', () => {
    const asked: string[] = [];
    const { pages } = drawPages([{ layout: layout(), labels: [product] }, { layout: layout({ width: 20, height: 25, columns: 2 }), labels: [{ lines: [{ text: 'A' }] }, { lines: [{ text: 'B' }] }] }], m110, (w, h) => (asked.push(`${w}x${h}`), place({ roll: 'right' })), blocks);
    expect([asked, pages.length]).toEqual([['40x30', '42x25'], 2]);
  });
  it('keeps settings inside sensible limits', () => {
    expect(cleanCalibration({ x: 999, y: -999, margins: { top: -3, right: 50, bottom: Number.NaN, left: 2.24 } })).toEqual({ x: 25, y: -25, margins: { top: 0, right: 10, bottom: 1.5, left: 2.2 } });
  });
});

describe('test patterns', () => {
  it('the grid covers the whole head, a line every 5 mm, whatever was calibrated', () => {
    const b = gridPage(m110, 30, blocks);
    expect([b.width, b.height]).toEqual([384, 240]);
    for (let mm = 0; mm < 48; mm += 5) for (const y of [3, 100, 239]) expect(getDot(b, Math.round(mm * MM), y), `${mm}`).toBe(1);
    for (let mm = 0; mm < 30; mm += 5) for (const x of [0, 190, 383]) expect(getDot(b, x, Math.round(mm * MM)), `${mm}`).toBe(1);
  });
  it('the test label fits and scans on every size, down to 30 × 20', () => {
    for (const [w, h] of [[50, 25], [40, 25], [40, 30], [30, 20], [50, 30]] as const) {
      const b = testPage(m110, w, h, 'M110', place(), blocks);
      expect(scan(b)).toBe(w === 50 ? 'CP-TEST-1' : 'CP-1');
    }
  });
});
