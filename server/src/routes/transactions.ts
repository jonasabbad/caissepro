import type { FastifyInstance } from 'fastify';
import { csvCell } from '../lib/csv.js';
import { z } from 'zod';
import { prisma, Prisma, transactionWithRetry } from '../lib/prisma.js';
import { badRequest, forbidden, notFound } from '../lib/errors.js';
import { actsAsManager, isManager } from '../lib/auth.js';
import { changeHistory, logChange } from '../lib/changeLog.js';
import { seesMoney } from '../lib/moneyVisibility.js';
import { num, parseJson, r2, serialize } from '../lib/serialize.js';
import { authed, ok, type Req } from '../lib/route.js';
import { dateRange, pageMeta, pageParams, qStr } from '../lib/pagination.js';
import { addTransactionPayment, lockSales, paymentSchema } from '../lib/sales.js';
import { moveStock } from '../lib/stock.js';
import { moveCaisse } from '../lib/caisse.js';

const PERSON = { id: true, firstName: true, lastName: true, phone: true, email: true } as const;
const USER = { id: true, firstName: true, lastName: true, email: true } as const;

/**
 * Product exchange links of some sales records: for a record that is half of an exchange, the exchange (number, its
 * role — the items brought back or the replacement sale —, the original sale and the other half); for an original
 * sale, the exchanges made from it.
 */
export async function exchangeLinks(tenantId: string, rows: { id: string; exchangeId: string | null }[]) {
  const ids = rows.map((r) => r.id);
  const exchanges = await prisma.exchange.findMany({
    where: { tenantId, OR: [{ id: { in: rows.map((r) => r.exchangeId).filter(Boolean) as string[] } }, { originalTransactionId: { in: ids } }] },
    select: { id: true, exchangeNumber: true, originalTransactionId: true, returnTransactionId: true, saleTransactionId: true, balance: true, createdAt: true },
  });
  const numbers = new Map(
    (
      await prisma.transaction.findMany({
        where: { tenantId, id: { in: [...new Set(exchanges.flatMap((e) => [e.originalTransactionId, e.returnTransactionId, e.saleTransactionId]))] } },
        select: { id: true, transactionNumber: true },
      })
    ).map((t) => [t.id, t.transactionNumber]),
  );
  const link = (e: (typeof exchanges)[number]) => ({
    id: e.id,
    number: e.exchangeNumber,
    balance: r2(num(e.balance)),
    createdAt: e.createdAt.toISOString(),
    original: { id: e.originalTransactionId, number: numbers.get(e.originalTransactionId) ?? null },
    returned: { id: e.returnTransactionId, number: numbers.get(e.returnTransactionId) ?? null },
    replacement: { id: e.saleTransactionId, number: numbers.get(e.saleTransactionId) ?? null },
  });
  const out = new Map<string, { exchange: (ReturnType<typeof link> & { role: 'returned' | 'replacement' }) | null; exchangesFrom: ReturnType<typeof link>[] }>();
  for (const r of rows) {
    const own = r.exchangeId ? exchanges.find((e) => e.id === r.exchangeId) : undefined;
    out.set(r.id, {
      exchange: own ? { ...link(own), role: own.returnTransactionId === r.id ? 'returned' : 'replacement' } : null,
      exchangesFrom: exchanges.filter((e) => e.originalTransactionId === r.id).map(link),
    });
  }
  return out;
}

