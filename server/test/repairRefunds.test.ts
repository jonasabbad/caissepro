import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { client, getApp, localDay, newTenant } from './helpers.js';
import { prisma } from '../src/lib/prisma.js';
import { routePermission } from '../src/lib/permissions.js';

/**
 * Repair refunds: money given back on a repair that was completed and paid. The repair, its payments and the day it
 * became income stay as they were; the refund is a record of its own, on the day it is made (drawer, P&L, dashboard,
 * reports), counted once.
 */
type T = Awaited<ReturnType<typeof newTenant>>;
const today = localDay();
const yesterday = localDay(-1);
const noonOf = (d: string) => new Date(`${d}T12:00:00`);

async function signIn(email: string, password: string) {
  const app = await getApp();
  const r = await app.inject({ method: 'POST', url: '/api/v1/auth/login', payload: { email, password } });
  expect(r.statusCode).toBe(200);
  return client(app, r.json().data.tokens.accessToken);
}
async function seller(t: T, permissions?: unknown) {
  const email = `s-${randomUUID().slice(0, 8)}@test.local`;
  expect((await t.api.post('/sellers', { firstName: 'Vend', account: { email, password: 'Vendeur-Pass-01', ...(permissions ? { permissions } : {}) } })).status).toBe(201);
  return signIn(email, 'Vendeur-Pass-01');
}
const drawer = async (t: T) => Number((await prisma.store.findUniqueOrThrow({ where: { id: t.store.id } })).caisseBalance);
const pnl = async (t: T, from: string, to = from) => (await t.api.get(`/reports/profit-loss?dateFrom=${from}&dateTo=${to}`)).body.data;

/** The real case: a repair at 170 DH, completed and paid in cash yesterday (a part of 40 bought for it). */
async function paidYesterday(t: T, price = 170) {
  const customer = (await t.api.post('/customers', { firstName: 'Client', lastName: 'Essai', phone: '0611000000' })).body.data.customer;
  const repair = (await t.api.post('/repairs', { customerId: customer.id, deviceDescription: 'Galaxy A52 - connecteur de charge', fixedPrice: price })).body.data.repair;
  await t.api.post(`/repairs/${repair.id}/expenses`, { type: 'part', description: 'Connecteur', amount: 40 });
  await t.api.patch(`/repairs/${repair.id}/status`, { status: 'in_progress' });
  await t.api.patch(`/repairs/${repair.id}/status`, { status: 'completed' });
  const paid = (await t.api.post(`/repairs/${repair.id}/payments`, { amount: price, method: 'cash' })).body.data.repair;
  expect([paid.paymentStatus, paid.financials.realized]).toEqual(['paid', true]);
  // Moved to yesterday: the day it became income, its payment and its cash in the drawer.
  const payments = JSON.parse((await prisma.repair.findUniqueOrThrow({ where: { id: repair.id } })).payments).map((p: any) => ({ ...p, paidAt: noonOf(yesterday).toISOString() }));
  await prisma.repair.update({ where: { id: repair.id }, data: { realizedAt: noonOf(yesterday), completedAt: noonOf(yesterday), receivedAt: noonOf(yesterday), payments: JSON.stringify(payments) } });
  await prisma.caisseMovement.updateMany({ where: { storeId: t.store.id, reason: { contains: repair.repairNumber } }, data: { createdAt: noonOf(yesterday) } });
  return { customer, repair: (await t.api.get(`/repairs/${repair.id}`)).body.data.repair };
}

