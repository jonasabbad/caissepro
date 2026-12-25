import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { client, getApp, newTenant } from './helpers.js';

type Api = Awaited<ReturnType<typeof newTenant>>['api'];
const product = async (api: Api, o: Record<string, unknown> = {}) =>
  (await api.post('/products', { name: 'Coque', costPrice: 10, retailPrice: 30, stockQuantity: 5, ...o })).body.data.product;
const names = (r: { body: any }) => r.body.data.products.map((p: { name: string }) => p.name).sort();

describe('product brands', () => {
  it('creates, renames and lists brands, refusing the same name twice (case, accents, spaces)', async () => {
    const { api } = await newTenant();
    const anker = await api.post('/brands', { name: '  Anker ' });
    expect(anker.status).toBe(201);
    expect(anker.body.data.brand.name).toBe('Anker');
    expect((await api.post('/brands', { name: 'ANKER' })).status).toBe(409);
    expect((await api.post('/brands', { name: '' })).status).toBe(400);
    await api.post('/brands', { name: 'Écouteurs Pro' });
    expect((await api.post('/brands', { name: 'ecouteurs  pro' })).status).toBe(409);
    const baseus = (await api.post('/brands', { name: 'Baseus' })).body.data.brand;
    expect((await api.put(`/brands/${baseus.id}`, { name: 'anker' })).status).toBe(409);
    expect((await api.put(`/brands/${baseus.id}`, { name: 'Baseus Global' })).body.data.brand.name).toBe('Baseus Global');
    const list = (await api.get('/brands')).body.data;
    expect(list.brands.map((b: { name: string }) => b.name)).toEqual(['Anker', 'Baseus Global', 'Écouteurs Pro']);
  });

  it('puts an optional brand on products, filters and searches by it, and keeps products without one', async () => {
    const { api } = await newTenant();
    const anker = (await api.post('/brands', { name: 'Anker' })).body.data.brand;
    const samsung = (await api.post('/brands', { name: 'Samsung' })).body.data.brand;
    const old = await product(api, { name: 'Ancien câble' }); // as before brands: no brand
    expect(old.brandId).toBeNull();
    expect(old.brand).toBeNull();
    const charger = await product(api, { name: 'Chargeur 20W', brandId: anker.id });
    expect(charger.brand).toEqual({ id: anker.id, name: 'Anker' });
    await product(api, { name: 'Coque S24', brandId: samsung.id });

    expect(names(await api.get(`/products?brandId=${anker.id}`))).toEqual(['Chargeur 20W']);
    expect(names(await api.get('/products?brandId=none'))).toEqual(['Ancien câble']);
    expect(names(await api.get('/products?sort=pos&brandId=none'))).toEqual(['Ancien câble']);
    expect(names(await api.get('/products?query=samsu'))).toEqual(['Coque S24']);
    expect(names(await api.get('/products'))).toEqual(['Ancien câble', 'Chargeur 20W', 'Coque S24']);

    // Edit: set, change, remove; other fields untouched.
    expect((await api.put(`/products/${old.id}`, { brandId: samsung.id })).body.data.product.brand.name).toBe('Samsung');
    const cleared = (await api.put(`/products/${old.id}`, { brandId: null })).body.data.product;
    expect([cleared.brandId, cleared.name, cleared.retailPrice]).toEqual([null, 'Ancien câble', '30.00']);
    expect((await api.put(`/products/${charger.id}`, { name: 'Chargeur 20W USB-C' })).body.data.product.brand.name).toBe('Anker');

    const counts = (await api.get('/brands')).body.data;
    expect(counts.brands.map((b: { productCount: number }) => b.productCount)).toEqual([1, 1]);
    expect(counts.withoutBrand).toBe(1);
  });

  it('deletes a brand without deleting its products', async () => {
    const { api } = await newTenant();
    const anker = (await api.post('/brands', { name: 'Anker' })).body.data.brand;
    const p = await product(api, { brandId: anker.id });
    const del = await api.delete(`/brands/${anker.id}`);
    expect(del.body.data).toEqual({ deleted: true, productsWithoutBrand: 1 });
    const after = (await api.get(`/products/${p.id}`)).body.data.product;
    expect([after.name, after.brandId, after.stockQuantity]).toEqual(['Coque', null, 5]);
    expect((await api.get('/brands')).body.data.brands).toEqual([]);
  });

  it('keeps each business to its own brands', async () => {
    const a = await newTenant();
    const b = await newTenant();
    const mine = (await a.api.post('/brands', { name: 'Anker' })).body.data.brand;
    expect((await b.api.post('/brands', { name: 'Anker' })).status).toBe(201); // same name, other business
    expect((await b.api.post('/products', { name: 'X', costPrice: 1, retailPrice: 2, brandId: mine.id })).status).toBe(400);
    expect((await b.api.put(`/brands/${mine.id}`, { name: 'Pris' })).status).toBe(404);
    expect((await b.api.delete(`/brands/${mine.id}`)).status).toBe(404);
    expect((await b.api.get('/brands')).body.data.brands).toHaveLength(1);
  });

  it('follows the products permissions: a seller who may only view products cannot create brands', async () => {
    const t = await newTenant();
    const email = `s-${randomUUID().slice(0, 8)}@test.local`;
    expect((await t.api.post('/sellers', { firstName: 'Vend', account: { email, password: 'Vendeur-Pass-01' } })).status).toBe(201);
    const app = await getApp();
    const login = await app.inject({ method: 'POST', url: '/api/v1/auth/login', payload: { email, password: 'Vendeur-Pass-01' } });
    const seller = client(app, login.json().data.tokens.accessToken);
    await t.api.post('/brands', { name: 'Anker' });
    expect((await seller.get('/brands')).status).toBe(200);
    expect((await seller.post('/brands', { name: 'Baseus' })).status).toBe(403);
  });
});
