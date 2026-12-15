import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { getApp, newTenant } from './helpers.js';
import { prisma } from '../src/lib/prisma.js';
import { fromLocal, toLocal } from '../src/lib/localTime.js';

/**
 * Repairs audit (2026-12-15): expected completion with a time on the business's clock, and the same click or form
 * sent twice counting once (payments, parts taken from stock, cancelling, reopening, removing a cost).
 */
type T = Awaited<ReturnType<typeof newTenant>>;
const customerOf = async (t: T) => (await t.api.post('/customers', { firstName: 'Client', lastName: 'Audit', phone: '0612000000' })).body.data.customer;
const newRepair = async (t: T, body: Record<string, unknown> = {}) =>
  (await t.api.post('/repairs', { customerId: (await customerOf(t)).id, deviceDescription: 'iPhone 13 - écran', fixedPrice: 400, ...body })).body.data.repair;
const stockOf = async (id: string) => (await prisma.product.findUniqueOrThrow({ where: { id } })).stockQuantity;
const drawer = async (t: T) => Number((await prisma.store.findUniqueOrThrow({ where: { id: t.store.id } })).caisseBalance);

describe('business clock (Africa/Casablanca)', () => {
  it('reads and writes wall-clock times in the zone, whatever the server zone', () => {
    const at = fromLocal('2026-12-20', '17:30', 'Africa/Casablanca');
    expect(toLocal(at, 'Africa/Casablanca')).toEqual({ date: '2026-12-20', time: '17:30' });
    // Morocco is UTC+1 outside Ramadan.
    expect(at.toISOString()).toBe('2026-12-20T16:30:00.000Z');
    expect(toLocal(fromLocal('2026-03-01', '00:05', 'Europe/Paris'), 'Europe/Paris')).toEqual({ date: '2026-03-01', time: '00:05' });
  });
});

describe('repairs: expected completion date and time', () => {
  it('keeps a day and a time typed on the business clock, and shows them back the same', async () => {
    const t = await newTenant();
    const r = await newRepair(t, { estimatedCompletionAt: '2026-12-20T17:30' });
    expect(r.estimatedHasTime).toBe(true);
    expect(r.estimatedCompletion).toMatchObject({ date: '2026-12-20', time: '17:30' });
    expect(r.estimatedCompletionAt).toBe('2026-12-20T16:30:00.000Z');
    const app = await getApp();
    const pub = (await app.inject({ method: 'GET', url: `/api/v1/public/repairs/${r.trackingToken}` })).json().data.repair;
    expect(pub.estimatedCompletion).toMatchObject({ date: '2026-12-20', time: '17:30' });
  });

  it('a day alone has no time, and older repairs (a day only) never get one', async () => {
    const t = await newTenant();
    const r = await newRepair(t, { estimatedCompletionAt: '2026-12-21' });
    expect([r.estimatedHasTime, r.estimatedCompletion.date, r.estimatedCompletion.time]).toEqual([false, '2026-12-21', null]);
    // A repair saved before this change: midday of the browser, no time flag.
    await prisma.repair.update({ where: { id: r.id }, data: { estimatedCompletionAt: new Date('2026-10-20T11:00:00.000Z'), estimatedHasTime: false } });
    const old = (await t.api.get(`/repairs/${r.id}`)).body.data.repair;
    expect(old.estimatedCompletion).toMatchObject({ date: '2026-10-20', time: null });
  });

  it('is edited after creation (time added, changed, removed) and refuses nonsense', async () => {
    const t = await newTenant();
    const r = await newRepair(t, { estimatedCompletionAt: '2026-12-21' });
    let u = (await t.api.put(`/repairs/${r.id}`, { estimatedCompletionAt: '2026-12-22T09:05' })).body.data.repair;
    expect(u.estimatedCompletion).toMatchObject({ date: '2026-12-22', time: '09:05' });
    u = (await t.api.put(`/repairs/${r.id}`, { estimatedCompletionAt: null })).body.data.repair;
    expect([u.estimatedCompletionAt, u.estimatedHasTime, u.estimatedCompletion]).toEqual([null, false, null]);
    for (const bad of ['2026-02-30', '2026-12-22T24:00', '2026-12-22T9:5', 'demain']) {
      expect((await t.api.put(`/repairs/${r.id}`, { estimatedCompletionAt: bad })).status).toBe(400);
    }
    // Other fields sent without the date leave it alone.
    await t.api.put(`/repairs/${r.id}`, { estimatedCompletionAt: '2026-12-23T18:00' });
    u = (await t.api.put(`/repairs/${r.id}`, { notes: 'Client prévenu' })).body.data.repair;
    expect(u.estimatedCompletion).toMatchObject({ date: '2026-12-23', time: '18:00' });
  });

  it('is late once the time has passed (with a time) or the day has passed (a day only), while the repair is open', async () => {
    const t = await newTenant();
    const past = toLocal(new Date(Date.now() - 2 * 3600_000), 'Africa/Casablanca');
    const withTime = await newRepair(t, { estimatedCompletionAt: `${past.date}T${past.time}` });
    expect(withTime.estimatedCompletion.late).toBe(true);
    const today = toLocal(new Date(), 'Africa/Casablanca').date;
    expect((await newRepair(t, { estimatedCompletionAt: today })).estimatedCompletion.late).toBe(false);
  });
});

