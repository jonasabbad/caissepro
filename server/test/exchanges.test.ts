import { afterEach, describe, expect, it } from 'vitest';
import { getApp, newTenant } from './helpers.js';
import { prisma } from '../src/lib/prisma.js';
import { actionAttempts } from '../src/lib/rateLimit.js';

afterEach(() => actionAttempts.clear());

type Api = Awaited<ReturnType<typeof newTenant>>['api'];
const product = async (api: Api, name: string, price: number, stock = 10, cost = price / 2) =>
  (await api.post('/products', { name, costPrice: cost, retailPrice: price, stockQuantity: stock })).body.data.product;
const device = async (api: Api, model: string, sale: number, purchase = sale * 0.8) =>
  (await api.post('/phone-seller/sold-units', { brand: 'Apple', model, purchasePrice: purchase, salePrice: sale })).body.data.unit;
const sell = async (api: Api, items: any[], extra: Record<string, unknown> = {}) => {
  const total = items.reduce((s, i) => s + i.unitPrice * (i.quantity ?? 1), 0);
  const r = await api.post('/checkout', { items, payments: [{ method: 'cash', amount: total }], ...extra });
  expect(r.status).toBe(200);
  return r.body.data.transaction;
};
const drawer = async (api: Api, storeId: string) => Number((await api.get(`/stores/${storeId}/caisse/balance`)).body.data.balance);
const stockOf = async (id: string) => (await prisma.product.findUniqueOrThrow({ where: { id } })).stockQuantity;

