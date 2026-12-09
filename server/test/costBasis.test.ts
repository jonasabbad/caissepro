import { afterEach, describe, expect, it } from 'vitest';
import { newTenant } from './helpers.js';
import { prisma } from '../src/lib/prisma.js';
import { actionAttempts } from '../src/lib/rateLimit.js';

afterEach(() => actionAttempts.clear());

type Api = Awaited<ReturnType<typeof newTenant>>['api'];
const day = new Date().toISOString().slice(0, 10);
const sell = async (api: Api, item: Record<string, unknown>, amount: number) =>
  (await api.post('/checkout', { items: [{ quantity: 1, ...item, unitPrice: amount }], payments: [{ method: 'cash', amount }] })).body.data.transaction;
/** Every screen's profit for today: they must agree. */
async function figures(api: Api) {
  const pnl = (await api.get(`/reports/profit-loss?dateFrom=${day}&dateTo=${day}`)).body.data;
  const entries = (await api.get(`/reports/profit-loss/entries?dateFrom=${day}&dateTo=${day}&limit=100`)).body.data;
  const kpis = (await api.get(`/dashboard/kpis?startDate=${day}&endDate=${day}`)).body.data.kpis;
  const sales = (await api.get(`/reports?type=sales&startDate=${day}&endDate=${day}`)).body.data.report;
  const trend = (await api.get(`/dashboard/sales-trend?startDate=${day}&endDate=${day}`)).body.data;
  const today = (trend.trend ?? trend).find?.((d: any) => d.date === day);
  const byType = (type: string) => entries.entries.filter((e: any) => e.type === type);
  return { pnl: pnl.summary, costs: pnl.costs, entries, byType, realProfit: kpis.realProfit.total, sales: sales.summary ?? sales, today };
}

