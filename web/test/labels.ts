import { BarcodeFormat, BinaryBitmap, DecodeHintType, HybridBinarizer, MultiFormatReader, RGBLuminanceSource } from '@zxing/library';
import { getDot } from '../src/printing/bitmap';
import type { CanvasFactory } from '../src/printing/labelImage';
import type { Bitmap } from '../src/printing/types';

/** A canvas where each text is a solid block of its own size: enough to know where things are. */
export const blocks: CanvasFactory = (w, h) => {
  const px = new Uint8ClampedArray(w * h * 4).fill(255);
  let clip = [0, 0, w, h];
  let next = clip;
  const ctx = {
    font: '', fillStyle: '', textAlign: 'left', direction: 'ltr', textBaseline: '',
    size: () => Number(/([\d.]+)px/.exec(ctx.font)![1]),
    measureText: (s: string) => ({ width: [...s].length * ctx.size() * 0.5 }),
    fillRect(x: number, y: number, a: number, b: number) {
      const v = ctx.fillStyle === '#fff' ? 255 : 0;
      for (let j = Math.max(clip[1]!, Math.round(y)); j < Math.min(clip[3]!, Math.round(y + b)); j++) for (let i = Math.max(clip[0]!, Math.round(x)); i < Math.min(clip[2]!, Math.round(x + a)); i++) px.set([v, v, v, 255], (j * w + i) * 4);
    },
    fillText(s: string, x: number, y: number) {
      const { width } = ctx.measureText(s);
      ctx.fillRect(ctx.textAlign === 'center' ? x - width / 2 : x, y - ctx.size() * 0.75, width, ctx.size() * 0.75);
    },
    save: () => undefined, beginPath: () => undefined,
    restore: () => void (clip = [0, 0, w, h]),
    rect: (x: number, y: number, a: number, b: number) => void (next = [x, y, x + a, y + b].map(Math.round)),
    clip: () => void (clip = next),
    getImageData: () => ({ data: px }),
  };
  return { getContext: () => ctx };
};

/** Reads a barcode back from the very dots sent to the printer. */
export function scan(b: Bitmap): string {
  const lum = new Uint8ClampedArray(b.width * b.height);
  for (let y = 0; y < b.height; y++) for (let x = 0; x < b.width; x++) lum[y * b.width + x] = getDot(b, x, y) ? 0 : 255;
  const reader = new MultiFormatReader();
  reader.setHints(new Map<DecodeHintType, unknown>([[DecodeHintType.POSSIBLE_FORMATS, [BarcodeFormat.EAN_13, BarcodeFormat.CODE_128]], [DecodeHintType.TRY_HARDER, true]]));
  return reader.decode(new BinaryBitmap(new HybridBinarizer(new RGBLuminanceSource(lum, b.width, b.height)))).getText();
}
