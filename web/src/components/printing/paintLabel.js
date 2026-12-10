import { getDot } from '@/printing/bitmap';

/**
 * Paints the label as it should lie on the paper: the dots sent to the printer, seen from the label's own corner. The
 * parts of the label the head cannot reach are grey, so what is on screen is what can come out.
 */
export function paintLabel(canvas, bitmap, plan) {
  const { pageWidth: w, height: h, x0, y0, reach } = plan;
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d');
  const img = ctx.createImageData(w, h);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      const out = x < reach.left || x >= reach.right || y < reach.top || y >= reach.bottom;
      img.data[i] = img.data[i + 1] = img.data[i + 2] = getDot(bitmap, x + x0, y + y0) ? 0 : out ? 222 : 255;
      img.data[i + 3] = 255;
    }
  ctx.putImageData(img, 0, 0);
}
