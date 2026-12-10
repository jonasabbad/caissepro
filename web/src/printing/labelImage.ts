import { barDots, drawBars, encodeBars, type Bars } from './barcode';
import { createBitmap, fillRect, fromRgba, placeAt } from './bitmap';
import { DEFAULT_MARGIN_MM, defaultPlacement, rollStartMm, type Placement } from './calibration';
import { PrintError, type Bitmap, type PrinterProfile } from './types';

/**
 * Draws CaissePro's stickers (same templates and same content as the browser printing in utils/labelRenderer.js) at
 * the printer's own dots. Text goes through a canvas; barcodes are drawn on the dots directly.
 */
export interface LabelLayout {
  width: number;
  height: number;
  paddingX: number;
  paddingY: number;
  fontSize: number;
  priceSize: number;
  lineSpacing: number;
  barcodeHeight: number;
  textPosition: string;
  align: string;
  paper: string;
  columns: number;
  gapX: number;
}
export interface LabelContent {
  lines: ({ role?: string; text?: string } | false | 0 | '' | null | undefined)[];
  barcodeValue?: string;
  barcodeText?: string;
  footer?: string;
}
export interface LabelGroup {
  layout: LabelLayout;
  labels: LabelContent[];
}

export const FONT = 'Arial, Helvetica, "IBM Plex Sans Arabic", "Noto Sans Arabic", sans-serif';
export const MONO = '"Courier New", Courier, monospace';
const ARABIC = /[֐-ࣿיִ-﷿ﹰ-﻿]/;
const LETTER = /[A-Za-zÀ-ɏ֐-ࣿיִ-﷿ﹰ-﻿]/;
/** Same rule as dir="auto": the first letter decides. */
export const isRtl = (s: string) => ARABIC.test(LETTER.exec(s)?.[0] ?? '');

/** Splits a text over at most `maxLines`, at spaces when possible, ending with "…" when it does not fit. */
export function wrapText(text: string, maxWidth: number, maxLines: number, measure: (s: string) => number): string[] {
  const words = text.trim().replace(/\s+/g, ' ').split(' ');
  const lines: string[] = [];
  let line = '';
  const rest = [...words];
  while (rest.length) {
    const word = rest[0]!;
    const next = line ? `${line} ${word}` : word;
    if (measure(next) <= maxWidth) {
      line = next;
      rest.shift();
    } else if (line) {
      lines.push(line);
      line = '';
    } else {
      // A word wider than the label: cut between characters.
      const chars = [...word];
      let n = chars.length - 1;
      while (n > 1 && measure(chars.slice(0, n).join('')) > maxWidth) n--;
      lines.push(chars.slice(0, Math.max(1, n)).join(''));
      rest[0] = chars.slice(Math.max(1, n)).join('');
      if (!rest[0]) rest.shift();
    }
    if (lines.length === maxLines) break;
  }
  if (line && lines.length < maxLines) {
    lines.push(line);
    line = '';
  }
  if (rest.length || line) {
    const chars = [...lines[lines.length - 1]!];
    while (chars.length && measure(`${chars.join('')}…`) > maxWidth) chars.pop();
    lines[lines.length - 1] = `${chars.join('').trimEnd()}…`;
  }
  return lines;
}

