import { describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { prisma } from '../src/lib/prisma.js';
import { newTenant } from './helpers.js';

/** Valid 15-digit IMEIs (Luhn), unique per call. */
let imeiSeq = 35_000_000_000_000;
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

/**
 * Supplier → order PO with 4 lines (12 devices: 10 phones + 2 laptops), all received into stock with their own IMEI or
 * serial and cost. Total 3×2 500 + 4×3 200 + 3×1 200 + 2×4 500 = 32 900 DH.
 */
async function setup() {
  const t = await newTenant();
  const supplier = (await t.api.post('/suppliers', { name: 'Grossiste Tech', phone: '0522000000' })).body.data.supplier;
  const lines = [
    { brand: 'Apple', model: 'iPhone 13', deviceType: 'phone', qty: 3, cost: 2500 },
    { brand: 'Samsung', model: 'Galaxy S24', deviceType: 'phone', qty: 4, cost: 3200 },
    { brand: 'Xiaomi', model: 'Redmi Note 13', deviceType: 'phone', qty: 3, cost: 1200 },
    { brand: 'Lenovo', model: 'ThinkPad E14', deviceType: 'laptop', qty: 2, cost: 4500 },
  ];
  const order = (
    await t.api.post('/supplier-orders', {
      supplierId: supplier.id,
      items: lines.map((l) => ({ itemType: 'unit', productName: `${l.brand} ${l.model}`, quantityOrdered: l.qty, unitCost: l.cost, deviceType: l.deviceType, brand: l.brand, model: l.model })),
    })
  ).body.data.order;
  await t.api.post(`/supplier-orders/${order.id}/submit`);
  for (const [i, item] of order.items.entries()) {
    const l = lines.find((x) => x.brand === item.brand)!; // order lines have no fixed position
    const units = Array.from({ length: l.qty }, (_, k) =>
      l.deviceType === 'phone' ? { imei: nextImei(), storage: '128 GB', color: 'Noir', condition: 'new' } : { serialNumber: `PF-${i}${k}-${randomUUID().slice(0, 6)}`, condition: 'new' },
    );
    await t.api.patch(`/supplier-orders/${order.id}/items/${item.id}/units`, { units });
  }
  await t.api.post(`/supplier-orders/${order.id}/convert-all-units`);
  const drawer = async () => Number((await t.api.get(`/stores/${t.store.id}/caisse/balance`)).body.data.balance);
  const getOrder = async () => (await t.api.get(`/supplier-orders/${order.id}`)).body.data.order;
  const pay = (amount: unknown, extra: Record<string, unknown> = {}) => t.api.post(`/supplier-orders/${order.id}/payment`, { amount, ...extra });
  const balance = async () => (await t.api.get(`/suppliers/${supplier.id}`)).body.data.supplier.currentBalance;
  return { ...t, supplier, order, drawer, getOrder, pay, balance };
}

describe('purchasing: supplier order → devices → one invoice → several payments → left to pay', () => {
  it('pays an order in several parts; left to pay, status and history stay exact; overpaying and 0 are refused', async () => {
    const { getOrder, pay, drawer, balance } = await setup();
    let o = await getOrder();
    expect([o.status, o.totalAmount, o.amountPaid, o.amountRemaining, o.paymentStatus]).toEqual(['received', '32900.00', '0.00', '32900.00', 'unpaid']);

    expect((await pay(10000)).status).toBe(200);
    expect((await pay('2900.50')).status).toBe(200);
    o = await getOrder();
    expect([o.amountPaid, o.amountRemaining, o.paymentStatus]).toEqual(['12900.50', '19999.50', 'partial']);
    expect(o.payments.map((p: any) => p.amount)).toEqual([10000, 2900.5]);
    expect(o.payments.every((p: any) => !Number.isNaN(Date.parse(p.createdAt)))).toBe(true);

    for (const bad of [0, -1, 'abc', 0.001]) expect((await pay(bad)).status).toBe(400);
    const over = await pay(20000);
    expect([over.status, over.body.message]).toEqual([400, 'Le montant dépasse le reste à payer (19999.50 DH)']);

    expect((await pay(19999.5)).status).toBe(200);
    o = await getOrder();
    expect([o.amountPaid, o.amountRemaining, o.paymentStatus, o.payments.length]).toEqual(['32900.00', '0.00', 'paid', 3]);
    expect((await pay(1)).body.message).toBe('Cette commande est déjà payée');
    expect([await drawer(), await balance()]).toEqual([-32900, 0]);
  });

  it('a repeated submit is paid once, and two payments at the same time can never overpay', async () => {
    const { pay, getOrder, drawer } = await setup();
    const requestId = randomUUID();
    const twice = await Promise.all([pay(1000, { requestId }), pay(1000, { requestId })]);
    expect(twice.map((r) => r.status)).toContain(200);
    expect((await pay(1000, { requestId })).status).toBe(200); // retried later: nothing more
    expect((await getOrder()).amountPaid).toBe('1000.00');

    const both = await Promise.all([pay(20000), pay(20000)]);
    expect(both.filter((r) => r.status === 200)).toHaveLength(1);
    const o = await getOrder();
    expect([o.amountPaid, o.amountRemaining, await drawer()]).toEqual(['21000.00', '11900.00', -21000]);
  });

  it('one order = one invoice with every product line; its 12 devices all point to it', async () => {
    const { api, order, supplier, getOrder } = await setup();
    // Two clicks at the same moment: one invoice only.
    const made = await Promise.all([api.post(`/supplier-invoices/from-order/${order.id}`), api.post(`/supplier-invoices/from-order/${order.id}`)]);
    expect(made.map((r) => r.status).sort()).toEqual([201, 409]);
    expect(await prisma.supplierInvoice.count({ where: { supplierOrderId: order.id } })).toBe(1);
    const inv = made.find((r) => r.status === 201)!.body.data.invoice;

    expect(inv.items.map((i: any) => [i.productName, i.quantity, Number(i.unitCost), Number(i.lineTotal)]).sort()).toEqual([
      ['Apple iPhone 13', 3, 2500, 7500],
      ['Samsung Galaxy S24', 4, 3200, 12800],
      ['Xiaomi Redmi Note 13', 3, 1200, 3600],
      ['Lenovo ThinkPad E14', 2, 4500, 9000],
    ].sort());
    expect([Number(inv.total), inv.supplierOrder.orderNumber, inv.supplier.name]).toEqual([32900, order.orderNumber, supplier.name]);
    expect(inv.devices).toHaveLength(12);
    expect(inv.devices.filter((d: any) => d.imei)).toHaveLength(10);
    expect(inv.devices.filter((d: any) => d.deviceType === 'laptop' && d.serialNumber)).toHaveLength(2);
    expect((await getOrder()).invoice.number).toBe(inv.number);

    // Every phone and device of the order: its own IMEI / serial and cost, the same order and the same invoice.
    const units = await prisma.soldUnit.findMany({ where: { supplierOrderId: order.id } });
    expect(units).toHaveLength(12);
    const seen = new Set<string>();
    for (const u of units) {
      const p = (await api.get(`/phone-seller/sold-units/${u.id}/purchase`)).body.data.purchase;
      expect([p.supplier.name, p.order.orderNumber, p.invoice.id, p.purchasePrice]).toEqual([supplier.name, order.orderNumber, inv.id, u.purchasePrice.toFixed(2)]);
      seen.add(p.invoice.id);
    }
    expect(seen.size).toBe(1);
    expect(await prisma.supplierInvoice.count({ where: { tenantId: inv.tenantId } })).toBe(1); // never one per device

    // Invoice history stays when devices are sold, and the sold device still traces back to its purchase.
    await prisma.soldUnit.update({ where: { id: units[0].id }, data: { soldAt: new Date() } });
    const again = (await api.get(`/supplier-invoices/${inv.id}`)).body.data.invoice;
    expect([again.devices.length, again.devices.filter((d: any) => d.soldAt).length, Number(again.total)]).toEqual([12, 1, 32900]);
    const sold = (await api.get(`/phone-seller/sold-units/${units[0].id}/purchase`)).body.data.purchase;
    expect([sold.supplier.name, sold.order.orderNumber, sold.invoice.number, sold.purchasePrice]).toEqual([supplier.name, order.orderNumber, inv.number, units[0].purchasePrice.toFixed(2)]);
    // Purchase date = when the order was received into stock.
    const received = await prisma.supplierOrder.findUniqueOrThrow({ where: { id: order.id } });
    expect(sold.purchaseDate).toBe(received.receivedAt!.toISOString());
  });

  it('a device added by an older client (no source sent) keeps working; nothing is invented', async () => {
    const t = await newTenant();
    const unit = (await t.api.post('/phone-seller/sold-units', { brand: 'Apple', model: 'iPhone 12', imei: nextImei(), purchasePrice: 2000, salePrice: 2600 })).body.data.unit;
    const p = (await t.api.get(`/phone-seller/sold-units/${unit.id}/purchase`)).body.data.purchase;
    expect([p.source, p.supplier, p.order, p.invoice, p.purchaseDate, p.purchasePrice]).toEqual(['other', null, null, null, null, '2000.00']);
    expect(await prisma.supplierInvoice.count({ where: { tenantId: t.tenant.id } })).toBe(0);
  });
  it('left to pay can always be paid: before, during (draft) and after its invoice; the debt never disappears', async () => {
    const { api, order, getOrder, pay, balance, drawer } = await setup();
    await pay(2900);
    expect(await balance()).toBe(30000);

    // Draft invoice: the order still carries its debt and can still be paid.
    const inv = (await api.post(`/supplier-invoices/from-order/${order.id}`)).body.data.invoice;
    expect(await balance()).toBe(30000);
    expect((await pay(5000)).status).toBe(200);
    expect([await balance(), (await getOrder()).amountRemaining]).toEqual([25000, '25000.00']);

    // Confirmed: the invoice takes over the order's payments (no drawer movement), the order shows its figures.
    const confirmed = (await api.post(`/supplier-invoices/${inv.id}/confirm`)).body.data.invoice;
    expect([Number(confirmed.amountPaid), confirmed.remaining, await drawer()]).toEqual([7900, 25000, -7900]);
    let o = await getOrder();
    expect([o.amountPaid, o.amountRemaining, o.paymentStatus, o.payments.map((p: any) => p.amount)]).toEqual(['7900.00', '25000.00', 'partial', [2900, 5000]]);

    // Paid from the order: recorded on the invoice. Paid from the invoice: shown on the order.
    expect((await pay(10000)).status).toBe(200);
    await api.post(`/supplier-invoices/${inv.id}/payments`, { amount: 3000, method: 'bank_transfer', reference: 'VIR-1' });
    o = await getOrder();
    expect([o.amountPaid, o.amountRemaining, o.payments.length]).toEqual(['20900.00', '12000.00', 4]);
    expect((await api.get(`/supplier-invoices/${inv.id}`)).body.data.invoice.remaining).toBe(12000);
    expect([await balance(), await drawer()]).toEqual([12000, -17900]); // the transfer did not leave the drawer

    const over = await pay(12000.01);
    expect(over.status).toBe(400);
    expect((await pay(12000)).status).toBe(200);
    o = await getOrder();
    expect([o.amountRemaining, o.paymentStatus, await balance()]).toEqual(['0.00', 'paid', 0]);

    // Same figures on the order list and on the supplier's page.
    const listed = (await api.get('/supplier-orders')).body.data.orders.find((x: any) => x.id === order.id);
    const onSupplier = (await api.get(`/suppliers/${o.supplierId}/orders`)).body.data.orders.find((x: any) => x.id === order.id);
    expect([listed.amountRemaining, listed.paymentStatus, onSupplier.amountRemaining, onSupplier.paymentStatus]).toEqual(['0.00', 'paid', '0.00', 'paid']);
  });

  it('a mixed order (products and devices) also gets one invoice with all its lines', async () => {
    const t = await newTenant();
    const supplier = (await t.api.post('/suppliers', { name: 'Mix' })).body.data.supplier;
    const cable = (await t.api.post('/products', { name: 'Câble USB-C', costPrice: 10, retailPrice: 30, stockQuantity: 0 })).body.data.product;
    const order = (
      await t.api.post('/supplier-orders', {
        supplierId: supplier.id,
        items: [
          { productId: cable.id, productName: cable.name, quantityOrdered: 20, unitCost: 12 },
          { itemType: 'unit', productName: 'Apple iPhone 15', quantityOrdered: 2, unitCost: 6000, deviceType: 'phone', brand: 'Apple', model: 'iPhone 15' },
        ],
      })
    ).body.data.order;
    await t.api.post(`/supplier-orders/${order.id}/submit`);
    const inv = (await t.api.post(`/supplier-invoices/from-order/${order.id}`)).body.data.invoice;
    expect(inv.items.map((i: any) => [i.productName, i.quantity]).sort()).toEqual([
      ['Apple iPhone 15', 2],
      ['Câble USB-C', 20],
    ]);
    expect(Number(inv.total)).toBe(12240);
    // Phones and devices are one category on the invoice; the cable stays a product line.
    expect(inv.items.map((i: any) => [i.productName, i.category]).sort()).toEqual([
      ['Apple iPhone 15', '__devices__'],
      ['Câble USB-C', 'products'],
    ]);
    // In the purchases report, by category: one "Phones & devices" row, then the cable's; they add up to the total.
    expect((await t.api.post(`/supplier-invoices/${inv.id}/confirm`)).status).toBe(200);
    const r = (await t.api.get('/reports?type=suppliers&dateFrom=2000-01-01&dateTo=2100-12-31')).body.data.report;
    expect(r.byCategory.map((c: any) => [c.key, c.quantity, c.amount])).toEqual([
      ['__devices__', 2, 12000],
      ['uncategorized', 20, 240],
    ]);
    expect(r.categoryAdjustment).toBe(0);
    expect(r.summary.totalSpent).toBe(12240);
  });
});


describe('purchase source: a supplier source is a real purchase; other sources record no supplier transaction', () => {
  const phone = (extra: Record<string, unknown>) => ({ brand: 'Samsung', model: 'Galaxy A55', imei: nextImei(), purchasePrice: 2100, salePrice: 2900, ...extra });
  const purchaseOf = async (api: any, id: string) => (await api.get(`/phone-seller/sold-units/${id}/purchase`)).body.data.purchase;
  const add = async (api: any, extra: Record<string, unknown>) => {
    const res = await api.post('/phone-seller/sold-units', phone(extra));
    expect(res.status, res.body.message).toBe(201);
    return res.body.data.unit;
  };

  it('3 phones bought together: one received purchase with 3 lines, their own costs, the total, left to pay, payments and one invoice', async () => {
    const t = await newTenant();
    const supplier = (await t.api.post('/suppliers', { name: 'Distri Phone' })).body.data.supplier;
    const balance = async () => (await t.api.get(`/suppliers/${supplier.id}`)).body.data.supplier;
    const drawer = async () => Number((await t.api.get(`/stores/${t.store.id}/caisse/balance`)).body.data.balance);
    const stockBefore = (await t.api.get('/phone-seller/sold-units?status=in_stock')).body.data;

    // First phone: a new purchase, dated as entered.
    const a = await add(t.api, { purchaseSource: 'supplier', supplierId: supplier.id, purchasePrice: 2100, purchasedAt: '2026-11-20' });
    expect(a.supplierOrderId).toBeTruthy();
    const orderId = a.supplierOrderId;
    // The next two are added to the same purchase, each with its own cost.
    const b = await add(t.api, { purchaseSource: 'supplier', supplierId: supplier.id, supplierOrderId: orderId, purchasePrice: 2300 });
    const c = await add(t.api, { purchaseSource: 'supplier', supplierOrderId: orderId, purchasePrice: 2500, brand: 'Apple', model: 'iPhone 13' });
    expect([b.supplierOrderId, c.supplierOrderId, c.supplierId]).toEqual([orderId, orderId, supplier.id]);

    // The order: received, 3 device lines (each received, pointing at its phone), total 6 900, all left to pay.
    let order = (await t.api.get(`/supplier-orders/${orderId}`)).body.data.order;
    expect([order.status, order.totalAmount, order.amountPaid, order.amountRemaining, order.paymentStatus, order.orderedAt.slice(0, 10)]).toEqual([
      'received',
      '6900.00',
      '0.00',
      '6900.00',
      'unpaid',
      '2026-11-20',
    ]);
    expect(order.items.map((i: any) => [i.itemType, i.quantityOrdered, i.quantityReceived, i.unitCost]).sort()).toEqual([
      ['unit', 1, 1, '2100.00'],
      ['unit', 1, 1, '2300.00'],
      ['unit', 1, 1, '2500.00'],
    ]);
    const unitIds = order.items.map((i: any) => (typeof i.unitDetails === 'string' ? JSON.parse(i.unitDetails) : i.unitDetails)[0].soldUnitId).sort();
    expect(unitIds).toEqual([a.id, b.id, c.id].sort());
    expect(await prisma.supplierOrder.count({ where: { tenantId: t.tenant.id } })).toBe(1); // one purchase, not three

    // Stock: the 3 phones are in stock with their costs.
    const stock = (await t.api.get('/phone-seller/sold-units?status=in_stock')).body.data;
    expect((stock.pagination?.total ?? stock.units.length) - (stockBefore.pagination?.total ?? stockBefore.units.length)).toBe(3);

    // Supplier: purchases, debt and order count as for any supplier order.
    let s = await balance();
    expect([s.totalPurchased, s.currentBalance, s.totalOrders]).toEqual([6900, 6900, 1]) // currentBalance = what is owed;

    // Paid in part from the order, like any order: left to pay and drawer follow.
    const cash = await drawer();
    expect((await t.api.post(`/supplier-orders/${orderId}/payment`, { amount: 2000 })).status).toBe(200);
    order = (await t.api.get(`/supplier-orders/${orderId}`)).body.data.order;
    expect([order.amountPaid, order.amountRemaining, order.paymentStatus]).toEqual(['2000.00', '4900.00', 'partial']);
    expect(await drawer()).toBe(cash - 2000);
    s = await balance();
    expect([s.totalPaid, s.currentBalance]).toEqual([2000, 4900]);

    // Purchase history and reports.
    const history = (await t.api.get(`/suppliers/${supplier.id}/orders`)).body.data.orders;
    expect(history.map((o: any) => o.id)).toEqual([orderId]);
    const report = (await t.api.get('/reports?type=suppliers&dateFrom=2026-11-01&dateTo=2026-11-30')).body.data.report;
    expect([report.summary.totalSpent, report.summary.totalDebt]).toEqual([6900, 4900]);

    // One invoice for the whole purchase (3 lines), never one per phone; then the purchase is closed to additions.
    const inv = (await t.api.post(`/supplier-invoices/from-order/${orderId}`)).body.data.invoice;
    expect([inv.items.length, Number(inv.total)]).toEqual([3, 6900]);
    const more = await t.api.post('/phone-seller/sold-units', phone({ purchaseSource: 'supplier', supplierOrderId: orderId }));
    expect([more.status, more.body.message]).toEqual([400, 'Cet achat est déjà facturé : enregistrez un nouvel achat']);
    expect(await prisma.supplierInvoice.count({ where: { tenantId: t.tenant.id } })).toBe(1);

    // Traceable from each phone, also after it is sold.
    await t.api.post(`/phone-seller/sold-units/${b.id}/mark-sold`, {});
    for (const [u, cost] of [[a, '2100.00'], [b, '2300.00'], [c, '2500.00']] as const) {
      const p = await purchaseOf(t.api, u.id);
      expect([p.source, p.supplier.id, p.order.id, p.invoice.id, p.purchaseDate.slice(0, 10), p.purchasePrice]).toEqual(['supplier', supplier.id, orderId, inv.id, '2026-11-20', cost]);
    }
  });

  it('a supplier purchase needs the supplier and a cost; another business’s supplier or order is refused', async () => {
    const t = await newTenant();
    const supplier = (await t.api.post('/suppliers', { name: 'Distri Phone' })).body.data.supplier;
    expect((await t.api.post('/phone-seller/sold-units', phone({ purchaseSource: 'supplier' }))).body.message).toBe('Choisissez le fournisseur');
    expect((await t.api.post('/phone-seller/sold-units', phone({ purchaseSource: 'supplier', supplierId: supplier.id, purchasePrice: 0 }))).body.message).toBe(
      'Indiquez le coût d’achat payé au fournisseur',
    );
    const other = await newTenant();
    const foreign = (await other.api.post('/suppliers', { name: 'Ailleurs' })).body.data.supplier;
    expect((await t.api.post('/phone-seller/sold-units', phone({ purchaseSource: 'supplier', supplierId: foreign.id }))).body.message).toBe('Fournisseur introuvable');
    const foreignUnit = await add(other.api, { purchaseSource: 'supplier', supplierId: foreign.id });
    expect((await t.api.post('/phone-seller/sold-units', phone({ purchaseSource: 'supplier', supplierOrderId: foreignUnit.supplierOrderId }))).body.message).toBe(
      'Commande fournisseur introuvable',
    );
    // Nothing was recorded for the refused attempts.
    expect([await prisma.supplierOrder.count({ where: { tenantId: t.tenant.id } }), await prisma.soldUnit.count({ where: { tenantId: t.tenant.id } })]).toEqual([0, 0]);
  });

  it('other source and not recorded: no supplier order, invoice or balance; nothing to pay', async () => {
    const t = await newTenant();
    const supplier = (await t.api.post('/suppliers', { name: 'Distri Phone' })).body.data.supplier;
    const o = await add(t.api, { purchaseSource: 'other', purchaseNote: 'Particulier — M. Alami', supplierId: supplier.id });
    const u = await add(t.api, { purchaseSource: 'unknown', purchasePrice: 999, purchasedAt: '2026-11-01' });
    expect([o.supplierId, o.supplierOrderId, o.purchasePrice]).toEqual([null, null, '2100.00']);
    expect([u.supplierId, u.supplierOrderId, u.purchasePrice, u.salePrice, u.purchasedAt]).toEqual([null, null, '0.00', '2900.00', null]);
    const p = await purchaseOf(t.api, o.id);
    expect([p.source, p.note, p.supplier, p.order, p.invoice, p.purchasePrice]).toEqual(['other', 'Particulier — M. Alami', null, null, null, '2100.00']);
    expect((await purchaseOf(t.api, u.id)).purchasePrice).toBeNull();
    expect(await prisma.supplierOrder.count({ where: { tenantId: t.tenant.id } })).toBe(0);
    const s = (await t.api.get(`/suppliers/${supplier.id}`)).body.data.supplier;
    expect([s.totalPurchased, s.currentBalance]).toEqual([0, 0]);
  });

  it('adding to an existing supplier order: only a received one without invoice, of that supplier; its total and left to pay grow', async () => {
    const { api, order, supplier, getOrder } = await setup(); // received, 32 900 DH, no invoice
    const before = await getOrder();
    const u = await add(api, { purchaseSource: 'supplier', supplierOrderId: order.id, purchasePrice: 2750, purchasedAt: '2020-01-01' });
    const after = await getOrder();
    expect([after.totalAmount, after.amountRemaining, after.items.length, after.status]).toEqual(['35650.00', '35650.00', before.items.length + 1, 'received']);
    const p = await purchaseOf(api, u.id);
    expect([p.supplier.id, p.order.id, p.purchaseDate, p.purchasePrice]).toEqual([supplier.id, order.id, before.receivedAt, '2750.00']); // the order's date

    const other = (await api.post('/suppliers', { name: 'Autre' })).body.data.supplier;
    expect((await api.post('/phone-seller/sold-units', phone({ purchaseSource: 'supplier', supplierId: other.id, supplierOrderId: order.id }))).body.message).toBe(
      'Cette commande n’est pas de ce fournisseur',
    );
    expect((await api.post('/phone-seller/sold-units', phone({ purchaseSource: 'supplier', supplierOrderId: 'nope' }))).body.message).toBe('Commande fournisseur introuvable');
    // An order still waiting to be received is received from its page (adding here would count its devices twice).
    const pending = (await api.post('/supplier-orders', { supplierId: supplier.id, items: [{ itemType: 'unit', productName: 'X', quantityOrdered: 2, unitCost: 1000, brand: 'Apple', model: 'iPhone 13' }] })).body.data.order;
    await api.post(`/supplier-orders/${pending.id}/submit`);
    expect((await api.post('/phone-seller/sold-units', phone({ purchaseSource: 'supplier', supplierOrderId: pending.id }))).body.message).toBe(
      'Seul un achat entièrement réceptionné peut recevoir d’autres appareils : réceptionnez cette commande depuis sa page',
    );
    expect(Number((await prisma.supplierOrder.findUniqueOrThrow({ where: { id: pending.id } })).totalAmount)).toBe(2000);
  });

  it('editing: becoming a supplier purchase records it once; its origin and cost then belong to the order', async () => {
    const t = await newTenant();
    const supplier = (await t.api.post('/suppliers', { name: 'Distri Phone' })).body.data.supplier;
    const manual = await add(t.api, { purchaseSource: 'other' });
    const changed = await t.api.put(`/phone-seller/sold-units/${manual.id}`, { purchaseSource: 'supplier', supplierId: supplier.id, purchasePrice: 2100 });
    expect(changed.status).toBe(200);
    const orderId = changed.body.data.unit.supplierOrderId;
    expect(Number((await prisma.supplierOrder.findUniqueOrThrow({ where: { id: orderId } })).totalAmount)).toBe(2100);

    // Saving the form again (same values) records nothing more; other fields can still change.
    expect((await t.api.put(`/phone-seller/sold-units/${manual.id}`, { purchaseSource: 'supplier', supplierId: supplier.id, purchasePrice: 2100, salePrice: 3100 })).status).toBe(200);
    expect(await prisma.supplierOrder.count({ where: { tenantId: t.tenant.id } })).toBe(1);
    expect((await prisma.supplierOrderItem.count({ where: { supplierOrderId: orderId } }))).toBe(1);

    const moved = await t.api.put(`/phone-seller/sold-units/${manual.id}`, { purchaseSource: 'other' });
    expect([moved.status, moved.body.message]).toEqual([400, 'Cet appareil a été reçu avec sa commande fournisseur : son origine ne peut pas être changée']);
    const recost = await t.api.put(`/phone-seller/sold-units/${manual.id}`, { purchasePrice: 1500 });
    expect([recost.status, recost.body.message]).toEqual([400, 'Le coût de cet appareil fait partie de sa commande fournisseur : il ne peut pas être modifié ici']);
    expect(Number((await prisma.supplierOrder.findUniqueOrThrow({ where: { id: orderId } })).totalAmount)).toBe(2100);
  });

  it('deleting a device bought this way takes its line out of the purchase; not once the purchase is invoiced or paid', async () => {
    const t = await newTenant();
    const supplier = (await t.api.post('/suppliers', { name: 'Distri Phone' })).body.data.supplier;
    const a = await add(t.api, { purchaseSource: 'supplier', supplierId: supplier.id, purchasePrice: 2000 });
    const orderId = a.supplierOrderId;
    const b = await add(t.api, { purchaseSource: 'supplier', supplierOrderId: orderId, purchasePrice: 3000 });

    expect((await t.api.delete(`/phone-seller/sold-units/${b.id}`)).status).toBe(200);
    let order = await prisma.supplierOrder.findUniqueOrThrow({ where: { id: orderId }, include: { items: true } });
    expect([Number(order.totalAmount), Number(order.amountRemaining), order.items.length, order.status]).toEqual([2000, 2000, 1, 'received']);

    // Paid: the purchase is settled with the supplier; the device stays.
    await t.api.post(`/supplier-orders/${orderId}/payment`, { amount: 2000 });
    const refused = await t.api.delete(`/phone-seller/sold-units/${a.id}`);
    expect([refused.status, refused.body.message]).toEqual([400, 'Cet appareil fait partie d’un achat déjà payé : il ne peut pas être supprimé']);

    // A purchase's only device deleted (unpaid, not invoiced): the purchase is cancelled, nothing is owed.
    const c = await add(t.api, { purchaseSource: 'supplier', supplierId: supplier.id, purchasePrice: 900 });
    expect((await t.api.delete(`/phone-seller/sold-units/${c.id}`)).status).toBe(200);
    order = await prisma.supplierOrder.findUniqueOrThrow({ where: { id: c.supplierOrderId }, include: { items: true } });
    expect([order.status, Number(order.totalAmount), order.items.length]).toEqual(['cancelled', 0, 0]);
    const s = (await t.api.get(`/suppliers/${supplier.id}`)).body.data.supplier;
    expect([s.totalPurchased, s.currentBalance]).toEqual([2000, 0]);

    // Invoiced: refused.
    const d = await add(t.api, { purchaseSource: 'supplier', supplierId: supplier.id, purchasePrice: 1200 });
    await t.api.post(`/supplier-invoices/from-order/${d.supplierOrderId}`);
    expect((await t.api.delete(`/phone-seller/sold-units/${d.id}`)).body.message).toBe('Cet appareil fait partie d’un achat déjà facturé : il ne peut pas être supprimé');
  });
});

describe('purchase source: phones and other devices bought together are one purchase', () => {
  it('3 phones (9 000) + 2 laptops (6 000): one order and one invoice of 15 000, in balances, reports and stock; traceable both ways', async () => {
    const t = await newTenant();
    const supplier = (await t.api.post('/suppliers', { name: 'Grossiste Mixte' })).body.data.supplier;
    const add = async (body: Record<string, unknown>) => {
      const res = await t.api.post('/phone-seller/sold-units', { salePrice: 5000, purchaseSource: 'supplier', supplierId: supplier.id, ...body });
      expect(res.status, res.body.message).toBe(201);
      return res.body.data.unit;
    };
    const first = await add({ deviceType: 'phone', brand: 'Apple', model: 'iPhone 13', imei: nextImei(), purchasePrice: 3000, purchasedAt: '2026-11-21' });
    const orderId = first.supplierOrderId;
    const units = [
      first,
      await add({ deviceType: 'phone', brand: 'Apple', model: 'iPhone 13', imei: nextImei(), purchasePrice: 3000, supplierOrderId: orderId }),
      await add({ deviceType: 'phone', brand: 'Samsung', model: 'Galaxy S24', imei: nextImei(), purchasePrice: 3000, supplierOrderId: orderId }),
      await add({ deviceType: 'laptop', brand: 'Lenovo', model: 'ThinkPad E14', ram: '16 GB', serialNumber: `PF-${randomUUID().slice(0, 8)}`, purchasePrice: 3500, supplierOrderId: orderId }),
      await add({ deviceType: 'laptop', brand: 'HP', model: 'ProBook 450', ram: '8 GB', serialNumber: `HP-${randomUUID().slice(0, 8)}`, purchasePrice: 2500, supplierOrderId: orderId }),
    ];
    expect(new Set(units.map((u) => u.supplierOrderId))).toEqual(new Set([orderId]));
    expect(await prisma.supplierOrder.count({ where: { tenantId: t.tenant.id } })).toBe(1);

    // The order: 5 received device lines (3 phones, 2 laptops), total 15 000, all left to pay.
    const order = (await t.api.get(`/supplier-orders/${orderId}`)).body.data.order;
    expect([order.status, order.totalAmount, order.amountRemaining]).toEqual(['received', '15000.00', '15000.00']);
    expect(order.items.map((i: any) => i.deviceType).sort()).toEqual(['laptop', 'laptop', 'phone', 'phone', 'phone']);
    const byType = (ty: string) => order.items.filter((i: any) => i.deviceType === ty).reduce((s: number, i: any) => s + Number(i.totalCost), 0);
    expect([byType('phone'), byType('laptop')]).toEqual([9000, 6000]);

    // Supplier balance and the suppliers report count it once, laptops included.
    let s = (await t.api.get(`/suppliers/${supplier.id}`)).body.data.supplier;
    expect([s.totalPurchased, s.currentBalance, s.totalOrders]).toEqual([15000, 15000, 1]);
    const report = async () => (await t.api.get('/reports?type=suppliers&dateFrom=2026-11-01&dateTo=2026-11-30')).body.data.report.summary;
    expect([(await report()).totalSpent, (await report()).totalDebt]).toEqual([15000, 15000]);
    // Phones and laptops: one "Phones & devices" category in the purchases report.
    const cats = async () => (await t.api.get('/reports?type=suppliers&dateFrom=2026-11-01&dateTo=2026-11-30')).body.data.report.byCategory;
    expect((await cats()).map((c: any) => [c.key, c.quantity, c.amount])).toEqual([['__devices__', 5, 15000]]);

    // Inventory: the 2 laptops are in stock with the phones.
    const inv = (await t.api.get('/reports?type=inventory')).body.data.report;
    const stocked = JSON.stringify(inv);
    expect(stocked).toContain('ThinkPad E14');
    expect(stocked).toContain('ProBook 450');

    // One invoice for the whole purchase: 15 000, phones and laptops together; confirmed, it carries the debt (no double count).
    const invoice = (await t.api.post(`/supplier-invoices/from-order/${orderId}`)).body.data.invoice;
    expect(Number(invoice.total)).toBe(15000);
    expect(invoice.items.map((i: any) => i.productName).sort()).toEqual(['Apple iPhone 13', 'Apple iPhone 13', 'HP ProBook 450', 'Lenovo ThinkPad E14', 'Samsung Galaxy S24']);
    expect((await t.api.post(`/supplier-invoices/${invoice.id}/confirm`)).status).toBe(200);
    s = (await t.api.get(`/suppliers/${supplier.id}`)).body.data.supplier;
    expect([s.totalPurchased, s.currentBalance]).toEqual([15000, 15000]);
    expect([(await report()).totalSpent, (await report()).totalDebt]).toEqual([15000, 15000]);
    expect(await prisma.supplierInvoice.count({ where: { tenantId: t.tenant.id } })).toBe(1);
    // Counted through its invoice now: still one row of 5 devices, 15 000 (not twice).
    expect((await cats()).map((c: any) => [c.key, c.quantity, c.amount])).toEqual([['__devices__', 5, 15000]]);
    expect(invoice.items.every((i: any) => i.category === '__devices__')).toBe(true);

    // Paying the invoice reduces the same debt.
    expect((await t.api.post(`/supplier-orders/${orderId}/payment`, { amount: 6000 })).status).toBe(200);
    s = (await t.api.get(`/suppliers/${supplier.id}`)).body.data.supplier;
    expect([s.totalPaid, s.currentBalance]).toEqual([6000, 9000]);

    // Traceable from each device (phone or laptop) to the order and its invoice, and from the invoice to every device.
    for (const u of units) {
      const p = (await t.api.get(`/phone-seller/sold-units/${u.id}/purchase`)).body.data.purchase;
      expect([p.order.id, p.invoice.id, p.purchaseDate.slice(0, 10)]).toEqual([orderId, invoice.id, '2026-11-21']);
    }
    const devices = (await t.api.get(`/supplier-invoices/${invoice.id}`)).body.data.invoice.devices;
    expect(devices.map((d: any) => d.id).sort()).toEqual(units.map((u) => u.id).sort());
    // Every device is one of the invoice's product lines (its cost is in the total once, nowhere else).
    expect(devices.every((d: any) => d.onInvoiceLines === true)).toBe(true);
    const full = (await t.api.get(`/supplier-invoices/${invoice.id}`)).body.data.invoice;
    expect(full.items.reduce((s: number, i: any) => s + Number(i.lineTotal), 0)).toBe(Number(full.total));
  });
});
