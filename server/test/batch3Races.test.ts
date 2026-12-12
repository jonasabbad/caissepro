import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { prisma } from '../src/lib/prisma.js';
import { localDay, newTenant } from './helpers.js';

/**
 * Security Batch 3: double clicks and two tills at the same moment. Each test sends the same request (or two
 * requests that touch the same money) at once, on MariaDB with snapshot isolation on, as in production, and checks
 * that the money is counted once, that the drawer is exact and that nobody gets a server error.
 */
type T = Awaited<ReturnType<typeof newTenant>>;
const drawer = async (t: T) => Number((await prisma.store.findUniqueOrThrow({ where: { id: t.store.id } })).caisseBalance);
const movements = (t: T, reason?: string) => prisma.caisseMovement.findMany({ where: { storeId: t.store.id, ...(reason ? { reason: { contains: reason } } : {}) } });
const statuses = (rs: { status: number }[]) => rs.map((r) => r.status).sort();

const INFLOW = new Set(['cash_in', 'sale']);

/** The drawer's movements must add up to its balance, and every movement's before/after must agree with its amount. */
async function drawerAddsUp(t: T) {
  const all = await movements(t);
  const sum = all.reduce((s, m) => s + Number(m.balanceAfter) - Number(m.balanceBefore), 0);
  expect(Math.round(sum * 100) / 100).toBe(await drawer(t));
  for (const m of all) expect(Math.round((Number(m.balanceAfter) - Number(m.balanceBefore)) * 100) / 100).toBe(m.type === 'adjustment' ? Number(m.amount) : INFLOW.has(m.type) ? Number(m.amount) : -Number(m.amount));
}

function luhn(body: string) {
  let s = 0;
  for (let i = 0; i < body.length; i++) {
    let d = Number(body[body.length - 1 - i]);
    if (i % 2 === 0) d = d * 2 > 9 ? d * 2 - 9 : d * 2;
    s += d;
  }
  return body + ((10 - (s % 10)) % 10);
}
const newTac = () => `35${String(Math.floor(Math.random() * 1e6)).padStart(6, '0')}`;
const imeiOf = (tac: string) => luhn(tac + String(Math.floor(Math.random() * 1e6)).padStart(6, '0'));

describe('CP-34 / CP-40: the drawer balance under parallel cash movements', () => {
  it('20 cash-ins of 10 DH at the same moment give exactly 200 DH', async () => {
    const t = await newTenant();
    const res = await Promise.all(Array.from({ length: 20 }, () => t.api.post(`/stores/${t.store.id}/caisse/cash-in`, { amount: 10, reason: 'Apport' })));
    expect(res.every((r) => r.status < 300)).toBe(true);
    expect(await drawer(t)).toBe(200);
    const all = await movements(t);
    expect(all).toHaveLength(20);
    // Each one starts where another ended: no two of them added to the same balance.
    expect(new Set(all.map((m) => Number(m.balanceAfter))).size).toBe(20);
    await drawerAddsUp(t);
  });

  it('two tills selling different products at the same moment: both sales go through and the drawer is exact', async () => {
    const t = await newTenant();
    const products = await Promise.all(
      Array.from({ length: 6 }, async (_, i) => (await t.api.post('/products', { name: `Article ${i}`, costPrice: 10, retailPrice: 50 + i, stockQuantity: 100 })).body.data.product),
    );
    for (let round = 0; round < 3; round++) {
      const res = await Promise.all(products.map((p) => t.api.post('/checkout', { items: [{ productId: p.id, quantity: 1, unitPrice: Number(p.retailPrice) }], payments: [{ method: 'cash', amount: Number(p.retailPrice) }] })));
      expect(res.map((r) => r.status)).toEqual(products.map(() => 200));
    }
    const total = products.reduce((s, p) => s + Number(p.retailPrice), 0) * 3;
    expect(await drawer(t)).toBe(total);
    expect(await prisma.transaction.count({ where: { tenantId: t.tenant.id } })).toBe(18);
    await drawerAddsUp(t);
  });
});