describe('repair refunds: the real case (170 DH paid yesterday, refunded in full today)', () => {
  it('records the refund today, keeps the repair and its payment as they were, and takes the cash out of the drawer', async () => {
    const t = await newTenant();
    const { repair } = await paidYesterday(t);
    const before = await drawer(t);
    const r = await t.api.post(`/repairs/${repair.id}/refunds`, { amount: 170, method: 'cash', reason: 'Le problème est revenu', date: today, requestId: randomUUID() });
    expect(r.status).toBe(201);
    const after = r.body.data.repair;
    expect([after.refundStatus, after.amountRefunded, after.amountPaid, after.paymentStatus, after.status]).toEqual(['refunded', '170.00', '170.00', 'paid', 'completed']);
    // History kept: the payment and the day it became income are unchanged.
    expect(after.payments).toEqual(repair.payments);
    expect(after.realizedAt).toBe(repair.realizedAt);
    expect(after.refunds).toHaveLength(1);
    const refund = after.refunds[0];
    expect(refund).toMatchObject({ amount: '170.00', method: 'cash', reason: 'Le problème est revenu' });
    expect(refund.refundNumber).toMatch(/^RRF-/);
    expect(refund.refundedAt.slice(0, 10) === today || new Date(refund.refundedAt).toDateString() === new Date().toDateString()).toBe(true);
    expect(refund.processedBy).toMatchObject({ id: t.user.id, firstName: 'Test' });
    // Today's drawer, not yesterday's.
    expect(await drawer(t)).toBe(before - 170);
    const mv = await prisma.caisseMovement.findFirstOrThrow({ where: { storeId: t.store.id, type: 'return_refund' } });
    expect(Number(mv.amount)).toBe(170);
    expect(mv.reason).toContain(repair.repairNumber);
    expect(mv.createdBy).toBe(t.user.id);
    expect(localDay(0)).toBe(`${mv.createdAt.getFullYear()}-${String(mv.createdAt.getMonth() + 1).padStart(2, '0')}-${String(mv.createdAt.getDate()).padStart(2, '0')}`);
  });

  it('counts the refund once, today: yesterday keeps its 170 of income, today loses 170, the two days together 0', async () => {
    const t = await newTenant();
    const { repair } = await paidYesterday(t);
    const y0 = await pnl(t, yesterday);
    expect(y0.summary).toMatchObject({ revenue: 170, repairCosts: 40, netProfit: 130 });
    await t.api.post(`/repairs/${repair.id}/refunds`, { amount: 170, method: 'cash', reason: 'Le problème est revenu' });

    const y = await pnl(t, yesterday);
    expect(y.summary).toMatchObject({ revenue: 170, repairCosts: 40, netProfit: 130 }); // yesterday is not rewritten
    const d = await pnl(t, today);
    expect(d.summary).toMatchObject({ grossSales: 0, refunds: 170, revenue: -170, repairCosts: 0, netProfit: -170 });
    expect(d.income.find((i: any) => i.key === 'repairs')).toMatchObject({ amount: -170 });
    const both = await pnl(t, yesterday, today);
    expect(both.summary).toMatchObject({ grossSales: 170, refunds: 170, revenue: 0, repairCosts: 40, netProfit: -40 });

    // P&L records: the repair on yesterday, the refund today; their impacts add up to the net profit.
    const e = (await t.api.get(`/reports/profit-loss/entries?dateFrom=${yesterday}&dateTo=${today}&limit=50`)).body.data.entries;
    const rows = e.filter((x: any) => x.reference === repair.repairNumber || x.type === 'repair_refund');
    expect(rows.map((x: any) => [x.type, x.income, x.profitImpact])).toEqual(
      expect.arrayContaining([
        ['repair', 170, 130],
        ['repair_refund', -170, -170],
      ]),
    );

    // Dashboard: today's repairs and net profit, and the daily trend.
    const k = (await t.api.get(`/dashboard/kpis?startDate=${today}`)).body.data.kpis;
    expect([k.repairs.revenue, k.repairs.profit, k.realProfit.total]).toEqual([-170, -170, -170]);
    const ky = (await t.api.get(`/dashboard/kpis?startDate=${yesterday}`)).body.data.kpis;
    expect([ky.repairs.revenue, ky.repairs.profit]).toEqual([170, 130]);
    const trend = (await t.api.get(`/dashboard/sales-trend?startDate=${yesterday}&endDate=${today}`)).body.data.trend;
    const dayOf = (d: string) => trend.find((x: any) => x.date === d);
    expect([dayOf(yesterday).repairRevenue, dayOf(yesterday).repairProfit]).toEqual([170, 130]);
    expect([dayOf(today).repairRevenue, dayOf(today).repairProfit, dayOf(today).profit]).toEqual([-170, -170, -170]);

    // Repairs report of today: the refund lowers today's repair revenue and profit.
    const rep = (await t.api.get(`/reports?type=repairs&dateFrom=${today}&dateTo=${today}`)).body.data.report;
    expect(rep.summary).toMatchObject({ refunds: 170, revenue: -170, profit: -170 });
  });

  it('shows on the refunds page with the customer refunds of the period', async () => {
    const t = await newTenant();
    const { repair, customer } = await paidYesterday(t);
    await t.api.post(`/repairs/${repair.id}/refunds`, { amount: 170, method: 'cash', reason: 'Le problème est revenu' });
    const list = (await t.api.get(`/refunds?dateFrom=${today}&dateTo=${today}`)).body.data;
    const row = list.rows.find((r: any) => r.type === 'repair');
    expect(row).toMatchObject({ kind: 'customer', amount: 170, refunded: 170, method: 'cash', status: 'refunded', reason: 'Le problème est revenu', source: { id: repair.id, number: repair.repairNumber, type: 'repair' } });
    expect(row.party).toContain(customer.firstName);
    const s = (await t.api.get(`/refunds/summary?dateFrom=${today}&dateTo=${today}`)).body.data;
    expect(s.repairs).toMatchObject({ count: 1, refunded: 170, byMethod: { cash: 170 } });
  });
});