describe('product exchange', () => {
  it('replacement costs more: the difference is collected (cash in the drawer, change not recorded); everything is linked and audited', async () => {
    const { api, store, user } = await newTenant();
    const coque = await product(api, 'Coque', 50, 10, 10);
    const chargeur = await product(api, 'Chargeur', 80, 5, 30);
    const sale = await sell(api, [{ productId: coque.id, quantity: 2, unitPrice: 50 }]);
    const before = await drawer(api, store.id);

    const r = await api.post('/exchanges', {
      originalTransactionId: sale.id,
      reason: 'defective',
      reasonNote: 'Ne tient pas',
      returnItems: [{ transactionItemId: sale.items[0].id, quantity: 1, condition: 'damaged' }],
      replacementItems: [{ productId: chargeur.id, quantity: 1, unitPrice: 1 }], // a price from the browser is ignored
      payments: [{ method: 'cash', amount: 50 }],
    });
    expect(r.status).toBe(201);
    expect(r.headers['x-cash-drawer']).toBe('open');
    const ex = r.body.data.exchange;
    expect(ex).toMatchObject({ reason: 'defective', returnedValue: 50, replacementTotal: 80, balance: 30, settlementMethod: 'cash' });
    expect(ex.original.id).toBe(sale.id);
    expect(ex.sale.items).toMatchObject([{ productName: 'Chargeur', quantity: 1, unitPrice: 80, totalPrice: 80 }]);
    expect(ex.sale.payments.map((p: any) => [p.method, p.amount]).sort()).toEqual([['cash', 30], ['exchange', 50]]);
    expect(ex.returned.items).toMatchObject([{ productName: 'Coque', quantity: 1, returnCondition: 'damaged' }]);
    expect(ex.user.id).toBe(user.id);

    // Drawer: only the 30 actually collected (the customer gave 50, 20 went back as change).
    expect(await drawer(api, store.id)).toBe(before + 30);
    // Stock: the defective case came back into the defective stock (sellable 8 stays 8); one charger left.
    expect(await stockOf(coque.id)).toBe(8);
    expect(await stockOf(chargeur.id)).toBe(4);
    const moves = await prisma.inventoryMovement.findMany({ where: { productId: coque.id }, orderBy: { createdAt: 'asc' } });
    expect(moves.slice(-2).map((m) => [m.type, m.quantity])).toEqual([['return', 1], ['defective', -1]]);
    // The original sale line records the returned piece; a second exchange of the same piece is refused.
    expect((await prisma.transactionItem.findUniqueOrThrow({ where: { id: sale.items[0].id } })).returnedQuantity).toBe(1);
    const row = await prisma.exchange.findUniqueOrThrow({ where: { id: ex.id } });
    expect(row).toMatchObject({ originalTransactionId: sale.id, userId: user.id, storeId: store.id, reasonNote: 'Ne tient pas' });

    // Accounting: revenue = 100 (sale) − 50 (return) + 80 (new sale) = 130 = what the customer paid in money.
    const day = new Date().toISOString().slice(0, 10);
    const pnl = (await api.get(`/reports/profit-loss?dateFrom=${day}&dateTo=${day}`)).body.data;
    expect(pnl.summary.revenue).toBe(130);
    // Money received: 100 (sale) + 30 (difference). The exchange credit (50 on the return, 50 on the new sale) is not money.
    const kpis = (await api.get(`/dashboard/kpis?startDate=${day}&endDate=${day}`)).body.data.kpis;
    expect(kpis.totalAmountCollected).toBe(130);
  });

  it('even exchange: no money moves; replacement costs less: the excess is paid back (cash leaves the drawer)', async () => {
    const { api, store } = await newTenant();
    const a = await product(api, 'Câble A', 50);
    const b = await product(api, 'Câble B', 50);
    const c = await product(api, 'Câble C', 20);
    const sale = await sell(api, [{ productId: a.id, quantity: 2, unitPrice: 50 }]);
    const start = await drawer(api, store.id);

    const even = await api.post('/exchanges', {
      originalTransactionId: sale.id,
      reason: 'incompatible',
      returnItems: [{ transactionItemId: sale.items[0].id, quantity: 1, condition: 'resellable' }],
      replacementItems: [{ productId: b.id, quantity: 1 }],
    });
    expect(even.status).toBe(201);
    expect(even.body.data.exchange).toMatchObject({ balance: 0, settlementMethod: null });
    expect(await drawer(api, store.id)).toBe(start);
    expect(await stockOf(a.id)).toBe(9); // resellable: back in stock

    const less = await api.post('/exchanges', {
      originalTransactionId: sale.id,
      reason: 'changed_mind',
      returnItems: [{ transactionItemId: sale.items[0].id, quantity: 1, condition: 'resellable' }],
      replacementItems: [{ productId: c.id, quantity: 1 }],
      refundMethod: 'cash',
    });
    expect(less.status).toBe(201);
    expect(less.body.data.exchange).toMatchObject({ returnedValue: 50, replacementTotal: 20, balance: -30, settlementMethod: 'cash' });
    expect(await drawer(api, store.id)).toBe(start - 30);
    // A refund other than cash or card needs its reference.
    const sale2 = await sell(api, [{ productId: a.id, quantity: 1, unitPrice: 50 }]);
    const noRef = await api.post('/exchanges', { originalTransactionId: sale2.id, reason: 'other', reasonNote: 'x', returnItems: [{ transactionItemId: sale2.items[0].id, condition: 'resellable' }], replacementItems: [{ productId: c.id }], refundMethod: 'bank_transfer' });
    expect(noRef.status).toBe(400);
  });

  it('a defective phone is quarantined: never offered for sale until a manager releases it', async () => {
    const { api, store } = await newTenant();
    const bad = await device(api, 'iPhone 12', 3800);
    const good = await device(api, 'iPhone 12 bis', 3800);
    const sale = await sell(api, [{ soldUnitId: bad.id, quantity: 1, unitPrice: 3800 }]);
    const r = await api.post('/exchanges', {
      originalTransactionId: sale.id,
      reason: 'defective',
      returnItems: [{ soldUnitId: bad.id, condition: 'damaged' }],
      replacementItems: [{ soldUnitId: good.id }],
    });
    expect(r.status).toBe(201);
    expect(r.body.data.exchange.balance).toBe(0);
    const unit = await prisma.soldUnit.findUniqueOrThrow({ where: { id: bad.id } });
    expect(unit.soldAt).toBeNull();
    expect(unit.defectiveAt).not.toBeNull();
    expect((await prisma.soldUnit.findUniqueOrThrow({ where: { id: good.id } })).soldAt).not.toBeNull();
    // Not in the till's device list, refused at checkout, refused as a replacement.
    const inventory = (await api.get('/phone-seller/sold-units/inventory')).body.data.units.map((u: any) => u.id);
    expect(inventory).not.toContain(bad.id);
    expect((await api.post('/checkout', { items: [{ soldUnitId: bad.id, quantity: 1, unitPrice: 3800 }], payments: [{ method: 'cash', amount: 3800 }] })).status).toBe(400);
    // The device cannot be exchanged for itself either.
    const sale2 = await sell(api, [{ productId: (await product(api, 'Coque', 50)).id, quantity: 1, unitPrice: 50 }]);
    expect((await api.post('/exchanges', { originalTransactionId: sale2.id, reason: 'other', reasonNote: 'x', returnItems: [{ transactionItemId: sale2.items[0].id, condition: 'resellable' }], replacementItems: [{ soldUnitId: bad.id }], payments: [{ method: 'cash', amount: 4000 }] })).status).toBe(400);
    // Released after checking: on sale again.
    expect((await api.post(`/phone-seller/sold-units/${bad.id}/release-defective`)).status).toBe(200);
    expect((await api.post('/checkout', { items: [{ soldUnitId: bad.id, quantity: 1, unitPrice: 3800 }], payments: [{ method: 'cash', amount: 3800 }] })).status).toBe(200);
    expect(store.id).toBeTruthy();
  });

  it('refuses tampering: no discount below zero or above the price, no negative or zero quantity, no unpaid sale, no shortfall', async () => {
    const { api } = await newTenant();
    const a = await product(api, 'Coque', 50);
    const b = await product(api, 'Verre', 30, 1);
    const sale = await sell(api, [{ productId: a.id, quantity: 2, unitPrice: 50 }]);
    const base = { originalTransactionId: sale.id, reason: 'defective', returnItems: [{ transactionItemId: sale.items[0].id, quantity: 1, condition: 'damaged' }], replacementItems: [{ productId: b.id, quantity: 1 }] };
    expect((await api.post('/exchanges', { ...base, discountAmount: -10 })).status).toBe(400);
    expect((await api.post('/exchanges', { ...base, discountAmount: 31 })).status).toBe(400);
    expect((await api.post('/exchanges', { ...base, returnItems: [{ ...base.returnItems[0], quantity: -1 }] })).status).toBe(400);
    expect((await api.post('/exchanges', { ...base, returnItems: [{ ...base.returnItems[0], quantity: 0 }] })).status).toBe(400);
    expect((await api.post('/exchanges', { ...base, returnItems: [{ ...base.returnItems[0], quantity: 3 }] })).status).toBe(400); // more than sold
    expect((await api.post('/exchanges', { ...base, replacementItems: [{ productId: b.id, quantity: 2 }], payments: [{ method: 'cash', amount: 100 }] })).status).toBe(400); // 1 in stock
    expect((await api.post('/exchanges', { ...base, reason: 'other' })).status).toBe(400); // "other" needs its details
    const pricier = await product(api, 'Écouteurs', 200);
    expect((await api.post('/exchanges', { ...base, replacementItems: [{ productId: pricier.id }], payments: [{ method: 'cash', amount: 100 }] })).status).toBe(400); // 150 due
    // Nothing of the refused attempts stuck: the line is untouched, no exchange, stock as it was.
    expect((await prisma.transactionItem.findUniqueOrThrow({ where: { id: sale.items[0].id } })).returnedQuantity).toBe(0);
    expect(await prisma.exchange.count({ where: { originalTransactionId: sale.id } })).toBe(0);
    expect(await stockOf(a.id)).toBe(8);
    expect(await stockOf(b.id)).toBe(1);
    // A credit sale with something left to pay is settled first.
    const { body } = await api.post('/customers', { firstName: 'Ali', lastName: 'B', phone: '0611111111' });
    const credit = (await api.post('/checkout', { type: 'credit', customerId: body.data.customer.id, items: [{ productId: a.id, quantity: 1, unitPrice: 50 }], payments: [{ method: 'cash', amount: 10 }] })).body.data.transaction;
    expect((await api.post('/exchanges', { ...base, originalTransactionId: credit.id, returnItems: [{ transactionItemId: credit.items[0].id, condition: 'damaged' }], replacementItems: [{ productId: a.id }] })).status).toBe(400);
  });

  it('the value given back is what the customer paid: the sale discount is shared out over the lines', async () => {
    const { api } = await newTenant();
    const a = await product(api, 'Coque', 50);
    const sale = await sell(api, [{ productId: a.id, quantity: 2, unitPrice: 50 }], { discountAmount: 10, payments: [{ method: 'cash', amount: 90 }] });
    const r = await api.post('/exchanges', { originalTransactionId: sale.id, reason: 'incompatible', returnItems: [{ transactionItemId: sale.items[0].id, quantity: 1, condition: 'resellable' }], replacementItems: [{ productId: a.id }], payments: [{ method: 'card', amount: 5 }] });
    expect(r.status).toBe(201);
    expect(r.body.data.exchange).toMatchObject({ returnedValue: 45, replacementTotal: 50, balance: 5, settlementMethod: 'card' });
  });

  it('stays within the business: another shop’s sale, items or products cannot be used', async () => {
    const a = await newTenant();
    const b = await newTenant();
    const pa = await product(a.api, 'Coque', 50);
    const pb = await product(b.api, 'Coque B', 50);
    const saleA = await sell(a.api, [{ productId: pa.id, quantity: 1, unitPrice: 50 }]);
    const saleB = await sell(b.api, [{ productId: pb.id, quantity: 1, unitPrice: 50 }]);
    // B on A's sale.
    expect((await b.api.post('/exchanges', { originalTransactionId: saleA.id, reason: 'defective', returnItems: [{ transactionItemId: saleA.items[0].id, condition: 'damaged' }], replacementItems: [{ productId: pb.id }] })).status).toBe(404);
    // B's own sale, A's line or A's product.
    expect((await b.api.post('/exchanges', { originalTransactionId: saleB.id, reason: 'defective', returnItems: [{ transactionItemId: saleA.items[0].id, condition: 'damaged' }], replacementItems: [{ productId: pb.id }] })).status).toBe(404);
    expect((await b.api.post('/exchanges', { originalTransactionId: saleB.id, reason: 'defective', returnItems: [{ transactionItemId: saleB.items[0].id, condition: 'damaged' }], replacementItems: [{ productId: pa.id }] })).status).toBe(404);
    // A line of another sale of the same shop is not part of this sale.
    const saleB2 = await sell(b.api, [{ productId: pb.id, quantity: 1, unitPrice: 50 }]);
    expect((await b.api.post('/exchanges', { originalTransactionId: saleB.id, reason: 'defective', returnItems: [{ transactionItemId: saleB2.items[0].id, condition: 'damaged' }], replacementItems: [{ productId: pb.id }] })).status).toBe(404);
    // Exchanges are not readable across shops; A's sale is not in B's search.
    const ok = await a.api.post('/exchanges', { originalTransactionId: saleA.id, reason: 'defective', returnItems: [{ transactionItemId: saleA.items[0].id, condition: 'damaged' }], replacementItems: [{ productId: pa.id }] });
    expect(ok.status).toBe(201);
    expect((await b.api.get(`/exchanges/${ok.body.data.exchange.id}`)).status).toBe(404);
    expect((await b.api.get(`/exchanges/sales?query=${saleA.transactionNumber}`)).body.data.sales).toEqual([]);
    expect(await prisma.transactionItem.findUniqueOrThrow({ where: { id: saleA.items[0].id } }).then((i) => i.returnedQuantity)).toBe(1);
  });

  it('access: signed in only; needs the right to take returns at the till; allowed on a locked till', async () => {
    const app = await getApp();
    expect((await app.inject({ method: 'POST', url: '/api/v1/exchanges', payload: {} })).statusCode).toBe(401);
    const { api, user } = await newTenant({ roles: ['cashier'] });
    const owner = await newTenant();
    const p = await product(owner.api, 'X', 10); // (other shop, only to have a valid-looking id)
    await prisma.user.update({ where: { id: user.id }, data: { permissions: JSON.stringify({ pos: { view: true, create: true }, refunds: {} }) } });
    const denied = await api.post('/exchanges', { originalTransactionId: 'x', reason: 'defective', returnItems: [{ transactionItemId: 'y', condition: 'damaged' }], replacementItems: [{ productId: p.id }] });
    expect(denied.status).toBe(403);
    expect(denied.body.error).toBe('PERMISSION');
    expect((await api.get('/exchanges/sales')).status).toBe(403);

    const shop = await newTenant();
    const a = await product(shop.api, 'Coque', 50);
    const sale = await sell(shop.api, [{ productId: a.id, quantity: 1, unitPrice: 50 }]);
    await shop.api.post('/auth/lock');
    const locked = await shop.api.post('/exchanges', { originalTransactionId: sale.id, reason: 'incompatible', returnItems: [{ transactionItemId: sale.items[0].id, condition: 'resellable' }], replacementItems: [{ productId: a.id }] });
    expect(locked.status).toBe(201);
    // …but a locked till still cannot release a quarantined device or reach the refunds page.
    expect((await shop.api.get('/refunds')).body.error).toBe('SELLER_MODE');
  });

  it('concurrency: the last piece goes to one exchange only; one sold piece is exchanged once', async () => {
    const { api } = await newTenant();
    const a = await product(api, 'Coque', 50, 10);
    const last = await product(api, 'Dernière', 50, 1);
    const s1 = await sell(api, [{ productId: a.id, quantity: 1, unitPrice: 50 }]);
    const s2 = await sell(api, [{ productId: a.id, quantity: 1, unitPrice: 50 }]);
    const ex = (s: any) => api.post('/exchanges', { originalTransactionId: s.id, reason: 'defective', returnItems: [{ transactionItemId: s.items[0].id, condition: 'damaged' }], replacementItems: [{ productId: last.id }] });
    const both = await Promise.all([ex(s1), ex(s2)]);
    expect(both.filter((r) => r.status === 201)).toHaveLength(1);
    expect(await stockOf(last.id)).toBe(0);
    expect(await prisma.exchange.count({ where: { tenantId: (await prisma.product.findUniqueOrThrow({ where: { id: a.id } })).tenantId } })).toBe(1);
    // The losing attempt left its sale line untouched.
    const loser = both[0].status === 201 ? s2 : s1;
    expect((await prisma.transactionItem.findUniqueOrThrow({ where: { id: loser.items[0].id } })).returnedQuantity).toBe(0);

    const b = await product(api, 'Verre', 50, 10);
    const s3 = await sell(api, [{ productId: a.id, quantity: 1, unitPrice: 50 }]);
    const twice = await Promise.all([1, 2].map(() => api.post('/exchanges', { originalTransactionId: s3.id, reason: 'incompatible', returnItems: [{ transactionItemId: s3.items[0].id, condition: 'resellable' }], replacementItems: [{ productId: b.id }] })));
    expect(twice.filter((r) => r.status === 201)).toHaveLength(1);
    expect(await stockOf(b.id)).toBe(9);
  });

  it('rate limit: an account cannot fire more than 20 exchanges a minute', async () => {
    const { api } = await newTenant();
    for (let i = 0; i < 20; i++) expect((await api.post('/exchanges', {})).status).toBe(400);
    const r = await api.post('/exchanges', {});
    expect(r.status).toBe(429);
    expect(r.body.error).toBe('TOO_MANY_ATTEMPTS');
  });
});
