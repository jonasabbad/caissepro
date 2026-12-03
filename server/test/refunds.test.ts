import { describe, expect, it } from 'vitest';
import { newTenant } from './helpers.js';

const day = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

/** Valid 15-digit IMEIs (Luhn), unique per call. */
let imeiSeq = 35_300_000_000_000;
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

type Api = Awaited<ReturnType<typeof newTenant>>['api'];
const drawer = async (api: Api, storeId: string) => (await api.get(`/stores/${storeId}/caisse/balance`)).body.data.balance;
const stockOf = async (api: Api, id: string) => (await api.get(`/products/${id}`)).body.data.product.stockQuantity;
const pnl = async (api: Api) => (await api.get(`/reports/profit-loss?dateFrom=${day()}&dateTo=${day()}`)).body.data.summary;

describe('customer returns', () => {
  it('linked to the sale line, partial, capped at what was paid; damaged goods are written off; card refunds leave the drawer alone', async () => {
    const { api, store } = await newTenant();
    const coque = (await api.post('/products', { name: 'Coque', barcode: '6111000000017', costPrice: 10, retailPrice: 50, stockQuantity: 10 })).body.data.product;
    const sale = (await api.post('/checkout', { items: [{ productId: coque.id, quantity: 4, unitPrice: 50 }], payments: [{ method: 'cash', amount: 200 }] })).body.data.transaction;
    expect(await drawer(api, store.id)).toBe(200);

    // Found by barcode, by receipt number or by name.
    for (const q of ['6111000000017', sale.transactionNumber, 'Coque']) {
      const found = (await api.get(`/refunds/sales?query=${encodeURIComponent(q)}`)).body.data.sales;
      expect(found.map((s: any) => s.id)).toContain(sale.id);
    }
    const line = (await api.get(`/refunds/sales?query=${sale.transactionNumber}`)).body.data.sales[0].lines[0];
    expect(line).toMatchObject({ returnable: 4, unitPaid: 50 });

    // 1 resellable, in cash; asking for more than was paid only refunds what was paid.
    const r1 = await api.post('/checkout/return', {
      reason: 'Ne convient pas',
      refundMethod: 'cash',
      items: [{ transactionItemId: line.transactionItemId, productName: 'Coque', refundAmount: 999, quantity: 1 }],
    });
    expect(r1.status).toBe(200);
    expect(r1.body.data.transaction).toMatchObject({ totalAmount: '50.00', returnReason: 'Ne convient pas', originalTransactionId: sale.id, customerId: null });
    expect([await stockOf(api, coque.id), await drawer(api, store.id)]).toEqual([7, 150]);

    // 1 damaged, refunded by card: no stock back, drawer untouched; its cost stays a cost.
    const r2 = await api.post('/checkout/return', {
      reason: 'Cassée',
      refundMethod: 'card',
      items: [{ transactionItemId: line.transactionItemId, productName: 'Coque', refundAmount: 50, quantity: 1, condition: 'damaged' }],
    });
    expect(r2.status).toBe(200);
    expect([await stockOf(api, coque.id), await drawer(api, store.id)]).toEqual([7, 150]);
    const moves = (await api.get(`/inventory-movements?productId=${coque.id}&limit=50`)).body.data.movements;
    expect(moves.filter((m: any) => m.reference === r2.body.data.transaction.transactionNumber).map((m: any) => [m.type, m.quantity]).sort()).toEqual([
      ['damage', -1],
      ['return', 1],
    ]);

    // Only 2 left to return: 3 is refused; the original sale is kept and records what came back.
    const over = await api.post('/checkout/return', { items: [{ transactionItemId: line.transactionItemId, productName: 'Coque', refundAmount: 50, quantity: 3 }] });
    expect(over.status).toBe(400);
    expect((await api.get(`/refunds/sales?query=${sale.transactionNumber}`)).body.data.sales[0].lines[0]).toMatchObject({ returnable: 2, returnedQuantity: 2 });
    // A sale with returns can no longer be cancelled (it would refund a second time).
    expect((await api.post(`/transactions/${sale.id}/cancel`, { reason: 'x' })).status).toBe(400);

    // Accounting: sales 200 − refunds 100 = 100. Cost: 40 sold − 10 back in stock (the damaged one stays a cost) = 30.
    expect(await pnl(api)).toMatchObject({ grossSales: 200, refunds: 100, revenue: 100, cogs: 30, grossProfit: 70 });

    // Non-cash refunds need a reference (except card).
    expect((await api.post('/checkout/return', { refundMethod: 'bank_transfer', items: [{ transactionItemId: line.transactionItemId, productName: 'Coque', refundAmount: 50, quantity: 1 }] })).status).toBe(400);

    // The refunds page.
    const s = (await api.get(`/refunds/summary?dateFrom=${day()}&dateTo=${day()}`)).body.data;
    expect(s.customer).toMatchObject({ count: 2, refunded: 100, byMethod: { cash: 50, card: 50 }, items: 2, damagedItems: 1 });
    const h = (await api.get(`/refunds?dateFrom=${day()}&dateTo=${day()}&kind=customer&query=cass`)).body.data;
    expect(h.rows.map((r: any) => [r.reason, r.method, r.damaged, r.source.number])).toEqual([['Cassée', 'card', 1, sale.transactionNumber]]);
  });

  it('a phone keeps its IMEI and history; it can be returned once only', async () => {
    const { api } = await newTenant();
    const imei = nextImei();
    const unit = (await api.post('/phone-seller/sold-units', { deviceType: 'phone', brand: 'Apple', model: 'iPhone 12', imei, condition: 'grade_a', purchasePrice: 2000, salePrice: 2600 })).body.data.unit;
    const sale = (await api.post('/checkout', { items: [{ soldUnitId: unit.id, quantity: 1, unitPrice: 2600 }], payments: [{ method: 'cash', amount: 2600 }] })).body.data.transaction;

    const found = (await api.get(`/refunds/sales?query=${imei}`)).body.data.sales;
    expect(found[0]).toMatchObject({ id: sale.id });
    expect(found[0].lines[0]).toMatchObject({ soldUnitId: unit.id, imei, returnable: 1 });

    const body = { reason: 'Écran défectueux', items: [{ soldUnitId: unit.id, originalTransactionId: sale.id, productName: 'iPhone 12', refundAmount: 2600, condition: 'damaged' }] };
    expect((await api.post('/checkout/return', body)).status).toBe(200);
    expect((await api.post('/checkout/return', body)).status).toBe(400); // no longer sold: never twice

    const back = (await api.get(`/phone-seller/sold-units/${unit.id}`)).body.data.unit;
    expect(back.imei).toBe(imei);
    expect(back.soldAt).toBeNull();
    expect(back.notes).toContain('Retour client défectueux');
    expect((await api.get(`/refunds/sales?query=${imei}`)).body.data.sales[0].lines[0]).toMatchObject({ returnable: 0, returnedQuantity: 1 });
    // A device back in inventory: its cost leaves the cost of sales (it is stock again).
    expect(await pnl(api)).toMatchObject({ revenue: 0, cogs: 0, grossProfit: 0 });
  });
});

