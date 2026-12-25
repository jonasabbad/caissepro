import { describe, expect, it } from 'vitest';
import { prisma } from '../src/lib/prisma.js';
import { newTenant } from './helpers.js';

/**
 * Receiving what the supplier actually delivered: more or less than ordered, at another price, or never. Stock and
 * the supplier's debt follow what came; the ordered quantities and price stay for the history.
 */
async function setup() {
  const t = await newTenant();
  const supplier = (await t.api.post('/suppliers', { name: 'Grossiste', phone: '0522000002' })).body.data.supplier;
  const product = async (name: string) => (await t.api.post('/products', { name, costPrice: 1, retailPrice: 20, stockQuantity: 0 })).body.data.product.id as string;
  const order = async (items: { productId: string; productName: string; quantityOrdered: number; unitCost: number }[], submit = true) => {
    const o = (await t.api.post('/supplier-orders', { supplierId: supplier.id, items })).body.data.order;
    if (submit) await t.api.post(`/supplier-orders/${o.id}/submit`);
    return o;
  };
  const read = async (id: string) => (await t.api.get(`/supplier-orders/${id}`)).body.data.order;
  const stock = async (id: string) => (await prisma.product.findUniqueOrThrow({ where: { id } })).stockQuantity;
  const balance = async () => (await t.api.get(`/suppliers/${supplier.id}`)).body.data.supplier.balance;
  return { ...t, supplier, product, order, read, stock, balance };
}

