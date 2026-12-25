import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { prisma, transactionWithRetry } from './prisma.js';
import { badRequest, notFound } from './errors.js';
import { num, r2 } from './serialize.js';
import { makeRef } from './refs.js';
import { moveStock } from './stock.js';
import { moveCaisse } from './caisse.js';
import type { AuthContext } from './auth.js';
import { resolveStoreId } from './tenant.js';
import { businessZone, lineWarranty } from './warranty.js';
import { RETURN_REFUND_METHODS, assertDiscountLimits, assertSeller, lockSales, moneyHeld, priceLines, sellUnit, takeBack, totals, withoutChange, writeReturn } from './sales.js';

/**
 * Product exchange (swap) at the till: a customer brings back item(s) of one of their sales — typically because it
 * does not work — and leaves with other item(s) of the shop.
 *
 * Accounting (same rules as everywhere else, see docs/accounting.md):
 * - the items brought back are a customer return (type "return") worth what the customer paid for them;
 * - the replacements are a new sale (type "sale") at the shop's own prices (catalogue price, device price);
 * - the value of the return pays for the new sale first (payment method "exchange", never cash);
 * - the difference is collected from the customer (balance > 0) or paid back to them (balance < 0), and only its cash
 *   part moves the drawer. An even exchange moves no money.
 * Everything — returned items, stock, devices, both records, payments, drawer, the exchange row — is written in one
 * database transaction: it all happens or nothing does.
 */

export const EXCHANGE_REASONS = ['defective', 'incompatible', 'changed_mind', 'other'] as const;
/** Ways to collect a difference (no credit: an exchange is settled on the spot). */
const COLLECT_METHODS = ['cash', 'card', 'bank_transfer', 'check', 'mobile_money'] as const;
/** The return's value applied to the new sale. Not money: never in the drawer, never counted as collected. */
export const EXCHANGE_CREDIT = 'exchange';

const qty = z.coerce.number().int('Quantité invalide').min(1, 'La quantité doit être positive').max(1000);

export const exchangeSchema = z
  .object({
    originalTransactionId: z.string().min(1, 'Choisissez la vente d’origine'),
    reason: z.enum(EXCHANGE_REASONS),
    reasonNote: z.string().trim().max(500).optional().nullable(),
    returnItems: z
      .array(
        z.object({
          transactionItemId: z.string().optional().nullable(),
          soldUnitId: z.string().optional().nullable(),
          quantity: qty.default(1),
          // resellable: back in available stock · damaged: a product is written off, a device is quarantined.
          condition: z.enum(['resellable', 'damaged']),
        }),
      )
      .min(1, 'Choisissez l’article rendu')
      .max(50),
    replacementItems: z
      .array(z.object({ productId: z.string().optional().nullable(), soldUnitId: z.string().optional().nullable(), quantity: qty.default(1) }))
      .min(1, 'Choisissez l’article de remplacement')
      .max(50),
    discountAmount: z.coerce.number().min(0, 'Remise invalide').default(0),
    employeeId: z.string().optional().nullable(),
    payments: z
      .array(z.object({ method: z.enum(COLLECT_METHODS), amount: z.coerce.number().min(0), reference: z.string().trim().max(120).optional().nullable() }))
      .max(5)
      .default([]),
    refundMethod: z.enum(RETURN_REFUND_METHODS).default('cash'),
    refundReference: z.string().trim().max(120).optional().nullable(),
  })
  .superRefine((v, ctx) => {
    if (v.reason === 'other' && !v.reasonNote) ctx.addIssue({ code: 'custom', path: ['reasonNote'], message: 'Précisez le motif' });
    for (const [i, r] of v.returnItems.entries()) {
      if (!r.transactionItemId && !r.soldUnitId) ctx.addIssue({ code: 'custom', path: ['returnItems', i], message: 'Article rendu invalide' });
    }
    for (const [i, r] of v.replacementItems.entries()) {
      if (!!r.productId === !!r.soldUnitId) ctx.addIssue({ code: 'custom', path: ['replacementItems', i], message: 'Article de remplacement invalide' });
    }
  });
