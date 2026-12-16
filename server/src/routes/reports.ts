import type { FastifyInstance } from 'fastify';
import { prisma } from '../lib/prisma.js';
import { badRequest } from '../lib/errors.js';
import { num, r2, serialize } from '../lib/serialize.js';
import { expensesWhere } from '../lib/expenses.js';
import { authed, ok, type Req } from '../lib/route.js';
import { endOfDay, isoDay, pageMeta, pageParams, qStr, startOfDay } from '../lib/pagination.js';
import { customerStats } from './customers.js';
import { supplierStats } from './suppliers.js';
import { invoicedOrderIds } from '../lib/suppliers.js';
import { revenueWhere } from './dashboard.js';
import { businessPnl, repairFinancials, repairRefundsIn, revenueWhereSql, salesPnl } from '../lib/profit.js';
import { parseJson } from '../lib/serialize.js';
import { DEVICES_CATEGORY, UNCATEGORIZED, byCategory } from '../lib/lineCategory.js';
import { describeSaleEntries, periodPurchases, profitAndLoss, profitAndLossEntries } from '../lib/profitLoss.js';
import { isManager } from '../lib/auth.js';
import { forbidden } from '../lib/errors.js';
import { can, effectivePermissions, isOwner } from '../lib/permissions.js';
import { seesMoney, withoutMoney } from '../lib/moneyVisibility.js';

/** The expenses report lists the shop's expenses and its result: the expenses permission, like the expenses page. */
function assertReportAllowed(req: Req<unknown, Record<string, string>>, type: string) {
  if (type !== 'expenses' || isOwner(req.auth.roles)) return;
  const user = (req as any).user as { permissions: string | null };
  if (!can(effectivePermissions({ roles: req.auth.roles, permissions: user.permissions }), 'expenses', 'view')) {
    throw forbidden('Vous n’avez pas l’autorisation pour cette action', 'PERMISSION');
  }
}

/** Category names for report rows; phones and devices are one category, named on screen. */
async function categoryNames(tenantId: string) {
  const cats = await prisma.category.findMany({ where: { OR: [{ tenantId }, { tenantId: null }] }, select: { id: true, name: true } });
  return new Map(cats.map((c) => [c.id, c.name]));
}
const withNames = (rows: { key: string; quantity: number; amount: number }[], names: Map<string, string>) =>
  rows.map((r) => ({ ...r, name: r.key === DEVICES_CATEGORY || r.key === UNCATEGORIZED ? null : (names.get(r.key) ?? null) }));

type Period = { from: Date; to: Date; fromStr: string; toStr: string };

function period(q: Record<string, string>): Period {
  const now = new Date();
  const fromStr = qStr(q.dateFrom ?? q.startDate) ?? isoDay(new Date(now.getFullYear(), now.getMonth(), 1));
  const toStr = qStr(q.dateTo ?? q.endDate) ?? isoDay(now);
  return { from: startOfDay(fromStr), to: endOfDay(toStr), fromStr, toStr };
}

const fullName = (c: { firstName: string; lastName: string | null }) => `${c.firstName} ${c.lastName ?? ''}`.trim();

