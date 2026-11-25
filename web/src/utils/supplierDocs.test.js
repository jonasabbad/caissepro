import { describe, expect, it } from 'vitest';
import { invoiceLineGroups } from './supplierDocs';
import { categoryLabel, categoryPdfTable } from './reportCategories';

const line = (productName, quantity, lineTotal, category) => ({ id: productName, productName, quantity, lineTotal: String(lineTotal), category });

describe('supplier invoice: phones and devices grouped together', () => {
  it('puts every phone and device in one group with one subtotal; the groups add up to the subtotal', () => {
    const items = [
      line('Apple iPhone 15', 2, 12000, '__devices__'),
      line('Câble USB-C', 20, 240, 'products'),
      line('Lenovo ThinkPad E14', 1, 4500, '__devices__'),
    ];
    const groups = invoiceLineGroups(items);
    expect(groups.map((g) => [g.key, g.items.map((i) => i.productName), g.quantity, g.subtotal])).toEqual([
      ['devices', ['Apple iPhone 15', 'Lenovo ThinkPad E14'], 3, 16500],
      ['products', ['Câble USB-C'], 20, 240],
    ]);
    expect(groups.reduce((s, g) => s + g.subtotal, 0)).toBe(16740);
  });

  it('an invoice without phones or devices is one group', () => {
    expect(invoiceLineGroups([line('Coque', 5, 50, 'products')]).map((g) => g.key)).toEqual(['products']);
  });
});

describe('report categories', () => {
  const t = (k) => k;
  it('names the combined row and keeps the adjustment row in the PDF', () => {
    expect(categoryLabel({ key: '__devices__' }, t)).toBe('reports.categories.devices');
    expect(categoryLabel({ key: 'abc', name: 'Accessoires' }, t)).toBe('Accessoires');
    const table = categoryPdfTable({ byCategory: [{ key: '__devices__', quantity: 3, amount: 9000 }], categoryAdjustment: -100 }, t, String);
    expect(table.rows).toEqual([['reports.categories.devices', '3', '9000'], ['reports.categories.adjustment', '', '-100']]);
  });
});