describe('repairs: the same click twice counts once', () => {
  it('a payment sent twice with its requestId is recorded once (drawer and amount paid)', async () => {
    const t = await newTenant();
    const r = await newRepair(t);
    const before = await drawer(t);
    const requestId = randomUUID();
    const [a, b] = await Promise.all([1, 2].map(() => t.api.post(`/repairs/${r.id}/payments`, { amount: 150, method: 'cash', requestId })));
    expect([a.status, b.status]).toEqual([200, 200]);
    const after = (await t.api.get(`/repairs/${r.id}`)).body.data.repair;
    expect([after.amountPaid, after.payments.length, after.paymentStatus]).toEqual(['150.00', 1, 'partial']);
    expect(await drawer(t)).toBe(before + 150);
  });

  it('a stock part sent twice with its requestId leaves stock once; removing it twice puts it back once', async () => {
    const t = await newTenant();
    const part = (await t.api.post('/products', { name: 'Écran iPhone 13', costPrice: 250, retailPrice: 500, stockQuantity: 5 })).body.data.product;
    const r = await newRepair(t);
    const requestId = randomUUID();
    await Promise.all([1, 2].map(() => t.api.post(`/repairs/${r.id}/expenses`, { type: 'stock_part', productId: part.id, quantity: 1, requestId })));
    let cur = (await t.api.get(`/repairs/${r.id}`)).body.data.repair;
    expect([cur.expenses.length, await stockOf(part.id), cur.totalCost]).toEqual([1, 4, '250.00']);
    const e = cur.expenses[0].id;
    await Promise.all([1, 2].map(() => t.api.delete(`/repairs/${r.id}/expenses/${e}`)));
    cur = (await t.api.get(`/repairs/${r.id}`)).body.data.repair;
    expect([cur.expenses.length, await stockOf(part.id)]).toEqual([0, 5]);
  });

  it('cancelling twice puts the parts back once', async () => {
    const t = await newTenant();
    const part = (await t.api.post('/products', { name: 'Batterie', costPrice: 80, retailPrice: 200, stockQuantity: 3 })).body.data.product;
    const r = await newRepair(t);
    await t.api.post(`/repairs/${r.id}/expenses`, { type: 'stock_part', productId: part.id, quantity: 2 });
    expect(await stockOf(part.id)).toBe(1);
    const res = await Promise.all([1, 2].map(() => t.api.patch(`/repairs/${r.id}/status`, { status: 'cancelled' })));
    expect(res.map((x) => x.status)).toEqual([200, 200]);
    expect(await stockOf(part.id)).toBe(3);
    expect(await prisma.inventoryMovement.count({ where: { productId: part.id, type: 'return' } })).toBe(1);
  });

  it('a payment and a cancel at the same time: never a cancelled repair with money on it', async () => {
    const t = await newTenant();
    const r = await newRepair(t);
    await Promise.all([t.api.post(`/repairs/${r.id}/payments`, { amount: 100, method: 'cash' }), t.api.patch(`/repairs/${r.id}/status`, { status: 'cancelled' })]);
    const cur = await prisma.repair.findUniqueOrThrow({ where: { id: r.id } });
    expect(cur.status === 'cancelled' && Number(cur.amountPaid) > 0).toBe(false);
  });

  it('reopening twice at once opens one new repair', async () => {
    const t = await newTenant();
    const r = await newRepair(t);
    await t.api.patch(`/repairs/${r.id}/status`, { status: 'in_progress' });
    await t.api.patch(`/repairs/${r.id}/status`, { status: 'completed' });
    const res = await Promise.all([1, 2].map(() => t.api.post(`/repairs/${r.id}/reopen`, {})));
    expect(res.map((x) => x.status).sort()).toEqual([201, 409]);
    expect(await prisma.repair.count({ where: { reopenedFromId: r.id } })).toBe(1);
  });
});

