import { prisma, Prisma } from './prisma.js';
import { num, r2 } from './serialize.js';
import { businessPnl, repairsPnl, revenueWhereSql } from './profit.js';
import { expensesWhere, EXPENSE_CATEGORIES } from './expenses.js';
import { invoicedOrderIds } from './suppliers.js';
import { revenueWhere } from '../routes/dashboard.js';
import { DEVICES_CATEGORY, UNCATEGORIZED, byCategory, deviceLineNames, isDeviceInvoiceLine, isDeviceOrderLine } from './lineCategory.js';

/**
 * Profit & Loss for a period, on the accounting rules of lib/profit.ts (docs/accounting.md) — the same figures as the
 * dashboard and the reports:
 *  - Revenue = completed sales − refunds (returns) + realized repairs (completed or delivered AND fully paid).
 *  - Cost of sales = cost of the goods actually sold (products and devices, net of returns) + the realized repairs'
 *    direct costs. Stock that is bought but not sold stays inventory: it is never a cost of the period.
 *  - Gross profit = Revenue − Cost of sales.
 *  - Operating expenses = the Expenses page only (by expense date, deleted ones excluded), each counted once.
 *  - Net profit = Gross profit − Operating expenses.
 * Supplier purchases and their payments are shown for information only (they become a cost when the goods are sold).
 * Cash drawer movements (deposits, withdrawals, transfers) are not income or expenses and are not read at all.
 * Cancelled sales, cancelled returns, unrealized repairs, drafts and cancelled purchases are excluded.
 */

const day = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

/**
 * Supplier purchases of a period, each counted once: a submitted order without invoice by its order date, an
 * invoiced order through its confirmed invoice (by invoice date). Drafts and cancelled ones are left out.
 */
export async function periodPurchases(tenantId: string, from: Date, to: Date) {
  const [orders, invoices, invoiced] = await Promise.all([
    prisma.supplierOrder.findMany({ where: { tenantId, orderedAt: { gte: from, lte: to } }, orderBy: { orderedAt: 'desc' } }),
    prisma.supplierInvoice.findMany({ where: { tenantId, status: 'confirmed', invoiceDate: { gte: from, lte: to } }, orderBy: { invoiceDate: 'desc' } }),
    invoicedOrderIds(tenantId),
  ]);
  const countedOrders = orders.filter((o) => o.status !== 'draft' && o.status !== 'cancelled' && !invoiced.has(o.id));
  const counted = [
    ...countedOrders.map((o) => ({ id: o.id, kind: 'order' as const, number: o.orderNumber, supplierId: o.supplierId, date: o.orderedAt, total: num(o.totalAmount) })),
    ...invoices.map((i) => ({ id: i.id, kind: 'invoice' as const, number: i.number, supplierId: i.supplierId, date: i.invoiceDate, total: num(i.total) })),
  ].sort((a, b) => b.date.getTime() - a.date.getTime());
  const total = r2(counted.reduce((s, o) => s + o.total, 0));

  // By category, over the same purchases (an invoiced order through its invoice's lines); phones and devices together.
  const invoiceOrderIds = invoices.map((i) => i.supplierOrderId).filter(Boolean) as string[];
  const [orderLines, invoiceLines, invoiceOrderLines] = await Promise.all([
    prisma.supplierOrderItem.findMany({ where: { supplierOrderId: { in: countedOrders.map((o) => o.id) } } }),
    prisma.supplierInvoiceItem.findMany({ where: { invoiceId: { in: invoices.map((i) => i.id) } } }),
    prisma.supplierOrderItem.findMany({ where: { supplierOrderId: { in: invoiceOrderIds } }, select: { supplierOrderId: true, itemType: true, brand: true, deviceModel: true, productName: true } }),
  ]);
  const boughtIds = [...new Set([...orderLines, ...invoiceLines].map((l) => l.productId).filter(Boolean))] as string[];
  const boughtCat = new Map((await prisma.product.findMany({ where: { id: { in: boughtIds } }, select: { id: true, categoryId: true } })).map((x) => [x.id, x.categoryId]));
  const catOf = (productId: string | null) => (productId && boughtCat.get(productId)) || UNCATEGORIZED;
  const orderOf = new Map(invoices.map((i) => [i.id, i.supplierOrderId]));
  const namesOf = new Map(invoiceOrderIds.map((id) => [id, deviceLineNames(invoiceOrderLines.filter((l) => l.supplierOrderId === id))]));
  const categories = byCategory(
    [
      ...orderLines.map((l) => ({ key: isDeviceOrderLine(l) ? DEVICES_CATEGORY : catOf(l.productId), quantity: l.quantityOrdered, amount: num(l.totalCost) })),
      ...invoiceLines.map((l) => {
        const names = namesOf.get(orderOf.get(l.invoiceId) ?? '') ?? new Set<string>();
        return { key: isDeviceInvoiceLine(l, names) ? DEVICES_CATEGORY : catOf(l.productId), quantity: l.quantity, amount: num(l.lineTotal) };
      }),
    ],
    total,
    r2,
  );
  return { orders, invoices, counted, total, categories };
}

