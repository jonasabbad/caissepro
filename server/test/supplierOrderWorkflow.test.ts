import { describe, expect, it } from 'vitest';
import { prisma } from '../src/lib/prisma.js';
import { newTenant } from './helpers.js';

/** Valid 15-digit IMEIs (Luhn), unique per call. */
let imeiSeq = 35_100_000_000_000;
function nextImei() {
  const body = String(imeiSeq++).padStart(14, '0');
  let sum = 0;
  for (let i = 0; i < 14; i++) {
    let d = Number(body[13 - i]);
    if (i % 2 === 0) d *= 2;
    sum += d > 9 ? d - 9 : d;
  }
  return body + ((10 - (sum % 10)) % 10);
}

async function setup(roles?: string[]) {
  const t = await newTenant(roles ? { roles } : {});
  const supplier = (await t.api.post('/suppliers', { name: 'Grossiste', phone: '0522000001' })).body.data.supplier;
  const getOrder = async (id: string) => (await t.api.get(`/supplier-orders/${id}`)).body.data.order;
  return { ...t, supplier, getOrder };
}

describe('supplier order: products by barcode, cost, selling price and quantity', () => {
  it('a product found or created by its barcode is ordered with its cost, selling price and quantity; receiving applies all three', async () => {
    const { api, supplier, getOrder } = await setup();
    const made = (await api.post('/products', { name: 'Câble USB-C', barcode: '6111234567890', costPrice: 0, retailPrice: 0, stockQuantity: 0 })).body.data.product;
    const found = (await api.get('/products/barcode/6111234567890')).body.data.product;
    expect(found.id).toBe(made.id);

    const order = (
      await api.post('/supplier-orders', {
        supplierId: supplier.id,
        items: [{ itemType: 'product', productId: made.id, productName: made.name, quantityOrdered: 3, unitCost: 12.5, defaultSalePrice: 30 }],
      })
    ).body.data.order;
    expect([order.totalAmount, order.items[0].unitCost, order.items[0].defaultSalePrice, order.items[0].quantityOrdered]).toEqual(['37.50', '12.50', '30.00', 3]);

    await api.post(`/supplier-orders/${order.id}/submit`);
    expect((await api.post(`/supplier-orders/${order.id}/receive`, { items: [{ itemId: order.items[0].id, quantityReceived: 3 }] })).status).toBe(200);
    const p = await prisma.product.findUniqueOrThrow({ where: { id: made.id } });
    expect([p.stockQuantity, Number(p.costPrice), Number(p.retailPrice)]).toEqual([3, 12.5, 30]);
    expect((await getOrder(order.id)).status).toBe('received');
  });

  it('a line without a selling price leaves the product’s selling price as it was', async () => {
    const { api, supplier } = await setup();
    const made = (await api.post('/products', { name: 'Coque', costPrice: 5, retailPrice: 20 })).body.data.product;
    const order = (await api.post('/supplier-orders', { supplierId: supplier.id, items: [{ productId: made.id, productName: made.name, quantityOrdered: 2, unitCost: 6 }] })).body.data.order;
    await api.post(`/supplier-orders/${order.id}/submit`);
    await api.post(`/supplier-orders/${order.id}/receive`, { items: [{ itemId: order.items[0].id, quantityReceived: 2 }] });
    const p = await prisma.product.findUniqueOrThrow({ where: { id: made.id } });
    expect([p.stockQuantity, Number(p.costPrice), Number(p.retailPrice)]).toEqual([2, 6, 20]);
  });
});