describe('supplier order: receiving what was actually delivered', () => {
  it('ordered 5, received 6: refused until confirmed, then stock and debt count 6, the order still says 5', async () => {
    const { api, product, order, read, stock, balance } = await setup();
    const p = await product('Câble');
    const o = await order([{ productId: p, productName: 'Câble', quantityOrdered: 5, unitCost: 10 }]);
    const line = { itemId: o.items[0].id, quantityReceived: 6, expectedReceived: 0 };
    expect((await api.post(`/supplier-orders/${o.id}/receive`, { items: [line] })).status).toBe(400);
    expect(await stock(p)).toBe(0);
    const r = await api.post(`/supplier-orders/${o.id}/receive`, { items: [line], allowExtra: true });
    expect(r.status).toBe(200);
    const after = await read(o.id);
    expect([after.status, after.items[0].quantityOrdered, after.items[0].quantityReceived, after.items[0].totalCost, after.totalAmount]).toEqual(['received', 5, 6, '60.00', '60.00']);
    expect(await stock(p)).toBe(6);
    expect(await balance()).toBe(-60);
  });

  it('ordered 10, received 7 then closed: stock 7, debt for 7, the 10 ordered kept', async () => {
    const { api, product, order, read, stock, balance } = await setup();
    const p = await product('Coque');
    const o = await order([{ productId: p, productName: 'Coque', quantityOrdered: 10, unitCost: 5 }]);
    await api.post(`/supplier-orders/${o.id}/receive`, { items: [{ itemId: o.items[0].id, quantityReceived: 7, expectedReceived: 0 }] });
    let now = await read(o.id);
    expect([now.status, now.totalAmount]).toEqual(['partial', '50.00']); // 3 still expected
    expect(await balance()).toBe(-50);
    const closed = await api.post(`/supplier-orders/${o.id}/close`);
    expect(closed.status).toBe(200);
    now = closed.body.data.order;
    expect([now.status, now.totalAmount, now.amountRemaining, now.items[0].quantityOrdered, now.items[0].quantityReceived]).toEqual(['received', '35.00', '35.00', 10, 7]);
    expect(now.closedAt).toBeTruthy();
    expect(await stock(p)).toBe(7);
    expect(await balance()).toBe(-35);
    // Closed: nothing more is received on it.
    expect((await api.post(`/supplier-orders/${o.id}/receive`, { items: [{ itemId: o.items[0].id, quantityReceived: 3, expectedReceived: 7 }] })).status).toBe(400);
    expect(await stock(p)).toBe(7);
  });

  it('ordered 8, received 0: a line that never came is not owed once the order is closed', async () => {
    const { api, product, order, read, stock } = await setup();
    const [a, b] = [await product('A'), await product('B')];
    const o = await order([
      { productId: a, productName: 'A', quantityOrdered: 2, unitCost: 10 },
      { productId: b, productName: 'B', quantityOrdered: 8, unitCost: 3 },
    ]);
    const lineA = o.items.find((i: any) => i.productId === a);
    const r = await api.post(`/supplier-orders/${o.id}/receive`, { items: [{ itemId: lineA.id, quantityReceived: 2, expectedReceived: 0 }], close: true });
    expect(r.status).toBe(200);
    const now = await read(o.id);
    expect([now.status, now.totalAmount]).toEqual(['received', '20.00']);
    expect(now.items.find((i: any) => i.productId === b)).toMatchObject({ quantityOrdered: 8, quantityReceived: 0, totalCost: '0.00' });
    expect([await stock(a), await stock(b)]).toEqual([2, 0]);
  });

  it('an order where nothing came is cancelled, not closed', async () => {
    const { api, product, order, read } = await setup();
    const p = await product('C');
    const o = await order([{ productId: p, productName: 'C', quantityOrdered: 8, unitCost: 3 }]);
    expect((await api.post(`/supplier-orders/${o.id}/close`)).status).toBe(400);
    expect((await read(o.id)).status).toBe('pending');
  });

  it('another price: the line, the stock cost and the debt use it; the ordered price is kept', async () => {
    const { api, product, order, read, balance } = await setup();
    const p = await product('Chargeur');
    const o = await order([{ productId: p, productName: 'Chargeur', quantityOrdered: 4, unitCost: 6 }]);
    await api.post(`/supplier-orders/${o.id}/receive`, { items: [{ itemId: o.items[0].id, quantityReceived: 4, unitCost: 7.5, expectedReceived: 0 }] });
    const now = await read(o.id);
    expect([now.items[0].unitCost, now.items[0].orderedUnitCost, now.items[0].totalCost, now.totalAmount]).toEqual(['7.50', '6.00', '30.00', '30.00']);
    expect(Number((await prisma.product.findUniqueOrThrow({ where: { id: p } })).costPrice)).toBe(7.5);
    expect(await balance()).toBe(-30);
  });

  it('the same reception sent twice (double tap, two screens) adds the stock once', async () => {
    const { api, product, order, read, stock } = await setup();
    const p = await product('D');
    const o = await order([{ productId: p, productName: 'D', quantityOrdered: 5, unitCost: 2 }]);
    const send = () => api.post(`/supplier-orders/${o.id}/receive`, { items: [{ itemId: o.items[0].id, quantityReceived: 6, expectedReceived: 0 }], allowExtra: true });
    const [x, y] = await Promise.all([send(), send()]);
    expect([x.status, y.status].sort()).toEqual([200, 409]);
    expect((await send()).status).toBe(409);
    expect(await stock(p)).toBe(6);
    expect((await read(o.id)).items[0].quantityReceived).toBe(6);
    expect(await prisma.inventoryMovement.count({ where: { productId: p, type: 'purchase' } })).toBe(1);
  });

  it('paid more than what finally came: the supplier owes the difference back', async () => {
    const { api, product, order, read, balance } = await setup();
    const p = await product('E');
    const o = await order([{ productId: p, productName: 'E', quantityOrdered: 10, unitCost: 10 }]);
    await api.post(`/supplier-orders/${o.id}/payment`, { amount: 100 });
    await api.post(`/supplier-orders/${o.id}/receive`, { items: [{ itemId: o.items[0].id, quantityReceived: 6, expectedReceived: 0 }], close: true });
    const now = await read(o.id);
    expect([now.totalAmount, now.amountPaid, now.amountRemaining]).toEqual(['60.00', '100.00', '-40.00']);
    expect(await balance()).toBe(40);
  });

  it('with an invoice, the reception keeps to the order; the invoice made after takes the received quantities and prices', async () => {
    const { api, product, order, read } = await setup();
    const p = await product('F');
    const o = await order([{ productId: p, productName: 'F', quantityOrdered: 5, unitCost: 4 }]);
    const inv = (await api.post(`/supplier-invoices/from-order/${o.id}`)).body.data.invoice;
    const line = { itemId: o.items[0].id, expectedReceived: 0 };
    expect((await api.post(`/supplier-orders/${o.id}/receive`, { items: [{ ...line, quantityReceived: 6 }], allowExtra: true })).status).toBe(400);
    expect((await api.post(`/supplier-orders/${o.id}/receive`, { items: [{ ...line, quantityReceived: 5, unitCost: 5 }] })).status).toBe(400);
    await api.post(`/supplier-orders/${o.id}/receive`, { items: [{ ...line, quantityReceived: 3 }] });
    expect((await api.post(`/supplier-orders/${o.id}/close`)).status).toBe(400);
    expect((await read(o.id)).status).toBe('partial');

    // Without an invoice yet: over-delivered at another price, then invoiced.
    const q = await product('G');
    const o2 = await order([{ productId: q, productName: 'G', quantityOrdered: 5, unitCost: 4 }]);
    await api.post(`/supplier-orders/${o2.id}/receive`, { items: [{ itemId: o2.items[0].id, quantityReceived: 6, unitCost: 4.5, expectedReceived: 0 }], allowExtra: true });
    const inv2 = (await api.post(`/supplier-invoices/from-order/${o2.id}`)).body.data.invoice;
    expect([inv2.items[0].quantity, inv2.items[0].unitCost, inv2.total]).toEqual([6, '4.50', '27.00']);
    expect(inv.id).not.toBe(inv2.id);
  });

  it('a draft is edited freely (quantities, prices, lines) and its total follows; once confirmed it is not', async () => {
    const { api, product, order, read } = await setup();
    const [a, b] = [await product('H'), await product('I')];
    const o = await order([{ productId: a, productName: 'H', quantityOrdered: 2, unitCost: 10 }], false);
    const put = (items: unknown[]) => api.put(`/supplier-orders/${o.id}`, { items });
    const r = await put([
      { productId: a, productName: 'H', quantityOrdered: 3, unitCost: 9 },
      { productId: b, productName: 'I', quantityOrdered: 1, unitCost: 5 },
    ]);
    expect(r.status).toBe(200);
    expect([r.body.data.order.totalAmount, r.body.data.order.items.length, r.body.data.order.status]).toEqual(['32.00', 2, 'draft']);
    expect((await put([{ productId: b, productName: 'I', quantityOrdered: 4, unitCost: 5 }])).body.data.order.totalAmount).toBe('20.00');
    await api.post(`/supplier-orders/${o.id}/submit`);
    expect((await put([{ productId: b, productName: 'I', quantityOrdered: 1, unitCost: 5 }])).status).toBe(400);
    expect((await read(o.id)).totalAmount).toBe('20.00');
  });
});
