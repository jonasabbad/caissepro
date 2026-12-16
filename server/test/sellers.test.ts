import { describe, expect, it } from 'vitest';
import { getApp, client, newTenant } from './helpers.js';

const day = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};
let seq = 0;
const mail = (n: string) => `${n}-${Date.now()}-${seq++}@sellers.test`;

async function login(email: string, password: string) {
  const app = await getApp();
  const res = await app.inject({ method: 'POST', url: '/api/v1/auth/login', payload: { email, password } });
  return { status: res.statusCode, body: res.json(), api: res.statusCode === 200 ? client(app, res.json().data.tokens.accessToken) : null };
}

describe('sellers: individual accounts managed by the owner', () => {
  it('each seller has their own login; email, password, status and permissions are the owner’s to change', async () => {
    const { api, store, user: owner } = await newTenant();
    const aEmail = mail('amine');
    const bEmail = mail('sara');

    // Two sellers, each with their own account; the email is unique; passwords are hashed.
    const a = await api.post('/sellers', { firstName: 'Amine', lastName: 'B', phone: '0611 22 33 44', account: { email: aEmail, password: 'Vendeur-Pass-01', role: 'cashier' } });
    expect(a.status).toBe(201);
    const b = await api.post('/sellers', { firstName: 'Sara', account: { email: bEmail, password: 'Vendeur-Pass-02' } });
    expect(b.status).toBe(201);
    expect((await api.post('/sellers', { firstName: 'Copie', account: { email: aEmail.toUpperCase(), password: 'Vendeur-Pass-03' } })).status).toBe(409);
    expect((await api.post('/sellers', { firstName: 'Court', account: { email: mail('x'), password: 'court' } })).status).toBe(400);
    expect((await api.post('/sellers', { firstName: 'Tel', phone: 'abc' })).status).toBe(400);
    const amine = a.body.data.seller;
    expect(amine).toMatchObject({ firstName: 'Amine', phone: '0611 22 33 44', isActive: true, account: { email: aEmail, role: 'cashier', customPermissions: true } });
    // A new seller starts with the seller preset: the till, yes; expenses and the dashboard, no.
    expect(amine.account.permissions.pos).toEqual({ view: true, create: true });
    expect(amine.account.permissions.dashboard.view).toBe(false);

    // A seller without a login (existing feature), who is given one later.
    const walid = (await api.post('/sellers', { firstName: 'Walid' })).body.data.seller;
    expect(walid.account).toBeNull();
    const wEmail = mail('walid');
    expect((await api.post(`/sellers/${walid.id}/account`, { email: wEmail, password: 'Vendeur-Pass-04' })).status).toBe(201);

    // Search and filters; the owner is listed too.
    const list = (await api.get('/sellers?query=sara')).body.data;
    expect(list.sellers.map((s: any) => s.firstName)).toEqual(['Sara']);
    const all = (await api.get('/sellers')).body.data;
    expect(all.counts).toMatchObject({ total: 4, withAccount: 4 });
    expect(all.sellers.find((s: any) => s.userId === owner.id)).toMatchObject({ isOwner: true, isSelf: true });

    // They sign in with their own credentials.
    const amineSession = await login(aEmail, 'Vendeur-Pass-01');
    expect(amineSession.status).toBe(200);
    expect(amineSession.body.data.user.permissions.expenses).toEqual({ view: false, create: false, edit: false, delete: false });

    // Email change and password reset: old ones stop working, open sessions end.
    const newEmail = mail('amine2');
    expect((await api.put(`/sellers/${amine.id}/email`, { email: bEmail })).status).toBe(409);
    expect((await api.put(`/sellers/${amine.id}/email`, { email: newEmail })).status).toBe(200);
    expect((await api.put(`/sellers/${amine.id}/password`, { password: 'nouveau-pass1' })).status).toBe(200);
    expect((await login(aEmail, 'Vendeur-Pass-01')).status).toBe(401);
    expect((await login(newEmail, 'Vendeur-Pass-01')).status).toBe(401);
    const fresh = await login(newEmail, 'nouveau-pass1');
    expect(fresh.status).toBe(200);
    const seller = fresh.api!;

    // Deactivated: cannot sign in, and the session already open stops working.
    expect((await api.put(`/sellers/${amine.id}/status`, { isActive: false })).status).toBe(200);
    expect((await seller.get('/sellers/permission-model')).status).toBe(401);
    expect((await login(newEmail, 'nouveau-pass1')).status).toBe(401);
    expect((await api.put(`/sellers/${amine.id}/status`, { isActive: true })).status).toBe(200);
    expect((await login(newEmail, 'nouveau-pass1')).status).toBe(200);

    // The owner account itself cannot be restricted, deactivated or deleted from here.
    expect((await api.put(`/sellers/${owner.id}/permissions`, { permissions: {} })).status).toBe(403);
    expect((await api.put(`/sellers/${owner.id}/status`, { isActive: false })).status).toBe(403);
    expect((await api.delete(`/sellers/${owner.id}`)).status).toBe(403);
    void store;
  });

  it('permissions are checked on the server for every API request, and a seller cannot change their own', async () => {
    const { api } = await newTenant();
    const email = mail('vendeur');
    const s = (await api.post('/sellers', { firstName: 'Vendeur', account: { email, password: 'Vendeur-Pass-01' } })).body.data.seller;
    const product = (await api.post('/products', { name: 'Coque', costPrice: 10, retailPrice: 50, stockQuantity: 5 })).body.data.product;
    const seller = (await login(email, 'Vendeur-Pass-01')).api!;

    // Preset: sells, reads the catalogue, no product editing, no reports, no expenses, no sellers.
    expect((await seller.post('/checkout', { items: [{ productId: product.id, quantity: 1, unitPrice: 50 }], payments: [{ method: 'cash', amount: 50 }] })).status).toBe(200);
    expect((await seller.get('/products')).status).toBe(200);
    expect((await seller.put(`/products/${product.id}`, { retailPrice: 1 })).status).toBe(403);
    expect((await seller.delete(`/products/${product.id}`)).status).toBe(403);
    expect((await seller.get(`/reports?type=sales&dateFrom=${day()}&dateTo=${day()}`)).status).toBe(403);
    expect((await seller.get('/dashboard/kpis')).status).toBe(403);
    expect((await seller.get('/expenses')).status).toBe(403);
    expect((await seller.get(`/reports/profit-loss?dateFrom=${day()}&dateTo=${day()}`)).status).toBe(403);
    expect((await seller.get('/sellers')).status).toBe(403);
    // Not even through the account routes: a seller cannot touch any permissions, their own included.
    expect((await seller.put(`/sellers/${s.id}/permissions`, { permissions: null })).status).toBe(403);
    expect((await seller.put(`/users/${s.userId}`, { roles: ['admin'] })).status).toBe(403);
    // Their own profile and password stay theirs.
    expect((await seller.patch('/settings/profile', { firstName: 'Vendeur' })).status).toBe(200);

    // The owner grants product editing and reports; the role still caps it (a cashier never gets expenses).
    const perms = { ...s.account.permissions, products: { view: true, create: true, edit: true, delete: false }, reports: { view: true }, expenses: { view: true, create: true, edit: true, delete: true } };
    const updated = (await api.put(`/sellers/${s.id}/permissions`, { permissions: perms })).body.data.seller;
    expect(updated.account.permissions.expenses.view).toBe(false);
    expect((await seller.put(`/products/${product.id}`, { retailPrice: 55 })).status).toBe(200);
    expect((await seller.delete(`/products/${product.id}`)).status).toBe(403);
    expect((await seller.get(`/reports?type=sales&dateFrom=${day()}&dateTo=${day()}`)).status).toBe(200);
    expect((await seller.get('/expenses')).status).toBe(403);

    // As a manager, expenses open up once ticked; back to the role's defaults with null.
    await api.put(`/sellers/${s.id}`, { role: 'manager' });
    const manager = (await login(email, 'Vendeur-Pass-01')).api!;
    expect((await manager.get('/expenses')).status).toBe(200);
    await api.put(`/sellers/${s.id}/permissions`, { permissions: null });
    expect((await manager.delete(`/products/${product.id}`)).status).not.toBe(403);
  });

  it('every sale and refund is tied to the logged-in seller; activity and safe delete', async () => {
    const { api } = await newTenant();
    const product = (await api.post('/products', { name: 'Câble', costPrice: 5, retailPrice: 20, stockQuantity: 50 })).body.data.product;
    const make = async (name: string) => {
      const email = mail(name);
      const s = (await api.post('/sellers', { firstName: name, account: { email, password: 'Vendeur-Pass-01' } })).body.data.seller;
      return { s, api: (await login(email, 'Vendeur-Pass-01')).api! };
    };
    const one = await make('Un');
    const two = await make('Deux');
    const sell = (who: typeof one, qty: number, employeeId?: string) =>
      who.api.post('/checkout', { employeeId, items: [{ productId: product.id, quantity: qty, unitPrice: 20 }], payments: [{ method: 'cash', amount: 20 * qty }] });

    // Seller one cannot credit a sale to seller two: it is always theirs.
    const t1 = (await sell(one, 2, two.s.employeeId)).body.data.transaction;
    expect(t1.employeeId).toBe(one.s.employeeId);
    await sell(one, 1);
    await sell(two, 3);
    // A refund by seller two, at the till.
    const item = (await api.get(`/transactions/${t1.id}`)).body.data.transaction.items[0];
    expect((await two.api.post('/checkout/return', { reason: 'Défaut', items: [{ transactionItemId: item.id, productName: 'Câble', refundAmount: 20, quantity: 1 }] })).status).toBe(200);

    const act = async (s: any) => (await api.get(`/sellers/${s.id}?dateFrom=${day()}&dateTo=${day()}`)).body.data.activity;
    const a1 = await act(one.s);
    expect([a1.sales.count, a1.sales.total, a1.refunds.count, a1.transactions]).toEqual([2, 60, 0, 2]);
    const a2 = await act(two.s);
    expect([a2.sales.count, a2.sales.total, a2.refunds.count, a2.refunds.total, a2.transactions]).toEqual([1, 60, 1, 20, 2]);
    expect(a2.recent.map((r: any) => r.type).sort()).toEqual(['return', 'sale']);

    // Safe delete: a seller with history is deactivated (history keeps the name); one without is removed.
    const del = (await api.delete(`/sellers/${one.s.id}`)).body.data;
    expect(del).toMatchObject({ deleted: false, deactivated: true });
    expect((await api.get(`/sellers/${one.s.id}`)).body.data.seller.isActive).toBe(false);
    const three = await make('Trois');
    expect((await api.delete(`/sellers/${three.s.id}`)).body.data).toMatchObject({ deleted: true });
    expect((await api.get(`/sellers/${three.s.id}`)).status).toBe(404);
    expect((await login(three.s.account.email, 'Vendeur-Pass-01')).status).toBe(401);
  });

  it('a manager manages seller records but not logins; a cashier cannot manage sellers at all', async () => {
    const { api: managerApi } = await newTenant({ roles: ['manager'] });
    expect((await managerApi.post('/sellers', { firstName: 'Sans compte' })).status).toBe(201);
    expect((await managerApi.post('/sellers', { firstName: 'Avec', account: { email: mail('m'), password: 'Vendeur-Pass-01' } })).status).toBe(403);
    const { api: cashierApi } = await newTenant({ roles: ['cashier'] });
    expect((await cashierApi.post('/sellers', { firstName: 'X' })).status).toBe(403);
    expect((await cashierApi.get('/employees/sellable')).status).toBe(200);
  });
});
