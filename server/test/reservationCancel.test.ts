import { describe, expect, it } from 'vitest';
import bcrypt from 'bcryptjs';
import { randomUUID } from 'node:crypto';
import { prisma } from '../src/lib/prisma.js';
import { client, getApp, newTenant } from './helpers.js';

/**
 * Cancelling a sale or a reservation gives its money back once — security finding CP-06: a completed reservation
 * stayed "sold" after its cancellation, and the phone could then be returned for a second refund.
 */
async function shop() {
  const t = await newTenant();
  const email = `c-${randomUUID().slice(0, 8)}@test.local`;
  await prisma.user.create({ data: { tenantId: t.tenant.id, email, passwordHash: await bcrypt.hash('secret123', 4), firstName: 'Cash', lastName: 'Ier', roles: '["cashier"]', currentStoreId: t.store.id } });
  const login = await (await getApp()).inject({ method: 'POST', url: '/api/v1/auth/login', payload: { email, password: 'secret123' } });
  const product = (await t.api.post('/products', { name: 'Coque', costPrice: 10, retailPrice: 25, stockQuantity: 1000 })).body.data.product;
  const customer = async (firstName: string) => (await t.api.post('/customers', { firstName, lastName: 'A' })).body.data.customer;
  return { ...t, product, walid: await customer('Walid'), sara: await customer('Sara'), cashier: client(await getApp(), login.json().data.tokens.accessToken) };
}
type Shop = Awaited<ReturnType<typeof shop>>;
const drawer = async (s: Shop) => Number((await prisma.store.findUniqueOrThrow({ where: { id: s.store.id } })).caisseBalance);
const unitRow = (id: string) => prisma.soldUnit.findUniqueOrThrow({ where: { id } });
const phone = async (s: Shop) => (await s.api.post('/phone-seller/sold-units', { deviceType: 'phone', brand: 'Apple', model: 'iPhone 12', condition: 'grade_a', purchasePrice: 2000, salePrice: 2600, hasWarranty: true, warrantyDays: 30 })).body.data.unit;
async function checkout(s: Shop, body: object) {
  const r = await s.api.post('/checkout', body);
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return r.body.data.transaction as { id: string };
}
const reserve = (s: Shop, unitId: string, amount: number) =>
  checkout(s, { type: 'reservation', customerId: s.walid.id, items: [{ soldUnitId: unitId, quantity: 1, unitPrice: 2600 }], payments: [{ method: 'cash', amount }] });
const pay = (s: Shop, id: string, amount: number) => s.api.post(`/transactions/${id}/payment`, { amount, method: 'cash' });
const cancel = (s: Shop, id: string) => s.api.post(`/transactions/${id}/cancel`, { reason: 'Test' });
const giveBack = (s: Shop, unitId: string, saleId?: string) =>
  s.cashier.post('/checkout/return', { reason: 'Test', items: [{ soldUnitId: unitId, originalTransactionId: saleId, productName: 'iPhone', refundAmount: 2600 }] });
const later = (ms: number) => new Promise((x) => setTimeout(x, ms));