describe('cost basis of sales, returns, exchanges and write-offs', () => {
  it('your case: cost 50, sold 150 and 130, the 150 one exchanged as defective for the same item: Real Profit stays 180, Sales 280', async () => {
    const { api } = await newTenant();
    const p = (await api.post('/products', { name: 'AirPods 4', costPrice: 50, retailPrice: 150, stockQuantity: 10 })).body.data.product;
    const s1 = await sell(api, { productId: p.id }, 150); // profit 100
    await sell(api, { productId: p.id }, 130); // profit 80
    expect((await figures(api)).realProfit).toBe(180);

    const ex = await api.post('/exchanges', { originalTransactionId: s1.id, reason: 'defective', returnItems: [{ transactionItemId: s1.items[0].id, quantity: 1, condition: 'damaged' }], replacementItems: [{ productId: p.id, quantity: 1 }] });
    expect(ex.status).toBe(201);
    const f = await figures(api);
    // The broken AirPods is kept in the shop's defective stock at its 50 (an asset, not a loss): the swap changes nothing.
    expect(f.pnl).toMatchObject({ grossSales: 280, refunds: 0, revenue: 280, cogs: 100, grossProfit: 180, writeOffs: 0 });
    expect(f.realProfit).toBe(180);
    expect(f.sales).toMatchObject({ totalSales: 280, totalProfit: 180 });
    expect(f.today).toMatchObject({ sales: 280, profit: 180 });
    expect(f.byType('exchange')[0]).toMatchObject({ income: 0, profitImpact: 0 });
    expect(f.byType('write_off')).toHaveLength(0);
    expect(f.entries.totals.profitImpact).toBe(180);
    // Stock: 10 − 1 − 1 − 1 (replacement) = 7 sellable; the broken one is in defective stock, not sellable.
    expect(Number((await prisma.product.findUniqueOrThrow({ where: { id: p.id } })).stockQuantity)).toBe(7);
    const moves = await prisma.inventoryMovement.findMany({ where: { productId: p.id, type: { in: ['return', 'defective'] } }, orderBy: { createdAt: 'asc' } });
    expect(moves.map((m) => [m.type, m.quantity])).toEqual([['return', 1], ['defective', -1]]);
    const [d] = (await api.get('/defective-items')).body.data.rows;
    expect(d).toMatchObject({ kind: 'product', source: 'exchange', status: 'quarantined', inShop: true, unitCost: 50, value: 50, actions: ['released', 'written_off'] });
  });

  it('an item kept in defective stock: written off later, its cost is a loss once, that day; put back on sale, it is sellable stock again with no profit effect', async () => {
    const { api } = await newTenant();
    const p = (await api.post('/products', { name: 'Chargeur', costPrice: 100, retailPrice: 150, stockQuantity: 10 })).body.data.product;
    const s1 = (await api.post('/checkout', { items: [{ productId: p.id, quantity: 2, unitPrice: 150 }], payments: [{ method: 'cash', amount: 300 }] })).body.data.transaction;
    const ex = (k: number) => api.post('/exchanges', { originalTransactionId: s1.id, reason: 'defective', returnItems: [{ transactionItemId: s1.items[0].id, quantity: 1, condition: 'damaged' }], replacementItems: [{ productId: p.id, quantity: 1 }] }).then((r) => (expect(r.status).toBe(201), k));
    await ex(1);
    await ex(2);
    // 2 × (150 − 100) = 100, both broken pieces kept aside.
    expect((await figures(api)).realProfit).toBe(100);
    const [a, b] = (await api.get('/defective-items')).body.data.rows;
    expect((await api.post(`/defective-items/${a.id}/disposition`, { status: 'written_off', note: 'HS' })).status).toBe(200);
    let f = await figures(api);
    expect(f.realProfit).toBe(0); // the 100 it cost is lost now, once
    expect(f.pnl.writeOffs).toBe(100);
    expect(f.byType('write_off')).toMatchObject([{ expense: 100, profitImpact: -100, category: 'products' }]);
    expect(f.today.profit).toBe(0);
    // Final: it cannot be put back on sale or turned into "returned to supplier" (that would erase the loss).
    expect((await api.post(`/defective-items/${a.id}/disposition`, { status: 'released' })).status).toBe(400);
    expect((await api.post(`/defective-items/${a.id}/disposition`, { status: 'returned_to_supplier' })).status).toBe(400);

    const before = Number((await prisma.product.findUniqueOrThrow({ where: { id: p.id } })).stockQuantity);
    expect((await api.post(`/defective-items/${b.id}/disposition`, { status: 'released', note: 'Testé OK' })).status).toBe(200);
    expect(Number((await prisma.product.findUniqueOrThrow({ where: { id: p.id } })).stockQuantity)).toBe(before + 1);
    f = await figures(api);
    expect(f.realProfit).toBe(0);
    expect((await api.get('/defective-items?status=released')).body.data.rows[0]).toMatchObject({ id: b.id, inShop: false, actions: [] });
  });

  it('a plain return of a damaged product is still written off at once, at the cost its sale recorded', async () => {
    const { api } = await newTenant();
    const p = (await api.post('/products', { name: 'Coque', costPrice: 50, retailPrice: 150, stockQuantity: 5 })).body.data.product;
    const s1 = await sell(api, { productId: p.id }, 150);
    await api.put(`/products/${p.id}`, { costPrice: 100 }); // a later purchase price does not change that sale's cost
    expect((await api.post('/checkout/return', { items: [{ productName: 'Coque', transactionItemId: s1.items[0].id, quantity: 1, refundAmount: 150, condition: 'damaged' }], refundMethod: 'cash' })).status).toBe(200);
    const f = await figures(api);
    expect(f.realProfit).toBe(-50); // 150 in, 150 back, the 50 piece lost
    expect(f.byType('write_off')[0]).toMatchObject({ expense: 50, profitImpact: -50 });
    expect(f.byType('return')[0]).toMatchObject({ income: -150, profitImpact: -100 });
    const [d] = (await api.get('/defective-items')).body.data.rows;
    expect(d).toMatchObject({ status: 'written_off', inShop: false, value: 50, actions: ['returned_to_supplier'] });
  });

  it('a returned device takes back the cost its sale recorded, even if its purchase price was edited since', async () => {
    const { api } = await newTenant();
    const unit = (await api.post('/phone-seller/sold-units', { brand: 'Apple', model: 'iPhone 13', purchasePrice: 3000, salePrice: 4000 })).body.data.unit;
    await sell(api, { soldUnitId: unit.id }, 4000); // profit 1000
    await prisma.soldUnit.update({ where: { id: unit.id }, data: { purchasePrice: 3500 } }); // edited after the sale
    expect((await api.post('/checkout/return', { items: [{ productName: 'iPhone 13', soldUnitId: unit.id, quantity: 1, refundAmount: 4000, condition: 'damaged' }], refundMethod: 'cash' })).status).toBe(200);
    // Sale and return cancel out exactly: the device is back (in defective stock) at the 3000 the sale charged.
    let f = await figures(api);
    expect(f.realProfit).toBe(0);
    const [d] = (await api.get('/defective-items')).body.data.rows;
    expect(d).toMatchObject({ kind: 'device', status: 'quarantined', value: 3000 });
    // Written off: a loss of that same 3000, on every screen.
    expect((await api.post(`/defective-items/${d.id}/disposition`, { status: 'written_off' })).status).toBe(200);
    f = await figures(api);
    expect(f.realProfit).toBe(-3000);
    expect(f.sales.totalProfit).toBe(-3000);
    expect(f.today?.profit).toBe(-3000);
  });
});
