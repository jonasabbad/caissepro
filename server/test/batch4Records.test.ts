import { describe, expect, it } from 'vitest';
import { prisma } from '../src/lib/prisma.js';
import { newTenant } from './helpers.js';

/**
 * Security Batch 4: money records stay correct (reservations, cancellations, supplier orders and returns, one IMEI in
 * stock once). Decisions approved by the owner on 2026-12-12 (BATCH-4-REMEDIATION-PLAN.md, section 4).
 */
type T = Awaited<ReturnType<typeof newTenant>>;
const drawer = async (t: T) => Number((await prisma.store.findUniqueOrThrow({ where: { id: t.store.id } })).caisseBalance);
const phone = async (t: T, extra: object = {}) =>
  (await t.api.post('/phone-seller/sold-units', { deviceType: 'phone', brand: 'Apple', model: 'iPhone 12', condition: 'grade_a', purchasePrice: 2000, salePrice: 2600, ...extra })).body.data.unit;
const customer = async (t: T, firstName: string) => (await t.api.post('/customers', { firstName, lastName: 'Test' })).body.data.customer;
const reserve = (t: T, customerId: string, unitId: string, amount: number) =>
  t.api.post('/checkout', { type: 'reservation', customerId, items: [{ soldUnitId: unitId, quantity: 1, unitPrice: 2600 }], payments: [{ method: 'cash', amount }] });
const sell = (t: T, customerId: string | undefined, unitId: string) =>
  t.api.post('/checkout', { ...(customerId ? { customerId } : {}), items: [{ soldUnitId: unitId, quantity: 1, unitPrice: 2600 }], payments: [{ method: 'cash', amount: 2600 }] });

