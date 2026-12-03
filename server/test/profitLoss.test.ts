import { describe, expect, it } from 'vitest';
import { newTenant } from './helpers.js';

const day = (d = new Date()) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const noon = () => {
  const d = new Date();
  d.setHours(12, 0, 0, 0);
  return d.toISOString();
};

/** Valid 15-digit IMEIs (Luhn), unique per call. */
let imeiSeq = 35_200_000_000_000;
function nextImei() {
  const body = String(imeiSeq++).padStart(14, '0');
  let sum = 0;
  for (let i = 0; i < 14; i++) {
    let d = Number(body[13 - i]);
    if (i % 2 === 0) d *= 2;
    sum += d > 9 ? d - 9 : d;
  }
  return body + ((10 - (sum % 10)) % 10);
}

/** 10 phones bought at 1 000 DH from a supplier (received, 4 000 DH paid); 3 sold at 1 500 DH. */
async function tenPhonesThreeSold() {
  const t = await newTenant();
  const { api } = t;
  const supplier = (await api.post('/suppliers', { name: 'Grossiste', phone: '0600' })).body.data.supplier;
  const order = (
    await api.post('/supplier-orders', {
      supplierId: supplier.id,
      items: [{ itemType: 'unit', productName: 'Apple iPhone 13', quantityOrdered: 10, unitCost: 1000, defaultSalePrice: 1500, deviceType: 'phone', brand: 'Apple', model: 'iPhone 13' }],
    })
  ).body.data.order;
  await api.post(`/supplier-orders/${order.id}/submit`);
  await api.patch(`/supplier-orders/${order.id}/items/${order.items[0].id}/units`, { units: Array.from({ length: 10 }, () => ({ imei: nextImei() })) });
  await api.post(`/supplier-orders/${order.id}/convert-all-units`);
  await api.post(`/supplier-orders/${order.id}/payment`, { amount: 4000 }); // a supplier payment is not an expense
  const phones = (await api.get('/phone-seller/sold-units?limit=50')).body.data.units;
  for (const p of phones.slice(0, 3)) await api.post('/checkout', { items: [{ soldUnitId: p.id, quantity: 1, unitPrice: 1500 }], payments: [{ method: 'cash', amount: 1500 }] });
  const pnl = async () => (await api.get(`/reports/profit-loss?dateFrom=${day()}&dateTo=${day()}`)).body.data;
  const entries = async (q = '') => (await api.get(`/reports/profit-loss/entries?dateFrom=${day()}&dateTo=${day()}&limit=500${q}`)).body.data;
  return { ...t, supplier, order, phones, pnl, entries };
}

