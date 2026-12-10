import JsBarcode from 'jsbarcode';
import { fillRect } from './bitmap';
import type { Bitmap } from './types';

/** Narrowest bar that scanners and phones read reliably, and blank margin each side, in bars (GS1 / ISO 15417). */
const MIN_BAR_MM = 0.24;
const MAX_BAR_MM = 0.5;

export interface Bars {
  /** '1' = black bar, '0' = space. */
  modules: string;
  quiet: number;
}

const isEan13 = (v: string) => /^\d{13}$/.test(v) && (10 - ([...v.slice(0, 12)].reduce((s, d, i) => s + Number(d) * (i % 2 ? 3 : 1), 0) % 10)) % 10 === Number(v[12]);

/** Same symbologies as the browser labels (utils/barcode.js): EAN-13 for a valid one, Code 128 otherwise. */
export function encodeBars(value: string): Bars | null {
  const ean = isEan13(value);
  const out: { encodings?: { data: string }[] } = {};
  try {
    JsBarcode(out, value, { format: ean ? 'EAN13' : 'CODE128', flat: true });
  } catch {
    return null; // a value Code 128 cannot hold: printed as text only
  }
  const modules = (out.encodings ?? []).map((e) => e.data).join('');
  return modules ? { modules, quiet: ean ? 11 : 10 } : null;
}

/**
 * Width of one bar in whole dots: bars that fall between dots come out uneven and do not scan. Null when the code
 * cannot fit the label with its blank margins at a readable size.
 */
export function barDots(bars: Bars, labelDots: number, usableDots: number, dpi: number): number | null {
  const n = bars.modules.length;
  const perMm = dpi / 25.4;
  const min = Math.ceil(MIN_BAR_MM * perMm);
  const max = Math.max(min, Math.floor(MAX_BAR_MM * perMm));
  const fit = Math.min(Math.floor(labelDots / (n + 2 * bars.quiet)), Math.floor(usableDots / n));
  return fit < min ? null : Math.min(max, fit);
}

/** Draws the bars centred between x0 and x0 + width, straight on the dots (never through a scaled picture). */
export function drawBars(b: Bitmap, bars: Bars, dots: number, x0: number, width: number, y: number, height: number) {
  const total = bars.modules.length * dots;
  let x = x0 + Math.round((width - total) / 2);
  fillRect(b, x0, y, width, height, false);
  for (const m of bars.modules) {
    if (m === '1') fillRect(b, x, y, dots, height);
    x += dots;
  }
}