describe('supplier order: phones registered one by one', () => {
  it('5 phones of one model + 2 of another: each gets its own IMEI, details and prices, and becomes its own device in stock', async () => {
    const { api, supplier, getOrder } = await setup();
    const order = (
      await api.post('/supplier-orders', {
        supplierId: supplier.id,
        items: [
          { itemType: 'unit', productName: 'Apple iPhone 15', quantityOrdered: 5, unitCost: 7000, defaultSalePrice: 8500, deviceType: 'phone', brand: 'Apple', model: 'iPhone 15', storage: '128 GB', color: 'Noir', condition: 'new' },
          { itemType: 'unit', productName: 'Samsung Galaxy A55', quantityOrdered: 2, unitCost: 3000, defaultSalePrice: 3800, deviceType: 'phone', brand: 'Samsung', model: 'Galaxy A55' },
        ],
      })
    ).body.data.order;
    expect(order.totalAmount).toBe('41000.00');
    const iphone = order.items.find((i: any) => i.brand === 'Apple');
    const galaxy = order.items.find((i: any) => i.brand === 'Samsung');
    // The 5 iPhones are ready to fill in, each starting with the line's storage, colour and condition.
    const prepared = iphone.unitDetails;
    expect(prepared).toHaveLength(5);
    expect(prepared[4]).toEqual({ storage: '128 GB', color: 'Noir', condition: 'new' });

    const imeis = Array.from({ length: 5 }, nextImei);
    const units = imeis.map((imei, k) => ({ imei, storage: '128 GB', color: k === 0 ? 'Bleu' : 'Noir', condition: k === 1 ? 'grade_a' : 'new', batteryHealth: '', ...(k === 2 ? { purchasePrice: 6800, salePrice: 8200 } : {}) }));
    expect((await api.patch(`/supplier-orders/${order.id}/items/${iphone.id}/units`, { units })).status).toBe(200);

    // The same IMEI twice in the order, or one already in stock, is refused.
    const dup = await api.patch(`/supplier-orders/${order.id}/items/${galaxy.id}/units`, { units: [{ imei: imeis[0] }, { imei: nextImei() }] });
    expect(dup.status).toBe(409);
    const twice = nextImei();
    expect((await api.patch(`/supplier-orders/${order.id}/items/${galaxy.id}/units`, { units: [{ imei: twice }, { imei: twice }] })).status).toBe(409);
    const galaxyImeis = [nextImei(), nextImei()];
    expect((await api.patch(`/supplier-orders/${order.id}/items/${galaxy.id}/units`, { units: galaxyImeis.map((imei) => ({ imei, color: 'Gris' })) })).status).toBe(200);

    await api.post(`/supplier-orders/${order.id}/submit`);
    expect((await api.post(`/supplier-orders/${order.id}/convert-all-units`)).body.data.converted).toBe(7);

    const inStock = await prisma.soldUnit.findMany({ where: { supplierOrderId: order.id }, orderBy: { imei: 'asc' } });
    expect(inStock).toHaveLength(7);
    expect(new Set(inStock.map((u) => u.imei)).size).toBe(7);
    const byImei = new Map(inStock.map((u) => [u.imei, u]));
    const first = byImei.get(imeis[0])!;
    expect([first.model, first.storage, first.color, first.condition, Number(first.purchasePrice), Number(first.salePrice)]).toEqual(['iPhone 15', '128 GB', 'Bleu', 'new', 7000, 8500]);
    expect(byImei.get(imeis[1])!.condition).toBe('grade_a');
    const third = byImei.get(imeis[2])!;
    expect([Number(third.purchasePrice), Number(third.salePrice)]).toEqual([6800, 8200]);
    const g = byImei.get(galaxyImeis[0])!;
    expect([g.brand, g.color, Number(g.purchasePrice), Number(g.salePrice)]).toEqual(['Samsung', 'Gris', 3000, 3800]);
    expect((await getOrder(order.id)).status).toBe('received');

    // Devices already in stock keep their details: they are edited from their own page.
    await api.patch(`/supplier-orders/${order.id}/items/${iphone.id}/units`, { units: units.map((u) => ({ ...u, imei: nextImei(), color: 'Rouge' })) });
    expect((await getOrder(order.id)).items.find((i: any) => i.id === iphone.id).unitDetails[0]).toMatchObject({ imei: imeis[0], color: 'Bleu', addedToInventory: true });

    // A new order cannot reuse an IMEI already in stock.
    const again = (await api.post('/supplier-orders', { supplierId: supplier.id, items: [{ itemType: 'unit', productName: 'Apple iPhone 15', quantityOrdered: 1, unitCost: 7000, brand: 'Apple', model: 'iPhone 15' }] })).body.data.order;
    expect((await api.patch(`/supplier-orders/${again.id}/items/${again.items[0].id}/units`, { units: [{ imei: imeis[3] }] })).status).toBe(409);
  });
});

