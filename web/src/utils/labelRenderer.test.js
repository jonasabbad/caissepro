import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { renderLabelsDocument } from './labelRenderer';

describe('phone labels in the print window', () => {
  it('keep the exact page they had', () => {
    const phone = { lines: [{ role: 'name', text: 'iPhone 15 Pro Max' }, { role: 'details', text: '256 GB - Noir · 100%' }, { role: 'price', text: '15 500 DH' }], barcodeSvg: '<svg></svg>', barcodeValue: '353456789012345', barcodeText: '353456789012345', footer: 'Ma boutique' };
    const layout = { width: 38.5, height: 24.5, fontSize: 8, priceSize: 8, barcodeHeight: 7.5, align: 'center' };
    const html = renderLabelsDocument([{ layout, labels: [phone, phone] }], { lang: 'fr' });
    expect(createHash('sha256').update(html.replace(/\r\n/g, '\n')).digest('hex').slice(0, 16)).toMatchInlineSnapshot(`"1f157c343dce7053"`);
  });
});