export type ExchangeInput = z.infer<typeof exchangeSchema>;

const REASON_LABEL: Record<(typeof EXCHANGE_REASONS)[number], string> = {
  defective: 'Défectueux / ne fonctionne pas',
  incompatible: 'Incompatible',
  changed_mind: 'Changement d’avis',
  other: 'Autre',
};

export async function processExchange(auth: AuthContext, input: ExchangeInput) {
  const storeId = await resolveStoreId(auth.tenantId, auth.storeId);
  const exchangeNumber = makeRef('ECH');
  // Known up front: both records it writes (the return and the replacement sale) carry it.
  const exchangeId = randomUUID();

  return transactionWithRetry(async (tx) => {
    await lockSales(tx, auth.tenantId, [input.originalTransactionId]);
    // 1. The original sale: of this business, not cancelled, fully paid (a credit sale is settled first).
    const original = await tx.transaction.findFirst({
      where: { id: input.originalTransactionId, tenantId: auth.tenantId, type: { in: ['sale', 'credit', 'exchange'] }, status: { not: 'cancelled' } },
    });
    if (!original) throw notFound('Transaction', input.originalTransactionId);
    if (num(original.amountRemaining) > 0) throw badRequest('Cette vente n’est pas soldée : encaissez le reste avant un échange');

    // 2. What comes back, taken from that very sale (atomic: never twice). Its value is what the customer paid.
    const reason = `Échange ${exchangeNumber} — ${REASON_LABEL[input.reason]}${input.reasonNote ? ` : ${input.reasonNote}` : ''}`;
    const taken = await takeBack(
      tx,
      auth,
      input.returnItems.map((r) => ({ ...r, originalTransactionId: original.id, refundAmount: Number.MAX_SAFE_INTEGER })),
      reason,
    );
    const credit = r2(taken.lines.reduce((s, l) => s + l.paid, 0));
    // Nothing owed is not enough: a "credit" payment settles a sale without any money received (a cent per line of
    // rounding is allowed).
    if (r2(credit - (await moneyHeld(tx, original.id))) > 0.01 * taken.lines.length) throw badRequest('Cette vente n’est pas soldée : encaissez le reste avant un échange');

    // 3. The replacements, at the shop's own prices (never a price sent by the browser), checked available.
    const returnedUnits = new Set(taken.lines.map((l) => l.soldUnitId).filter(Boolean));
    const items = [];
    for (const r of input.replacementItems) {
      if (r.soldUnitId) {
        if (returnedUnits.has(r.soldUnitId)) throw badRequest('L’appareil rendu ne peut pas être son propre remplacement');
        const unit = await tx.soldUnit.findFirst({ where: { id: r.soldUnitId, tenantId: auth.tenantId } });
        if (!unit) throw notFound('Sold unit', r.soldUnitId);
        if (unit.reservedAt && unit.reservedByCustomerId && unit.reservedByCustomerId !== original.customerId) throw badRequest(`${unit.brand} ${unit.model} est réservé pour un autre client`);
        items.push({ soldUnitId: unit.id, quantity: 1, unitPrice: num(unit.salePrice) });
      } else {
        const product = await tx.product.findFirst({ where: { id: r.productId!, tenantId: auth.tenantId, status: { not: 'archived' } } });
        if (!product) throw notFound('Product', r.productId!);
        items.push({ productId: product.id, quantity: r.quantity, unitPrice: num(product.retailPrice) });
      }
    }
    // Same checks as a sale: devices not sold / quarantined / returned to supplier, one device once.
    const lines = await priceLines(tx, auth.tenantId, items);
    const zone = await businessZone(auth.tenantId);
    assertDiscountLimits(auth, lines, input.discountAmount);
    // Same tax rate as the original sale; the discount can bring the replacements down to 0, never below.
    const t = totals(lines, input.discountAmount, num(original.taxRate));
    const total = t.totalAmount;
    const balance = r2(total - credit);
    const applied = r2(Math.min(credit, total));

    // 4. The difference.
    let collected: { method: string; amount: number; reference?: string | null }[] = [];
    let refund = 0;
    if (balance > 0) {
      const paid = r2(input.payments.reduce((s, p) => s + p.amount, 0));
      if (paid < balance) throw badRequest(`Reste à encaisser : ${balance.toFixed(2)} DH`);
      collected = withoutChange(input.payments, r2(paid - balance));
    } else if (balance < 0) {
      refund = -balance;
      if (input.refundMethod !== 'cash' && input.refundMethod !== 'card' && !input.refundReference) throw badRequest('Référence requise pour ce mode de remboursement');
    }
    const settlementMethod = balance > 0 ? [...new Set(collected.map((p) => p.method))].join('+') : balance < 0 ? input.refundMethod : null;
    const settlementReference = balance > 0 ? collected.map((p) => p.reference).filter(Boolean).join(', ') || null : balance < 0 ? input.refundReference || null : null;

    // 5. The return: its value goes to the new sale, any excess is paid back (cash leaves the drawer).
    const employeeId = await assertSeller(auth, storeId, input.employeeId ?? original.employeeId);
    const ret = await writeReturn(tx, auth, {
      storeId,
      lines: taken.lines.map((l) => ({ ...l, refund: l.paid })),
      customerId: original.customerId,
      reason,
      exchangeId,
      // The item brought back is kept in the shop's defective stock (no loss): a manager decides what becomes of it.
      keepDefective: true,
      payments: [
        { method: EXCHANGE_CREDIT, amount: applied, reference: exchangeNumber },
        ...(refund > 0 ? [{ method: input.refundMethod, amount: refund, reference: input.refundReference }] : []),
      ],
    });

    // 6. The new sale, paid by the return's value plus what was collected.
    const sale = await tx.transaction.create({
      data: {
        tenantId: auth.tenantId,
        storeId,
        cashierId: auth.userId,
        employeeId,
        customerId: original.customerId,
        transactionNumber: makeRef('TRX'),
        type: 'sale',
        status: 'completed',
        subtotal: t.subtotal,
        taxAmount: t.taxAmount,
        taxRate: num(original.taxRate),
        discountAmount: input.discountAmount,
        totalAmount: total,
        amountPaid: total,
        amountRemaining: 0,
        totalCost: t.totalCost,
        totalProfit: t.totalProfit,
        originalTransactionId: original.id,
        exchangeId,
        notes: `Échange ${exchangeNumber} (vente d’origine ${original.transactionNumber})`,
        items: {
          create: lines.map((l) => ({
            productId: l.productId,
            soldUnitId: l.soldUnitId,
            productName: l.productName,
            sku: l.sku,
            quantity: l.quantity,
            unitPrice: l.unitPrice,
            costPrice: l.costPrice,
            discount: l.discount,
            totalPrice: l.totalPrice,
            profit: l.profit,
            saleMode: l.saleMode,
            variants: l.variants,
            // The replacement's own warranty, from the day of the exchange.
            ...lineWarranty(l.warranty ?? null, new Date(), zone),
          })),
        },
        payments: {
          create: [{ method: EXCHANGE_CREDIT, amount: applied, reference: exchangeNumber }, ...collected]
            .filter((p) => p.amount > 0)
            .map((p) => ({ method: p.method, amount: r2(p.amount), reference: p.reference ?? null })),
        },
      },
    });
    for (const l of lines) {
      if (l.soldUnitId) await sellUnit(tx, auth, l.soldUnitId, sale.id, original.customerId);
      else if (l.productId) {
        // Atomic: refuses when the stock is not there, even with another till selling it at the same moment.
        await moveStock(tx, { tenantId: auth.tenantId, productId: l.productId, delta: -l.quantity, type: 'sale', reference: sale.transactionNumber, notes: `Échange ${exchangeNumber}`, storeId, userId: auth.userId });
      }
    }
    const cashIn = r2(collected.filter((p) => p.method === 'cash').reduce((s, p) => s + p.amount, 0));
    if (cashIn > 0) {
      await moveCaisse(tx, {
        tenantId: auth.tenantId,
        storeId,
        delta: cashIn,
        type: 'sale',
        reason: `Complément échange ${exchangeNumber} - ${sale.transactionNumber}`,
        transactionId: sale.id,
        transactionNumber: sale.transactionNumber,
        userId: auth.userId,
      });
    }

    // 7. The audit row tying it all together.
    const exchange = await tx.exchange.create({
      data: {
        id: exchangeId,
        tenantId: auth.tenantId,
        storeId,
        exchangeNumber,
        originalTransactionId: original.id,
        returnTransactionId: ret.transaction.id,
        saleTransactionId: sale.id,
        customerId: original.customerId,
        userId: auth.userId,
        employeeId,
        reason: input.reason,
        reasonNote: input.reasonNote || null,
        returnedValue: credit,
        replacementTotal: total,
        discountAmount: input.discountAmount,
        balance,
        settlementMethod,
        settlementReference,
      },
    });
    return { exchange, cashIn, cashOut: balance < 0 && input.refundMethod === 'cash' ? refund : 0 };
  });
}

