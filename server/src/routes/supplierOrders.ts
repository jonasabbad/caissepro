import type { FastifyInstance } from 'fastify';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { moveCaisse } from '../lib/caisse.js';
import { prisma, Prisma, type Tx } from '../lib/prisma.js';
import { badRequest, conflict, forbidden, notFound } from '../lib/errors.js';
import { num, parseJson, r2, serialize } from '../lib/serialize.js';
import { authed, ok, type Req } from '../lib/route.js';
import { isManager } from '../lib/auth.js';
import { qStr } from '../lib/pagination.js';
import { makeRef } from '../lib/refs.js';
import { moveStock } from '../lib/stock.js';
import { resolveStoreId } from '../lib/tenant.js';
import { createUnit } from './soldUnits.js';
import { canonicalName } from '../lib/deviceNames.js';
import { lockInvoice, lockOrder, orderInvoices, orderMoney } from '../lib/orderMoney.js';

interface UnitDetail {
  imei?: string;
  serialNumber?: string;
  batteryHealth?: number;
  chargeCycles?: number;
  condition?: string;
  storage?: string;
  color?: string;
  purchasePrice?: number;
  salePrice?: number;
  notes?: string;
  addedToInventory?: boolean;
  soldUnitId?: string;
}

interface OrderPayment {
  id: string;
  amount: number;
  note?: string;
  userId?: string;
  userName?: string;
  createdAt: string;
}

const itemSchema = z.object({
  itemType: z.enum(['product', 'unit']).default('product'),
  productId: z.string().optional().nullable(),
  productName: z.string().trim().min(1),
  sku: z.string().optional().nullable(),
  quantityOrdered: z.coerce.number().int().min(1),
  unitCost: z.coerce.number().min(0),
  deviceType: z.string().optional().nullable(),
  brand: z.string().optional().nullable(),
  model: z.string().optional().nullable(),
  defaultSalePrice: z.coerce.number().min(0).optional().nullable(),
  // Device lines: what every device of the line starts with (each can then be changed one by one).
  storage: z.string().trim().max(50).optional().nullable(),
  color: z.string().trim().max(50).optional().nullable(),
  condition: z.string().trim().max(30).optional().nullable(),
});
type ItemInput = z.infer<typeof itemSchema>;

/** The order line as stored. A device line starts with one entry per device to fill in (IMEI, storage, colour…). */
const lineData = (i: ItemInput) => ({
  itemType: i.itemType,
  productId: i.itemType === 'product' ? (i.productId ?? null) : null,
  productName: i.productName,
  sku: i.sku ?? null,
  quantityOrdered: i.quantityOrdered,
  unitCost: r2(i.unitCost),
  totalCost: r2(i.quantityOrdered * i.unitCost),
  deviceType: i.deviceType ?? null,
  brand: i.brand ?? null,
  deviceModel: i.model ?? null,
  defaultSalePrice: i.defaultSalePrice ?? null,
  unitDetails:
    i.itemType === 'unit' && (i.storage || i.color || i.condition)
      ? JSON.stringify(Array.from({ length: i.quantityOrdered }, () => ({ storage: i.storage || undefined, color: i.color || undefined, condition: i.condition || undefined })))
      : null,
});

const orderSchema = z.object({
  supplierId: z.string().min(1, 'Le fournisseur est obligatoire'),
  items: z.array(itemSchema).min(1, 'Ajoutez au moins un article'),
  notes: z.string().optional().nullable(),
});

const include = { items: true } as const;

/** Device lines: a brand / model already known keeps its spelling (no duplicate model); a new one is added for next time. */
async function withKnownNames<T extends { brand?: string | null; model?: string | null }>(tenantId: string, items: T[]) {
  return Promise.all(
    items.map(async (i) => (i.brand?.trim() && i.model?.trim() ? { ...i, ...(await canonicalName(prisma, tenantId, i.brand, i.model)) } : i)),
  );
}

async function loadOrder(tenantId: string, id: string, tx: Tx | typeof prisma = prisma) {
  const order = await tx.supplierOrder.findFirst({ where: { id, tenantId }, include });
  if (!order) throw notFound('Supplier order', id);
  return order;
}

type LoadedOrder = Awaited<ReturnType<typeof loadOrder>>;

/**
 * An order as the pages show it: its purchase invoice (one per order) and its money — total, paid, left to pay,
 * payment status and history — taken from the invoice once it is confirmed (see lib/orderMoney.ts).
 */
