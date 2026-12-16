import { beforeAll, describe, expect, it } from 'vitest';
import { prisma } from '../src/lib/prisma.js';
import { newTenant } from './helpers.js';

/**
 * Size limits of a supplier order — security finding CP-03: one small request with a huge quantity filled the
 * server's memory and stopped it for every shop. Limits chosen by the owner: 100 devices and 10,000 pieces per line,
 * 100 lines and 2,000 devices per order.
 */
let t: Awaited<ReturnType<typeof newTenant>>;
let supplierId: string;
beforeAll(async () => {
  t = await newTenant();
  supplierId = (await t.api.post('/suppliers', { name: 'Atlas', phone: '0522000000' })).body.data.supplier.id;
});
const device = (quantityOrdered: unknown, body: object = {}) => ({ itemType: 'unit', productName: 'iPhone 13', brand: 'Apple', model: 'iPhone 13', storage: '128GB', quantityOrdered, unitCost: 1, ...body });
const product = (quantityOrdered: unknown) => ({ itemType: 'product', productName: 'Coque', quantityOrdered, unitCost: 1 });
const create = (items: unknown) => t.api.post('/supplier-orders', { supplierId, items });

/** Field errors arrive as "items.0.quantityOrdered: message"; the screens show the message alone. */
const text = (r: { body: any }) => String(r.body.message).replace(/^items\.\d+\.quantityOrdered: /, '');
const DEVICES = 'Maximum 100 appareils par ligne : répartissez-les sur plusieurs lignes';
const PIECES = 'Maximum 10000 pièces par ligne';
const LINES = 'Maximum 100 lignes par commande';
const TOTAL = 'Maximum 2000 appareils par commande : répartissez-les sur plusieurs commandes';

describe('supplier order limits', () => {
  it('up to the limits, an order works as before', async () => {
    const r = await create([device(100), product(10_000)]);
    expect(r.status).toBe(201);
    const lines = r.body.data.order.items as { itemType: string; unitDetails: unknown[] }[];
    expect(lines.find((i) => i.itemType === 'unit')!.unitDetails).toHaveLength(100);
    expect((await create(Array.from({ length: 100 }, () => product(1)))).status).toBe(201);
    expect((await create(Array.from({ length: 20 }, () => device(100)))).status).toBe(201);
  });

  it.each([
    ['101 devices', [device(101)], DEVICES],
    ['101 devices without storage or colour', [device(101, { storage: undefined })], DEVICES],
    // Kept small enough here not to stop the test run on unfixed code; the crash itself is in the audit evidence.
    ['200,000 devices as text', [device('200000')], DEVICES],
    ['10,001 pieces', [product(10_001)], PIECES],
    ['101 lines', Array.from({ length: 101 }, () => product(1)), LINES],
    ['2,001 devices over 21 lines', [...Array.from({ length: 20 }, () => device(100)), device(1)], TOTAL],
  ])('%s: refused with a clear message, nothing saved', async (_name, items, message) => {
    const before = await prisma.supplierOrder.count({ where: { tenantId: t.tenant.id } });
    const r = await create(items);
    expect([r.status, text(r)]).toEqual([400, message]);
    expect(await prisma.supplierOrder.count({ where: { tenantId: t.tenant.id } })).toBe(before);
  });

  it.each([0, -5, 1.5, 'abc', null, 1e21])('quantity %s: refused', async (q) => {
    expect((await create([device(q)])).status).toBe(400);
  });

  it('editing a draft follows the same limits and leaves it unchanged when refused', async () => {
    const order = (await create([device(2)])).body.data.order;
    for (const [items, message] of [[[device(101)], DEVICES], [[product(10_001)], PIECES], [Array.from({ length: 101 }, () => product(1)), LINES], [Array.from({ length: 21 }, () => device(100)), TOTAL]] as const) {
      const r = await t.api.put(`/supplier-orders/${order.id}`, { items });
      expect([r.status, text(r)]).toEqual([400, message]);
    }
    const now = (await t.api.get(`/supplier-orders/${order.id}`)).body.data.order;
    expect(now.items.map((i: any) => i.quantityOrdered)).toEqual([2]);
  });

  it('too many lines are refused before they are read one by one', async () => {
    const start = Date.now();
    // CP-37: a million lines is now over the 1 MB request limit, refused before it is read at all.
    const r = await create(Array(1_000_000).fill(0));
    expect(r.status).toBe(413);
    const r2 = await create(Array(101).fill(0));
    expect([r2.status, r2.body.message]).toEqual([400, LINES]);
    expect(Date.now() - start).toBeLessThan(1500); // reading a million bad lines took 4 to 5 seconds
  });

  it('a huge line saved before the limit cannot fill the memory when its devices are added to stock', async () => {
    const order = (await create([device(2, { storage: undefined })])).body.data.order;
    await prisma.supplierOrderItem.updateMany({ where: { supplierOrderId: order.id }, data: { quantityOrdered: 300_000 } });
    for (const url of [`/supplier-orders/${order.id}/convert-all-units`, `/supplier-orders/${order.id}/items/${order.items[0].id}/convert-units`]) {
      const r = await t.api.post(url, { unitIndexes: [0] });
      expect([r.status, r.body.message]).toEqual([400, 'Cette ligne compte 300000 appareils : c’est trop pour les ajouter au stock. Annulez la commande et recréez-la']);
    }
    expect(await prisma.soldUnit.count({ where: { tenantId: t.tenant.id } })).toBe(0);
  });

  it('an order of 600 devices per line saved before the limit can still be received', async () => {
    const order = (await create([device(2)])).body.data.order;
    await prisma.supplierOrderItem.updateMany({ where: { supplierOrderId: order.id }, data: { quantityOrdered: 600 } });
    const r = await t.api.post(`/supplier-orders/${order.id}/items/${order.items[0].id}/convert-units`, { unitIndexes: [0, 599] });
    expect([r.status, r.body.data?.converted]).toEqual([200, 2]);
  });
});