async function salesReport(tenantId: string, p: Period) {
  // Only the fields the report uses; lines and payments are summed by the database (a year can hold tens of
  // thousands of sales: loading them with all their lines took seconds).
  const where = revenueWhere(tenantId, p.from, p.to);
  const sqlWhere = revenueWhereSql(tenantId, p.from, p.to);
  // Lines are summed by the database per product (and per name for devices): a year holds tens of thousands of them.
  // `last` is the newest sale of each group, so products are taken newest first, as the lines were before.
  const [txs, lineGroups, recentItems, methodGroups] = await Promise.all([
    prisma.transaction.findMany({
      where,
      select: { id: true, createdAt: true, totalAmount: true, totalProfit: true, employeeId: true, status: true, amountPaid: true, amountRemaining: true },
    }),
    prisma.$queryRaw<{ productId: string | null; dev: number | bigint; productName: string; quantity: unknown; revenue: unknown; last: Date }[]>`
      SELECT i.productId, (i.soldUnitId IS NOT NULL) AS dev, i.productName COLLATE utf8mb4_bin AS productName, SUM(i.quantity) AS quantity, SUM(i.totalPrice) AS revenue, MAX(t.createdAt) AS last
      FROM \`TransactionItem\` i JOIN \`Transaction\` t ON t.id = i.transactionId
      WHERE ${sqlWhere}
      GROUP BY i.productId, dev, i.productName COLLATE utf8mb4_bin`,
    prisma.$queryRaw<{ id: string; productId: string | null; soldUnitId: string | null; productName: string; quantity: number; totalPrice: unknown; soldAt: Date }[]>`
      SELECT i.id, i.productId, i.soldUnitId, i.productName, i.quantity, i.totalPrice, t.createdAt AS soldAt
      FROM \`TransactionItem\` i JOIN \`Transaction\` t ON t.id = i.transactionId
      WHERE ${sqlWhere}
      ORDER BY t.createdAt DESC, i.id ASC
      LIMIT 20`,
    // An exchange's credit is not a payment method: it is the returned item's value moved to its replacement.
    prisma.payment.groupBy({ by: ['method'], where: { method: { not: 'exchange' }, transaction: where }, _sum: { amount: true }, _count: true }),
  ]);
  const groups = lineGroups
    .map((g) => ({ productId: g.productId, dev: !!Number(g.dev), productName: g.productName, quantity: Number(num(g.quantity)), revenue: num(g.revenue), last: new Date(g.last) }))
    .sort((a, b) => b.last.getTime() - a.last.getTime());
  const [totalsPnl, reservations] = await Promise.all([
    // Same totals as the P&L and the dashboard: exchange credit left out of sales, returns and write-offs in profit.
    salesPnl(tenantId, p.from, p.to),
    prisma.transaction.findMany({ where: { tenantId, type: 'reservation', status: { not: 'cancelled' }, createdAt: { gte: p.from, lte: p.to } }, select: { amountPaid: true } }),
  ]);
  const unitIds = recentItems.map((i) => i.soldUnitId).filter(Boolean) as string[];
  const imeis = new Map((await prisma.soldUnit.findMany({ where: { id: { in: unitIds } }, select: { id: true, imei: true } })).map((u) => [u.id, u.imei]));
  const totalSales = totalsPnl.revenue;
  const totalProfit = totalsPnl.grossProfit;

  const byDay = new Map<string, { date: string; sales: number; transactions: number; profit: number }>();
  const bySeller = new Map<string, { employeeId: string | null; name: string; sales: number; transactions: number; profit: number }>();
  const byMethod = new Map<string, { method: string; amount: number; count: number }>();
  const byProduct = new Map<string, { productId: string; name: string; quantity: number; revenue: number }>();
  const employees = new Map(
    (await prisma.employee.findMany({ where: { tenantId }, select: { id: true, firstName: true, lastName: true } })).map((e) => [e.id, `${e.firstName} ${e.lastName ?? ''}`.trim()]),
  );
  for (const t of txs) {
    const day = isoDay(t.createdAt);
    const d = byDay.get(day) ?? { date: day, sales: 0, transactions: 0, profit: 0 };
    d.sales = r2(d.sales + num(t.totalAmount));
    d.profit = r2(d.profit + num(t.totalProfit));
    d.transactions++;
    byDay.set(day, d);
    const key = t.employeeId ?? 'none';
    const s = bySeller.get(key) ?? { employeeId: t.employeeId, name: t.employeeId ? (employees.get(t.employeeId) ?? '—') : 'Non attribué', sales: 0, transactions: 0, profit: 0 };
    s.sales = r2(s.sales + num(t.totalAmount));
    s.profit = r2(s.profit + num(t.totalProfit));
    s.transactions++;
    bySeller.set(key, s);
  }
  for (const g of methodGroups) byMethod.set(g.method, { method: g.method, amount: r2(num(g._sum.amount)), count: g._count });
  for (const g of groups) {
    const k = g.productId ?? `unit:${g.productName}`;
    const e = byProduct.get(k) ?? { productId: g.productId ?? k, name: g.productName, quantity: 0, revenue: 0 };
    e.quantity += g.quantity;
    e.revenue = r2(e.revenue + g.revenue);
    byProduct.set(k, e);
  }
  // Sales by category: every phone and device sold (one by one, with its IMEI / serial) in one "Phones & devices" row.
  const productIds = [...new Set(groups.map((g) => g.productId).filter(Boolean))] as string[];
  const productCat = new Map((await prisma.product.findMany({ where: { id: { in: productIds } }, select: { id: true, categoryId: true } })).map((x) => [x.id, x.categoryId]));
  const catNames = await categoryNames(tenantId);
  const salesCats = byCategory(
    groups.map((g) => ({ key: g.dev ? DEVICES_CATEGORY : ((g.productId && productCat.get(g.productId)) || UNCATEGORIZED), quantity: g.quantity, amount: g.revenue })),
    totalSales,
    r2,
  );
  const recentSales = recentItems.map((i) => ({
    id: i.id,
    type: i.soldUnitId ? 'unit' : 'product',
    name: i.productName,
    quantity: Number(i.quantity),
    ...(i.soldUnitId && { imei: imeis.get(i.soldUnitId) ?? null }),
    salePrice: num(i.totalPrice),
    soldAt: new Date(i.soldAt).toISOString(),
  }));
  const collected = r2(txs.reduce((s, t) => s + num(t.amountPaid), 0));
  const profit = await businessPnl(tenantId, p.from, p.to);
  return {
    period: { from: p.fromStr, to: p.toStr },
    profit,
    summary: {
      totalSales,
      totalTransactions: txs.length,
      completedTransactions: txs.filter((t) => t.status === 'completed').length,
      partialTransactions: txs.filter((t) => t.status === 'partial').length,
      pendingTransactions: txs.filter((t) => t.status === 'pending').length,
      totalProfit,
      averageTransaction: txs.length ? r2(totalSales / txs.length) : 0,
      totalItems: groups.reduce((a, g) => a + g.quantity, 0),
      totalAmountCollected: collected,
      totalAmountPending: r2(txs.reduce((s, t) => s + Math.max(0, num(t.amountRemaining)), 0)),
      reservationCount: reservations.length,
      totalReservationDeposits: r2(reservations.reduce((s, r) => s + num(r.amountPaid), 0)),
    },
    byDay: [...byDay.values()].sort((a, b) => a.date.localeCompare(b.date)),
    bySeller: [...bySeller.values()].sort((a, b) => (a.employeeId ? 0 : 1) - (b.employeeId ? 0 : 1) || b.sales - a.sales),
    byPaymentMethod: [...byMethod.values()].sort((a, b) => b.amount - a.amount),
    byCategory: withNames(salesCats.rows, catNames),
    categoryAdjustment: salesCats.adjustment,
    topProducts: [...byProduct.values()].sort((a, b) => b.quantity - a.quantity || b.revenue - a.revenue).slice(0, 10),
    recentSales,
  };
}

