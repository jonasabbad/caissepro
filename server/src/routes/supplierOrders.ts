import type { FastifyInstance } from 'fastify';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { moveCaisse } from '../lib/caisse.js';
import { prisma, Prisma, transactionWithRetry, type Tx } from '../lib/prisma.js';
import { badRequest, conflict, forbidden, notFound } from '../lib/errors.js';
import { num, parseJson, r2, serialize } from '../lib/serialize.js';
import { authed, ok, type Req } from '../lib/route.js';
import { isManager } from '../lib/auth.js';
import { pageMeta, pageParams, qStr } from '../lib/pagination.js';
import { makeRef } from '../lib/refs.js';
import { lockProducts, moveStock, receiveStock } from '../lib/stock.js';
import { resolveStoreId } from '../lib/tenant.js';
import { bulkUpdate } from '../lib/bulkUpdate.js';
import { assertImeisAddedOnce, cleanImei, createUnits } from './soldUnits.js';
import { nameResolver } from '../lib/deviceNames.js';
import { learnTacs } from '../lib/tac.js';
import { removeUpload } from '../lib/uploads.js';
import { billedQuantity, lockInvoice, lockOrder, orderInvoices, orderMoney } from '../lib/orderMoney.js';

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
  /** Set on what happened to the money when a paid order was cancelled (CP-23). */
  kind?: 'cash_back' | 'supplier_credit';
}

/**
 * Size limits of an order. Every device of a line becomes an entry in memory and in the order, so a quantity without a
 * limit could stop the server for every shop. More devices of one model: several lines.
 */
