import { describe, expect, it, vi } from 'vitest';
import { BarcodeFormat, BinaryBitmap, DecodeHintType, HybridBinarizer, MultiFormatReader, RGBLuminanceSource } from '@zxing/library';
import { createBitmap, fillRect, fromRgba, getDot, placeAt } from './bitmap';
import { barDots, drawBars, encodeBars } from './barcode';
import { isRtl, planPage, wrapText, type LabelLayout } from './labelImage';
import { phomemoM110 } from './protocols/phomemoM110';
import { checkProfile, profileOf, profiles, protocolOf } from './registry';
import type { Bitmap } from './types';

const m110 = profileOf('phomemo-m110');
const hex = (b: Uint8Array) => [...b].map((x) => x.toString(16).padStart(2, '0')).join(' ');
const layout = (o: Partial<LabelLayout> = {}): LabelLayout => ({ width: 50, height: 25, paddingX: 2, paddingY: 1, fontSize: 8.5, priceSize: 9.5, lineSpacing: 1.1, barcodeHeight: 7, textPosition: 'above', align: 'start', paper: 'roll', columns: 1, gapX: 2, ...o });

/** Reads a barcode back from the very dots sent to the printer. */
function scan(b: Bitmap): string {
  const lum = new Uint8ClampedArray(b.width * b.height);
  for (let y = 0; y < b.height; y++) for (let x = 0; x < b.width; x++) lum[y * b.width + x] = getDot(b, x, y) ? 0 : 255;
  const reader = new MultiFormatReader();
  reader.setHints(new Map<DecodeHintType, unknown>([[DecodeHintType.POSSIBLE_FORMATS, [BarcodeFormat.EAN_13, BarcodeFormat.CODE_128]], [DecodeHintType.TRY_HARDER, true]]));
  return reader.decode(new BinaryBitmap(new HybridBinarizer(new RGBLuminanceSource(lum, b.width, b.height)))).getText();
}

describe('bitmap', () => {
  it('packs dots most significant bit first, rows padded to whole bytes', () => {
    const b = createBitmap(10, 2);
    fillRect(b, 0, 0, 1, 1);
    fillRect(b, 9, 1, 5, 5);
    expect([b.rowBytes, hex(b.data)]).toEqual([2, '80 00 00 40']);
    fillRect(b, 0, 0, 10, 2, false);
    expect(hex(b.data)).toBe('00 00 00 00');
  });
  it('turns pixels into dots by a plain threshold; transparent is paper', () => {
    const px = new Uint8ClampedArray([0, 0, 0, 255, 255, 255, 255, 255, 0, 0, 0, 0, 100, 100, 100, 255]);
    expect(hex(fromRgba(px, 4, 1).data)).toBe('90');
  });
  it('moves a label to its place on the head; what falls outside is left out', () => {
    const b = createBitmap(4, 1);
    fillRect(b, 0, 0, 4, 1);
    expect([2, 0, 6, -2].map((x) => hex(placeAt(b, 8, 1, x, 0).data))).toEqual(['3c', 'f0', '03', 'c0']);
    expect(hex(placeAt(b, 8, 3, 0, 1).data)).toBe('00 f0 00');
    expect(hex(placeAt(b, 8, 1, 0, -1).data)).toBe('00');
  });
});

describe('barcodes', () => {
  const widths = (mm: number, inner = mm - 4) => [Math.round((mm * 203) / 25.4), Math.floor((Math.min(inner, 48) * 203) / 25.4)] as const;
  it('uses whole dots per bar and reads back exactly, for an IMEI and an EAN-13', () => {
    for (const [value, mm] of [['353456789012345', 50], ['353456789012345', 40], ['2001234567893', 40], ['2001234567893', 30], ['PRD-MXG4-1', 50]] as const) {
      const bars = encodeBars(value)!;
      const [label, usable] = widths(mm);
      const dots = barDots(bars, label, usable, 203)!;
      expect(dots).toBeGreaterThanOrEqual(2);
      const b = createBitmap(label, 60);
      fillRect(b, 0, 0, label, 60); // anything behind is cleared
      fillRect(b, 0, 0, label, 60, false);
      drawBars(b, bars, dots, Math.round((label - usable) / 2), usable, 5, 50);
      expect(scan(b)).toBe(value);
    }
  });
  it('says when a code cannot fit at a readable size instead of printing it', () => {
    const [label, usable] = widths(30);
    expect(barDots(encodeBars('353456789012345')!, label, usable, 203)).toBeNull();
    // At 300 DPI the same bar takes more dots.
    expect(barDots(encodeBars('2001234567893')!, 590, 543, 300)).toBe(5);
  });
  it('gives up quietly on a value no barcode can hold', () => {
    expect(encodeBars('هاتف')).toBeNull();
  });
});

