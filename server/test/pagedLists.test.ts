import { describe, expect, it } from 'vitest';
import { newTenant } from './helpers.js';
import { prisma } from '../src/lib/prisma.js';

const day = (d = new Date()) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

describe('paged lists (one page from the server, totals over every row)', () => {
  it('stock movements: product movements and device arrivals / sales merged newest first, paged, with totals', async () => {
    const { api } = await newTenant();
    const coque = (await api.post('/products', { name: 'Coque', costPrice: 10, retailPrice: 50, stockQuantity: 10 })).body.data.product;
    const cable = (await api.post('/products', { name: 'Câble', costPrice: 5, retailPrice: 20, stockQuantity: 4 })).body.data.product;
    await api.post(`/products/${coque.id}/adjust-stock`, { quantity: 5, type: 'purchase', reason: 'Arrivage' });
    await api.post(`/products/${cable.id}/adjust-stock`, { quantity: -1, type: 'damage' });
    const phone = (await api.post('/phone-seller/sold-units', { brand: 'Apple', model: 'iPhone 12', storage: '128 GB', color: 'Noir', purchasePrice: 3000, salePrice: 3800 })).body.data.unit;
    await api.post('/phone-seller/sold-units', { brand: 'Samsung', model: 'A52', purchasePrice: 1500, salePrice: 1900 });
    await api.post('/checkout', { items: [{ soldUnitId: phone.id, quantity: 1, unitPrice: 3800 }, { productId: coque.id, quantity: 2, unitPrice: 50 }], payments: [{ method: 'cash', amount: 3900 }] });

    const feed = async (q = '') => (await api.get(`/inventory-movements/feed?withUnits=1${q}`)).body.data;
    const all = await feed('&limit=200');
    const stock = await prisma.inventoryMovement.findMany({ where: { productId: { in: [coque.id, cable.id] } } });
    // Every product movement, plus 2 arrivals and 1 device sale; newest first.
    expect(all.meta.total).toBe(stock.length + 3);
    expect(all.movements.map((m: any) => m.createdAt)).toEqual([...all.movements.map((m: any) => m.createdAt)].sort().reverse());
    expect(all.movements.filter((m: any) => m.type === 'unit_entry')).toHaveLength(2);
    expect(all.movements.find((m: any) => m.type === 'unit_sale')).toMatchObject({ productName: 'Apple iPhone 12', quantity: -1, reason: '128 GB - Noir', reference: 'Transaction' });
    expect(all.movements.find((m: any) => m.type === 'supplier_order')).toMatchObject({ productName: 'Coque', quantity: 5 });
    const plus = stock.filter((m) => m.quantity > 0).reduce((s, m) => s + m.quantity, 0) + 2;
    const minus = -stock.filter((m) => m.quantity < 0).reduce((s, m) => s + m.quantity, 0) + 1;
    expect(all.totals).toEqual({ entries: plus, exits: minus, net: plus - minus });

    // Pages follow the full list without overlap; the totals stay those of every row.
    const p1 = await feed('&limit=3&page=1');
    const p2 = await feed('&limit=3&page=2');
    expect([...p1.movements, ...p2.movements].map((m: any) => m.id)).toEqual(all.movements.slice(0, 6).map((m: any) => m.id));
    expect(p2.totals).toEqual(all.totals);
    expect(p1.meta).toMatchObject({ total: all.meta.total, totalPages: Math.ceil(all.meta.total / 3) });

    // Filters: a type, the devices' own types, a product (devices hidden), supplier orders (stored as purchases).
    expect((await feed('&type=unit_sale')).movements.map((m: any) => m.type)).toEqual(['unit_sale']);
    expect((await feed('&type=damage')).movements.map((m: any) => [m.productName, m.quantity])).toEqual([['Câble', -1]]);
    expect((await feed('&type=supplier_order')).meta.total).toBe(1);
    const onlyCoque = await feed(`&productId=${coque.id}`);
    expect(onlyCoque.movements.every((m: any) => m.productId === coque.id)).toBe(true);
    expect(onlyCoque.meta.total).toBe(stock.filter((m) => m.productId === coque.id).length);
    // Without devices (not a phone shop): product movements only.
    expect((await api.get('/inventory-movements/feed')).body.data.meta.total).toBe(stock.length);
    expect((await feed(`&dateFrom=2000-01-01&dateTo=2000-01-02`)).meta.total).toBe(0);

    const names = (await api.get('/inventory-movements/products')).body.data.products.map((p: any) => p.name).sort();
    expect(names).toEqual(['Coque', 'Câble'].sort());
  });

  it('supplier orders: one page, with the open count, what is left to pay and the open orders over all of them', async () => {
    const { api } = await newTenant();
    const supplier = (await api.post('/suppliers', { name: 'Grossiste' })).body.data.supplier;
    const product = (await api.post('/products', { name: 'Coque', costPrice: 10, retailPrice: 50, stockQuantity: 0 })).body.data.product;
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) {
      const o = (await api.post('/supplier-orders', { supplierId: supplier.id, items: [{ productId: product.id, productName: 'Coque', quantityOrdered: 10, unitCost: 10 + i }] })).body.data.order;
      ids.push(o.id);
      if (i > 0) await api.post(`/supplier-orders/${o.id}/submit`);
      if (i === 2) await api.post(`/supplier-orders/${o.id}/payment`, { amount: 30 });
    }
    const everything = (await api.get('/supplier-orders')).body.data.orders; // unpaged, as before
    const page = (n: number) => api.get(`/supplier-orders?page=${n}&limit=2`).then((r) => r.body.data);
    const [p1, p2, p3] = [await page(1), await page(2), await page(3)];
    expect([...p1.orders, ...p2.orders, ...p3.orders].map((o: any) => o.id)).toEqual(everything.map((o: any) => o.id));
    expect(p1.meta).toMatchObject({ total: 5, totalPages: 3 });
    const owed = everything.filter((o: any) => o.status !== 'draft' && o.status !== 'cancelled').reduce((s: number, o: any) => s + Number(o.amountRemaining), 0);
    expect(p3.summary).toEqual({ pending: everything.filter((o: any) => ['draft', 'pending', 'partial'].includes(o.status)).length, totalDebt: owed });
    expect(owed).toBe(110 + 120 - 30 + 130 + 140);
    expect(p1.openOrders.map((o: any) => o.id).sort()).toEqual(ids.slice(1).sort());
  });

  it('profit & loss records: the page rows are described from their lines, as with a search', async () => {
    const { api } = await newTenant();
    const coque = (await api.post('/products', { name: 'Coque', costPrice: 10, retailPrice: 50, stockQuantity: 20 })).body.data.product;
    const phone = (await api.post('/phone-seller/sold-units', { brand: 'Apple', model: 'iPhone 12', purchasePrice: 3000, salePrice: 3800 })).body.data.unit;
    await api.post('/checkout', { items: [{ productId: coque.id, quantity: 3, unitPrice: 50 }, { soldUnitId: phone.id, quantity: 1, unitPrice: 3800 }], payments: [{ method: 'cash', amount: 3950 }] });
    await api.post('/checkout', { items: [{ productId: coque.id, quantity: 1, unitPrice: 50 }], payments: [{ method: 'cash', amount: 50 }] });
    const q = `dateFrom=${day()}&dateTo=${day()}`;
    const plain = (await api.get(`/reports/profit-loss/entries?${q}`)).body.data.entries.filter((e: any) => e.type === 'sale');
    const searched = (await api.get(`/reports/profit-loss/entries?${q}&query=coque`)).body.data.entries.filter((e: any) => e.type === 'sale');
    expect(plain).toEqual(searched);
    // Lines are listed in the order they are stored (as before), so the mixed sale's two parts may come either way.
    expect(plain.map((e: any) => [e.description.split(', ').sort().join(', '), e.category]).sort()).toEqual([
      ['3 × Coque, Apple iPhone 12', 'mixed'],
      ['Coque', 'products'],
    ]);
  });
});
