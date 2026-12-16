import { randomUUID } from 'node:crypto';
import bcrypt from 'bcryptjs';
import { describe, expect, it } from 'vitest';
import { client, getApp, localDay, newTenant } from './helpers.js';
import { prisma } from '../src/lib/prisma.js';
import { routePermission } from '../src/lib/permissions.js';

/**
 * Batch 2 of the security fixes (owner's decisions of 2026-12-11, see the security reports): who may move cash, see
 * costs and profit, re-attribute sales, archive invoices, give discounts, correct stock and order from suppliers.
 */
type T = Awaited<ReturnType<typeof newTenant>>;
const today = localDay();

async function signIn(email: string, password: string) {
  const app = await getApp();
  const r = await app.inject({ method: 'POST', url: '/api/v1/auth/login', payload: { email, password } });
  expect(r.statusCode).toBe(200);
  return client(app, r.json().data.tokens.accessToken);
}
/** A cashier whose permissions were never set (the role's defaults). */
async function cashier(t: T) {
  const email = `c-${randomUUID().slice(0, 8)}@test.local`;
  await prisma.user.create({ data: { tenantId: t.tenant.id, email, passwordHash: await bcrypt.hash('secret123', 4), firstName: 'Cash', lastName: 'Ier', roles: '["cashier"]', currentStoreId: t.store.id } });
  return signIn(email, 'secret123');
}
/** A seller account: the seller preset, or the given permissions. */
async function seller(t: T, permissions?: unknown) {
  const email = `s-${randomUUID().slice(0, 8)}@test.local`;
  const r = await t.api.post('/sellers', { firstName: 'Vend', account: { email, password: 'Vendeur-Pass-01', ...(permissions ? { permissions } : {}) } });
  expect(r.status).toBe(201);
  return signIn(email, 'Vendeur-Pass-01');
}
async function manager(t: T) {
  const email = `m-${randomUUID().slice(0, 8)}@test.local`;
  await prisma.user.create({ data: { tenantId: t.tenant.id, email, passwordHash: await bcrypt.hash('secret123', 4), firstName: 'Ma', lastName: 'Nager', roles: '["manager"]', currentStoreId: t.store.id } });
  return signIn(email, 'secret123');
}
const drawer = async (t: T) => Number((await prisma.store.findUniqueOrThrow({ where: { id: t.store.id } })).caisseBalance);
const product = async (t: T, o: Record<string, unknown> = {}) =>
  (await t.api.post('/products', { name: 'Coque', costPrice: 60, retailPrice: 100, stockQuantity: 50, ...o })).body.data.product;
const phone = async (t: T) =>
  (await t.api.post('/phone-seller/sold-units', { deviceType: 'phone', brand: 'Apple', model: 'iPhone 12', condition: 'grade_a', purchasePrice: 2000, salePrice: 2600 })).body.data.unit;
const MONEY_KEYS = ['costPrice', 'packCostPrice', 'purchasePrice', 'totalProfit', 'profit', 'grossProfit', 'netProfit', 'realProfit', 'profitBreakdown', 'margin', 'totalCost'];
/** Every money key found anywhere in a JSON answer. */
function moneyKeys(v: unknown, out = new Set<string>()): Set<string> {
  if (Array.isArray(v)) v.forEach((x) => moneyKeys(x, out));
  else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) (MONEY_KEYS.includes(k) && out.add(k), moneyKeys(x, out));
  return out;
}