/** Stock is a snapshot (not period-bound): products valued at retail price, devices at sale price. */
async function inventoryReport(tenantId: string, p: Period) {
  const [products, units, categories] = await Promise.all([
    prisma.product.findMany({ where: { tenantId, archivedAt: null }, orderBy: { name: 'asc' } }),
    prisma.soldUnit.findMany({ where: { tenantId, returnedToSupplierAt: null } }), // sent back to a supplier: no longer ours
    prisma.category.findMany({ select: { id: true, name: true } }),
  ]);
  const catName = new Map(categories.map((c) => [c.id, c.name]));
  const low = products.filter((x) => x.stockQuantity > 0 && x.stockQuantity <= x.minStockLevel);
  const out = products.filter((x) => x.stockQuantity === 0);
  const healthy = products.length - low.length - out.length;
  const productsValue = r2(products.reduce((s, x) => s + x.stockQuantity * num(x.retailPrice), 0));
  const inStock = units.filter((u) => !u.soldAt);
  const sold = units.filter((u) => u.soldAt);
  const unitsValue = r2(inStock.reduce((s, u) => s + num(u.salePrice), 0));

  type Variant = { count: number; inStock: number; sold: number; storage?: string; color?: string; condition: string; deviceType: string };
  const brands = new Map<string, { brand: string; total: number; inStock: number; sold: number; value: number; conditions: Set<string>; deviceTypes: Set<string>; models: Map<string, any> }>();
  for (const u of units) {
    const b = brands.get(u.brand) ?? { brand: u.brand, total: 0, inStock: 0, sold: 0, value: 0, conditions: new Set(), deviceTypes: new Set(), models: new Map() };
    const m = b.models.get(u.model) ?? { model: u.model, total: 0, inStock: 0, sold: 0, value: 0, conditions: new Set<string>(), deviceTypes: new Set<string>(), variants: new Map<string, Variant>() };
    const vKey = `${u.storage ?? ''}|${u.color ?? ''}|${u.condition}|${u.deviceType}`;
    const v: Variant = m.variants.get(vKey) ?? { count: 0, inStock: 0, sold: 0, ...(u.storage && { storage: u.storage }), ...(u.color && { color: u.color }), condition: u.condition, deviceType: u.deviceType };
    b.total++;
    m.total++;
    v.count++;
    for (const x of [b, m, v]) {
      if (u.soldAt) x.sold++;
      else x.inStock++;
    }
    if (!u.soldAt) {
      b.value = r2(b.value + num(u.salePrice));
      m.value = r2(m.value + num(u.salePrice));
    }
    for (const x of [b, m]) {
      x.conditions.add(u.condition);
      x.deviceTypes.add(u.deviceType);
    }
    m.variants.set(vKey, v);
    b.models.set(u.model, m);
    brands.set(u.brand, b);
  }
  const byBrand = [...brands.values()]
    .map((b) => ({
      brand: b.brand,
      total: b.total,
      inStock: b.inStock,
      sold: b.sold,
      value: b.value,
      conditions: [...b.conditions],
      deviceTypes: [...b.deviceTypes],
      models: [...b.models.values()].map((m) => ({ ...m, conditions: [...m.conditions], deviceTypes: [...m.deviceTypes], variants: [...m.variants.values()] })),
    }))
    .sort((a, b) => b.inStock - a.inStock);

  const byCat = new Map<string, { categoryId: string; categoryName: string; products: any[] }>();
  for (const x of products) {
    const id = x.categoryId ?? 'uncategorized';
    const c = byCat.get(id) ?? { categoryId: id, categoryName: x.categoryId ? (catName.get(x.categoryId) ?? 'Sans catégorie') : 'Sans catégorie', products: [] };
    c.products.push({
      id: x.id,
      name: x.name,
      sku: x.sku,
      stockQuantity: x.stockQuantity,
      minStockLevel: x.minStockLevel,
      retailPrice: num(x.retailPrice),
      stockValue: r2(x.stockQuantity * num(x.retailPrice)),
      isLowStock: x.stockQuantity <= x.minStockLevel,
    });
    byCat.set(id, c);
  }
  const byCategory = [...byCat.values()].map((c) => ({
    categoryId: c.categoryId,
    categoryName: c.categoryName,
    productCount: c.products.length,
    totalStock: c.products.reduce((s, x) => s + x.stockQuantity, 0),
    totalValue: r2(c.products.reduce((s, x) => s + x.stockValue, 0)),
    lowStockCount: c.products.filter((x) => x.isLowStock).length,
    products: c.products,
  }));

  return {
    period: { from: p.fromStr, to: p.toStr },
    summary: {
      totalUnits: units.length,
      unitsInStock: inStock.length,
      unitsSold: sold.length,
      unitsValue,
      unitsSoldValue: r2(sold.reduce((s, u) => s + num(u.salePrice), 0)),
      totalProducts: products.length,
      productsInStock: products.reduce((s, x) => s + x.stockQuantity, 0),
      productsValue,
      lowStockCount: low.length,
      outOfStockCount: out.length,
      healthyStockCount: healthy,
      totalInventoryValue: r2(productsValue + unitsValue),
      stockHealthScore: products.length ? Math.round((healthy / products.length) * 100) : 100,
    },
    stockDistribution: { healthy, low: low.length, outOfStock: out.length },
    lowStockAlerts: [...out, ...low].map((x) => ({
      id: x.id,
      name: x.name,
      sku: x.sku,
      currentStock: x.stockQuantity,
      minStock: x.minStockLevel,
      category: x.categoryId ? (catName.get(x.categoryId) ?? 'Sans catégorie') : 'Sans catégorie',
    })),
    byBrand,
    byCategory,
  };
}

