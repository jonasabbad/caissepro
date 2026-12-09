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
  it('cost 100, sold 150 and 130, the 150 one exchanged as defective for the same item: −100 write-off, nothing counted twice', async () => {
    const { api } = await newTenant();
    const p = (await api.post('/products', { name: 'AirPods 4', costPrice: 100, retailPrice: 150, stockQuantity: 10 })).body.data.product;
    const s1 = await sell(api, { productId: p.id }, 150);
    await sell(api, { productId: p.id }, 130);
    // Before: (150 − 100) + (130 − 100) = 80.
    expect((await figures(api)).realProfit).toBe(80);

    const ex = await api.post('/exchanges', { originalTransactionId: s1.id, reason: 'defective', returnItems: [{ transactionItemId: s1.items[0].id, quantity: 1, condition: 'damaged' }], replacementItems: [{ productId: p.id, quantity: 1 }] });
    expect(ex.status).toBe(201);
    const f = await figures(api);
    // Money in: 150 + 130 = 280. Goods gone: 3 × 100 (two sold, one broken) = 300. Profit = −20 on every screen.
    expect(f.pnl).toMatchObject({ grossSales: 280, refunds: 0, revenue: 280, cogs: 300, grossProfit: -20, writeOffs: 100 });
    expect(f.realProfit).toBe(-20);
    expect(f.sales).toMatchObject({ totalSales: 280, totalProfit: -20 });
    // The swap itself changes nothing (same item, same cost); the broken one is a loss of its cost, once.
    expect(f.byType('exchange')[0]).toMatchObject({ income: 0, profitImpact: 0 });
    expect(f.byType('write_off')[0]).toMatchObject({ expense: 100, profitImpact: -100 });
    expect(f.entries.totals.profitImpact).toBe(-20);
    const [d] = (await api.get('/defective-items')).body.data.rows;
    expect(d).toMatchObject({ status: 'written_off', unitCost: 100, value: 100 });
  });

  it('cost changed between the sale and the exchange: the write-off is the cost the sale recorded (50), the replacement costs today’s 100', async () => {
    const { api } = await newTenant();
    const p = (await api.post('/products', { name: 'AirPods 4', costPrice: 50, retailPrice: 150, stockQuantity: 10 })).body.data.product;
    const s1 = await sell(api, { productId: p.id }, 150); // recorded cost 50 → profit 100
    await api.put(`/products/${p.id}`, { costPrice: 100 }); // a new purchase at 100 (last purchase price)
    expect(Number((await prisma.product.findUniqueOrThrow({ where: { id: p.id } })).costPrice)).toBe(100);
    await sell(api, { productId: p.id }, 130); // recorded cost 100 → profit 30
    expect((await figures(api)).realProfit).toBe(130);

    expect((await api.post('/exchanges', { originalTransactionId: s1.id, reason: 'defective', returnItems: [{ transactionItemId: s1.items[0].id, quantity: 1, condition: 'damaged' }], replacementItems: [{ productId: p.id, quantity: 1 }] })).status).toBe(201);
    const f = await figures(api);
    // Money 280 − goods (50 broken + 100 + 100) = 30. The 50 written off is the broken unit's recorded cost; the
    // exchange line's −50 is the margin lost by handing over a unit that cost 100 instead of 50. Total −100, once.
    expect(f.realProfit).toBe(30);
    expect(f.byType('write_off')[0]).toMatchObject({ expense: 50, profitImpact: -50 });
    expect(f.byType('exchange')[0]).toMatchObject({ income: 0, profitImpact: -50 });
    expect(f.entries.totals.profitImpact).toBe(30);
    expect((await api.get('/defective-items')).body.data.rows[0]).toMatchObject({ unitCost: 50, value: 50 });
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