/** An area in dots, from the label's own top left corner. `right` and `bottom` are excluded. */
export interface Box {
  left: number;
  top: number;
  right: number;
  bottom: number;
}
export interface Plan {
  perMm: number;
  pageWidth: number;
  height: number;
  labelWidth: number;
  /** Where the label's top left corner is in what the printer receives (negative: beyond the head). */
  x0: number;
  y0: number;
  /** The part of the label the head can print. */
  reach: Box;
  /** The part used: what the head reaches, less the margins. */
  safe: Box;
}
/** Sizes and positions in dots, or the reason the labels cannot go to this printer. */
export function planPage(l: Pick<LabelLayout, 'width' | 'height' | 'columns' | 'gapX' | 'paper'>, p: PrinterProfile, c: Placement = defaultPlacement(p)): Plan {
  if (l.paper === 'sheet') throw new PrintError('sheet');
  const widthMm = pageWidthMm(l);
  if (widthMm > p.media.maxWidthMm + 0.01) throw new PrintError('label-too-wide');
  if (l.height > p.media.maxHeightMm) throw new PrintError('label-too-tall');
  const perMm = p.dpi / 25.4;
  const dots = (mm: number) => Math.round(mm * perMm);
  const pageWidth = dots(widthMm);
  const height = dots(l.height);
  const x0 = dots(rollStartMm(c.roll, p, widthMm) + c.x);
  const y0 = dots(c.y);
  const reach = { left: Math.max(0, -x0), top: Math.max(0, -y0), right: Math.min(pageWidth, p.printableDots - x0), bottom: Math.min(height, height - y0) };
  const safe = {
    left: Math.max(reach.left, dots(c.margins.left)),
    top: Math.max(reach.top, dots(c.margins.top)),
    right: Math.min(reach.right, pageWidth - dots(c.margins.right)),
    bottom: Math.min(reach.bottom, height - dots(c.margins.bottom)),
  };
  if (c.margins.left === c.margins.right) {
    // What the head misses on one side is left blank on the other too: the content stays on the middle of the label.
    const blank = Math.max(safe.left, pageWidth - safe.right);
    if (pageWidth - 2 * blank >= 8 * perMm) Object.assign(safe, { left: blank, right: pageWidth - blank });
  }
  if (safe.right - safe.left < 8 * perMm || safe.bottom - safe.top < 5 * perMm) throw new PrintError('no-room');
  return { perMm, pageWidth, height, labelWidth: dots(l.width), x0, y0, reach, safe };
}
/** Width of one row of the roll. */
export const pageWidthMm = (l: Pick<LabelLayout, 'width' | 'columns' | 'gapX'>) => l.columns * l.width + (l.columns - 1) * l.gapX;

type Ctx = Pick<CanvasRenderingContext2D, 'font' | 'measureText' | 'fillText' | 'textAlign' | 'direction' | 'fillStyle' | 'fillRect' | 'textBaseline' | 'getImageData' | 'save' | 'restore' | 'beginPath' | 'rect' | 'clip'>;

/** A text at its place: `y` is the baseline, `x` the left end or the middle, `width` what it measures. */
export interface TextRun {
  text: string;
  x: number;
  y: number;
  width: number;
  size: number;
  weight: 'bold' | 'normal';
  align: 'left' | 'center';
  mono: boolean;
  rtl: boolean;
}
export interface CellLayout {
  texts: TextRun[];
  /** Bars centred between `left` and `left + width`. `thin`: thinner than scanners read reliably (print window only). */
  code: { bars: Bars; dots: number; left: number; width: number; y: number; h: number; thin: boolean } | null;
  /** Where the lines of text may go; everything else is outside. */
  lines: TextRun[];
  area: Box;
}
type Cell = Pick<Plan, 'perMm' | 'height' | 'labelWidth' | 'safe'>;
const MIN_BARS_MM = [5, 3];
const fontOf = (x: Pick<TextRun, 'weight' | 'size' | 'mono'>) => `${x.weight} ${x.size}px ${x.mono ? MONO : FONT}`;

/**
 * Where everything goes on one label: the only layout of CaissePro's labels, whatever is printed on them and whatever
 * prints them. The content adapts to the label; what does not fit shrinks, then is left out, and is never cut.
 * `loose`: the print window, whose printer is unknown, prints a long barcode with thinner bars instead of refusing it.
 */