describe('cash drawer (CP-05, CP-09): till access, 200 DH for sellers, count correction for managers', () => {
  it('an account without till access cannot read or move the drawer', async () => {
    const t = await newTenant();
    await t.api.post(`/stores/${t.store.id}/caisse/cash-in`, { amount: 1000, reason: 'fond' });
    const api = await seller(t, { repairs: { view: true, create: true, edit: true } });
    expect((await api.get(`/stores/${t.store.id}/caisse/balance`)).status).toBe(403);
    expect((await api.get(`/stores/${t.store.id}/caisse`)).status).toBe(403);
    expect((await api.post(`/stores/${t.store.id}/caisse/cash-in`, { amount: 10, reason: 'x' })).status).toBe(403);
    expect((await api.post(`/stores/${t.store.id}/caisse/cash-out`, { amount: 10, reason: 'x' })).status).toBe(403);
    expect((await api.post(`/stores/${t.store.id}/caisse/adjust`, { newBalance: 1, reason: 'x' })).status).toBe(403);
    expect(await drawer(t)).toBe(1000);
  });

  it('a seller with the till takes out up to 200 DH at a time; more, and the count correction, need a manager', async () => {
    const t = await newTenant();
    await t.api.post(`/stores/${t.store.id}/caisse/cash-in`, { amount: 1000, reason: 'fond' });
    const api = await seller(t);
    expect((await api.get(`/stores/${t.store.id}/caisse/balance`)).status).toBe(200);
    expect((await api.post(`/stores/${t.store.id}/caisse/cash-out`, { amount: 200, reason: 'courses' })).status).toBe(200);
    const big = await api.post(`/stores/${t.store.id}/caisse/cash-out`, { amount: 200.01, reason: 'x' });
    expect(big.status).toBe(403);
    expect(big.body.error).toBe('MANAGER_REQUIRED');
    expect((await api.post(`/stores/${t.store.id}/caisse/adjust`, { newBalance: 1, reason: 'x' })).status).toBe(403);
    expect((await api.post(`/stores/${t.store.id}/caisse/cash-in`, { amount: 50, reason: 'monnaie' })).status).toBe(200);
    expect(await drawer(t)).toBe(850);
    const m = await manager(t);
    expect((await m.post(`/stores/${t.store.id}/caisse/cash-out`, { amount: 500, reason: 'banque' })).status).toBe(200);
    expect((await m.post(`/stores/${t.store.id}/caisse/adjust`, { newBalance: 340, reason: 'comptage' })).status).toBe(200);
    expect(await drawer(t)).toBe(340);
  });

  it('a locked account (seller mode) is held to the seller limit, the owner’s included', async () => {
    const t = await newTenant();
    await t.api.post(`/stores/${t.store.id}/caisse/cash-in`, { amount: 1000, reason: 'fond' });
    await t.api.post('/auth/lock');
    expect((await t.api.post(`/stores/${t.store.id}/caisse/cash-out`, { amount: 500, reason: 'x' })).status).toBe(403);
    expect((await t.api.post(`/stores/${t.store.id}/caisse/adjust`, { newBalance: 1, reason: 'x' })).status).toBe(403);
    expect((await t.api.post(`/stores/${t.store.id}/caisse/cash-out`, { amount: 100, reason: 'x' })).status).toBe(200);
    expect(await drawer(t)).toBe(900);
  });

  it('a repair cost paid from the drawer: 200 DH at most for a seller, any amount for a manager; not from the drawer, no limit', async () => {
    const t = await newTenant();
    await t.api.post(`/stores/${t.store.id}/caisse/cash-in`, { amount: 1000, reason: 'fond' });
    const customer = (await t.api.post('/customers', { firstName: 'Walid', lastName: 'A' })).body.data.customer;
    const api = await seller(t);
    const repair = (await api.post('/repairs', { customerId: customer.id, deviceDescription: 'iPhone', fixedPrice: 100 })).body.data.repair;
    const cost = (amount: number, paidFromDrawer: boolean, who = api) => who.post(`/repairs/${repair.id}/expenses`, { type: 'part', description: 'Écran', amount, paidFromDrawer });
    const refused = await cost(50000, true);
    expect(refused.status).toBe(403);
    expect(refused.body.error).toBe('MANAGER_REQUIRED');
    expect(await drawer(t)).toBe(1000);
    expect((await cost(200, true)).status).toBe(201);
    expect((await cost(5000, false)).status).toBe(201);
    expect((await cost(300, true, await manager(t))).status).toBe(201);
    expect(await drawer(t)).toBe(500);
  });
});

