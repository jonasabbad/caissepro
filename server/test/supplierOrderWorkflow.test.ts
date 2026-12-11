import { describe, expect, it } from 'vitest';
import { prisma } from '../src/lib/prisma.js';
import { localDay, newTenant } from './helpers.js';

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
  const lines = (productId: string, qty = 4) => [{ productId, productName: 'Chargeur', quantityOrdered: qty, unitCost: 25 }];
  const drawer = async (api: any, storeId: string) => Number((await api.get(`/stores/${storeId}/caisse/balance`)).body.data.balance);
  const stockOf = async (id: string) => (await prisma.product.findUniqueOrThrow({ where: { id } })).stockQuantity;

  it('a draft order is deleted with its lines and disappears from the list; nothing else changes', async () => {
    const { api, supplier, store } = await setup();
    const made = (await api.post('/products', { name: 'Chargeur', costPrice: 20, retailPrice: 50, stockQuantity: 2 })).body.data.product;
    const draft = (await api.post('/supplier-orders', { supplierId: supplier.id, items: lines(made.id) })).body.data.order;
    const other = (await api.post('/supplier-orders', { supplierId: supplier.id, items: lines(made.id) })).body.data.order;
    expect(draft.deleteBlockedBy).toBeNull();
    expect((await api.delete(`/supplier-orders/${draft.id}`)).status).toBe(200);
    expect((await api.get(`/supplier-orders/${draft.id}`)).status).toBe(404);
    const listed = (await api.get('/supplier-orders')).body.data.orders.map((o: any) => o.id);
    expect(listed).toEqual([other.id]); // the other order is untouched
    expect(await prisma.supplierOrderItem.count({ where: { supplierOrderId: draft.id } })).toBe(0);
    expect([await stockOf(made.id), await drawer(api, store.id)]).toEqual([2, 0]);
  });

  it('a received and paid order: its stock leaves again, its cash goes back to the drawer, purchases and balances drop', async () => {
    const { api, supplier, store } = await setup();
    const made = (await api.post('/products', { name: 'Chargeur', costPrice: 20, retailPrice: 50, stockQuantity: 2 })).body.data.product;
    const order = (await api.post('/supplier-orders', { supplierId: supplier.id, items: lines(made.id) })).body.data.order;
    await api.post(`/supplier-orders/${order.id}/submit`);
    await api.post(`/supplier-orders/${order.id}/receive`, { items: [{ itemId: order.items[0].id, quantityReceived: 4 }], paymentAmount: 60 });
    expect([await stockOf(made.id), await drawer(api, store.id)]).toEqual([6, -60]);
    expect((await api.get(`/supplier-orders/${order.id}`)).body.data.order.deleteBlockedBy).toBeNull();
    const day = localDay();
    expect((await api.get(`/reports/profit-loss?dateFrom=${day}&dateTo=${day}`)).body.data.summary.purchases).toBe(100);

    expect((await api.delete(`/supplier-orders/${order.id}`)).status).toBe(200);
    expect([await stockOf(made.id), await drawer(api, store.id)]).toEqual([2, 0]);
    const moves = await prisma.inventoryMovement.findMany({ where: { productId: made.id, reference: order.orderNumber }, orderBy: { createdAt: 'asc' } });
    expect(moves.map((m) => [m.type, m.quantity])).toEqual([['purchase', 4], ['adjustment', -4]]);
    expect((await api.get(`/suppliers/${supplier.id}`)).body.data.supplier.currentBalance).toBe(0);
    expect((await api.get(`/reports/profit-loss?dateFrom=${day}&dateTo=${day}`)).body.data.summary.purchases).toBe(0);
    expect((await api.get('/supplier-orders')).body.data.orders).toHaveLength(0);
  });

  it('a received order whose products were deleted since: the missing products do not stop the deletion', async () => {
    const { api, supplier } = await setup();
    const a = (await api.post('/products', { name: 'Câble', costPrice: 5, retailPrice: 20 })).body.data.product;
    const b = (await api.post('/products', { name: 'Coque', costPrice: 5, retailPrice: 20 })).body.data.product;
    const order = (
      await api.post('/supplier-orders', {
        supplierId: supplier.id,
        items: [
          { productId: a.id, productName: 'Câble', quantityOrdered: 3, unitCost: 5 },
          { productId: b.id, productName: 'Coque', quantityOrdered: 2, unitCost: 5 },
        ],
      })
    ).body.data.order;
    await api.post(`/supplier-orders/${order.id}/submit`);
    await api.post('/supplier-orders/receive-all', { orderIds: [order.id] });
    expect((await api.delete(`/products/${a.id}`)).body.data).toEqual({ deleted: true }); // never sold: really deleted
    expect((await api.delete(`/supplier-orders/${order.id}`)).status).toBe(200);
    expect((await api.get(`/supplier-orders/${order.id}`)).status).toBe(404);
    expect(await stockOf(b.id)).toBe(0); // the product still there gives its 2 back
  });

  it('devices still in stock go with the order (also when some were deleted already); a sold one blocks it', async () => {
    const { api, supplier } = await setup();
    const order = (await api.post('/supplier-orders', { supplierId: supplier.id, items: [{ itemType: 'unit', productName: 'Apple iPhone 13', quantityOrdered: 3, unitCost: 4000, brand: 'Apple', model: 'iPhone 13' }] })).body.data.order;
    await api.patch(`/supplier-orders/${order.id}/items/${order.items[0].id}/units`, { units: [{ imei: nextImei() }, { imei: nextImei() }, { imei: nextImei() }] });
    await api.post(`/supplier-orders/${order.id}/convert-all-units`);
    const units = await prisma.soldUnit.findMany({ where: { supplierOrderId: order.id } });
    expect(units).toHaveLength(3);
    expect((await api.delete(`/phone-seller/sold-units/${units[0].id}`)).status).toBe(200); // deleted by hand first

    // Sold: the order stays (its sale is history).
    const sold = (await api.post('/checkout', { items: [{ soldUnitId: units[1].id, quantity: 1, unitPrice: 5000 }], payments: [{ method: 'cash', amount: 5000 }] })).body.data.transaction;
    expect((await api.get(`/supplier-orders/${order.id}`)).body.data.order.deleteBlockedBy).toBe('sold');
    expect((await api.delete(`/supplier-orders/${order.id}`)).status).toBe(400);
    expect(await prisma.soldUnit.count({ where: { supplierOrderId: order.id } })).toBe(2);

    // Once that sale is cancelled and the phone deleted, the order can go, with its last phone.
    await api.post(`/transactions/${sold.id}/cancel`, { reason: 'erreur' });
    const second = (await api.post('/supplier-orders', { supplierId: supplier.id, items: [{ itemType: 'unit', productName: 'Apple iPhone 14', quantityOrdered: 1, unitCost: 5000, brand: 'Apple', model: 'iPhone 14' }] })).body.data.order;
    await api.post(`/supplier-orders/${second.id}/convert-all-units`);
    expect((await api.delete(`/supplier-orders/${second.id}`)).status).toBe(200);
    expect(await prisma.soldUnit.count({ where: { supplierOrderId: second.id } })).toBe(0);
  });

  it('refused while part of the received stock was sold, or while it has a confirmed invoice; a cancelled invoice stays in the history', async () => {
    const { api, supplier } = await setup();
    const made = (await api.post('/products', { name: 'Chargeur', costPrice: 20, retailPrice: 50 })).body.data.product;
    const order = (await api.post('/supplier-orders', { supplierId: supplier.id, items: lines(made.id) })).body.data.order;
    await api.post(`/supplier-orders/${order.id}/submit`);
    await api.post(`/supplier-orders/${order.id}/receive`, { items: [{ itemId: order.items[0].id, quantityReceived: 4 }] });
    await api.post('/checkout', { items: [{ productId: made.id, quantity: 3, unitPrice: 50 }], payments: [{ method: 'cash', amount: 150 }] });
    const refused = await api.delete(`/supplier-orders/${order.id}`);
    expect(refused.status).toBe(400);
    expect(refused.body.error?.message ?? refused.body.message).toContain('une partie a été vendue');
    expect(await stockOf(made.id)).toBe(1); // nothing was changed

    const invoiced = (await api.post('/supplier-orders', { supplierId: supplier.id, items: lines(made.id, 1) })).body.data.order;
    await api.post(`/supplier-orders/${invoiced.id}/submit`);
    const inv = (await api.post(`/supplier-invoices/from-order/${invoiced.id}`)).body.data.invoice;
    await api.post(`/supplier-invoices/${inv.id}/confirm`);
    expect((await api.get(`/supplier-orders/${invoiced.id}`)).body.data.order.deleteBlockedBy).toBe('invoiced');
    expect((await api.delete(`/supplier-orders/${invoiced.id}`)).status).toBe(400);
    expect((await api.post(`/supplier-invoices/${inv.id}/cancel`)).status).toBe(200);
    expect((await api.delete(`/supplier-orders/${invoiced.id}`)).status).toBe(200);
    const kept = await prisma.supplierInvoice.findUniqueOrThrow({ where: { id: inv.id } });
    expect([kept.status, kept.supplierOrderId]).toEqual(['cancelled', null]);

    // A draft invoice goes with its order.
    const drafted = (await api.post('/supplier-orders', { supplierId: supplier.id, items: lines(made.id, 1) })).body.data.order;
    await api.post(`/supplier-orders/${drafted.id}/submit`);
    const draftInv = (await api.post(`/supplier-invoices/from-order/${drafted.id}`)).body.data.invoice;
    expect((await api.delete(`/supplier-orders/${drafted.id}`)).status).toBe(200);
    expect(await prisma.supplierInvoice.count({ where: { id: draftInv.id } })).toBe(0);
  });

  it('only a manager can delete', async () => {
    // Supplier orders are no longer given to a cashier by default (security batch 2): this one was allowed them.
    const t = await newTenant({ roles: ['cashier'] });
    const allowed = { products: { view: true, create: true, edit: true }, supplierOrders: { view: true, create: true, edit: true, delete: true } };
    await prisma.user.update({ where: { id: t.user.id }, data: { permissions: JSON.stringify(allowed) } });
    const api = t.api;
    const supplier = (await api.post('/suppliers', { name: 'Grossiste', phone: '0522000000' })).body.data.supplier;
    const made = (await api.post('/products', { name: 'Chargeur', costPrice: 20, retailPrice: 50 })).body.data.product;
    const order = (await api.post('/supplier-orders', { supplierId: supplier.id, items: lines(made.id) })).body.data.order;
    expect((await api.delete(`/supplier-orders/${order.id}`)).status).toBe(403);
  });
});