describe('supplier order: delete', () => {
  const lines = (productId: string) => [{ productId, productName: 'Chargeur', quantityOrdered: 4, unitCost: 25 }];

  it('an order nothing has happened to is deleted with its lines; stock, cash and balances are untouched', async () => {
    const { api, supplier, store } = await setup();
    const made = (await api.post('/products', { name: 'Chargeur', costPrice: 20, retailPrice: 50, stockQuantity: 2 })).body.data.product;
    const draft = (await api.post('/supplier-orders', { supplierId: supplier.id, items: lines(made.id) })).body.data.order;
    const pending = (await api.post('/supplier-orders', { supplierId: supplier.id, items: lines(made.id) })).body.data.order;
    await api.post(`/supplier-orders/${pending.id}/submit`);
    expect([draft.deleteBlockedBy, (await api.get(`/supplier-orders/${pending.id}`)).body.data.order.deleteBlockedBy]).toEqual([null, null]);

    expect((await api.delete(`/supplier-orders/${draft.id}`)).status).toBe(200);
    expect((await api.delete(`/supplier-orders/${pending.id}`)).status).toBe(200);
    expect((await api.get(`/supplier-orders/${draft.id}`)).status).toBe(404);
    expect(await prisma.supplierOrderItem.count({ where: { supplierOrderId: { in: [draft.id, pending.id] } } })).toBe(0);
    const p = await prisma.product.findUniqueOrThrow({ where: { id: made.id } });
    expect(p.stockQuantity).toBe(2);
    expect(Number((await api.get(`/stores/${store.id}/caisse/balance`)).body.data.balance)).toBe(0);
    expect(Number((await api.get(`/suppliers/${supplier.id}`)).body.data.supplier.currentBalance)).toBe(0);
  });

  it('refused once received, paid or invoiced; the order and everything linked stay exactly as they were', async () => {
    const { api, supplier, getOrder } = await setup();
    const made = (await api.post('/products', { name: 'Chargeur', costPrice: 20, retailPrice: 50 })).body.data.product;

    const received = (await api.post('/supplier-orders', { supplierId: supplier.id, items: lines(made.id) })).body.data.order;
    await api.post(`/supplier-orders/${received.id}/submit`);
    await api.post(`/supplier-orders/${received.id}/receive`, { items: [{ itemId: received.items[0].id, quantityReceived: 1 }] });
    expect((await getOrder(received.id)).deleteBlockedBy).toBe('received');
    expect((await api.delete(`/supplier-orders/${received.id}`)).status).toBe(400);
    expect((await prisma.product.findUniqueOrThrow({ where: { id: made.id } })).stockQuantity).toBe(1);

    const paid = (await api.post('/supplier-orders', { supplierId: supplier.id, items: lines(made.id) })).body.data.order;
    await api.post(`/supplier-orders/${paid.id}/submit`);
    await api.post(`/supplier-orders/${paid.id}/payment`, { amount: 10 });
    expect((await getOrder(paid.id)).deleteBlockedBy).toBe('paid');
    expect((await api.delete(`/supplier-orders/${paid.id}`)).status).toBe(400);

    const invoiced = (await api.post('/supplier-orders', { supplierId: supplier.id, items: lines(made.id) })).body.data.order;
    await api.post(`/supplier-orders/${invoiced.id}/submit`);
    const inv = (await api.post(`/supplier-invoices/from-order/${invoiced.id}`)).body.data.invoice;
    expect((await getOrder(invoiced.id)).deleteBlockedBy).toBe('invoiced');
    expect((await api.delete(`/supplier-orders/${invoiced.id}`)).status).toBe(400);
    // Even once its invoice is cancelled, the invoice keeps pointing to the order: it stays.
    await api.post(`/supplier-invoices/${inv.id}/cancel`);
    expect((await api.delete(`/supplier-orders/${invoiced.id}`)).status).toBe(400);

    // A device already added to stock from the order keeps it too.
    const phones = (await api.post('/supplier-orders', { supplierId: supplier.id, items: [{ itemType: 'unit', productName: 'Apple iPhone 13', quantityOrdered: 2, unitCost: 4000, brand: 'Apple', model: 'iPhone 13' }] })).body.data.order;
    await api.patch(`/supplier-orders/${phones.id}/items/${phones.items[0].id}/units`, { units: [{ imei: nextImei() }, {}] });
    await api.post(`/supplier-orders/${phones.id}/items/${phones.items[0].id}/convert-units`, { unitIndexes: [0] });
    expect((await api.delete(`/supplier-orders/${phones.id}`)).status).toBe(400);

    for (const o of [received, paid, invoiced, phones]) expect((await api.get(`/supplier-orders/${o.id}`)).status).toBe(200);
  });

  it('only a manager can delete', async () => {
    const { api, supplier } = await setup(['cashier']);
    const made = (await api.post('/products', { name: 'Chargeur', costPrice: 20, retailPrice: 50 })).body.data.product;
    const order = (await api.post('/supplier-orders', { supplierId: supplier.id, items: lines(made.id) })).body.data.order;
    expect((await api.delete(`/supplier-orders/${order.id}`)).status).toBe(403);
  });
});
