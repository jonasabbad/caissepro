import { describe, it, expect } from 'vitest';
import { effectScope, nextTick, ref } from 'vue';
import { QueryClient, useQuery } from '@tanstack/vue-query';
import { fillOnceLoaded, unitToForm } from './soldUnitForm.js';

// The phone edit form, as the page sets it up: the device query (shared cache) and the fill of the form fields.
const PHONE = {
  id: 'u1', brand: 'Apple', model: 'iPhone 12', storage: '128GB', ram: '', color: 'Noir', condition: 'grade_a',
  imei: '356938035643809', serialNumber: '', batteryHealth: 91, purchasePrice: '2000.00', salePrice: '2600.00',
  hasWarranty: true, warrantyDays: 90, notes: 'Écran neuf', supplierId: 's1', supplierOrderId: 'o1',
  purchaseSource: 'supplier', purchaseNote: 'Lot 3', purchasedAt: '2026-12-01T00:00:00.000Z', tradeInAt: null,
};
const flush = () => new Promise((r) => setTimeout(r, 0));

function openForm(client, fetches) {
  const scope = effectScope();
  const form = { device: null, details: null, lockedOrderId: null, fills: 0 };
  scope.run(() => {
    const { data } = useQuery({ queryKey: ['sold-unit', 'u1'], queryFn: async () => (fetches.n++, { ...PHONE }) }, client);
    fillOnceLoaded(data, (u) => {
      Object.assign(form, unitToForm(u));
      form.fills++;
    });
  });
  return { form, close: () => scope.stop() };
}

describe('phone edit form: filled from the stored phone', () => {
  it('first visit: filled once the phone is loaded', async () => {
    const client = new QueryClient();
    const fetches = { n: 0 };
    const v = openForm(client, fetches);
    await flush();
    expect(v.form.device?.brand).toBe('Apple');
    expect(v.form.details.imei).toBe('356938035643809');
    v.close();
  });

  it('second visit of the same phone through the app (phone already in the cache): filled, not empty', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { staleTime: 60_000 } } });
    const fetches = { n: 0 };
    const first = openForm(client, fetches);
    await flush();
    first.close();
    const second = openForm(client, fetches);
    await flush();
    expect(fetches.n).toBe(1); // served from the cache, as in the app
    expect(second.form.device?.brand).toBe('Apple');
    expect(second.form.details?.imei).toBe('356938035643809');
    expect(second.form.details?.salePrice).toBe(2600);
    second.close();
  });

  it('same, when the cache refetches in the background with identical data', async () => {
    const client = new QueryClient(); // staleTime 0: refetch on every visit, same answer
    const fetches = { n: 0 };
    for (let i = 0; i < 3; i++) {
      const v = openForm(client, fetches);
      await flush();
      expect(v.form.details?.imei, `visit ${i + 1}`).toBe('356938035643809');
      expect(v.form.fills, `visit ${i + 1}`).toBe(1);
      v.close();
    }
  });

  it('a later refetch does not overwrite what the user is typing', async () => {
    const data = ref(null);
    const form = { details: null };
    const scope = effectScope();
    scope.run(() => fillOnceLoaded(data, (u) => (form.details = unitToForm(u).details)));
    data.value = { ...PHONE };
    await nextTick();
    form.details.salePrice = 2700; // the user changes the price
    data.value = { ...PHONE, salePrice: '2500.00' }; // background refetch
    await nextTick();
    expect(form.details.salePrice).toBe(2700);
    scope.stop();
  });
});

describe('phone edit form: existing information kept', () => {
  const f = unitToForm(PHONE);
  it('purchase cost and sale price', () => {
    expect(f.details.purchasePrice).toBe(2000);
    expect(f.details.salePrice).toBe(2600);
  });
  it('purchase origin: supplier, its order (locked), note and date', () => {
    expect(f.details.purchaseSource).toBe('supplier');
    expect(f.details.supplierId).toBe('s1');
    expect(f.details.supplierOrderId).toBe('o1');
    expect(f.lockedOrderId).toBe('o1');
    expect(f.details.purchaseNote).toBe('Lot 3');
    expect(f.details.purchasedAt).toBe('2026-12-01');
  });
  it('IMEI, condition, battery, warranty, notes', () => {
    expect(f.details.imei).toBe('356938035643809');
    expect(f.device).toEqual({ brand: 'Apple', model: 'iPhone 12', storage: '128GB', ram: '', color: 'Noir', condition: 'grade_a' });
    expect(f.details.batteryHealth).toBe(91);
    expect(f.details.warrantyDays).toBe(90);
    expect(f.details.notes).toBe('Écran neuf');
  });
  it('older devices without a recorded origin: read from what they hold', () => {
    expect(unitToForm({ ...PHONE, purchaseSource: null, supplierOrderId: null }).details.purchaseSource).toBe('supplier');
    expect(unitToForm({ ...PHONE, purchaseSource: null, supplierOrderId: null, supplierId: null }).details.purchaseSource).toBe('other');
    expect(unitToForm({ ...PHONE, purchaseSource: null, supplierOrderId: null, supplierId: null, purchasePrice: '0' }).details.purchaseSource).toBe('unknown');
  });
});
