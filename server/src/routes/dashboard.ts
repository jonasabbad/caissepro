import type { FastifyInstance } from 'fastify';
import { prisma, Prisma } from '../lib/prisma.js';
import { num, r2, serialize } from '../lib/serialize.js';
import { authed, ok, type Req } from '../lib/route.js';
import { endOfDay, isoDay, qStr, startOfDay } from '../lib/pagination.js';
import { customerStats, customersWithPossibleDebt } from './customers.js';
import { supplierStats } from './suppliers.js';
import { businessPnl, repairsPnl, salesPnl } from '../lib/profit.js';

/**
 * Revenue-bearing transactions: sales, credit sales and trade-ins, plus reservations once fully paid.
 * Returns are kept apart: their (negative) profit is what was given back.
 */
export const revenueWhere = (tenantId: string, from: Date, to: Date, storeId?: string | null): Prisma.TransactionWhereInput => ({
  tenantId,
  createdAt: { gte: from, lte: to },
  status: { not: 'cancelled' },
  OR: [{ type: { in: ['sale', 'credit', 'exchange'] } }, { type: 'reservation', status: 'completed' }],
  ...(storeId && { storeId }),
});
const returnsWhere = (tenantId: string, from: Date, to: Date, storeId?: string | null): Prisma.TransactionWhereInput => ({
  tenantId,
  type: 'return',
  status: { not: 'cancelled' },
  createdAt: { gte: from, lte: to },
  ...(storeId && { storeId }),
});

/** Today unless a start/end date is given; the "previous" period has the same length and ends just before. */
function period(q: Record<string, string>) {
  const today = isoDay(new Date());
  const from = startOfDay(qStr(q.startDate) ?? today);
  const to = endOfDay(qStr(q.endDate) ?? qStr(q.startDate) ?? today);
  const len = to.getTime() - from.getTime() + 1;
  return { from, to, prevFrom: new Date(from.getTime() - len), prevTo: new Date(from.getTime() - 1) };
}

/** Trend/top windows: the selected range when it spans several days, otherwise the last `days` days. */
function window(q: Record<string, string>, defaultDays = 30) {
  const p = period(q);
  const spanDays = Math.round((p.to.getTime() - p.from.getTime()) / 86_400_000);
  if (qStr(q.startDate) && spanDays >= 1) return { from: p.from, to: p.to };
  const days = Math.max(1, Math.min(366, Number(q.days) || defaultDays));
  const to = endOfDay(qStr(q.endDate) ?? isoDay(new Date()));
  const from = startOfDay(new Date(to.getTime() - (days - 1) * 86_400_000));
  return { from, to };
}

const pct = (cur: number, prev: number) => (prev === 0 ? (cur === 0 ? 0 : 100) : r2(((cur - prev) / Math.abs(prev)) * 100));

/** Sales of the period without the value carried over by product exchanges (not new money), and the sales profit. */
async function salesAndProfit(tenantId: string, from: Date, to: Date, storeId?: string | null) {
  const s = await salesPnl(tenantId, from, to, storeId);
  return { sales: s.revenue, count: s.count, profit: s.grossProfit };
}

