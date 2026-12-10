import type { PrinterProfile, Roll } from './types';

/**
 * Where a label sits under the print head. Everything is drawn in the label's own millimetres and moved onto the head
 * by one rule: head = roll position + offset. Nothing here belongs to a model: the model only says where its roll
 * usually sits, the printer's owner can say otherwise (units sold under one name do not all hold the roll the same way).
 */
export interface Margins {
  top: number;
  right: number;
  bottom: number;
  left: number;
}
export interface Calibration {
  /** Millimetres; positive moves the print to the right / down. */
  x: number;
  y: number;
  /** Blank kept at each edge, whatever the template says: feeding is never exact. */
  margins: Margins;
}
export interface Placement extends Calibration {
  roll: Roll;
}
export interface Calibrated {
  roll?: Roll;
  calibrations?: Record<string, Calibration>;
}

export const DEFAULT_MARGIN_MM = 1.5;
export const MAX_OFFSET_MM = 25;
export const MAX_MARGIN_MM = 10;
export const ROLLS: Roll[] = ['left', 'center', 'right'];

export const defaultCalibration = (): Calibration => ({ x: 0, y: 0, margins: { top: DEFAULT_MARGIN_MM, right: DEFAULT_MARGIN_MM, bottom: DEFAULT_MARGIN_MM, left: DEFAULT_MARGIN_MM } });
export const defaultPlacement = (p: PrinterProfile): Placement => ({ ...defaultCalibration(), roll: p.align });

const tenth = (n: number) => Math.round(n * 10) / 10 || 0; // never -0
const within = (v: unknown, lo: number, hi: number, d: number) => (v !== '' && v !== null && Number.isFinite(Number(v)) ? tenth(Math.min(hi, Math.max(lo, Number(v)))) : d);

export function cleanCalibration(c: Partial<Calibration> | null | undefined): Calibration {
  const m = (k: keyof Margins) => within(c?.margins?.[k], 0, MAX_MARGIN_MM, DEFAULT_MARGIN_MM);
  return { x: within(c?.x, -MAX_OFFSET_MM, MAX_OFFSET_MM, 0), y: within(c?.y, -MAX_OFFSET_MM, MAX_OFFSET_MM, 0), margins: { top: m('top'), right: m('right'), bottom: m('bottom'), left: m('left') } };
}
export function cleanCalibrations(all: unknown): Record<string, Calibration> {
  const out: Record<string, Calibration> = {};
  if (all && typeof all === 'object') for (const [k, c] of Object.entries(all).slice(0, 50)) if (/^\d+(\.\d+)?x\d+(\.\d+)?$/.test(k)) out[k] = cleanCalibration(c as Calibration);
  return out;
}

/** "40x30": the size of one row of the roll, as calibrations are kept. */
export const sizeKey = (widthMm: number, heightMm: number) => `${tenth(widthMm)}x${tenth(heightMm)}`;

/**
 * The calibration of this size or, for a size never calibrated, the one of the closest width: the roll sits in the
 * printer the same way whatever is printed on it.
 */
function calibrationOf(printer: Calibrated | null | undefined, widthMm: number, heightMm: number): Calibration | undefined {
  const all = printer?.calibrations ?? {};
  const far = (key: string) => {
    const [w, h] = key.split('x').map(Number);
    return Math.abs(w! - widthMm) * 1000 + Math.abs(h! - heightMm);
  };
  return all[sizeKey(widthMm, heightMm)] ?? all[Object.keys(all).sort((a, b) => far(a) - far(b))[0]!];
}
export const placementOf = (printer: Calibrated | null | undefined, p: PrinterProfile, widthMm: number, heightMm: number): Placement => ({
  ...cleanCalibration(calibrationOf(printer, widthMm, heightMm)),
  roll: printer?.roll && ROLLS.includes(printer.roll) ? printer.roll : p.align,
});

export const headWidthMm = (p: PrinterProfile) => (p.printableDots / p.dpi) * 25.4;
/** Where the left edge of the label is on the head, before any offset. */
export const rollStartMm = (roll: Roll, p: PrinterProfile, widthMm: number) => (roll === 'left' ? 0 : roll === 'right' ? headWidthMm(p) - widthMm : (headWidthMm(p) - widthMm) / 2);

/** What is read on the printed grid at each edge of the label, in millimetres. */
export interface Readings {
  left: number;
  right: number;
  top: number;
  bottom: number;
}
const SEEN = 0.2; // an edge that cuts the grid, as opposed to a grid printed whole
export interface Measured {
  x: number;
  y: number;
  roll: Roll;
  /** Width of the label really loaded, when both its edges cut the grid. */
  widthMm: number | null;
  /** The label loaded is not the size that was chosen: nothing can be concluded from the readings. */
  wrongSize: boolean;
}

/**
 * Works out the position of the label from the grid. The grid covers the whole head, so the numbers at the edges of
 * the label ARE its position: it is measured, not adjusted by trial and error.
 * `keepRoll`: other sizes were already calibrated with the current roll position, which then must not change.
 */
export function measure(r: Readings, widthMm: number, heightMm: number, p: PrinterProfile, roll: Roll, keepRoll = false): Measured | null {
  const head = headWidthMm(p);
  const ok = [r.left, r.right, r.top, r.bottom].every((n) => Number.isFinite(n) && n >= 0) && r.right > r.left && r.bottom > r.top && r.right <= head + 1 && r.bottom <= heightMm + 1;
  if (!ok) return null;
  const cutLeft = r.left > SEEN;
  const cutRight = r.right < head - SEEN;
  const seen = cutLeft && cutRight ? tenth(r.right - r.left) : null;
  // Part of the label is beyond the head: what is visible can only be narrower than the label.
  const wrongSize = seen !== null ? Math.abs(seen - widthMm) > 1.5 : r.right - r.left > widthMm + 1.5;
  // With both edges seen, the MIDDLE of the paper: the print stays centred even if the size typed is a little off.
  const middle = seen !== null ? (r.left + r.right) / 2 : cutLeft ? r.left + widthMm / 2 : r.right - widthMm / 2;
  return { ...seat(middle, widthMm, p, roll, keepRoll), y: tenth(r.top > SEEN ? r.top : Math.min(0, r.bottom - heightMm)), widthMm: seen, wrongSize };
}

/** Roll position and offset that put the middle of a label at `middle` mm on the head. */
function seat(middle: number, widthMm: number, p: PrinterProfile, roll: Roll, keepRoll: boolean): Pick<Placement, 'x' | 'roll'> {
  const start = middle - widthMm / 2;
  const distance = (x: Roll) => Math.abs(start - rollStartMm(x, p, widthMm));
  const best = keepRoll ? roll : ROLLS.reduce((a, b) => (distance(b) < distance(a) - 0.5 ? b : a), roll);
  return { x: tenth(start - rollStartMm(best, p, widthMm)), roll: best };
}

/**
 * The same from any printed label: the blank on each side of its barcode, in millimetres. `c` is the placement it was
 * printed with; the result replaces it (it is not added to it).
 */
export function fromBlanks(left: number, right: number, widthMm: number, p: PrinterProfile, c: Placement, keepRoll = false): Pick<Placement, 'x' | 'roll'> | null {
  if (![left, right].every((n) => Number.isFinite(n) && n >= 0) || left + right >= widthMm) return null;
  return seat(rollStartMm(c.roll, p, widthMm) + c.x + widthMm / 2 + (right - left) / 2, widthMm, p, c.roll, keepRoll);
}
