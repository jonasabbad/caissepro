import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import { prisma } from '../src/lib/prisma.js';
import { newTenant } from './helpers.js';

/**
 * Adding the goods of a supplier order to stock: every order the app accepts (100 lines, 100 devices per line, 2,000
 * devices) can be received, all of it or nothing, once, whatever else happens at the same moment.
 */
let t: Awaited<ReturnType<typeof newTenant>>;
let supplierId: string;
beforeEach(async () => {
  t = await newTenant();
  supplierId = (await t.api.post('/suppliers', { name: 'Atlas', phone: '0522000000' })).body.data.supplier.id;
});
let serial = 35_700_000_000_000 + Math.floor(Math.random() * 1e11);
/** A valid IMEI, never given twice. */
function imei() {
  const b = String(serial++);
  let s = 0;
  for (let i = 0; i < 14; i++) {
    let d = Number(b[13 - i]);
    if (i % 2 === 0) d *= 2;
    s += d > 9 ? d - 9 : d;
  }
  return b + ((10 - (s % 10)) % 10);
}
const device = (quantityOrdered: number, body: object = {}) => ({ itemType: 'unit', productName: 'iPhone 13', brand: 'Apple', model: 'iPhone 13', quantityOrdered, unitCost: 1000, defaultSalePrice: 1500, ...body });
async function order(items: object[]) {
  const r = await t.api.post('/supplier-orders', { supplierId, items });
  expect(r.status).toBe(201);
  const o = r.body.data.order as { id: string; items: { id: string; quantityOrdered: number; itemType: string }[] };
  expect((await t.api.post(`/supplier-orders/${o.id}/submit`)).status).toBe(200);
  return o;
}
const details = () => ({ imei: imei(), serialNumber: 'F2LXK1ABCDEF', storage: '128GB', color: 'Bleu Pacifique', condition: 'grade_a', batteryHealth: 95, purchasePrice: 1000, salePrice: 1500 });
async function fill(o: { id: string; items: { id: string; quantityOrdered: number; itemType: string }[] }) {
  for (const i of o.items.filter((x) => x.itemType === 'unit')) {
    const r = await t.api.patch(`/supplier-orders/${o.id}/items/${i.id}/units`, { units: Array.from({ length: i.quantityOrdered }, details) });
    expect(r.status).toBe(200);
  }
}
const addAll = (id: string) => t.api.post(`/supplier-orders/${id}/convert-all-units`);
const addLine = (id: string, itemId: string, n: number) => t.api.post(`/supplier-orders/${id}/items/${itemId}/convert-units`, { unitIndexes: Array.from({ length: n }, (_, i) => i) });
const inStock = () => prisma.soldUnit.findMany({ where: { tenantId: t.tenant.id }, orderBy: { createdAt: 'asc' } });
const read = async (id: string) => (await t.api.get(`/supplier-orders/${id}`)).body.data.order;
const product = async (name = 'Coque') => (await t.api.post('/products', { name, costPrice: 1, retailPrice: 5, stockQuantity: 10 })).body.data.product.id as string;