describe('profit & loss: unsold stock is inventory, not an expense', () => {
  it('10 phones bought at 1 000, 3 sold at 1 500: revenue 4 500, COGS 3 000, gross profit 1 500; the 7 others stay in stock', async () => {
    const { pnl, entries, api } = await tenPhonesThreeSold();
    const r = await pnl();
    expect(r.summary).toMatchObject({ revenue: 4500, refunds: 0, costOfSales: 3000, cogs: 3000, grossProfit: 1500, expenses: 0, netProfit: 1500, purchases: 10000, grossMargin: 33.33 });
    expect(r.income.find((i: any) => i.key === 'devices')).toMatchObject({ amount: 4500, quantity: 3 });
    expect(r.costs.find((c: any) => c.key === 'devices')).toMatchObject({ amount: 3000 });
    expect(r.purchases).toMatchObject({ total: 10000, count: 1 });
    // The 7 phones left stay in stock at their cost (7 000), not deducted anywhere.
    const left = (await api.get('/phone-seller/sold-units?sold=false&limit=50')).body.data.units;
    expect([left.length, left.reduce((s: number, u: any) => s + Number(u.purchasePrice), 0)]).toEqual([7, 7000]);

    // The records: 3 sales (+500 each), the purchase with no profit impact; the impacts add up to the net profit.
    const e = await entries();
    expect(e.entries.filter((x: any) => x.type === 'sale').map((x: any) => x.profitImpact)).toEqual([500, 500, 500]);
    expect(e.entries.find((x: any) => x.type === 'purchase')).toMatchObject({ stock: 10000, income: 0, expense: 0, profitImpact: 0 });
    expect(e.totals.profitImpact).toBe(r.summary.netProfit);
  });

  it('returns, repairs, expenses, cancellations and cash movements: each counted once, by the existing rules', async () => {
    const { pnl, entries, api, store, phones } = await tenPhonesThreeSold();
    const coque = (await api.post('/products', { name: 'Coque', costPrice: 10, retailPrice: 50, stockQuantity: 20 })).body.data.product;

    // Products: 4 cases sold (200, cost 40), then 1 returned with a full refund (−50, cost back 10).
    const sale = (await api.post('/checkout', { items: [{ productId: coque.id, quantity: 4, unitPrice: 50 }], payments: [{ method: 'cash', amount: 200 }] })).body.data.transaction;
    const sold = (await api.get('/transactions/sold-items?query=Coque')).body.data.items;
    await api.post('/checkout/return', { items: [{ transactionItemId: sold[0].transactionItemId, productName: 'Coque', originalTransactionId: sale.id, originalAmount: 50, refundAmount: 50, quantity: 1 }] });
    // A cancelled sale counts for nothing.
    const cancelled = (await api.post('/checkout', { items: [{ soldUnitId: phones[5].id, quantity: 1, unitPrice: 1500 }], payments: [{ method: 'cash', amount: 1500 }] })).body.data.transaction;
    expect((await api.post(`/transactions/${cancelled.id}/cancel`, { reason: 'erreur' })).status).toBe(200);

    // A realized repair: 600 charged, 150 part + 100 technician → profit 350. An unpaid one is not realized.
    const customer = (await api.post('/customers', { firstName: 'Walid', lastName: 'A' })).body.data.customer;
    const repair = (await api.post('/repairs', { customerId: customer.id, deviceDescription: 'iPhone 11 - écran', fixedPrice: 600 })).body.data.repair;
    await api.post(`/repairs/${repair.id}/expenses`, { type: 'part', description: 'Écran', amount: 150 });
    await api.post(`/repairs/${repair.id}/expenses`, { type: 'labor', description: 'Pose', amount: 100 });
    await api.patch(`/repairs/${repair.id}/status`, { status: 'in_progress' });
    await api.patch(`/repairs/${repair.id}/status`, { status: 'completed' });
    await api.post(`/repairs/${repair.id}/payments`, { amount: 600, method: 'cash' });
    const unpaid = (await api.post('/repairs', { customerId: customer.id, deviceDescription: 'Samsung - batterie', fixedPrice: 300 })).body.data.repair;
    await api.patch(`/repairs/${unpaid.id}/status`, { status: 'in_progress' });
    await api.patch(`/repairs/${unpaid.id}/status`, { status: 'completed' });

    // Expenses: rent 1 000 and electricity 200; a deleted one is not counted.
    await api.post('/expenses', { title: 'Loyer', category: 'rent', amount: 1000, date: noon(), paymentMethod: 'bank_transfer' });
    await api.post('/expenses', { title: 'Électricité', category: 'utilities', amount: 200, date: noon(), paymentMethod: 'cash' });
    const wrong = (await api.post('/expenses', { title: 'Erreur', category: 'other', amount: 999, date: noon(), paymentMethod: 'card' })).body.data.expense;
    await api.delete(`/expenses/${wrong.id}`);

    // Moving cash in and out of the drawer is neither income nor expense.
    await api.post(`/stores/${store.id}/caisse/cash-in`, { amount: 5000, reason: 'Apport de fonds' });
    await api.post(`/stores/${store.id}/caisse/cash-out`, { amount: 3000, reason: 'Dépôt banque' });

    const r = await pnl();
    // Revenue: 4 500 phones + 200 − 50 cases + 600 repair = 5 250.
    // Cost of sales: 3 000 phones + 40 − 10 cases + 250 repair costs = 3 280. Gross profit 1 970. Net 1 970 − 1 200 = 770.
    expect(r.summary).toMatchObject({ grossSales: 5300, refunds: 50, revenue: 5250, cogs: 3030, repairCosts: 250, costOfSales: 3280, grossProfit: 1970, expenses: 1200, netProfit: 770, purchases: 10000 });
    const by = (rows: any[]) => Object.fromEntries(rows.map((x) => [x.key, x.amount]));
    expect(by(r.income)).toEqual({ products: 150, devices: 4500, repairs: 600, other: 0 });
    expect(by(r.costs)).toEqual({ products: 30, devices: 3000, repairParts: 150, repairLabor: 100 });
    expect(by(r.expenses)).toEqual({ rent: 1000, utilities: 200 });
    // Same figures as the dashboard's / reports' business profit for the period.
    const sales = (await api.get(`/reports?type=sales&dateFrom=${day()}&dateTo=${day()}`)).body.data.report;
    expect(sales.profit.totals).toMatchObject({ revenue: 5250, grossProfit: 1970, directExpenses: 1200, netProfit: 770 });

    // Records: every impact adds up to the net profit; filters by type and search.
    const e = await entries();
    expect(e.totals.profitImpact).toBe(770);
    expect(e.entries.map((x: any) => x.type).sort()).toEqual(['expense', 'expense', 'purchase', 'repair', 'return', 'sale', 'sale', 'sale', 'sale']);
    expect(e.entries.find((x: any) => x.type === 'repair')).toMatchObject({ income: 600, expense: 250, profitImpact: 350 });
    expect(e.entries.find((x: any) => x.type === 'return')).toMatchObject({ income: -50, profitImpact: -40 });
    const onlyExpenses = await entries('&type=expense');
    expect([onlyExpenses.meta.total, onlyExpenses.totals.expense, onlyExpenses.totals.profitImpact]).toEqual([2, 1200, -1200]);
    expect((await entries('&query=loyer')).entries.map((x: any) => x.description)).toEqual(['Loyer']);
    const page = (await api.get(`/reports/profit-loss/entries?dateFrom=${day()}&dateTo=${day()}&limit=4&page=3`)).body.data;
    expect([page.entries.length, page.meta.totalPages]).toEqual([1, 3]);

    // The monthly trend ends with this month, with the same figures.
    const month = r.trend.at(-1);
    expect(month).toMatchObject({ month: day().slice(0, 7), revenue: 5250, grossProfit: 1970, expenses: 1200, netProfit: 770 });
    expect(r.trend.length).toBeGreaterThanOrEqual(6);
  });

  it('managers only; an inverted period is refused', async () => {
    const { api } = await newTenant({ roles: ['cashier'] });
    expect((await api.get(`/reports/profit-loss?dateFrom=${day()}&dateTo=${day()}`)).status).toBe(403);
    expect((await api.get(`/reports/profit-loss/entries?dateFrom=${day()}&dateTo=${day()}`)).status).toBe(403);
    const m = await newTenant();
    expect((await m.api.get('/reports/profit-loss?dateFrom=2026-05-10&dateTo=2026-05-01')).status).toBe(400);
  });
});
