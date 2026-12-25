import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { prisma } from '../src/lib/prisma.js';
import { UPLOAD_DIR } from '../src/lib/uploads.js';
import { callLimiter, checkImage, dailyWriteLimiter, isAllowedImageHost, keyFailures, writeLimiter } from '../src/lib/integrations.js';
import { getApp, newTenant } from './helpers.js';

/**
 * AI integrations (ChatGPT / MCP): a key of one business reads its catalog, adds products and sets their photos —
 * nothing else, only where the module is switched on, and every call is recorded.
 */
const previous = process.env.AI_INTEGRATIONS_TENANTS;
afterAll(() => {
  process.env.AI_INTEGRATIONS_TENANTS = previous;
});
beforeEach(() => {
  for (const l of [callLimiter, writeLimiter, dailyWriteLimiter, keyFailures]) l.clear();
});

/** A PNG header of the given size (enough for the type and size checks). */
function png(width = 64, height = 64) {
  const b = Buffer.alloc(45);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b, 0);
  b.writeUInt32BE(13, 8);
  b.write('IHDR', 12, 'ascii');
  b.writeUInt32BE(width, 16);
  b.writeUInt32BE(height, 20);
  b[24] = 8;
  b[25] = 2;
  b.writeUInt32BE(0, 33);
  b.write('IEND', 37, 'ascii');
  return b;
}
const dataUrl = (buf: Buffer, mime = 'image/png') => `data:${mime};base64,${buf.toString('base64')}`;
const fileOf = (url: string) => path.join(UPLOAD_DIR, ...url.replace(/^https?:\/\/[^/]+/, '').replace('/uploads/', '').split('/'));

async function setup(opts: { scopes?: string[]; enable?: boolean } = {}) {
  const t = await newTenant();
  process.env.AI_INTEGRATIONS_TENANTS = opts.enable === false ? 'someone-else' : `other-shop,${t.tenant.slug}`;
  const created = await t.api.post('/integrations', { name: 'ChatGPT', provider: 'chatgpt', ...(opts.scopes && { scopes: opts.scopes }) });
  const app = await getApp();
  const call = async (method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, payload?: unknown, key = created.body?.data?.key as string) => {
    const res = await app.inject({ method, url: `/api/v1/integration${url}`, headers: key ? { authorization: `Bearer ${key}` } : {}, ...(payload !== undefined ? { payload: payload as any } : {}) });
    let body: any = null;
    try {
      body = res.json();
    } catch {
      body = res.body;
    }
    return { status: res.statusCode, body, headers: res.headers };
  };
  const mcp = (method: string, params?: unknown, id: number | null = 1, key?: string) => call('POST', '/mcp', { jsonrpc: '2.0', ...(id !== null && { id }), method, ...(params !== undefined && { params }) }, key);
  return { ...t, created, key: created.body?.data?.key as string, integrationId: created.body?.data?.integration?.id as string, call, mcp };
}

describe('AI integrations: who has the module', () => {
  it('a business not named in AI_INTEGRATIONS_TENANTS does not see it at all', async () => {
    const { api, created } = await setup({ enable: false });
    expect(created.status).toBe(404);
    expect((await api.get('/integrations')).status).toBe(404);
    expect((await api.get('/auth/me')).body.data.user.aiIntegrations).toBe(false);
  });

  it('a named business: the owner sees it; a manager does not', async () => {
    const { api, tenant } = await setup();
    expect((await api.get('/auth/me')).body.data.user.aiIntegrations).toBe(true);
    const list = await api.get('/integrations');
    expect(list.status).toBe(200);
    expect(list.body.data.endpoints.mcp).toMatch(/\/api\/v1\/integration\/mcp$/);
    const manager = await newTenant({ roles: ['manager'] });
    process.env.AI_INTEGRATIONS_TENANTS = `${tenant.slug},${manager.tenant.slug}`;
    expect((await manager.api.get('/integrations')).status).toBe(403);
    expect((await manager.api.post('/integrations', { name: 'x' })).status).toBe(403);
  });

  it('a key stops working when the business is taken off the list', async () => {
    const { call } = await setup();
    expect((await call('GET', '/me')).status).toBe(200);
    process.env.AI_INTEGRATIONS_TENANTS = '';
    expect((await call('GET', '/me')).status).toBe(404);
  });
});