/** An exchange with its three sales records and the people involved, for the summary / receipt. */
export async function loadExchange(tenantId: string, id: string) {
  const e = await prisma.exchange.findFirst({ where: { tenantId, OR: [{ id }, { exchangeNumber: id }] } });
  if (!e) throw notFound('Exchange', id);
  const [txs, customer, user, employee, store] = await Promise.all([
    prisma.transaction.findMany({
      where: { tenantId, id: { in: [e.originalTransactionId, e.returnTransactionId, e.saleTransactionId] } },
      include: { items: true, payments: true },
    }),
    e.customerId ? prisma.customer.findFirst({ where: { id: e.customerId, tenantId }, select: { id: true, firstName: true, lastName: true, phone: true } }) : null,
    prisma.user.findFirst({ where: { id: e.userId, tenantId }, select: { id: true, firstName: true, lastName: true } }),
    e.employeeId ? prisma.employee.findFirst({ where: { id: e.employeeId, tenantId }, select: { id: true, firstName: true, lastName: true } }) : null,
    e.storeId ? prisma.store.findFirst({ where: { id: e.storeId, tenantId }, select: { id: true, name: true, address: true, city: true, phone: true } }) : null,
  ]);
  const byId = new Map(txs.map((t) => [t.id, t]));
  const brief = (t: (typeof txs)[number] | undefined) =>
    t && {
      id: t.id,
      transactionNumber: t.transactionNumber,
      createdAt: t.createdAt.toISOString(),
      totalAmount: r2(num(t.totalAmount)),
      subtotal: r2(num(t.subtotal)),
      taxAmount: r2(num(t.taxAmount)),
      discountAmount: r2(num(t.discountAmount)),
      items: t.items.map((i) => ({
        id: i.id,
        productName: i.productName,
        sku: i.sku,
        quantity: i.quantity,
        unitPrice: r2(num(i.unitPrice)),
        totalPrice: r2(num(i.totalPrice)),
        returnCondition: i.returnCondition,
        warrantyValue: i.warrantyValue,
        warrantyUnit: i.warrantyUnit,
        warrantyExpiresAt: i.warrantyExpiresAt?.toISOString() ?? null,
      })),
      payments: t.payments.map((p) => ({ method: p.method, amount: r2(num(p.amount)), reference: p.reference })),
    };
  return {
    id: e.id,
    exchangeNumber: e.exchangeNumber,
    createdAt: e.createdAt.toISOString(),
    reason: e.reason,
    reasonNote: e.reasonNote,
    returnedValue: r2(num(e.returnedValue)),
    replacementTotal: r2(num(e.replacementTotal)),
    discountAmount: r2(num(e.discountAmount)),
    balance: r2(num(e.balance)),
    settlementMethod: e.settlementMethod,
    settlementReference: e.settlementReference,
    customer,
    user,
    employee,
    store,
    original: brief(byId.get(e.originalTransactionId)),
    returned: brief(byId.get(e.returnTransactionId)),
    sale: brief(byId.get(e.saleTransactionId)),
  };
}