export function layoutCell(ctx: Pick<Ctx, 'font' | 'measureText'>, l: LabelLayout, label: LabelContent, cell: Cell, x0: number, dpi: number, { frameGap, loose = false }: { frameGap?: number; loose?: boolean } = {}): CellLayout {
  const { perMm, height, labelWidth, safe } = cell;
  const px = (pt: number) => (pt * dpi) / 72;
  const padX = l.paddingX * perMm;
  const padY = Math.round(l.paddingY * perMm);
  const left = Math.ceil(Math.max(x0 + padX, safe.left));
  const right = Math.floor(Math.min(x0 + labelWidth - padX, safe.right));
  const width = right - left;
  let top = Math.max(padY, safe.top);
  let bottom = Math.min(height - padY, safe.bottom);
  if (right - left < 5 * perMm || bottom - top < 4 * perMm) throw new PrintError('no-room');

  const texts: TextRun[] = [];
  const small = Math.max(5, l.fontSize - 1.5);
  const run = (text: string, y: number, size: number, weight: TextRun['weight'], align: TextRun['align'], mono: boolean, rtl: boolean): TextRun => {
    ctx.font = fontOf({ weight, size, mono });
    return { text, x: align === 'center' ? left + width / 2 : left, y, width: ctx.measureText(text).width, size, weight, align, mono, rtl };
  };
  const baseline = (y: number, size: number, lh: number) => y + (lh - size) / 2 + size * 0.82;

  if (label.footer) {
    const size = px(5.5);
    const lh = size * 1.1;
    ctx.font = fontOf({ weight: 'bold', size, mono: false });
    const [line] = wrapText(label.footer, width, 1, (s) => ctx.measureText(s).width);
    texts.push(run(line!, baseline(bottom - lh, size, lh), size, 'bold', 'center', false, isRtl(label.footer)));
    bottom -= Math.ceil(lh);
  }

  let code: CellLayout['code'] = null;
  const bars = label.barcodeValue ? encodeBars(label.barcodeValue) : null;
  let digitSize = px(small);
  if (bars && label.barcodeText) {
    ctx.font = fontOf({ weight: 'bold', size: digitSize, mono: true });
    digitSize *= Math.min(1, width / ctx.measureText(label.barcodeText).width);
  }
  const digits = bars && label.barcodeText ? Math.ceil(digitSize * 1.1) : 0;
  const below = l.textPosition === 'below';
  if (bars) {
    // Blank paper a scanner sees around the bars: up to the nearest label edge, or up to a frame drawn around them.
    const middle = left + width / 2;
    const clear = frameGap === undefined ? 2 * Math.min(middle - x0, x0 + labelWidth - middle) : width + 2 * frameGap;
    const dots = barDots(bars, clear, width, dpi);
    if (!dots && !loose) throw new PrintError('barcode-too-wide');
    const n = bars.modules.length;
    const h = Math.max(1, Math.min(Math.round(l.barcodeHeight * perMm), bottom - top - digits));
    code = { bars, dots: dots ?? Math.min(width / n, clear / (n + 2 * bars.quiet)), left, width, y: below ? top : bottom - digits - h, h, thin: !dots };
    if (below) top = code.y + h + digits;
    else bottom = code.y;
  }

  let lines = label.lines.filter((x): x is { role?: string; text: string } => !!x && !!x.text);
  let maxRows = 2;
  const layoutLines = (scale: number) => {
    let h = 0;
    const out = lines.map((x) => {
      let size = px(x.role === 'price' ? l.priceSize : x.role === 'details' ? small : l.fontSize) * scale;
      const weight: TextRun['weight'] = x.role === 'details' ? 'normal' : 'bold';
      ctx.font = fontOf({ weight, size, mono: false });
      let rows = wrapText(x.text, width, maxRows, (s) => ctx.measureText(s).width);
      if (x.role === 'price' && (rows.length > 1 || rows[0]?.endsWith('…'))) {
        // Half a price is a wrong price: it always stays whole, on one line.
        rows = [x.text.trim().replace(/\s+/g, ' ')];
        size *= width / ctx.measureText(rows[0]!).width;
      }
      const lh = size * l.lineSpacing;
      h += rows.length * lh;
      return { rows, size, weight, lh, rtl: isRtl(x.text) };
    });
    return { out, h };
  };
  // Everything must be readable, the price above all: the text shrinks a little, then the details line is left out.
  let scale = 1;
  let set = layoutLines(scale);
  const tooTall = () => set.h > bottom - top;
  const shrink = (min: number) => {
    scale = 1;
    set = layoutLines(scale);
    while (tooTall() && scale > min) set = layoutLines((scale -= 0.05));
  };
  shrink(0.7);
  if (tooTall() && lines.some((x) => x.role === 'details')) {
    lines = lines.filter((x) => x.role !== 'details');
    shrink(0.6);
  }
  // Still too much for this label: shorter bars, then one line per text, then the price alone.
  for (const min of MIN_BARS_MM) {
    if (!tooTall() || !code) break;
    const give = Math.min(Math.ceil(set.h - (bottom - top)), Math.max(0, code.h - Math.round(min * perMm)));
    code.h -= give;
    if (below) top -= give;
    else {
      code.y += give;
      bottom += give;
    }
    if (tooTall() && maxRows > 1) {
      maxRows = 1;
      shrink(0.6);
    }
  }
  // Large text on a small label: down to the smallest readable size (5 pt).
  const least = Math.min(0.6, 5 / Math.max(l.fontSize, 5));
  if (tooTall()) {
    maxRows = 1;
    shrink(least);
  }
  while (tooTall() && lines.some((x) => x.role !== 'price')) {
    const i = lines.findIndex((x) => x.role !== 'price');
    lines = lines.filter((_, j) => j !== i);
    shrink(least);
  }
  if (tooTall()) shrink(0.15);
  if (code && label.barcodeText) texts.push(run(label.barcodeText, baseline(code.y + code.h, digitSize, digitSize * 1.1), digitSize, 'bold', 'center', true, false));
  const placed: TextRun[] = [];
  let y = top;
  for (const x of set.out)
    for (const row of x.rows) {
      placed.push(run(row, baseline(y, x.size, x.lh), x.size, x.weight, l.align === 'center' ? 'center' : 'left', false, x.rtl));
      y += x.lh;
    }
  return { texts, code, lines: placed, area: { left, top, right, bottom: Math.max(top, bottom) } };
}