async function presentMany(tenantId: string, orders: LoadedOrder[]) {
  const ids = orders.map((o) => o.id);
  const [suppliers, invoices, history] = await Promise.all([
    prisma.supplier.findMany({ where: { id: { in: [...new Set(orders.map((o) => o.supplierId))] } }, select: { id: true, name: true, phone: true } }),
    orderInvoices(tenantId, ids),
    deleteHistory(tenantId, ids),
  ]);
  const supplierOf = new Map(suppliers.map((s) => [s.id, s]));
  return orders.map((order) => {
    const inv = invoices.get(order.id);
    const money = orderMoney(order, inv);
    return serialize({
      ...order,
      orderTotal: order.totalAmount, // the order's own lines (the invoice may add charges or a discount)
      ...money,
      supplier: supplierOf.get(order.supplierId) ?? null,
      invoice: inv ? { id: inv.id, number: inv.number, status: inv.status } : null,
      deleteBlockedBy: deleteBlock(order, history),
    });
  });
}

/** Orders that have an invoice (any status, cancelled ones included) or devices in stock: their history must stay. */
async function deleteHistory(tenantId: string, orderIds: string[], db: Tx | typeof prisma = prisma) {
  if (!orderIds.length) return { invoiced: new Set<string>(), devices: new Set<string>() };
  const [inv, units] = await Promise.all([
    db.supplierInvoice.findMany({ where: { tenantId, supplierOrderId: { in: orderIds } }, select: { supplierOrderId: true } }),
    db.soldUnit.findMany({ where: { tenantId, supplierOrderId: { in: orderIds } }, select: { supplierOrderId: true } }),
  ]);
  return { invoiced: new Set(inv.map((i) => i.supplierOrderId!)), devices: new Set(units.map((u) => u.supplierOrderId!)) };
}

/**
 * Why an order cannot be deleted, or null when it can. Only an order nothing has happened to yet can go: no stock or
 * device received, no payment ever recorded, no invoice. Anything else is part of the stock, cash and supplier
 * history, which must stay as it is (such an order can be cancelled, or corrected from its invoice).
 */
function deleteBlock(
  order: { id: string; amountPaid: unknown; payments: string; items: { quantityReceived: number; unitDetails: string | null }[] },
  history: { invoiced: Set<string>; devices: Set<string> },
): 'received' | 'paid' | 'invoiced' | null {
  const unitsAdded = order.items.some((i) => parseJson<UnitDetail[]>(i.unitDetails, []).some((d) => d.addedToInventory));
  if (order.items.some((i) => i.quantityReceived > 0) || unitsAdded || history.devices.has(order.id)) return 'received';
  if (num(order.amountPaid) > 0 || parseJson<unknown[]>(order.payments, []).length > 0) return 'paid';
  if (history.invoiced.has(order.id)) return 'invoiced';
  return null;
}
const present = async (order: LoadedOrder) => (await presentMany(order.tenantId, [order]))[0];

/**
 * Pays part or all of what is left on a supplier order, inside the caller's transaction (balance, history and cash
 * drawer move together or not at all). Before its invoice is confirmed the payment is the order's; afterwards it is
 * recorded on the invoice, which carries the order's debt (same as paying from the invoice page).
 *  - the order row is locked first, so two payments at once are applied one after the other, never both on the
 *    same balance;
 *  - never more than what is left (refused with the amount left), never 0;
 *  - `requestId` (one per payment form) makes a repeated submit a no-op instead of a second payment.
 */