describe('label layout', () => {
  const measure = (s: string) => [...s].length * 10;
  it('wraps at spaces, cuts long words, ends with … when it does not fit', () => {
    expect(wrapText('Coque silicone', 200, 2, measure)).toEqual(['Coque silicone']);
    expect(wrapText('Coque silicone iPhone', 90, 2, measure)).toEqual(['Coque', 'silicone…']);
    expect(wrapText('ABCDEFGHIJ', 40, 3, measure)).toEqual(['ABCD', 'EFGH', 'IJ']);
    expect(wrapText('A'.repeat(50), 40, 2, measure)).toEqual(['AAAA', 'AAA…']);
    expect(wrapText('  ', 40, 2, measure)).toEqual([]);
  });
  it('takes the direction of a text from its first letter', () => {
    expect([isRtl('غلاف iPhone'), isRtl('iPhone غلاف'), isRtl('15 هاتف'), isRtl('49 DH')]).toEqual([true, false, true, false]);
  });
  it('knows what the head cannot reach, and refuses what cannot go to this printer', () => {
    expect(planPage(layout(), m110)).toMatchObject({ pageWidth: 400, height: 200, x0: -8, reach: { left: 8, right: 392 } });
    expect(planPage(layout({ width: 40 }), m110)).toMatchObject({ pageWidth: 320, x0: 32, reach: { left: 0, right: 320 } });
    const code = (l: LabelLayout) => {
      try {
        planPage(l, m110);
      } catch (e) {
        return (e as { code: string }).code;
      }
    };
    expect([code(layout({ width: 58 })), code(layout({ width: 40, columns: 2 })), code(layout({ height: 150 })), code(layout({ paper: 'sheet' }))]).toEqual(['label-too-wide', 'label-too-wide', 'label-too-tall', 'sheet']);
  });
});

describe('Phomemo M110 protocol', () => {
  it('sends settings, image size, image, end mark — byte for byte', () => {
    const b = createBitmap(384, 200);
    const steps = phomemoM110.encode(b, { density: 13, speed: 5, media: 'gap' });
    expect(steps.map((s) => [s.phase, s.bytes.length > 20 ? s.bytes.length : hex(s.bytes)])).toEqual([
      ['setup', '1b 4e 0d 05'],
      ['setup', '1b 4e 04 0d'],
      ['setup', '1f 11 0a'],
      ['data', '1d 76 30 00 30 00 c8 00'],
      ['data', 48 * 200],
      ['data', '1f f0 05 00 1f f0 03 00'],
    ]);
  });
  it('writes heights over 255 lines on two bytes and never leaves the allowed settings', () => {
    const steps = phomemoM110.encode(createBitmap(384, 640), { density: 99, speed: 0, media: 'continuous' });
    expect([hex(steps[0]!.bytes), hex(steps[1]!.bytes), hex(steps[2]!.bytes), hex(steps[3]!.bytes)]).toEqual(['1b 4e 0d 01', '1b 4e 04 0f', '1f 11 0b', '1d 76 30 00 30 00 80 02']);
  });
  it('reads replies, even split or stuck together, and ignores the rest', () => {
    const p = (...b: number[]) => phomemoM110.parse(Uint8Array.from(b));
    expect(p(0x1a, 0x0f, 0x0c).events).toEqual([{ type: 'finished' }]);
    expect(p(0x1a, 0x0b, 0xb8).events).toEqual([{ type: 'refused' }]);
    expect(p(0x01, 0x1a, 0x04, 0x55, 0x1a, 0x06, 0x88, 0x1a, 0x0f, 0x0c).events).toEqual([{ type: 'battery', percent: 85 }, { type: 'paper', ok: false }, { type: 'finished' }]);
    const split = p(0x1a, 0x05, 0x98, 0x1a, 0x0f);
    expect(split.events).toEqual([{ type: 'cover', open: true }]);
    expect(phomemoM110.parse(Uint8Array.from([...split.rest, 0x0c])).events).toEqual([{ type: 'finished' }]);
    expect(p(0x1a, 0x07, 1, 2, 3).events).toEqual([{ type: 'firmware', value: '1.2.3' }]);
    expect(p(0x1a, 0x77, 0x1a, 0x04, 0xa1).events).toEqual([{ type: 'battery', percent: 10 }]);
  });
});

describe('printer models', () => {
  it('are all valid, with a known protocol', () => {
    expect(profiles().length).toBeGreaterThan(0);
    for (const p of profiles()) {
      expect(checkProfile(p), p.id).toEqual([]);
      expect(protocolOf(p).id).toBe(p.protocol);
    }
    expect(new Set(profiles().map((p) => p.id)).size).toBe(profiles().length);
  });
  it('are called tested only when real labels were checked on that very model', () => {
    expect(profiles().filter((p) => p.status === 'tested').map((p) => p.id)).toEqual(['phomemo-m110']);
  });
  it('are refused when incomplete, and never guessed', () => {
    expect(checkProfile({ ...m110, protocol: 'x', printableDots: 383, density: { min: 5, max: 9, default: 1 } })).toHaveLength(3);
    expect(() => profileOf('D30')).toThrow('D30');
    vi.restoreAllMocks();
  });
});