/**
 * Sales split into products and phones / devices, for revenue and for cost, net of returns. The rows add up to the
 * period's net sales and cost of goods sold (lib/profit.ts): what the documents hold beyond their lines (a discount on
 * the whole sale, tax) is reported on its own `adjustment` line rather than spread over the categories.
 */
async function salesSplit(tenantId: string, from: Date, to: Date, net: { netRevenue: number; cogs: number; laterWriteOffs: number }) {
  // Summed by the database (products vs devices), not line by line here: a year can hold tens of thousands of lines.
  const sums = (txWhere: Prisma.Sql) =>
    prisma.$queryRaw<{ dev: number | bigint; quantity: unknown; revenue: unknown; cost: unknown }[]>`
      SELECT (i.soldUnitId IS NOT NULL) AS dev, SUM(i.quantity) AS quantity, SUM(i.totalPrice) AS revenue, SUM(i.costPrice * i.quantity) AS cost
      FROM \`TransactionItem\` i JOIN \`Transaction\` t ON t.id = i.transactionId
      WHERE ${txWhere}
      GROUP BY dev`;
  const returnSql = Prisma.sql`t.tenantId = ${tenantId} AND t.type = 'return' AND t.status <> 'cancelled' AND t.createdAt >= ${from} AND t.createdAt <= ${to}`;
  const [sold, returned, damaged] = await Promise.all([
    sums(revenueWhereSql(tenantId, from, to)),
    sums(returnSql),
    // Products brought back damaged and written off at once: the cost their return did not take back (the line holds
    // 0) — shown as write-offs. Kept in defective stock (exchanges), the cost came back: nothing here.
    prisma.$queryRaw<{ cost: unknown }[]>`
      SELECT SUM((o.costPrice - i.costPrice) * i.quantity) AS cost
      FROM \`TransactionItem\` i JOIN \`Transaction\` t ON t.id = i.transactionId JOIN \`TransactionItem\` o ON o.id = i.originalItemId
      WHERE ${returnSql} AND i.returnCondition = 'damaged' AND i.soldUnitId IS NULL`,
  ]);
  const acc = { products: { revenue: 0, cost: 0, quantity: 0 }, devices: { revenue: 0, cost: 0, quantity: 0 } };
  for (const [groups, sign] of [[sold, 1], [returned, -1]] as const) {
    for (const g of groups) {
      const k = Number(g.dev) ? 'devices' : 'products';
      acc[k].revenue = r2(acc[k].revenue + sign * num(g.revenue));
      acc[k].cost = r2(acc[k].cost + sign * num(g.cost));
      acc[k].quantity += sign * Number(num(g.quantity));
    }
  }
  const damagedProducts = r2(num(damaged[0]?.cost));
  acc.products.cost = r2(acc.products.cost - damagedProducts);
  const writeOffs = r2(damagedProducts + net.laterWriteOffs);
  return {
    ...acc,
    writeOffs,
    revenueAdjustment: r2(net.netRevenue - acc.products.revenue - acc.devices.revenue),
    costAdjustment: r2(net.cogs - acc.products.cost - acc.devices.cost - writeOffs),
  };
}