describe('repairs: history stays as it was', () => {
  it('the price of a repair already done and paid no longer changes (its income stays on its day)', async () => {
    const t = await newTenant();
    const r = await newRepair(t);
    await t.api.patch(`/repairs/${r.id}/status`, { status: 'in_progress' });
    await t.api.patch(`/repairs/${r.id}/status`, { status: 'completed' });
    await t.api.post(`/repairs/${r.id}/payments`, { amount: 400, method: 'cash' });
    const raised = await t.api.put(`/repairs/${r.id}`, { fixedPrice: 600 });
    expect(raised.status).toBe(400);
    const cur = (await t.api.get(`/repairs/${r.id}`)).body.data.repair;
    expect([cur.fixedPrice, cur.paymentStatus, cur.financials.realized]).toEqual(['400.00', 'paid', true]);
    // Sending the same price again (a form saved with other changes) is fine.
    expect((await t.api.put(`/repairs/${r.id}`, { fixedPrice: 400, notes: 'ok' })).status).toBe(200);
  });

  it('a repair that was reopened is not deleted (the new one points at it)', async () => {
    const t = await newTenant();
    const r = await newRepair(t, { fixedPrice: 0 });
    await prisma.repair.update({ where: { id: r.id }, data: { status: 'completed' } });
    expect((await t.api.post(`/repairs/${r.id}/reopen`, {})).status).toBe(201);
    const del = await t.api.delete(`/repairs/${r.id}`);
    expect([del.status, del.body.error]).toEqual([400, 'REPAIR_REOPENED']);
  });

  it('a delivered repair keeps its customer', async () => {
    const t = await newTenant();
    const r = await newRepair(t);
    await prisma.repair.update({ where: { id: r.id }, data: { status: 'delivered' } });
    const other = await customerOf(t);
    expect((await t.api.put(`/repairs/${r.id}`, { customerId: other.id })).status).toBe(400);
  });

  it('a seller-mode (locked) account cannot cancel a repair', async () => {
    const t = await newTenant();
    const r = await newRepair(t);
    await t.api.post('/auth/lock');
    expect((await t.api.patch(`/repairs/${r.id}/status`, { status: 'cancelled' })).status).toBe(403);
    expect((await t.api.patch(`/repairs/${r.id}/status`, { status: 'in_progress' })).status).toBe(200);
  });
});

describe('repairs: search', () => {
  it('finds a repair by the IMEI of its device', async () => {
    const t = await newTenant();
    const unit = await prisma.soldUnit.create({
      data: { tenantId: t.tenant.id, ref: randomUUID().slice(0, 8), brand: 'Apple', model: 'iPhone 13', imei: '356789012345678', purchasePrice: 3000 } as any,
    });
    const r = await newRepair(t, { soldUnitId: unit.id });
    await newRepair(t);
    const found = (await t.api.get('/repairs?page=1&query=9012345678')).body.data;
    expect(found.repairs.map((x: any) => x.id)).toEqual([r.id]);
  });
});