describe('AI integrations: keys', () => {
  it('the key is shown once; only its hash is stored', async () => {
    const { api, key, integrationId } = await setup();
    expect(key).toMatch(/^cpk_[A-Za-z0-9_-]{40,}$/);
    const row = await prisma.integration.findUniqueOrThrow({ where: { id: integrationId } });
    expect(row.keyHash).not.toContain(key);
    expect(JSON.stringify(row)).not.toContain(key);
    expect(row.keyPrefix).toBe(key.slice(0, 12));
    const list = await api.get('/integrations');
    expect(JSON.stringify(list.body)).not.toContain(key);
    expect(list.body.data.integrations[0]).toMatchObject({ name: 'ChatGPT', status: 'active', scopes: ['products:read', 'brands:read', 'categories:read', 'products:create', 'images:write'] });
  });

  it('wrong, missing or revoked keys are refused; a rotated key replaces the old one at once', async () => {
    const { api, call, key, integrationId } = await setup();
    expect((await call('GET', '/me', undefined, '')).status).toBe(401);
    expect((await call('GET', '/me', undefined, 'cpk_' + 'x'.repeat(43))).status).toBe(401);
    const rotated = await api.post(`/integrations/${integrationId}/rotate`);
    expect(rotated.status).toBe(200);
    expect((await call('GET', '/me')).status).toBe(401);
    expect((await call('GET', '/me', undefined, rotated.body.data.key)).status).toBe(200);
    expect((await api.post(`/integrations/${integrationId}/revoke`)).body.data.integration.status).toBe('revoked');
    const after = await call('GET', '/me', undefined, rotated.body.data.key);
    expect(after.status).toBe(401);
    expect(after.headers['www-authenticate']).toContain('Bearer');
    expect(key).not.toBe(rotated.body.data.key);
  });

  it('an expired key is refused', async () => {
    const { call, integrationId } = await setup();
    await prisma.integration.update({ where: { id: integrationId }, data: { expiresAt: new Date(Date.now() - 1000) } });
    expect((await call('GET', '/me')).status).toBe(401);
  });

  it('a key does not open the rest of the app', async () => {
    const { key } = await setup();
    const app = await getApp();
    for (const url of ['/api/v1/products', '/api/v1/brands', '/api/v1/integrations']) {
      const r = await app.inject({ method: 'GET', url, headers: { authorization: `Bearer ${key}` } });
      expect(r.statusCode).toBe(401);
    }
  });

  it('too many wrong keys from one address are locked out for a while', async () => {
    const { call, key } = await setup();
    for (let i = 0; i < 30; i++) await call('GET', '/me', undefined, 'cpk_' + 'y'.repeat(43));
    expect((await call('GET', '/me', undefined, 'cpk_' + 'y'.repeat(43))).status).toBe(429);
    expect((await call('GET', '/me', undefined, key)).status).toBe(429);
  });
});

describe('AI integrations: reading the catalog', () => {
  it('lists its own products, brands and categories, never another business’s, and no purchase price by default', async () => {
    const { api, call } = await setup();
    const brand = (await api.post('/brands', { name: 'Anker' })).body.data.brand;
    await api.post('/products', { name: 'Chargeur Anker 20W', costPrice: 40, retailPrice: 90, stockQuantity: 3, brandId: brand.id, variants: { puissance: '20W' } });
    const other = await newTenant();
    await other.api.post('/products', { name: 'Produit secret', costPrice: 1, retailPrice: 2 });
    const list = await call('GET', '/products?q=Chargeur');
    expect(list.status).toBe(200);
    expect(list.body.data.total).toBe(1);
    expect(list.body.data.products[0]).toMatchObject({ name: 'Chargeur Anker 20W', retailPrice: '90.00', stockQuantity: 3, brand: { name: 'Anker' }, specs: { puissance: '20W' } });
    expect(list.body.data.products[0]).not.toHaveProperty('costPrice');
    expect((await call('GET', '/products?q=secret')).body.data.total).toBe(0);
    const otherId = (await other.api.get('/products')).body.data.products[0].id;
    expect((await call('GET', `/products/${otherId}`)).status).toBe(404);
    expect((await call('GET', '/brands')).body.data.brands).toEqual([{ id: brand.id, name: 'Anker' }]);
    expect((await call('GET', '/categories')).body.data.categories.length).toBeGreaterThan(0);
  });

  it('a permission taken away is refused at once, and the refusal is recorded', async () => {
    const { api, call, integrationId } = await setup();
    await api.put(`/integrations/${integrationId}`, { scopes: ['brands:read'] });
    const r = await call('GET', '/products');
    expect([r.status, r.body.error]).toEqual([403, 'SCOPE_REQUIRED']);
    expect((await call('GET', '/brands')).status).toBe(200);
    const audit = (await api.get(`/integrations/audit?integrationId=${integrationId}`)).body.data.entries;
    expect(audit.find((e: any) => e.action === 'products.list')).toMatchObject({ outcome: 'denied', statusCode: 403 });
    expect(audit.find((e: any) => e.action === 'key.update')).toMatchObject({ byUser: true });
  });

  it('purchase prices only with products:read_cost', async () => {
    const { api, call } = await setup({ scopes: ['products:read', 'products:read_cost'] });
    await api.post('/products', { name: 'Câble', costPrice: 12.5, retailPrice: 30 });
    expect((await call('GET', '/products')).body.data.products[0].costPrice).toBe('12.50');
  });
});

