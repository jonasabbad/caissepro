import type { FastifyInstance } from 'fastify';
import { repairRefundsIn } from '../lib/profit.js';
import { prisma, Prisma } from '../lib/prisma.js';
import { badRequest, forbidden } from '../lib/errors.js';
import { num, parseJson, r2 } from '../lib/serialize.js';
import { authed, ok, type Req } from '../lib/route.js';
import { isManager, type AuthContext } from '../lib/auth.js';
import { endOfDay, pageMeta, pageParams, qStr, startOfDay } from '../lib/pagination.js';
import {
  cancelSupplierReturn,
  createReturnSchema,
  createSupplierReturn,
  loadSupplierReturn,
  outstandingOf,
  returnSource,
  settleSchema,
  settleSupplierReturn,
  type Settlement,
} from '../lib/supplierReturns.js';
import { paidShare } from '../lib/sales.js';
import { EXCHANGE_CREDIT } from '../lib/exchanges.js';

/**
 * Refund management: customer returns (sales returns, see lib/sales.ts processReturn) and supplier returns (purchase
 * returns, see lib/supplierReturns.ts), their history and totals. Customer refunds lower revenue and take back the
 * cost of what came back into stock; supplier returns only move stock value and what the supplier owes — neither is
 * ever counted twice (see docs/accounting.md).
 */

const managersOnly = (auth: AuthContext) => {
  if (!isManager(auth.roles)) throw forbidden('Accès refusé');
};

function period(q: Record<string, string>) {
  const now = new Date();
  const from = startOfDay(qStr(q.dateFrom) ?? `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-01`);
  const to = endOfDay(qStr(q.dateTo) ?? now);
  if (from > to) throw badRequest('Période invalide');
  return { from, to };
}

const fullName = (c?: { firstName: string; lastName: string | null } | null) => (c ? `${c.firstName} ${c.lastName ?? ''}`.trim() : null);

export interface RefundRow {
  id: string;
  kind: 'customer' | 'supplier';
  /** A customer's goods coming back: a plain return (refunded) or the first half of a product exchange (swapped). */
  type: 'return' | 'exchange' | 'supplier_return' | 'repair';
  /** The exchange this return belongs to, and the replacement sale it paid for. */
  exchange: { id: string; number: string; saleId: string; saleNumber: string | null } | null;
  number: string;
  date: string;
  party: string | null;
  partyId: string | null;
  source: { id: string; number: string; type: 'sale' | 'order' | 'invoice' | 'repair' } | null;
  items: string;
  quantity: number;
  amount: number;
  refunded: number;
  outstanding: number;
  method: string | null;
  status: string;
  reason: string | null;
  damaged: number;
}