async function customersReport(tenantId: string, p: Period) {
  const customers = await prisma.customer.findMany({ where: { tenantId } });
  const stats = await customerStats(tenantId, customers.map((c) => c.id));
  const txs = await prisma.transaction.findMany({
    where: { tenantId, customerId: { not: null }, status: { not: 'cancelled' }, createdAt: { gte: p.from, lte: p.to } },
    select: { customerId: true, type: true, status: true, totalAmount: true },
  });
  const per = new Map<string, { purchases: number; exchanges: number; returns: number; spent: number }>();
  let revenue = 0;
  for (const t of txs) {
    const e = per.get(t.customerId!) ?? { purchases: 0, exchanges: 0, returns: 0, spent: 0 };
    if (t.type === 'return') {
      e.returns++;
      e.spent = r2(e.spent - num(t.totalAmount));
    } else if (t.type !== 'reservation' || t.status === 'completed') {
      e.purchases++;
      if (t.type === 'exchange') e.exchanges++;
      e.spent = r2(e.spent + num(t.totalAmount));
      revenue += num(t.totalAmount);
    }
    per.set(t.customerId!, e);
  }
  const byId = new Map(customers.map((c) => [c.id, c]));
  const debtors = customers
    .map((c) => ({ customerId: c.id, name: fullName(c), debt: -((stats.get(c.id) as any)?.balance ?? 0) }))
    .filter((d) => d.debt > 0)
    .sort((a, b) => b.debt - a.debt);
  return {
    period: { from: p.fromStr, to: p.toStr },
    summary: {
      totalCustomers: customers.length,
      newCustomers: customers.filter((c) => c.createdAt >= p.from && c.createdAt <= p.to).length,
      totalDebt: r2(debtors.reduce((s, d) => s + d.debt, 0)),
      totalRevenue: r2(revenue),
    },
    topCustomers: [...per.entries()]
      .map(([id, e]) => ({ customerId: id, name: byId.get(id) ? fullName(byId.get(id)!) : '—', ...e }))
      .sort((a, b) => b.spent - a.spent)
      .slice(0, 10),
    debtors,
  };
}

