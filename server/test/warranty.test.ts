import { describe, expect, it } from 'vitest';
import { newTenant } from './helpers.js';
import { warrantyEnd } from '../src/lib/warranty.js';

const day = (d: Date | string | null) => (d ? new Date(d).toISOString().slice(0, 10) : null);
const CASA = 'Africa/Casablanca';

describe('warranty end date', () => {
  it('adds days, months and years on the calendar, from the sale day on the business clock', () => {
    const sale = new Date('2026-12-16T10:00:00Z');
    expect(day(warrantyEnd(sale, { value: 12, unit: 'month' }, CASA))).toBe('2027-12-16');
    expect(day(warrantyEnd(sale, { value: 2, unit: 'year' }, CASA))).toBe('2028-12-16');
    expect(day(warrantyEnd(sale, { value: 90, unit: 'day' }, CASA))).toBe('2027-03-16');
    expect(day(warrantyEnd(sale, { value: 3, unit: 'month' }, CASA))).toBe('2027-03-16');
    // A month later than a 31st: the last day of the shorter month (leap years too).
    expect(day(warrantyEnd(new Date('2027-01-31T10:00:00Z'), { value: 1, unit: 'month' }, CASA))).toBe('2027-02-28');
    expect(day(warrantyEnd(new Date('2028-01-31T10:00:00Z'), { value: 1, unit: 'month' }, CASA))).toBe('2028-02-29');
    // 23:30 UTC on 31/12 is already 1 January in Casablanca (UTC+1): the shop's day counts.
    expect(day(warrantyEnd(new Date('2026-12-31T23:30:00Z'), { value: 6, unit: 'month' }, CASA))).toBe('2027-07-01');
    expect(warrantyEnd(sale, { value: 1, unit: 'year' }, CASA).getUTCHours()).toBe(12); // reads as the same day anywhere
  });
});

describe('product warranty', () => {
  it('is optional on a product, given as days / months / years, and both parts go together', async () => {
    const { api } = await newTenant();
    const none = (await api.post('/products', { name: 'Câble', costPrice: 1, retailPrice: 2 })).body.data.product;
    expect([none.warrantyValue, none.warrantyUnit]).toEqual([null, null]);
    const p = (await api.post('/products', { name: 'Samsung Galaxy A07 – 128 Go', costPrice: 1500, retailPrice: 1900, warrantyValue: 12, warrantyUnit: 'month' })).body.data.product;
    expect([p.warrantyValue, p.warrantyUnit]).toEqual([12, 'month']);
    expect((await api.post('/products', { name: 'X', costPrice: 1, retailPrice: 2, warrantyValue: 12 })).status).toBe(400);
    expect((await api.post('/products', { name: 'X', costPrice: 1, retailPrice: 2, warrantyValue: 11, warrantyUnit: 'year' })).status).toBe(400);
    expect((await api.post('/products', { name: 'X', costPrice: 1, retailPrice: 2, warrantyValue: 1, warrantyUnit: 'week' })).status).toBe(400);
    // Changed, then removed.
    let u = (await api.put(`/products/${p.id}`, { warrantyValue: 2, warrantyUnit: 'year' })).body.data.product;
    expect([u.warrantyValue, u.warrantyUnit]).toEqual([2, 'year']);
    u = (await api.put(`/products/${p.id}`, { warrantyValue: null, warrantyUnit: null })).body.data.product;
    expect([u.warrantyValue, u.warrantyUnit]).toEqual([null, null]);
    // Other edits leave it alone.
    await api.put(`/products/${p.id}`, { warrantyValue: 6, warrantyUnit: 'month' });
    u = (await api.put(`/products/${p.id}`, { name: 'Samsung Galaxy A07' })).body.data.product;
    expect([u.warrantyValue, u.warrantyUnit]).toEqual([6, 'month']);
  });
});