/** Transaction with customer, cashier, seller, items (+ phone details) and payments. */
export async function loadTransaction(tenantId: string, id: string) {
  const t = await prisma.transaction.findFirst({ where: { id, tenantId }, include: { items: true, payments: { orderBy: { receivedAt: 'asc' } } } });
  if (!t) throw notFound('Transaction', id);
  const [customer, cashier, employee, store, units] = await Promise.all([
    // Linked records are read within the business only, whatever id the row holds.
    t.customerId ? prisma.customer.findFirst({ where: { id: t.customerId, tenantId }, select: PERSON }) : null,
    t.cashierId ? prisma.user.findFirst({ where: { id: t.cashierId, tenantId }, select: USER }) : null,
    t.employeeId ? prisma.employee.findFirst({ where: { id: t.employeeId, tenantId }, select: { id: true, firstName: true, lastName: true } }) : null,
    t.storeId ? prisma.store.findFirst({ where: { id: t.storeId, tenantId } }) : null,
    prisma.soldUnit.findMany({ where: { tenantId, id: { in: t.items.map((i) => i.soldUnitId).filter(Boolean) as string[] } } }),
  ]);
  const unitById = new Map(units.map((u) => [u.id, u]));
  const [links, original] = await Promise.all([
    exchangeLinks(tenantId, [t]).then((m) => m.get(t.id)!),
    t.originalTransactionId ? prisma.transaction.findFirst({ where: { id: t.originalTransactionId, tenantId }, select: { transactionNumber: true } }) : null,
  ]);
  return serialize({
    ...t,
    ...links,
    originalNumber: original?.transactionNumber ?? null,
    customer,
    cashier,
    employee,
    store,
    items: t.items.map((i) => ({ ...i, soldUnit: i.soldUnitId ? (unitById.get(i.soldUnitId) ?? null) : null, product: null })),
  });
}

