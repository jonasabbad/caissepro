import { expect, it } from 'vitest';
import { labelPdf } from './labelPdf';

it('keeps exact roll sizes, sheet margins, gaps and copy order across mixed pages', async () => {
  const positions = [];
  const draw = () => (pdf, x, y) => positions.push([pdf.getNumberOfPages(), x, y]);
  const label = { lines: [] };
  const pdf = await labelPdf([
    { layout: { width: 38.5, height: 24.5 }, labels: [label] },
    { layout: { paper: 'sheet', columns: 2, rows: 2 }, labels: Array(5).fill(label) },
    { layout: { columns: 2, width: 30, height: 10 }, labels: [label, label] },
  ], draw);
  expect(positions).toEqual([[1,0,0],[2,7,10],[2,59,10],[2,7,37],[2,59,37],[3,7,10],[4,0,0],[4,32,0]]);
  for (const [index, w, h] of [[1,38.5,24.5],[2,210,297],[3,210,297],[4,62,10]]) {
    pdf.setPage(index);
    expect(pdf.internal.pageSize.getWidth()).toBeCloseTo(w);
    expect(pdf.internal.pageSize.getHeight()).toBeCloseTo(h);
  }
});

it('rejects cells outside the sheet', async () => {
  await expect(labelPdf([{ layout: { paper: 'sheet', width: 210 }, labels: [{ lines: [] }] }], () => () => {})).rejects.toThrow('no-room');
});