async function suppliersReport(tenantId: string, p: Period) {
  const [suppliers, purchases] = await Promise.all([prisma.supplier.findMany({ where: { tenantId } }), periodPurchases(tenantId, p.from, p.to)]);
  const { orders } = purchases;
  const stats = await supplierStats(tenantId, suppliers.map((s) => s.id));
  // One purchase per row: an invoiced order is counted through its invoice (see periodPurchases).
  const counted = purchases.counted.map((o) => ({ supplierId: o.supplierId, totalAmount: o.total, orderedAt: o.date }));
  const totalSpent = purchases.total;
  const purchaseCats = purchases.categories;
  const byStatus = new Map<string, number>();
  for (const o of orders) byStatus.set(o.status, (byStatus.get(o.status) ?? 0) + 1);
  const name = new Map(suppliers.map((s) => [s.id, s.name]));
  const debtOf = (id: string) => -(stats.get(id)?.balance ?? 0);
  return {
    period: { from: p.fromStr, to: p.toStr },
    summary: {
      totalSuppliers: suppliers.length,
      activeSuppliers: new Set(counted.map((o) => o.supplierId)).size,
      totalOrders: orders.length,
      draftOrders: orders.filter((o) => o.status === 'draft').length,
      totalSpent,
      totalDebt: r2(suppliers.reduce((s, x) => s + debtOf(x.id), 0)),
    },
    topSuppliers: suppliers
      .map((s) => {
        const mine = counted.filter((o) => o.supplierId === s.id);
        return {
          supplierId: s.id,
          name: s.name,
          orders: mine.length,
          spent: r2(mine.reduce((a, o) => a + num(o.totalAmount), 0)),
          debt: debtOf(s.id),
          lastOrderDate: mine[0]?.orderedAt.toISOString() ?? null,
        };
      })
      .filter((s) => s.orders > 0)
      .sort((a, b) => b.spent - a.spent)
      .slice(0, 10),
    pendingOrders: orders
      .filter((o) => ['draft', 'pending', 'partial'].includes(o.status))
      .map((o) => ({
        orderId: o.id,
        orderNumber: o.orderNumber,
        supplier: name.get(o.supplierId) ?? '—',
        status: o.status,
        amount: num(o.totalAmount),
        amountPaid: num(o.amountPaid),
        amountRemaining: num(o.amountRemaining),
        orderedAt: o.orderedAt.toISOString(),
      })),
    suppliersWithDebt: suppliers
      .filter((s) => debtOf(s.id) > 0)
      .map((s) => ({ supplierId: s.id, name: s.name, phone: s.phone, debt: debtOf(s.id), overdue: stats.get(s.id)?.overdue ?? 0 })),
    byCategory: withNames(purchaseCats.rows, await categoryNames(tenantId)),
    categoryAdjustment: purchaseCats.adjustment,
    ordersByStatus: [...byStatus.entries()].map(([status, count]) => ({ status, count })),
  };
}

/**
 * Repairs over a period. `realized` = income recognized in the period (completed/delivered AND fully paid, dated when
 * that happened); `repairs` = every repair received in the period, with its own financials, for follow-up.
 * Filters: repairerId (technician), status, paymentStatus.
 */