describe('costs and profit (CP-04, CP-16): only accounts with the finance permission', () => {
  it('a default cashier cannot read the expenses report, nor see profit on the dashboard or in the sales report', async () => {
    const t = await newTenant();
    await t.api.post('/expenses', { title: 'Loyer', amount: 500, category: 'rent', date: today, paymentMethod: 'card' });
    const p = await product(t);
    await t.api.post('/checkout', { items: [{ productId: p.id, quantity: 1, unitPrice: 100 }], payments: [{ method: 'cash', amount: 100 }] });
    const api = await cashier(t);
    expect((await api.get(`/reports?type=expenses&dateFrom=${today}&dateTo=${today}`)).status).toBe(403);
    expect((await api.get(`/reports/export?type=expenses&dateFrom=${today}&dateTo=${today}`)).status).toBe(403);
    const kpis = await api.get('/dashboard/kpis');
    expect(kpis.status).toBe(200);
    expect(kpis.body.data.kpis.dailySales.total).toBe(100);
    expect([...moneyKeys(kpis.body)]).toEqual([]);
    const sales = await api.get(`/reports?type=sales&dateFrom=${today}&dateTo=${today}`);
    expect(sales.status).toBe(200);
    expect([...moneyKeys(sales.body)]).toEqual([]);
    const csv = await api.get(`/reports/export?type=sales&dateFrom=${today}&dateTo=${today}`);
    expect(String(csv.body)).not.toMatch(/Profit/i);
    // The owner still sees everything.
    expect((await t.api.get(`/reports?type=expenses&dateFrom=${today}&dateTo=${today}`)).status).toBe(200);
    expect(moneyKeys((await t.api.get('/dashboard/kpis')).body).has('realProfit')).toBe(true);
  });

  it('a seller sees no cost or profit on products, phones, scans, sales and their export; the owner does', async () => {
    const t = await newTenant();
    const p = await product(t, { barcode: '6111000000017' });
    const u = await phone(t);
    const sale = (await t.api.post('/checkout', { items: [{ productId: p.id, quantity: 1, unitPrice: 100 }], payments: [{ method: 'cash', amount: 100 }] })).body.data.transaction;
    const api = await seller(t);
    for (const path of ['/products', `/products/${p.id}`, '/phone-seller/sold-units', `/phone-seller/sold-units/${u.id}`, '/scan/6111000000017', '/transactions', `/transactions/${sale.id}`]) {
      const r = await api.get(path);
      expect(r.status, path).toBe(200);
      expect([...moneyKeys(r.body)], path).toEqual([]);
      expect(moneyKeys((await t.api.get(path)).body).size, `owner ${path}`).toBeGreaterThan(0);
    }
    const csv = String((await api.get('/transactions/export')).body);
    expect(csv).toContain(sale.transactionNumber);
    expect(csv).not.toMatch(/Profit/);
    expect(String((await t.api.get('/transactions/export')).body)).toMatch(/Profit/);
  });

  it('a manager account locked for a seller hides them too', async () => {
    const t = await newTenant();
    await product(t);
    const m = await manager(t);
    expect(moneyKeys((await m.get('/products')).body).size).toBeGreaterThan(0);
    await m.post('/auth/lock');
    expect([...moneyKeys((await m.get('/products')).body)]).toEqual([]);
  });

  it('a hidden cost is never wiped by an edit: it can be entered once, not changed, by an account that cannot see it', async () => {
    const t = await newTenant();
    const api = await seller(t, { products: { view: true, create: true, edit: true }, phones: { view: true, create: true, edit: true }, pos: { view: true, create: true } });
    const p = (await api.post('/products', { name: 'Câble', costPrice: 12, retailPrice: 30, stockQuantity: 5 })).body.data.product;
    expect((await api.put(`/products/${p.id}`, { name: 'Câble USB-C', costPrice: 0, retailPrice: 35 })).status).toBe(200);
    const saved = await prisma.product.findUniqueOrThrow({ where: { id: p.id } });
    expect([saved.name, Number(saved.costPrice), Number(saved.retailPrice)]).toEqual(['Câble USB-C', 12, 35]);
    const u = (await api.post('/phone-seller/sold-units', { deviceType: 'phone', brand: 'Apple', model: 'iPhone 11', condition: 'grade_a', purchasePrice: 1500, salePrice: 2000 })).body.data.unit;
    expect((await api.put(`/phone-seller/sold-units/${u.id}`, { purchasePrice: 1, salePrice: 2100 })).status).toBe(200);
    const unit = await prisma.soldUnit.findUniqueOrThrow({ where: { id: u.id } });
    expect([Number(unit.purchasePrice), Number(unit.salePrice)]).toEqual([1500, 2100]);
    // The edit form cannot tell the origin without the cost, so it sends "unknown": the purchase record stays as it is.
    expect((await api.put(`/phone-seller/sold-units/${u.id}`, { salePrice: 2200, purchaseSource: 'unknown' })).status).toBe(200);
    const again = await prisma.soldUnit.findUniqueOrThrow({ where: { id: u.id } });
    expect([Number(again.purchasePrice), Number(again.salePrice), again.purchaseSource]).toEqual([1500, 2200, unit.purchaseSource]);
  });

  it('a hidden cost is never changed by a box price at reception, nor a phone moved to a supplier purchase', async () => {
    const t = await newTenant();
    const p = (await t.api.post('/products', { name: 'Verre trempé', costPrice: 5, packSize: 10, packCostPrice: 50, retailPrice: 20, stockQuantity: 0 })).body.data.product;
    const supplier = (await t.api.post('/suppliers', { name: 'Atlas', phone: '0522000000' })).body.data.supplier;
    const u = (await t.api.post('/phone-seller/sold-units', { deviceType: 'phone', brand: 'Apple', model: 'iPhone 13', condition: 'grade_a', purchasePrice: 3000, salePrice: 3600 })).body.data.unit;
    const api = await seller(t, { products: { view: true }, inventory: { view: true, create: true, edit: true }, phones: { view: true, edit: true } });
    expect((await api.post(`/products/${p.id}/adjust-stock`, { quantity: 10, type: 'purchase', packCostPrice: 999 })).status).toBe(200);
    const saved = await prisma.product.findUniqueOrThrow({ where: { id: p.id } });
    expect([saved.stockQuantity, Number(saved.costPrice), Number(saved.packCostPrice)]).toEqual([10, 5, 50]);
    expect((await api.put(`/phone-seller/sold-units/${u.id}`, { salePrice: 3700, purchaseSource: 'supplier', supplierId: supplier.id })).status).toBe(200);
    const unit = await prisma.soldUnit.findUniqueOrThrow({ where: { id: u.id } });
    expect([Number(unit.purchasePrice), Number(unit.salePrice), unit.supplierId, unit.supplierOrderId]).toEqual([3000, 3700, null, null]);
    expect(await prisma.supplierOrder.count({ where: { tenantId: t.tenant.id } })).toBe(0); // no purchase recorded behind the owner's back
  });

  it('whoever may order from suppliers still sees the purchase prices of the orders', async () => {
    const t = await newTenant();
    const supplier = (await t.api.post('/suppliers', { name: 'Atlas', phone: '0522000000' })).body.data.supplier;
    const order = (await t.api.post('/supplier-orders', { supplierId: supplier.id, items: [{ productName: 'Coque', quantityOrdered: 3, unitCost: 9 }] })).body.data.order;
    const api = await seller(t, { supplierOrders: { view: true, create: true, edit: true } });
    const r = await api.get(`/supplier-orders/${order.id}`);
    expect(r.status).toBe(200);
    expect(Number(r.body.data.order.items[0].unitCost)).toBe(9);
  });
});