/** A received order: 10 chargers at 20 and 2 phones at 1 000. */
async function receivedOrder() {
  const t = await newTenant();
  const { api } = t;
  const supplier = (await api.post('/suppliers', { name: 'Grossiste Casa', phone: '0600' })).body.data.supplier;
  const charger = (await api.post('/products', { name: 'Chargeur 20W', costPrice: 20, retailPrice: 60, stockQuantity: 0 })).body.data.product;
  const order = (
    await api.post('/supplier-orders', {
      supplierId: supplier.id,
      items: [
        { productId: charger.id, productName: 'Chargeur 20W', quantityOrdered: 10, unitCost: 20 },
        { itemType: 'unit', productName: 'Samsung A15', quantityOrdered: 2, unitCost: 1000, defaultSalePrice: 1400, deviceType: 'phone', brand: 'Samsung', model: 'A15' },
      ],
    })
  ).body.data.order;
  await api.post(`/supplier-orders/${order.id}/submit`);
  const productLine = order.items.find((i: any) => i.itemType === 'product');
  const unitLine = order.items.find((i: any) => i.itemType === 'unit');
  await api.post(`/supplier-orders/${order.id}/receive`, { items: [{ itemId: productLine.id, quantityReceived: 10 }] });
  const imeis = [nextImei(), nextImei()];
  await api.patch(`/supplier-orders/${order.id}/items/${unitLine.id}/units`, { units: imeis.map((imei) => ({ imei })) });
  await api.post(`/supplier-orders/${order.id}/convert-all-units`);
  return { ...t, supplier, charger, order, productLine, unitLine, imeis };
}

