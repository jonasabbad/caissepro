import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { prisma } from '../src/lib/prisma.js';
import { UPLOAD_DIR } from '../src/lib/uploads.js';
import { callLimiter, dailyWriteLimiter, keyFailures, writeLimiter } from '../src/lib/integrations.js';
import { getApp, newTenant } from './helpers.js';

/**
 * AI integrations in the browser (WebMCP): the owner's own session runs the same tools as MCP, only for a business
 * that has the module and whose owner switched it on, with the permissions of the list and every call recorded.
 */
const previous = process.env.AI_INTEGRATIONS_TENANTS;
afterAll(() => {
  process.env.AI_INTEGRATIONS_TENANTS = previous;
});
beforeEach(() => {
  for (const l of [callLimiter, writeLimiter, dailyWriteLimiter, keyFailures]) l.clear();
});

function png(width = 64, height = 64) {
  const b = Buffer.alloc(45);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b, 0);
  b.writeUInt32BE(13, 8);
  b.write('IHDR', 12, 'ascii');
  b.writeUInt32BE(width, 16);
  b.writeUInt32BE(height, 20);
  b[24] = 8;
  b[25] = 2;
  b.write('IEND', 37, 'ascii');
  return `data:image/png;base64,${b.toString('base64')}`;
}
const fileOf = (url: string) => path.join(UPLOAD_DIR, ...url.replace(/^https?:\/\/[^/]+/, '').replace('/uploads/', '').split('/'));

async function setup(opts: { listed?: boolean; enable?: boolean; roles?: string[] } = {}) {
  const t = await newTenant(opts.roles ? { roles: opts.roles } : {});
  process.env.AI_INTEGRATIONS_TENANTS = opts.listed === false ? 'someone-else' : `other-shop,${t.tenant.slug}`;
  if (opts.enable !== false) await t.api.post('/webmcp/enable');
  const call = (tool: string, args?: unknown) => t.api.post('/webmcp/call', { tool, ...(args !== undefined && { arguments: args }) });
  const row = () => prisma.integration.findFirstOrThrow({ where: { tenantId: t.tenant.id, provider: 'webmcp' } });
  return { ...t, call, row };
}

describe('WebMCP: who may use it', () => {
  it('a business that is not listed gets 404 everywhere, and nothing is created', async () => {
    const { api, call, tenant } = await setup({ listed: false });
    expect((await api.get('/webmcp/tools')).status).toBe(404);
    expect((await api.post('/webmcp/enable')).status).toBe(404);
    expect((await call('list_products')).status).toBe(404);
    expect(await prisma.integration.count({ where: { tenantId: tenant.id } })).toBe(0);
  });

  it('only the owner: managers and cashiers are refused, and so is a request without a session', async () => {
    for (const roles of [['manager'], ['cashier']]) {
      const { api, call } = await setup({ roles, enable: false });
      expect((await api.get('/webmcp/tools')).status).toBe(403);
      expect((await api.post('/webmcp/enable')).status).toBe(403);
      expect((await call('list_products')).status).toBe(403);
    }
    const app = await getApp();
    expect((await app.inject({ method: 'POST', url: '/api/v1/webmcp/call', payload: { tool: 'list_products' } })).statusCode).toBe(401);
  });

  it('is refused while the account is locked for selling', async () => {
    const { call, user } = await setup();
    expect((await call('list_products')).status).toBe(200);
    await prisma.user.update({ where: { id: user.id }, data: { sellerMode: true } });
    expect((await call('list_products')).status).toBe(403);
  });

  it('offers no tool until the owner switches it on, and stops when revoked', async () => {
    const { api, call, row } = await setup({ enable: false });
    expect((await api.get('/webmcp/tools')).body.data).toEqual({ enabled: false, tools: [] });
    expect((await call('list_products')).status).toBe(403);
    await api.post('/webmcp/enable');
    await api.post('/webmcp/enable'); // twice: still one
    const tools = (await api.get('/webmcp/tools')).body.data.tools.map((x: any) => x.name);
    expect(tools).toEqual(['list_products', 'get_product', 'list_brands', 'list_categories', 'create_product', 'set_product_image', 'get_product_images']);
    expect((await api.get('/integrations')).body.data.integrations).toHaveLength(1);
    const { id } = await row();
    expect((await api.post(`/integrations/${id}/revoke`)).status).toBe(200);
    expect((await call('list_products')).status).toBe(403);
    expect((await api.get('/webmcp/tools')).body.data.enabled).toBe(false);
  });

  it('never holds or shows a key', async () => {
    const { api, row } = await setup();
    const r = await row();
    expect(r.keyHash).toBeNull();
    expect((await api.post(`/integrations/${r.id}/rotate`)).status).toBe(400);
    const seen = JSON.stringify([(await api.get('/webmcp/tools')).body, (await api.get('/integrations')).body]);
    expect(seen).not.toMatch(/cpk_|cpa_|cpr_|keyHash/);
  });
});