export default async function dashboardRoutes(app: FastifyInstance) {
  authed(app);

  app.get('/dashboard/kpis', async (req: Req<unknown, Record<string, string>>) => {
    const t = req.auth.tenantId;
    const storeId = qStr(req.query.storeId);
    const p = period(req.query);
    const [cur, prev, pnl, prevPnl, customers, suppliers, debtPayments, newCustomers, collected] = await Promise.all([
      salesAndProfit(t, p.from, p.to, storeId),
      salesAndProfit(t, p.prevFrom, p.prevTo, storeId),
      businessPnl(t, p.from, p.to, storeId),
      businessPnl(t, p.prevFrom, p.prevTo, storeId),
      customersWithPossibleDebt(t),
      prisma.supplier.findMany({ where: { tenantId: t }, select: { id: true } }),
      prisma.customerPayment.aggregate({ where: { tenantId: t, createdAt: { gte: p.from, lte: p.to } }, _sum: { amount: true }, _count: true }),
      prisma.customer.count({ where: { tenantId: t, createdAt: { gte: p.from, lte: p.to } } }),
      // The value of an exchanged item applied to its replacement is not money received.
      prisma.payment.aggregate({ where: { method: { not: 'exchange' }, transaction: { tenantId: t, ...(storeId && { storeId }) }, receivedAt: { gte: p.from, lte: p.to } }, _sum: { amount: true } }),
    ]);
    const cStats = [...(await customerStats(t, customers)).values()].filter((s: any) => s.balance < 0);
    const sStats = [...(await supplierStats(t, suppliers.map((s) => s.id))).values()].filter((s) => s.balance < 0);
    return ok({
      kpis: {
        dailySales: { total: cur.sales, count: cur.count, comparison: pct(cur.sales, prev.sales) },
        // Net profit of the whole business: sales margin + realized repair profit (see lib/profit.ts).
        realProfit: { total: pnl.totals.netProfit, margin: pnl.totals.margin, comparison: pct(pnl.totals.netProfit, prevPnl.totals.netProfit) },
        repairs: { revenue: pnl.repairs.revenue, profit: pnl.repairs.profit, count: pnl.repairs.count, comparison: pct(pnl.repairs.profit, prevPnl.repairs.profit) },
        profitBreakdown: pnl,
        customerDebt: { total: r2(cStats.reduce((s: number, c: any) => s - c.balance, 0)), count: cStats.length, overdue: 0 },
        supplierDebt: { total: r2(sStats.reduce((s, x) => s - x.balance, 0)), count: sStats.length, overdue: r2(sStats.reduce((s, x) => s + x.overdue, 0)) },
        debtPayments: { total: r2(num(debtPayments._sum.amount)), count: debtPayments._count },
        newCustomersToday: newCustomers,
        totalAmountCollected: r2(num(collected._sum?.amount) + num(debtPayments._sum.amount)),
      },
    });
  });

  app.get('/dashboard/sales-trend', async (req: Req<unknown, Record<string, string>>) => {
    const w = window(req.query);
    const storeId = qStr(req.query.storeId);
    const [rows, returns, writeOffs] = await Promise.all([
      prisma.transaction.findMany({
        where: revenueWhere(req.auth.tenantId, w.from, w.to, storeId),
        select: { createdAt: true, totalAmount: true, totalProfit: true, exchangeId: true, payments: { where: { method: 'exchange' }, select: { amount: true } } },
      }),
      prisma.transaction.findMany({ where: returnsWhere(req.auth.tenantId, w.from, w.to, storeId), select: { createdAt: true, totalProfit: true } }),
      // Items written off after waiting in defective stock: a loss on the day of the decision (lib/profit.ts salesPnl).
      prisma.transactionItem.findMany({
        where: {
          defectiveStatus: 'written_off',
          returnCondition: 'damaged',
          defectiveUpdatedAt: { gte: w.from, lte: w.to },
          transaction: { tenantId: req.auth.tenantId, type: 'return', status: { not: 'cancelled' }, ...(storeId && { storeId }) },
        },
        select: { costPrice: true, quantity: true, defectiveUpdatedAt: true },
      }),
    ]);
    const days = new Map<string, { date: string; sales: number; profit: number; count: number; repairRevenue: number; repairProfit: number }>();
    for (let d = new Date(w.from); d <= w.to; d = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1))
      days.set(isoDay(d), { date: isoDay(d), sales: 0, profit: 0, count: 0, repairRevenue: 0, repairProfit: 0 });
    for (const r of rows) {
      const e = days.get(isoDay(r.createdAt));
      if (!e) continue;
      // A product exchange's replacement: only the money beyond the returned item's value is a sale.
      e.sales = r2(e.sales + num(r.totalAmount) - r.payments.reduce((s, x) => s + num(x.amount), 0));
      e.profit = r2(e.profit + num(r.totalProfit));
      if (!r.exchangeId) e.count++;
    }
    for (const l of writeOffs) {
      const e = days.get(isoDay(l.defectiveUpdatedAt!));
      if (e) e.profit = r2(e.profit - num(l.costPrice) * l.quantity);
    }
    for (const r of returns) {
      const e = days.get(isoDay(r.createdAt));
      if (e) e.profit = r2(e.profit + num(r.totalProfit));
    }
    // Realized repairs, on the day they became income. `profit` is the business total (sales + repairs).
    const repairs = await repairsPnl(req.auth.tenantId, w.from, w.to, { storeId });
    for (const r of repairs.rows) {
      const e = days.get(isoDay(r.repair.realizedAt!));
      if (!e) continue;
      e.repairRevenue = r2(e.repairRevenue + r.revenue);
      e.repairProfit = r2(e.repairProfit + r.profit);
      e.profit = r2(e.profit + r.profit);
    }
    // Repair refunds, on the day the money was given back.
    for (const x of repairs.refundRows) {
      const e = days.get(isoDay(x.refundedAt));
      if (!e) continue;
      const a = num(x.amount);
      e.repairRevenue = r2(e.repairRevenue - a);
      e.repairProfit = r2(e.repairProfit - a);
      e.profit = r2(e.profit - a);
    }
    return ok({ trend: [...days.values()] });
  });

  app.get('/dashboard/top-products', async (req: Req<unknown, Record<string, string>>) => {
    const w = window(req.query);
    const limit = Math.max(1, Math.min(50, Number(req.query.limit) || 10));
    const items = await prisma.transactionItem.findMany({
      where: { transaction: revenueWhere(req.auth.tenantId, w.from, w.to, qStr(req.query.storeId)) },
      select: { productId: true, soldUnitId: true, productName: true, sku: true, quantity: true, returnedQuantity: true, totalPrice: true, profit: true },
    });
    const by = new Map<string, { productId: string; productName: string; sku: string | null; quantity: number; revenue: number; profit: number }>();
    for (const i of items) {
      const key = i.productId ?? `unit:${i.productName}`;
      const e = by.get(key) ?? { productId: i.productId ?? key, productName: i.productName, sku: i.sku, quantity: 0, revenue: 0, profit: 0 };
      e.quantity += i.quantity - i.returnedQuantity;
      e.revenue = r2(e.revenue + num(i.totalPrice));
      e.profit = r2(e.profit + num(i.profit));
      by.set(key, e);
    }
    const products = [...by.values()].filter((p) => p.quantity > 0).sort((a, b) => b.quantity - a.quantity || b.revenue - a.revenue).slice(0, limit);
    return ok({ products });
  });

  app.get('/dashboard/low-stock', async (req: Req<unknown, Record<string, string>>) => {
    const limit = Math.max(1, Math.min(100, Number(req.query.limit) || 10));
    const products = await prisma.product.findMany({
      where: { tenantId: req.auth.tenantId, archivedAt: null, status: { in: ['low_stock', 'out_of_stock'] } },
      orderBy: { stockQuantity: 'asc' },
      take: limit,
    });
    return ok({ products: serialize(products) });
  });

  app.get('/dashboard/payment-breakdown', async (req: Req<unknown, Record<string, string>>) => {
    const p = period(req.query);
    const rows = await prisma.payment.groupBy({
      by: ['method'],
      where: { transaction: { tenantId: req.auth.tenantId, status: { not: 'cancelled' }, type: { not: 'return' } }, receivedAt: { gte: p.from, lte: p.to } },
      _sum: { amount: true },
      _count: true,
    });
    return ok({ breakdown: rows.map((r) => ({ method: r.method, total: r2(num(r._sum?.amount)), count: r._count })) });
  });

  app.get('/dashboard/store-breakdown', async (req: Req<unknown, Record<string, string>>) => {
    const p = period(req.query);
    const stores = await prisma.store.findMany({ where: { tenantId: req.auth.tenantId, isActive: true }, orderBy: [{ isMain: 'desc' }, { createdAt: 'asc' }] });
    if (stores.length < 2) return ok({ breakdown: [] });
    const breakdown = [];
    for (const s of stores) {
      const r = await salesAndProfit(req.auth.tenantId, p.from, p.to, s.id);
      const pnl = await businessPnl(req.auth.tenantId, p.from, p.to, s.id);
      breakdown.push({
        storeId: s.id,
        storeName: s.name,
        storeCode: s.code,
        sales: r.sales,
        transactionCount: r.count,
        profit: pnl.totals.netProfit,
        repairRevenue: pnl.repairs.revenue,
        caisseBalance: num(s.caisseBalance),
        margin: pnl.totals.margin,
      });
    }
    return ok({ breakdown });
  });
}