async function repairsReport(tenantId: string, p: Period, q: Record<string, string> = {}) {
  const filters = { repairerId: qStr(q.repairerId), status: qStr(q.status), paymentStatus: qStr(q.paymentStatus) };
  const [received, realizedRows, repairers] = await Promise.all([
    prisma.repair.findMany({
      where: {
        tenantId,
        receivedAt: { gte: p.from, lte: p.to },
        ...(filters.repairerId && { repairerId: filters.repairerId }),
        ...(filters.status && { status: filters.status }),
        ...(filters.paymentStatus && { paymentStatus: filters.paymentStatus }),
      },
      include: { expenses: true },
      orderBy: { receivedAt: 'desc' },
    }),
    prisma.repair.findMany({
      where: {
        tenantId,
        realizedAt: { gte: p.from, lte: p.to },
        ...(filters.repairerId && { repairerId: filters.repairerId }),
        ...(filters.status && { status: filters.status }),
        ...(filters.paymentStatus && { paymentStatus: filters.paymentStatus }),
      },
      include: { expenses: true },
    }),
    prisma.repairer.findMany({ where: { tenantId }, select: { id: true, name: true } }),
  ]);
  // Money given back on repairs in the period lowers that period's repair revenue and profit (counted once).
  const refundRows = await repairRefundsIn(tenantId, p.from, p.to, { repairerId: filters.repairerId, status: filters.status });
  const refunds = r2(refundRows.reduce((s, x) => s + num(x.amount), 0));
  const customerIds = [...new Set(received.map((r) => r.customerId).filter(Boolean))] as string[];
  const customers = new Map((await prisma.customer.findMany({ where: { id: { in: customerIds } } })).map((c) => [c.id, fullName(c)]));
  const tech = new Map(repairers.map((r) => [r.id, r.name]));
  const realized = realizedRows.map((r) => ({ r, f: repairFinancials(r, r.expenses) }));
  const gross = (k: 'revenue' | 'partsCost' | 'laborCost' | 'otherCost' | 'profit') => r2(realized.reduce((s, x) => s + x.f[k], 0));
  const sum = (k: 'revenue' | 'partsCost' | 'laborCost' | 'otherCost' | 'profit') => (k === 'revenue' || k === 'profit' ? r2(gross(k) - refunds) : gross(k));
  const byTech = new Map<string, { repairerId: string | null; name: string; count: number; revenue: number; laborCost: number; profit: number }>();
  for (const { r, f } of realized) {
    const key = r.repairerId ?? 'none';
    const e = byTech.get(key) ?? { repairerId: r.repairerId, name: r.repairerId ? (tech.get(r.repairerId) ?? '—') : 'Atelier', count: 0, revenue: 0, laborCost: 0, profit: 0 };
    e.count++;
    e.revenue = r2(e.revenue + f.revenue);
    e.laborCost = r2(e.laborCost + f.laborCost);
    e.profit = r2(e.profit + f.profit);
    byTech.set(key, e);
  }
  for (const x of refundRows) {
    const key = x.repair.repairerId ?? 'none';
    const e = byTech.get(key) ?? { repairerId: x.repair.repairerId, name: x.repair.repairerId ? (tech.get(x.repair.repairerId) ?? '—') : 'Atelier', count: 0, revenue: 0, laborCost: 0, profit: 0 };
    e.revenue = r2(e.revenue - num(x.amount));
    e.profit = r2(e.profit - num(x.amount));
    byTech.set(key, e);
  }
  const pending = received.filter((r) => r.status !== 'cancelled' && !r.realizedAt);
  return {
    period: { from: p.fromStr, to: p.toStr },
    filters,
    summary: {
      realizedCount: realized.length,
      grossRevenue: gross('revenue'),
      refunds,
      refundCount: refundRows.length,
      revenue: sum('revenue'),
      partsCost: sum('partsCost'),
      laborCost: sum('laborCost'),
      otherCost: sum('otherCost'),
      grossProfit: r2(sum('revenue') - sum('partsCost')),
      profit: sum('profit'),
      margin: sum('revenue') ? r2((sum('profit') / sum('revenue')) * 100) : 0,
      receivedCount: received.length,
      pendingCount: pending.length,
      // Charged but not yet income: unpaid/partly paid or not finished.
      pendingRevenue: r2(pending.reduce((s, r) => s + num(r.fixedPrice), 0)),
      collectedNotRealized: r2(pending.reduce((s, r) => s + num(r.amountPaid), 0)),
      cancelledCount: received.filter((r) => r.status === 'cancelled').length,
    },
    byTechnician: [...byTech.values()].sort((a, b) => b.profit - a.profit),
    repairs: received.map((r) => {
      const f = repairFinancials(r, r.expenses);
      return {
        id: r.id,
        repairNumber: r.repairNumber,
        customer: r.customerId ? (customers.get(r.customerId) ?? null) : null,
        deviceDescription: r.deviceDescription,
        technician: r.repairerId ? (tech.get(r.repairerId) ?? null) : null,
        status: r.status,
        paymentStatus: r.paymentStatus,
        receivedAt: r.receivedAt.toISOString(),
        realizedAt: r.realizedAt?.toISOString() ?? null,
        payments: parseJson<unknown[]>(r.payments, []).length,
        ...f,
      };
    }),
  };
}