describe('adding devices to stock', () => {
  it('the largest order (2,000 devices with IMEI and details) is added in one go, and a second click adds nothing', async () => {
    const o = await order(Array.from({ length: 20 }, () => device(100)));
    await fill(o);
    const r = await addAll(o.id);
    expect([r.status, r.body.data?.converted]).toEqual([200, 2000]);
    const units = await inStock();
    expect(units).toHaveLength(2000);
    for (const key of ['imei', 'ref', 'id'] as const) expect(new Set(units.map((u) => u[key])).size).toBe(2000);
    expect(new Set(units.map((u) => u.createdAt.getTime())).size).toBe(2000); // lists page by this date
    expect(units[0]).toMatchObject({ brand: 'Apple', model: 'iPhone 13', storage: '128GB', color: 'Bleu Pacifique', condition: 'grade_a', serialNumber: 'F2LXK1ABCDEF', batteryHealth: 95, supplierId, supplierOrderId: o.id, storeId: t.store.id, hasWarranty: true, soldAt: null, createdBy: t.user.id });
    expect([units[0].purchasePrice, units[0].salePrice, units[0].profit].map(Number)).toEqual([1000, 1500, 500]);
    const now = await read(o.id);
    expect(now.status).toBe('received');
    expect(now.items.map((i: any) => i.quantityReceived)).toEqual(Array(20).fill(100));
    // Each device of the order points to its own device in stock, with the same IMEI.
    const imeiOf = new Map(units.map((u) => [u.id, u.imei]));
    expect(now.items.flatMap((i: any) => i.unitDetails).every((d: any) => d.addedToInventory && imeiOf.get(d.soldUnitId) === d.imei)).toBe(true);
    expect((await addAll(o.id)).body.data).toEqual({ converted: 0 });
    expect(await prisma.soldUnit.count({ where: { tenantId: t.tenant.id } })).toBe(2000);
  });

  it('line by line, and some devices of a line only', async () => {
    const o = await order([device(100), device(100)]);
    await fill(o);
    const [a, b] = o.items;
    expect((await t.api.post(`/supplier-orders/${o.id}/items/${a.id}/convert-units`, { unitIndexes: [3, 3, 7, 500] })).body.data.converted).toBe(2);
    expect((await read(o.id)).status).toBe('partial');
    expect((await addLine(o.id, a.id, 100)).body.data.converted).toBe(98);
    expect((await addLine(o.id, b.id, 100)).body.data.converted).toBe(100);
    expect((await read(o.id)).status).toBe('received');
    expect(new Set((await inStock()).map((u) => u.imei)).size).toBe(200);
  });

  it('clicked three times at the same moment: each device is added once, without a server error', async () => {
    const o = await order([device(100), device(100)]);
    await fill(o);
    const res = await Promise.all([addAll(o.id), addAll(o.id), addLine(o.id, o.items[0].id, 100)]);
    expect(res.every((r) => r.status === 200)).toBe(true);
    expect(res.reduce((s, r) => s + r.body.data.converted, 0)).toBe(200);
    expect(await inStock()).toHaveLength(200);
  });

  it('an IMEI already in stock: nothing of the order is added', async () => {
    const o = await order([device(100), device(100), device(2)]);
    await fill(o);
    const before = await read(o.id);
    const taken = before.items.find((i: any) => i.quantityOrdered === 2).unitDetails[1].imei;
    // Entered after the order was filled in.
    expect((await t.api.post('/phone-seller/sold-units', { deviceType: 'phone', brand: 'Apple', model: 'iPhone 13', imei: taken, condition: 'new', purchasePrice: 1, salePrice: 2 })).status).toBe(201);
    const r = await addAll(o.id);
    expect([r.status, r.body.message]).toEqual([409, `L’IMEI ${taken} existe déjà en stock`]);
    expect(await inStock()).toHaveLength(1);
    const now = await read(o.id);
    expect([now.status, now.items]).toEqual(['pending', before.items]);
  });

  it('the same IMEI in two orders received at the same moment enters the stock once', async () => {
    for (let round = 0; round < 8; round++) {
      const [a, b] = [await order([device(20)]), await order([device(20)])];
      const shared = imei();
      for (const o of [a, b]) {
        const units = Array.from({ length: 20 }, details);
        units[10].imei = shared;
        expect((await t.api.patch(`/supplier-orders/${o.id}/items/${o.items[0].id}/units`, { units })).status).toBe(200);
      }
      const res = await Promise.all([addAll(a.id), addAll(b.id)]);
      expect(res.map((r) => r.status).sort()).toEqual([200, 409]);
      expect(await prisma.soldUnit.count({ where: { tenantId: t.tenant.id, imei: shared } })).toBe(1);
    }
    expect(await inStock()).toHaveLength(160);
  });

  it('the same IMEI received and typed by hand at the same moment enters the stock once', async () => {
    for (let round = 0; round < 10; round++) {
      const o = await order([device(5)]);
      const units = Array.from({ length: 5 }, details);
      await t.api.patch(`/supplier-orders/${o.id}/items/${o.items[0].id}/units`, { units });
      const byHand = () => t.api.post('/phone-seller/sold-units', { deviceType: 'phone', brand: 'Apple', model: 'iPhone 13', imei: units[2].imei, condition: 'new', purchasePrice: 1, salePrice: 2 });
      const res = await Promise.all([addAll(o.id), new Promise((z) => setTimeout(z, round * 3)).then(byHand)]);
      expect(res.map((r) => r.status).sort().at(-1)).toBe(409);
      expect(res.filter((r) => r.status < 300)).toHaveLength(1);
      expect(await prisma.soldUnit.count({ where: { tenantId: t.tenant.id, imei: units[2].imei } })).toBe(1);
    }
  });

  it('details saved while the devices are being added never bring a device in twice', async () => {
    for (let round = 0; round < 8; round++) {
      const o = await order([device(30)]);
      await fill(o);
      const save = () => t.api.patch(`/supplier-orders/${o.id}/items/${o.items[0].id}/units`, { units: Array.from({ length: 30 }, details) });
      const res = await Promise.all([addAll(o.id), new Promise((z) => setTimeout(z, round * 4)).then(save)]);
      expect(res.map((r) => r.status)).toEqual([200, 200]);
      await addAll(o.id);
      expect(await prisma.soldUnit.count({ where: { supplierOrderId: o.id } })).toBe(30);
    }
  });

  it('an order cancelled or edited while its devices are being added ends in one state or the other', async () => {
    for (let round = 0; round < 8; round++) {
      const o = (await t.api.post('/supplier-orders', { supplierId, items: [device(20)] })).body.data.order;
      const other = round % 2 ? () => t.api.post(`/supplier-orders/${o.id}/cancel`) : () => t.api.put(`/supplier-orders/${o.id}`, { items: [device(3)] });
      const res = await Promise.all([addAll(o.id), other()]);
      expect(res.every((r) => [200, 400, 404, 409].includes(r.status))).toBe(true);
      const now = await read(o.id);
      const devices = await prisma.soldUnit.count({ where: { supplierOrderId: o.id } });
      const marked = now.items.flatMap((i: any) => i.unitDetails ?? []).filter((d: any) => d.addedToInventory).length;
      expect(marked).toBe(devices);
      if (now.status === 'cancelled') expect(devices).toBe(0);
    }
  });

  it('the models of the devices are remembered for their IMEI prefix, counted once per device', async () => {
    const o = await order([device(30)]);
    const units = Array.from({ length: 30 }, details);
    await t.api.patch(`/supplier-orders/${o.id}/items/${o.items[0].id}/units`, { units });
    await addAll(o.id);
    const rows = await prisma.tacModel.findMany({ where: { tenantId: t.tenant.id } });
    expect(rows.reduce((s, r) => s + r.seenCount, 0)).toBe(30);
    expect(rows.every((r) => r.brand === 'Apple' && r.model === 'iPhone 13' && r.source === 'own')).toBe(true);
  });
});