describe('WebMCP: what the tools can do', () => {
  it('reads and creates in the business of the session only', async () => {
    const other = await newTenant();
    const theirs = await prisma.product.create({ data: { tenantId: other.tenant.id, name: 'Secret', sku: 'S-1', retailPrice: 10 } as any });
    const { call, tenant } = await setup();
    const made = await call('create_product', { name: 'Chargeur 20W' });
    expect(made.status).toBe(200);
    const id = made.body.data.result.product.id;
    expect((await prisma.product.findUniqueOrThrow({ where: { id } })).tenantId).toBe(tenant.id);
    const list = (await call('list_products')).body.data.result;
    expect(list.products.map((p: any) => p.name)).toEqual(['Chargeur 20W']);
    expect((await call('get_product', { id: theirs.id })).status).toBe(404);
    expect((await call('set_product_image', { productId: theirs.id, dataUrl: png() })).status).toBe(404);
    // A business named in the arguments changes nothing.
    const forged = await call('list_products', { tenantId: other.tenant.id });
    expect(JSON.stringify(forged.body)).not.toContain('Secret');
  });

  it('refuses prices and stock by default, and has no tool to delete or edit', async () => {
    const { call } = await setup();
    expect((await call('create_product', { name: 'A', retailPrice: 50 })).status).toBe(403);
    expect((await call('create_product', { name: 'A', stockQuantity: 5 })).status).toBe(403);
    for (const tool of ['delete_product', 'update_product', 'update_price', 'set_stock', '__proto__']) expect((await call(tool, { id: 'x' })).status).toBe(404);
  });

  it('replaces a photo and keeps the old file; refuses what is not an image', async () => {
    const { call } = await setup();
    const productId = (await call('create_product', { name: 'Coque' })).body.data.result.product.id;
    expect((await call('set_product_image', { productId, dataUrl: png() })).status).toBe(200);
    const first = (await prisma.product.findUniqueOrThrow({ where: { id: productId } })) as any;
    expect((await call('set_product_image', { productId, dataUrl: png(80, 80) })).status).toBe(200);
    const history = (await call('get_product_images', { productId })).body.data.result;
    expect(JSON.stringify(history)).toContain((first.imageUrl ?? first.image).split('/').pop());
    expect(existsSync(fileOf(first.imageUrl ?? first.image))).toBe(true);
    const bad = `data:image/png;base64,${Buffer.from('<svg onload=alert(1)>').toString('base64')}`;
    expect((await call('set_product_image', { productId, dataUrl: bad })).status).toBe(400);
  });

  it('follows the permissions of the list at once, and records every call', async () => {
    const { api, call, row, user } = await setup();
    const r = await row();
    await prisma.integration.update({ where: { id: r.id }, data: { scopes: JSON.stringify(['products:read']) } });
    expect((await api.get('/webmcp/tools')).body.data.tools.map((x: any) => x.name)).toEqual(['list_products', 'get_product', 'get_product_images']);
    expect((await call('create_product', { name: 'B' })).status).toBe(403);
    await call('list_products');
    const logs = await prisma.integrationAuditLog.findMany({ where: { integrationId: r.id, action: { startsWith: 'webmcp:' } } });
    expect(logs.map((l) => [l.action, l.statusCode]).sort()).toEqual([['webmcp:create_product', 403], ['webmcp:list_products', 200]]);
    expect(logs.every((l) => l.userId === user.id)).toBe(true);
  });
});
