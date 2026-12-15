import { jsPDF } from 'jspdf';
import { browserCanvas, windowCell, loadLabelFonts, FONT, MONO } from '@/printing/labelImage';
import { normalizeLayout, pageOf } from './labelRenderer';

// Use the browser for text shaping (including Arabic), but keep barcode edges vector sharp.
function artwork(label, layout, alias) {
  const canvas = browserCanvas(1, 1);
  const ctx = canvas.getContext('2d');
  const { width, height, texts, lines, code, area } = windowCell(ctx, layout, label);
  if (code?.thin || (label.barcodeValue && !code)) throw new Error('barcode-too-wide');
  canvas.width = width * 2;
  canvas.height = height * 2;
  ctx.scale(2, 2);
  ctx.fillStyle = 'white';
  ctx.fillRect(0, 0, width, height);
  ctx.fillStyle = 'black';
  function write(run) {
    ctx.font = `${run.weight} ${run.size}px ${run.mono ? MONO : FONT}`;
    ctx.direction = run.rtl ? 'rtl' : 'ltr';
    ctx.textAlign = run.align;
    ctx.fillText(run.text, run.x, run.y);
  }
  texts.forEach(write);
  ctx.beginPath();
  ctx.rect(area.left, area.top, area.right - area.left, area.bottom - area.top);
  ctx.clip();
  lines.forEach(write);
  const png = canvas.toDataURL('image/png');
  canvas.width = canvas.height = 0;
  const sx = layout.width / width, sy = layout.height / height;
  return (pdf, x, y) => {
    pdf.addImage(png, 'PNG', x, y, layout.width, layout.height, alias, 'FAST');
    if (!code) return;
    const modules = code.bars.modules;
    const start = code.left + Math.round((code.width - modules.length * code.dots) / 2);
    pdf.setFillColor(0);
    for (const run of modules.matchAll(/1+/g)) {
      pdf.rect(x + (start + run.index * code.dots) * sx, y + code.y * sy, run[0].length * code.dots * sx, code.h * sy, 'F');
    }
  };
}

export async function labelPdf(groups, draw = artwork) {
  await loadLabelFonts(groups);
  let pdf;
  let serial = 0;
  for (const group of groups) {
    const l = normalizeLayout(group.layout);
    const { width, height, perPage } = pageOf(l);
    const format = [width, height];
    const orientation = width > height ? 'landscape' : 'portrait';
    const cache = new Map();
    group.labels.forEach((label, i) => {
      const slot = i % perPage;
      if (!slot) {
        if (pdf) pdf.addPage(format, orientation);
        else pdf = new jsPDF({ unit: 'mm', format, orientation, compress: true });
      }
      const sheet = l.paper === 'sheet';
      const x = (sheet ? l.sheetMarginX : 0) + (slot % l.columns) * (l.width + l.gapX);
      const y = (sheet ? l.sheetMarginY : 0) + Math.floor(slot / l.columns) * (l.height + l.gapY);
      if (x < 0 || y < 0 || x + l.width > width + 1e-6 || y + l.height > height + 1e-6) throw new Error('no-room');
      if (!cache.has(label)) cache.set(label, draw(label, l, 'label-' + serial++));
      cache.get(label)(pdf, x, y);
    });
  }
  return pdf;
}