/** Every return of the period, newest first, as one list. */
async function refundRows(tenantId: string, from: Date, to: Date, opts: { supplierOrderId?: string } = {}): Promise<RefundRow[]> {
  const [customerReturns, supplierReturns] = await Promise.all([
    opts.supplierOrderId
      ? []
      : prisma.transaction.findMany({
          where: { tenantId, type: 'return', createdAt: { gte: from, lte: to } },
          include: { items: true, payments: true },
          orderBy: { createdAt: 'desc' },
        }),
    prisma.supplierReturn.findMany({
      where: { tenantId, ...(opts.supplierOrderId ? { supplierOrderId: opts.supplierOrderId } : { createdAt: { gte: from, lte: to } }) },
      include: { items: true },
      orderBy: { createdAt: 'desc' },
    }),
  ]);
  const customerIds = [...new Set(customerReturns.map((t) => t.customerId).filter(Boolean))] as string[];
  const exchangeIds = [...new Set(customerReturns.map((t) => t.exchangeId).filter(Boolean))] as string[];
  const exchanges = exchangeIds.length ? await prisma.exchange.findMany({ where: { tenantId, id: { in: exchangeIds } }, select: { id: true, exchangeNumber: true, saleTransactionId: true } }) : [];
  const saleIds = [...new Set([...customerReturns.map((t) => t.originalTransactionId), ...exchanges.map((e) => e.saleTransactionId)].filter(Boolean))] as string[];
  const supplierIds = [...new Set(supplierReturns.map((r) => r.supplierId))];
  const orderIds = supplierReturns.map((r) => r.supplierOrderId).filter(Boolean) as string[];
  const invoiceIds = supplierReturns.map((r) => r.supplierInvoiceId).filter(Boolean) as string[];
  const [customers, sales, suppliers, orders, invoices] = await Promise.all([
    prisma.customer.findMany({ where: { tenantId, id: { in: customerIds } }, select: { id: true, firstName: true, lastName: true } }),
    prisma.transaction.findMany({ where: { tenantId, id: { in: saleIds } }, select: { id: true, transactionNumber: true } }),
    prisma.supplier.findMany({ where: { id: { in: supplierIds } }, select: { id: true, name: true } }),
    prisma.supplierOrder.findMany({ where: { id: { in: orderIds } }, select: { id: true, orderNumber: true } }),
    prisma.supplierInvoice.findMany({ where: { id: { in: invoiceIds } }, select: { id: true, number: true } }),
  ]);
  const byId = <T extends { id: string }>(xs: T[]) => new Map(xs.map((x) => [x.id, x]));
  const [cMap, sMap, supMap, oMap, iMap, eMap] = [byId(customers), byId(sales), byId(suppliers), byId(orders), byId(invoices), byId(exchanges)];
  const describe = (items: { productName: string; quantity: number }[]) => items.map((i) => (i.quantity > 1 ? `${i.productName} ×${i.quantity}` : i.productName)).join(', ');

  const rows: RefundRow[] = [];
  for (const t of customerReturns) {
    const sale = t.originalTransactionId ? sMap.get(t.originalTransactionId) : undefined;
    const ex = t.exchangeId ? eMap.get(t.exchangeId) : undefined;
    // Money really given back: the part of an exchange's return that paid for the replacement is not a refund.
    const money = t.payments.filter((p) => p.method !== EXCHANGE_CREDIT);
    rows.push({
      id: t.id,
      kind: 'customer',
      type: ex ? 'exchange' : 'return',
      exchange: ex ? { id: ex.id, number: ex.exchangeNumber, saleId: ex.saleTransactionId, saleNumber: sMap.get(ex.saleTransactionId)?.transactionNumber ?? null } : null,
      number: t.transactionNumber,
      date: t.createdAt.toISOString(),
      party: fullName(t.customerId ? cMap.get(t.customerId) : null),
      partyId: t.customerId,
      source: sale ? { id: sale.id, number: sale.transactionNumber, type: 'sale' } : null,
      items: describe(t.items),
      quantity: t.items.reduce((s, i) => s + i.quantity, 0),
      amount: r2(num(t.totalAmount)),
      refunded: t.status === 'cancelled' ? 0 : r2(money.reduce((s, p) => s + num(p.amount), 0)),
      outstanding: 0,
      method: money[0]?.method ?? (ex ? EXCHANGE_CREDIT : (t.payments[0]?.method ?? null)),
      status: t.status === 'cancelled' ? 'cancelled' : ex ? 'exchanged' : 'refunded',
      reason: t.returnReason,
      damaged: t.items.filter((i) => i.returnCondition === 'damaged').reduce((s, i) => s + i.quantity, 0),
    });
  }
  for (const r of supplierReturns) {
    const order = r.supplierOrderId ? oMap.get(r.supplierOrderId) : undefined;
    const invoice = r.supplierInvoiceId ? iMap.get(r.supplierInvoiceId) : undefined;
    rows.push({
      id: r.id,
      kind: 'supplier',
      type: 'supplier_return',
      exchange: null,
      number: r.number,
      date: r.createdAt.toISOString(),
      party: supMap.get(r.supplierId)?.name ?? null,
      partyId: r.supplierId,
      source: order ? { id: order.id, number: order.orderNumber, type: 'order' } : invoice ? { id: invoice.id, number: invoice.number, type: 'invoice' } : null,
      items: describe(r.items.map((i) => ({ productName: i.imei ? `${i.productName} (${i.imei})` : i.productName, quantity: i.quantity }))),
      quantity: r.items.reduce((s, i) => s + i.quantity, 0),
      amount: r2(num(r.totalValue)),
      refunded: r2(num(r.refundedAmount)),
      outstanding: outstandingOf(r),
      method: null,
      status: r.status,
      reason: r.reason,
      damaged: 0,
    });
  }
  // Money given back on repairs (the repair is the source; no goods come back).
  if (!opts.supplierOrderId) {
    const repairRefunds = await repairRefundsIn(tenantId, from, to);
    const repairCustomers = new Map(
      (await prisma.customer.findMany({ where: { tenantId, id: { in: repairRefunds.map((x) => x.repair.customerId).filter(Boolean) as string[] } }, select: { id: true, firstName: true, lastName: true } })).map((c) => [c.id, c]),
    );
    for (const x of repairRefunds) {
      rows.push({
        id: x.id,
        kind: 'customer',
        type: 'repair',
        exchange: null,
        number: x.refundNumber,
        date: x.refundedAt.toISOString(),
        party: fullName(x.repair.customerId ? repairCustomers.get(x.repair.customerId) : null),
        partyId: x.repair.customerId,
        source: { id: x.repair.id, number: x.repair.repairNumber, type: 'repair' },
        items: x.repair.deviceDescription,
        quantity: 0,
        amount: r2(num(x.amount)),
        refunded: r2(num(x.amount)),
        outstanding: 0,
        method: x.method,
        status: 'refunded',
        reason: x.reason,
        damaged: 0,
      });
    }
  }
  return rows.sort((a, b) => b.date.localeCompare(a.date));
}