describe('H-02: the same sale sent twice', () => {
  it('a checkout repeated with the same request key records one sale and one cash entry', async () => {
    const t = await newTenant();
    const p = (await t.api.post('/products', { name: 'Coque', costPrice: 10, retailPrice: 80, stockQuantity: 10 })).body.data.product;
    const requestId = randomUUID();
    const body = { requestId, items: [{ productId: p.id, quantity: 1, unitPrice: 80 }], payments: [{ method: 'cash', amount: 80 }] };
    const res = await Promise.all([t.api.post('/checkout', body), t.api.post('/checkout', body), t.api.post('/checkout', body)]);
    expect(res.every((r) => r.status === 200)).toBe(true);
    expect(new Set(res.map((r) => r.body.data.transaction.id)).size).toBe(1);
    expect(await prisma.transaction.count({ where: { tenantId: t.tenant.id } })).toBe(1);
    expect(await drawer(t)).toBe(80);
    expect((await prisma.product.findUniqueOrThrow({ where: { id: p.id } })).stockQuantity).toBe(9);
    // Sent again later: the same sale comes back, nothing new.
    const again = await t.api.post('/checkout', body);
    expect([again.status, again.body.data.transaction.id]).toEqual([200, res[0].body.data.transaction.id]);
    expect(await drawer(t)).toBe(80);
  });
});

describe('CP-08: reservation deposit refunds', () => {
  async function pendingRefund(t: T, deposit: number) {
    const phone = (await t.api.post('/phone-seller/sold-units', { deviceType: 'phone', brand: 'Apple', model: 'iPhone 12', condition: 'grade_a', purchasePrice: 2000, salePrice: 2600 })).body.data.unit;
    const walid = (await t.api.post('/customers', { firstName: 'Walid', lastName: 'A' })).body.data.customer;
    const sara = (await t.api.post('/customers', { firstName: 'Sara', lastName: 'B' })).body.data.customer;
    await t.api.post('/checkout', { type: 'reservation', customerId: walid.id, items: [{ soldUnitId: phone.id, quantity: 1, unitPrice: 2600 }], payments: [{ method: 'cash', amount: deposit }] });
    await t.api.post('/checkout', { customerId: sara.id, items: [{ soldUnitId: phone.id, quantity: 1, unitPrice: 2600 }], payments: [{ method: 'cash', amount: 2600 }] });
    const [refund] = (await t.api.get('/phone-seller/reservation-refunds/pending')).body.data.refunds;
    return refund;
  }
  const pay = (t: T, id: string, body: object) => t.api.post(`/phone-seller/reservation-refunds/${id}/record-payment`, body);

  it('two refunds of the deposit at the same moment: one is paid, one cash movement', async () => {
    const t = await newTenant();
    const refund = await pendingRefund(t, 300);
    const before = await drawer(t);
    const res = await Promise.all([pay(t, refund.id, { amount: 300 }), pay(t, refund.id, { amount: 300 })]);
    expect(statuses(res)).toEqual([200, 400]);
    expect(await drawer(t)).toBe(before - 300);
    expect(await movements(t, 'Remboursement acompte')).toHaveLength(1);
    const row = await prisma.reservationRefund.findUniqueOrThrow({ where: { id: refund.id } });
    expect([Number(row.amountPaid), row.status, JSON.parse(row.payments).length]).toEqual([300, 'completed', 1]);
  });

  it('an unknown payment method is refused and changes nothing', async () => {
    const t = await newTenant();
    const refund = await pendingRefund(t, 300);
    const before = await drawer(t);
    expect((await pay(t, refund.id, { amount: 300, method: 'bitcoin' })).status).toBe(400);
    const row = await prisma.reservationRefund.findUniqueOrThrow({ where: { id: refund.id } });
    expect([Number(row.amountPaid), row.status, await drawer(t)]).toEqual([0, 'pending', before]);
    // A known method other than cash is recorded without touching the drawer.
    expect((await pay(t, refund.id, { amount: 300, method: 'card' })).status).toBe(200);
    expect(await drawer(t)).toBe(before);
  });
});