describe('texts typed for the devices of a line', () => {
  const TOO_LONG = 'Trop de texte pour les appareils de cette ligne : raccourcissez les notes';
  it('more than the order can hold: refused clearly when saved, not later', async () => {
    const o = await order([device(100)]);
    const save = (notes: string) => t.api.patch(`/supplier-orders/${o.id}/items/${o.items[0].id}/units`, { units: Array.from({ length: 100 }, () => ({ ...details(), notes })) });
    const r = await save('ملاحظة '.repeat(140));
    expect([r.status, r.body.message]).toEqual([400, TOO_LONG]);
    // What is accepted can be added to stock, notes included.
    let n = 1000;
    while ((await save('é'.repeat(n))).status !== 200) n -= 50;
    expect(n).toBeGreaterThan(100);
    expect((await addAll(o.id)).body.data?.converted).toBe(100);
    expect((await inStock()).every((u) => u.notes === 'é'.repeat(n))).toBe(true);
  });
});

describe('orders made before the limits', () => {
  it('a line of 300 devices with their details is added to stock', async () => {
    const o = await order([device(1)]);
    const units = Array.from({ length: 300 }, details);
    await prisma.supplierOrderItem.update({ where: { id: o.items[0].id }, data: { quantityOrdered: 300, unitDetails: JSON.stringify(units) } });
    expect((await addLine(o.id, o.items[0].id, 120)).body.data?.converted).toBe(120);
    expect((await addAll(o.id)).body.data?.converted).toBe(180);
    const stock = await inStock();
    expect(new Set(stock.map((u) => u.imei))).toEqual(new Set(units.map((u) => u.imei)));
    expect(stock.every((u) => u.color === 'Bleu Pacifique' && Number(u.salePrice) === 1500)).toBe(true);
    const now = await read(o.id);
    expect(now.status).toBe('received');
    expect(now.items[0].unitDetails.every((d: any) => d.imei && d.soldUnitId)).toBe(true);
    expect((await addAll(o.id)).body.data.converted).toBe(0);
  });

  it('an order of 2,500 devices: refused in one go, added line by line', async () => {
    const o = await order(Array.from({ length: 5 }, () => device(1)));
    await prisma.supplierOrderItem.updateMany({ where: { supplierOrderId: o.id }, data: { quantityOrdered: 500 } });
    const r = await addAll(o.id);
    expect([r.status, r.body.message]).toEqual([400, 'Maximum 2000 appareils à la fois : ajoutez-les au stock ligne par ligne']);
    expect(await inStock()).toHaveLength(0);
    for (const i of o.items) expect((await addLine(o.id, i.id, 500)).body.data?.converted).toBe(500);
    expect((await read(o.id)).status).toBe('received');
  });
});

