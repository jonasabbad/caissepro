import type { Bitmap } from './types';

export function createBitmap(width: number, height: number): Bitmap {
  const rowBytes = Math.ceil(width / 8);
  return { width, height, rowBytes, data: new Uint8Array(rowBytes * height) };
}

export const getDot = (b: Bitmap, x: number, y: number): 0 | 1 =>
  x < 0 || y < 0 || x >= b.width || y >= b.height ? 0 : (((b.data[y * b.rowBytes + (x >> 3)]! >> (7 - (x & 7))) & 1) as 0 | 1);

export function fillRect(b: Bitmap, x: number, y: number, w: number, h: number, black = true) {
  const x1 = Math.min(b.width, x + w);
  const y1 = Math.min(b.height, y + h);
  for (let j = Math.max(0, y); j < y1; j++)
    for (let i = Math.max(0, x); i < x1; i++) {
      const at = j * b.rowBytes + (i >> 3);
      const bit = 0x80 >> (i & 7);
      if (black) b.data[at]! |= bit;
      else b.data[at]! &= ~bit;
    }
}

/**
 * Canvas pixels → dots, by a plain threshold: text and codes must have hard edges (no dithering). A dot is black when
 * the pixel is darker than `threshold`; transparent pixels are paper.
 */
export function fromRgba(rgba: Uint8ClampedArray, width: number, height: number, threshold = 150): Bitmap {
  const b = createBitmap(width, height);
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4;
      const a = rgba[i + 3]! / 255;
      const lum = (0.299 * rgba[i]! + 0.587 * rgba[i + 1]! + 0.114 * rgba[i + 2]!) * a + 255 * (1 - a);
      if (lum < threshold) b.data[y * b.rowBytes + (x >> 3)]! |= 0x80 >> (x & 7);
    }
  return b;
}

/** The label drawn at (x0, y0) of what the printer receives; whatever falls outside is left out. */
export function placeAt(label: Bitmap, width: number, height: number, x0: number, y0: number): Bitmap {
  const out = createBitmap(width, height);
  for (let y = Math.max(0, -y0); y < label.height && y + y0 < height; y++)
    for (let x = Math.max(0, -x0); x < label.width && x + x0 < width; x++)
      if (getDot(label, x, y)) out.data[(y + y0) * out.rowBytes + ((x + x0) >> 3)]! |= 0x80 >> ((x + x0) & 7);
  return out;
}
