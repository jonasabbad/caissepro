import { describe, expect, it } from 'vitest';
import bcrypt from 'bcryptjs';
import { randomUUID } from 'node:crypto';
import { prisma } from '../src/lib/prisma.js';
import { client, getApp, newTenant } from './helpers.js';

/**
 * Returns on sales that are not (fully) paid — security finding CP-01.
 * Rule: the debt of that very sale goes down first; money is given back only for the rest, and never more than what
 * was really received on it.
 */
type T = Awaited<ReturnType<typeof newTenant>>;

async function shop() {
  const t = await newTenant();
  const product = (await t.api.post('/products', { name: 'Coque', costPrice: 200, retailPrice: 500, stockQuantity: 100 })).body.data.product;
  const customer = (await t.api.post('/customers', { firstName: 'Walid', lastName: 'A' })).body.data.customer;
  const email = `c-${randomUUID().slice(0, 8)}@test.local`;
  await prisma.user.create({ data: { tenantId: t.tenant.id, email, passwordHash: await bcrypt.hash('secret123', 4), firstName: 'Cash', lastName: 'Ier', roles: '["cashier"]', currentStoreId: t.store.id } });
  const login = await (await getApp()).inject({ method: 'POST', url: '/api/v1/auth/login', payload: { email, password: 'secret123' } });
  return { ...t, product, customer, cashier: client(await getApp(), login.json().data.tokens.accessToken) };
}
type Shop = Awaited<ReturnType<typeof shop>>;
const drawer = async (t: T) => Number((await prisma.store.findUniqueOrThrow({ where: { id: t.store.id } })).caisseBalance);
const stock = async (s: Shop) => (await prisma.product.findUniqueOrThrow({ where: { id: s.product.id } })).stockQuantity;
const debt = async (s: Shop) => (await s.api.get(`/customers/${s.customer.id}`)).body.data.customer.debt;
const sale = async (id: string) => {
  const t = await prisma.transaction.findUniqueOrThrow({ where: { id } });
  return { paid: Number(t.amountPaid), remaining: Number(t.amountRemaining), status: t.status };
};
async function credit(s: Shop, quantity: number, paid: number, body: object = {}) {
  const r = await s.cashier.post('/checkout', {
    type: 'credit',
    customerId: s.customer.id,
    items: [{ productId: s.product.id, quantity, unitPrice: 500 }],
    payments: paid ? [{ method: 'cash', amount: paid }] : [],
    ...body,
  });
  expect(r.status).toBe(200);
  return r.body.data.transaction as { id: string; items: { id: string }[] };
}
const giveBack = (s: Shop, line: string, quantity: number, refundAmount: number, body: object = {}) =>
  s.cashier.post('/checkout/return', { reason: 'Test', refundMethod: 'cash', items: [{ transactionItemId: line, productName: 'Coque', quantity, refundAmount }], ...body });

