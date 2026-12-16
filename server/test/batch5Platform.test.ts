// Batch 5: platform limits (CP-37, CP-18, H-08, H-11, H-13). Invented data, local test database.
import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { getApp, newTenant } from './helpers.js';
import { prisma } from '../src/lib/prisma.js';
import { UPLOAD_DIR, listUnusedUploads } from '../src/lib/uploads.js';
import { uploadAttempts } from '../src/lib/rateLimit.js';

const PNG =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
/** A PDF data URL of about `bytes` bytes (valid signature, padding after it). */
const pdfOf = (bytes: number) => `data:application/pdf;base64,${Buffer.concat([Buffer.from('%PDF-1.4\n'), Buffer.alloc(bytes, 32)]).toString('base64')}`;

afterEach(() => {
  delete process.env.UPLOAD_QUOTA_BYTES;
  uploadAttempts.clear();
});

describe('CP-37: request sizes and list lengths are bounded', () => {
  it('a 2 MB request is refused outside uploads; a 4 MB receipt still uploads', async () => {
    const t = await newTenant();
    const big = await t.api.post('/products', { name: 'x'.repeat(2 * 1024 * 1024), retailPrice: 1, costPrice: 1 });
    expect(big.status).toBe(413);
    const up = await t.api.post('/uploads/files', { dataUrl: pdfOf(4 * 1024 * 1024) });
    expect(up.status).toBe(200);
  });

  it('a sale with an absurd number of lines or payments is refused before any work', async () => {
    const t = await newTenant();
    const items = Array.from({ length: 1001 }, () => ({ productId: 'p', quantity: 1, unitPrice: 1 }));
    expect((await t.api.post('/checkout', { items, payments: [] })).status).toBe(400);
    const payments = Array.from({ length: 51 }, () => ({ method: 'cash', amount: 1 }));
    expect((await t.api.post('/checkout', { items: [{ productId: 'p', quantity: 1, unitPrice: 1 }], payments })).status).toBe(400);
  });

  it('supplier orders and invoices: at most 1000 lines', async () => {
    const t = await newTenant();
    const items = Array.from({ length: 1001 }, () => ({ productId: 'p', quantity: 1, unitCost: 1 }));
    const sup = (await t.api.post('/suppliers', { name: 'Fournisseur' })).body.data.supplier;
    expect((await t.api.post('/supplier-orders', { supplierId: sup.id, items })).status).toBe(400);
    expect((await t.api.post('/supplier-invoices', { supplierId: sup.id, items })).status).toBe(400);
  });

  it('the product import keeps a larger limit for 500 products', async () => {
    const t = await newTenant();
    const products = Array.from({ length: 400 }, (_, i) => ({ name: `Produit ${i}`, description: 'd'.repeat(3000), retailPrice: 10, costPrice: 5 }));
    const res = await t.api.post('/products/bulk', { products });
    expect(JSON.stringify({ products }).length).toBeGreaterThan(1024 * 1024);
    expect(res.status).toBe(200);
  });
});

describe('CP-18: uploads have a quota and a rate', () => {
  it('a business over its quota cannot upload more (D4: 500 MB, set lower here)', async () => {
    const t = await newTenant();
    process.env.UPLOAD_QUOTA_BYTES = String(150 * 1024);
    expect((await t.api.post('/uploads/files', { dataUrl: pdfOf(100 * 1024) })).status).toBe(200);
    const over = await t.api.post('/uploads/files', { dataUrl: pdfOf(100 * 1024) });
    expect(over.status).toBe(413);
    // Another business is not affected.
    const other = await newTenant();
    expect((await other.api.post('/uploads/files', { dataUrl: pdfOf(100 * 1024) })).status).toBe(200);
  });

  it('at most 120 uploads per 10 minutes per business', async () => {
    const t = await newTenant();
    for (let i = 0; i < 120; i++) expect((await t.api.post('/uploads/images', { dataUrl: PNG })).status).toBe(200);
    expect((await t.api.post('/uploads/images', { dataUrl: PNG })).status).toBe(429);
  });

  it('unused files are listed, never deleted', async () => {
    const t = await newTenant();
    const used = (await t.api.post('/uploads/images', { dataUrl: PNG })).body.data.url as string;
    const unused = (await t.api.post('/uploads/images', { dataUrl: PNG })).body.data.url as string;
    expect((await t.api.post('/products', { name: 'Coque', retailPrice: 10, costPrice: 5, imageUrl: used })).status).toBe(200);
    const list = await listUnusedUploads(t.tenant.id);
    expect(list.map((f) => f.url)).toEqual([unused]);
    expect((await readdir(path.join(UPLOAD_DIR, t.tenant.id))).length).toBe(2);
  });
});

describe('H-08: only the app’s own address may call the API from a browser', () => {
  const preflight = async (origin: string, host = 'caissepro.example.test') => {
    const app = await getApp();
    const res = await app.inject({ method: 'OPTIONS', url: '/api/v1/products', headers: { origin, host, 'access-control-request-method': 'POST' } });
    return res.headers['access-control-allow-origin'];
  };
  it('another site gets no permission', async () => {
    expect(await preflight('https://evil.example')).toBeUndefined();
  });
  it('the same address as the app is allowed', async () => {
    expect(await preflight('https://caissepro.example.test')).toBe('https://caissepro.example.test');
  });
  it('addresses listed in ALLOWED_ORIGINS are allowed', async () => {
    process.env.ALLOWED_ORIGINS = 'https://app.example.test';
    try {
      expect(await preflight('https://app.example.test')).toBe('https://app.example.test');
    } finally {
      delete process.env.ALLOWED_ORIGINS;
    }
  });
});

describe('H-11: label templates only for real categories', () => {
  it('reading an unknown name creates nothing; saving to it is refused', async () => {
    const t = await newTenant();
    const before = await prisma.labelTemplate.count({ where: { tenantId: t.tenant.id } });
    expect((await t.api.get('/label-templates/anything-at-all')).status).toBe(200);
    expect((await t.api.get(`/label-templates/${'z'.repeat(90)}`)).status).toBe(200);
    expect(await prisma.labelTemplate.count({ where: { tenantId: t.tenant.id } })).toBe(before);
    expect((await t.api.put('/label-templates/anything-at-all', { fontSize: 9 })).status).toBe(404);
    expect((await t.api.post('/label-templates/anything-at-all/reset')).status).toBe(404);
  });
  it('another business’s category is refused; own and built-in ones work', async () => {
    const t = await newTenant();
    const other = await newTenant();
    const theirs = await prisma.category.create({ data: { tenantId: other.tenant.id, activityType: 'phone_seller', name: 'Leur', slug: `leur-${other.tenant.id.slice(0, 6)}` } });
    expect((await t.api.put(`/label-templates/${theirs.id}`, { fontSize: 9 })).status).toBe(404);
    const builtIn = await prisma.category.findFirstOrThrow({ where: { tenantId: null } });
    expect((await t.api.put(`/label-templates/${builtIn.id}`, { fontSize: 9 })).status).toBe(200);
    expect((await t.api.put('/label-templates/__products__', { fontSize: 9 })).status).toBe(200);
  });
});

describe('H-13: report types come from a fixed list', () => {
  it('names of built-in object properties are refused', async () => {
    const t = await newTenant();
    for (const type of ['constructor', 'toString', '__proto__', 'hasOwnProperty']) {
      expect((await t.api.get(`/reports?type=${type}`)).status, type).toBe(400);
      expect((await t.api.get(`/reports/export?type=${type}`)).status, type).toBe(400);
    }
    expect((await t.api.get('/reports?type=sales')).status).toBe(200);
  });
});
