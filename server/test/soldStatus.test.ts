import { describe, expect, it } from 'vitest';
import bcrypt from 'bcryptjs';
import { randomUUID } from 'node:crypto';
import { prisma } from '../src/lib/prisma.js';
import { client, getApp, newTenant } from './helpers.js';

/**
 * A device is refunded only on the sale that really contains it, once — security finding CP-02.
 * "mark-sold" / "mark-returned" only correct a device's status: they can never prepare a refund.
 */
type T = Awaited<ReturnType<typeof newTenant>>;
async function shop() {
  const t = await newTenant();
  const email = `c-${randomUUID().slice(0, 8)}@test.local`;
  await prisma.user.create({ data: { tenantId: t.tenant.id, email, passwordHash: await bcrypt.hash('secret123', 4), firstName: 'Cash', lastName: 'Ier', roles: '["cashier"]', currentStoreId: t.store.id } });
  const login = await (await getApp()).inject({ method: 'POST', url: '/api/v1/auth/login', payload: { email, password: 'secret123' } });
  const product = (await t.api.post('/products', { name: 'Coque', costPrice: 10, retailPrice: 25, stockQuantity: 100 })).body.data.product;
  return { ...t, product, cashier: client(await getApp(), login.json().data.tokens.accessToken) };
}
type Shop = Awaited<ReturnType<typeof shop>>;
const drawer = async (t: T) => Number((await prisma.store.findUniqueOrThrow({ where: { id: t.store.id } })).caisseBalance);
const phone = async (t: T, body: object = {}) =>
  (await t.api.post('/phone-seller/sold-units', { deviceType: 'phone', brand: 'Apple', model: 'iPhone 12', condition: 'grade_a', purchasePrice: 2000, salePrice: 2600, ...body })).body.data.unit;
const unitRow = (id: string) => prisma.soldUnit.findUniqueOrThrow({ where: { id } });
async function sell(s: Shop, items: object[], amount: number) {
  const r = await s.cashier.post('/checkout', { items, payments: [{ method: 'cash', amount }] });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return r.body.data.transaction as { id: string };
}
const sellPhone = (s: Shop, id: string) => sell(s, [{ soldUnitId: id, quantity: 1, unitPrice: 2600 }], 2600);
const markSold = (s: Shop, id: string, transactionId?: string) => s.cashier.post(`/phone-seller/sold-units/${id}/mark-sold`, transactionId ? { transactionId } : {});
const markReturned = (s: Shop, id: string) => s.cashier.post(`/phone-seller/sold-units/${id}/mark-returned`, {});
const giveBack = (s: Shop, id: string, transactionId?: string) =>
  s.cashier.post('/checkout/return', { reason: 'Test', refundMethod: 'cash', items: [{ soldUnitId: id, originalTransactionId: transactionId, productName: 'iPhone', refundAmount: 2600 }] });