describe('repair refunds: amounts, statuses and duplicates', () => {
  it('partial then full: partially refunded, then refunded; never more than what was paid', async () => {
    const t = await newTenant();
    const { repair } = await paidYesterday(t);
    let r = await t.api.post(`/repairs/${repair.id}/refunds`, { amount: 100, method: 'cash', reason: 'Geste commercial' });
    expect([r.status, r.body.data.repair.refundStatus, r.body.data.repair.amountRefunded]).toEqual([201, 'partially_refunded', '100.00']);
    r = await t.api.post(`/repairs/${repair.id}/refunds`, { amount: 80, method: 'cash', reason: 'Trop' });
    expect([r.status, r.body.error]).toEqual([400, 'REFUND_TOO_HIGH']);
    r = await t.api.post(`/repairs/${repair.id}/refunds`, { amount: 70, method: 'card', reference: 'TPE-1', reason: 'Le reste' });
    expect([r.status, r.body.data.repair.refundStatus, r.body.data.repair.amountRefunded]).toEqual([201, 'refunded', '170.00']);
    r = await t.api.post(`/repairs/${repair.id}/refunds`, { amount: 1, method: 'cash', reason: 'Encore' });
    expect([r.status, r.body.error]).toEqual([400, 'REFUND_TOO_HIGH']);
    expect((await t.api.get(`/repairs/${repair.id}`)).body.data.repair.refunds.map((x: any) => [x.amount, x.method])).toEqual([
      ['100.00', 'cash'],
      ['70.00', 'card'],
    ]);
    // A card refund does not touch the drawer: only the 100 in cash left it.
    expect(await prisma.caisseMovement.count({ where: { storeId: t.store.id, type: 'return_refund' } })).toBe(1);
  });

  it('the same form sent twice records one refund; two refunds at once never exceed what was paid', async () => {
    const t = await newTenant();
    const { repair } = await paidYesterday(t);
    const requestId = randomUUID();
    const body = { amount: 50, method: 'cash', reason: 'Double clic', requestId };
    const [a, b] = await Promise.all([t.api.post(`/repairs/${repair.id}/refunds`, body), t.api.post(`/repairs/${repair.id}/refunds`, body)]);
    expect([a.status, b.status].sort()).toEqual([200, 201]);
    expect(await prisma.repairRefund.count({ where: { repairId: repair.id } })).toBe(1);
    expect(await prisma.caisseMovement.count({ where: { storeId: t.store.id, type: 'return_refund' } })).toBe(1);
    // 120 left: two different refunds of 100 sent at the same time, only one goes through.
    const both = await Promise.all([1, 2].map(() => t.api.post(`/repairs/${repair.id}/refunds`, { amount: 100, method: 'cash', reason: 'Course' })));
    expect(both.map((x) => x.status).sort()).toEqual([201, 400]);
    const after = (await t.api.get(`/repairs/${repair.id}`)).body.data.repair;
    expect([after.amountRefunded, after.refunds.length]).toEqual(['150.00', 2]);
  });

  it('only a completed and paid repair is refunded; reason, amount and date are checked', async () => {
    const t = await newTenant();
    const customer = (await t.api.post('/customers', { firstName: 'C', lastName: 'D' })).body.data.customer;
    const open = (await t.api.post('/repairs', { customerId: customer.id, deviceDescription: 'iPhone X', fixedPrice: 300 })).body.data.repair;
    await t.api.post(`/repairs/${open.id}/payments`, { amount: 100, method: 'cash' }); // deposit, repair not done
    let r = await t.api.post(`/repairs/${open.id}/refunds`, { amount: 50, method: 'cash', reason: 'Annulé' });
    expect([r.status, r.body.error]).toEqual([400, 'REPAIR_NOT_REFUNDABLE']);

    const { repair } = await paidYesterday(t);
    const bad = [
      { amount: 50, method: 'cash', reason: '' },
      { amount: 0, method: 'cash', reason: 'Motif' },
      { amount: -5, method: 'cash', reason: 'Motif' },
      { amount: 50, method: 'gift', reason: 'Motif' },
      { amount: 50, method: 'cash', reason: 'Motif', date: localDay(1) }, // in the future
      { amount: 50, method: 'cash', reason: 'Motif', date: localDay(-3) }, // before the repair was paid
    ];
    for (const b of bad) expect((await t.api.post(`/repairs/${repair.id}/refunds`, b)).status, JSON.stringify(b)).toBe(400);
    // Dated yesterday (the day it was paid): allowed, counted on yesterday; the cash still leaves today's drawer.
    r = await t.api.post(`/repairs/${repair.id}/refunds`, { amount: 20, method: 'cash', reason: 'Remise', date: yesterday });
    expect(r.status).toBe(201);
    expect((await pnl(t, yesterday)).summary.revenue).toBe(150);
    expect(await prisma.repairRefund.count({ where: { repairId: repair.id } })).toBe(1);
  });

  it('lists the refund status on the repairs list', async () => {
    const t = await newTenant();
    const { repair } = await paidYesterday(t);
    await t.api.post(`/repairs/${repair.id}/refunds`, { amount: 70, method: 'cash', reason: 'Partiel' });
    const row = (await t.api.get('/repairs')).body.data.repairs.find((x: any) => x.id === repair.id);
    expect([row.refundStatus, row.amountRefunded]).toEqual(['partially_refunded', '70.00']);
    expect((await t.api.get('/repairs?refundStatus=partially_refunded')).body.data.repairs).toHaveLength(1);
    expect((await t.api.get('/repairs?refundStatus=refunded')).body.data.repairs).toHaveLength(0);
  });
});

