import { defaultPlacement } from './calibration';
import { browserCanvas, drawPage, loadLabelFonts, pageWidthMm, type CanvasFactory, type LabelGroup, type LabelLayout } from './labelImage';
import { createBitmap, getDot } from './bitmap';
import { bluetoothSupport, type Support } from './manager';
import { profileOf } from './registry';
import { PrintError, type Bitmap, type PrinterProfile } from './types';

/**
 * Labels as a PDF of their exact size: for printers no web page can reach, such as a Bluetooth label printer on an
 * iPhone (through its own app) or an AirPrint printer. The dots are those the label printer would print, drawn by the
 * same engine with the default margins, at 203 DPI: one page per label on a roll, one page per sheet on A4.
 */
export const PDF_DPI = 203;
const PER_MM = PDF_DPI / 25.4;
const dots = (mm: number) => Math.round(mm * PER_MM);

/** A "printer" exactly as wide as the label, the label against its start: the page is the label. */
const paperOf = (widthMm: number): PrinterProfile => ({
  ...profileOf('phomemo-m110'),
  id: 'pdf',
  manufacturer: '',
  model: 'PDF',
  connections: [],
  dpi: PDF_DPI,
  printableDots: dots(widthMm),
  align: 'left',
  media: { maxWidthMm: 1000, maxHeightMm: 1000, kinds: ['gap'] },
});

/** A layout as saved (normalized): sheets of labels also say how they are laid out on A4. */
export type PaperLayout = LabelLayout & { rows?: number; gapY?: number; sheetMarginX?: number; sheetMarginY?: number };
const A4 = { width: 210, height: 297 };
const pageOf = (l: PaperLayout) =>
  l.paper === 'sheet' ? { ...A4, perPage: l.columns * (l.rows ?? 1) } : { width: pageWidthMm(l), height: l.height, perPage: l.columns };

export interface PdfPage {
  widthMm: number;
  heightMm: number;
  bitmap: Bitmap;
}

function blit(into: Bitmap, b: Bitmap, x0: number, y0: number) {
  for (let y = 0; y < b.height && y + y0 < into.height; y++)
    for (let x = 0; x < b.width && x + x0 < into.width; x++) if (getDot(b, x, y)) into.data[(y + y0) * into.rowBytes + ((x + x0) >> 3)]! |= 0x80 >> ((x + x0) & 7);
}

/** The pages of the PDF, as dots. Copies of the same label are drawn once. */
export function labelPages(groups: LabelGroup[], canvas: CanvasFactory = browserCanvas): PdfPage[] {
  const pages: PdfPage[] = [];
  for (const g of groups) {
    const l = g.layout as PaperLayout;
    const page = pageOf(l);
    const one = { ...l, paper: 'roll' as const, columns: 1 };
    const paper = paperOf(l.width);
    const drawn = new Map<object, Bitmap>();
    const cell = (label: (typeof g.labels)[number]) => {
      if (!drawn.has(label)) {
        let b: Bitmap;
        try {
          b = drawPage(one, [label], paper, defaultPlacement(paper), canvas);
        } catch (e) {
          // Margins that leave no room for the label itself: without them, as the print window does.
          if (!(e instanceof PrintError) || e.code !== 'no-room') throw e;
          b = drawPage(one, [label], paper, { ...defaultPlacement(paper), margins: { top: 0, right: 0, bottom: 0, left: 0 } }, canvas);
        }
        drawn.set(label, b);
      }
      return drawn.get(label)!;
    };
    const [mx, my] = l.paper === 'sheet' ? [l.sheetMarginX ?? 0, l.sheetMarginY ?? 0] : [0, 0];
    for (let i = 0; i < g.labels.length; i += page.perPage) {
      const bitmap = createBitmap(dots(page.width), dots(page.height));
      g.labels.slice(i, i + page.perPage).forEach((label, j) => {
        const [col, row] = [j % l.columns, Math.floor(j / l.columns)];
        blit(bitmap, cell(label), dots(mx + col * (l.width + l.gapX)), dots(my + row * (l.height + (l.gapY ?? 0))));
      });
      pages.push({ widthMm: page.width, heightMm: page.height, bitmap });
    }
  }
  return pages;
}

function png(b: Bitmap): string {
  const c = browserCanvas(b.width, b.height) as HTMLCanvasElement;
  const ctx = c.getContext('2d')!;
  const img = ctx.createImageData(b.width, b.height);
  for (let y = 0; y < b.height; y++)
    for (let x = 0; x < b.width; x++) {
      const v = getDot(b, x, y) ? 0 : 255;
      img.data.set([v, v, v, 255], (y * b.width + x) * 4);
    }
  ctx.putImageData(img, 0, 0);
  return c.toDataURL('image/png');
}

export async function labelPdf(groups: LabelGroup[], title: string): Promise<Blob> {
  await loadLabelFonts(groups);
  const pages = labelPages(groups);
  const { jsPDF } = await import('jspdf');
  let doc: InstanceType<typeof jsPDF> | null = null;
  for (const p of pages) {
    const format = [p.widthMm, p.heightMm];
    const orientation = p.widthMm > p.heightMm ? 'l' : 'p';
    if (!doc) doc = new jsPDF({ unit: 'mm', format, orientation, compress: true });
    else doc.addPage(format, orientation);
    // Exactly the page: the printer's app or AirPrint must not scale it.
    doc.addImage(png(p.bitmap), 'PNG', 0, 0, p.widthMm, p.heightMm, undefined, 'FAST');
  }
  if (!doc) throw new Error('no labels');
  doc.setProperties({ title });
  return doc.output('blob');
}

/** iPhone and iPad, whatever the browser (an iPad may say it is a Mac). */
export const isAppleMobile = () =>
  typeof navigator !== 'undefined' && (/iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1));

/** What this device can print with: shown on the printers page, and used to pick how a PDF is handed over. */
export interface PrintMethods {
  bluetooth: Support;
  ios: boolean;
  /** The PDF goes to the share sheet (printer apps, AirPrint, Files) instead of a download. */
  share: boolean;
}
export function printMethods(): PrintMethods {
  const touch = typeof matchMedia !== 'undefined' && matchMedia('(pointer: coarse)').matches;
  const share = typeof navigator !== 'undefined' && typeof navigator.canShare === 'function' && touch;
  return { bluetooth: bluetoothSupport(), ios: isAppleMobile(), share };
}

/** Hands the PDF over: share sheet on phones and tablets, download elsewhere. `false`: the browser wants another tap. */
export async function deliverPdf(file: File, share: boolean): Promise<boolean> {
  if (share && navigator.canShare?.({ files: [file] })) {
    try {
      await navigator.share({ files: [file], title: file.name });
      return true;
    } catch (e) {
      const name = (e as Error)?.name;
      if (name === 'AbortError') return true; // closed by the user
      if (name === 'NotAllowedError') return false; // too long after the tap: the page asks for another one
      throw e;
    }
  }
  const a = Object.assign(document.createElement('a'), { href: URL.createObjectURL(file), download: file.name });
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 60_000);
  return true;
}