describe('team and bank details (CP-28): owner and authorized managers see them, only the owner changes them', () => {
  const RIB = '011780000012345678901234';
  const NEW_RIB = '230780000012345678909999';
  /** A manager account created by the owner, with the given permissions (null: the role's defaults). */
  async function managerWith(t: T, permissions: unknown) {
    const email = `mg-${randomUUID().slice(0, 8)}@test.local`;
    const r = await t.api.post('/sellers', { firstName: 'Resp', account: { email, password: 'Vendeur-Pass-01', role: 'manager', ...(permissions ? { permissions } : {}) } });
    expect(r.status).toBe(201);
    return signIn(email, 'Vendeur-Pass-01');
  }
  const withBank = async () => {
    const t = await newTenant();
    await prisma.tenant.update({ where: { id: t.tenant.id }, data: { businessInfo: JSON.stringify({ rib: RIB, bankName: 'CIH Bank', accountHolder: 'Boutique Essai', accountNumber: '123', ice: '001', address: 'Rue 1' }) } });
    return t;
  };
  const stored = async (t: T) => JSON.parse((await prisma.tenant.findUniqueOrThrow({ where: { id: t.tenant.id } })).businessInfo ?? '{}');
  const ALL_BUT_BANK = { dashboard: { view: true }, pos: { view: true, create: true }, sales: { view: true, create: true, edit: true }, settings: { view: true, edit: true } };

  it('the team list is for managers', async () => {
    const t = await newTenant();
    expect((await (await seller(t)).get('/settings/team')).status).toBe(403);
    expect((await (await manager(t)).get('/settings/team')).status).toBe(200);
  });

  it('bank settings: the owner and managers given "bank details" see them; other managers, sellers and cashiers do not', async () => {
    const t = await withBank();
    const bankOf = async (api: Awaited<ReturnType<typeof signIn>>) => {
      const r = await api.get('/settings/tenant');
      expect(r.status).toBe(200);
      expect(r.body.data.settings.businessInfo.ice).toBe('001'); // the rest of the business details stays readable
      return r.body.data.settings.businessInfo.rib ?? null;
    };
    expect(await bankOf(t.api)).toBe(RIB);
    expect(await bankOf(await managerWith(t, { ...ALL_BUT_BANK, bank: { view: true } }))).toBe(RIB);
    expect(await bankOf(await managerWith(t, null))).toBeNull(); // never given by default
    expect(await bankOf(await managerWith(t, ALL_BUT_BANK))).toBeNull();
    expect(await bankOf(await manager(t))).toBeNull();
    expect(await bankOf(await seller(t))).toBeNull();
    expect(await bankOf(await cashier(t))).toBeNull();
    // A cashier ticked for bank details still cannot have them: the cashier role never reaches them.
    expect(await bankOf(await seller(t, { pos: { view: true, create: true }, bank: { view: true } }))).toBeNull();
  });

  it('bank details: only the owner changes them; saving the other details never erases them', async () => {
    const t = await withBank();
    const authorized = await managerWith(t, { ...ALL_BUT_BANK, bank: { view: true } });
    const r = await authorized.patch('/settings/business-info', { rib: NEW_RIB, address: 'Rue 2' });
    expect([r.status, r.body.error]).toEqual([403, 'OWNER_REQUIRED']);
    expect((await stored(t)).rib).toBe(RIB);
    // The same values sent back with another change (what the settings form does) are accepted.
    expect((await authorized.patch('/settings/business-info', { rib: RIB, bankName: 'CIH Bank', address: 'Rue 3' })).status).toBe(200);
    // A manager who cannot see them sends them empty: they are left as they are.
    const other = await managerWith(t, ALL_BUT_BANK);
    expect((await other.patch('/settings/business-info', { rib: '', bankName: '', accountHolder: '', accountNumber: '', address: 'Rue 4' })).status).toBe(200);
    expect(await stored(t)).toMatchObject({ rib: RIB, bankName: 'CIH Bank', accountHolder: 'Boutique Essai', accountNumber: '123', address: 'Rue 4' });
    expect((await t.api.patch('/settings/business-info', { rib: NEW_RIB })).status).toBe(200);
    expect((await stored(t)).rib).toBe(NEW_RIB);
  });

  it('invoices: whoever may print invoices gets the bank details printed on them, without the bank settings', async () => {
    const t = await withBank();
    const issuer = async (api: Awaited<ReturnType<typeof signIn>>) => api.get('/invoices/issuer');
    for (const api of [await seller(t), await cashier(t), await managerWith(t, ALL_BUT_BANK), t.api]) {
      const r = await issuer(api);
      expect(r.status).toBe(200);
      expect(r.body.data.issuer).toEqual({ rib: RIB, bankName: 'CIH Bank', accountHolder: 'Boutique Essai', accountNumber: '123' });
    }
    expect((await issuer(await seller(t, { repairs: { view: true, create: true } }))).status).toBe(403);
  });
});