describe('AI integrations: adding products', () => {
  it('adds a product without price or stock; prices and stock need their own permissions', async () => {
    const { call, api } = await setup();
    const priced = await call('POST', '/products', { name: 'Coque iPhone 15', retailPrice: 50 });
    expect([priced.status, priced.body.error]).toEqual([403, 'SCOPE_REQUIRED']);
    const stocked = await call('POST', '/products', { name: 'Coque iPhone 15', stockQuantity: 5 });
    expect(stocked.status).toBe(403);
    const r = await call('POST', '/products', { name: 'Coque iPhone 15', description: 'Silicone', specs: { couleur: 'Noir' }, warrantyValue: 3, warrantyUnit: 'month' });
    expect(r.status).toBe(200);
    expect(r.body.data.product).toMatchObject({ name: 'Coque iPhone 15', retailPrice: '0.00', stockQuantity: 0, specs: { couleur: 'Noir' }, warranty: { value: 3, unit: 'month' } });
    expect(r.body.data.product.barcode).toBeTruthy();
    const seen = (await api.get(`/products/${r.body.data.product.id}`)).body.data.product;
    expect(seen.name).toBe('Coque iPhone 15');
    // Unknown fields are refused (no way to slip a status, a store or an image path through).
    expect((await call('POST', '/products', { name: 'X', status: 'archived' })).status).toBe(400);
    expect((await call('POST', '/products', { name: 'X', imageUrl: '/uploads/other/x.png' })).status).toBe(400);
  });

  it('with products:set_price and products:set_stock: prices, and the stock entered as a movement', async () => {
    const { call } = await setup({ scopes: ['products:create', 'products:set_price', 'products:set_stock'] });
    const r = await call('POST', '/products', { name: 'Écouteurs', retailPrice: 99, costPrice: 45, stockQuantity: 4 });
    expect(r.status).toBe(200);
    expect(r.body.data.product).toMatchObject({ retailPrice: '99.00', stockQuantity: 4 });
    expect(await prisma.inventoryMovement.count({ where: { productId: r.body.data.product.id } })).toBe(1);
  });

  it('a barcode already used is refused; brand and category must be the business’s own', async () => {
    const { call, api } = await setup();
    await api.post('/products', { name: 'A', barcode: '6111234567890', costPrice: 0, retailPrice: 0 });
    expect((await call('POST', '/products', { name: 'B', barcode: '6111234567890' })).status).toBe(409);
    const other = await newTenant();
    const foreignBrand = (await other.api.post('/brands', { name: 'Foreign' })).body.data.brand;
    expect((await call('POST', '/products', { name: 'C', brandId: foreignBrand.id })).status).toBe(400);
  });

  it('there is no way to delete, edit, re-price or re-stock a product', async () => {
    const { call, api } = await setup({ scopes: ['products:read', 'products:create', 'products:set_price', 'products:set_stock', 'images:write'] });
    const p = (await api.post('/products', { name: 'Stable', costPrice: 10, retailPrice: 20, stockQuantity: 2 })).body.data.product;
    expect((await call('DELETE', `/products/${p.id}`)).status).toBe(404);
    expect((await call('PUT', `/products/${p.id}`, { retailPrice: 1 })).status).toBe(404);
    expect((await call('POST', `/products/${p.id}/adjust-stock`, { quantity: 100 })).status).toBe(404);
    const after = await prisma.product.findUniqueOrThrow({ where: { id: p.id } });
    expect([after.retailPrice.toFixed(2), after.stockQuantity, after.status]).toEqual(['20.00', 2, p.status]);
  });

  it('writes are limited to 30 a minute per key', async () => {
    const { call } = await setup();
    for (let i = 0; i < 30; i++) expect((await call('POST', '/products', { name: `P${i}` })).status).toBe(200);
    const r = await call('POST', '/products', { name: 'P30' });
    expect(r.status).toBe(429);
    expect(r.headers['retry-after']).toBeTruthy();
  });

  it('an expired subscription: reads only', async () => {
    const { call, tenant } = await setup();
    await prisma.tenant.update({ where: { id: tenant.id }, data: { plan: 'professionnel', subscriptionExpiresAt: new Date(Date.now() - 86400_000) } });
    expect((await call('GET', '/products')).status).toBe(200);
    expect((await call('POST', '/products', { name: 'Nope' })).body.error).toBe('SUBSCRIPTION_EXPIRED');
  });
});