/** Month starts covering [from, to]; at least the 6 months ending with `to`, so a short period still shows a trend. */
function trendMonths(from: Date, to: Date) {
  const last = new Date(to.getFullYear(), to.getMonth(), 1);
  let first = new Date(from.getFullYear(), from.getMonth(), 1);
  const sixBack = new Date(last.getFullYear(), last.getMonth() - 5, 1);
  if (first > sixBack) first = sixBack;
  const out: Date[] = [];
  for (let m = first; m <= last && out.length < 24; m = new Date(m.getFullYear(), m.getMonth() + 1, 1)) out.push(m);
  return out.length === 24 ? out.slice(-24) : out;
}

export async function profitAndLoss(tenantId: string, from: Date, to: Date) {
  const pnl = await businessPnl(tenantId, from, to);
  const [split, purchases, returned] = await Promise.all([
    salesSplit(tenantId, from, to, pnl.sales),
    periodPurchases(tenantId, from, to),
    // Goods sent back to suppliers: stock value out, no profit or loss (the stock was never a cost).
    prisma.supplierReturn.aggregate({ where: { tenantId, status: { not: 'cancelled' }, createdAt: { gte: from, lte: to } }, _sum: { totalValue: true }, _count: true }),
  ]);
  const purchaseReturns = r2(num(returned._sum.totalValue));
  const t = pnl.totals;
  const costOfSales = r2(t.cogs + t.repairCosts);

  const income = [
    { key: 'products', amount: split.products.revenue, quantity: split.products.quantity },
    { key: 'devices', amount: split.devices.revenue, quantity: split.devices.quantity },
    { key: 'repairs', amount: pnl.repairs.revenue, quantity: pnl.repairs.count },
    { key: 'other', amount: 0, quantity: 0 }, // no other income is recorded by the app
    ...(split.revenueAdjustment ? [{ key: 'adjustment', amount: split.revenueAdjustment, quantity: 0 }] : []),
  ];
  const costs = [
    { key: 'products', amount: split.products.cost },
    { key: 'devices', amount: split.devices.cost },
    { key: 'repairParts', amount: pnl.repairs.partsCost },
    { key: 'repairLabor', amount: r2(pnl.repairs.laborCost + pnl.repairs.otherCost) },
    ...(split.writeOffs ? [{ key: 'writeOffs', amount: split.writeOffs }] : []),
    ...(split.costAdjustment ? [{ key: 'adjustment', amount: split.costAdjustment }] : []),
  ];
  const expenses = EXPENSE_CATEGORIES.map((key) => ({ key, amount: pnl.expenses.byCategory[key] ?? 0 })).filter((e) => e.amount !== 0);

  const months = trendMonths(from, to);
  const trend = await Promise.all(
    months.map(async (m) => {
      const end = new Date(m.getFullYear(), m.getMonth() + 1, 0, 23, 59, 59, 999);
      const x = (await businessPnl(tenantId, m, end)).totals;
      return { month: day(m).slice(0, 7), revenue: x.revenue, costOfSales: r2(x.cogs + x.repairCosts), grossProfit: x.grossProfit, expenses: x.directExpenses, netProfit: x.netProfit };
    }),
  );

  return {
    period: { from: day(from), to: day(to) },
    summary: {
      grossSales: r2(pnl.sales.revenue + pnl.repairs.grossRevenue),
      refunds: r2(pnl.sales.refunds + pnl.repairs.refunds), // returns of sales and repair refunds
      revenue: t.revenue, // net revenue
      costOfSales,
      cogs: t.cogs,
      repairCosts: t.repairCosts,
      grossProfit: t.grossProfit,
      expenses: t.directExpenses,
      netProfit: t.netProfit,
      grossMargin: t.revenue ? r2((t.grossProfit / t.revenue) * 100) : 0,
      netMargin: t.margin,
      purchases: purchases.total,
      purchaseReturns,
      salesCount: pnl.sales.count,
      exchangesCount: pnl.sales.exchanges,
      exchangeCredit: pnl.sales.exchangeCredit,
      writeOffs: split.writeOffs,
      repairsCount: pnl.repairs.count,
      expensesCount: pnl.expenses.count,
    },
    income,
    costs,
    expenses,
    purchases: { total: purchases.total, count: purchases.counted.length, byCategory: purchases.categories.rows, adjustment: purchases.categories.adjustment, returns: purchaseReturns, returnsCount: returned._count },
    trend,
  };
}

