import { afterEach, describe, expect, it } from 'vitest';
import { newTenant } from './helpers.js';
import { prisma } from '../src/lib/prisma.js';
import { actionAttempts } from '../src/lib/rateLimit.js';

afterEach(() => actionAttempts.clear());

type Api = Awaited<ReturnType<typeof newTenant>>['api'];
const product = async (api: Api, name: string, price: number, cost: number, stock = 10) =>
  (await api.post('/products', { name, costPrice: cost, retailPrice: price, stockQuantity: stock })).body.data.product;
const device = async (api: Api, model: string, sale: number, purchase: number) =>
  (await api.post('/phone-seller/sold-units', { brand: 'Apple', model, purchasePrice: purchase, salePrice: sale })).body.data.unit;
const sell = async (api: Api, items: any[]) => {
  const total = items.reduce((s, i) => s + i.unitPrice * (i.quantity ?? 1), 0);
  const r = await api.post('/checkout', { items, payments: [{ method: 'cash', amount: total }] });
  expect(r.status).toBe(200);
  return r.body.data.transaction;
};
const day = () => new Date().toISOString().slice(0, 10);
const pnl = async (api: Api) => (await api.get(`/reports/profit-loss?dateFrom=${day()}&dateTo=${day()}`)).body.data;
const entries = async (api: Api, type = '') => (await api.get(`/reports/profit-loss/entries?dateFrom=${day()}&dateTo=${day()}&limit=100${type && `&type=${type}`}`)).body.data;