describe('receiving products', () => {
  it('the largest order (100 lines of 10,000 pieces) is received in one go', async () => {
    const ids = [];
    for (let i = 0; i < 99; i++) ids.push(await product(`P${i}`));
    // The first product is on two lines: both are added, the last cost stays.
    const o = await order([...ids, ids[0]].map((productId, i) => ({ productId, productName: 'P', quantityOrdered: 10_000, unitCost: 2 + i, defaultSalePrice: 200 })));
    const r = await t.api.post(`/supplier-orders/${o.id}/receive`, { items: o.items.map((i) => ({ itemId: i.id, quantityReceived: 10_000 })) });
    expect([r.status, r.body.data?.order.status]).toEqual([200, 'received']);
    const after = new Map((await prisma.product.findMany({ where: { id: { in: ids } } })).map((p) => [p.id, p]));
    expect(ids.map((id) => after.get(id)!.stockQuantity)).toEqual([20_010, ...Array(98).fill(10_010)]);
    expect(Number(after.get(ids[1])!.retailPrice)).toBe(200);
    const moves = await prisma.inventoryMovement.findMany({ where: { productId: ids[0], type: 'purchase' }, orderBy: { newQuantity: 'asc' } });
    expect(moves.map((m) => [m.previousQuantity, m.quantity, m.newQuantity])).toEqual([[10, 10_000, 10_010], [10_010, 10_000, 20_010]]);
  });

  it('received twice at the same moment, or while the product is being sold: the stock stays exact, no server error', async () => {
    const p = await product();
    let sold = 0;
    for (let round = 0; round < 8; round++) {
      const o = await order([{ productId: p, productName: 'Coque', quantityOrdered: 7, unitCost: 2 }]);
      const receive = () => t.api.post(`/supplier-orders/${o.id}/receive`, { items: [{ itemId: o.items[0].id, quantityReceived: 7 }] });
      const sell = () => t.api.post('/checkout', { items: [{ productId: p, quantity: 1, unitPrice: 5 }], payments: [{ method: 'card', amount: 5 }] });
      const [a, b, s] = await Promise.all([receive(), receive(), sell()]);
      expect([a.status, b.status].sort()).toEqual([200, 400]);
      if (s.status === 200) sold++;
      expect((await read(o.id)).status).toBe('received');
    }
    expect((await prisma.product.findUniqueOrThrow({ where: { id: p } })).stockQuantity).toBe(10 + 8 * 7 - sold);
  });

  it('one line that cannot be received: nothing of the request is', async () => {
    const [p, q] = [await product('A'), await product('B')];
    const o = await order([{ productId: p, productName: 'A', quantityOrdered: 5, unitCost: 2 }, { productId: q, productName: 'B', quantityOrdered: 5, unitCost: 2 }]);
    await prisma.product.delete({ where: { id: q } });
    const line = (id: string) => ({ itemId: o.items.find((i: any) => i.productId === id)!.id, quantityReceived: 5 });
    expect((await t.api.post(`/supplier-orders/${o.id}/receive`, { items: [line(p), line(q)] })).status).toBe(404);
    expect((await prisma.product.findUniqueOrThrow({ where: { id: p } })).stockQuantity).toBe(10);
    expect((await read(o.id)).items.every((i: any) => i.quantityReceived === 0)).toBe(true);
    expect((await t.api.post(`/supplier-orders/${o.id}/receive`, { items: [line(p), { itemId: randomUUID(), quantityReceived: 1 }] })).status).toBe(404);
    expect((await t.api.post(`/supplier-orders/${o.id}/receive`, { items: [line(p), line(p)] })).status).toBe(400);
    expect((await prisma.product.findUniqueOrThrow({ where: { id: p } })).stockQuantity).toBe(10);
  });
});

