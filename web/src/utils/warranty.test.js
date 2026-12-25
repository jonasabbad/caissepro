import { beforeAll, describe, expect, it } from 'vitest';
import { i18n, loadLocale } from '@/i18n';
import { receiptHtml } from '@/utils/receipt';
import { cartWarranty, saleWarranty, warrantyFields, warrantyLength, warrantyLines, withSaleWarranties } from '@/utils/warranty';

const as = (locale, fn) => {
  const was = i18n.global.locale.value;
  i18n.global.locale.value = locale;
  try {
    return fn();
  } finally {
    i18n.global.locale.value = was;
  }
};
const sold = { warrantyValue: 12, warrantyUnit: 'month', warrantyExpiresAt: '2027-12-16T12:00:00.000Z' };

describe('warranty wording', () => {
  beforeAll(async () => {
    await loadLocale('en');
    await loadLocale('ar');
  });

  it('reads the length in each language, with its plural', () => {
    expect(as('fr', () => [warrantyLength(1, 'year'), warrantyLength(2, 'year'), warrantyLength(12, 'month'), warrantyLength(90, 'day')])).toEqual(['1 an', '2 ans', '12 mois', '90 jours']);
    expect(as('en', () => [warrantyLength(1, 'month'), warrantyLength(12, 'month'), warrantyLength(1, 'day')])).toEqual(['1 month', '12 months', '1 day']);
    const t = (k, n) => i18n.global.t(k, n, { locale: 'ar' });
    expect([warrantyLength(3, 'month', t, 'ar'), warrantyLength(12, 'month', t, 'ar'), warrantyLength(2, 'year', t, 'ar')]).toEqual(['3 أشهر', '12 شهرًا', '2 سنوات']);
  });

  it('gives the receipt lines of a sale line, none without a warranty', () => {
    expect(as('fr', () => warrantyLines(saleWarranty(sold)))).toEqual(['Garantie : 12 mois', "Valable jusqu'au : 16/12/2027"]);
    expect(as('en', () => warrantyLines(saleWarranty(sold)))).toEqual(['Warranty: 12 months', 'Valid until: 16/12/2027']);
    // A reservation not handed over yet: the length only.
    expect(as('fr', () => warrantyLines(saleWarranty({ ...sold, warrantyExpiresAt: null })))).toEqual(['Garantie : 12 mois']);
    expect(saleWarranty({ warrantyValue: null, warrantyUnit: null })).toBeNull();
    expect(warrantyLines(null)).toEqual([]);
  });

  it('matches each POS line to its saved sale line (product, box or piece, device)', () => {
    const lines = withSaleWarranties(
      [{ productId: 'p1' }, { productId: 'p1', saleMode: 'pack' }, { soldUnitId: 'u1' }, { productId: 'p2' }],
      [
        { productId: 'p1', saleMode: 'pack', warrantyValue: 6, warrantyUnit: 'month' },
        { productId: 'p1', saleMode: 'unit', ...sold },
        { productId: null, soldUnitId: 'u1', warrantyValue: 90, warrantyUnit: 'day', warrantyExpiresAt: '2027-03-16T12:00:00.000Z' },
        { productId: 'p2', warrantyValue: null, warrantyUnit: null },
      ],
    );
    expect(lines.map((l) => l.warranty && `${l.warranty.value} ${l.warranty.unit}`)).toEqual(['12 month', '6 month', '90 day', null]);
  });

  it('prints under the item on the thermal receipt, and only there', () => {
    const html = as('fr', () =>
      receiptHtml({
        storeName: 'Boutique',
        transactionNumber: 'T-1',
        items: [
          { name: 'Samsung Galaxy A07 – 128 Go', quantity: 1, unitPrice: 1900, total: 1900, warranty: saleWarranty(sold) },
          { name: 'Câble', quantity: 1, unitPrice: 25, total: 25, warranty: null },
        ],
        subtotal: 1925,
        tax: 0,
        total: 1925,
        amountPaid: 1925,
        change: 0,
        paymentMethod: 'cash',
      }),
    );
    const rows = html.split('<tr>');
    const galaxy = rows.find((r) => r.includes('Samsung'));
    expect(galaxy).toContain('Garantie : 12 mois');
    expect(galaxy).toContain('Valable jusqu&#39;au : 16/12/2027'); // escaped in the HTML
    expect(rows.find((r) => r.includes('Câble'))).not.toContain('Garantie');
  });
});

describe('warranty on a cart line', () => {
  it('shows the product or device warranty, and nothing without one', () => {
    expect(cartWarranty({ warrantyValue: 12, warrantyUnit: 'month' })).toEqual({ value: 12, unit: 'month' });
    expect(cartWarranty({ warrantyValue: '2', warrantyUnit: 'year' })).toEqual({ value: 2, unit: 'year' });
    // No warranty, half set, or unknown unit: nothing.
    for (const p of [{}, { warrantyValue: null, warrantyUnit: null }, { warrantyValue: 12 }, { warrantyUnit: 'month' }, { warrantyValue: 0, warrantyUnit: 'month' }, { warrantyValue: 3, warrantyUnit: 'week' }, null, undefined])
      expect(cartWarranty(p)).toBeNull();
    // IMEI devices: their days, only when the warranty is on (as the server records it).
    expect(warrantyFields({ hasWarranty: true, warrantyDays: 90 })).toEqual({ warrantyValue: 90, warrantyUnit: 'day' });
    expect(warrantyFields({ hasWarranty: false, warrantyDays: 90 })).toEqual({ warrantyValue: null, warrantyUnit: null });
    expect(warrantyFields({ hasWarranty: true, warrantyDays: null })).toEqual({ warrantyValue: null, warrantyUnit: null });
  });
});