async function payOrder(tx: Tx, tenantId: string, orderId: string, amount: number, user: { id: string; name: string }, opts: { note?: string; requestId?: string } = {}) {
  await lockOrder(tx, orderId); // first statement: waits for any other payment on this order
  const order = await tx.supplierOrder.findUniqueOrThrow({ where: { id: orderId } });
  if (['draft', 'cancelled'].includes(order.status)) throw badRequest('Paiement impossible sur cette commande');
  const pay = r2(amount);
  if (!(pay > 0)) throw badRequest('Montant invalide');
  const inv = (await orderInvoices(tenantId, [order.id], tx)).get(order.id);
  const storeId = order.storeId;

  if (inv && inv.status === 'confirmed') {
    if (opts.requestId && inv.payments.some((p) => p.id === opts.requestId)) return; // already recorded
    await lockInvoice(tx, inv.id); // paid from its page as well
    const agg = await tx.supplierPayment.aggregate({ where: { invoiceId: inv.id, voidedAt: null }, _sum: { amount: true } });
    const paid = r2(num(agg._sum.amount));
    const remaining = r2(num(inv.total) - paid);
    if (remaining <= 0) throw badRequest('Cette commande est déjà payée');
    if (pay > remaining) throw badRequest(`Le montant dépasse le reste à payer (${remaining.toFixed(2)} DH)`);
    await tx.supplierPayment.create({
      data: {
        ...(opts.requestId ? { id: opts.requestId } : {}),
        tenantId,
        supplierId: order.supplierId,
        invoiceId: inv.id,
        amount: pay,
        method: 'cash',
        paidAt: new Date(),
        reference: order.orderNumber,
        notes: opts.note || null,
        storeId,
        createdBy: user.id,
      },
    });
    await tx.supplierInvoice.update({ where: { id: inv.id }, data: { amountPaid: r2(paid + pay) } });
    await moveCaisse(tx, { tenantId, storeId, delta: -pay, type: 'cash_out', reason: `Paiement fournisseur - ${inv.number} (${order.orderNumber})`, userId: user.id });
    return;
  }

  const payments = parseJson<OrderPayment[]>(order.payments, []);
  if (opts.requestId && payments.some((p) => p.id === opts.requestId)) return; // already recorded
  const remaining = r2(num(order.amountRemaining));
  if (remaining <= 0) throw badRequest('Cette commande est déjà payée');
  if (pay > remaining) throw badRequest(`Le montant dépasse le reste à payer (${remaining.toFixed(2)} DH)`);
  payments.push({ id: opts.requestId || randomUUID(), amount: pay, note: opts.note, userId: user.id, userName: user.name, createdAt: new Date().toISOString() });
  await tx.supplierOrder.update({
    where: { id: orderId },
    data: { amountPaid: r2(num(order.amountPaid) + pay), amountRemaining: r2(remaining - pay), payments: JSON.stringify(payments) },
  });
  // Supplier payments are paid from the drawer (observed: cash_out "Paiement fournisseur - PO-…").
  await moveCaisse(tx, { tenantId, storeId, delta: -pay, type: 'cash_out', reason: `Paiement fournisseur - ${order.orderNumber}`, userId: user.id });
}

/** received when every product line is fully received and every device has been added to stock. */
async function refreshStatus(tx: Tx, orderId: string) {
  const order = await tx.supplierOrder.findUniqueOrThrow({ where: { id: orderId }, include });
  if (order.status === 'draft' || order.status === 'cancelled') return;
  const done = order.items.every((i) => i.quantityReceived >= i.quantityOrdered);
  const any = order.items.some((i) => i.quantityReceived > 0);
  await tx.supplierOrder.update({
    where: { id: orderId },
    data: { status: done ? 'received' : any ? 'partial' : 'pending', receivedAt: done ? (order.receivedAt ?? new Date()) : null },
  });
}


const userName = (req: Req) => {
  const u = (req as any).user;
  return `${u?.firstName ?? ''} ${u?.lastName ?? ''}`.trim();
};

