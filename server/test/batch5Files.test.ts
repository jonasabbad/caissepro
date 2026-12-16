// Batch 5: files and browser (CP-31, CP-29, H-07, @fastify/static update). Invented data, local test database.
import { describe, expect, it } from 'vitest';
import { getApp, newTenant } from './helpers.js';
import { csvCell } from '../src/lib/csv.js';

const PNG =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
const PDF = `data:application/pdf;base64,${Buffer.from('%PDF-1.4\nreçu de test\n').toString('base64')}`;
const today = new Date().toISOString().slice(0, 10);

async function raw(url: string, token?: string) {
  const app = await getApp();
  return app.inject({ method: 'GET', url, headers: token ? { authorization: `Bearer ${token}` } : {} });
}

describe('CP-31: receipts need a signed-in account of the business', () => {
  it('a PDF receipt is not served at its public address; the business opens it signed in', async () => {
    const t = await newTenant();
    const url = (await t.api.post('/uploads/files', { dataUrl: PDF })).body.data.url as string;
    expect((await raw(url)).statusCode).toBe(404);
    const signed = await raw(`/api/v1/expenses/receipt-file?url=${encodeURIComponent(url)}`, t.token);
    expect(signed.statusCode).toBe(200);
    expect(signed.headers['content-type']).toContain('application/pdf');
    expect(String(signed.headers['cache-control'])).toContain('no-store');
    expect(signed.body).toContain('%PDF-1.4');
    expect((await raw(`/api/v1/expenses/receipt-file?url=${encodeURIComponent(url)}`)).statusCode).toBe(401);
  });

  it('an image receipt attached to an expense is private too; product photos stay public', async () => {
    const t = await newTenant();
    const receipt = (await t.api.post('/uploads/files', { dataUrl: PNG })).body.data.url as string;
    expect((await t.api.post('/expenses', { title: 'Loyer', amount: 500, category: 'rent', date: today, paymentMethod: 'card', receiptUrl: receipt })).status).toBe(201);
    expect((await raw(receipt)).statusCode).toBe(404);
    expect((await raw(`/api/v1/expenses/receipt-file?url=${encodeURIComponent(receipt)}`, t.token)).statusCode).toBe(200);
    const photo = (await t.api.post('/uploads/images', { dataUrl: PNG })).body.data.url as string;
    expect((await t.api.post('/products', { name: 'Coque', retailPrice: 10, costPrice: 5, imageUrl: photo })).status).toBe(200);
    expect((await raw(photo)).statusCode).toBe(200);
  });

  it('another business, or an account without expenses, cannot open it', async () => {
    const t = await newTenant();
    const url = (await t.api.post('/uploads/files', { dataUrl: PDF })).body.data.url as string;
    const other = await newTenant();
    expect((await raw(`/api/v1/expenses/receipt-file?url=${encodeURIComponent(url)}`, other.token)).statusCode).toBe(404);
    const cashier = await newTenant({ roles: ['cashier'] });
    expect((await raw(`/api/v1/expenses/receipt-file?url=${encodeURIComponent(url)}`, cashier.token)).statusCode).toBe(403);
  });

  it('tricks on the address do not reach a receipt or other files', async () => {
    const t = await newTenant();
    const url = (await t.api.post('/uploads/files', { dataUrl: PDF })).body.data.url as string;
    for (const u of [url.replace('.pdf', '.PDF'), url.replace(/\/([^/]+)$/, '/./$1'), url.replace(/\/([^/]+)$/, '/%2e/$1'), url.replace('/uploads/', '/uploads//'), '/uploads/..%2f..%2fpackage.json', '/uploads/%2e%2e/%2e%2e/package.json']) {
      // An address outside /uploads/<business>/<file> may fall back to the app's own page (index.html), never a file.
      const r = await raw(u);
      expect(r.body, u).not.toContain('%PDF');
      expect(r.body, u).not.toContain('"dependencies"');
      if (r.statusCode === 200) expect(r.headers['content-type'], u).toContain('text/html');
    }
  });
});

describe('CP-29: exported cells cannot become spreadsheet formulas', () => {
  it('text starting with = + - @ tab or return gets an apostrophe; real numbers do not', () => {
    for (const v of ['=HYPERLINK("http://x")', '+1+1', '-2+3', '@SUM(A1)', '\tx', '\rx']) expect(csvCell(v).replace(/^"/, '')).toMatch(/^'/);
    for (const v of ['-12.50', '+212600000000', '42', '-0,5', 'Coque']) expect(csvCell(v).replace(/^"/, '')).not.toMatch(/^'/);
  });

  it('the sales export protects customer names', async () => {
    const t = await newTenant();
    const customer = (await t.api.post('/customers', { firstName: '=HYPERLINK("http://x")', lastName: 'A' })).body.data.customer;
    const product = (await t.api.post('/products', { name: 'Câble', retailPrice: 30, costPrice: 12, stockQuantity: 5 })).body.data.product;
    expect((await t.api.post('/checkout', { customerId: customer.id, items: [{ productId: product.id, quantity: 1, unitPrice: 30 }], payments: [{ method: 'cash', amount: 30 }] })).status).toBe(200);
    const csv = String((await t.api.get('/transactions/export')).body);
    expect(csv).toContain(`"'=HYPERLINK(""http://x"") A"`);
    expect(csv).not.toMatch(/;"=HYPERLINK/);
  });
});

describe('H-07: a Content-Security-Policy, in report-only mode first', () => {
  it('every answer carries the policy; reports are accepted', async () => {
    const app = await getApp();
    const res = await app.inject({ method: 'GET', url: '/api/v1/health' });
    const policy = String(res.headers['content-security-policy-report-only']);
    expect(policy).toContain("default-src 'self'");
    expect(policy).toContain("script-src 'self'");
    expect(policy).toContain("object-src 'none'");
    expect(policy).toContain('report-uri /api/v1/csp-report');
    expect(res.headers['content-security-policy']).toBeUndefined();
    const report = await app.inject({ method: 'POST', url: '/api/v1/csp-report', headers: { 'content-type': 'application/csp-report' }, payload: JSON.stringify({ 'csp-report': { 'violated-directive': 'script-src', 'blocked-uri': 'https://evil.example/x.js' } }) });
    expect(report.statusCode).toBe(204);
  });
});