describe('returns on credit sales', () => {
  it('nothing paid: the debt is cancelled, no money leaves the drawer, the goods come back', async () => {
    const s = await shop();
    const t = await credit(s, 1, 0);
    const before = await drawer(s);
    const r = await giveBack(s, t.items[0].id, 1, 500);
    expect(r.status).toBe(200);
    expect(await drawer(s)).toBe(before);
    expect(await debt(s)).toBe(0);
    expect(await stock(s)).toBe(100);
    expect(await sale(t.id)).toEqual({ paid: 0, remaining: 0, status: 'completed' });
    expect(r.body.data.refund).toEqual({ moneyBack: 0, debtReduced: 500 });
    expect(r.headers['x-cash-drawer']).toBeUndefined();
    const ret = await prisma.transaction.findUniqueOrThrow({ where: { id: r.body.data.transaction.id }, include: { payments: true } });
    // The value of the goods is the total; only money really given back counts as paid.
    expect([Number(ret.totalAmount), Number(ret.amountPaid), ret.payments.length]).toEqual([500, 0, 0]);
  });

  it('partly paid, one of two items returned: the debt first, no money while enough is still owed', async () => {
    const s = await shop();
    const t = await credit(s, 2, 400);
    const before = await drawer(s);
    const r = await giveBack(s, t.items[0].id, 1, 500);
    expect(r.body.data.refund).toEqual({ moneyBack: 0, debtReduced: 500 });
    expect(await drawer(s)).toBe(before);
    expect(await debt(s)).toBe(100);
    expect(await sale(t.id)).toEqual({ paid: 400, remaining: 100, status: 'partial' });
  });

  it('two partial returns: the second settles the last debt and gives back exactly what was paid', async () => {
    const s = await shop();
    const t = await credit(s, 2, 400);
    await giveBack(s, t.items[0].id, 1, 500);
    const r = await giveBack(s, t.items[0].id, 1, 500);
    expect(r.body.data.refund).toEqual({ moneyBack: 400, debtReduced: 100 });
    expect(r.headers['x-cash-drawer']).toBe('open');
    expect(await drawer(s)).toBe(0);
    expect(await debt(s)).toBe(0);
    expect(await stock(s)).toBe(100);
    const again = await giveBack(s, t.items[0].id, 1, 500);
    expect(again.status).toBe(400);
    expect(await drawer(s)).toBe(0);
  });

  it('everything returned at once on a partly paid sale: debt cleared, only the 400 paid comes back', async () => {
    const s = await shop();
    const t = await credit(s, 2, 400);
    const r = await giveBack(s, t.items[0].id, 2, 1000);
    expect(r.body.data.refund).toEqual({ moneyBack: 400, debtReduced: 600 });
    expect([await drawer(s), await debt(s)]).toEqual([0, 0]);
  });

  it('paid later from the customer page: that money counts as received on the sale', async () => {
    const s = await shop();
    const t = await credit(s, 1, 0);
    expect((await s.api.post(`/customers/${s.customer.id}/payments`, { amount: 500, method: 'cash' })).status).toBe(200);
    expect(await drawer(s)).toBe(500);
    const r = await giveBack(s, t.items[0].id, 1, 500);
    expect(r.body.data.refund).toEqual({ moneyBack: 500, debtReduced: 0 });
    expect([await drawer(s), await debt(s)]).toEqual([0, 0]);
  });

  it('the shop keeps a part (lower refund): only the agreed value is credited', async () => {
    const s = await shop();
    const t = await credit(s, 1, 100);
    const r = await giveBack(s, t.items[0].id, 1, 450); // 50 kept by the shop
    expect(r.body.data.refund).toEqual({ moneyBack: 50, debtReduced: 400 });
    expect([await drawer(s), await debt(s)]).toEqual([50, 0]);
  });

  it('another sale of the same customer keeps its debt', async () => {
    const s = await shop();
    const paid = await credit(s, 1, 500);
    await credit(s, 1, 0);
    const r = await giveBack(s, paid.items[0].id, 1, 500);
    expect(r.body.data.refund).toEqual({ moneyBack: 500, debtReduced: 0 });
    expect(await debt(s)).toBe(500);
  });

  it('one return covering two sales: each sale settles its own debt', async () => {
    const s = await shop();
    const a = await credit(s, 1, 500);
    const b = await credit(s, 1, 100);
    const r = await s.cashier.post('/checkout/return', {
      reason: 'Test',
      items: [a, b].map((t) => ({ transactionItemId: t.items[0].id, productName: 'Coque', quantity: 1, refundAmount: 500 })),
    });
    expect(r.body.data.refund).toEqual({ moneyBack: 600, debtReduced: 400 });
    expect([await drawer(s), await debt(s), await stock(s)]).toEqual([0, 0, 100]);
  });

  it('a "credit" payment is not money received: nothing to give back', async () => {
    const s = await shop();
    const t = await credit(s, 1, 0, { type: 'sale', payments: [{ method: 'credit', amount: 500 }] });
    const r = await giveBack(s, t.items[0].id, 1, 500);
    expect(r.status).toBe(200);
    expect(r.body.data.refund.moneyBack).toBe(0);
    expect(await drawer(s)).toBe(0);
  });

  it('an exchange cannot turn a sale noted as "credit" into cash either', async () => {
    const s = await shop();
    const cheap = (await s.api.post('/products', { name: 'Câble', costPrice: 1, retailPrice: 10, stockQuantity: 5 })).body.data.product;
    const t = await credit(s, 1, 0, { type: 'sale', payments: [{ method: 'credit', amount: 500 }] });
    const r = await s.cashier.post('/exchanges', {
      originalTransactionId: t.id,
      reason: 'changed_mind',
      returnItems: [{ transactionItemId: t.items[0].id, quantity: 1, condition: 'resellable' }],
      replacementItems: [{ productId: cheap.id, quantity: 1 }],
      refundMethod: 'cash',
    });
    expect([r.status, await drawer(s)]).toEqual([400, 0]);
    expect(r.body.message).toContain('soldée');
  });

  it('a phone sold on credit follows the same rule', async () => {
    const s = await shop();
    const unit = (await s.api.post('/phone-seller/sold-units', { deviceType: 'phone', brand: 'Apple', model: 'iPhone 12', condition: 'grade_a', purchasePrice: 2000, salePrice: 2600 })).body.data.unit;
    await credit(s, 0, 0, { items: [{ soldUnitId: unit.id, quantity: 1, unitPrice: 2600 }], payments: [{ method: 'cash', amount: 600 }] });
    const r = await s.cashier.post('/checkout/return', { reason: 'Test', items: [{ soldUnitId: unit.id, productName: 'iPhone', refundAmount: 2600 }] });
    expect(r.body.data.refund).toEqual({ moneyBack: 600, debtReduced: 2000 });
    expect([await drawer(s), await debt(s)]).toEqual([0, 0]);
    expect((await prisma.soldUnit.findUniqueOrThrow({ where: { id: unit.id } })).soldAt).toBeNull();
  });

  it('card refund: the same split, the drawer is not touched; a fully paid sale is refunded as before', async () => {
    const s = await shop();
    const t = await credit(s, 1, 200);
    const r = await giveBack(s, t.items[0].id, 1, 500, { refundMethod: 'card' });
    expect(r.body.data.refund).toEqual({ moneyBack: 200, debtReduced: 300 });
    expect(await drawer(s)).toBe(200);
    const full = await credit(s, 2, 1000);
    const r2 = await giveBack(s, full.items[0].id, 1, 500);
    expect(r2.body.data.refund).toEqual({ moneyBack: 500, debtReduced: 0 });
    expect(await drawer(s)).toBe(700);
  });

  it('reports: the sale value is taken back, only the money counts as refunded, the debt total follows', async () => {
    const s = await shop();
    const t = await credit(s, 2, 400);
    await giveBack(s, t.items[0].id, 2, 1000);
    const summary = (await s.api.get('/refunds/summary')).body.data.customer;
    expect([summary.refunded, summary.byMethod]).toEqual([400, { cash: 400 }]);
    const row = (await s.api.get('/refunds')).body.data.rows[0];
    expect([row.amount, row.refunded]).toEqual([1000, 400]);
    const c = (await s.api.get(`/customers/${s.customer.id}`)).body.data.customer;
    expect([c.totalSpent, c.totalRefunded, c.debt]).toEqual([0, 400, 0]);
  });

  it('two returns of the same pieces at the same moment: one only, money and debt move once', async () => {
    const s = await shop();
    for (const wait of [0, 0, 0, 2, 5, 10, 20]) {
      const t = await credit(s, 2, 400);
      const before = await drawer(s);
      const rs = await Promise.all([giveBack(s, t.items[0].id, 2, 1000), new Promise((x) => setTimeout(x, wait)).then(() => giveBack(s, t.items[0].id, 2, 1000))]);
      expect(rs.filter((r) => r.status === 200)).toHaveLength(1);
      expect((await drawer(s)) - before).toBe(-400);
      expect(await sale(t.id)).toEqual({ paid: 400, remaining: 0, status: 'completed' });
    }
  });

  it('a payment and a return at the same moment never lose money: received − given back = value kept', async () => {
    const s = await shop();
    for (const path of ['sale', 'customer'] as const)
      for (const wait of [0, 0, 0, 2, 5, 10, 20]) {
        const t = await credit(s, 1, 0);
        const pay = () => (path === 'sale' ? s.api.post(`/transactions/${t.id}/payment`, { amount: 500, method: 'card', reference: 'x' }) : s.api.post(`/customers/${s.customer.id}/payments`, { amount: 500, method: 'card', reference: 'x' }));
        const [p, r] = await Promise.all([pay(), new Promise((x) => setTimeout(x, wait)).then(() => giveBack(s, t.items[0].id, 1, 500))]);
        expect(r.status, JSON.stringify(r.body)).toBe(200);
        // Paid first: it is given back. Returned first: there is nothing left to pay, the payment is refused.
        expect([p.status, r.body.data.refund.moneyBack], path).toEqual(p.status === 200 ? [200, 500] : [400, 0]);
        expect(await debt(s)).toBe(0);
      }
  });
});