/** Direct expenses of the period (by expense date): totals, by category, payment method and day, and the list. */
async function expensesReport(tenantId: string, p: Period, q: Record<string, string> = {}) {
  const where = { ...expensesWhere(tenantId, p.from, p.to), ...(qStr(q.category) ? { category: q.category } : {}), ...(qStr(q.paymentMethod) ? { paymentMethod: q.paymentMethod } : {}) };
  const rows = await prisma.expense.findMany({ where, orderBy: [{ date: 'desc' }, { createdAt: 'desc' }] });
  const sum = (list: typeof rows) => r2(list.reduce((s, e) => s + num(e.amount), 0));
  const group = (key: (e: (typeof rows)[number]) => string) => {
    const m = new Map<string, typeof rows>();
    for (const e of rows) m.set(key(e), [...(m.get(key(e)) ?? []), e]);
    return [...m.entries()].map(([k, list]) => ({ key: k, count: list.length, amount: sum(list) })).sort((a, b) => b.amount - a.amount);
  };
  const total = sum(rows);
  const days = Math.max(1, Math.round((p.to.getTime() - p.from.getTime()) / 86_400_000));
  return {
    summary: { total, count: rows.length, averagePerDay: r2(total / days), cash: sum(rows.filter((e) => e.paymentMethod === 'cash')) },
    byCategory: group((e) => e.category),
    byPaymentMethod: group((e) => e.paymentMethod),
    byDay: group((e) => isoDay(e.date)).sort((a, b) => a.key.localeCompare(b.key)),
    expenses: serialize(rows),
    profit: await businessPnl(tenantId, p.from, p.to),
  };
}

const BUILDERS = { sales: salesReport, inventory: inventoryReport, customers: customersReport, suppliers: suppliersReport, repairs: repairsReport, expenses: expensesReport } as const;
type ReportType = keyof typeof BUILDERS;

