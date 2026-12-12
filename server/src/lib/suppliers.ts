import { prisma } from './prisma.js';
import { isoDay } from './pagination.js';
import { num, parseJson, r2 } from './serialize.js';
import { balanceEffectOf, outstandingOf, type Settlement } from './supplierReturns.js';

/**
 * What the business owes its suppliers. Two kinds of purchase documents carry a debt:
 * - confirmed supplier invoices: total − non-voided payments;
 * - submitted purchase orders that have no confirmed invoice: once an order's invoice is confirmed, the order's debt
 *   and payments move to it, so the same purchase is never counted twice. While that invoice is still a draft (not
 *   counted), the order keeps its debt — it never disappears from the balance.
 * Draft and cancelled documents owe nothing.
 * Supplier returns lower it by the value of the goods sent back, less what the supplier refunded or replaced (a credit
 * note is that same reduction on paper). Below zero, the supplier owes us.
 */

export interface SupplierBalance {
  invoiceCount: number;
  /** Every purchase order of the supplier, whatever its status (received, invoiced, draft…), as listed on its page. */
  orderCount: number;
  totalPurchases: number;
  totalPaid: number;
  outstanding: number;
  overdue: number;
  overdueCount: number;
  /** Still owed to us on supplier returns (not refunded, credited or replaced yet). */
  returnsPending: number;
}

export const startOfToday = () => {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  return d;
};

/** Cancelled orders whose payment was kept by the supplier as a credit (marked when cancelling, CP-23). */
async function keptAsCredit(tenantId: string, supplierId: string | { in: string[] }) {
  const orders = await prisma.supplierOrder.findMany({
    where: { tenantId, supplierId, status: 'cancelled', amountPaid: { gt: 0 }, payments: { contains: '"supplier_credit"' } },
    select: { id: true, supplierId: true, orderNumber: true, amountPaid: true, payments: true },
  });
  return orders.filter((o) => parseJson<{ kind?: string }[]>(o.payments, []).some((p) => p.kind === 'supplier_credit'));
}

export function invoiceState(inv: { status: string; total: unknown; amountPaid: unknown; dueDate: Date | null }) {
  const total = num(inv.total);
  const paid = num(inv.amountPaid);
  const remaining = r2(Math.max(0, total - paid));
  const paymentStatus = remaining <= 0 && total > 0 ? 'paid' : paid > 0 ? 'partial' : 'unpaid';
  const overdue = inv.status === 'confirmed' && remaining > 0 && !!inv.dueDate && inv.dueDate < startOfToday();
  return { remaining, paymentStatus, overdue };
}

/** Purchase orders whose debt has moved to their (confirmed) invoice. */
export async function invoicedOrderIds(tenantId: string) {
  const rows = await prisma.supplierInvoice.findMany({
    where: { tenantId, status: 'confirmed', supplierOrderId: { not: null } },
    select: { supplierOrderId: true },
  });
  return new Set(rows.map((r) => r.supplierOrderId!));
}

export async function supplierBalances(tenantId: string, ids: string[]) {
  const [invoices, orders, invoiced, orderCounts, returns] = await Promise.all([
    prisma.supplierInvoice.findMany({
      where: { tenantId, supplierId: { in: ids }, status: 'confirmed' },
      select: { supplierId: true, status: true, total: true, amountPaid: true, dueDate: true },
    }),
    prisma.supplierOrder.findMany({
      where: { tenantId, supplierId: { in: ids }, status: { notIn: ['draft', 'cancelled'] } },
      select: { id: true, supplierId: true, totalAmount: true, amountPaid: true, amountRemaining: true },
    }),
    invoicedOrderIds(tenantId),
    prisma.supplierOrder.groupBy({ by: ['supplierId'], where: { tenantId, supplierId: { in: ids } }, _count: { _all: true } }),
    prisma.supplierReturn.findMany({ where: { tenantId, supplierId: { in: ids }, status: { not: 'cancelled' } } }),
  ]);
  const credits = await keptAsCredit(tenantId, { in: ids });
  const out = new Map<string, SupplierBalance>();
  for (const id of ids) out.set(id, { invoiceCount: 0, orderCount: 0, totalPurchases: 0, totalPaid: 0, outstanding: 0, overdue: 0, overdueCount: 0, returnsPending: 0 });
  for (const r of returns) {
    const b = out.get(r.supplierId)!;
    b.outstanding -= balanceEffectOf(r);
    b.returnsPending += outstandingOf(r);
  }
  for (const inv of invoices) {
    const b = out.get(inv.supplierId)!;
    const st = invoiceState(inv);
    b.invoiceCount++;
    b.totalPurchases += num(inv.total);
    b.totalPaid += num(inv.amountPaid);
    b.outstanding += st.remaining;
    if (st.overdue) (b.overdue += st.remaining), b.overdueCount++;
  }
  for (const c of orderCounts) out.get(c.supplierId)!.orderCount = c._count._all;
  // Amounts only: an invoiced order's debt and payments are counted through its invoice.
  for (const o of orders) {
    if (invoiced.has(o.id)) continue;
    const b = out.get(o.supplierId)!;
    b.totalPurchases += num(o.totalAmount);
    b.totalPaid += num(o.amountPaid);
    b.outstanding += num(o.amountRemaining);
  }
  // Cancelled orders whose payment the supplier kept (CP-23): money the supplier owes us.
  for (const o of credits) {
    const b = out.get(o.supplierId)!;
    b.totalPaid += num(o.amountPaid);
    b.outstanding -= num(o.amountPaid);
  }
  for (const b of out.values()) for (const k of ['totalPurchases', 'totalPaid', 'outstanding', 'overdue', 'returnsPending'] as const) b[k] = r2(b[k]);
  return out;
}

