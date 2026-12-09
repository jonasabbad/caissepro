import { afterEach, describe, expect, it } from 'vitest';
import { getApp, newTenant } from './helpers.js';
import { accountFailures, ipFailures, tokenFailures } from '../src/lib/rateLimit.js';
import { routePermission } from '../src/lib/permissions.js';

const login = async (email: string, password: string, ip?: string) =>
  (await getApp()).inject({ method: 'POST', url: '/api/v1/auth/login', payload: { email, password }, ...(ip ? { remoteAddress: ip } : {}) });

afterEach(() => {
  accountFailures.clear();
  ipFailures.clear();
  tokenFailures.clear();
});

describe('security hardening', () => {
  it('sign-in: 10 wrong passwords lock the account for a while (even with the right one), a success resets the count', async () => {
    const { user } = await newTenant();
    for (let i = 0; i < 9; i++) expect((await login(user.email, 'wrong-password')).statusCode).toBe(401);
    expect((await login(user.email, 'secret123')).statusCode).toBe(200); // success clears the count
    for (let i = 0; i < 10; i++) expect((await login(user.email, 'wrong-password')).statusCode).toBe(401);
    const locked = await login(user.email, 'secret123');
    expect(locked.statusCode).toBe(429);
    expect(locked.json().error).toBe('TOO_MANY_ATTEMPTS');
    expect(Number(locked.headers['retry-after'])).toBeGreaterThan(0);
    // Unknown accounts are limited the same way (no way to tell which emails exist).
    for (let i = 0; i < 10; i++) await login('nobody@test.local', 'x');
    expect((await login('nobody@test.local', 'x')).statusCode).toBe(429);
  });

  it('sign-in: one address spraying many accounts is stopped; a proxy loopback address is never locked as a whole', async () => {
    for (let i = 0; i < 50; i++) await login(`spray-${i}@test.local`, 'x', '203.0.113.7');
    expect((await login('another@test.local', 'x', '203.0.113.7')).statusCode).toBe(429);
    expect((await login('another@test.local', 'x', '203.0.113.8')).statusCode).toBe(401);
    for (let i = 0; i < 60; i++) await login(`proxy-${i}@test.local`, 'x', '127.0.0.1');
    expect((await login('fresh@test.local', 'x', '127.0.0.1')).statusCode).toBe(401);
  });

  it('unlocking the till and deleting the account need the password, under the same limits', async () => {
    const { api } = await newTenant();
    expect((await api.delete('/auth/me', {})).status).toBe(401);
    await api.post('/auth/lock');
    // The refused deletion above counts as one failure: 9 more reach the limit.
    for (let i = 0; i < 9; i++) expect((await api.post('/auth/unlock', { password: 'nope' })).status).toBe(401);
    expect((await api.post('/auth/unlock', { password: 'secret123' })).status).toBe(429);
  });

  it('a locked account (seller mode) can only sell, whatever its role, until it is unlocked', async () => {
    const { api } = await newTenant();
    const product = (await api.post('/products', { name: 'Coque', costPrice: 10, retailPrice: 50, stockQuantity: 5 })).body.data.product;
    await api.post('/auth/lock');
    expect((await api.get('/reports/profit-loss?dateFrom=2026-01-01&dateTo=2026-12-31')).body.error).toBe('SELLER_MODE');
    expect((await api.get('/expenses')).status).toBe(403);
    expect((await api.get('/dashboard/kpis')).status).toBe(403);
    expect((await api.get('/sellers')).status).toBe(403);
    expect((await api.patch('/settings/preferences', { taxRate: 0 })).status).toBe(403);
    expect((await api.delete(`/products/${product.id}`)).status).toBe(403);
    // Selling still works: catalogue, customers, the till, supplier list for a new phone, settings and session.
    expect((await api.get('/products')).status).toBe(200);
    expect((await api.get('/customers')).status).toBe(200);
    expect((await api.get('/suppliers')).status).toBe(200);
    expect((await api.get('/settings/tenant')).status).toBe(200);
    expect((await api.get('/auth/me')).status).toBe(200);
    const sale = await api.post('/checkout', { items: [{ productId: product.id, quantity: 1, unitPrice: 50 }], payments: [{ method: 'cash', amount: 50 }] });
    expect(sale.status).toBe(200);
    expect((await api.post('/auth/unlock', { password: 'secret123' })).status).toBe(200);
    expect((await api.get('/expenses')).status).toBe(200);
  });

  it('checkout: a phone is sold once, even by two tills at once or twice in one cart; a discount never makes the total negative', async () => {
    const { api } = await newTenant();
    const unit = (await api.post('/phone-seller/sold-units', { brand: 'Apple', model: 'iPhone 12', purchasePrice: 3000, salePrice: 3800 })).body.data.unit;
    const cart = { items: [{ soldUnitId: unit.id, quantity: 1, unitPrice: 3800 }], payments: [{ method: 'cash', amount: 3800 }] };
    expect((await api.post('/checkout', { ...cart, items: [...cart.items, ...cart.items] })).status).toBe(400);
    const both = await Promise.all([api.post('/checkout', cart), api.post('/checkout', cart)]);
    expect(both.filter((r) => r.status === 200)).toHaveLength(1);
    expect(both.find((r) => r.status !== 200)!.status).toBeGreaterThanOrEqual(400);
    const sales = (await api.get('/transactions')).body.data.transactions.filter((t: any) => t.status !== 'cancelled');
    expect(sales).toHaveLength(1);

    const product = (await api.post('/products', { name: 'Câble', costPrice: 5, retailPrice: 20, stockQuantity: 5 })).body.data.product;
    const item = { productId: product.id, quantity: 1, unitPrice: 20 };
    expect((await api.post('/checkout', { items: [item], discountAmount: 25, payments: [] })).status).toBe(400);
    expect((await api.post('/checkout/preview', { items: [item], discountAmount: 25 })).status).toBe(400);
    expect((await api.post('/checkout', { items: [item], discountAmount: 20, payments: [] })).status).toBe(200);
    expect((await api.post('/checkout', { items: [{ ...item, quantity: -1 }], payments: [] })).status).toBe(400);
  });

  it('IDOR: a sale cannot be pointed at another business’s customer or seller, nor read it back', async () => {
    const a = await newTenant();
    const b = await newTenant();
    const foreign = (await b.api.post('/customers', { firstName: 'Secret', lastName: 'Client', phone: '0600000000' })).body.data.customer;
    const product = (await a.api.post('/products', { name: 'Coque', costPrice: 10, retailPrice: 50, stockQuantity: 5 })).body.data.product;
    const sale = (await a.api.post('/checkout', { items: [{ productId: product.id, quantity: 1, unitPrice: 50 }], payments: [{ method: 'cash', amount: 50 }] })).body.data.transaction;
    expect((await a.api.patch(`/transactions/${sale.id}/correct`, { customerId: foreign.id })).status).toBe(404);
    expect((await a.api.patch(`/transactions/${sale.id}/correct`, { employeeId: 'not-a-seller' })).status).toBe(400);
    expect((await a.api.get(`/transactions/${sale.id}`)).body.data.transaction.customer).toBeNull();
    expect((await b.api.get(`/transactions/${sale.id}`)).status).toBe(404);
    expect((await a.api.get(`/customers/${foreign.id}`)).status).toBe(404);
  });

  it('stock adjustments: the quantity sign must match the movement type', async () => {
    const { api } = await newTenant();
    const p = (await api.post('/products', { name: 'Coque', costPrice: 10, retailPrice: 50, stockQuantity: 5 })).body.data.product;
    expect((await api.post(`/products/${p.id}/adjust-stock`, { quantity: 3, type: 'damage' })).status).toBe(400);
    expect((await api.post(`/products/${p.id}/adjust-stock`, { quantity: -3, type: 'purchase' })).status).toBe(400);
    expect((await api.post(`/products/${p.id}/adjust-stock`, { quantity: -1, type: 'loss' })).status).toBe(200);
    expect((await api.post(`/products/${p.id}/adjust-stock`, { quantity: -1, type: 'adjustment' })).status).toBe(200);
  });

  it('uploads accept only real images / PDFs, renamed by the server; responses carry hardening headers', async () => {
    const { api } = await newTenant();
    const php = Buffer.from('<?php system($_GET["c"]); ?>').toString('base64');
    expect((await api.post('/uploads/images', { dataUrl: `data:image/jpeg;base64,${php}` })).status).toBe(400);
    expect((await api.post('/uploads/images', { dataUrl: `data:application/x-php;base64,${php}` })).status).toBe(400);
    expect((await api.post('/uploads/files', { dataUrl: `data:text/html;base64,${php}` })).status).toBe(400);
    const res = await api.get('/auth/me');
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['x-frame-options']).toBe('SAMEORIGIN');
  });

  it('every business route maps to a permission (no route silently open)', () => {
    for (const path of ['/reports', '/expenses', '/sellers', '/users', '/supplier-orders', '/refunds', '/dashboard/kpis', '/inventory-movements', '/exchanges', '/exchanges/sales', '/defective-items']) {
      expect(routePermission('GET', `/api/v1${path}`)).not.toBeNull();
    }
  });
});
