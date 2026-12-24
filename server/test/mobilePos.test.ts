import { describe, expect, it } from 'vitest';
import bcrypt from 'bcryptjs';
import { randomUUID } from 'node:crypto';
import { prisma } from '../src/lib/prisma.js';
import { client, getApp, newTenant } from './helpers.js';

/** A phone: no sign-in, only its device secret. */
async function phone(token: string) {
  const app = await getApp();
  const call = async (method: 'GET' | 'POST', url: string, payload?: unknown, headers: Record<string, string> = {}) => {
    const res = await app.inject({ method, url: `/api/v1${url}`, headers: { 'x-scanner-device': token, ...headers }, ...(payload ? { payload: payload as any } : {}) });
    return { status: res.statusCode, body: res.json() };
  };
  return { get: (url: string, headers?: Record<string, string>) => call('GET', url, undefined, headers), post: (url: string, payload: unknown = {}) => call('POST', url, payload) };
}

async function pair(api: ReturnType<typeof client>, opts: { canSell?: boolean; screenId?: string } = {}) {
  const qr = await api.post('/scanner/pairings', { screenId: opts.screenId ?? null, canSell: opts.canSell ?? false });
  if (qr.status !== 200) return { qr };
  const app = await getApp();
  const claim = (await app.inject({ method: 'POST', url: '/api/v1/scanner/device/claim', payload: { code: qr.body.data.token, name: 'iPhone' } })).json().data;
  return { qr, token: claim.token as string, device: claim.device, ph: await phone(claim.token) };
}

/** A cashier account of the same business (role ceiling: sells, never sees costs), signed in on a computer. */
async function cashierOf(tenantId: string, storeId: string, permissions: object | null = null) {
  const email = `cashier-${randomUUID().slice(0, 8)}@test.local`;
  const user = await prisma.user.create({
    data: { tenantId, email, passwordHash: await bcrypt.hash('secret123', 4), firstName: 'Sara', lastName: 'Caisse', roles: JSON.stringify(['cashier']), currentStoreId: storeId, permissions: permissions ? JSON.stringify(permissions) : null },
  });
  const app = await getApp();
  const token = (await app.inject({ method: 'POST', url: '/api/v1/auth/login', payload: { email, password: 'secret123' } })).json().data.tokens.accessToken;
  return { user, api: client(app, token) };
}