function drawCell(ctx: Ctx, l: LabelLayout, label: LabelContent, plan: Plan, x0: number, dpi: number, frameGap?: number) {
  const { texts, lines, code, area } = layoutCell(ctx, l, label, plan, x0, dpi, { frameGap });
  const write = (x: TextRun) => {
    ctx.font = fontOf(x);
    ctx.direction = x.rtl ? 'rtl' : 'ltr';
    ctx.textAlign = x.align;
    ctx.fillText(x.text, x.x, x.y);
  };
  texts.forEach(write);
  ctx.save();
  ctx.beginPath();
  ctx.rect(area.left, area.top, area.right - area.left, area.bottom - area.top);
  ctx.clip();
  lines.forEach(write);
  ctx.restore();
  return code;
}

/** Resolution the print window's labels are laid out at: the one of most label printers, so both prints break lines alike. */
const WINDOW_DPI = 203;
/**
 * One label for the browser's print window, where the printer is unknown: the same layout as on a label printer, with
 * the default margins, drawn as an exact picture of its size.
 */
export function windowCell(ctx: Pick<Ctx, 'font' | 'measureText'>, l: LabelLayout, label: LabelContent): CellLayout & { width: number; height: number } {
  const perMm = WINDOW_DPI / 25.4;
  const [width, height] = [Math.round(l.width * perMm), Math.round(l.height * perMm)];
  const m = Math.round(DEFAULT_MARGIN_MM * perMm);
  const cell = { perMm, height, labelWidth: width, safe: { left: m, top: m, right: width - m, bottom: height - m } };
  const lay = (x: LabelLayout) => ({ ...layoutCell(ctx, x, label, cell, 0, WINDOW_DPI, { loose: true }), width, height });
  try {
    return lay(l);
  } catch (e) {
    if (!(e instanceof PrintError)) throw e;
    return lay({ ...l, paddingX: 0, paddingY: 0 }); // margins that leave no room for the label itself
  }
}

export type CanvasFactory = (w: number, h: number) => { getContext(t: '2d', o?: object): unknown };
export const browserCanvas: CanvasFactory = (width, height) => Object.assign(document.createElement('canvas'), { width, height });