describe('supplier returns', () => {
  it('linked to the order, at the purchase cost; stock and devices leave; never more than received; the supplier balance follows', async () => {
    const { api, store, supplier, charger, order, productLine, unitLine, imeis } = await receivedOrder();
    expect((await api.get(`/suppliers/${supplier.id}`)).body.data.supplier.balance).toBe(-2200);

    const found = (await api.get('/supplier-returns/sources?query=Grossiste')).body.data.sources;
    expect(found.map((s: any) => s.id)).toContain(order.id);
    const source = (await api.get(`/supplier-returns/source?orderId=${order.id}`)).body.data.source;
    const dev = source.lines.find((l: any) => l.kind === 'device');
    expect(source.lines.find((l: any) => l.kind === 'product')).toMatchObject({ received: 10, returnable: 10, unitCost: 20 });
    expect(dev.units.map((u: any) => [u.imei, u.state])).toEqual(imeis.map((i) => [i, 'available']));

    // More than received is refused; a reason is required.
    expect((await api.post('/supplier-returns', { supplierOrderId: order.id, reason: 'Défaut', items: [{ key: productLine.id, quantity: 11 }] })).status).toBe(400);
    expect((await api.post('/supplier-returns', { supplierOrderId: order.id, reason: '', items: [{ key: productLine.id, quantity: 1 }] })).status).toBe(400);

    const res = await api.post('/supplier-returns', {
      supplierOrderId: order.id,
      reason: 'Lot défectueux',
      items: [
        { key: productLine.id, quantity: 3 },
        { key: unitLine.id, soldUnitIds: [dev.units[0].id] },
      ],
    });
    expect(res.status).toBe(201);
    const ret = res.body.data.supplierReturn;
    expect(ret).toMatchObject({ status: 'pending', totalValue: '1060.00', outstanding: 1060, order: { id: order.id } });
    expect(await stockOf(api, charger.id)).toBe(7);
    // The phone leaves the stock; its record and IMEI stay.
    const inStock = (await api.get('/phone-seller/sold-units?sold=false&limit=50')).body.data.units.map((u: any) => u.imei);
    expect(inStock).toEqual([imeis[1]]);
    const returnedUnit = (await api.get(`/phone-seller/sold-units/${dev.units[0].id}`)).body.data.unit;
    expect(returnedUnit.returnedToSupplierAt).not.toBeNull();
    // It cannot be sold any more.
    expect((await api.post('/checkout', { items: [{ soldUnitId: dev.units[0].id, quantity: 1, unitPrice: 1400 }], payments: [{ method: 'cash', amount: 1400 }] })).status).toBe(400);

    // What is left to return: 7 chargers, 1 phone.
    const after = (await api.get(`/supplier-returns/source?orderId=${order.id}`)).body.data.source;
    expect(after.lines.find((l: any) => l.kind === 'product')).toMatchObject({ returned: 3, returnable: 7 });
    expect(after.lines.find((l: any) => l.kind === 'device').returnable).toBe(1);
    expect((await api.post('/supplier-returns', { supplierOrderId: order.id, reason: 'x', items: [{ key: unitLine.id, soldUnitIds: [dev.units[0].id] }] })).status).toBe(400);

    // We owe 2 200 − 1 060 = 1 140. No profit or loss: only stock value moves.
    let s = (await api.get(`/suppliers/${supplier.id}`)).body.data.supplier;
    expect([s.balance, s.returnsPending]).toEqual([-1140, 1060]);
    expect(await pnl(api)).toMatchObject({ revenue: 0, cogs: 0, netProfit: 0, purchases: 2200, purchaseReturns: 1060 });
    const entries = (await api.get(`/reports/profit-loss/entries?dateFrom=${day()}&dateTo=${day()}&type=supplier_return`)).body.data;
    expect(entries.entries[0]).toMatchObject({ reference: ret.number, stock: -1060, profitImpact: 0 });

    // Settled: 300 cash refunded (into the drawer), then a credit note for 760.
    const before = await drawer(api, store.id);
    expect((await api.post(`/supplier-returns/${ret.id}/settle`, { kind: 'refund', amount: 2000, method: 'cash' })).status).toBe(400);
    let r = (await api.post(`/supplier-returns/${ret.id}/settle`, { kind: 'refund', amount: 300, method: 'cash' })).body.data.supplierReturn;
    expect([r.status, r.outstanding, await drawer(api, store.id)]).toEqual(['partial', 760, before + 300]);
    expect((await api.post(`/supplier-returns/${ret.id}/cancel`)).status).toBe(400); // settled in part: kept
    expect((await api.post(`/supplier-returns/${ret.id}/settle`, { kind: 'credit_note', amount: 760 })).status).toBe(400); // number required
    r = (await api.post(`/supplier-returns/${ret.id}/settle`, { kind: 'credit_note', amount: 760, reference: 'AV-2026-12' })).body.data.supplierReturn;
    expect([r.status, r.outstanding, r.settlements.map((x: any) => x.kind)]).toEqual(['settled', 0, ['refund', 'credit_note']]);
    // The 300 received back goes on the balance; the credit note is the reduction itself.
    s = (await api.get(`/suppliers/${supplier.id}`)).body.data.supplier;
    expect([s.balance, s.returnsPending]).toEqual([-1440, 0]);
    const st = (await api.get(`/suppliers/${supplier.id}/statement`)).body.data;
    expect(st.entries.filter((e: any) => e.kind.startsWith('return')).map((e: any) => [e.kind, e.debit, e.credit])).toEqual([
      ['return', 0, 1060],
      ['return_refund', 300, 0],
    ]);

    // The order now has returns: it cannot be deleted; its history lists them.
    expect((await api.get(`/supplier-orders/${order.id}`)).body.data.order.deleteBlockedBy).toBe('returned');
    const hist = (await api.get(`/refunds?supplierOrderId=${order.id}`)).body.data.rows;
    expect(hist.map((x: any) => [x.number, x.status, x.refunded])).toEqual([[ret.number, 'settled', 300]]);

    const sum = (await api.get(`/refunds/summary?dateFrom=${day()}&dateTo=${day()}`)).body.data;
    expect(sum.supplier).toMatchObject({ count: 1, value: 1060, refundsReceived: 300, creditNotes: 760 });
    expect(sum.pending).toEqual({ count: 0, amount: 0 });
  });

  it('replacement goods come back into stock, a replacement phone with its own IMEI; a mistaken return is cancelled', async () => {
    const { api, supplier, charger, order, productLine, unitLine } = await receivedOrder();
    const source = (await api.get(`/supplier-returns/source?orderId=${order.id}`)).body.data.source;
    const dev = source.lines.find((l: any) => l.kind === 'device');
    const ret = (
      await api.post('/supplier-returns', { supplierOrderId: order.id, reason: 'Ne charge pas', items: [{ key: productLine.id, quantity: 2 }, { key: unitLine.id, soldUnitIds: [dev.units[1].id] }] })
    ).body.data.supplierReturn;
    expect(await stockOf(api, charger.id)).toBe(8);
    const lineOf = (pid: boolean) => ret.items.find((i: any) => !!i.productId === pid).id;

    const newImei = nextImei();
    const r = (
      await api.post(`/supplier-returns/${ret.id}/settle`, {
        kind: 'replacement',
        items: [
          { itemId: lineOf(true), quantity: 2 },
          { itemId: lineOf(false), quantity: 1, imei: newImei },
        ],
      })
    ).body.data.supplierReturn;
    expect([r.status, r.replacedValue, r.outstanding]).toEqual(['settled', '1040.00', 0]);
    expect(await stockOf(api, charger.id)).toBe(10);
    const inStock = (await api.get('/phone-seller/sold-units?sold=false&limit=50')).body.data.units;
    const replacement = inStock.find((u: any) => u.imei === newImei);
    expect(replacement).toMatchObject({ purchasePrice: '1000.00', supplierOrderId: order.id, model: 'A15' });
    // Goods back in full: nothing owed either way.
    expect((await api.get(`/suppliers/${supplier.id}`)).body.data.supplier.balance).toBe(-2200);

    // A return entered by mistake: cancelled, the stock comes back, it is kept in the history.
    const wrong = (await api.post('/supplier-returns', { supplierOrderId: order.id, reason: 'Erreur', items: [{ key: productLine.id, quantity: 4 }, { key: unitLine.id, soldUnitIds: [dev.units[0].id] }] })).body.data.supplierReturn;
    expect(await stockOf(api, charger.id)).toBe(6);
    const c = (await api.post(`/supplier-returns/${wrong.id}/cancel`, { reason: 'saisie' })).body.data.supplierReturn;
    expect(c.status).toBe('cancelled');
    expect(await stockOf(api, charger.id)).toBe(10);
    expect((await api.get('/phone-seller/sold-units?sold=false&limit=50')).body.data.units.map((u: any) => u.id)).toContain(dev.units[0].id);
    expect((await api.post(`/supplier-returns/${wrong.id}/cancel`)).status).toBe(400);
    expect((await api.get(`/supplier-orders/${order.id}`)).body.data.order.deleteBlockedBy).toBe('returned'); // the first one stays
  });

  it('managers only', async () => {
    const { api } = await newTenant({ roles: ['cashier'] });
    for (const url of ['/refunds/summary', '/refunds', '/supplier-returns/sources']) expect((await api.get(url)).status).toBe(403);
    expect((await api.post('/supplier-returns', {})).status).toBe(403);
  });
});