describe('Mobile POS (paired phone that sells)', () => {
  it('sells with the POS checkout as the user who paired it; stock moves and open computers are told', async () => {
    const { api, user, store } = await newTenant();
    const cable = (await api.post('/products', { name: 'Câble USB-C', costPrice: 20, retailPrice: 59, stockQuantity: 10, barcode: '6119876543210' })).body.data.product;
    const caisse = (await api.post('/scanner/screens', { name: 'Caisse 1' })).body.data.screen;
    const { ph, device } = await pair(api, { canSell: true, screenId: caisse.id });
    expect(device.canSell).toBe(true);

    // The phone's session says it sells, as whom, and what it may see.
    const session = (await ph.get('/scanner/device/session')).body.data;
    expect(session.pos).toEqual({ user: { firstName: 'Test', lastName: 'Admin' }, seesMoney: true, picksSeller: true });

    // Search and lookup through the same routes as the computer (the owner sees costs).
    const found = (await ph.get('/products?query=USB')).body.data.products;
    expect(found.map((p: any) => [p.name, p.costPrice])).toEqual([['Câble USB-C', '20.00']]);
    expect((await ph.get('/products/barcode/6119876543210')).body.data.product.id).toBe(cable.id);

    // Checkout: the same sale code, prices changed on the phone, idempotent on a retry.
    await api.get(`/scanner/screens/${caisse.id}/events?after=0&wait=0`); // the computer is online
    const requestId = randomUUID();
    const sale = { items: [{ productId: cable.id, quantity: 2, unitPrice: 55 }], payments: [{ method: 'cash', amount: 110 }], requestId };
    const first = await ph.post('/checkout', sale);
    expect(first.status).toBe(200);
    const tx = first.body.data.transaction;
    expect([tx.totalAmount, tx.status, tx.cashierId, tx.storeId]).toEqual(['110.00', 'completed', user.id, store.id]);
    const retry = await ph.post('/checkout', sale);
    expect(retry.body.data.transaction.id).toBe(tx.id);
    expect(await prisma.transaction.count({ where: { tenantId: user.tenantId } })).toBe(1);
    expect((await api.get(`/products/${cable.id}`)).body.data.product.stockQuantity).toBe(8);

    // The computer hears that the stock changed.
    const ev = (await api.get(`/scanner/screens/${caisse.id}/events?after=0&wait=0`)).body.data.events;
    expect(ev.map((e: any) => e.kind)).toContain('stock');

    // Direct sales only on the phone.
    const credit = await ph.post('/checkout', { ...sale, requestId: randomUUID(), type: 'credit' });
    expect(credit.status).toBe(400);
  });

  it('reaches nothing else with its secret, and a phone that only scans cannot sell', async () => {
    const { api } = await newTenant();
    const cable = (await api.post('/products', { name: 'Câble', costPrice: 2, retailPrice: 5, stockQuantity: 3 })).body.data.product;
    const seller = await pair(api, { canSell: true });
    // Outside the POS routes: refused as if not signed in.
    for (const url of ['/transactions', '/customers', '/dashboard/kpis', '/inventory-movements', '/users', `/products/${cable.id}`]) expect((await seller.ph!.get(url)).status, url).toBe(401);
    // A phone that only scans.
    const scanner = await pair(api, { canSell: false });
    const r = await scanner.ph!.post('/checkout', { items: [{ productId: cable.id, quantity: 1, unitPrice: 5 }], payments: [{ method: 'cash', amount: 5 }] });
    expect([r.status, r.body.error]).toEqual([403, 'DEVICE_NO_SALES']);
    expect((await scanner.ph!.get('/scanner/device/session')).body.data.pos).toBeNull();
    // A sign-in token wins over a device header (nothing changes for computers).
    expect((await api.get('/transactions')).status).toBe(200);
  });

  it('follows the user: a cashier’s phone hides costs, picks no seller, and stops with the account or a revocation', async () => {
    const { api, tenant, store } = await newTenant();
    const cable = (await api.post('/products', { name: 'Câble', costPrice: 2, retailPrice: 5, stockQuantity: 9 })).body.data.product;
    const cashier = await cashierOf(tenant.id, store.id);
    const { ph, device } = await pair(cashier.api, { canSell: true });
    expect((await ph!.get('/scanner/device/session')).body.data.pos).toMatchObject({ seesMoney: false, picksSeller: false });
    const p = (await ph!.get('/products?query=C%C3%A2ble')).body.data.products[0];
    expect(p).not.toHaveProperty('costPrice');
    expect((await ph!.post('/checkout', { items: [{ productId: cable.id, quantity: 1, unitPrice: 5 }], payments: [{ method: 'cash', amount: 5 }] })).status).toBe(200);

    // The owner withdraws the selling right from a computer: scanning still works, selling does not.
    expect((await api.patch(`/scanner/devices/${device.id}`, { canSell: false })).body.data.device.canSell).toBe(false);
    expect((await ph!.post('/checkout', { items: [{ productId: cable.id, quantity: 1, unitPrice: 5 }], payments: [{ method: 'cash', amount: 5 }] })).body.error).toBe('DEVICE_NO_SALES');
    expect((await ph!.get('/scanner/device/session')).status).toBe(200);

    // Revoked: everything stops.
    await api.delete(`/scanner/devices/${device.id}`);
    const after = await ph!.get('/scanner/device/session');
    expect([after.status, after.body.error]).toEqual([401, 'DEVICE_REVOKED']);
  });

  it('an account that may not sell cannot give the right, and a deactivated account ends its phones', async () => {
    const { api, tenant, store } = await newTenant();
    const viewer = await cashierOf(tenant.id, store.id, { products: { view: true } });
    const r = await pair(viewer.api, { canSell: true });
    expect(r.qr.status).toBe(403);
    const cashier = await cashierOf(tenant.id, store.id);
    const { ph } = await pair(cashier.api, { canSell: true });
    await prisma.user.update({ where: { id: cashier.user.id }, data: { isActive: false } });
    const s = await ph!.get('/products');
    expect([s.status, s.body.error]).toEqual([401, 'USER_DISABLED']);
  });
});