describe('CP-20: repair payments', () => {
  it('the same payment clicked twice: one payment, one cash movement', async () => {
    const t = await newTenant();
    const customer = (await t.api.post('/customers', { firstName: 'Client', lastName: 'R', phone: '0611000000' })).body.data.customer;
    for (let round = 0; round < 4; round++) {
      const repair = (await t.api.post('/repairs', { customerId: customer.id, deviceDescription: 'Écran', fixedPrice: 170 })).body.data.repair;
      const res = await Promise.all([t.api.post(`/repairs/${repair.id}/payments`, { amount: 170, method: 'cash' }), t.api.post(`/repairs/${repair.id}/payments`, { amount: 170, method: 'cash' })]);
      expect(statuses(res)).toEqual([200, 400]);
      const row = await prisma.repair.findUniqueOrThrow({ where: { id: repair.id } });
      expect([Number(row.amountPaid), JSON.parse(row.payments).length]).toEqual([170, 1]);
      expect(await movements(t, repair.repairNumber)).toHaveLength(1);
    }
    expect(await drawer(t)).toBe(680);
  });

  it('two part payments at the same moment are both kept', async () => {
    const t = await newTenant();
    const customer = (await t.api.post('/customers', { firstName: 'Client', lastName: 'R', phone: '0611000001' })).body.data.customer;
    const repair = (await t.api.post('/repairs', { customerId: customer.id, deviceDescription: 'Batterie', fixedPrice: 300 })).body.data.repair;
    const res = await Promise.all([t.api.post(`/repairs/${repair.id}/payments`, { amount: 100, method: 'cash' }), t.api.post(`/repairs/${repair.id}/payments`, { amount: 120, method: 'cash' })]);
    expect(statuses(res)).toEqual([200, 200]);
    const row = await prisma.repair.findUniqueOrThrow({ where: { id: repair.id } });
    expect([Number(row.amountPaid), JSON.parse(row.payments).length, await drawer(t)]).toEqual([220, 2, 220]);
  });
});

describe('CP-21: expenses', () => {
  const expense = (t: T, amount: number) =>
    t.api.post('/expenses', { title: `Fournitures ${randomUUID().slice(0, 4)}`, category: 'supplies', amount, date: localDay(), paymentMethod: 'cash' });

  it('a cash expense deleted twice at the same moment gives its cash back once', async () => {
    const t = await newTenant();
    await t.api.post(`/stores/${t.store.id}/caisse/cash-in`, { amount: 500, reason: 'Fond' });
    const e = (await expense(t, 120)).body.data.expense;
    expect(await drawer(t)).toBe(380);
    const res = await Promise.all([t.api.delete(`/expenses/${e.id}`), t.api.delete(`/expenses/${e.id}`)]);
    expect(statuses(res)).toEqual([200, 404]);
    expect(await drawer(t)).toBe(500);
    await drawerAddsUp(t);
  });

  it('an expense edited twice at the same moment moves the drawer once per real change', async () => {
    const t = await newTenant();
    await t.api.post(`/stores/${t.store.id}/caisse/cash-in`, { amount: 500, reason: 'Fond' });
    const e = (await expense(t, 100)).body.data.expense;
    const res = await Promise.all([t.api.put(`/expenses/${e.id}`, { amount: 150 }), t.api.put(`/expenses/${e.id}`, { amount: 150 })]);
    expect(res.every((r) => r.status === 200)).toBe(true);
    expect(await drawer(t)).toBe(350);
    await drawerAddsUp(t);
  });
});