describe('saving the details of devices', () => {
  it('a shorter list never forgets a device already in stock (it would be added twice)', async () => {
    const o = await order([device(5)]);
    await fill(o);
    const url = `/supplier-orders/${o.id}/items/${o.items[0].id}`;
    expect((await t.api.post(`${url}/convert-units`, { unitIndexes: [4] })).body.data.converted).toBe(1);
    expect((await t.api.patch(`${url}/units`, { units: [details()] })).status).toBe(200);
    expect((await addAll(o.id)).body.data.converted).toBe(4);
    expect(await inStock()).toHaveLength(5);
  });
});

describe('work asked from the database', () => {
  // A transaction has 5 seconds. Its time depends on how fast the database answers, so on the number of questions.
  const statements = async (f: () => Promise<unknown>) => {
    const read = async () => Number((await prisma.$queryRaw<{ Value: string }[]>`SHOW GLOBAL STATUS LIKE 'Questions'`)[0].Value);
    const before = await read();
    await f();
    return (await read()) - before - 1;
  };
  it('does not grow with the lines: 100 lines of 20 devices, 100 lines of products', async () => {
    const devices = await order(Array.from({ length: 100 }, () => device(20)));
    await fill(devices);
    expect(await statements(async () => expect((await addAll(devices.id)).body.data?.converted).toBe(2000))).toBeLessThan(70);
    const now = await read(devices.id);
    expect(now.items.every((i: any) => i.quantityReceived === 20 && i.unitDetails.every((d: any) => d.soldUnitId))).toBe(true);

    const ids = [];
    for (let i = 0; i < 100; i++) ids.push(await product(`P${i}`));
    const goods = await order(ids.map((productId, i) => ({ productId, productName: 'P', quantityOrdered: 100 + i, unitCost: 2 + i, ...(i % 2 ? { defaultSalePrice: 300 + i } : {}) })));
    const lines = goods.items.map((i) => ({ itemId: i.id, quantityReceived: i.quantityOrdered }));
    expect(await statements(async () => expect((await t.api.post(`/supplier-orders/${goods.id}/receive`, { items: lines })).status).toBe(200))).toBeLessThan(50);
    const after = new Map((await prisma.product.findMany({ where: { id: { in: ids } } })).map((p) => [p.id, p]));
    expect(ids.map((id) => [after.get(id)!.stockQuantity, Number(after.get(id)!.costPrice), Number(after.get(id)!.retailPrice), after.get(id)!.status])).toEqual(
      ids.map((_, i) => [110 + i, 2 + i, i % 2 ? 300 + i : 5, 'available']),
    );
  });
});

describe('repeated clicks', () => {
  it('wait their turn without holding the database connections the other shops need', async () => {
    const o = await order([device(100), device(100), device(100)]);
    await fill(o);
    let waiting = 0;
    let on = true;
    const watch = (async () => {
      while (on) {
        const [{ n }] = await prisma.$queryRaw<{ n: bigint }[]>`SELECT COUNT(*) n FROM information_schema.PROCESSLIST WHERE ID <> CONNECTION_ID() AND INFO LIKE '%SupplierOrder%FOR UPDATE%'`;
        waiting = Math.max(waiting, Number(n));
      }
    })();
    const res = await Promise.all(Array.from({ length: 12 }, () => addAll(o.id)));
    on = false;
    await watch;
    expect(res.map((r) => r.status)).toEqual(Array(12).fill(200));
    expect(res.reduce((n, r) => n + r.body.data.converted, 0)).toBe(300);
    expect(waiting).toBeLessThanOrEqual(1);
    // A refused change lets the next one through.
    expect((await t.api.post(`/supplier-orders/${o.id}/cancel`)).status).toBe(400);
    expect((await addAll(o.id)).status).toBe(200);
  });
});
