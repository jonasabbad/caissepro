/// <reference types="node" />
import { createHash } from 'node:crypto';
import { expect, it } from 'vitest';
import { defaultPlacement } from './calibration';
import { drawPage, type LabelLayout } from './labelImage';
import { profileOf } from './registry';
import { blocks } from '../../test/labels';

/**
 * Phone labels were set right on the real printer: whatever is done for other labels, the dots sent for these must
 * not change. Do not update these values without checking a printed phone label again.
 * (50 x 25 was updated on purpose: wider than the head, it is now centred when the head misses more on one side.)
 */
const m110 = profileOf('phomemo-m110');
const base: LabelLayout = { width: 38.5, height: 24.5, paddingX: 2, paddingY: 1, fontSize: 8, priceSize: 8, lineSpacing: 1.1, barcodeHeight: 7.5, textPosition: 'above', align: 'center', paper: 'roll', columns: 1, gapX: 2 };
const phone = (name: string, details: string) => ({ lines: [{ role: 'name', text: name }, { role: 'details', text: details }, { role: 'price', text: '15 500 DH' }], barcodeValue: '353456789012345', barcodeText: '353456789012345', footer: 'Ma boutique' });
const labels = [phone('iPhone 15 Pro Max', '256 GB - Noir · Neuf · 100%'), phone('Samsung Galaxy S24 Ultra 5G', '512 GB - Titane gris · Grade A+ · 98%'), phone('هاتف سامسونغ', '128 GB · جديد')];
const layouts: Partial<LabelLayout>[] = [{}, { width: 40, height: 30 }, { width: 50, height: 25, fontSize: 8.5, priceSize: 9.5, barcodeHeight: 7, align: 'start' }, { textPosition: 'below', height: 30 }];

it('phone labels keep the exact dots that were checked on the real printer', () => {
  const places = [defaultPlacement(m110), { ...defaultPlacement(m110), roll: 'right' as const, x: -0.5, y: 0.8 }];
  const hash = (o: Partial<LabelLayout>) => {
    const h = createHash('sha256');
    for (const label of labels) for (const place of places) h.update(drawPage({ ...base, ...o }, [label], m110, place, blocks).data);
    return h.digest('hex').slice(0, 16);
  };
  expect(layouts.map(hash)).toMatchInlineSnapshot(`
    [
      "6723d9a3ec3a2b31",
      "3b1289ed0d9eee11",
      "8ea241a7b207775e",
      "76d0eea889406468",
    ]
  `);
});