describe('CP-22 / CP-36 / H-14: supplier invoices', () => {
  async function setup() {
    const t = await newTenant();
    const supplier = (await t.api.post('/suppliers', { name: 'Atlas Distribution', phone: '0522000000' })).body.data.supplier;
    const cable = (await t.api.post('/products', { name: 'Câble USB-C', costPrice: 25, retailPrice: 60, stockQuantity: 2 })).body.data.product;
    return { ...t, supplier, cable };
  }
  type S = Awaited<ReturnType<typeof setup>>;
  async function orderWithPayment(s: S, paid: number) {
    const order = (await s.api.post('/supplier-orders', { supplierId: s.supplier.id, items: [{ productId: s.cable.id, productName: s.cable.name, quantityOrdered: 5, unitCost: 200 }] })).body.data.order;
    await s.api.post(`/supplier-orders/${order.id}/submit`);
    await s.api.post(`/supplier-orders/${order.id}/receive`, { items: [{ itemId: order.items[0].id, quantityReceived: 5 }], paymentAmount: paid });
    return { order, inv: (await s.api.post(`/supplier-invoices/from-order/${order.id}`)).body.data.invoice };
  }
  const items = (inv: any, unitCost?: number) => inv.items.map((i: any) => ({ id: i.id, productId: i.productId, productName: i.productName, quantity: i.quantity, unitCost: unitCost ?? Number(i.unitCost) }));

  it('confirmed twice at the same moment: the order payments are carried once', async () => {
    const s = await setup();
    const { inv } = await orderWithPayment(s, 300);
    const res = await Promise.all([s.api.post(`/supplier-invoices/${inv.id}/confirm`), s.api.post(`/supplier-invoices/${inv.id}/confirm`)]);
    expect(statuses(res)).toEqual([200, 400]);
    const payments = await prisma.supplierPayment.findMany({ where: { invoiceId: inv.id, voidedAt: null } });
    expect(payments.map((p) => Number(p.amount))).toEqual([300]);
    expect(Number((await prisma.supplierInvoice.findUniqueOrThrow({ where: { id: inv.id } })).amountPaid)).toBe(300);
  });

  it('a draft whose total is below what was already paid stays a draft', async () => {
    const s = await setup();
    const { inv } = await orderWithPayment(s, 600);
    // Lowered to 5 × 100 = 500 while 600 was already paid on the order.
    expect((await s.api.put(`/supplier-invoices/${inv.id}`, { supplierId: s.supplier.id, invoiceDate: localDay(), items: items(inv, 100) })).status).toBe(200);
    expect((await s.api.post(`/supplier-invoices/${inv.id}/confirm`)).status).toBe(400);
    const row = await prisma.supplierInvoice.findUniqueOrThrow({ where: { id: inv.id } });
    expect([row.status, Number(row.amountPaid)]).toEqual(['draft', 0]);
    expect(await prisma.supplierPayment.count({ where: { invoiceId: inv.id } })).toBe(0);
  });

  it('two payments at the same moment (invoice page and order page) never pay more than the total', async () => {
    const s = await setup();
    for (let round = 0; round < 3; round++) {
      const { order, inv } = await orderWithPayment(s, 0);
      await s.api.post(`/supplier-invoices/${inv.id}/confirm`);
      const res = await Promise.all([
        s.api.post(`/supplier-invoices/${inv.id}/payments`, { amount: 600, method: 'cash' }),
        s.api.post(`/supplier-orders/${order.id}/payment`, { amount: 600 }),
        s.api.post(`/supplier-invoices/${inv.id}/payments`, { amount: 600, method: 'cash' }),
      ]);
      expect(res.every((r) => r.status === 200 || r.status === 400)).toBe(true);
      expect(res.filter((r) => r.status === 200)).toHaveLength(1);
      const paid = await prisma.supplierPayment.aggregate({ where: { invoiceId: inv.id, voidedAt: null }, _sum: { amount: true } });
      expect(Number(paid._sum.amount)).toBe(600);
      expect(Number((await prisma.supplierInvoice.findUniqueOrThrow({ where: { id: inv.id } })).amountPaid)).toBe(600);
    }
    expect(await drawer(s)).toBe(-1800);
    await drawerAddsUp(s);
  });

  it('two invoices created at the same moment get two numbers', async () => {
    const s = await setup();
    const line = { productId: s.cable.id, productName: s.cable.name, quantity: 1, unitCost: 25 };
    const res = await Promise.all(Array.from({ length: 4 }, () => s.api.post('/supplier-invoices', { supplierId: s.supplier.id, invoiceDate: localDay(), items: [line] })));
    expect(res.map((r) => r.status)).toEqual([201, 201, 201, 201]);
    expect(new Set(res.map((r) => r.body.data.invoice.number)).size).toBe(4);
  });
});