const MAX_DEVICES_PER_LINE = 100;
const MAX_DEVICES_PER_ORDER = 2_000;
const MAX_PIECES_PER_LINE = 10_000;
const MAX_LINES = 100;
/** Lines saved before these limits can still be received, up to this many devices. */
const MAX_DEVICES_RECEIVED_PER_LINE = 5_000;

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
}).superRefine((i, ctx) => {
  if (i.itemType === 'unit' && i.quantityOrdered > MAX_DEVICES_PER_LINE)
    ctx.addIssue({ code: 'custom', path: ['quantityOrdered'], message: `Maximum ${MAX_DEVICES_PER_LINE} appareils par ligne : répartissez-les sur plusieurs lignes` });
  else if (i.quantityOrdered > MAX_PIECES_PER_LINE)
    ctx.addIssue({ code: 'custom', path: ['quantityOrdered'], message: `Maximum ${MAX_PIECES_PER_LINE} pièces par ligne` });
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

/** Counted before the lines are read: reading a very long list is already too much work. */
function assertLineCount(body: unknown) {
  const items = (body as { items?: unknown } | null)?.items;
  if (Array.isArray(items) && items.length > MAX_LINES) throw badRequest(`Maximum ${MAX_LINES} lignes par commande`);
}

function assertDeviceTotal(items: ItemInput[]) {
  if (items.reduce((n, i) => n + (i.itemType === 'unit' ? i.quantityOrdered : 0), 0) > MAX_DEVICES_PER_ORDER)
    throw badRequest(`Maximum ${MAX_DEVICES_PER_ORDER} appareils par commande : répartissez-les sur plusieurs commandes`);
}

function assertReceivable(item: { quantityOrdered: number }, ok: boolean) {
  if (!ok) throw badRequest(`Cette ligne compte ${item.quantityOrdered} appareils : c’est trop pour les ajouter au stock. Annulez la commande et recréez-la`);
}

/** What the column holding a line's devices can store (TEXT). */
const MAX_DETAILS_BYTES = 65_535;
const fits = (units: UnitDetail[], reserve = 0) => Buffer.byteLength(JSON.stringify(units)) + reserve <= MAX_DETAILS_BYTES;
/** Room taken by the link to the device in stock, written when it is added. */
const STOCK_LINK_BYTES = Buffer.byteLength(`,"soldUnitId":"${randomUUID()}"`);

/**
 * The devices of a line as stored. Lines made before the limits may be too long once every device has its link to the
 * stock: those already in stock then keep only what identifies them here (all the rest is on the device itself).
 */
function detailsText(item: { quantityOrdered: number }, units: UnitDetail[]) {
  if (fits(units)) return JSON.stringify(units);
  const short = units.map((u) => (u.addedToInventory ? { imei: u.imei, serialNumber: u.serialNumber, addedToInventory: true, soldUnitId: u.soldUnitId } : u));
  assertReceivable(item, fits(short));
  return JSON.stringify(short);
}

const include = { items: true } as const;

/** Device lines: a brand / model already known keeps its spelling (no duplicate model); a new one is added for next time. */
/** Order lines may only name products of this business (H-10), as invoices already check. */
async function assertOwnProducts(tenantId: string, items: { productId?: string | null }[]) {
  const ids = [...new Set(items.map((i) => i.productId).filter((id): id is string => !!id))];
  if (!ids.length) return;
  const found = new Set((await prisma.product.findMany({ where: { id: { in: ids }, tenantId }, select: { id: true } })).map((p) => p.id));
  const missing = ids.find((id) => !found.has(id));
  if (missing) throw notFound('Product', missing);
}

async function withKnownNames<T extends { brand?: string | null; model?: string | null }>(tenantId: string, items: T[]) {
  if (!items.some((i) => i.brand?.trim() && i.model?.trim())) return items;
  const nameOf = await nameResolver(prisma, tenantId);
  return items.map((i) => (i.brand?.trim() && i.model?.trim() ? { ...i, ...nameOf(i.brand, i.model) } : i));
}

async function loadOrder(tenantId: string, id: string, tx: Tx | typeof prisma = prisma) {
  const order = await tx.supplierOrder.findFirst({ where: { id, tenantId }, include });
  if (!order) throw notFound('Supplier order', id);
  return order;
}

type LoadedOrder = Awaited<ReturnType<typeof loadOrder>>;

const changing = new Map<string, Promise<unknown>>(); // order id → the last change asked for
/**
 * Changes of one order wait here for each other, not inside the database: a click repeated ten times would otherwise
 * hold ten connections, and every shop would wait for one. The order's lock still protects it from other processes.
 */
function inTurn<T>(id: string, work: () => Promise<T>): Promise<T> {
  const mine = (changing.get(id) ?? Promise.resolve()).then(work);
  const done = mine.then(
    () => undefined,
    () => undefined,
  );
  changing.set(id, done);
  void done.then(() => changing.get(id) === done && changing.delete(id));
  return mine;
}

/**
 * Changes an order in one transaction, all or nothing. The order (and the products given) are locked before anything
 * is read: two changes at the same moment (a double click, two screens) are applied one after the other, the second
 * one on what the first one left.
 */
async function changeOrder<T>(tenantId: string, id: string, change: (tx: Tx, order: LoadedOrder) => Promise<T>, productIds: string[] = []) {
  if (!(await prisma.supplierOrder.count({ where: { id, tenantId } }))) throw notFound('Supplier order', id);
  return inTurn(id, () =>
    transactionWithRetry(async (tx) => {
      await lockOrder(tx, id);
      await lockProducts(tx, tenantId, productIds);
      return change(tx, await loadOrder(tenantId, id, tx));
    }),
  );
}

/**
 * An order as the pages show it: its purchase invoice (one per order) and its money — total, paid, left to pay,
 * payment status and history — taken from the invoice once it is confirmed (see lib/orderMoney.ts).
 */
async function presentMany(tenantId: string, orders: LoadedOrder[]) {
  const ids = orders.map((o) => o.id);
  const productIds = [...new Set(orders.flatMap((o) => o.items.map((i) => i.productId).filter((id): id is string => !!id)))];
  const [suppliers, invoices, history, products] = await Promise.all([
    prisma.supplier.findMany({ where: { id: { in: [...new Set(orders.map((o) => o.supplierId))] } }, select: { id: true, name: true, phone: true } }),
    orderInvoices(tenantId, ids),
    deleteHistory(tenantId, orders),
    // Barcode and specs of the products ordered, for the purchase order sent to the supplier.
    productIds.length ? prisma.product.findMany({ where: { tenantId, id: { in: productIds } }, select: { id: true, barcode: true, variants: true } }) : [],
  ]);
  const supplierOf = new Map(suppliers.map((s) => [s.id, s]));
  const productOf = new Map(products.map((p) => [p.id, { barcode: p.barcode, variants: parseJson<Record<string, unknown> | null>(p.variants, null) }]));
  return orders.map((order) => {
    const inv = invoices.get(order.id);
    const money = orderMoney(order, inv);
    return serialize({
      ...order,
      items: order.items.map((i) => ({ ...i, product: (i.productId && productOf.get(i.productId)) || null })),
      orderTotal: order.totalAmount, // the order's own lines (the invoice may add charges or a discount)
      ...money,
      supplier: supplierOf.get(order.supplierId) ?? null,
      invoice: inv ? { id: inv.id, number: inv.number, status: inv.status } : null,
      deleteBlockedBy: deleteBlock(order, history),
    });
  });
}

/**
 * What would stop deleting each order: a confirmed invoice (it carries the debt and the payments: cancel it first), or
 * a device of the order that was sold, reserved or repaired (its sale stays in the history). Everything else can be
 * undone by the deletion (see DELETE /supplier-orders/:id).
 */
async function deleteHistory(tenantId: string, orders: { id: string; items: { unitDetails: string | null }[] }[], db: Tx | typeof prisma = prisma) {
  const orderIds = orders.map((o) => o.id);
  if (!orderIds.length) return { invoiced: new Set<string>(), sold: new Set<string>(), returned: new Set<string>() };
  const detailUnit = new Map<string, string>(); // soldUnitId → orderId
  for (const o of orders) for (const i of o.items) for (const d of parseJson<UnitDetail[]>(i.unitDetails, [])) if (d.soldUnitId) detailUnit.set(d.soldUnitId, o.id);
  const [inv, units, returns] = await Promise.all([
    db.supplierInvoice.findMany({ where: { tenantId, supplierOrderId: { in: orderIds }, status: 'confirmed' }, select: { supplierOrderId: true } }),
    db.soldUnit.findMany({
      where: { tenantId, OR: [{ supplierOrderId: { in: orderIds } }, { id: { in: [...detailUnit.keys()] } }] },
      select: { id: true, supplierOrderId: true, soldAt: true, reservedAt: true },
    }),
    db.supplierReturn.findMany({ where: { tenantId, supplierOrderId: { in: orderIds }, status: { not: 'cancelled' } }, select: { supplierOrderId: true } }),
  ]);
  const unitOrder = (u: { id: string; supplierOrderId: string | null }) => (u.supplierOrderId && orderIds.includes(u.supplierOrderId) ? u.supplierOrderId : detailUnit.get(u.id)!);
  const ids = units.map((u) => u.id);
  const [saleLines, repairs] = ids.length
    ? await Promise.all([
        db.transactionItem.findMany({ where: { soldUnitId: { in: ids } }, select: { soldUnitId: true } }),
        db.repair.findMany({ where: { tenantId, soldUnitId: { in: ids } }, select: { soldUnitId: true } }),
      ])
    : [[], []];
  const used = new Set([...saleLines, ...repairs].map((x) => x.soldUnitId));
  const sold = new Set(units.filter((u) => u.soldAt || u.reservedAt || used.has(u.id)).map(unitOrder));
  return { invoiced: new Set(inv.map((i) => i.supplierOrderId!)), sold, returned: new Set(returns.map((r) => r.supplierOrderId!)) };
}

function deleteBlock(order: { id: string }, history: { invoiced: Set<string>; sold: Set<string>; returned: Set<string> }): 'invoiced' | 'sold' | 'returned' | null {
  if (history.invoiced.has(order.id)) return 'invoiced';
  if (history.sold.has(order.id)) return 'sold';
  if (history.returned.has(order.id)) return 'returned';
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

/**
 * Brings the order's amounts in line with what was actually delivered, at the actual prices: each line's total, the
 * order total (the supplier's debt for it) and what is left to pay. Payments already made stay as they are; more paid
 * than now owed leaves a negative remainder (the supplier owes it back).
 */
async function rebill(tx: Tx, orderId: string) {
  const order = await tx.supplierOrder.findUniqueOrThrow({ where: { id: orderId }, include: { items: true } });
  const closed = !!order.closedAt;
  const lines = order.items.map((i) => ({ id: i.id, was: r2(num(i.totalCost)), now: r2(billedQuantity(i, closed) * num(i.unitCost)) }));
  const changed = lines.filter((l) => l.was !== l.now);
  if (changed.length) await bulkUpdate(tx, 'SupplierOrderItem', changed.map((l) => ({ id: l.id, set: { totalCost: l.now } })));
  const total = r2(lines.reduce((sum, l) => sum + l.now, 0));
  if (total !== r2(num(order.totalAmount))) {
    await tx.supplierOrder.update({ where: { id: orderId }, data: { totalAmount: total, amountRemaining: r2(total - num(order.amountPaid)) } });
  }
}

/** received when every product line is fully received and every device has been added to stock, or once closed. */
async function refreshStatus(tx: Tx, orderId: string) {
  const order = await tx.supplierOrder.findUniqueOrThrow({ where: { id: orderId }, include: { items: { select: { quantityReceived: true, quantityOrdered: true } } } });
  if (order.status === 'draft' || order.status === 'cancelled') return;
  const done = !!order.closedAt || order.items.every((i) => i.quantityReceived >= i.quantityOrdered);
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
    // Without `page`: every order, as before.
    if (req.query.page === undefined) {
      const orders = await prisma.supplierOrder.findMany({ where, include, orderBy: { createdAt: 'desc' } });
      return ok({ orders: await presentMany(req.auth.tenantId, orders) });
    }
    // One page of orders, with the figures that cover all of them: orders still open and what is left to pay
    // (money read as the page shows it: from the confirmed invoice when there is one), and the open orders themselves
    // (few) for "Receive all".
    const p = pageParams(req.query, 25, 200);
    const [all, pageRows, open] = await Promise.all([
      prisma.supplierOrder.findMany({ where, select: { id: true, status: true, totalAmount: true, amountPaid: true, amountRemaining: true } }),
      prisma.supplierOrder.findMany({ where, include, orderBy: [{ createdAt: 'desc' }, { id: 'asc' }], skip: p.skip, take: p.limit }),
      prisma.supplierOrder.findMany({ where: { ...where, status: { in: ['pending', 'partial'] } }, include, orderBy: [{ createdAt: 'desc' }, { id: 'asc' }] }),
    ]);
    const invoices = await orderInvoices(req.auth.tenantId, all.map((o) => o.id));
    const owed = all.filter((o) => o.status !== 'draft' && o.status !== 'cancelled');
    const totalDebt = r2(owed.reduce((s, o) => s + num(orderMoney({ ...o, payments: '[]' }, invoices.get(o.id)).amountRemaining), 0));
    const [orders, openOrders] = await Promise.all([presentMany(req.auth.tenantId, pageRows), presentMany(req.auth.tenantId, open)]);
    return ok({
      orders,
      openOrders,
      summary: { pending: all.filter((o) => ['draft', 'pending', 'partial'].includes(o.status)).length, totalDebt },
      meta: pageMeta(all.length, p),
    });
  });

  app.get('/supplier-orders/:id', async (req: Req<unknown, unknown, { id: string }>) =>
    ok({ order: await present(await loadOrder(req.auth.tenantId, req.params.id)) }),
  );

  app.post('/supplier-orders', async (req: Req<z.infer<typeof orderSchema>>, reply) => {
    assertLineCount(req.body);
    const body = orderSchema.parse(req.body);
    assertDeviceTotal(body.items);
    await assertOwnProducts(req.auth.tenantId, body.items);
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
    assertLineCount(req.body);
    const body = orderSchema.partial().parse(req.body);
    if (body.items) assertDeviceTotal(body.items);
    if (body.supplierId && !(await prisma.supplier.count({ where: { id: body.supplierId, tenantId: req.auth.tenantId } }))) throw notFound('Supplier', body.supplierId);
    if (body.items) await assertOwnProducts(req.auth.tenantId, body.items);
    if (body.items) body.items = await withKnownNames(req.auth.tenantId, body.items);
    await changeOrder(req.auth.tenantId, req.params.id, async (tx, order) => {
      if (body.items) {
        if (order.status !== 'draft') throw badRequest('Seule une commande en brouillon peut être modifiée');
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
      // Once sent, the order belongs to its supplier (CP-24): its payments and stock were recorded for that supplier.
      if (body.supplierId && body.supplierId !== order.supplierId && order.status !== 'draft') {
        throw badRequest('Le fournisseur ne peut être changé que sur une commande en brouillon');
      }
      if (body.notes !== undefined || body.supplierId) {
        await tx.supplierOrder.update({
          where: { id: order.id },
          data: { ...(body.notes !== undefined && { notes: body.notes || null }), ...(body.supplierId && { supplierId: body.supplierId }) },
        });
      }
    });
    return ok({ order: await present(await loadOrder(req.auth.tenantId, req.params.id)) });
  });

  app.post('/supplier-orders/:id/submit', async (req: Req<unknown, unknown, { id: string }>) => {
    await changeOrder(req.auth.tenantId, req.params.id, async (tx, order) => {
      if (order.status !== 'draft') throw badRequest('Cette commande a déjà été soumise');
      await tx.supplierOrder.update({ where: { id: order.id }, data: { status: 'pending', orderedAt: new Date() } });
    });
    return ok({ order: await present(await loadOrder(req.auth.tenantId, req.params.id)) });
  });

  /**
   * Cancels an order not received yet. When it was already paid (CP-23), the manager says what happens to that money:
   * "cash_back" (the supplier gave it back: it returns to the drawer) or "supplier_credit" (the supplier keeps it: it
   * stays on the supplier's account as money they owe us). Without a choice a paid order is not cancelled.
   */
  app.post('/supplier-orders/:id/cancel', async (req: Req<{ paidMoney?: string }, unknown, { id: string }>) => {
    const { paidMoney } = z.object({ paidMoney: z.enum(['cash_back', 'supplier_credit']).optional() }).parse(req.body ?? {});
    await changeOrder(req.auth.tenantId, req.params.id, async (tx, order) => {
      if (!['draft', 'pending'].includes(order.status)) throw badRequest('Seule une commande non réceptionnée peut être annulée');
      if ((await orderInvoices(req.auth.tenantId, [order.id], tx)).has(order.id)) throw badRequest('Annulez d’abord la facture de cette commande');
      const paid = r2(num(order.amountPaid));
      if (paid <= 0) {
        await tx.supplierOrder.update({ where: { id: order.id }, data: { status: 'cancelled' } });
        return;
      }
      if (!paidMoney) {
        throw badRequest(`Cette commande a déjà été payée (${paid.toFixed(2)} DH) : indiquez si le fournisseur rend l’argent en espèces ou le garde comme avoir`);
      }
      const payments = parseJson<OrderPayment[]>(order.payments, []);
      const by = { id: randomUUID(), userId: req.auth.userId, userName: userName(req), createdAt: new Date().toISOString() };
      if (paidMoney === 'cash_back') {
        payments.push({ ...by, amount: -paid, kind: 'cash_back', note: 'Rendu en espèces à l’annulation' });
        await tx.supplierOrder.update({ where: { id: order.id }, data: { status: 'cancelled', amountPaid: 0, payments: JSON.stringify(payments) } });
        await moveCaisse(tx, { tenantId: req.auth.tenantId, storeId: order.storeId, delta: paid, type: 'cash_in', reason: `Remboursement fournisseur - annulation ${order.orderNumber}`, userId: req.auth.userId });
      } else {
        // amountPaid stays: the supplier's account counts it as money they owe us (see supplierBalances).
        payments.push({ ...by, amount: 0, kind: 'supplier_credit', note: `${paid.toFixed(2)} DH gardés par le fournisseur comme avoir` });
        await tx.supplierOrder.update({ where: { id: order.id }, data: { status: 'cancelled', payments: JSON.stringify(payments) } });
      }
    });
    return ok({ order: await present(await loadOrder(req.auth.tenantId, req.params.id)) });
  });

  const receiveSchema = z.object({
    items: z
      .array(
        z.object({
          itemId: z.string(),
          quantityReceived: z.coerce.number().int().min(1).max(MAX_PIECES_PER_LINE),
          // The price actually invoiced for the line, when it is not the ordered one.
          unitCost: z.coerce.number().min(0).max(100_000_000).optional(),
          // What the screen showed as already received: a repeated or late request is refused instead of adding twice.
          expectedReceived: z.coerce.number().int().min(0).optional(),
        }),
      )
      .min(1)
      .max(1000),
    // More than ordered (the supplier sent extra): only once the user confirmed it.
    allowExtra: z.boolean().optional(),
    // Nothing more is expected: the order is closed with what came.
    close: z.boolean().optional(),
    paymentAmount: z.coerce.number().min(0).optional(),
  });
  type ReceiveLine = z.infer<typeof receiveSchema>['items'][number];

  /**
   * Receiving product lines adds stock ("purchase" movement) and updates the product cost price. The order and its
   * products are locked (see changeOrder), so two receptions at once (a double click, two screens, Receive All) can
   * never add the same pieces twice. Every line is checked before anything is written.
   *  - the quantity actually delivered may be more than ordered, once confirmed (`allowExtra`), and only together
   *    with what the screen saw as received (`expectedReceived`), so a repeated request cannot add the pieces again;
   *  - a price other than the ordered one becomes the line's price (the ordered one is kept for the history);
   *  - the ordered quantities never change: the order's amounts follow what came (see rebill).
   * An order with an invoice keeps to what was ordered: its amounts are the invoice's.
   */
  async function receiveLines(tx: Tx, req: Req, order: LoadedOrder, lines: ReceiveLine[], opts: { allowExtra?: boolean; invoiced?: boolean } = {}) {
    if (['draft', 'cancelled'].includes(order.status)) throw badRequest('Cette commande ne peut pas être réceptionnée');
    if (order.closedAt) throw badRequest('Cette commande est clôturée');
    const itemOf = new Map(order.items.map((i) => [i.id, i]));
    const added = new Map<string, number>();
    const priced = new Map<string, number>();
    for (const r of lines) {
      const item = itemOf.get(r.itemId);
      if (!item) throw notFound('Order item', r.itemId);
      if (item.itemType === 'unit') throw badRequest('Les appareils sont ajoutés au stock un par un');
      if (r.expectedReceived !== undefined && r.expectedReceived !== item.quantityReceived) {
        throw conflict(`« ${item.productName} » vient d’être réceptionné ailleurs : rechargez la commande`);
      }
      const open = item.quantityOrdered - item.quantityReceived - (added.get(item.id) ?? 0);
      if (r.quantityReceived > open) {
        if (!opts.allowExtra || r.expectedReceived === undefined) throw badRequest(`Quantité maximale pour « ${item.productName} » : ${Math.max(0, open)}`);
        if (opts.invoiced) throw badRequest('Cette commande a une facture : la quantité reçue ne peut pas dépasser la quantité commandée');
      }
      if (r.unitCost !== undefined && r2(r.unitCost) !== r2(num(item.unitCost))) {
        if (opts.invoiced) throw badRequest('Cette commande a une facture : modifiez le prix sur la facture');
        priced.set(item.id, r2(r.unitCost));
      }
      added.set(item.id, (added.get(item.id) ?? 0) + r.quantityReceived);
    }
    await bulkUpdate(
      tx,
      'SupplierOrderItem',
      [...added].map(([id, n]) => {
        const item = itemOf.get(id)!;
        const price = priced.get(id);
        return {
          id,
          set: {
            quantityReceived: item.quantityReceived + n,
            ...(price !== undefined && { unitCost: price, orderedUnitCost: num(item.orderedUnitCost ?? item.unitCost) }),
          },
        };
      }),
    );
    for (const [id, price] of priced) itemOf.get(id)!.unitCost = new Prisma.Decimal(price);
    await receiveStock(
      tx,
      req.auth.tenantId,
      lines.flatMap((r) => {
        const item = itemOf.get(r.itemId)!;
        // The line's purchase cost (and its selling price, when one was given) become the product's prices.
        const retailPrice = num(item.defaultSalePrice) > 0 ? item.defaultSalePrice : null;
        return item.productId ? [{ productId: item.productId, quantity: r.quantityReceived, costPrice: item.unitCost, retailPrice }] : [];
      }),
      { reference: order.orderNumber, notes: 'Stock received from supplier', storeId: order.storeId, userId: req.auth.userId },
    );
    await rebill(tx, order.id);
    await refreshStatus(tx, order.id);
  }

  /**
   * Closes an order with what was delivered: what is missing is no longer expected, nor owed (ordered 8, 0 came → 0).
   * The ordered quantities stay for the history. Not for an order with an invoice (its amounts are the invoice's), nor
   * one where nothing came (cancel it instead).
   */
  async function closeOrder(tx: Tx, order: LoadedOrder, invoiced: boolean) {
    if (!['pending', 'partial', 'received'].includes(order.status) || order.closedAt) throw badRequest('Cette commande ne peut pas être clôturée');
    const fresh = await tx.supplierOrder.findUniqueOrThrow({ where: { id: order.id }, include: { items: true } });
    if (fresh.items.every((i) => i.quantityReceived >= i.quantityOrdered)) return; // all came: nothing to close
    if (!fresh.items.some((i) => i.quantityReceived > 0)) throw badRequest('Rien n’a été reçu sur cette commande : annulez-la plutôt');
    if (invoiced) throw badRequest('Cette commande a une facture : ajustez la facture plutôt que de clôturer la commande');
    await tx.supplierOrder.update({ where: { id: order.id }, data: { closedAt: new Date() } });
    await rebill(tx, order.id);
    await refreshStatus(tx, order.id);
  }
  const hasInvoice = async (tx: Tx, tenantId: string, orderId: string) => (await orderInvoices(tenantId, [orderId], tx)).has(orderId);
  const productsOf = (order: LoadedOrder, itemIds = order.items.map((i) => i.id)) =>
    order.items.flatMap((i) => (i.productId && itemIds.includes(i.id) ? [i.productId] : []));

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
        const lines = open.map((i) => ({ itemId: i.id, quantityReceived: i.quantityOrdered - i.quantityReceived }));
        await changeOrder(req.auth.tenantId, order.id, (tx, now) => receiveLines(tx, req, now, lines), productsOf(order));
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
    await changeOrder(
      req.auth.tenantId,
      order.id,
      async (tx, now) => {
        const invoiced = await hasInvoice(tx, req.auth.tenantId, now.id);
        await receiveLines(tx, req, now, body.items, { allowExtra: body.allowExtra, invoiced });
        if (body.close) await closeOrder(tx, now, invoiced);
        if (body.paymentAmount) await payOrder(tx, req.auth.tenantId, order.id, body.paymentAmount, { id: req.auth.userId, name: userName(req) });
      },
      productsOf(order, body.items.map((i) => i.itemId)),
    );
    return ok({ order: await present(await loadOrder(req.auth.tenantId, order.id)) });
  });

  /** Closes the order with what was delivered so far (see closeOrder). */
  app.post('/supplier-orders/:id/close', async (req: Req<unknown, unknown, { id: string }>) => {
    await changeOrder(req.auth.tenantId, req.params.id, async (tx, order) => closeOrder(tx, order, await hasInvoice(tx, req.auth.tenantId, order.id)));
    return ok({ order: await present(await loadOrder(req.auth.tenantId, req.params.id)) });
  });

  /** Pays what is left on the order (partly or in full, as many times as needed); see payOrder. */
  app.post('/supplier-orders/:id/payment', async (req: Req<{ amount: number; note?: string; requestId?: string }, unknown, { id: string }>) => {
    const { amount, note, requestId } = z
      .object({ amount: z.coerce.number().finite().positive('Montant invalide'), note: z.string().max(500).optional(), requestId: z.string().uuid().optional() })
      .parse(req.body);
    const order = await loadOrder(req.auth.tenantId, req.params.id);
    await transactionWithRetry((tx) => payOrder(tx, req.auth.tenantId, order.id, amount, { id: req.auth.userId, name: userName(req) }, { note, requestId }));
    return ok({ order: await present(await loadOrder(req.auth.tenantId, order.id)) });
  });

  const optText = (max: number) => z.string().trim().max(max).optional().nullable().transform((v) => v || undefined);
  const optNum = (schema: z.ZodType<number, unknown>) => z.union([schema, z.null(), z.literal('')]).optional().transform((v) => (v === '' || v == null ? undefined : v));
  const unitSchema = z.object({
    imei: optText(24).transform((v) => cleanImei(v) ?? undefined),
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
    await changeOrder(req.auth.tenantId, req.params.id, async (tx, order) => {
      if (order.status === 'cancelled') throw badRequest('Commande annulée');
      const item = order.items.find((i) => i.id === req.params.itemId);
      if (!item || item.itemType !== 'unit') throw notFound('Order item', req.params.itemId);
      const current = parseJson<UnitDetail[]>(item.unitDetails, []);
      // Devices already in stock stay as they are, also when the list sent is shorter.
      const length = Math.max(Math.min(input.length, item.quantityOrdered), ...current.map((d, i) => (d.addedToInventory ? i + 1 : 0)));
      const units = Array.from({ length }, (_, i): UnitDetail => (current[i]?.addedToInventory ? current[i] : { ...input[i], addedToInventory: false }));
      const reserve = item.quantityOrdered <= MAX_DEVICES_PER_LINE ? item.quantityOrdered * STOCK_LINK_BYTES : 0;
      if (!fits(units, reserve)) throw badRequest('Trop de texte pour les appareils de cette ligne : raccourcissez les notes');
      await assertImeisFree(req.auth.tenantId, order, item.id, units, tx);
      await tx.supplierOrderItem.update({ where: { id: item.id }, data: { unitDetails: JSON.stringify(units) } });
    });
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
    // Only a device in stock blocks an IMEI (CP-25): a phone sold earlier can be bought again.
    const clash = await db.soldUnit.findFirst({ where: { tenantId, imei: { in: pending }, soldAt: null, returnedToSupplierAt: null }, select: { imei: true, brand: true, model: true } });
    if (clash) throw conflict(`L’IMEI ${clash.imei} existe déjà (${clash.brand} ${clash.model})`);
  }

  /**
   * Turns ordered devices into phones in stock (sold units): those of `pick`, for each line, that are not yet; all of
   * them or none. Rows are written many at a time, never one by one, so the largest order is added in one short
   * transaction. The order is locked (see changeOrder): a repeated click finds nothing left to add.
   */
  async function addToStock(req: Req, orderId: string, pick: (order: LoadedOrder) => { item: LoadedOrder['items'][number]; indexes?: number[] }[]) {
    const tenantId = req.auth.tenantId;
    const units = await changeOrder(tenantId, orderId, async (tx, order) => {
      if (order.status === 'cancelled') throw badRequest('Commande annulée');
      const lines = pick(order).map(({ item, indexes }) => {
        assertReceivable(item, item.quantityOrdered <= MAX_DEVICES_RECEIVED_PER_LINE); // before a list this long is built
        const details = parseJson<UnitDetail[]>(item.unitDetails, []);
        while (details.length < item.quantityOrdered) details.push({});
        const open = [...new Set(indexes ?? details.keys())].filter((i) => details[i] && !details[i].addedToInventory);
        return { item, details, open };
      });
      const todo = lines.flatMap(({ item, details, open }) => open.map((i) => ({ item, d: details[i] })));
      if (order.status === 'draft') await tx.supplierOrder.update({ where: { id: order.id }, data: { status: 'pending' } });

      const imeis = todo.flatMap(({ d }) => (d.imei ? [d.imei] : []));
      const seen = new Set<string>();
      for (const imei of imeis) {
        if (seen.has(imei)) throw conflict(`L’IMEI ${imei} est saisi deux fois dans cette commande`);
        seen.add(imei);
      }
      const taken = imeis.length ? await tx.soldUnit.findFirst({ where: { tenantId, imei: { in: imeis }, soldAt: null, returnedToSupplierAt: null }, select: { imei: true } }) : null;
      if (taken) throw conflict(`L’IMEI ${taken.imei} existe déjà en stock`);

      const created = await createUnits(
        tx,
        { tenantId, userId: req.auth.userId, storeId: order.storeId },
        todo.map(({ item, d }) => {
          const purchase = d.purchasePrice ?? num(item.unitCost);
          return {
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
            salePrice: d.salePrice ?? (item.defaultSalePrice != null ? num(item.defaultSalePrice) : purchase),
            notes: d.notes,
            supplierId: order.supplierId,
            supplierOrderId: order.id,
          };
        }),
      );
      let n = 0;
      const changed = lines.filter((l) => l.open.length).map(({ item, details, open }) => {
        for (const i of open) details[i] = { ...details[i], addedToInventory: true, soldUnitId: created[n++].id };
        return { id: item.id, set: { unitDetails: detailsText(item, details), quantityReceived: details.filter((d) => d.addedToInventory).length } };
      });
      await bulkUpdate(tx, 'SupplierOrderItem', changed);
      await refreshStatus(tx, order.id);
      await assertImeisAddedOnce(tx, tenantId, imeis);
      return created;
    });
    // Only helps to fill in the next devices: never a reason to refuse these.
    await learnTacs(tenantId, units).catch((err) => req.log.warn({ err, orderId }, 'device models not remembered'));
    return units.length;
  }

  app.post(
    '/supplier-orders/:id/items/:itemId/convert-units',
    async (req: Req<{ unitIndexes: number[] }, unknown, { id: string; itemId: string }>) => {
      const indexes = z.array(z.number().int().min(0)).max(MAX_DEVICES_RECEIVED_PER_LINE).parse(req.body?.unitIndexes ?? []);
      const converted = await addToStock(req, req.params.id, (order) => {
        const item = order.items.find((i) => i.id === req.params.itemId);
        if (!item || item.itemType !== 'unit') throw notFound('Order item', req.params.itemId);
        return [{ item, indexes }];
      });
      return ok({ converted });
    },
  );

  app.post('/supplier-orders/:id/convert-all-units', async (req: Req<unknown, unknown, { id: string }>) => {
    const converted = await addToStock(req, req.params.id, (order) => {
      const items = order.items.filter((i) => i.itemType === 'unit');
      for (const i of items) assertReceivable(i, i.quantityOrdered <= MAX_DEVICES_RECEIVED_PER_LINE);
      // Orders made before the limits.
      if (items.reduce((n, i) => n + i.quantityOrdered - i.quantityReceived, 0) > MAX_DEVICES_PER_ORDER)
        throw badRequest(`Maximum ${MAX_DEVICES_PER_ORDER} appareils à la fois : ajoutez-les au stock ligne par ligne`);
      return items.map((item) => ({ item }));
    });
    return ok({ converted });
  });

  /**
   * Deletes a supplier order (managers only), received or not, and undoes what it did, in one transaction under the
   * order's lock (a reception or payment at the same moment waits, then is checked):
   *  - products received: the quantity received leaves the stock again (an "adjustment" movement referencing the
   *    order). A product deleted since has no stock left to take back: nothing to do. Refused when the stock is now
   *    lower than what was received (part of it was sold: that sale stays in the history);
   *  - devices added to stock from it: removed, if still in stock and never sold, reserved or repaired; devices already
   *    deleted are skipped;
   *  - payments made on the order (cash): the money goes back into the drawer ("Annulation paiement fournisseur");
   *  - its invoice: a draft one is deleted with it; a cancelled one is kept (history) and no longer points to it; a
   *    confirmed one blocks the deletion (cancel it first: it carries the debt and the payments).
   * Other orders, sales, expenses and invoices are not touched.
   */
  app.delete('/supplier-orders/:id', async (req: Req<unknown, unknown, { id: string }>) => {
    if (!isManager(req.auth.roles)) throw forbidden('Seul un responsable peut supprimer une commande fournisseur');
    const tenantId = req.auth.tenantId;
    const { id } = await loadOrder(tenantId, req.params.id);
    const images = await transactionWithRetry(async (tx) => {
      await lockOrder(tx, id);
      const order = await loadOrder(tenantId, id, tx);
      const history = await deleteHistory(tenantId, [order], tx);
      if (history.invoiced.has(id)) {
        const inv = await tx.supplierInvoice.findFirst({ where: { tenantId, supplierOrderId: id, status: 'confirmed' }, select: { number: true } });
        throw badRequest(`Cette commande a la facture ${inv?.number ?? ''} : annulez d’abord la facture`);
      }
      if (history.sold.has(id)) throw badRequest('Un appareil de cette commande a déjà été vendu, réservé ou réparé : elle ne peut pas être supprimée');
      if (history.returned.has(id)) throw badRequest('Cette commande a des retours fournisseur : annulez-les d’abord');

      // Products received → out of stock again.
      for (const item of order.items.filter((i) => i.itemType !== 'unit' && i.productId && i.quantityReceived > 0)) {
        const product = await tx.product.findFirst({ where: { id: item.productId!, tenantId }, select: { id: true, name: true, stockQuantity: true } });
        if (!product) continue; // deleted since: its stock went with it
        if (product.stockQuantity < item.quantityReceived)
          throw badRequest(`« ${product.name} » : ${item.quantityReceived} reçu(s) mais ${product.stockQuantity} en stock (une partie a été vendue) : la commande ne peut pas être supprimée`);
        await moveStock(tx, {
          tenantId,
          productId: product.id,
          delta: -item.quantityReceived,
          type: 'adjustment',
          reference: order.orderNumber,
          notes: 'Commande fournisseur supprimée',
          storeId: order.storeId,
          userId: req.auth.userId,
        });
      }

      // Devices added to stock from it (still in stock, never sold: checked above) → removed.
      const detailIds = order.items.flatMap((i) => parseJson<UnitDetail[]>(i.unitDetails, []).map((d) => d.soldUnitId).filter(Boolean) as string[]);
      const units = await tx.soldUnit.findMany({ where: { tenantId, OR: [{ supplierOrderId: id }, { id: { in: detailIds } }] }, select: { id: true, imageUrl: true } });
      if (units.length) await tx.soldUnit.deleteMany({ where: { id: { in: units.map((u) => u.id) } } });

      // Cash paid on the order → back into the drawer, once.
      const paid = r2(num(order.amountPaid));
      if (paid > 0) {
        await moveCaisse(tx, { tenantId, storeId: order.storeId, delta: paid, type: 'cash_in', reason: `Annulation paiement fournisseur - ${order.orderNumber} (commande supprimée)`, userId: req.auth.userId });
      }

      // Its invoices: a draft goes with it, a cancelled one stays in the history without the link.
      await tx.supplierInvoice.deleteMany({ where: { tenantId, supplierOrderId: id, status: 'draft' } });
      await tx.supplierInvoice.updateMany({ where: { tenantId, supplierOrderId: id, status: 'cancelled' }, data: { supplierOrderId: null } });

      await tx.supplierOrder.delete({ where: { id } }); // its lines go with it (cascade)
      return units.map((u) => u.imageUrl).filter(Boolean) as string[];
    });
    for (const url of images) await removeUpload(tenantId, url);
    return ok({ deleted: true });
  });
}