const csvCell = (v: unknown) => {
  const s = v == null ? '' : String(v);
  return /[";\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

export default async function reportRoutes(app: FastifyInstance) {
  authed(app);

  app.get('/reports', async (req: Req<unknown, Record<string, string>>) => {
    const type = (qStr(req.query.type) ?? 'sales') as ReportType;
    if (!Object.hasOwn(BUILDERS, type)) throw badRequest('Type de rapport invalide'); // H-13: own keys only
    assertReportAllowed(req, type);
    return ok({ report: await BUILDERS[type](req.auth.tenantId, period(req.query), req.query) });
  });

  /** Spreadsheet export (CSV, ";"-separated with a BOM so Excel opens it with accents). The PDF is built in the browser. */
  /** Profit & Loss of a period (managers only, like expenses): see lib/profitLoss.ts. */
  app.get('/reports/profit-loss', async (req: Req<unknown, Record<string, string>>) => {
    if (!isManager(req.auth.roles)) throw forbidden('Accès refusé');
    const p = period(req.query);
    if (p.from > p.to) throw badRequest('Période invalide');
    return ok(await profitAndLoss(req.auth.tenantId, p.from, p.to));
  });

  /** The records behind it, newest first: search, type filter, pages; totals are those of the filtered rows. */
  app.get('/reports/profit-loss/entries', async (req: Req<unknown, Record<string, string>>) => {
    if (!isManager(req.auth.roles)) throw forbidden('Accès refusé');
    const p = period(req.query);
    if (p.from > p.to) throw badRequest('Période invalide');
    const type = qStr(req.query.type);
    const query = qStr(req.query.query)?.toLowerCase();
    const page = pageParams(req.query, 25);
    // A text search reads every sale's lines (it matches their names); otherwise only the page's rows are described.
    const rows = (await profitAndLossEntries(req.auth.tenantId, p.from, p.to, { withItems: !!query })).filter(
      (r) => (!type || r.type === type) && (!query || `${r.reference} ${r.description} ${r.category}`.toLowerCase().includes(query)),
    );
    const sum = (k: 'income' | 'expense' | 'stock' | 'profitImpact') => r2(rows.reduce((s, r) => s + r[k], 0));
    const shown = rows.slice(page.skip, page.skip + page.limit);
    return ok({
      entries: query ? shown : await describeSaleEntries(shown),
      totals: { income: sum('income'), expense: sum('expense'), stock: sum('stock'), profitImpact: sum('profitImpact') },
      meta: pageMeta(rows.length, page),
    });
  });

  app.get('/reports/export', async (req: Req<unknown, Record<string, string>>, reply) => {
    const type = (qStr(req.query.type) ?? 'sales') as ReportType;
    if (!Object.hasOwn(BUILDERS, type)) throw badRequest('Type de rapport invalide'); // H-13: own keys only
    if (qStr(req.query.format) === 'pdf') throw badRequest("L'export PDF est généré dans le navigateur");
    assertReportAllowed(req, type);
    const p = period(req.query);
    // Accounts that may not see profit get the same file without the cost and profit figures.
    const money = seesMoney(req);
    const built: any = await BUILDERS[type](req.auth.tenantId, p, req.query);
    const r: any = money ? built : withoutMoney(built);
    const rows: unknown[][] = [];
    for (const [k, v] of Object.entries(r.summary)) rows.push([k, v]);
    rows.push([]);
    if (r.byCategory && (type === 'sales' || type === 'suppliers')) {
      const label = (c: any) => (c.key === DEVICES_CATEGORY ? 'Téléphones et appareils' : c.key === UNCATEGORIZED ? 'Sans catégorie' : (c.name ?? c.key));
      rows.push(['Catégorie', 'Quantité', 'Montant'], ...r.byCategory.map((c: any) => [label(c), c.quantity, c.amount]));
      if (r.categoryAdjustment) rows.push(['Remises, taxes et frais', '', r.categoryAdjustment]);
      rows.push([]);
    }
    if (type === 'sales') {
      if (money) rows.push(['Date', 'Ventes', 'Transactions', 'Profit'], ...r.byDay.map((d: any) => [d.date, d.sales, d.transactions, d.profit]));
      else rows.push(['Date', 'Ventes', 'Transactions'], ...r.byDay.map((d: any) => [d.date, d.sales, d.transactions]));
      rows.push([], ['Produit', 'Quantité', 'CA'], ...r.topProducts.map((x: any) => [x.name, x.quantity, x.revenue]));
    } else if (type === 'inventory') {
      rows.push(['Catégorie', 'Produit', 'SKU', 'Stock', 'Minimum', 'Prix', 'Valeur']);
      for (const c of r.byCategory) for (const x of c.products) rows.push([c.categoryName, x.name, x.sku, x.stockQuantity, x.minStockLevel, x.retailPrice, x.stockValue]);
    } else if (type === 'customers') {
      rows.push(['Client', 'Achats', 'Reprises', 'Retours', 'Total dépensé'], ...r.topCustomers.map((c: any) => [c.name, c.purchases, c.exchanges, c.returns, c.spent]));
      rows.push([], ['Client', 'Dette'], ...r.debtors.map((d: any) => [d.name, d.debt]));
    } else if (type === 'repairs') {
      rows.push(['Réparation', 'Client', 'Technicien', 'Statut', 'Paiement', 'Prix', 'Pièces', 'Main d’œuvre', 'Autres', ...(money ? ['Profit'] : []), 'Réalisée le']);
      for (const x of r.repairs) {
        rows.push([x.repairNumber, x.customer, x.technician, x.status, x.paymentStatus, x.revenue, x.partsCost, x.laborCost, x.otherCost, ...(money ? [x.profit] : []), x.realizedAt?.slice(0, 10) ?? '']);
      }
    } else if (type === 'expenses') {
      rows.push(['Date', 'Description', 'Catégorie', 'Paiement', 'Bénéficiaire', 'Montant']);
      for (const x of r.expenses) rows.push([String(x.date).slice(0, 10), x.title, x.category, x.paymentMethod, x.recipient ?? '', x.amount]);
    } else {
      rows.push(['Fournisseur', 'Commandes', 'Dépensé', 'Dette'], ...r.topSuppliers.map((s: any) => [s.name, s.orders, s.spent, s.debt]));
    }
    reply
      .header('content-type', 'text/csv; charset=utf-8')
      .header('content-disposition', `attachment; filename="rapport-${type}-${p.fromStr}-${p.toStr}.csv"`);
    return '﻿' + rows.map((row) => row.map(csvCell).join(';')).join('\n');
  });
}