describe('re-attributing a sale and archiving invoices (CP-14, CP-15): managers, with a history', () => {
  it('a cashier may fix the notes, not the customer or the seller; a manager may, and it is recorded', async () => {
    const t = await newTenant();
    const p = await product(t);
    const a = (await t.api.post('/customers', { firstName: 'Walid', lastName: 'A' })).body.data.customer;
    const b = (await t.api.post('/customers', { firstName: 'Sara', lastName: 'B' })).body.data.customer;
    const sale = (await t.api.post('/checkout', { type: 'credit', customerId: a.id, items: [{ productId: p.id, quantity: 1, unitPrice: 100 }], payments: [] })).body.data.transaction;
    await seller(t); // adds an employee the sale could be given to
    const employee = await prisma.employee.findFirstOrThrow({ where: { tenantId: t.tenant.id } });
    const api = await cashier(t);
    const refused = await api.patch(`/transactions/${sale.id}/correct`, { customerId: b.id });
    expect(refused.status).toBe(403);
    expect(refused.body.error).toBe('MANAGER_REQUIRED');
    expect((await api.patch(`/transactions/${sale.id}/correct`, { employeeId: employee.id })).status).toBe(403);
    expect((await api.patch(`/transactions/${sale.id}/correct`, { notes: 'Livré' })).status).toBe(200);
    expect((await prisma.transaction.findUniqueOrThrow({ where: { id: sale.id } })).customerId).toBe(a.id);
    const m = await manager(t);
    expect((await m.patch(`/transactions/${sale.id}/correct`, { customerId: b.id })).status).toBe(200);
    const h = await m.get(`/transactions/${sale.id}/history`);
    expect(h.status).toBe(200);
    const moved = h.body.data.history.find((e: any) => e.field === 'customerId');
    expect(moved).toMatchObject({ oldValue: a.id, newValue: b.id });
    expect(moved.user).toBeTruthy();
    expect(h.body.data.history.some((e: any) => e.field === 'notes')).toBe(true);
    expect((await api.get(`/transactions/${sale.id}/history`)).status).toBe(403);
  });

  it('a cashier cannot archive an invoice; a manager can, the totals follow and it is recorded', async () => {
    const t = await newTenant();
    await prisma.tenant.update({ where: { id: t.tenant.id }, data: { legalStatus: 'auto_entrepreneur' } });
    const p = await product(t);
    await t.api.post('/checkout', { items: [{ productId: p.id, quantity: 1, unitPrice: 100 }], payments: [{ method: 'cash', amount: 100 }] });
    const api = await cashier(t);
    const inv = (await api.get('/invoices')).body.data.invoices[0];
    expect(inv).toBeTruthy();
    const year = new Date().getFullYear();
    const ttc = async () => (await t.api.get(`/invoices/quarterly-totals?year=${year}`)).body.data.totalTTC;
    const before = await ttc();
    expect(before).toBe(100);
    expect((await api.patch(`/invoices/${inv.id}/archive`)).status).toBe(403);
    expect(await ttc()).toBe(before);
    const m = await manager(t);
    expect((await m.patch(`/invoices/${inv.id}/archive`)).status).toBe(200);
    expect(await ttc()).toBe(0);
    expect((await api.patch(`/invoices/${inv.id}/unarchive`)).status).toBe(403);
    const h = (await m.get(`/invoices/${inv.id}/history`)).body.data.history;
    expect(h).toHaveLength(1);
    expect(h[0]).toMatchObject({ action: 'archive' });
  });
});