export default async function supplierOrderRoutes(app: FastifyInstance) {
  authed(app);

  app.get('/supplier-orders', async (req: Req<unknown, Record<string, string>>) => {
    const query = qStr(req.query.query);
    const where: Prisma.SupplierOrderWhereInput = {
      tenantId: req.auth.tenantId,
      ...(qStr(req.query.status) ? { status: req.query.status } : {}),
      ...(qStr(req.query.supplierId) ? { supplierId: req.query.supplierId } : {}),
    };
    if (query) {
      const suppliers = await prisma.supplier.findMany({ where: { tenantId: req.auth.tenantId, name: { contains: query } }, select: { id: true } });
      where.OR = [{ orderNumber: { contains: query } }, { supplierId: { in: suppliers.map((s) => s.id) } }, { items: { some: { productName: { contains: query } } } }];
    }
    const orders = await prisma.supplierOrder.findMany({ where, include, orderBy: { createdAt: 'desc' } });
    return ok({ orders: await presentMany(req.auth.tenantId, orders) });
  });

  app.get('/supplier-orders/:id', async (req: Req<unknown, unknown, { id: string }>) =>
    ok({ order: await present(await loadOrder(req.auth.tenantId, req.params.id)) }),
  );

  app.post('/supplier-orders', async (req: Req<z.infer<typeof orderSchema>>, reply) => {
    const body = orderSchema.parse(req.body);
    body.items = await withKnownNames(req.auth.tenantId, body.items);
    const supplier = await prisma.supplier.findFirst({ where: { id: body.supplierId, tenantId: req.auth.tenantId } });
    if (!supplier) throw notFound('Supplier', body.supplierId);
    const total = r2(body.items.reduce((s, i) => s + i.quantityOrdered * i.unitCost, 0));
    const storeId = await resolveStoreId(req.auth.tenantId, req.auth.storeId);
    const order = await prisma.supplierOrder.create({
      data: {
        tenantId: req.auth.tenantId,
        storeId,
        supplierId: supplier.id,
        orderNumber: makeRef('PO'),
        status: 'draft',
        totalAmount: total,
        amountRemaining: total,
        notes: body.notes || null,
        createdBy: req.auth.userId,
        items: { create: body.items.map(lineData) },
      },
      include,
    });
    reply.status(201);
    return ok({ order: await present(order) });
  });

  app.put('/supplier-orders/:id', async (req: Req<Partial<z.infer<typeof orderSchema>>, unknown, { id: string }>) => {
    const order = await loadOrder(req.auth.tenantId, req.params.id);
    const body = orderSchema.partial().parse(req.body);
    if (body.items && order.status !== 'draft') throw badRequest('Seule une commande en brouillon peut être modifiée');
    if (body.items) body.items = await withKnownNames(req.auth.tenantId, body.items);
    await prisma.$transaction(async (tx) => {
      if (body.items) {
        await tx.supplierOrderItem.deleteMany({ where: { supplierOrderId: order.id } });
        const total = r2(body.items.reduce((s, i) => s + i.quantityOrdered * i.unitCost, 0));
        await tx.supplierOrder.update({
          where: { id: order.id },
          data: {
            totalAmount: total,
            amountRemaining: r2(total - num(order.amountPaid)),
            items: { create: body.items.map(lineData) },
          },
        });
      }
      if (body.notes !== undefined || body.supplierId) {
        await tx.supplierOrder.update({
          where: { id: order.id },
          data: { ...(body.notes !== undefined && { notes: body.notes || null }), ...(body.supplierId && { supplierId: body.supplierId }) },
        });
      }
    });
    return ok({ order: await present(await loadOrder(req.auth.tenantId, order.id)) });
  });

  app.post('/supplier-orders/:id/submit', async (req: Req<unknown, unknown, { id: string }>) => {
    const order = await loadOrder(req.auth.tenantId, req.params.id);
    if (order.status !== 'draft') throw badRequest('Cette commande a déjà été soumise');
    await prisma.supplierOrder.update({ where: { id: order.id }, data: { status: 'pending', orderedAt: new Date() } });
    return ok({ order: await present(await loadOrder(req.auth.tenantId, order.id)) });
  });

  app.post('/supplier-orders/:id/cancel', async (req: Req<unknown, unknown, { id: string }>) => {
    const order = await loadOrder(req.auth.tenantId, req.params.id);
    if (!['draft', 'pending'].includes(order.status)) throw badRequest('Seule une commande non réceptionnée peut être annulée');
    if ((await orderInvoices(req.auth.tenantId, [order.id])).has(order.id)) throw badRequest('Annulez d’abord la facture de cette commande');
    await prisma.supplierOrder.update({ where: { id: order.id }, data: { status: 'cancelled' } });
    return ok({ order: await present(await loadOrder(req.auth.tenantId, order.id)) });
  });

  const receiveSchema = z.object({
    items: z.array(z.object({ itemId: z.string(), quantityReceived: z.coerce.number().int().min(1) })).min(1),
    paymentAmount: z.coerce.number().min(0).optional(),
  });

  /**
   * Receiving product lines adds stock ("purchase" movement) and updates the product cost price. Each line is re-read
   * inside the transaction and only updated if nobody received it meanwhile, so two receptions at once (a double
   * click, two screens, Receive All) can never add the same pieces twice.
   */
  async function receiveLines(tx: Tx, req: Req, order: { id: string; orderNumber: string; storeId: string | null }, lines: { itemId: string; quantityReceived: number }[]) {
    for (const r of lines) {
      const item = await tx.supplierOrderItem.findFirst({ where: { id: r.itemId, supplierOrderId: order.id } });
      if (!item) throw notFound('Order item', r.itemId);
      if (item.itemType === 'unit') throw badRequest('Les appareils sont ajoutés au stock un par un');
      const open = item.quantityOrdered - item.quantityReceived;
      if (r.quantityReceived > open) throw badRequest(`Quantité maximale pour « ${item.productName} » : ${open}`);
      const done = await tx.supplierOrderItem.updateMany({ where: { id: item.id, quantityReceived: item.quantityReceived }, data: { quantityReceived: item.quantityReceived + r.quantityReceived } });
      if (done.count !== 1) throw conflict('Réception déjà en cours, réessayez');
      if (item.productId) {
        // The line's purchase cost (and its selling price, when one was given) become the product's prices.
        const sale = item.defaultSalePrice != null && num(item.defaultSalePrice) > 0 ? { retailPrice: item.defaultSalePrice } : {};
        await tx.product.update({ where: { id: item.productId }, data: { costPrice: item.unitCost, ...sale } });
        await moveStock(tx, {
          tenantId: req.auth.tenantId,
          productId: item.productId,
          delta: r.quantityReceived,
          type: 'purchase',
          reference: order.orderNumber,
          notes: 'Stock received from supplier',
          storeId: order.storeId,
          userId: req.auth.userId,
        });
      }
    }
  }

  /**
   * Receive All: receives everything still open on the given orders (all orders when none are given). Only submitted
   * orders (pending / partial) whose open lines are all products qualify: drafts, received and cancelled orders are
   * left as they are, and so are orders still waiting for devices, which are added to stock one by one with their
   * IMEI. Each order is received in its own transaction; the answer lists what was received and what was skipped.
   */
  app.post('/supplier-orders/receive-all', async (req: Req<{ orderIds?: string[] }>) => {
    const { orderIds } = z.object({ orderIds: z.array(z.string()).max(500).optional() }).parse(req.body ?? {});
    const orders = await prisma.supplierOrder.findMany({
      where: { tenantId: req.auth.tenantId, ...(orderIds ? { id: { in: orderIds } } : { status: { in: ['pending', 'partial'] } }) },
      include,
      orderBy: { createdAt: 'asc' },
    });
    const received: string[] = [];
    const skipped: { orderNumber: string; reason: 'status' | 'devices' | 'busy' }[] = [];
    for (const order of orders) {
      if (!['pending', 'partial'].includes(order.status)) {
        skipped.push({ orderNumber: order.orderNumber, reason: 'status' });
        continue;
      }
      const open = order.items.filter((i) => i.quantityReceived < i.quantityOrdered);
      if (!open.length || open.some((i) => i.itemType === 'unit')) {
        skipped.push({ orderNumber: order.orderNumber, reason: open.length ? 'devices' : 'status' });
        continue;
      }
      try {
        await prisma.$transaction(async (tx) => {
          await receiveLines(tx, req, order, open.map((i) => ({ itemId: i.id, quantityReceived: i.quantityOrdered - i.quantityReceived })));
          await refreshStatus(tx, order.id);
        });
        received.push(order.orderNumber);
      } catch (e) {
        // Usually received meanwhile (another click or screen). Nothing was applied for this order either way.
        req.log.warn({ err: e, orderId: order.id }, 'receive-all: order skipped');
        skipped.push({ orderNumber: order.orderNumber, reason: 'busy' });
      }
    }
    return ok({ received, skipped });
  });

  app.post('/supplier-orders/:id/receive', async (req: Req<z.infer<typeof receiveSchema>, unknown, { id: string }>) => {
    const body = receiveSchema.parse(req.body);
    const order = await loadOrder(req.auth.tenantId, req.params.id);
    if (['draft', 'cancelled'].includes(order.status)) throw badRequest("Cette commande ne peut pas être réceptionnée");
    await prisma.$transaction(async (tx) => {
      await receiveLines(tx, req, order, body.items);
      if (body.paymentAmount) await payOrder(tx, req.auth.tenantId, order.id, body.paymentAmount, { id: req.auth.userId, name: userName(req) });
      await refreshStatus(tx, order.id);
    });
    return ok({ order: await present(await loadOrder(req.auth.tenantId, order.id)) });
  });

  /** Pays what is left on the order (partly or in full, as many times as needed); see payOrder. */
  app.post('/supplier-orders/:id/payment', async (req: Req<{ amount: number; note?: string; requestId?: string }, unknown, { id: string }>) => {
    const { amount, note, requestId } = z
      .object({ amount: z.coerce.number().finite().positive('Montant invalide'), note: z.string().max(500).optional(), requestId: z.string().uuid().optional() })
      .parse(req.body);
    const order = await loadOrder(req.auth.tenantId, req.params.id);
    await prisma.$transaction((tx) => payOrder(tx, req.auth.tenantId, order.id, amount, { id: req.auth.userId, name: userName(req) }, { note, requestId }));
    return ok({ order: await present(await loadOrder(req.auth.tenantId, order.id)) });
  });

  const optText = (max: number) => z.string().trim().max(max).optional().nullable().transform((v) => v || undefined);
  const optNum = (schema: z.ZodNumber) => z.union([schema, z.null(), z.literal('')]).optional().transform((v) => (v === '' || v == null ? undefined : v));
  const unitSchema = z.object({
    imei: optText(20),
    serialNumber: optText(60),
    storage: optText(50),
    color: optText(50),
    condition: optText(30),
    batteryHealth: optNum(z.coerce.number().int().min(0).max(100)),
    chargeCycles: optNum(z.coerce.number().int().min(0)),
    purchasePrice: optNum(z.coerce.number().min(0)),
    salePrice: optNum(z.coerce.number().min(0)),
    notes: optText(1000),
  });

  /**
   * Saves what was typed for each device of a line (IMEI, storage, colour, condition, prices…), before they are added
   * to stock. Devices already in stock keep what they were added with (they are edited from their own page). An IMEI
   * may appear once: not twice in the order, and not on a device already in stock.
   */
  app.patch('/supplier-orders/:id/items/:itemId/units', async (req: Req<{ units: unknown[] }, unknown, { id: string; itemId: string }>) => {
    const input = z.object({ units: z.array(unitSchema).max(500) }).parse(req.body ?? {}).units;
    const order = await loadOrder(req.auth.tenantId, req.params.id);
    if (order.status === 'cancelled') throw badRequest('Commande annulée');
    const item = order.items.find((i) => i.id === req.params.itemId);
    if (!item || item.itemType !== 'unit') throw notFound('Order item', req.params.itemId);
    const current = parseJson<UnitDetail[]>(item.unitDetails, []);
    const units: UnitDetail[] = input.slice(0, item.quantityOrdered).map((u, i) =>
      current[i]?.addedToInventory ? current[i] : { ...u, addedToInventory: false },
    );
    await assertImeisFree(req.auth.tenantId, order, item.id, units);
    await prisma.supplierOrderItem.update({ where: { id: item.id }, data: { unitDetails: JSON.stringify(units) } });
    return ok({ updated: true });
  });

  /** An IMEI typed for a device not yet in stock must be new: not on another device of the order, nor already in stock. */
  async function assertImeisFree(tenantId: string, order: LoadedOrder, itemId: string, units: UnitDetail[], db: Tx | typeof prisma = prisma) {
    const pending = units.filter((u) => !u.addedToInventory && u.imei).map((u) => u.imei!);
    const seen = new Set<string>();
    for (const other of order.items.filter((i) => i.itemType === 'unit' && i.id !== itemId)) {
      for (const d of parseJson<UnitDetail[]>(other.unitDetails, [])) if (d.imei && !d.addedToInventory) seen.add(d.imei);
    }
    for (const imei of pending) {
      if (seen.has(imei)) throw conflict(`L’IMEI ${imei} est saisi deux fois dans cette commande`);
      seen.add(imei);
    }
    if (!pending.length) return;
    const clash = await db.soldUnit.findFirst({ where: { tenantId, imei: { in: pending } }, select: { imei: true, brand: true, model: true } });
    if (clash) throw conflict(`L’IMEI ${clash.imei} existe déjà (${clash.brand} ${clash.model})`);
  }

  /** Turns ordered devices into phones in stock (sold units), one per index. */
  async function convertUnits(tx: Tx, req: Req, orderId: string, itemId: string, indexes: number[]) {
    const order = await loadOrder(req.auth.tenantId, orderId, tx);
    if (order.status === 'cancelled') throw badRequest('Commande annulée');
    if (order.status === 'draft') await tx.supplierOrder.update({ where: { id: order.id }, data: { status: 'pending' } });
    const item = order.items.find((i) => i.id === itemId);
    if (!item || item.itemType !== 'unit') throw notFound('Order item', itemId);
    const details = parseJson<UnitDetail[]>(item.unitDetails, []);
    while (details.length < item.quantityOrdered) details.push({});
    let converted = 0;
    for (const idx of indexes) {
      const d = details[idx];
      if (!d || d.addedToInventory) continue;
      if (d.imei && (await tx.soldUnit.findFirst({ where: { tenantId: req.auth.tenantId, imei: d.imei }, select: { id: true } })))
        throw conflict(`L’IMEI ${d.imei} existe déjà en stock`);
      const purchase = d.purchasePrice ?? num(item.unitCost);
      const sale = d.salePrice ?? (item.defaultSalePrice != null ? num(item.defaultSalePrice) : purchase);
      const unit = await createUnit(
        tx,
        { tenantId: req.auth.tenantId, userId: req.auth.userId, storeId: order.storeId },
        {
          deviceType: (item.deviceType as any) || 'phone',
          brand: item.brand || item.productName,
          model: item.deviceModel || item.productName,
          storage: d.storage,
          color: d.color,
          condition: d.condition || 'grade_a',
          imei: d.imei || null,
          serialNumber: d.serialNumber || null,
          batteryHealth: d.batteryHealth ?? null,
          chargeCycles: d.chargeCycles ?? null,
          purchasePrice: purchase,
          salePrice: sale,
          notes: d.notes,
          supplierId: order.supplierId,
          supplierOrderId: order.id,
        },
      );
      details[idx] = { ...d, addedToInventory: true, soldUnitId: unit.id };
      converted++;
    }
    const received = details.filter((d) => d.addedToInventory).length;
    await tx.supplierOrderItem.update({ where: { id: item.id }, data: { unitDetails: JSON.stringify(details), quantityReceived: received } });
    await refreshStatus(tx, order.id);
    return converted;
  }

  app.post(
    '/supplier-orders/:id/items/:itemId/convert-units',
    async (req: Req<{ unitIndexes: number[] }, unknown, { id: string; itemId: string }>) => {
      const indexes = z.array(z.number().int().min(0)).parse(req.body?.unitIndexes ?? []);
      const converted = await prisma.$transaction((tx) => convertUnits(tx, req, req.params.id, req.params.itemId, indexes));
      return ok({ converted });
    },
  );

  app.post('/supplier-orders/:id/convert-all-units', async (req: Req<unknown, unknown, { id: string }>) => {
    const order = await loadOrder(req.auth.tenantId, req.params.id);
    const converted = await prisma.$transaction(async (tx) => {
      let n = 0;
      for (const item of order.items.filter((i) => i.itemType === 'unit')) {
        const details = parseJson<UnitDetail[]>(item.unitDetails, []);
        const idx = Array.from({ length: item.quantityOrdered }, (_, i) => i).filter((i) => !details[i]?.addedToInventory);
        n += await convertUnits(tx, req, order.id, item.id, idx);
      }
      return n;
    });
    return ok({ converted });
  });

  /**
   * Deletes an order nothing has happened to yet (see deleteBlock): its lines go with it, and no stock, device, cash,
   * payment or invoice is touched since none exists. Managers only. Everything is re-checked under the order's lock,
   * so a reception or payment made meanwhile makes the deletion refused rather than leave anything inconsistent.
   */
  app.delete('/supplier-orders/:id', async (req: Req<unknown, unknown, { id: string }>) => {
    if (!isManager(req.auth.roles)) throw forbidden('Seul un responsable peut supprimer une commande fournisseur');
    const { id } = await loadOrder(req.auth.tenantId, req.params.id);
    await prisma.$transaction(async (tx) => {
      await lockOrder(tx, id);
      const order = await loadOrder(req.auth.tenantId, id, tx);
      const reason = deleteBlock(order, await deleteHistory(req.auth.tenantId, [id], tx));
      if (reason === 'received') throw badRequest('Cette commande a déjà été réceptionnée (stock ou appareils) : elle ne peut pas être supprimée');
      if (reason === 'paid') throw badRequest('Un paiement a été enregistré sur cette commande : elle ne peut pas être supprimée');
      if (reason === 'invoiced') throw badRequest('Cette commande a une facture : elle ne peut pas être supprimée');
      await tx.supplierOrder.delete({ where: { id } }); // its lines are deleted with it (cascade)
    });
    return ok({ deleted: true });
  });
}