describe('cancelling gives the money back once', () => {
  it('a completed reservation: money back, phone back in stock and for sale, no return possible after', async () => {
    const s = await shop();
    const u = await phone(s);
    const t = await reserve(s, u.id, 500);
    expect((await pay(s, t.id, 2100)).status).toBe(200);
    expect((await unitRow(u.id)).soldAt).not.toBeNull();
    expect(await drawer(s)).toBe(2600);

    expect((await cancel(s, t.id)).status).toBe(200);
    expect(await drawer(s)).toBe(0);
    const row = await unitRow(u.id);
    expect([row.soldAt, row.transactionId, row.customerId, row.warrantyExpiresAt, row.reservedAt]).toEqual([null, null, null, null, null]);

    expect((await giveBack(s, u.id, t.id)).status).toBe(400);
    expect(await drawer(s)).toBe(0);
    // It can be sold again, normally.
    await checkout(s, { items: [{ soldUnitId: u.id, quantity: 1, unitPrice: 2600 }], payments: [{ method: 'cash', amount: 2600 }] });
    expect(await drawer(s)).toBe(2600);
  });

  it('a reservation not handed over yet: deposit back, phone free again (as before)', async () => {
    const s = await shop();
    const u = await phone(s);
    const t = await reserve(s, u.id, 500);
    expect((await cancel(s, t.id)).status).toBe(200);
    const row = await unitRow(u.id);
    expect([row.reservedAt, row.reservedByCustomerId, row.reservationTransactionId, row.soldAt]).toEqual([null, null, null, null]);
    expect(await drawer(s)).toBe(0);
  });

  it('a phone still linked to a cancelled sale (old data) cannot be returned, but can be put back in stock', async () => {
    const s = await shop();
    const u = await phone(s);
    const t = await reserve(s, u.id, 2600);
    await prisma.soldUnit.update({ where: { id: u.id }, data: { soldAt: new Date(), transactionId: t.id } });
    await prisma.transaction.update({ where: { id: t.id }, data: { status: 'cancelled' } });
    const r = await giveBack(s, u.id, t.id);
    expect([r.status, r.body.message]).toEqual([400, 'Cette vente a été annulée : son argent a déjà été rendu']);
    expect(await drawer(s)).toBe(2600);
    expect((await s.cashier.post(`/phone-seller/sold-units/${u.id}/mark-sold`, { transactionId: t.id })).status).toBe(400);
    expect((await s.cashier.post(`/phone-seller/sold-units/${u.id}/mark-returned`, {})).status).toBe(200);
    expect((await unitRow(u.id)).soldAt).toBeNull();
  });

  it('a returned phone: the completed reservation can no longer be cancelled', async () => {
    const s = await shop();
    const u = await phone(s);
    const t = await reserve(s, u.id, 500);
    await pay(s, t.id, 2100);
    expect((await giveBack(s, u.id, t.id)).status).toBe(200);
    expect((await cancel(s, t.id)).status).toBe(400);
    expect(await drawer(s)).toBe(0);
  });

  it('cancelling an old sale does not touch a phone sold or reserved since for someone else', async () => {
    const s = await shop();
    const [a, b] = [await phone(s), await phone(s)];
    const first = [await reserve(s, a.id, 500), await reserve(s, b.id, 500)];
    // The phones are now with another customer (sold, and reserved).
    const sold = await checkout(s, { customerId: s.sara.id, items: [{ productId: s.product.id, quantity: 1, unitPrice: 25 }], payments: [{ method: 'card', amount: 25 }] });
    await prisma.soldUnit.update({ where: { id: a.id }, data: { soldAt: new Date(), transactionId: sold.id, customerId: s.sara.id, reservedAt: null, reservedByCustomerId: null, reservationTransactionId: null } });
    await prisma.soldUnit.update({ where: { id: b.id }, data: { reservedByCustomerId: s.sara.id, reservationTransactionId: sold.id } });
    for (const t of first) expect((await cancel(s, t.id)).status).toBe(200);
    expect((await unitRow(a.id)).transactionId).toBe(sold.id);
    expect((await unitRow(b.id)).reservedByCustomerId).toBe(s.sara.id);
  });

  it('a normal sale: goods, phone and cash come back (as before)', async () => {
    const s = await shop();
    const u = await phone(s);
    const t = await checkout(s, { customerId: s.walid.id, items: [{ soldUnitId: u.id, quantity: 1, unitPrice: 2600 }, { productId: s.product.id, quantity: 3, unitPrice: 25 }], payments: [{ method: 'cash', amount: 2675 }] });
    expect((await cancel(s, t.id)).status).toBe(200);
    expect(await drawer(s)).toBe(0);
    expect((await unitRow(u.id)).soldAt).toBeNull();
    expect((await prisma.product.findUniqueOrThrow({ where: { id: s.product.id } })).stockQuantity).toBe(1000);
  });

  it('a cancellation and a return at the same moment: one of the two gives the money back', async () => {
    const s = await shop();
    for (const wait of [0, 0, 0, 2, 5, 10, 20])
      for (const order of ['cancel first', 'return first'] as const) {
        const u = await phone(s);
        const t = await reserve(s, u.id, 500);
        await pay(s, t.id, 2100);
        const before = await drawer(s);
        const run = [() => cancel(s, t.id), () => giveBack(s, u.id, t.id)];
        if (order === 'return first') run.reverse();
        const rs = await Promise.all([run[0](), later(wait).then(run[1])]);
        expect(rs.map((r) => r.status).sort(), order).toEqual([200, 400]);
        expect((await drawer(s)) - before).toBe(-2600);
        expect((await unitRow(u.id)).soldAt).toBeNull();
      }
  });

  it('two cancellations at the same moment: the second is refused, money and stock come back once', async () => {
    const s = await shop();
    for (const wait of [0, 0, 0, 2, 5, 10, 20]) {
      const u = await phone(s);
      const r = await reserve(s, u.id, 2600);
      const p = await checkout(s, { items: [{ productId: s.product.id, quantity: 2, unitPrice: 25 }], payments: [{ method: 'cash', amount: 50 }] });
      for (const [id, amount] of [[r.id, 2600], [p.id, 50]] as const) {
        const before = await drawer(s);
        const rs = await Promise.all([cancel(s, id), later(wait).then(() => cancel(s, id))]);
        expect(rs.map((x) => x.status).sort()).toEqual([200, 400]);
        expect((await drawer(s)) - before).toBe(-amount);
      }
      expect((await prisma.product.findUniqueOrThrow({ where: { id: s.product.id } })).stockQuantity).toBe(1000);
    }
  });
});