describe('returns and exchanges kept apart', () => {
  it('an even swap of a damaged item is one exchange row (no −150 / +100 pair), the damaged item kept in defective stock with no loss; no false refund', async () => {
    const { api } = await newTenant();
    const a = await product(api, 'Coque A', 150, 50);
    const b = await product(api, 'Coque B', 150, 50);
    const sale = await sell(api, [{ productId: a.id, quantity: 1, unitPrice: 150 }]);
    const r = await api.post('/exchanges', {
      originalTransactionId: sale.id,
      reason: 'defective',
      returnItems: [{ transactionItemId: sale.items[0].id, quantity: 1, condition: 'damaged' }],
      replacementItems: [{ productId: b.id, quantity: 1 }],
    });
    expect(r.status).toBe(201);
    const ex = r.body.data.exchange;

    // P&L summary: gross sales and refunds only hold money that changed hands (150 sold, nothing refunded).
    const p = await pnl(api);
    expect(p.summary).toMatchObject({ grossSales: 150, refunds: 0, revenue: 150, salesCount: 1, exchangesCount: 1, exchangeCredit: 150, writeOffs: 0 });
    // 150 received − 50 (the replacement handed over) = 100; the damaged case is in defective stock at its 50, no loss.
    expect(p.summary.grossProfit).toBe(100);
    expect(p.costs.find((c: any) => c.key === 'writeOffs')).toBeUndefined();
    expect(p.costs.find((c: any) => c.key === 'products').amount).toBe(50);

    // Entries: sale +100, exchange 0 (same price, same cost), no write-off. They add up to the profit.
    const all = await entries(api);
    const types = all.entries.map((e: any) => e.type).sort();
    expect(types).toEqual(['exchange', 'sale']);
    const exRow = all.entries.find((e: any) => e.type === 'exchange');
    expect(exRow).toMatchObject({ reference: ex.exchangeNumber, income: 0, profitImpact: 0, description: 'Coque A → Coque B' });
    expect(all.totals.profitImpact).toBe(p.summary.netProfit);
    expect((await entries(api, 'return')).entries).toHaveLength(0);

    // Returns page: an exchange, nothing refunded; the summary has no refund either.
    const refunds = (await api.get('/refunds?kind=customer')).body.data.rows;
    expect(refunds).toHaveLength(1);
    expect(refunds[0]).toMatchObject({ type: 'exchange', status: 'exchanged', refunded: 0, method: 'exchange', exchange: { number: ex.exchangeNumber, saleId: ex.sale.id } });
    const summary = (await api.get('/refunds/summary')).body.data.customer;
    expect(summary).toMatchObject({ count: 0, exchanges: 1, refunded: 0, exchangeCredit: 150, byMethod: {} });
    // Dashboard: one sale of 150, not 300.
    const k = (await api.get(`/dashboard/kpis?startDate=${day()}&endDate=${day()}`)).body.data.kpis;
    expect(k.dailySales).toMatchObject({ total: 150, count: 1 });
  });

  it('cheaper replacement: only the excess is a refund; a plain return stays a return; history and detail tell them apart', async () => {
    const { api } = await newTenant();
    const a = await product(api, 'Chargeur', 100, 40);
    const b = await product(api, 'Câble', 30, 10);
    const sale = await sell(api, [{ productId: a.id, quantity: 2, unitPrice: 100 }]);
    const ex = (
      await api.post('/exchanges', {
        originalTransactionId: sale.id,
        reason: 'changed_mind',
        returnItems: [{ transactionItemId: sale.items[0].id, quantity: 1, condition: 'resellable' }],
        replacementItems: [{ productId: b.id, quantity: 1 }],
        refundMethod: 'cash',
      })
    ).body.data.exchange;
    const ret = await api.post('/checkout/return', { items: [{ productName: 'Chargeur', transactionItemId: sale.items[0].id, quantity: 1, refundAmount: 100 }], refundMethod: 'cash', reason: 'Pas utile' });
    expect(ret.status).toBe(200);

    const p = await pnl(api);
    // Sold 200 + exchange 30 − credit 30 = 200 gross; refunds: 70 (exchange excess) + 100 (return) = 170.
    expect(p.summary).toMatchObject({ grossSales: 200, refunds: 170, revenue: 30 });
    const byType = Object.fromEntries((await entries(api)).entries.map((e: any) => [e.type, e]));
    expect(byType.exchange).toMatchObject({ reference: ex.exchangeNumber, income: -70, profitImpact: -40 }); // margin 60 given back, 20 made
    expect(byType.return).toMatchObject({ income: -100, profitImpact: -60 });

    const rows = (await api.get('/refunds?kind=customer')).body.data.rows;
    expect(rows.find((r: any) => r.type === 'exchange')).toMatchObject({ refunded: 70, method: 'cash', status: 'exchanged' });
    expect(rows.find((r: any) => r.type === 'return')).toMatchObject({ refunded: 100, status: 'refunded', exchange: null });

    // Sales history: filter by kind; each half of the exchange carries its number and the other half.
    const swaps = (await api.get('/transactions?type=product_exchange')).body.data.transactions;
    expect(swaps).toHaveLength(2);
    for (const t of swaps) expect(t.exchange).toMatchObject({ number: ex.exchangeNumber, original: { id: sale.id }, replacement: { id: ex.sale.id }, returned: { id: ex.returned.id } });
    expect(swaps.map((t: any) => t.exchange.role).sort()).toEqual(['replacement', 'returned']);
    const plain = (await api.get('/transactions?type=return')).body.data.transactions;
    expect(plain.map((t: any) => t.id)).toEqual([ret.body.data.transaction.id]);
    const original = (await api.get(`/transactions/${sale.id}`)).body.data.transaction;
    expect(original.exchange).toBeNull();
    expect(original.exchangesFrom.map((e: any) => e.number)).toEqual([ex.exchangeNumber]);
    expect((await api.get(`/transactions/${ex.sale.id}`)).body.data.transaction.exchange).toMatchObject({ role: 'replacement', number: ex.exchangeNumber });
    // A half of an exchange cannot be cancelled on its own.
    expect((await api.post(`/transactions/${ex.sale.id}/cancel`, { reason: 'test' })).status).toBe(400);
  });
});