describe('warranty on sales', () => {
  async function setup() {
    const t = await newTenant();
    const galaxy = (await t.api.post('/products', { name: 'Samsung Galaxy A07 – 128 Go', costPrice: 1500, retailPrice: 1900, stockQuantity: 5, warrantyValue: 12, warrantyUnit: 'month' })).body.data.product;
    const charger = (await t.api.post('/products', { name: 'Chargeur 25W', costPrice: 50, retailPrice: 120, stockQuantity: 5, warrantyValue: 3, warrantyUnit: 'month' })).body.data.product;
    const cable = (await t.api.post('/products', { name: 'Câble', costPrice: 5, retailPrice: 25, stockQuantity: 5 })).body.data.product;
    const phone = (await t.api.post('/phone-seller/sold-units', { brand: 'Apple', model: 'iPhone 11', storage: '64 GB', condition: 'grade_a', imei: '490154203237518', purchasePrice: 2000, salePrice: 2600, hasWarranty: true, warrantyDays: 90 })).body.data.unit;
    return { ...t, galaxy, charger, cable, phone };
  }
  const lineOf = (tx: any, name: string) => tx.items.find((i: any) => i.productName.startsWith(name));

  it('keeps each line’s warranty as sold, with its end date, for products and IMEI devices alike', async () => {
    const { api, galaxy, charger, cable, phone } = await setup();
    const before = Date.now();
    const tx = (
      await api.post('/checkout', {
        items: [
          { productId: galaxy.id, quantity: 1, unitPrice: 1900 },
          { productId: charger.id, quantity: 2, unitPrice: 120 },
          { productId: cable.id, quantity: 1, unitPrice: 25 },
          { soldUnitId: phone.id, quantity: 1, unitPrice: 2600 },
        ],
        payments: [{ method: 'cash', amount: 4765 }],
      })
    ).body.data.transaction;
    const today = new Date(before);
    const expected = (w: { value: number; unit: 'day' | 'month' | 'year' }) => day(warrantyEnd(today, w, CASA));
    const g = lineOf(tx, 'Samsung');
    expect([g.warrantyValue, g.warrantyUnit, day(g.warrantyExpiresAt)]).toEqual([12, 'month', expected({ value: 12, unit: 'month' })]);
    expect([lineOf(tx, 'Chargeur').warrantyValue, lineOf(tx, 'Chargeur').warrantyUnit]).toEqual([3, 'month']);
    expect([lineOf(tx, 'Câble').warrantyValue, lineOf(tx, 'Câble').warrantyExpiresAt]).toEqual([null, null]);
    const p = lineOf(tx, 'Apple');
    expect([p.warrantyValue, p.warrantyUnit, day(p.warrantyExpiresAt)]).toEqual([90, 'day', expected({ value: 90, unit: 'day' })]);
    // The device keeps the same last day as its receipt line.
    expect(day((await api.get(`/phone-seller/sold-units/${phone.id}`)).body.data.unit.warrantyExpiresAt)).toBe(day(p.warrantyExpiresAt));

    // The product's warranty changes later: the sale (and any reprint) keeps the one it was sold with.
    await api.put(`/products/${galaxy.id}`, { warrantyValue: null, warrantyUnit: null });
    const again = (await api.get(`/transactions/${tx.id}`)).body.data.transaction;
    expect([lineOf(again, 'Samsung').warrantyValue, lineOf(again, 'Samsung').warrantyUnit, day(lineOf(again, 'Samsung').warrantyExpiresAt)]).toEqual([12, 'month', day(g.warrantyExpiresAt)]);
  });

  it('a reservation’s warranty starts when the phone is handed over', async () => {
    const { api, phone } = await setup();
    const customer = (await api.post('/customers', { firstName: 'Walid', lastName: 'A' })).body.data.customer;
    const res = (await api.post('/checkout', { type: 'reservation', customerId: customer.id, items: [{ soldUnitId: phone.id, quantity: 1, unitPrice: 2600 }], payments: [{ method: 'cash', amount: 500 }] })).body.data.transaction;
    expect([res.items[0].warrantyValue, res.items[0].warrantyUnit, res.items[0].warrantyExpiresAt]).toEqual([90, 'day', null]);
    await api.post(`/transactions/${res.id}/payment`, { amount: 2100, method: 'cash' });
    const done = (await api.get(`/transactions/${res.id}`)).body.data.transaction;
    expect(day(done.items[0].warrantyExpiresAt)).toBe(day(warrantyEnd(new Date(), { value: 90, unit: 'day' }, CASA)));
  });
});