describe('repair refunds: who may refund', () => {
  it('needs the refunds permission (like returns at the till), records who did it, and follows the drawer limit', async () => {
    expect(routePermission('POST', '/api/v1/repairs/:id/refunds')).toEqual({ module: 'refunds', action: 'create' });
    const t = await newTenant();
    const { repair } = await paidYesterday(t, 400);
    const s = await seller(t); // the seller preset may take returns at the till
    const r = await s.post(`/repairs/${repair.id}/refunds`, { amount: 170, method: 'cash', reason: 'Le problème est revenu' });
    expect(r.status).toBe(201);
    expect(r.body.data.repair.refunds[0].processedBy.firstName).toBe('Vend');
    // Above 200 DH in cash, a seller needs a manager (the drawer limit); by card it is not cash out of the drawer.
    const big = await s.post(`/repairs/${repair.id}/refunds`, { amount: 210, method: 'cash', reason: 'Tout' });
    expect([big.status, big.body.error]).toEqual([403, 'MANAGER_REQUIRED']);
    expect((await s.post(`/repairs/${repair.id}/refunds`, { amount: 210, method: 'card', reference: 'TPE-9', reason: 'Tout' })).status).toBe(201);
    // Without the refunds permission: refused.
    const repairsOnly = await seller(t, { repairs: { view: true, create: true, edit: true } });
    const { repair: other } = await paidYesterday(t);
    expect((await repairsOnly.post(`/repairs/${other.id}/refunds`, { amount: 10, method: 'cash', reason: 'Non' })).status).toBe(403);
  });
});