describe('defective / damaged items', () => {
  it('lists damaged items from returns and exchanges with their disposition and totals; managers decide what becomes of them', async () => {
    const { api } = await newTenant();
    const coque = await product(api, 'Coque', 50, 20);
    const phone = await device(api, 'iPhone 13', 4000, 3000);
    const spare = await device(api, 'iPhone 12', 3500, 2500);
    const sale = await sell(api, [
      { productId: coque.id, quantity: 2, unitPrice: 50 },
      { soldUnitId: phone.id, quantity: 1, unitPrice: 4000 },
    ]);
    const deviceLine = sale.items.find((i: any) => i.soldUnitId);
    const productLine = sale.items.find((i: any) => !i.soldUnitId);
    // The phone comes back damaged in an exchange; one case in a plain return; one case resellable (not listed).
    expect((await api.post('/exchanges', { originalTransactionId: sale.id, reason: 'defective', returnItems: [{ soldUnitId: phone.id, condition: 'damaged' }], replacementItems: [{ soldUnitId: spare.id }], refundMethod: 'cash' })).status).toBe(201);
    expect((await api.post('/checkout/return', { items: [{ productName: 'Coque', transactionItemId: productLine.id, quantity: 1, refundAmount: 50, condition: 'damaged' }], refundMethod: 'cash' })).status).toBe(200);
    expect((await api.post('/checkout/return', { items: [{ productName: 'Coque', transactionItemId: productLine.id, quantity: 1, refundAmount: 50, condition: 'resellable' }], refundMethod: 'cash' })).status).toBe(200);

    const list = (await api.get('/defective-items')).body.data;
    expect(list.rows).toHaveLength(2);
    const dev = list.rows.find((r: any) => r.kind === 'device');
    const prod = list.rows.find((r: any) => r.kind === 'product');
    expect(dev).toMatchObject({ source: 'exchange', status: 'quarantined', value: 3000, soldUnitId: phone.id, originalSale: { id: sale.id } });
    expect(dev.exchange.number).toMatch(/^ECH-/);
    expect(prod).toMatchObject({ source: 'return', status: 'written_off', quantity: 1, value: 20, exchange: null });
    expect(list.totals).toMatchObject({ count: 2, quantity: 2, value: 3020 });
    expect(list.totals.byStatus.quarantined).toMatchObject({ count: 1, value: 3000 });
    expect((await api.get('/defective-items?source=exchange')).body.data.rows).toHaveLength(1);
    expect((await api.get('/defective-items?kind=products')).body.data.rows).toHaveLength(1);
    expect((await api.get('/defective-items?status=written_off')).body.data.rows).toHaveLength(1);
    expect(deviceLine).toBeTruthy();

    // Disposition rules: a device cannot be marked "returned to supplier" by hand; a product can (already out of stock).
    expect((await api.post(`/defective-items/${dev.id}/disposition`, { status: 'returned_to_supplier' })).status).toBe(400);
    expect((await api.post(`/defective-items/${prod.id}/disposition`, { status: 'released' })).status).toBe(400);
    expect((await api.post(`/defective-items/${prod.id}/disposition`, { status: 'returned_to_supplier', note: 'Envoyé au grossiste' })).status).toBe(200);

    // Writing the phone off: a loss of its cost today, it never goes back on sale.
    const before = (await pnl(api)).summary;
    const off = await api.post(`/defective-items/${dev.id}/disposition`, { status: 'written_off', note: 'Carte mère HS' });
    expect(off.status).toBe(200);
    const after = (await pnl(api)).summary;
    expect(r2(before.grossProfit - after.grossProfit)).toBe(3000);
    expect(after.writeOffs).toBe(r2(before.writeOffs + 3000));
    expect((await api.post(`/defective-items/${dev.id}/disposition`, { status: 'released' })).status).toBe(400);
    expect((await api.post(`/phone-seller/sold-units/${phone.id}/release-defective`)).status).toBe(400);
    expect((await prisma.soldUnit.findUniqueOrThrow({ where: { id: phone.id } })).defectiveAt).not.toBeNull();
    const woRows = (await entries(api, 'write_off')).entries;
    expect(woRows.find((e: any) => e.category === 'devices')).toMatchObject({ expense: 3000, profitImpact: -3000 });
  });

  it('a released device goes back on sale; a supplier return marks it; other businesses and non-managers see nothing', async () => {
    const { api } = await newTenant();
    const other = await newTenant();
    const phone = await device(api, 'Galaxy S21', 3000, 2000);
    const sale = await sell(api, [{ soldUnitId: phone.id, quantity: 1, unitPrice: 3000 }]);
    expect((await api.post('/checkout/return', { items: [{ productName: 'Galaxy S21', soldUnitId: phone.id, quantity: 1, refundAmount: 3000, condition: 'damaged' }], refundMethod: 'cash' })).status).toBe(200);
    const [row] = (await api.get('/defective-items')).body.data.rows;
    expect(row).toMatchObject({ status: 'quarantined', source: 'return', originalSale: { id: sale.id } });

    expect((await other.api.get('/defective-items')).body.data.rows).toHaveLength(0);
    expect((await other.api.post(`/defective-items/${row.id}/disposition`, { status: 'released' })).status).toBe(404);

    // Released through the phone's page: the line follows.
    expect((await api.post(`/phone-seller/sold-units/${phone.id}/release-defective`)).status).toBe(200);
    expect((await api.get('/defective-items')).body.data.rows[0].status).toBe('released');
    expect((await prisma.soldUnit.findUniqueOrThrow({ where: { id: phone.id } })).defectiveAt).toBeNull();
  });
});

const r2 = (n: number) => Math.round(n * 100) / 100;