describe('discounts (H-01): 10% and never below cost without a manager', () => {
  it('a seller is held to the limits; a manager is not', async () => {
    const t = await newTenant();
    const p = await product(t); // cost 60, price 100
    const u = await phone(t); // cost 2000, price 2600
    const api = await seller(t);
    // Paid in cash well above the total (the change is given back), so only the discount can refuse the sale.
    const sell = (who: typeof api, items: unknown[], discountAmount = 0, extra: Record<string, unknown> = {}) =>
      who.post('/checkout', { items, discountAmount, payments: [{ method: 'cash', amount: 5000 }], ...extra });
    const refused = async (r: Promise<{ status: number; body: any }>) => {
      const x = await r;
      expect([x.status, x.body.error]).toEqual([400, 'DISCOUNT_LIMIT']);
      return x;
    };
    const line = (unitPrice: number, quantity = 1, discount = 0) => ({ productId: p.id, quantity, unitPrice, discount });
    await refused(sell(api, [line(89)])); // 11% under the price
    const tooMuch = await refused(sell(api, [line(100, 2)], 21));
    expect(JSON.stringify(tooMuch.body)).not.toContain('60'); // the cost is not given away
    await refused(sell(api, [line(100, 1, 11)]));
    await refused(sell(api, [{ soldUnitId: u.id, quantity: 1, unitPrice: 2340 }], 341)); // 10% then under the cost
    await refused(sell(api, [{ soldUnitId: u.id, quantity: 1, unitPrice: 1999 }])); // under the cost
    expect((await sell(api, [line(90)])).status).toBe(200);
    expect((await sell(api, [line(100, 2)], 20)).status).toBe(200);
    expect((await sell(api, [line(100)], -15)).status).toBe(200); // the customer pays more: no limit
    const m = await manager(t);
    const employeeId = (await prisma.employee.findFirstOrThrow({ where: { tenantId: t.tenant.id } })).id;
    expect((await sell(m, [line(10)], 0, { employeeId })).status).toBe(200);
    expect((await sell(m, [{ soldUnitId: u.id, quantity: 1, unitPrice: 1500 }], 0, { employeeId })).status).toBe(200);
    expect(await prisma.transaction.count({ where: { tenantId: t.tenant.id } })).toBe(5); // nothing refused was recorded
  });
});