export interface StatementEntry {
  date: string;
  kind: 'invoice' | 'order' | 'payment' | 'order_payment' | 'return' | 'return_refund' | 'return_replacement';
  reference: string;
  documentId: string;
  supplierRef?: string | null;
  method?: string | null;
  paymentReference?: string | null;
  dueDate?: string | null;
  overdue?: boolean;
  remaining?: number;
  debit: number; // purchase (increases what is owed)
  credit: number; // payment (decreases it)
  balance: number; // running amount owed after this line
}

/**
 * Account statement: every purchase (invoice / non-invoiced order) and every payment, oldest first, with a running
 * balance. Lines before `from` are summed into the opening balance.
 */
export async function supplierStatement(tenantId: string, supplierId: string, from?: Date, to?: Date) {
  const [invoices, orders, invoiced, returns] = await Promise.all([
    prisma.supplierInvoice.findMany({
      where: { tenantId, supplierId, status: 'confirmed' },
      include: { payments: { where: { voidedAt: null } } },
    }),
    prisma.supplierOrder.findMany({ where: { tenantId, supplierId, status: { notIn: ['draft', 'cancelled'] } } }),
    invoicedOrderIds(tenantId),
    prisma.supplierReturn.findMany({ where: { tenantId, supplierId, status: { not: 'cancelled' } } }),
  ]);
  const credits = await keptAsCredit(tenantId, supplierId);
  const lines: Omit<StatementEntry, 'balance'>[] = [];
  const overdueInvoices = [];
  for (const inv of invoices) {
    const st = invoiceState(inv);
    lines.push({
      date: inv.invoiceDate.toISOString(),
      kind: 'invoice',
      reference: inv.number,
      documentId: inv.id,
      supplierRef: inv.supplierRef,
      dueDate: inv.dueDate?.toISOString() ?? null,
      overdue: st.overdue,
      remaining: st.remaining,
      debit: num(inv.total),
      credit: 0,
    });
    if (st.overdue) overdueInvoices.push({ id: inv.id, number: inv.number, dueDate: inv.dueDate!.toISOString(), remaining: st.remaining });
    for (const p of inv.payments) {
      lines.push({ date: p.paidAt.toISOString(), kind: 'payment', reference: inv.number, documentId: inv.id, method: p.method, paymentReference: p.reference, debit: 0, credit: num(p.amount) });
    }
  }
  for (const o of orders) {
    if (invoiced.has(o.id)) continue;
    lines.push({ date: o.orderedAt.toISOString(), kind: 'order', reference: o.orderNumber, documentId: o.id, debit: num(o.totalAmount), credit: 0, remaining: num(o.amountRemaining) });
    for (const p of parseJson<{ amount: number; createdAt: string; note?: string }[]>(o.payments, [])) {
      lines.push({ date: p.createdAt, kind: 'order_payment', reference: o.orderNumber, documentId: o.id, method: 'cash', paymentReference: p.note ?? null, debit: 0, credit: num(p.amount) });
    }
  }
  // A cancelled order the supplier kept the payment of (CP-23): its payments stand, with no purchase against them.
  for (const o of credits) {
    for (const p of parseJson<{ amount: number; createdAt: string; note?: string; kind?: string }[]>(o.payments, [])) {
      if (p.kind || !(num(p.amount) > 0)) continue;
      lines.push({ date: p.createdAt, kind: 'order_payment', reference: o.orderNumber, documentId: o.id, method: 'cash', paymentReference: 'Avoir (commande annulée)', debit: 0, credit: num(p.amount) });
    }
  }
  // Returns: the goods sent back lower the balance; money refunded or goods replaced by the supplier settle that.
  for (const r of returns) {
    lines.push({ date: r.createdAt.toISOString(), kind: 'return', reference: r.number, documentId: r.id, debit: 0, credit: num(r.totalValue), remaining: outstandingOf(r) });
    for (const st of parseJson<Settlement[]>(r.settlements, [])) {
      if (st.kind === 'credit_note') continue; // the credit note is the return's own reduction, on paper
      lines.push({ date: st.at, kind: st.kind === 'refund' ? 'return_refund' : 'return_replacement', reference: r.number, documentId: r.id, method: st.method ?? null, paymentReference: st.reference ?? null, debit: num(st.amount), credit: 0 });
    }
  }
  // By day; on the same day purchases come before payments and returns, then by time.
  const isPurchase = (l: { kind: string }) => (l.kind === 'invoice' || l.kind === 'order' ? 0 : 1);
  lines.sort((a, b) => isoDay(new Date(a.date)).localeCompare(isoDay(new Date(b.date))) || isPurchase(a) - isPurchase(b) || a.date.localeCompare(b.date));
  let balance = 0;
  let opening = 0;
  const entries: StatementEntry[] = [];
  for (const l of lines) {
    balance = r2(balance + l.debit - l.credit);
    const d = new Date(l.date);
    if (from && d < from) opening = balance;
    else if (!to || d <= to) entries.push({ ...l, balance });
  }
  const inRange = (k: 'debit' | 'credit') => r2(entries.reduce((s, e) => s + e[k], 0));
  return {
    openingBalance: opening,
    entries,
    period: { purchases: inRange('debit'), payments: inRange('credit'), closingBalance: entries.length ? entries.at(-1)!.balance : opening },
    totals: {
      purchases: r2(lines.reduce((s, l) => s + l.debit, 0)),
      paid: r2(lines.reduce((s, l) => s + l.credit, 0)),
      outstanding: balance,
      overdue: r2(overdueInvoices.reduce((s, i) => s + i.remaining, 0)),
    },
    overdueInvoices: overdueInvoices.sort((a, b) => a.dueDate.localeCompare(b.dueDate)),
  };
}