describe('repairs: deleting', () => {
  it('a paid repair is never deleted (refund it instead); an unpaid one without money movements is', async () => {
    const t = await newTenant();
    const { repair } = await paidYesterday(t);
    const paid = await t.api.delete(`/repairs/${repair.id}`);
    expect([paid.status, paid.body.error]).toEqual([400, 'REPAIR_PAID']);
    expect(await prisma.repair.count({ where: { id: repair.id } })).toBe(1);

    const customer = (await t.api.post('/customers', { firstName: 'E', lastName: 'F' })).body.data.customer;
    const unpaid = (await t.api.post('/repairs', { customerId: customer.id, deviceDescription: 'Redmi 9' })).body.data.repair;
    expect((await t.api.delete(`/repairs/${unpaid.id}`)).status).toBe(200);
    expect(await prisma.repair.count({ where: { id: unpaid.id } })).toBe(0);

    // A cost paid from the drawer is a money movement: the repair is cancelled, not deleted.
    const withCash = (await t.api.post('/repairs', { customerId: customer.id, deviceDescription: 'Oppo A5' })).body.data.repair;
    await t.api.post(`/repairs/${withCash.id}/expenses`, { type: 'part', description: 'Vitre', amount: 30, paidFromDrawer: true });
    const del = await t.api.delete(`/repairs/${withCash.id}`);
    expect([del.status, del.body.error]).toEqual([400, 'REPAIR_HAS_CASH']);
  });

  it('needs the repairs delete permission (the seller preset has none)', async () => {
    const t = await newTenant();
    const customer = (await t.api.post('/customers', { firstName: 'G', lastName: 'H' })).body.data.customer;
    const unpaid = (await t.api.post('/repairs', { customerId: customer.id, deviceDescription: 'Nokia' })).body.data.repair;
    const s = await seller(t);
    expect((await s.delete(`/repairs/${unpaid.id}`)).status).toBe(403);
    expect(await prisma.repair.count({ where: { id: unpaid.id } })).toBe(1);
  });
});

describe('repairs: reopening when the customer comes back with the same problem', () => {
  it('opens a new repair linked to the first one, which keeps its history and income', async () => {
    const t = await newTenant();
    const unit = (await t.api.post('/phone-seller/sold-units', { brand: 'Apple', model: 'iPhone 13', condition: 'grade_b', imei: '490154203237518', purchasePrice: 3000, salePrice: 3800 })).body.data.unit;
    const customer = (await t.api.post('/customers', { firstName: 'I', lastName: 'J' })).body.data.customer;
    const first = (await t.api.post('/repairs', { customerId: customer.id, deviceDescription: 'iPhone 13 - écran', fixedPrice: 170, soldUnitId: unit.id })).body.data.repair;
    await t.api.patch(`/repairs/${first.id}/status`, { status: 'in_progress' });
    await t.api.patch(`/repairs/${first.id}/status`, { status: 'completed' });
    await t.api.post(`/repairs/${first.id}/payments`, { amount: 170, method: 'cash' });
    const before = (await t.api.get(`/repairs/${first.id}`)).body.data.repair;

    // Not before it is finished.
    const pending = (await t.api.post('/repairs', { customerId: customer.id, deviceDescription: 'Autre' })).body.data.repair;
    expect((await t.api.post(`/repairs/${pending.id}/reopen`, {})).status).toBe(400);

    const r = await t.api.post(`/repairs/${first.id}/reopen`, { notes: 'Même panne' });
    expect(r.status).toBe(201);
    const again = r.body.data.repair;
    expect([again.status, again.reopenedFromId, again.customerId, again.soldUnitId, again.deviceDescription, again.fixedPrice]).toEqual([
      'pending', first.id, customer.id, unit.id, first.deviceDescription, '0.00',
    ]);
    expect(again.reopenedFrom).toMatchObject({ id: first.id, repairNumber: first.repairNumber });
    const firstAfter = (await t.api.get(`/repairs/${first.id}`)).body.data.repair;
    expect([firstAfter.status, firstAfter.amountPaid, firstAfter.realizedAt, firstAfter.payments]).toEqual([before.status, before.amountPaid, before.realizedAt, before.payments]);
    expect(firstAfter.reopenedAs.map((x: any) => x.id)).toEqual([again.id]);
    // Only one open repair per device at a time.
    expect((await t.api.post(`/repairs/${first.id}/reopen`, {})).status).toBe(409);

    // Redone free of charge (warranty): it can be completed at 0, and its part is a cost of the day it is done.
    await t.api.post(`/repairs/${again.id}/expenses`, { type: 'part', description: 'Nappe', amount: 50 });
    await t.api.patch(`/repairs/${again.id}/status`, { status: 'in_progress' });
    const done = await t.api.patch(`/repairs/${again.id}/status`, { status: 'completed' });
    expect(done.status).toBe(200);
    expect(done.body.data.repair.financials).toMatchObject({ revenue: 0, totalCost: 50, profit: -50, realized: true });
    expect((await pnl(t, today)).summary).toMatchObject({ revenue: 170, repairCosts: 50, netProfit: 120 });
    // A repair that is not a reopening still needs a price to be completed.
    await t.api.patch(`/repairs/${pending.id}/status`, { status: 'in_progress' });
    expect((await t.api.patch(`/repairs/${pending.id}/status`, { status: 'completed' })).status).toBe(400);
  });
});