describe('reservations', () => {
  it('CP-12: a reserved phone cannot be reserved again, even at the same moment', async () => {
    const t = await newTenant();
    const [walid, sara] = [await customer(t, 'Walid'), await customer(t, 'Sara')];
    const u = await phone(t);
    expect((await reserve(t, walid.id, u.id, 100)).status).toBe(200);
    expect((await reserve(t, sara.id, u.id, 100)).status).toBe(409);
    expect((await prisma.soldUnit.findUniqueOrThrow({ where: { id: u.id } })).reservedByCustomerId).toBe(walid.id);

    const v = await phone(t, { imei: undefined, model: 'iPhone 13' });
    const res = await Promise.all([reserve(t, walid.id, v.id, 100), reserve(t, sara.id, v.id, 100)]);
    expect(res.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(await prisma.transaction.count({ where: { tenantId: t.tenant.id, type: 'reservation', status: { not: 'cancelled' } } })).toBe(2);
    expect(await drawer(t)).toBe(200);
  });

  it('CP-27: a reserved phone cannot be deleted', async () => {
    const t = await newTenant();
    const u = await phone(t);
    await reserve(t, (await customer(t, 'Walid')).id, u.id, 100);
    expect((await t.api.delete(`/phone-seller/sold-units/${u.id}`)).status).toBe(400);
    expect(await prisma.soldUnit.count({ where: { id: u.id } })).toBe(1);
  });

  it('CP-10: sold to someone else after several payments, everything paid is owed back', async () => {
    const t = await newTenant();
    const [walid, sara] = [await customer(t, 'Walid'), await customer(t, 'Sara')];
    const u = await phone(t);
    const r = (await reserve(t, walid.id, u.id, 100)).body.data.transaction;
    expect((await t.api.post(`/transactions/${r.id}/payment`, { amount: 200, method: 'cash' })).status).toBe(200);
    expect((await sell(t, sara.id, u.id)).status).toBe(200);
    const refunds = await prisma.reservationRefund.findMany({ where: { tenantId: t.tenant.id } });
    expect(refunds.map((x) => [Number(x.amount), x.customerId])).toEqual([[300, walid.id]]);
  });

  it('CP-11: a debt payment settles the credit sale and leaves an older reservation alone', async () => {
    const t = await newTenant();
    const walid = await customer(t, 'Walid');
    const u = await phone(t);
    const r = (await reserve(t, walid.id, u.id, 100)).body.data.transaction;
    const p = (await t.api.post('/products', { name: 'Coque', costPrice: 10, retailPrice: 300, stockQuantity: 5 })).body.data.product;
    const credit = (await t.api.post('/checkout', { type: 'credit', customerId: walid.id, items: [{ productId: p.id, quantity: 1, unitPrice: 300 }], payments: [] })).body.data.transaction;
    expect((await t.api.post(`/customers/${walid.id}/payments`, { amount: 300, method: 'cash' })).status).toBe(200);
    const [res, sale] = await Promise.all([prisma.transaction.findUniqueOrThrow({ where: { id: r.id } }), prisma.transaction.findUniqueOrThrow({ where: { id: credit.id } })]);
    expect([sale.status, Number(sale.amountRemaining)]).toEqual(['completed', 0]);
    expect([res.status, Number(res.amountPaid), Number(res.amountRemaining)]).toEqual(['pending', 100, 2500]);
    expect((await prisma.soldUnit.findUniqueOrThrow({ where: { id: u.id } })).soldAt).toBeNull();
  });
});

describe('sale cancellation', () => {
  it('CP-19: cancelling a credit sale paid later from the customer page gives back everything, cash from the drawer', async () => {
    const t = await newTenant();
    const walid = await customer(t, 'Walid');
    const p = (await t.api.post('/products', { name: 'Écran', costPrice: 100, retailPrice: 400, stockQuantity: 5 })).body.data.product;
    const sale = (await t.api.post('/checkout', { type: 'credit', customerId: walid.id, items: [{ productId: p.id, quantity: 1, unitPrice: 400 }], payments: [{ method: 'cash', amount: 50 }] })).body.data.transaction;
    expect((await t.api.post(`/customers/${walid.id}/payments`, { amount: 100, method: 'cash' })).status).toBe(200);
    expect((await t.api.post(`/customers/${walid.id}/payments`, { amount: 30, method: 'card', reference: 'TPE-1' })).status).toBe(200);
    expect(await drawer(t)).toBe(150);
    const res = await t.api.post(`/transactions/${sale.id}/cancel`, { reason: 'Erreur' });
    expect(res.status).toBe(200);
    expect(res.body.data.refund).toEqual({ total: 180, byMethod: { cash: 150, card: 30 } });
    expect(await drawer(t)).toBe(0);
    expect((await prisma.product.findUniqueOrThrow({ where: { id: p.id } })).stockQuantity).toBe(5);
  });

  it('CP-19: a sale paid at the till only gives back what was paid at the till (as before)', async () => {
    const t = await newTenant();
    const p = (await t.api.post('/products', { name: 'Coque', costPrice: 10, retailPrice: 80, stockQuantity: 5 })).body.data.product;
    const sale = (await t.api.post('/checkout', { items: [{ productId: p.id, quantity: 1, unitPrice: 80 }], payments: [{ method: 'cash', amount: 80 }] })).body.data.transaction;
    const res = await t.api.post(`/transactions/${sale.id}/cancel`, {});
    expect(res.body.data.refund).toEqual({ total: 80, byMethod: { cash: 80 } });
    expect(await drawer(t)).toBe(0);
  });
});

describe('supplier orders and returns', () => {
  async function setup() {
    const t = await newTenant();
    const supplier = (await t.api.post('/suppliers', { name: 'Atlas Distribution', phone: '0522000000' })).body.data.supplier;
    const cable = (await t.api.post('/products', { name: 'Câble USB-C', costPrice: 25, retailPrice: 60, stockQuantity: 2 })).body.data.product;
    // Money in the drawer to pay the supplier with.
    expect((await t.api.post(`/stores/${t.store.id}/caisse/cash-in`, { amount: 1000, reason: 'Fond' })).status).toBe(200);
    return { ...t, supplier, cable };
  }
  type S = Awaited<ReturnType<typeof setup>>;
  const newOrder = async (s: S, extra: object = {}) =>
    (await s.api.post('/supplier-orders', { supplierId: s.supplier.id, items: [{ productId: s.cable.id, productName: s.cable.name, quantityOrdered: 5, unitCost: 100 }], ...extra })).body.data.order;
  const paidOrder = async (s: S, paid: number) => {
    const order = await newOrder(s);
    await s.api.post(`/supplier-orders/${order.id}/submit`);
    expect((await s.api.post(`/supplier-orders/${order.id}/payment`, { amount: paid })).status).toBe(200);
    return order;
  };
  const balance = async (s: S) => Number((await s.api.get(`/suppliers/${s.supplier.id}`)).body.data.supplier.currentBalance);

  it('CP-23: a paid order cannot be cancelled without saying what happens to the money', async () => {
    const s = await setup();
    const order = await paidOrder(s, 200);
    expect((await s.api.post(`/supplier-orders/${order.id}/cancel`, {})).status).toBe(400);
    expect((await prisma.supplierOrder.findUniqueOrThrow({ where: { id: order.id } })).status).toBe('pending');
  });

  it('CP-23: "money given back in cash" puts it back in the drawer, once', async () => {
    const s = await setup();
    const order = await paidOrder(s, 200);
    expect(await drawer(s)).toBe(800);
    const res = await Promise.all([1, 2].map(() => s.api.post(`/supplier-orders/${order.id}/cancel`, { paidMoney: 'cash_back' })));
    expect(res.map((r) => r.status).sort()).toEqual([200, 400]);
    expect(await drawer(s)).toBe(1000);
    expect(await balance(s)).toBe(0);
  });

  it('CP-23: "kept by the supplier as a credit" shows on the supplier account, drawer unchanged', async () => {
    const s = await setup();
    const order = await paidOrder(s, 200);
    expect((await s.api.post(`/supplier-orders/${order.id}/cancel`, { paidMoney: 'supplier_credit' })).status).toBe(200);
    expect(await drawer(s)).toBe(800);
    expect(await balance(s)).toBe(-200); // the supplier owes us 200
    const st = (await s.api.get(`/suppliers/${s.supplier.id}/statement`)).body.data;
    expect(st.totals.outstanding).toBe(-200);
  });

  it('CP-23: an unpaid order is cancelled as before', async () => {
    const s = await setup();
    const order = await newOrder(s);
    await s.api.post(`/supplier-orders/${order.id}/submit`);
    expect((await s.api.post(`/supplier-orders/${order.id}/cancel`, {})).status).toBe(200);
    expect(await drawer(s)).toBe(1000);
  });

  it('CP-24: the supplier can be changed on a draft only', async () => {
    const s = await setup();
    const other = (await s.api.post('/suppliers', { name: 'Autre', phone: '0522000001' })).body.data.supplier;
    const order = await newOrder(s);
    expect((await s.api.put(`/supplier-orders/${order.id}`, { supplierId: other.id })).status).toBe(200);
    await s.api.post(`/supplier-orders/${order.id}/submit`);
    expect((await s.api.put(`/supplier-orders/${order.id}`, { supplierId: s.supplier.id })).status).toBe(400);
    expect((await prisma.supplierOrder.findUniqueOrThrow({ where: { id: order.id } })).supplierId).toBe(other.id);
    expect((await s.api.put(`/supplier-orders/${order.id}`, { notes: 'Livraison lundi' })).status).toBe(200);
  });

  it('CP-26: the same line twice in a return cannot pass what can be returned', async () => {
    const s = await setup();
    const order = await newOrder(s);
    await s.api.post(`/supplier-orders/${order.id}/submit`);
    await s.api.post(`/supplier-orders/${order.id}/receive`, { items: [{ itemId: order.items[0].id, quantityReceived: 5 }] });
    const key = order.items[0].id;
    const res = await s.api.post('/supplier-returns', { supplierOrderId: order.id, reason: 'Défaut', items: [{ key, quantity: 3 }, { key, quantity: 3 }] }); // 6 > 5 received, but within the 7 in stock
    expect(res.status).toBe(400);
    expect(await prisma.supplierReturn.count({ where: { tenantId: s.tenant.id } })).toBe(0);
    expect((await s.api.post('/supplier-returns', { supplierOrderId: order.id, reason: 'Défaut', items: [{ key, quantity: 2 }, { key, quantity: 3 }] })).status).toBe(201);
  });

  it("H-10: an order line cannot point at another business's product", async () => {
    const s = await setup();
    const other = await newTenant();
    const foreign = (await other.api.post('/products', { name: 'Secret', costPrice: 1, retailPrice: 2, stockQuantity: 1 })).body.data.product;
    const line = { productId: foreign.id, productName: 'X', quantityOrdered: 1, unitCost: 1 };
    expect((await s.api.post('/supplier-orders', { supplierId: s.supplier.id, items: [line] })).status).toBe(404);
    const order = await newOrder(s);
    expect((await s.api.put(`/supplier-orders/${order.id}`, { items: [line] })).status).toBe(404);
    expect(await prisma.supplierOrderItem.count({ where: { productId: foreign.id } })).toBe(0);
  });
});

describe('CP-25: one IMEI in stock once per business, history kept', () => {
  const IMEI = '356789012345678';
  const add = (t: T, imei: string, extra: object = {}) =>
    t.api.post('/phone-seller/sold-units', { deviceType: 'phone', brand: 'Apple', model: 'iPhone 12', condition: 'grade_a', purchasePrice: 2000, salePrice: 2600, imei, ...extra });
  const tradeIn = (t: T, customerId: string, imei: string, productId: string) =>
    t.api.post('/checkout/trade-in', {
      customerId,
      items: [{ productId, quantity: 1, unitPrice: 300 }],
      payments: [{ method: 'cash', amount: 100 }],
      tradeInDevices: [{ deviceType: 'phone', brand: 'Apple', model: 'iPhone 12', condition: 'grade_b', imei, tradeInValue: 200 }],
    });
  const inStock = (t: T, imei: string) => prisma.soldUnit.count({ where: { tenantId: t.tenant.id, imei, soldAt: null, returnedToSupplierAt: null } });

  it('a second phone in stock with the same IMEI is refused, also written with spaces', async () => {
    const t = await newTenant();
    expect((await add(t, IMEI)).status).toBe(201);
    expect((await add(t, IMEI)).status).toBe(409);
    expect((await add(t, '35 678901 234567-8')).status).toBe(409);
    expect(await inStock(t, IMEI)).toBe(1);
  });

  it('IMEIs are saved as digits only', async () => {
    const t = await newTenant();
    const u = (await add(t, ' 35-678901-234567 8 ')).body.data.unit;
    expect(u.imei).toBe(IMEI);
  });

  it('a phone sold earlier can be bought back by hand; the old sale stays as it was', async () => {
    const t = await newTenant();
    const first = (await add(t, IMEI)).body.data.unit;
    const sale = (await sell(t, undefined, first.id)).body.data.transaction;
    const res = await add(t, IMEI, { purchasePrice: 1500 });
    expect(res.status).toBe(201);
    const old = await prisma.soldUnit.findUniqueOrThrow({ where: { id: first.id } });
    expect([old.transactionId, Number(old.purchasePrice), old.soldAt !== null]).toEqual([sale.id, 2000, true]);
    expect(Number(res.body.data.unit.purchasePrice)).toBe(1500);
    expect(await inStock(t, IMEI)).toBe(1);
  });

  it('a trade-in of a phone already in stock is refused, nothing recorded', async () => {
    const t = await newTenant();
    const walid = await customer(t, 'Walid');
    const p = (await t.api.post('/products', { name: 'Coque', costPrice: 10, retailPrice: 300, stockQuantity: 5 })).body.data.product;
    await add(t, IMEI);
    expect((await tradeIn(t, walid.id, IMEI, p.id)).status).toBe(409);
    expect(await prisma.transaction.count({ where: { tenantId: t.tenant.id } })).toBe(0);
    expect(await drawer(t)).toBe(0);
    expect(await inStock(t, IMEI)).toBe(1);
  });

  it('a trade-in of a phone sold earlier is accepted', async () => {
    const t = await newTenant();
    const walid = await customer(t, 'Walid');
    const p = (await t.api.post('/products', { name: 'Coque', costPrice: 10, retailPrice: 300, stockQuantity: 5 })).body.data.product;
    await sell(t, undefined, (await add(t, IMEI)).body.data.unit.id);
    expect((await tradeIn(t, walid.id, IMEI, p.id)).status).toBe(200);
    expect(await inStock(t, IMEI)).toBe(1);
    expect(await prisma.soldUnit.count({ where: { tenantId: t.tenant.id, imei: IMEI } })).toBe(2);
  });

  it('a customer return is refused while the same phone is already back in stock', async () => {
    const t = await newTenant();
    const walid = await customer(t, 'Walid');
    const first = (await add(t, IMEI)).body.data.unit;
    const sale = (await sell(t, walid.id, first.id)).body.data.transaction;
    expect((await add(t, IMEI)).status).toBe(201); // bought back from someone else
    const res = await t.api.post('/checkout/return', { reason: 'Retour', items: [{ soldUnitId: first.id, originalTransactionId: sale.id, productName: 'iPhone 12', refundAmount: 2600, condition: 'resellable' }] });
    expect(res.status).toBe(409);
    expect(res.body.message).toMatch(/déjà de nouveau en stock/);
    expect((await prisma.soldUnit.findUniqueOrThrow({ where: { id: first.id } })).soldAt).not.toBeNull();
    expect(await inStock(t, IMEI)).toBe(1);
  });

  it('cancelling a sale whose phone was bought back meanwhile: clear refusal, nothing changed', async () => {
    const t = await newTenant();
    const first = (await add(t, IMEI)).body.data.unit;
    const sale = (await sell(t, undefined, first.id)).body.data.transaction;
    expect((await add(t, IMEI)).status).toBe(201);
    const res = await t.api.post(`/transactions/${sale.id}/cancel`, {});
    expect(res.status).toBe(409);
    expect((await prisma.transaction.findUniqueOrThrow({ where: { id: sale.id } })).status).toBe('completed');
    expect(await drawer(t)).toBe(2600);
    expect(await inStock(t, IMEI)).toBe(1);
  });

  it('supplier order devices: a sold IMEI is accepted, an in-stock IMEI refused', async () => {
    const t = await newTenant();
    const supplier = (await t.api.post('/suppliers', { name: 'Atlas', phone: '0522000000' })).body.data.supplier;
    await sell(t, undefined, (await add(t, IMEI)).body.data.unit.id);
    await add(t, '356789012345679');
    const order = (await t.api.post('/supplier-orders', { supplierId: supplier.id, items: [{ itemType: 'unit', productName: 'Apple iPhone 12', brand: 'Apple', model: 'iPhone 12', deviceType: 'phone', quantityOrdered: 2, unitCost: 1500 }] })).body.data.order;
    await t.api.post(`/supplier-orders/${order.id}/submit`);
    const itemId = order.items[0].id;
    expect((await t.api.patch(`/supplier-orders/${order.id}/items/${itemId}/units`, { units: [{ imei: IMEI }, { imei: '356789012345679' }] })).status).toBe(409);
    expect((await t.api.patch(`/supplier-orders/${order.id}/items/${itemId}/units`, { units: [{ imei: IMEI }, { imei: '356789012345670' }] })).status).toBe(200);
    expect((await t.api.post(`/supplier-orders/${order.id}/convert-all-units`)).status).toBe(200);
    expect(await inStock(t, IMEI)).toBe(1);
  });

  it('a scan of a bought-back phone shows the device in stock first, then its history', async () => {
    const t = await newTenant();
    const first = (await add(t, IMEI)).body.data.unit;
    await sell(t, undefined, first.id);
    const second = (await add(t, IMEI)).body.data.unit;
    await prisma.soldUnit.update({ where: { id: second.id }, data: { createdAt: new Date(Date.now() - 86_400_000 * 30) } }); // even if older
    const units = (await t.api.get(`/scan/${IMEI}`)).body.data.units;
    expect(units.map((u: any) => u.id)).toEqual([second.id, first.id]);
  });

  it('two screens adding the same IMEI at the same moment: one phone in stock', async () => {
    const t = await newTenant();
    const res = await Promise.all([add(t, IMEI), add(t, IMEI), add(t, IMEI)]);
    expect(res.map((r) => r.status).sort()).toEqual([201, 409, 409]);
    expect(await inStock(t, IMEI)).toBe(1);
  });

  it('the database itself refuses a second in-stock row, and allows history rows', async () => {
    const t = await newTenant();
    const base = { tenantId: t.tenant.id, deviceType: 'phone', brand: 'X', model: 'Y', condition: 'grade_a', purchasePrice: 1, salePrice: 2, imei: IMEI };
    await prisma.soldUnit.create({ data: { ...base, ref: 'D1', soldAt: new Date() } });
    await prisma.soldUnit.create({ data: { ...base, ref: 'D2' } });
    await expect(prisma.soldUnit.create({ data: { ...base, ref: 'D3', imei: '35 6789012345678' } })).rejects.toThrow();
    const other = await newTenant();
    await prisma.soldUnit.create({ data: { ...base, tenantId: other.tenant.id, ref: 'D4' } });
  });
});