/** Recent sales of the business that still have something to take back (search: receipt, product, barcode, IMEI). */
export async function returnableSales(tenantId: string, query: string | undefined) {
  const or: Prisma.TransactionWhereInput[] = [];
  if (query) {
    const [products, units] = await Promise.all([
      prisma.product.findMany({ where: { tenantId, OR: [{ barcode: query }, { sku: query }] }, select: { id: true } }),
      prisma.soldUnit.findMany({ where: { tenantId, OR: [{ imei: { contains: query } }, { serialNumber: { contains: query } }] }, select: { id: true }, take: 50 }),
    ]);
    or.push(
      { id: query },
      { transactionNumber: { contains: query } },
      { items: { some: { OR: [{ productName: { contains: query } }, { sku: { contains: query } }] } } },
    );
    if (products.length) or.push({ items: { some: { productId: { in: products.map((p) => p.id) } } } });
    if (units.length) or.push({ items: { some: { soldUnitId: { in: units.map((u) => u.id) } } } });
  }
  const sales = await prisma.transaction.findMany({
    where: { tenantId, type: { in: ['sale', 'credit', 'exchange'] }, status: { not: 'cancelled' }, ...(or.length && { OR: or }) },
    include: { items: true, payments: true },
    orderBy: { createdAt: 'desc' },
    take: 20,
  });
  const unitIds = sales.flatMap((t) => t.items.map((i) => i.soldUnitId).filter(Boolean)) as string[];
  const customerIds = sales.map((t) => t.customerId).filter(Boolean) as string[];
  const [units, customers] = await Promise.all([
    prisma.soldUnit.findMany({ where: { tenantId, id: { in: unitIds } }, select: { id: true, imei: true, serialNumber: true, soldAt: true, transactionId: true } }),
    prisma.customer.findMany({ where: { id: { in: customerIds } }, select: { id: true, firstName: true, lastName: true } }),
  ]);
  const uMap = new Map(units.map((u) => [u.id, u]));
  const cMap = new Map(customers.map((c) => [c.id, c]));
  return {
    sales: sales.map((t) => ({
      id: t.id,
      transactionNumber: t.transactionNumber,
      createdAt: t.createdAt.toISOString(),
      customerId: t.customerId,
      customerName: fullName(t.customerId ? cMap.get(t.customerId) : null),
      totalAmount: r2(num(t.totalAmount)),
      amountRemaining: r2(num(t.amountRemaining)),
      taxRate: num(t.taxRate),
      employeeId: t.employeeId,
      paymentMethods: [...new Set(t.payments.map((p) => p.method))],
      lines: t.items.map((i) => {
        const unit = i.soldUnitId ? uMap.get(i.soldUnitId) : undefined;
        // A device can be returned while it is still sold on this very sale.
        const returnable = i.soldUnitId ? (unit?.soldAt && unit.transactionId === t.id ? 1 : 0) : Math.max(0, i.quantity - i.returnedQuantity);
        return {
          transactionItemId: i.id,
          productId: i.productId,
          soldUnitId: i.soldUnitId,
          productName: i.productName,
          sku: i.sku,
          imei: unit?.imei ?? unit?.serialNumber ?? null,
          quantity: i.quantity,
          returnedQuantity: i.soldUnitId ? 1 - returnable : i.returnedQuantity,
          returnable,
          // What the customer paid per piece: the line's share of the sale total (sale discount and tax included).
          unitPaid: paidShare(num(i.totalPrice) / i.quantity, t),
        };
      }),
    })),
  };
}