describe('H-12: customer credit refunds', () => {
  it('the same credit refunded twice at the same moment leaves the drawer once', async () => {
    const t = await newTenant();
    const c = (await t.api.post('/customers', { firstName: 'Avoir', lastName: 'C' })).body.data.customer;
    await prisma.customer.update({ where: { id: c.id }, data: { currentBalance: 100 } });
    const res = await Promise.all([t.api.post(`/customers/${c.id}/payments`, { amount: 100, method: 'cash' }), t.api.post(`/customers/${c.id}/payments`, { amount: 100, method: 'cash' })]);
    expect(statuses(res)).toEqual([200, 400]);
    expect(Number((await prisma.customer.findUniqueOrThrow({ where: { id: c.id } })).currentBalance)).toBe(0);
    expect(await drawer(t)).toBe(-100);
    expect(await prisma.customerPayment.count({ where: { customerId: c.id } })).toBe(1);
  });
});

describe('CP-41: devices whose model code is learnt at the same moment', () => {
  it('two trade-ins and two devices typed by hand, new and known model codes: all accepted, each device once', async () => {
    const t = await newTenant();
    const product = (await t.api.post('/products', { name: 'Chargeur', costPrice: 10, retailPrice: 100, stockQuantity: 50 })).body.data.product;
    const customer = (await t.api.post('/customers', { firstName: 'Reprise', lastName: 'C' })).body.data.customer;
    const known = newTac();
    await t.api.post('/phone-seller/sold-units', { deviceType: 'phone', brand: 'Samsung', model: 'Galaxy S21', imei: imeiOf(known), condition: 'grade_b', purchasePrice: 1, salePrice: 2 });
    for (let round = 0; round < 4; round++) {
      const fresh = newTac();
      const imeis = [imeiOf(fresh), imeiOf(fresh), imeiOf(known), imeiOf(fresh)];
      const tradeIn = (imei: string) =>
        t.api.post('/checkout/trade-in', {
          customerId: customer.id,
          items: [{ productId: product.id, quantity: 1, unitPrice: 100 }],
          payments: [{ method: 'cash', amount: 50 }],
          tradeInDevices: [{ brand: 'Samsung', model: 'Galaxy A52', deviceType: 'phone', condition: 'grade_b', tradeInValue: 50, imei, estimatedSalePrice: 90 }],
        });
      const byHand = (imei: string) => t.api.post('/phone-seller/sold-units', { deviceType: 'phone', brand: 'Samsung', model: 'Galaxy A52', imei, condition: 'grade_b', purchasePrice: 1, salePrice: 2 });
      const res = await Promise.all([tradeIn(imeis[0]), tradeIn(imeis[1]), byHand(imeis[2]), byHand(imeis[3])]);
      expect(res.every((r) => r.status < 300), JSON.stringify(res.map((r) => [r.status, r.body?.message]))).toBe(true);
      for (const imei of imeis) expect(await prisma.soldUnit.count({ where: { tenantId: t.tenant.id, imei } })).toBe(1);
      expect(await prisma.tacModel.count({ where: { tenantId: t.tenant.id, tac: fresh } })).toBe(1);
    }
  });
});