export default async function transactionRoutes(app: FastifyInstance) {
  authed(app);

  function listWhere(q: Record<string, string>, tenantId: string): Prisma.TransactionWhereInput {
    const query = qStr(q.query);
    const created = dateRange(q.startDate ?? q.dateFrom, q.endDate ?? q.dateTo);
    return {
      tenantId,
      ...(qStr(q.customerId) ? { customerId: q.customerId } : {}),
      // "product_exchange": both halves of product exchanges; "return": plain customer returns only.
      ...(q.type === 'product_exchange' ? { exchangeId: { not: null } } : q.type === 'return' ? { type: 'return', exchangeId: null } : qStr(q.type) ? { type: q.type } : {}),
      ...(qStr(q.status) ? { status: q.status } : {}),
      ...(created ? { createdAt: created } : {}),
      // One look-up in the sale's lines for both the name and the SKU (two separate ones doubled the work).
      ...(query ? { OR: [{ transactionNumber: { contains: query } }, { items: { some: { OR: [{ productName: { contains: query } }, { sku: { contains: query } }] } } }] } : {}),
    };
  }

  app.get('/transactions', async (req: Req<unknown, Record<string, string>>) => {
    const p = pageParams(req.query, 20);
    const where = listWhere(req.query, req.auth.tenantId);
    const [total, rows] = await Promise.all([
      prisma.transaction.count({ where }),
      prisma.transaction.findMany({ where, include: { items: true, payments: true }, orderBy: { createdAt: 'desc' }, skip: p.skip, take: p.limit }),
    ]);
    const customerIds = [...new Set(rows.map((r) => r.customerId).filter(Boolean))] as string[];
    const employeeIds = [...new Set(rows.map((r) => r.employeeId).filter(Boolean))] as string[];
    const [customers, employees] = await Promise.all([
      prisma.customer.findMany({ where: { id: { in: customerIds } }, select: PERSON }),
      prisma.employee.findMany({ where: { id: { in: employeeIds } }, select: { id: true, firstName: true, lastName: true } }),
    ]);
    const c = new Map(customers.map((x) => [x.id, x]));
    const e = new Map(employees.map((x) => [x.id, x]));
    const links = await exchangeLinks(req.auth.tenantId, rows.filter((r) => r.exchangeId));
    return ok({
      transactions: serialize(
        rows.map((r) => ({
          ...r,
          exchange: links.get(r.id)?.exchange ?? null,
          customer: r.customerId ? (c.get(r.customerId) ?? null) : null,
          employee: r.employeeId ? (e.get(r.employeeId) ?? null) : null,
        })),
      ),
      meta: pageMeta(total, p),
    });
  });

  /** CSV export (semicolon separated, UTF-8 with BOM so Excel opens accents correctly). */
  app.get('/transactions/export', async (req: Req<unknown, Record<string, string>>, reply) => {
    const rows = await prisma.transaction.findMany({
      where: listWhere(req.query, req.auth.tenantId),
      include: { items: true, payments: true },
      orderBy: { createdAt: 'desc' },
    });
    const customers = new Map(
      (await prisma.customer.findMany({ where: { id: { in: rows.map((r) => r.customerId).filter(Boolean) as string[] } } })).map((x) => [x.id, x]),
    );
    const esc = (v: unknown) => csvCell(v, true); // CP-29: no formulas from customer or product names
    // The profit column only for accounts allowed to see it.
    const money = seesMoney(req);
    const header = ['Numéro', 'Date', 'Type', 'Statut', 'Client', 'Articles', 'Sous-total', 'TVA', 'Remise', 'Total', 'Payé', 'Reste', ...(money ? ['Profit'] : []), 'Paiement'];
    const lines = rows.map((r) => {
      const cust = r.customerId ? customers.get(r.customerId) : null;
      return [
        r.transactionNumber,
        r.createdAt.toISOString().replace('T', ' ').slice(0, 16),
        r.exchangeId ? 'product_exchange' : r.type,
        r.status,
        cust ? `${cust.firstName} ${cust.lastName}`.trim() : '',
        r.items.map((i) => `${i.quantity}x ${i.productName}`).join(' | '),
        num(r.subtotal).toFixed(2),
        num(r.taxAmount).toFixed(2),
        num(r.discountAmount).toFixed(2),
        num(r.totalAmount).toFixed(2),
        num(r.amountPaid).toFixed(2),
        num(r.amountRemaining).toFixed(2),
        ...(money ? [num(r.totalProfit).toFixed(2)] : []),
        [...new Set(r.payments.map((p) => p.method))].join('/'),
      ]
        .map(esc)
        .join(';');
    });
    reply.header('content-type', 'text/csv; charset=utf-8');
    reply.header('content-disposition', `attachment; filename="transactions-${new Date().toISOString().slice(0, 10)}.csv"`);
    return '﻿' + [header.map(esc).join(';'), ...lines].join('\r\n');
  });

  /** Sold product lines that can still be returned (POS return mode). Phones are listed from sold units. */
  app.get('/transactions/sold-items', async (req: Req<unknown, Record<string, string>>) => {
    const p = pageParams(req.query, 50);
    const query = qStr(req.query.query);
    const where: Prisma.TransactionItemWhereInput = {
      soldUnitId: null,
      productId: { not: null },
      transaction: { tenantId: req.auth.tenantId, type: { in: ['sale', 'credit', 'exchange'] }, status: { not: 'cancelled' } },
      ...(query
        ? { OR: [{ productName: { contains: query } }, { sku: { contains: query } }, { transaction: { transactionNumber: { contains: query } } }] }
        : {}),
    };
    const rows = await prisma.transactionItem.findMany({ where, include: { transaction: true }, orderBy: { transaction: { createdAt: 'desc' } }, take: 500 });
    const open = rows.filter((r) => r.quantity - r.returnedQuantity > 0);
    const customers = new Map(
      (await prisma.customer.findMany({ where: { id: { in: open.map((r) => r.transaction.customerId).filter(Boolean) as string[] } } })).map((x) => [x.id, x]),
    );
    const page = open.slice(p.skip, p.skip + p.limit);
    return ok({
      items: page.map((r) => {
        const qty = r.quantity - r.returnedQuantity;
        const cust = r.transaction.customerId ? customers.get(r.transaction.customerId) : null;
        return {
          transactionItemId: r.id,
          transactionId: r.transactionId,
          transactionNumber: r.transaction.transactionNumber,
          productId: r.productId,
          productName: r.productName,
          sku: r.sku,
          quantity: qty,
          unitPrice: num(r.unitPrice),
          totalPrice: r2((num(r.totalPrice) / r.quantity) * qty),
          saleRemaining: r2(num(r.transaction.amountRemaining)), // what is still owed on it: a return lowers it first
          customerId: r.transaction.customerId,
          customerName: cust ? `${cust.firstName} ${cust.lastName}`.trim() : null,
          soldAt: r.transaction.createdAt.toISOString(),
        };
      }),
      meta: pageMeta(open.length, p),
    });
  });

  app.get('/transactions/:id', async (req: Req<unknown, unknown, { id: string }>) => {
    const transaction = await loadTransaction(req.auth.tenantId, req.params.id);
    const tradeInUnit = await prisma.soldUnit.findFirst({ where: { tradeInTransactionId: req.params.id } });
    let tradeIn = null;
    if (tradeInUnit) {
      const from = tradeInUnit.tradeInFromCustomerId
        ? await prisma.customer.findUnique({ where: { id: tradeInUnit.tradeInFromCustomerId }, select: PERSON })
        : null;
      tradeIn = serialize({ ...tradeInUnit, tradeInFromCustomer: from });
    }
    return ok({ transaction, tradeInUnit: tradeIn });
  });

  app.post('/transactions/:id/payment', async (req: Req<z.infer<typeof paymentSchema>, unknown, { id: string }>, reply) => {
    const body = paymentSchema.parse(req.body);
    if (body.method !== 'cash' && !body.reference) throw badRequest('Référence requise pour ce mode de paiement');
    const { cashIn } = await addTransactionPayment(req.auth, req.params.id, body);
    if (cashIn > 0) reply.header('x-cash-drawer', 'open');
    return ok({ transaction: await loadTransaction(req.auth.tenantId, req.params.id) });
  });

  /**
   * Cancelling a sale puts goods back in stock, phones back in inventory and takes the cash back out. The sale is
   * locked, then read: a return or another cancellation at the same moment waits, and then sees this one is done.
   * Managers and admins only: a cashier must never be able to undo a recorded sale.
   */
  app.post('/transactions/:id/cancel', async (req: Req<{ reason?: string }, unknown, { id: string }>) => {
    if (!isManager(req.auth.roles)) throw forbidden('Seul un responsable peut annuler une vente');
    const refund = await transactionWithRetry(async (tx) => {
      await lockSales(tx, req.auth.tenantId, [req.params.id]);
      const t = await tx.transaction.findFirst({ where: { id: req.params.id, tenantId: req.auth.tenantId }, include: { items: true, payments: true } });
      if (!t) throw notFound('Transaction', req.params.id);
      if (t.status === 'cancelled') throw badRequest('Transaction déjà annulée');
      if (t.type === 'return') throw badRequest("Un retour ne peut pas être annulé");
      // Half of a product exchange: undoing it alone would leave the other half (and the swapped items) wrong.
      if (t.exchangeId) throw badRequest('Cette vente fait partie d’un échange : elle ne peut pas être annulée seule');
      // Its refunds already gave part of the money back: cancelling would refund it a second time.
      if (t.items.some((i) => i.returnedQuantity > 0)) throw badRequest('Cette vente a des retours : elle ne peut plus être annulée');
      for (const item of t.items) {
        if (item.soldUnitId) {
          // Only what this very sale did to the device: since then it may be sold or reserved for someone else.
          const unit = { id: item.soldUnitId, tenantId: req.auth.tenantId };
          await tx.soldUnit.updateMany({ where: { ...unit, transactionId: t.id }, data: { soldAt: null, transactionId: null, customerId: null, warrantyExpiresAt: null } });
          await tx.soldUnit.updateMany({
            where: { ...unit, reservationTransactionId: t.id },
            data: { reservedAt: null, reservedByCustomerId: null, reservationDeposit: null, reservationTransactionId: null },
          });
        } else if (item.productId && t.type !== 'reservation') {
          const qty = item.quantity - item.returnedQuantity;
          if (qty > 0) {
            await moveStock(tx, {
              tenantId: req.auth.tenantId,
              productId: item.productId,
              delta: qty,
              type: 'return',
              reference: t.transactionNumber,
              notes: 'Annulation de vente',
              storeId: t.storeId,
              userId: req.auth.userId,
            });
          }
        }
      }
      // Everything paid on the sale is given back (CP-19): at the till and on the sale's page, and also the debt
      // payments made from the customer's page that went to this sale. The cash leaves the drawer; the other methods
      // are listed for the manager to give back (card, transfer, cheque).
      const byMethod: Record<string, number> = {};
      const add = (method: string, amount: number) => (byMethod[method] = r2((byMethod[method] ?? 0) + amount));
      for (const p of t.payments) if (num(p.amount) > 0) add(p.method, num(p.amount));
      if (t.customerId) {
        const debtPayments = await tx.customerPayment.findMany({ where: { tenantId: req.auth.tenantId, customerId: t.customerId, amount: { gt: 0 }, allocations: { contains: t.id } } });
        for (const cp of debtPayments) {
          for (const a of parseJson<{ transactionId: string; amount: number }[]>(cp.allocations, [])) if (a.transactionId === t.id && num(a.amount) > 0) add(cp.method, num(a.amount));
        }
      }
      const cash = byMethod.cash ?? 0;
      if (cash > 0) {
        await moveCaisse(tx, { tenantId: req.auth.tenantId, storeId: t.storeId, delta: -cash, type: 'return_refund', reason: `Annulation - ${t.transactionNumber}`, transactionId: t.id, transactionNumber: t.transactionNumber, userId: req.auth.userId });
      }
      await tx.transaction.update({
        where: { id: t.id },
        data: { status: 'cancelled', cancelReason: req.body?.reason ?? null, cancelledAt: new Date(), amountRemaining: 0 },
      });
      return { total: r2(Object.values(byMethod).reduce((s, v) => s + v, 0)), byMethod };
    });
    return ok({ transaction: await loadTransaction(req.auth.tenantId, req.params.id), refund });
  });

  /** Corrections limited to notes and the seller/customer attribution (amounts are never rewritten). */
  app.patch('/transactions/:id/correct', async (req: Req<{ notes?: string; employeeId?: string | null; customerId?: string | null }, unknown, { id: string }>) => {
    const t = await prisma.transaction.findFirst({ where: { id: req.params.id, tenantId: req.auth.tenantId } });
    if (!t) throw notFound('Transaction', req.params.id);
    const body = z.object({ notes: z.string().optional(), employeeId: z.string().nullable().optional(), customerId: z.string().nullable().optional() }).parse(req.body ?? {});
    // Only a customer / seller of this business can be attached (no pointing a sale at another business's records).
    if (body.customerId && !(await prisma.customer.count({ where: { id: body.customerId, tenantId: req.auth.tenantId } }))) throw notFound('Customer', body.customerId);
    if (body.employeeId && !(await prisma.employee.count({ where: { id: body.employeeId, tenantId: req.auth.tenantId } }))) throw badRequest('Vendeur introuvable');
    // Who sold it and to whom count in commissions and customer debts: only a manager re-attributes a sale.
    const changed = (['notes', 'employeeId', 'customerId'] as const).filter((f) => body[f] !== undefined && (body[f] ?? null) !== (t[f] ?? null));
    if (changed.some((f) => f !== 'notes') && !actsAsManager(req.auth)) {
      throw forbidden('Seul un responsable peut changer le client ou le vendeur d’une vente', 'MANAGER_REQUIRED');
    }
    await prisma.$transaction(async (tx) => {
      await tx.transaction.update({ where: { id: t.id }, data: body });
      for (const f of changed) await logChange(tx, req, { entityType: 'transaction', entityId: t.id, action: 'correct', field: f, oldValue: t[f], newValue: body[f] });
    });
    return ok({ transaction: await loadTransaction(req.auth.tenantId, t.id) });
  });

  /** Who changed the notes, the customer or the seller of a sale, and when (managers). */
  app.get('/transactions/:id/history', async (req: Req<unknown, unknown, { id: string }>) => {
    const t = await prisma.transaction.findFirst({ where: { id: req.params.id, tenantId: req.auth.tenantId }, select: { id: true } });
    if (!t) throw notFound('Transaction', req.params.id);
    return ok({ history: await changeHistory(req, 'transaction', t.id) });
  });

  /** Plain-text receipt (the app renders printable receipts itself; this endpoint serves integrations). */
  app.get('/transactions/:id/receipt', async (req: Req<unknown, unknown, { id: string }>, reply) => {
    const t = await loadTransaction(req.auth.tenantId, req.params.id);
    const lines = [
      `Reçu N° ${t.transactionNumber}`,
      new Date(t.createdAt).toLocaleString('fr-MA'),
      '',
      ...t.items.map((i: any) => `${i.quantity} x ${i.productName}  ${i.totalPrice} DH`),
      '',
      `TOTAL: ${t.totalAmount} DH`,
      `Payé: ${t.amountPaid} DH`,
    ];
    reply.header('content-type', 'text/plain; charset=utf-8');
    return lines.join('\n');
  });
}