describe('a device is refunded only on its own sale', () => {
  it('mark-sold with a sale that does not contain the device is refused', async () => {
    const s = await shop();
    const u = await phone(s);
    const other = await sell(s, [{ productId: s.product.id, quantity: 1, unitPrice: 25 }], 25);
    const r = await markSold(s, u.id, other.id);
    expect([r.status, r.body.message]).toEqual([400, "Apple iPhone 12 n'a pas été vendu sur cette vente"]);
    expect((await unitRow(u.id)).soldAt).toBeNull();
  });

  it('even a device already linked to a wrong sale (old data) is not refunded', async () => {
    const s = await shop();
    const u = await phone(s);
    const other = await sell(s, [{ productId: s.product.id, quantity: 100, unitPrice: 50 }], 5000);
    await prisma.soldUnit.update({ where: { id: u.id }, data: { soldAt: new Date(), transactionId: other.id } });
    const r = await giveBack(s, u.id, other.id);
    expect([r.status, r.body.message]).toEqual([400, "Apple iPhone 12 n'a pas été vendu sur cette vente"]);
    expect(await drawer(s)).toBe(5000);
    expect((await unitRow(u.id)).soldAt).not.toBeNull();
  });

  it('a device returned once cannot be marked sold on that sale, or on its return, to be refunded again', async () => {
    const s = await shop();
    const u = await phone(s);
    await sell(s, [{ productId: s.product.id, quantity: 100, unitPrice: 50 }], 5000);
    const t = await sellPhone(s, u.id);
    const back = await giveBack(s, u.id, t.id);
    expect(back.status).toBe(200);
    expect(await drawer(s)).toBe(5000);
    for (const id of [t.id, back.body.data.transaction.id]) expect((await markSold(s, u.id, id)).status).toBe(400);
    // Put in that state directly: the return itself refuses too.
    for (const id of [t.id, back.body.data.transaction.id]) {
      await prisma.soldUnit.update({ where: { id: u.id }, data: { soldAt: new Date(), transactionId: id } });
      expect((await giveBack(s, u.id, id)).status).toBe(400);
    }
    expect(await drawer(s)).toBe(5000);
  });

  it('a device on a real sale is returned with a return, never with mark-returned', async () => {
    const s = await shop();
    const u = await phone(s);
    const t = await sellPhone(s, u.id);
    const r = await markReturned(s, u.id);
    expect([r.status, r.body.message]).toEqual([400, 'Apple iPhone 12 a été vendu au comptoir : enregistrez un retour client']);
    expect((await unitRow(u.id)).transactionId).toBe(t.id);
    expect((await giveBack(s, u.id, t.id)).status).toBe(200);
    expect(await drawer(s)).toBe(0);
  });

  it('still allowed: marking a device sold outside the app and back, without any money', async () => {
    const s = await shop();
    const u = await phone(s);
    expect((await markSold(s, u.id)).status).toBe(200);
    expect((await giveBack(s, u.id)).status).toBe(400);
    expect((await markReturned(s, u.id)).status).toBe(200);
    expect((await unitRow(u.id)).soldAt).toBeNull();
    expect(await drawer(s)).toBe(0);
  });

  it('still allowed: a device linked to a wrong sale can be put back in stock', async () => {
    const s = await shop();
    const u = await phone(s);
    const other = await sell(s, [{ productId: s.product.id, quantity: 1, unitPrice: 25 }], 25);
    await prisma.soldUnit.update({ where: { id: u.id }, data: { soldAt: new Date(), transactionId: other.id } });
    expect((await markReturned(s, u.id)).status).toBe(200);
    expect(await drawer(s)).toBe(25);
  });

  it('sold, returned, sold again, returned again: each sale is refunded once', async () => {
    const s = await shop();
    const u = await phone(s);
    for (let i = 0; i < 2; i++) {
      const t = await sellPhone(s, u.id);
      expect((await giveBack(s, u.id, t.id)).status).toBe(200);
      expect(await drawer(s)).toBe(0);
    }
  });

  it('a device of a trade-in sale and of an exchange can still be returned on that sale', async () => {
    const s = await shop();
    const [a, b] = [await phone(s), await phone(s)];
    const t = await sellPhone(s, a.id);
    const ex = await s.cashier.post('/exchanges', {
      originalTransactionId: t.id,
      reason: 'changed_mind',
      returnItems: [{ soldUnitId: a.id, condition: 'resellable' }],
      replacementItems: [{ soldUnitId: b.id }],
    });
    expect(ex.status, JSON.stringify(ex.body)).toBe(201);
    expect((await giveBack(s, b.id)).status).toBe(200);
    expect(await drawer(s)).toBe(0);
  });

  it('eight returns of the same device at the same moment: one refund', async () => {
    const s = await shop();
    const u = await phone(s);
    const t = await sellPhone(s, u.id);
    const rs = await Promise.all(Array.from({ length: 8 }, () => giveBack(s, u.id, t.id)));
    expect(rs.filter((r) => r.status === 200)).toHaveLength(1);
    expect(rs.filter((r) => r.status >= 500)).toHaveLength(0);
    expect(await drawer(s)).toBe(0);
  });
});