describe('stock corrections and supplier orders (H-03, H-04)', () => {
  it('correcting stock needs the inventory permission, and is refused on a locked till', async () => {
    const t = await newTenant();
    const p = await product(t);
    const api = await seller(t, { products: { view: true, create: true, edit: true } });
    expect((await api.post(`/products/${p.id}/adjust-stock`, { quantity: -1, type: 'loss' })).status).toBe(403);
    expect((await (await cashier(t)).post(`/products/${p.id}/adjust-stock`, { quantity: -1, type: 'loss' })).status).toBe(200);
    await t.api.post('/auth/lock');
    expect((await t.api.post(`/products/${p.id}/adjust-stock`, { quantity: -1, type: 'loss' })).status).toBe(403);
  });

  it('a default cashier no longer orders from or pays suppliers; it can still pick the supplier of a phone', async () => {
    const t = await newTenant();
    const supplier = (await t.api.post('/suppliers', { name: 'Atlas', phone: '0522000000' })).body.data.supplier;
    const api = await cashier(t);
    expect((await api.get('/supplier-orders')).status).toBe(403);
    expect((await api.post('/supplier-orders', { supplierId: supplier.id, items: [{ productName: 'Coque', quantityOrdered: 1, unitCost: 9 }] })).status).toBe(403);
    expect((await api.post('/suppliers', { name: 'Autre' })).status).toBe(403);
    const list = await api.get('/suppliers');
    expect(list.status).toBe(200);
    expect(list.body.data.suppliers.map((s: any) => s.name)).toContain('Atlas');
    const me = (await api.get('/auth/me')).body.data.user.permissions;
    expect(me.supplierOrders.view).toBe(false);
    // Allowed explicitly on an account, it works as before.
    const allowed = await seller(t, { supplierOrders: { view: true, create: true, edit: true } });
    expect((await allowed.get('/supplier-orders')).status).toBe(200);
  });
});

describe('every address belongs to a module (H-09)', () => {
  it('every registered API route is either open to all accounts on purpose or tied to a module; others are refused', async () => {
    const app = await getApp();
    // Rebuild each full address from the route tree: every level is indented by 4 characters and continues its
    // parent (when the website is built, its pages add a "/" root above the API).
    const stack: string[] = [];
    const all: string[] = [];
    for (const line of app.printRoutes({ commonPrefix: false }).split('\n')) {
      const m = /^([│ ]*)[├└]── (\S+)/.exec(line);
      if (!m) continue;
      stack.length = m[1].length / 4;
      stack.push(m[2]);
      all.push(stack.join(''));
    }
    const routes = all.filter((p) => p.startsWith('/api/v1/'));
    expect(routes.length).toBeGreaterThan(150);
    const unknown = routes.filter((r) => routePermission('GET', r) === 'unknown');
    expect(unknown).toEqual([]);
    expect(routePermission('GET', '/api/v1/something-new')).toBe('unknown');
    const t = await newTenant();
    const r = await (await cashier(t)).get('/something-new');
    expect([403, 404]).toContain(r.status);
  });
});