export type PnlEntryType = 'sale' | 'return' | 'exchange' | 'write_off' | 'repair' | 'repair_refund' | 'expense' | 'purchase' | 'supplier_return';
export interface PnlEntry {
  id: string;
  date: string;
  type: PnlEntryType;
  reference: string;
  description: string;
  category: string;
  income: number;
  expense: number;
  /** Supplier purchase amount (goes to inventory: no profit impact). */
  stock: number;
  profitImpact: number;
}

/**
 * Every record behind the period's Profit & Loss, one row each. The profit impacts add up to the net profit:
 * a sale's margin, a return's lost margin, a repair's profit, minus each expense; purchases have none (inventory).
 * A product exchange is ONE row (its return and replacement sale together): what the customer paid or got back on the
 * difference, and the margin it changed — an even swap of items with the same cost is 0, never "−150 then +100".
 * Items written off (a damaged product brought back, a quarantined device declared a loss) are rows of their own.
 */
export async function profitAndLossEntries(tenantId: string, from: Date, to: Date, opts: { withItems?: boolean } = {}): Promise<PnlEntry[]> {
  // Without `withItems`, sales and returns come without their lines (description and category left empty): a year
  // holds tens of thousands of lines, and a page shows 25 rows — `describeSaleEntries` fills in the ones shown.
  const withItems = opts.withItems !== false;
  const saleSelect = { id: true, createdAt: true, transactionNumber: true, totalAmount: true, totalProfit: true, exchangeId: true, ...(withItems && { items: { select: { productName: true, soldUnitId: true, quantity: true } } }) };
  const [allSales, allReturns, repairs, expenses, purchases, supplierReturns, damagedLines, laterLosses] = await Promise.all([
    prisma.transaction.findMany({ where: revenueWhere(tenantId, from, to), select: saleSelect }) as Promise<SaleRow[]>,
    prisma.transaction.findMany({ where: { tenantId, type: 'return', status: { not: 'cancelled' }, createdAt: { gte: from, lte: to } }, select: saleSelect }) as Promise<SaleRow[]>,
    repairsPnl(tenantId, from, to),
    prisma.expense.findMany({ where: expensesWhere(tenantId, from, to), select: { id: true, date: true, title: true, category: true, amount: true, recipient: true } }),
    periodPurchases(tenantId, from, to),
    prisma.supplierReturn.findMany({ where: { tenantId, status: { not: 'cancelled' }, createdAt: { gte: from, lte: to } }, select: { id: true, createdAt: true, number: true, supplierId: true, totalValue: true } }),
    // Damaged products brought back in the period (those of a plain return are written off at once).
    prisma.transactionItem.findMany({
      where: { returnCondition: 'damaged', soldUnitId: null, transaction: { tenantId, type: 'return', status: { not: 'cancelled' }, createdAt: { gte: from, lte: to } } },
      select: { transactionId: true, productName: true, quantity: true, originalItemId: true, costPrice: true },
    }),
    // Items kept in defective stock, then declared a loss in the period (devices, products of exchanges).
    prisma.transactionItem.findMany({
      where: { defectiveStatus: 'written_off', returnCondition: 'damaged', costPrice: { gt: 0 }, defectiveUpdatedAt: { gte: from, lte: to }, transaction: { tenantId, type: 'return', status: { not: 'cancelled' } } },
      select: { id: true, productName: true, soldUnitId: true, quantity: true, costPrice: true, defectiveUpdatedAt: true, transaction: { select: { transactionNumber: true, exchangeId: true } } },
    }),
  ]);
  // Loss on each return's damaged products written off at once: their original cost, which the return line (0) did
  // not take back. A product kept in defective stock took its cost back: no loss until it is written off.
  const originalCost = new Map(
    (await prisma.transactionItem.findMany({ where: { id: { in: damagedLines.map((l) => l.originalItemId).filter(Boolean) as string[] } }, select: { id: true, costPrice: true } })).map((o) => [o.id, num(o.costPrice)]),
  );
  const writtenOff = new Map<string, { cost: number; names: string[] }>();
  for (const l of damagedLines) {
    const loss = r2(((originalCost.get(l.originalItemId ?? '') ?? 0) - num(l.costPrice)) * l.quantity);
    if (loss <= 0) continue;
    const w = writtenOff.get(l.transactionId) ?? { cost: 0, names: [] };
    w.cost = r2(w.cost + loss);
    w.names.push(l.quantity > 1 ? `${l.quantity} × ${l.productName}` : l.productName);
    writtenOff.set(l.transactionId, w);
  }
  const lossOf = (id: string) => writtenOff.get(id)?.cost ?? 0;

  // Product exchanges: both halves become one row.
  const exchangeIds = [...new Set([...allSales, ...allReturns].map((t) => t.exchangeId).filter(Boolean))] as string[];
  const exchanges = exchangeIds.length
    ? await prisma.exchange.findMany({ where: { tenantId, id: { in: exchangeIds } }, select: { id: true, exchangeNumber: true, createdAt: true } })
    : [];
  const exchangeItems = exchangeIds.length
    ? await prisma.transactionItem.findMany({ where: { transaction: { tenantId, exchangeId: { in: exchangeIds } } }, select: { transactionId: true, productName: true, soldUnitId: true, quantity: true } })
    : [];
  const itemsOf = (id?: string) => exchangeItems.filter((i) => i.transactionId === id);
  const sales = allSales.filter((t) => !t.exchangeId);
  const returns = allReturns.filter((t) => !t.exchangeId);
  const exchangeRows: PnlEntry[] = exchanges.map((e) => {
    const sale = allSales.find((t) => t.exchangeId === e.id);
    const ret = allReturns.find((t) => t.exchangeId === e.id);
    const back = itemsOf(ret?.id);
    const out = itemsOf(sale?.id);
    return {
      id: e.id,
      date: e.createdAt.toISOString(),
      type: 'exchange' as const,
      reference: e.exchangeNumber,
      description: `${describeItems(back)} → ${describeItems(out)}`,
      category: categoryOfItems([...back, ...out]),
      income: r2(num(sale?.totalAmount) - num(ret?.totalAmount)), // the difference paid (+) or given back (−)
      expense: 0,
      stock: 0,
      // The margin the swap changed; a damaged item's cost is on its own write-off row.
      profitImpact: r2(num(sale?.totalProfit) + num(ret?.totalProfit) + (ret ? lossOf(ret.id) : 0)),
    };
  });
  const exchangeNumberOf = new Map(exchanges.map((e) => [e.id, e.exchangeNumber]));
  const writeOffRows: PnlEntry[] = [
    ...allReturns
      .filter((t) => writtenOff.has(t.id))
      .map((t) => ({
        id: `wo-${t.id}`,
        date: t.createdAt.toISOString(),
        type: 'write_off' as const,
        reference: (t.exchangeId && exchangeNumberOf.get(t.exchangeId)) || t.transactionNumber,
        description: writtenOff.get(t.id)!.names.join(', '),
        category: 'products',
        income: 0,
        expense: lossOf(t.id),
        stock: 0,
        profitImpact: -lossOf(t.id),
      })),
    ...laterLosses.map((l) => ({
      id: `wo-${l.id}`,
      date: l.defectiveUpdatedAt!.toISOString(),
      type: 'write_off' as const,
      reference: (l.transaction.exchangeId && exchangeNumberOf.get(l.transaction.exchangeId)) || l.transaction.transactionNumber,
      description: l.productName,
      category: l.soldUnitId ? 'devices' : 'products',
      income: 0,
      expense: r2(num(l.costPrice) * l.quantity),
      stock: 0,
      profitImpact: -r2(num(l.costPrice) * l.quantity),
    })),
  ];
  const suppliers = new Map(
    (
      await prisma.supplier.findMany({
        where: { id: { in: [...new Set([...purchases.counted.map((p) => p.supplierId), ...supplierReturns.map((r) => r.supplierId)])] } },
        select: { id: true, name: true },
      })
    ).map((s) => [s.id, s.name]),
  );
  const describe = (items?: SaleItem[]) => (items ? describeItems(items) : '');
  const saleCategory = (items?: SaleItem[]) => (items ? categoryOfItems(items) : '');
  const rows: PnlEntry[] = [
    ...sales.map((s) => ({
      id: s.id,
      date: s.createdAt.toISOString(),
      type: 'sale' as const,
      reference: s.transactionNumber,
      description: describe(s.items),
      category: saleCategory(s.items),
      income: num(s.totalAmount),
      expense: 0,
      stock: 0,
      profitImpact: num(s.totalProfit),
    })),
    ...returns.map((s) => ({
      id: s.id,
      date: s.createdAt.toISOString(),
      type: 'return' as const,
      reference: s.transactionNumber,
      description: describe(s.items),
      category: saleCategory(s.items),
      income: -num(s.totalAmount), // a refund reduces revenue
      expense: 0,
      stock: 0,
      // The margin given back (the goods are back in stock at cost); a damaged item's cost is on its write-off row.
      profitImpact: r2(num(s.totalProfit) + lossOf(s.id)),
    })),
    ...exchangeRows,
    ...writeOffRows,
    ...repairs.rows.map((r) => ({
      id: r.repair.id,
      date: r.repair.realizedAt!.toISOString(),
      type: 'repair' as const,
      reference: r.repair.repairNumber,
      description: r.repair.deviceDescription,
      category: 'repairs',
      income: r.revenue,
      expense: r.totalCost,
      stock: 0,
      profitImpact: r.profit,
    })),
    // Money given back on a repair, on the day it is given back (the repair keeps its own day).
    ...repairs.refundRows.map((x) => ({
      id: x.id,
      date: x.refundedAt.toISOString(),
      type: 'repair_refund' as const,
      reference: x.refundNumber,
      description: `${x.repair.repairNumber} · ${x.repair.deviceDescription} — ${x.reason}`,
      category: 'repairs',
      income: -num(x.amount),
      expense: 0,
      stock: 0,
      profitImpact: -num(x.amount),
    })),
    ...expenses.map((e) => ({
      id: e.id,
      date: e.date.toISOString(),
      type: 'expense' as const,
      reference: '',
      description: e.recipient ? `${e.title} — ${e.recipient}` : e.title,
      category: e.category,
      income: 0,
      expense: num(e.amount),
      stock: 0,
      profitImpact: -num(e.amount),
    })),
    ...purchases.counted.map((p) => ({
      id: p.id,
      date: p.date.toISOString(),
      type: 'purchase' as const,
      reference: p.number,
      description: suppliers.get(p.supplierId) ?? '',
      category: p.kind,
      income: 0,
      expense: 0,
      stock: p.total,
      profitImpact: 0,
    })),
    ...supplierReturns.map((r) => ({
      id: r.id,
      date: r.createdAt.toISOString(),
      type: 'supplier_return' as const,
      reference: r.number,
      description: suppliers.get(r.supplierId) ?? '',
      category: 'supplier_return',
      income: 0,
      expense: 0,
      stock: -num(r.totalValue), // the goods leave the stock at their purchase cost
      profitImpact: 0,
    })),
  ];
  return rows.sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : a.id < b.id ? -1 : 1));
}