/** One row of the roll (one label, or several side by side) as the exact dots the head will print. */
export function drawPage(l: LabelLayout, labels: LabelContent[], p: PrinterProfile, c: Placement = defaultPlacement(p), canvas: CanvasFactory = browserCanvas, frameGap?: number): Bitmap {
  const plan = planPage(l, p, c);
  const ctx = canvas(plan.pageWidth, plan.height).getContext('2d', { willReadFrequently: true }) as Ctx;
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, plan.pageWidth, plan.height);
  ctx.fillStyle = '#000';
  ctx.textBaseline = 'alphabetic';
  const codes = labels.slice(0, l.columns).map((label, i) => drawCell(ctx, l, label, plan, Math.round(i * (l.width + l.gapX) * plan.perMm), p.dpi, frameGap));
  const b = fromRgba(ctx.getImageData(0, 0, plan.pageWidth, plan.height).data, plan.pageWidth, plan.height);
  for (const x of codes) if (x) drawBars(b, x.bars, x.dots, x.left, x.width, x.y, x.h);
  return placeAt(b, p.printableDots, plan.height, plan.x0, plan.y0);
}

/** Every label of a job, in order, each size at its own position. Copies of the same label are drawn once. */
export function drawPages(groups: LabelGroup[], p: PrinterProfile, place: (widthMm: number, heightMm: number) => Placement = () => defaultPlacement(p), canvas?: CanvasFactory): { pages: Bitmap[]; labels: number } {
  const pages: Bitmap[] = [];
  let labels = 0;
  for (const g of groups) {
    const ids = new Map<LabelContent, number>();
    const drawn = new Map<string, Bitmap>();
    const per = Math.max(1, g.layout.columns);
    for (let i = 0; i < g.labels.length; i += per) {
      const row = g.labels.slice(i, i + per);
      const key = row.map((x) => ids.get(x) ?? (ids.set(x, ids.size), ids.size - 1)).join(',');
      if (!drawn.has(key)) drawn.set(key, drawPage(g.layout, row, p, place(pageWidthMm(g.layout), g.layout.height), canvas));
      pages.push(drawn.get(key)!);
      labels += row.length;
    }
  }
  return { pages, labels };
}

/** Fonts used by labels must be loaded before drawing, or Arabic falls back to another face. */
export async function loadLabelFonts(groups: LabelGroup[]) {
  const text = groups.flatMap((g) => g.labels.flatMap((x) => [...x.lines.map((y) => (y && y.text) || ''), x.footer || ''])).join('');
  if (!ARABIC.test(text) || typeof document === 'undefined' || !document.fonts) return;
  await Promise.all(['bold', 'normal'].map((w) => document.fonts.load(`${w} 24px "IBM Plex Sans Arabic"`, text.slice(0, 200)))).catch(() => undefined);
}

const testLayout = (widthMm: number, heightMm: number): LabelLayout => ({ width: widthMm, height: heightMm, paddingX: 0, paddingY: 0, fontSize: 8, priceSize: 8, lineSpacing: 1.1, barcodeHeight: Math.min(9, heightMm * 0.32), textPosition: 'above', align: 'center', paper: 'roll', columns: 1, gapX: 0 });

/**
 * Test label, at the calibrated position: a frame on the margins, marks at the middle of each side and in the
 * corners, and a barcode to scan. The blank around the frame must be the same as on screen.
 */
