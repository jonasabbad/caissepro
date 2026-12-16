import { describe, expect, it } from 'vitest';
import { prisma } from '../src/lib/prisma.js';
import { newTenant } from './helpers.js';

/** H-11: templates are saved only for real categories; these tests name theirs. */
const realCategory = (tenantId: string, id: string) =>
  prisma.category.create({ data: { id, tenantId, activityType: 'phone_seller', name: id, slug: `${id}-${tenantId.slice(0, 8)}` } });

describe('label templates', () => {
  it('creates defaults lazily, saves per category, resolves device variants and resets', async () => {
    const { api, tenant } = await newTenant();
    await realCategory(tenant.id, 'cat-123');
    const su = (await api.get('/label-templates/__sold_units__')).body.data.template;
    expect([su.categoryId, su.isDefault, su.includeImei, su.template.width, su.template.barcodeType]).toEqual(['__sold_units__', true, true, 50, 'code128']);
    expect((await api.get('/label-templates')).body.data.templates).toHaveLength(0);

    const cat = 'cat-123';
    let tpl = (await api.put(`/label-templates/${cat}`, { includePrice: false, includeCompany: false, fontSize: 9, junk: 'x' })).body.data.template;
    expect([tpl.includePrice, tpl.includeCompany, tpl.fontSize, tpl.junk, tpl.isDefault]).toEqual([false, false, 9, undefined, false]);
    expect((await api.get('/label-templates')).body.data.templates.map((t: any) => t.categoryId)).toEqual([cat]);

    await api.put('/label-templates/sold-units/variants', { brand: 'Apple', includeBatteryHealth: true });
    await api.put('/label-templates/sold-units/variants', { brand: 'Apple', deviceType: 'laptop', includeImei: false });
    const variants = (await api.get('/label-templates/sold-units/variants')).body.data.variants;
    expect(variants).toHaveLength(2);
    const resolve = async (q: string) => (await api.get(`/label-templates/sold-units/resolve?${q}`)).body.data.template;
    expect((await resolve('brand=Apple&deviceType=laptop')).includeImei).toBe(false);
    expect((await resolve('brand=Apple&deviceType=phone')).includeBatteryHealth).toBe(true);
    expect((await resolve('brand=Samsung')).id).toBe(su.id);

    expect((await api.delete(`/label-templates/sold-units/variants/${variants[0].id}`)).status).toBe(200);
    expect((await api.delete(`/label-templates/sold-units/variants/${su.id}`)).status).toBe(404);
    tpl = (await api.post(`/label-templates/${cat}/reset`)).body.data.template;
    expect([tpl.includePrice, tpl.isDefault]).toEqual([true, true]);
  });

  it('gives every product category the label saved for phones, unless it has its own', async () => {
    const { api, tenant } = await newTenant();
    const PHONES = { width: 38.5, height: 24.5, fontSize: 8, priceSize: 8, barcodeHeight: 7.5, align: 'center' };
    const get = async (id: string) => (await api.get(`/label-templates/${id}`)).body.data.template;
    const put = async (id: string, body: object) => (await api.put(`/label-templates/${id}`, body)).body.data.template;
    const raw = async (id: string) => (await prisma.labelTemplate.findFirstOrThrow({ where: { tenantId: tenant.id, categoryId: id, brand: null, deviceType: null } })).template;
    await realCategory(tenant.id, 'cat-audio');
    await realCategory(tenant.id, 'cat-repair');

    // Nothing changes for a shop that never set its phone label.
    await get('__sold_units__');
    expect(await get('cat-audio')).toMatchObject({ width: 40, height: 25, fontSize: 7.5, align: 'start', sizeMode: 'shared', sharedLabel: null });

    await put('__sold_units__', PHONES);
    const phones = await raw('__sold_units__');
    // Read before, never read, created later, products without a category: all alike, paper and design.
    for (const id of ['cat-audio', 'cat-repair', 'cat-created-later', '__products__']) expect(await get(id)).toMatchObject({ ...PHONES, sizeMode: 'shared', includeImei: false, includePrice: true });

    // A category that was designed keeps its fields, fonts and alignment, on the shared label.
    await put('cat-audio', { includePrice: false, fontSize: 11, align: 'start' });
    expect(await get('cat-audio')).toMatchObject({ width: 38.5, height: 24.5, includePrice: false, fontSize: 11, align: 'start', sizeMode: 'shared' });

    // Its own size, until it goes back to the shared one.
    expect(await put('cat-audio', { sizeMode: 'own', width: 30, height: 20 })).toMatchObject({ width: 30, height: 20, sizeMode: 'own', sharedLabel: { width: 38.5, height: 24.5 } });
    expect(await get('cat-audio')).toMatchObject({ width: 30, height: 20, sizeMode: 'own' });
    expect(await put('cat-audio', { sizeMode: 'shared' })).toMatchObject({ width: 38.5, sizeMode: 'shared' });
    await put('cat-audio', { sizeMode: 'nonsense' });
    expect((await get('cat-audio')).sizeMode).toBe('shared');

    // Saved before this choice existed: a special size stays, the old standard one follows.
    const old = (id: string, width: number, height: number) => prisma.labelTemplate.create({ data: { tenantId: tenant.id, categoryId: id, name: 'x', template: JSON.stringify({ width, height }), isDefault: false } });
    await old('cat-old-special', 58, 40);
    await old('cat-old-standard', 40, 25);
    expect(await get('cat-old-special')).toMatchObject({ width: 58, height: 40, sizeMode: 'own' });
    expect(await get('cat-old-standard')).toMatchObject({ width: 38.5, height: 24.5, sizeMode: 'shared' });

    // Changing the phone label changes them all; nothing done on products touched it meanwhile.
    expect(await raw('__sold_units__')).toBe(phones);
    expect(await get('__sold_units__')).not.toHaveProperty('sizeMode');
    await put('__sold_units__', { width: 50, height: 30 });
    expect(await get('cat-repair')).toMatchObject({ width: 50, height: 30 });
    expect((await put('cat-repair', { includeCompany: true })).width).toBe(50);
  });

  it('never shares a label between two shops', async () => {
    const a = await newTenant();
    const b = await newTenant();
    await a.api.put('/label-templates/__sold_units__', { width: 33, height: 22 });
    expect((await b.api.get('/label-templates/cat-x')).body.data.template).toMatchObject({ width: 40, height: 25, sharedLabel: null });
  });
});