describe('AI integrations: photos', () => {
  it('sets a photo, then replaces it: the old file and its history are kept', async () => {
    const { call, api } = await setup();
    const p = (await call('POST', '/products', { name: 'Support voiture' })).body.data.product;
    const first = await call('POST', `/products/${p.id}/image`, { dataUrl: dataUrl(png(800, 600)) });
    expect(first.status).toBe(200);
    expect(first.body.data.image).toMatchObject({ width: 800, height: 600 });
    expect(first.body.data.previousImageKept).toBe(false);
    const firstUrl = first.body.data.product.imageUrl as string;
    expect(firstUrl).toMatch(/^https?:\/\/.+\/uploads\/.+\.png$/);
    const second = await call('POST', `/products/${p.id}/image`, { dataUrl: dataUrl(png(1000, 1000)) });
    expect(second.body.data.previousImageKept).toBe(true);
    expect(existsSync(fileOf(firstUrl))).toBe(true);
    expect(existsSync(fileOf(second.body.data.product.imageUrl))).toBe(true);
    const images = (await call('GET', `/products/${p.id}/images`)).body.data;
    expect(images.current).toBe(second.body.data.product.imageUrl);
    expect(images.previous.map((x: any) => x.url)).toEqual([firstUrl]);
    // Changed later in CaissePro: that product's replaced photo is kept too.
    const internal = (await api.get(`/products/${p.id}`)).body.data.product.imageUrl;
    await api.put(`/products/${p.id}`, { name: 'Support voiture', costPrice: 0, retailPrice: 0, imageUrl: null });
    expect(existsSync(fileOf(internal))).toBe(true);
    expect(await prisma.productImageHistory.count({ where: { productId: p.id } })).toBe(2);
  });

  it('refuses what is not a real image, a wrong type, odd sizes, two sources and other businesses’ products', async () => {
    const { call } = await setup();
    const p = (await call('POST', '/products', { name: 'Câble' })).body.data.product;
    const bad = async (body: unknown, id = p.id) => (await call('POST', `/products/${id}/image`, body)).status;
    expect(await bad({ dataUrl: dataUrl(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'), 'image/png') })).toBe(400);
    expect(await bad({ dataUrl: dataUrl(png(), 'image/jpeg') })).toBe(400);
    expect(await bad({ dataUrl: dataUrl(png(10, 10)) })).toBe(400);
    expect(await bad({ dataUrl: dataUrl(png(9000, 100)) })).toBe(400);
    expect(await bad({ dataUrl: dataUrl(png()), imageUrl: 'https://files.oaiusercontent.com/x.png' })).toBe(400);
    expect(await bad({})).toBe(400);
    const other = await newTenant();
    const foreign = (await other.api.post('/products', { name: 'Autre', costPrice: 0, retailPrice: 0 })).body.data.product;
    expect(await bad({ dataUrl: dataUrl(png()) }, foreign.id)).toBe(404);
    expect((await prisma.product.findUniqueOrThrow({ where: { id: p.id } })).imageUrl).toBeNull();
  });

  it('downloads only from ChatGPT’s file hosts, over https, never an address on the network', async () => {
    const { call } = await setup();
    const p = (await call('POST', '/products', { name: 'Câble' })).body.data.product;
    for (const url of ['http://files.oaiusercontent.com/a.png', 'https://127.0.0.1/a.png', 'https://localhost/a.png', 'https://evil.com/a.png', 'https://oaiusercontent.com.evil.com/a.png', 'https://files.oaiusercontent.com:8443/a.png'])
      expect(isAllowedImageHost(url)).toBe(false);
    expect(isAllowedImageHost('https://files.oaiusercontent.com/file-abc?se=1')).toBe(true);
    expect((await call('POST', `/products/${p.id}/image`, { imageUrl: 'https://169.254.169.254/latest/meta-data' })).status).toBe(400);
    expect((await call('POST', `/products/${p.id}/image`, { openaiFileIdRefs: [{ name: 'a.png', download_link: 'https://evil.com/a.png' }] })).status).toBe(400);
  });

  it('reads the size of JPEG and WebP headers too', () => {
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0x00, 0x00, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x01, 0x2c, 0x01, 0x90, 0x03, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
    expect(checkImage(jpeg)).toMatchObject({ mime: 'image/jpeg', width: 400, height: 300 });
    const webp = Buffer.alloc(30);
    webp.write('RIFF', 0, 'ascii');
    webp.write('WEBPVP8X', 8, 'ascii');
    webp.writeUIntLE(639, 24, 3);
    webp.writeUIntLE(479, 27, 3);
    expect(checkImage(webp)).toMatchObject({ mime: 'image/webp', width: 640, height: 480 });
  });
});

describe('AI integrations: MCP', () => {
  it('initialize, tools by permission, and a tool call', async () => {
    const { mcp } = await setup();
    const init = await mcp('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
    expect(init.body.result).toMatchObject({ protocolVersion: '2025-06-18', serverInfo: { name: 'caissepro' }, capabilities: { tools: {} } });
    expect((await mcp('notifications/initialized', undefined, null)).status).toBe(202);
    const tools = (await mcp('tools/list')).body.result.tools.map((t: any) => t.name);
    expect(tools).toEqual(['list_products', 'get_product', 'list_brands', 'list_categories', 'create_product', 'set_product_image', 'get_product_images']);
    expect(tools).not.toContain('delete_product');
    const created = await mcp('tools/call', { name: 'create_product', arguments: { name: 'Powerbank 10000mAh' } });
    expect(created.body.result.isError).toBe(false);
    expect(created.body.result.structuredContent.product.name).toBe('Powerbank 10000mAh');
    const img = await mcp('tools/call', { name: 'set_product_image', arguments: { productId: created.body.result.structuredContent.product.id, dataUrl: dataUrl(png()) } });
    expect(img.body.result.isError).toBe(false);
    const listed = await mcp('tools/call', { name: 'list_products', arguments: { q: 'Powerbank' } });
    expect(JSON.parse(listed.body.result.content[0].text).total).toBe(1);
  });

  it('refusals come back as tool errors, and are recorded', async () => {
    const { mcp, api, integrationId } = await setup({ scopes: ['products:read'] });
    expect((await mcp('tools/list')).body.result.tools.map((t: any) => t.name)).toEqual(['list_products', 'get_product', 'get_product_images']);
    const r = await mcp('tools/call', { name: 'create_product', arguments: { name: 'X' } });
    expect(r.body.result.isError).toBe(true);
    expect(r.body.result.content[0].text).toContain('products:create');
    expect((await mcp('tools/call', { name: 'delete_product', arguments: {} })).body.error.code).toBe(-32602);
    expect((await mcp('resources/list')).body.error.code).toBe(-32601);
    const audit = (await api.get(`/integrations/audit?integrationId=${integrationId}`)).body.data.entries;
    expect(audit.find((e: any) => e.action === 'mcp:create_product')).toMatchObject({ outcome: 'denied', statusCode: 403 });
  });

  it('no key, no MCP', async () => {
    const { mcp } = await setup();
    const r = await mcp('tools/list', undefined, 1, '');
    expect(r.status).toBe(401);
    expect(r.headers['www-authenticate']).toContain('Bearer');
  });

  it('the OpenAPI description is public and holds no data', async () => {
    const app = await getApp();
    const r = await app.inject({ method: 'GET', url: '/api/v1/integration/openapi.json' });
    expect(r.statusCode).toBe(200);
    const doc = r.json();
    expect(doc.openapi).toBe('3.1.0');
    expect(Object.keys(doc.paths)).toEqual(['/me', '/products', '/products/{id}', '/products/{id}/images', '/products/{id}/image', '/brands', '/categories']);
    for (const ops of Object.values<any>(doc.paths)) expect(Object.keys(ops).filter((m) => ['delete', 'put', 'patch'].includes(m))).toEqual([]);
  });
});