export default async function refundRoutes(app: FastifyInstance) {
  authed(app);

  /**
   * Sales a customer can return goods from: found by receipt number, product name / SKU / barcode, or a device's
   * IMEI / serial number. Each line says how much can still be returned and what was paid for it.
   */
  app.get('/refunds/sales', async (req: Req<unknown, Record<string, string>>) => ok(await returnableSales(req.auth.tenantId, qStr(req.query.query))));

  /** Totals of a period. Pending supplier refunds are everything still owed to us, whatever the period. */
  app.get('/refunds/summary', async (req: Req<unknown, Record<string, string>>) => {
    managersOnly(req.auth);
    const tenantId = req.auth.tenantId;
    const { from, to } = period(req.query);
    const [customer, open, repairRefunds] = await Promise.all([
      prisma.transaction.findMany({ where: { tenantId, type: 'return', status: { not: 'cancelled' }, createdAt: { gte: from, lte: to } }, include: { payments: true, items: true } }),
      prisma.supplierReturn.findMany({ where: { tenantId, status: { not: 'cancelled' } } }),
      repairRefundsIn(tenantId, from, to),
    ]);
    const repairByMethod: Record<string, number> = {};
    for (const x of repairRefunds) repairByMethod[x.method] = r2((repairByMethod[x.method] ?? 0) + num(x.amount));
    const inPeriod = (d: Date | string) => {
      const x = new Date(d);
      return x >= from && x <= to;
    };
    // Only money: an exchange's credit applied to the replacement is not a refund.
    const byMethod: Record<string, number> = {};
    for (const t of customer) for (const p of t.payments) if (p.method !== EXCHANGE_CREDIT) byMethod[p.method] = r2((byMethod[p.method] ?? 0) + num(p.amount));
    const supplierInPeriod = open.filter((r) => inPeriod(r.createdAt));
    let received = 0;
    let credited = 0;
    let replaced = 0;
    for (const r of open) {
      for (const s of parseJson<Settlement[]>(r.settlements, [])) {
        if (!inPeriod(s.at)) continue;
        if (s.kind === 'refund') received += s.amount;
        else if (s.kind === 'credit_note') credited += s.amount;
        else replaced += s.amount;
      }
    }
    const pending = open.filter((r) => outstandingOf(r) > 0);
    const customerTotal = r2(Object.values(byMethod).reduce((s, v) => s + v, 0));
    const swapped = customer.filter((t) => t.exchangeId);
    return ok({
      period: { from: from.toISOString(), to: to.toISOString() },
      customer: {
        count: customer.length - swapped.length,
        exchanges: swapped.length,
        // Value of the items swapped in exchanges (credited to their replacements, not paid back).
        exchangeCredit: r2(customer.reduce((s, t) => s + t.payments.filter((p) => p.method === EXCHANGE_CREDIT).reduce((a, p) => a + num(p.amount), 0), 0)),
        refunded: customerTotal,
        byMethod,
        items: customer.reduce((s, t) => s + t.items.reduce((a, i) => a + i.quantity, 0), 0),
        damagedItems: customer.reduce((s, t) => s + t.items.filter((i) => i.returnCondition === 'damaged').reduce((a, i) => a + i.quantity, 0), 0),
      },
      repairs: { count: repairRefunds.length, refunded: r2(repairRefunds.reduce((s, x) => s + num(x.amount), 0)), byMethod: repairByMethod },
      supplier: {
        count: supplierInPeriod.length,
        value: r2(supplierInPeriod.reduce((s, r) => s + num(r.totalValue), 0)),
        refundsReceived: r2(received),
        creditNotes: r2(credited),
        replaced: r2(replaced),
      },
      pending: { count: pending.length, amount: r2(pending.reduce((s, r) => s + outstandingOf(r), 0)) },
    });
  });

  /** Return history: customer and supplier returns together, with search, kind and status filters and pages. */
  app.get('/refunds', async (req: Req<unknown, Record<string, string>>) => {
    managersOnly(req.auth);
    const { from, to } = period(req.query);
    const kind = qStr(req.query.kind);
    const status = qStr(req.query.status);
    const query = qStr(req.query.query)?.toLowerCase();
    const page = pageParams(req.query, 25);
    const rows = (await refundRows(req.auth.tenantId, from, to, { supplierOrderId: qStr(req.query.supplierOrderId) })).filter(
      (r) =>
        (!kind || r.kind === kind || r.type === kind) &&
        (!status || (status === 'open' ? r.outstanding > 0 : r.status === status)) &&
        (!query || `${r.number} ${r.exchange?.number ?? ''} ${r.party ?? ''} ${r.source?.number ?? ''} ${r.items} ${r.reason ?? ''}`.toLowerCase().includes(query)),
    );
    return ok({
      rows: rows.slice(page.skip, page.skip + page.limit),
      totals: { amount: r2(rows.reduce((s, r) => s + r.amount, 0)), outstanding: r2(rows.reduce((s, r) => s + r.outstanding, 0)) },
      meta: pageMeta(rows.length, page),
    });
  });

  /** Purchases goods can be returned from: received orders and confirmed invoices, by number or supplier. */
  app.get('/supplier-returns/sources', async (req: Req<unknown, Record<string, string>>) => {
    managersOnly(req.auth);
    const tenantId = req.auth.tenantId;
    const query = qStr(req.query.query);
    const suppliers = query ? await prisma.supplier.findMany({ where: { tenantId, name: { contains: query } }, select: { id: true } }) : [];
    const supplierIds = suppliers.map((s) => s.id);
    const [orders, invoices] = await Promise.all([
      prisma.supplierOrder.findMany({
        where: {
          tenantId,
          status: { in: ['partial', 'received'] },
          ...(query && { OR: [{ orderNumber: { contains: query } }, { supplierId: { in: supplierIds } }] }),
        },
        orderBy: { orderedAt: 'desc' },
        take: 15,
      }),
      prisma.supplierInvoice.findMany({
        where: {
          tenantId,
          status: 'confirmed',
          supplierOrderId: null,
          ...(query && { OR: [{ number: { contains: query } }, { supplierRef: { contains: query } }, { supplierId: { in: supplierIds } }] }),
        },
        orderBy: { invoiceDate: 'desc' },
        take: 15,
      }),
    ]);
    const names = new Map(
      (await prisma.supplier.findMany({ where: { id: { in: [...orders.map((o) => o.supplierId), ...invoices.map((i) => i.supplierId)] } }, select: { id: true, name: true } })).map((s) => [s.id, s.name]),
    );
    const sources = [
      ...orders.map((o) => ({ type: 'order' as const, id: o.id, number: o.orderNumber, supplierName: names.get(o.supplierId) ?? null, date: o.orderedAt.toISOString(), total: r2(num(o.totalAmount)) })),
      ...invoices.map((i) => ({ type: 'invoice' as const, id: i.id, number: i.supplierRef ? `${i.number} (${i.supplierRef})` : i.number, supplierName: names.get(i.supplierId) ?? null, date: i.invoiceDate.toISOString(), total: r2(num(i.total)) })),
    ].sort((a, b) => b.date.localeCompare(a.date));
    return ok({ sources });
  });

  app.get('/supplier-returns/source', async (req: Req<unknown, Record<string, string>>) => {
    managersOnly(req.auth);
    const orderId = qStr(req.query.orderId);
    const invoiceId = qStr(req.query.invoiceId);
    if (!orderId && !invoiceId) throw badRequest('Commande ou facture requise');
    return ok({ source: await returnSource(req.auth.tenantId, { orderId, invoiceId }) });
  });

  app.post('/supplier-returns', async (req: Req, reply) => {
    managersOnly(req.auth);
    const created = await createSupplierReturn(req.auth, createReturnSchema.parse(req.body));
    reply.code(201);
    return ok({ supplierReturn: await loadSupplierReturn(req.auth.tenantId, created.id) });
  });

  app.get('/supplier-returns/:id', async (req: Req<unknown, unknown, { id: string }>) => {
    managersOnly(req.auth);
    return ok({ supplierReturn: await loadSupplierReturn(req.auth.tenantId, req.params.id) });
  });

  app.post('/supplier-returns/:id/settle', async (req: Req<unknown, unknown, { id: string }>) => {
    managersOnly(req.auth);
    await settleSupplierReturn(req.auth, req.params.id, settleSchema.parse(req.body));
    return ok({ supplierReturn: await loadSupplierReturn(req.auth.tenantId, req.params.id) });
  });

  app.post('/supplier-returns/:id/cancel', async (req: Req<{ reason?: string }, unknown, { id: string }>) => {
    managersOnly(req.auth);
    await cancelSupplierReturn(req.auth, req.params.id, req.body?.reason);
    return ok({ supplierReturn: await loadSupplierReturn(req.auth.tenantId, req.params.id) });
  });
}