type SaleItem = { productName: string; soldUnitId: string | null; quantity: number };
type SaleRow = { id: string; createdAt: Date; transactionNumber: string; totalAmount: unknown; totalProfit: unknown; exchangeId: string | null; items?: SaleItem[] };

const describeItems = (items: SaleItem[]) =>
  items
    .slice(0, 3)
    .map((i) => (i.quantity > 1 ? `${i.quantity} × ${i.productName}` : i.productName))
    .join(', ') + (items.length > 3 ? ` +${items.length - 3}` : '');
const categoryOfItems = (items: SaleItem[]) => {
  const devices = items.some((i) => i.soldUnitId);
  const products = items.some((i) => !i.soldUnitId);
  return devices && products ? 'mixed' : devices ? 'devices' : 'products';
};

/** Fills in the description and category of the sale and return rows given (read without their lines). */
export async function describeSaleEntries(rows: PnlEntry[]) {
  const ids = rows.filter((r) => r.type === 'sale' || r.type === 'return').map((r) => r.id);
  if (!ids.length) return rows;
  const items = await prisma.transactionItem.findMany({ where: { transactionId: { in: ids } }, select: { transactionId: true, productName: true, soldUnitId: true, quantity: true }, orderBy: { id: 'asc' } });
  const byTx = new Map<string, SaleItem[]>();
  for (const i of items) (byTx.get(i.transactionId) ?? byTx.set(i.transactionId, []).get(i.transactionId)!).push(i);
  return rows.map((r) => (r.type === 'sale' || r.type === 'return' ? { ...r, description: describeItems(byTx.get(r.id) ?? []), category: categoryOfItems(byTx.get(r.id) ?? []) } : r));
}