export function testPage(p: PrinterProfile, widthMm: number, heightMm: number, name: string, c: Placement = defaultPlacement(p), canvas: CanvasFactory = browserCanvas): Bitmap {
  const layout = testLayout(widthMm, heightMm);
  const plan = planPage(layout, p, c);
  const { safe, perMm, pageWidth, height } = plan;
  const mm = (n: number) => Math.round(n * perMm);
  const line = 2;
  // The content stays clear of the frame: the same label with a little more margin on every side.
  const inner: Placement = { ...c, margins: { top: safe.top / perMm + 1, bottom: (height - safe.bottom) / perMm + 1, left: safe.left / perMm + 1.5, right: (pageWidth - safe.right) / perMm + 1.5 } };
  const draw = (code: string) => drawPage(layout, [{ lines: [{ role: 'name', text: `CaissePro · ${name}` }, { role: 'details', text: `${widthMm} × ${heightMm} mm · ${p.dpi} DPI · تجربة` }], barcodeValue: code, barcodeText: code }], p, inner, canvas, mm(1.5) - line);
  let b: Bitmap;
  try {
    b = draw('CP-TEST-1');
  } catch (e) {
    if (!(e instanceof PrintError) || e.code !== 'barcode-too-wide') throw e;
    b = draw('CP-1'); // small labels
  }
  const frame = createBitmap(pageWidth, height);
  const [x1, x2, y1, y2] = [safe.left, safe.right, safe.top, safe.bottom];
  fillRect(frame, x1, y1, x2 - x1, line);
  fillRect(frame, x1, y2 - line, x2 - x1, line);
  fillRect(frame, x1, y1, line, y2 - y1);
  fillRect(frame, x2 - line, y1, line, y2 - y1);
  // Middle of the LABEL (not of the frame): they meet the middle of each side when the print is centred.
  const [cx, cy] = [Math.round(pageWidth / 2) - 1, Math.round(height / 2) - 1];
  const tick = mm(1);
  fillRect(frame, cx, 0, line, y1 + tick);
  fillRect(frame, cx, y2 - tick, line, height - y2 + tick);
  fillRect(frame, 0, cy, x1 + tick, line);
  fillRect(frame, x2 - tick, cy, pageWidth - x2 + tick, line);
  for (const x of [x1, x2 - tick]) for (const y of [y1, y2 - tick]) fillRect(frame, x, y, tick, tick);
  const placed = placeAt(frame, p.printableDots, height, plan.x0, plan.y0);
  for (let i = 0; i < b.data.length; i++) b.data[i]! |= placed.data[i]!;
  return b;
}

/**
 * Calibration grid over the WHOLE head, without any offset or margin: a line every 5 mm with its number, a mark every
 * millimetre along the two axes. The numbers cut by the edges of the label say where the label is.
 */
export function gridPage(p: PrinterProfile, heightMm: number, canvas: CanvasFactory = browserCanvas): Bitmap {
  if (heightMm > p.media.maxHeightMm) throw new PrintError('label-too-tall');
  const perMm = p.dpi / 25.4;
  const at = (mm: number) => Math.round(mm * perMm);
  const [w, h] = [p.printableDots, at(heightMm)];
  const widthMm = w / perMm;
  // The axes run along lines of the grid close to the middle.
  const axisX = Math.round(widthMm / 10) * 5;
  const axisY = Math.round(heightMm / 10) * 5;
  const ctx = canvas(w, h).getContext('2d', { willReadFrequently: true }) as Ctx;
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, w, h);
  ctx.fillStyle = '#000';
  ctx.textBaseline = 'alphabetic';
  ctx.textAlign = 'left';
  ctx.direction = 'ltr';
  const size = 2.6 * perMm;
  ctx.font = `bold ${size}px ${FONT}`;
  // Right after its line; above the horizontal axis, and on the right of the vertical one.
  for (let mm = 0; mm < widthMm - 2; mm += 5) ctx.fillText(String(mm), at(mm) + 4, at(axisY) - at(1.2));
  for (let mm = 0; mm < heightMm - 2; mm += 5) if (mm !== axisY - 5 && mm !== axisY) ctx.fillText(String(mm), at(axisX) + at(1.4), at(mm) + size * 0.82 + 3);
  const b = fromRgba(ctx.getImageData(0, 0, w, h).data, w, h);
  for (let mm = 0; mm <= widthMm; mm++) {
    if (mm % 5 === 0) fillRect(b, at(mm), 0, mm === axisX ? 3 : 1, h);
    else fillRect(b, at(mm), at(axisY) - at(0.8), 1, at(1.6));
  }
  for (let mm = 0; mm <= heightMm; mm++) {
    if (mm % 5 === 0) fillRect(b, 0, at(mm), w, mm === axisY ? 3 : 1);
    else fillRect(b, at(axisX) - at(0.8), at(mm), at(1.6), 1);
  }
  return b;
}
