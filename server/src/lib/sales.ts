import { z } from 'zod';
import { prisma, Prisma, transactionWithRetry, type Tx } from './prisma.js';
import { HttpError, badRequest, conflict, notFound } from './errors.js';
import { num, r2 } from './serialize.js';
import { makeRef } from './refs.js';
import { moveStock } from './stock.js';
import { lockDrawer, moveCaisse } from './caisse.js';
import { actsAsManager, isManager, type AuthContext } from './auth.js';
import { resolveStoreId } from './tenant.js';
import { businessZone, deviceWarranty, lineWarranty, productWarranty, warrantyEnd, type Warranty } from './warranty.js';
import { createUnit } from '../routes/soldUnits.js';

export const paymentSchema = z.object({
  method: z.enum(['cash', 'card', 'bank_transfer', 'check', 'mobile_money', 'credit']).default('cash'),
  amount: z.coerce.number().min(0),
  reference: z.string().optional().nullable(),
});

const saleItemSchema = z.object({
  productId: z.string().optional().nullable(),
  soldUnitId: z.string().optional().nullable(),
  quantity: z.coerce.number().int().min(1),
  unitPrice: z.coerce.number().min(0),
  discount: z.coerce.number().min(0).optional(),
  saleMode: z.enum(['unit', 'pack']).optional(),
});

export const checkoutSchema = z.object({
  customerId: z.string().optional().nullable(),
  employeeId: z.string().optional().nullable(),
  items: z.array(saleItemSchema).min(1, 'Le panier est vide').max(1000, 'Trop de lignes'),
  type: z.enum(['sale', 'credit', 'reservation', 'exchange']).default('sale'),
  payments: z.array(paymentSchema).max(50, 'Trop de paiements').default([]),
  // Negative = supplement (customer chose to pay more than the total).
  discountAmount: z.coerce.number().optional(),
  taxRate: z.coerce.number().min(0).max(100).default(0),
  notes: z.string().optional().nullable(),
  // One per checkout screen (H-02): the same sale sent again (double click, network retry) is recorded once and the
  // first answer is given back. It becomes the sale's id.
  requestId: z.string().uuid().optional(),
});
export type CheckoutInput = z.infer<typeof checkoutSchema>;

export const tradeInDeviceSchema = z.object({
  brand: z.string().min(1),
  model: z.string().min(1),
  deviceType: z.enum(['phone', 'tablet', 'laptop', 'macbook', 'watch']).default('phone'),
  condition: z.string().default('grade_a'),
  tradeInValue: z.coerce.number().positive(),
  storage: z.string().optional(),
  ram: z.string().optional(),
  color: z.string().optional(),
  imei: z.string().optional(),
  serialNumber: z.string().optional(),
  batteryHealth: z.coerce.number().int().min(0).max(100).optional(),
  estimatedSalePrice: z.coerce.number().min(0).optional(),
  notes: z.string().optional(),
});

/**
 * Who the sale is credited to. A seller's own account always sells as themself (the seller record linked to their
 * account, never one sent by the browser). A manager account picks the seller, required when the shop has sellers.
 */
export async function assertSeller(auth: AuthContext, storeId: string | null, employeeId?: string | null): Promise<string | null> {
  if (!isManager(auth.roles)) {
    const own = await prisma.employee.findFirst({ where: { tenantId: auth.tenantId, userId: auth.userId, isActive: true }, select: { id: true } });
    return own?.id ?? null;
  }
  if (employeeId && !(await prisma.employee.count({ where: { id: employeeId, tenantId: auth.tenantId } }))) throw badRequest('Vendeur introuvable');
  const count = await prisma.employee.count({
    where: { tenantId: auth.tenantId, isActive: true, OR: [{ storeId: null }, { storeId: storeId ?? undefined }] },
  });
  if (count > 0 && !employeeId) throw badRequest('Sélectionnez le vendeur qui a réalisé la vente');
  return employeeId || null;
}

export interface PricedLine {
  productId: string | null;
  soldUnitId: string | null;
  productName: string;
  sku: string | null;
  quantity: number;
  unitPrice: number;
  costPrice: number;
  discount: number;
  totalPrice: number;
  profit: number;
  saleMode: string | null;
  variants: string | null;
  /** Catalogue price of one piece (the box price shared out for a box); not saved, used for the discount limit. */
  listPrice?: number;
  /** Warranty given with it (the product's, or the device's own), saved on the sale line as it is now. */
  warranty?: Warranty | null;
}

export async function priceLines(tx: Tx, tenantId: string, items: CheckoutInput['items']) {
  const lines: PricedLine[] = [];
  const unitIds = items.map((i) => i.soldUnitId).filter(Boolean);
  if (new Set(unitIds).size !== unitIds.length) throw badRequest('Le même appareil figure deux fois dans le panier');
  for (const item of items) {
    if (item.soldUnitId) {
      const unit = await tx.soldUnit.findFirst({ where: { id: item.soldUnitId, tenantId } });
      if (!unit) throw notFound('Sold unit', item.soldUnitId);
      if (unit.soldAt) throw badRequest(`${unit.brand} ${unit.model} est déjà vendu`);
      if (unit.returnedToSupplierAt) throw badRequest(`${unit.brand} ${unit.model} a été retourné au fournisseur`);
      if (unit.defectiveAt) throw badRequest(`${unit.brand} ${unit.model} est en quarantaine (retour défectueux) : remettez-le en vente après contrôle`);
      const cost = num(unit.purchasePrice) + num(unit.repairCost);
      const total = Math.max(0, r2(item.unitPrice - (item.discount ?? 0)));
      lines.push({
        productId: null,
        soldUnitId: unit.id,
        productName: `${unit.brand} ${unit.model}`,
        sku: unit.imei || unit.serialNumber || unit.ref,
        quantity: 1,
        unitPrice: item.unitPrice,
        costPrice: r2(cost),
        discount: item.discount ?? 0,
        totalPrice: total,
        profit: r2(total - cost),
        saleMode: null,
        variants: JSON.stringify({ brand: unit.brand, model: unit.model, storage: unit.storage ?? '', color: unit.color ?? '' }),
        listPrice: num(unit.salePrice),
        warranty: deviceWarranty(unit),
      });
      continue;
    }
    if (!item.productId) throw badRequest('Article invalide');
    const product = await tx.product.findFirst({ where: { id: item.productId, tenantId } });
    if (!product) throw notFound('Product', item.productId);
    const cost = num(product.costPrice);
    const total = Math.max(0, r2(item.unitPrice * item.quantity - (item.discount ?? 0)));
    lines.push({
      productId: product.id,
      soldUnitId: null,
      productName: item.saleMode === 'pack' && product.packSize ? `${product.name} (boîte ×${product.packSize})` : product.name,
      sku: product.sku,
      quantity: item.quantity,
      unitPrice: item.unitPrice,
      costPrice: cost,
      discount: item.discount ?? 0,
      totalPrice: total,
      profit: r2(total - cost * item.quantity),
      saleMode: item.saleMode ?? null,
      variants: product.variants,
      listPrice:
        item.saleMode === 'pack' && product.packSize && product.packSize >= 2 && num(product.packRetailPrice) > 0
          ? num(product.packRetailPrice) / product.packSize
          : num(product.retailPrice),
      warranty: productWarranty(product),
    });
  }
  return lines;
}

/**
 * Takes the change handed back out of the payments: from the cash first (change is given from the drawer, so the
 * drawer records only the cash that stays), then from the last payments. Payments left at 0 are dropped.
 */
export function withoutChange<P extends { method: string; amount: number }>(payments: P[], change: number): P[] {
  const out = payments.filter((p) => p.amount > 0).map((p) => ({ ...p }));
  let left = r2(change);
  const order = out.map((_, i) => i).sort((a, b) => Number(out[b].method === 'cash') - Number(out[a].method === 'cash') || b - a);
  for (const i of order) {
    if (left <= 0) break;
    const take = Math.min(left, out[i].amount);
    out[i].amount = r2(out[i].amount - take);
    left = r2(left - take);
  }
  return out.filter((p) => p.amount > 0);
}

export function totals(lines: PricedLine[], discountAmount: number, taxRate: number) {
  // A discount can bring the sale down to 0, never below (a negative total would take money out of the figures).
  const subtotal = r2(lines.reduce((s, l) => s + l.totalPrice, 0));
  if (discountAmount > subtotal) throw badRequest('La remise ne peut pas dépasser le total de la vente');
  const taxAmount = r2(((subtotal - discountAmount) * taxRate) / 100);
  const totalAmount = r2(subtotal + taxAmount - discountAmount);
  const totalCost = r2(lines.reduce((s, l) => s + l.costPrice * l.quantity, 0));
  const totalProfit = r2(lines.reduce((s, l) => s + l.profit, 0) - discountAmount);
  return { subtotal, taxAmount, totalAmount, totalCost, totalProfit };
}

/** Most a seller can take off the catalogue price without a manager (the owner's decision of 2026-12-11). */
export const SELLER_MAX_DISCOUNT = 0.1;

/**
 * A seller (any account but a manager or the owner on their own account) sells at 90 % of the catalogue price at
 * least, on each line and on the whole sale, and never lowers a price below its cost. A price the customer pays above
 * the catalogue (or a negative discount) has no limit. The message never tells the cost.
 */
export function assertDiscountLimits(auth: Pick<AuthContext, 'roles' | 'sellerMode'>, lines: PricedLine[], discountAmount: number) {
  if (actsAsManager(auth)) return;
  const refuse = () => {
    throw new HttpError(400, `Remise trop élevée : au-delà de ${SELLER_MAX_DISCOUNT * 100} % ou sous le prix d’achat, demandez à un responsable`, 'DISCOUNT_LIMIT');
  };
  const eps = 0.005;
  let listSum = 0;
  let costSum = 0;
  for (const l of lines) {
    const list = r2((l.listPrice ?? l.unitPrice) * l.quantity);
    const cost = r2(l.costPrice * l.quantity);
    listSum += list;
    costSum += cost;
    const lowered = list <= 0 || l.totalPrice < list - eps;
    if (!lowered) continue;
    if (l.totalPrice < r2(list * (1 - SELLER_MAX_DISCOUNT)) - eps) refuse();
    if (l.totalPrice < cost - eps) refuse();
  }
  if (discountAmount <= 0) return;
  const net = r2(lines.reduce((s, l) => s + l.totalPrice, 0) - discountAmount);
  if (net < r2(listSum * (1 - SELLER_MAX_DISCOUNT)) - eps) refuse();
  if (net < r2(costSum) - eps) refuse();
}

/** Totals for the cart without saving anything (POST /checkout/preview). */
export async function previewCart(auth: AuthContext, input: CheckoutInput) {
  const lines = await priceLines(prisma, auth.tenantId, input.items);
  return { items: lines, ...totals(lines, input.discountAmount ?? 0, input.taxRate) };
}

/**
 * Records a sale:
 *  - sale / credit / exchange: stock goes out, phones are marked sold, cash goes in the drawer;
 *  - reservation: phones are put aside for the customer against a deposit (nothing leaves stock yet).
 * Selling a phone reserved by someone else turns that customer's deposit into a refund to pay back.
 */
export async function createSale(
  auth: AuthContext,
  input: CheckoutInput,
  opts: { tradeInDevices?: z.infer<typeof tradeInDeviceSchema>[] } = {},
) {
  const storeId = await resolveStoreId(auth.tenantId, auth.storeId);
  const employeeId = await assertSeller(auth, storeId, input.employeeId);
  const needsCustomer = input.type === 'credit' || input.type === 'reservation' || (opts.tradeInDevices?.length ?? 0) > 0;
  if (needsCustomer && !input.customerId) throw badRequest('Sélectionnez un client');
  if (input.customerId) {
    const c = await prisma.customer.findFirst({ where: { id: input.customerId, tenantId: auth.tenantId } });
    if (!c) throw notFound('Customer', input.customerId);
  }
  if (input.type === 'reservation' && input.items.some((i) => !i.soldUnitId)) {
    throw badRequest('Les réservations ne concernent que les appareils');
  }
  const already = async (db: Tx | typeof prisma) => {
    if (!input.requestId) return null;
    const done = await db.transaction.findUnique({ where: { id: input.requestId } });
    if (done && done.tenantId !== auth.tenantId) throw conflict('Cette vente a déjà été enregistrée');
    return done && { transaction: done, cashIn: 0 };
  };
  const first = await already(prisma);
  if (first) return first;

  // The store's drawer is locked first: two sales of the same shop are recorded one after the other (CP-40), so they
  // never fail on each other's drawer or stock rows; a conflict with another kind of operation is retried.
  return transactionWithRetry(async (tx) => {
    await lockDrawer(tx, storeId);
    const repeated = await already(tx);
    if (repeated) return repeated;
    const lines = await priceLines(tx, auth.tenantId, input.items);
    // Warranties start when the goods are handed over: now, or when a reservation is completed.
    const zone = await businessZone(auth.tenantId);
    const handedOver = input.type === 'reservation' ? null : new Date();
    const discount = input.discountAmount ?? 0;
    assertDiscountLimits(auth, lines, discount);
    const t = totals(lines, discount, input.taxRate);
    const tradeInValue = r2((opts.tradeInDevices ?? []).reduce((s, d) => s + d.tradeInValue, 0));
    const paid = r2(input.payments.reduce((s, p) => s + p.amount, 0));
    const due = Math.max(0, r2(t.totalAmount - tradeInValue));
    const amountPaid = r2(Math.min(paid, due) + tradeInValue);
    const amountRemaining = Math.max(0, r2(t.totalAmount - amountPaid));
    const status = input.type === 'reservation' ? 'pending' : amountRemaining > 0 ? 'partial' : 'completed';
    if (input.type === 'sale' && amountRemaining > 0) {
      throw badRequest('Paiement insuffisant : utilisez la vente à crédit pour laisser un reste à payer');
    }

    const transaction = await tx.transaction.create({
      data: {
        ...(input.requestId ? { id: input.requestId } : {}),
        tenantId: auth.tenantId,
        storeId,
        cashierId: auth.userId,
        employeeId,
        customerId: input.customerId || null,
        transactionNumber: makeRef('TRX'),
        type: input.type,
        status,
        subtotal: t.subtotal,
        taxAmount: t.taxAmount,
        taxRate: input.taxRate,
        discountAmount: discount,
        totalAmount: t.totalAmount,
        amountPaid,
        amountRemaining,
        totalCost: t.totalCost,
        totalProfit: t.totalProfit,
        tradeInValue,
        notes: input.notes || null,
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
            ...lineWarranty(l.warranty ?? null, handedOver, zone),
          })),
        },
        payments: {
          // Change is never recorded: payments are capped so they add up to what is due.
          create: withoutChange(input.payments, r2(Math.max(0, paid - due))).map((p) => ({
            method: p.method,
            amount: p.amount,
            reference: p.reference ?? null,
          })),
        },
      },
    });

    if (input.type === 'reservation') {
      const unitLines = lines.filter((l) => l.soldUnitId);
      const sum = unitLines.reduce((s, l) => s + l.totalPrice, 0) || 1;
      for (const l of unitLines) {
        // Only a phone nobody has reserved (CP-12): the second of two reservations, even at the same moment, is refused
        // instead of taking the phone and the first customer's deposit with it.
        const done = await tx.soldUnit.updateMany({
          where: { id: l.soldUnitId!, tenantId: auth.tenantId, reservedAt: null, soldAt: null },
          data: {
            reservedAt: new Date(),
            reservedByCustomerId: input.customerId,
            reservationDeposit: r2((amountPaid * l.totalPrice) / sum),
            reservationTransactionId: transaction.id,
          },
        });
        if (done.count !== 1) throw conflict(`${l.productName} est déjà réservé`);
      }
    } else {
      for (const l of lines) {
        if (l.soldUnitId) await sellUnit(tx, auth, l.soldUnitId, transaction.id, input.customerId ?? null);
        else if (l.productId) {
          await moveStock(tx, {
            tenantId: auth.tenantId,
            productId: l.productId,
            delta: -l.quantity,
            type: 'sale',
            reference: transaction.transactionNumber,
            notes: 'Product sold',
            storeId,
            userId: auth.userId,
          });
        }
      }
    }

    for (const device of opts.tradeInDevices ?? []) {
      await createUnit(
        tx,
        { tenantId: auth.tenantId, userId: auth.userId, storeId },
        {
          deviceType: device.deviceType,
          brand: device.brand,
          model: device.model,
          storage: device.storage,
          ram: device.ram,
          color: device.color,
          condition: device.condition,
          imei: device.imei || null,
          serialNumber: device.serialNumber || null,
          batteryHealth: device.batteryHealth ?? null,
          purchasePrice: device.tradeInValue,
          salePrice: device.estimatedSalePrice ?? Math.round(device.tradeInValue * 1.3),
          notes: device.notes,
        },
        {
          tradeInAt: new Date(),
          tradeInFromCustomerId: input.customerId,
          tradeInValue: device.tradeInValue,
          tradeInTransactionId: transaction.id,
        },
      );
    }

    const cashIn = r2(
      (await tx.payment.findMany({ where: { transactionId: transaction.id, method: 'cash' } })).reduce((s, p) => s + num(p.amount), 0),
    );
    if (cashIn > 0) {
      await moveCaisse(tx, {
        tenantId: auth.tenantId,
        storeId,
        delta: cashIn,
        type: 'sale',
        reason: `${input.type === 'reservation' ? 'Acompte réservation' : 'Paiement espèces'} - ${transaction.transactionNumber}`,
        transactionId: transaction.id,
        transactionNumber: transaction.transactionNumber,
        userId: auth.userId,
      });
    }
    return { transaction, cashIn };
  });
}

/**
 * What the customer really paid on a reservation for this phone (CP-10): every payment made on the reservation, not
 * only the first deposit, shared between its phones by their price. Older reservations without their sale fall back
 * to the deposit stored on the phone.
 */
async function paidOnReservation(tx: Tx, unit: { id: string; reservationDeposit: unknown; reservationTransactionId: string | null }) {
  const res = unit.reservationTransactionId ? await tx.transaction.findUnique({ where: { id: unit.reservationTransactionId }, include: { items: true } }) : null;
  if (!res || res.status === 'cancelled') return num(unit.reservationDeposit);
  const phones = res.items.filter((i) => i.soldUnitId);
  const mine = phones.find((i) => i.soldUnitId === unit.id);
  const total = phones.reduce((s, i) => s + num(i.totalPrice), 0);
  if (!mine || total <= 0) return num(unit.reservationDeposit);
  return r2((num(res.amountPaid) * num(mine.totalPrice)) / total);
}

/** Marks a phone sold; if someone else had reserved it, what they paid on the reservation becomes a refund to pay back. */
export async function sellUnit(tx: Tx, auth: AuthContext, unitId: string, transactionId: string, customerId: string | null) {
  const unit = await tx.soldUnit.findUniqueOrThrow({ where: { id: unitId } });
  if (unit.reservedAt && unit.reservedByCustomerId && unit.reservedByCustomerId !== customerId) {
    const deposit = await paidOnReservation(tx, unit);
    if (deposit > 0) {
      await tx.reservationRefund.create({
        data: {
          tenantId: auth.tenantId,
          soldUnitId: unit.id,
          customerId: unit.reservedByCustomerId,
          transactionId: unit.reservationTransactionId,
          amount: deposit,
          reason: 'Appareil vendu à un autre client',
        },
      });
    }
    if (unit.reservationTransactionId) {
      await tx.transaction.update({
        where: { id: unit.reservationTransactionId },
        data: { status: 'cancelled', cancelReason: 'Appareil vendu à un autre client', cancelledAt: new Date(), amountRemaining: 0 },
      });
    }
  }
  // Atomic: of two tills selling the same phone at the same moment, only one sale goes through.
  const done = await tx.soldUnit.updateMany({
    where: { id: unit.id, tenantId: auth.tenantId, soldAt: null, returnedToSupplierAt: null },
    data: {
      soldAt: new Date(),
      transactionId,
      customerId,
      reservedAt: null,
      reservedByCustomerId: null,
      reservationDeposit: null,
      reservationExpiresAt: null,
      reservationTransactionId: null,
      // The same last day as on the receipt (sale day on the business's clocks + the length).
      warrantyExpiresAt: deviceWarranty(unit) ? warrantyEnd(new Date(), deviceWarranty(unit)!, await businessZone(auth.tenantId)) : null,
    },
  });
  if (done.count !== 1) throw conflict(`${unit.brand} ${unit.model} est déjà vendu`);
}

/**
 * Locks sales until the end of the transaction, always in the same order. Everything that gives money back on a sale
 * or changes what is owed on it starts with this, so two of them never work from the same figures. It must be the
 * FIRST statement of the transaction: what is read after it is then what the previous one left.
 */
export async function lockSales(tx: Tx, tenantId: string, ids: string[]) {
  const unique = [...new Set(ids)].sort();
  if (unique.length) await tx.$queryRaw`SELECT id FROM \`Transaction\` WHERE tenantId = ${tenantId} AND id IN (${Prisma.join(unique)}) ORDER BY id FOR UPDATE`;
}

/**
 * Adds a payment to a sale with a remaining balance (credit sales, reservations).
 * A reservation that becomes fully paid is completed: the phones are handed over (marked sold).
 */
export async function addTransactionPayment(auth: AuthContext, transactionId: string, payment: z.infer<typeof paymentSchema>) {
  return transactionWithRetry(async (tx) => {
    await lockSales(tx, auth.tenantId, [transactionId]); // a return may be lowering what is owed at this moment
    const t = await tx.transaction.findFirst({ where: { id: transactionId, tenantId: auth.tenantId }, include: { items: true } });
    if (!t) throw notFound('Transaction', transactionId);
    if (t.status === 'cancelled') throw badRequest('Transaction annulée');
    const remaining = num(t.amountRemaining);
    if (remaining <= 0) throw badRequest('Cette transaction est déjà réglée');
    const amount = r2(Math.min(payment.amount, remaining));
    if (amount <= 0) throw badRequest('Montant invalide');
    await tx.payment.create({ data: { transactionId: t.id, method: payment.method, amount, reference: payment.reference ?? null } });
    const newRemaining = r2(remaining - amount);
    await tx.transaction.update({
      where: { id: t.id },
      data: {
        amountPaid: r2(num(t.amountPaid) + amount),
        amountRemaining: newRemaining,
        status: newRemaining <= 0 ? 'completed' : t.type === 'reservation' ? 'pending' : 'partial',
      },
    });
    if (newRemaining <= 0 && t.type === 'reservation') {
      for (const item of t.items) if (item.soldUnitId) await sellUnit(tx, auth, item.soldUnitId, t.id, t.customerId);
      // Handed over now: the warranties of the reservation start today.
      const zone = await businessZone(auth.tenantId);
      for (const item of t.items)
        if (item.warrantyValue && item.warrantyUnit && !item.warrantyExpiresAt)
          await tx.transactionItem.update({ where: { id: item.id }, data: lineWarranty({ value: item.warrantyValue, unit: item.warrantyUnit as Warranty['unit'] }, new Date(), zone) });
    }
    if (payment.method === 'cash') {
      await moveCaisse(tx, {
        tenantId: auth.tenantId,
        storeId: t.storeId,
        delta: amount,
        type: 'sale',
        reason: `${t.type === 'reservation' ? 'Solde réservation' : 'Paiement crédit'} - ${t.transactionNumber}`,
        transactionId: t.id,
        transactionNumber: t.transactionNumber,
        userId: auth.userId,
      });
    }
    return { cashIn: payment.method === 'cash' ? amount : 0 };
  });
}

export const RETURN_REFUND_METHODS = ['cash', 'card', 'bank_transfer', 'check', 'mobile_money'] as const;

export const returnSchema = z.object({
  customerId: z.string().optional().nullable(),
  reason: z.string().trim().max(500).optional().nullable(),
  refundMethod: z.enum(RETURN_REFUND_METHODS).default('cash'),
  refundReference: z.string().trim().max(120).optional().nullable(),
  items: z
    .array(
      z.object({
        soldUnitId: z.string().optional().nullable(),
        transactionItemId: z.string().optional().nullable(),
        productId: z.string().optional().nullable(),
        productName: z.string(),
        originalTransactionId: z.string().optional().nullable(),
        originalAmount: z.coerce.number().min(0).optional(),
        refundAmount: z.coerce.number().min(0),
        quantity: z.coerce.number().int().min(1).default(1),
        // resellable: back in stock (its cost leaves the cost of sales) · damaged: a product is written off (its cost
        // stays a cost), a phone goes back to inventory flagged defective so its IMEI history stays whole.
        condition: z.enum(['resellable', 'damaged']).default('resellable'),
      }),
    )
    .min(1),
});

/** What the customer actually paid for part of a sale line: its share of the sale total (sale discount and tax included). */
export function paidShare(lineTotal: number, sale: { subtotal: unknown; totalAmount: unknown }) {
  const subtotal = num(sale.subtotal);
  if (subtotal <= 0) return r2(lineTotal);
  return r2((lineTotal * num(sale.totalAmount)) / subtotal);
}

export type ReturnItemInput = {
  soldUnitId?: string | null;
  transactionItemId?: string | null;
  originalTransactionId?: string | null;
  quantity: number;
  /** Requested refund; capped at what was paid. */
  refundAmount: number;
  condition: 'resellable' | 'damaged';
};
export type ReturnLine = {
  productId: string | null;
  soldUnitId: string | null;
  name: string;
  sku: string | null;
  quantity: number;
  /** What was paid for it (the most that can be given back). */
  paid: number;
  refund: number;
  cost: number;
  originalTx: string | null;
  originalItemId: string | null;
  condition: 'resellable' | 'damaged';
};

/**
 * The line of a sale that really sold this device and was not returned yet: the only thing a refund can rest on. A
 * return record, a cancelled sale (its money was given back then) or a reservation whose device was not handed over
 * is not one.
 */
export function soldDeviceLine(tx: Tx, tenantId: string, unitId: string, transactionId: string) {
  return tx.transactionItem.findFirst({
    where: {
      soldUnitId: unitId,
      transactionId,
      returnedQuantity: 0,
      transaction: { tenantId, OR: [{ type: { in: ['sale', 'credit', 'exchange'] }, status: { not: 'cancelled' } }, { type: 'reservation', status: 'completed' }] },
    },
    include: { transaction: { select: { subtotal: true, totalAmount: true } } },
  });
}

/**
 * Takes items of past sales back, atomically: a device only while it is still sold on that sale, a product line only
 * up to what is left of it (two returns at the same moment can never exceed what was sold). A device that came back
 * not working is quarantined (defectiveAt): it is never offered for sale again until it is checked and released.
 * Everything is checked within the business (`auth.tenantId`).
 */
export async function takeBack(tx: Tx, auth: AuthContext, items: ReturnItemInput[], reason: string | null | undefined) {
  const lines: ReturnLine[] = [];
  let customerId: string | null = null;
  const unitIds = items.map((i) => i.soldUnitId).filter(Boolean);
  if (new Set(unitIds).size !== unitIds.length) throw badRequest('Le même appareil figure deux fois dans le retour');
  for (const item of items) {
    if (item.soldUnitId) {
      const unit = await tx.soldUnit.findFirst({ where: { id: item.soldUnitId, tenantId: auth.tenantId } });
      if (!unit) throw notFound('Sold unit', item.soldUnitId);
      if (!unit.soldAt || !unit.transactionId) throw badRequest(`${unit.brand} ${unit.model} n'est pas vendu`);
      if (item.originalTransactionId && item.originalTransactionId !== unit.transactionId) throw badRequest(`${unit.brand} ${unit.model} n'a pas été vendu sur cette vente`);
      // Never the listed price: a device only marked as sold on a sale that does not contain it was paid by nobody.
      const saleLine = await soldDeviceLine(tx, auth.tenantId, unit.id, unit.transactionId);
      if (!saleLine) {
        if (await tx.transaction.count({ where: { id: unit.transactionId, tenantId: auth.tenantId, status: 'cancelled' } })) throw badRequest('Cette vente a été annulée : son argent a déjà été rendu');
        throw badRequest(`${unit.brand} ${unit.model} n'a pas été vendu sur cette vente`);
      }
      // The phone cannot be in stock twice (CP-25): bought back or taken in trade meanwhile, it cannot also come back here.
      if (unit.imei && (await tx.soldUnit.count({ where: { tenantId: auth.tenantId, imei: unit.imei, soldAt: null, returnedToSupplierAt: null, id: { not: unit.id } } }))) {
        throw conflict(`${unit.brand} ${unit.model} (IMEI ${unit.imei}) est déjà de nouveau en stock : ce retour est impossible`);
      }
      const damaged = item.condition === 'damaged';
      const note = damaged ? `Retour client défectueux${reason ? ` : ${reason}` : ''}` : null;
      // Only one return per sold device: the update applies only while it is still marked sold.
      const done = await tx.soldUnit.updateMany({
        where: { id: unit.id, tenantId: auth.tenantId, soldAt: { not: null }, transactionId: unit.transactionId },
        data: {
          soldAt: null,
          returnedAt: new Date(),
          transactionId: null,
          customerId: null,
          warrantyExpiresAt: null,
          ...(damaged && { defectiveAt: new Date(), defectiveReason: reason || null }),
          ...(note && { notes: unit.notes ? `${unit.notes}\n${note}` : note }),
        },
      });
      if (done.count !== 1) throw conflict(`${unit.brand} ${unit.model} a déjà été retourné`);
      const lineDone = await tx.transactionItem.updateMany({ where: { id: saleLine.id, returnedQuantity: 0 }, data: { returnedQuantity: 1 } });
      if (lineDone.count !== 1) throw conflict(`${unit.brand} ${unit.model} a déjà été retourné`);
      const paid = paidShare(num(saleLine.totalPrice), saleLine.transaction);
      customerId ??= unit.customerId;
      lines.push({
        productId: null,
        soldUnitId: unit.id,
        name: `${unit.brand} ${unit.model}`,
        sku: unit.imei || unit.serialNumber,
        quantity: 1,
        paid,
        refund: r2(Math.min(item.refundAmount, paid)),
        // The cost the sale recorded for this device (what its profit was computed on), not today's purchase price /
        // repair cost: those can have been edited since, and the return must take back exactly what the sale charged.
        cost: num(saleLine.costPrice),
        originalTx: unit.transactionId,
        originalItemId: saleLine.id,
        condition: item.condition,
      });
      continue;
    }
    if (!item.transactionItemId) throw badRequest('Article de vente introuvable');
    const original = await tx.transactionItem.findFirst({
      where: {
        id: item.transactionItemId,
        soldUnitId: null,
        ...(item.originalTransactionId && { transactionId: item.originalTransactionId }),
        transaction: { tenantId: auth.tenantId, type: { in: ['sale', 'credit', 'exchange'] }, status: { not: 'cancelled' } },
      },
      include: { transaction: { select: { customerId: true, subtotal: true, totalAmount: true } } },
    });
    if (!original) throw notFound('Transaction item', item.transactionItemId);
    const returnable = original.quantity - original.returnedQuantity;
    if (item.quantity > returnable) throw badRequest(`Quantité retournable pour « ${original.productName} » : ${returnable}`);
    // Atomic: two returns of the same line at the same moment can never exceed what was sold.
    const done = await tx.transactionItem.updateMany({
      where: { id: original.id, returnedQuantity: { lte: original.quantity - item.quantity } },
      data: { returnedQuantity: { increment: item.quantity } },
    });
    if (done.count !== 1) throw conflict(`« ${original.productName} » a déjà été retourné`);
    const paid = paidShare((num(original.totalPrice) / original.quantity) * item.quantity, original.transaction);
    customerId ??= original.transaction.customerId;
    lines.push({
      productId: original.productId,
      soldUnitId: null,
      name: original.productName,
      sku: original.sku,
      quantity: item.quantity,
      paid,
      refund: r2(Math.min(item.refundAmount, paid)),
      cost: num(original.costPrice) * item.quantity,
      originalTx: original.transactionId,
      originalItemId: original.id,
      condition: item.condition,
    });
  }
  return { lines, customerId };
}

/**
 * Money really received on a sale and not given back yet. A "credit" payment only notes that the customer will pay
 * later: it is not money. What earlier returns credited went to the debt first; only the rest was given back.
 */
export async function moneyHeld(tx: Tx, saleId: string) {
  const sale = await tx.transaction.findUniqueOrThrow({ where: { id: saleId }, include: { items: { select: { id: true } }, payments: { where: { method: 'credit' } } } });
  const earlier = await tx.transactionItem.aggregate({
    where: {
      transaction: { type: 'return', status: { not: 'cancelled' } },
      // Old returns may not name the sale line, only the sale.
      OR: [{ originalItemId: { in: sale.items.map((i) => i.id) } }, { originalItemId: null, transaction: { originalTransactionId: sale.id } }],
    },
    _sum: { totalPrice: true },
  });
  const paid = num(sale.amountPaid) - sale.payments.reduce((s, p) => s + num(p.amount), 0);
  // A sale's total is what was paid + what is owed + the debt its returns cancelled.
  const debtCancelled = Math.max(0, num(sale.totalAmount) - num(sale.amountPaid) - num(sale.amountRemaining));
  return Math.max(0, r2(paid - (num(earlier._sum.totalPrice) - debtCancelled)));
}

/**
 * How each line of a plain return is given back: the debt left on its own sale goes down first, then money is given
 * back, never more than what was really received on that sale. Lines end up with what they are really credited for.
 */
async function settleRefunds(tx: Tx, lines: ReturnLine[]) {
  let moneyBack = 0;
  let debtReduced = 0;
  for (const saleId of new Set(lines.map((l) => l.originalTx!))) {
    const sale = await tx.transaction.findUniqueOrThrow({ where: { id: saleId }, select: { amountRemaining: true, transactionNumber: true } });
    let held = await moneyHeld(tx, saleId);
    const owed = Math.max(0, num(sale.amountRemaining));
    let left = owed;
    for (const l of lines.filter((x) => x.originalTx === saleId)) {
      const toDebt = r2(Math.min(l.refund, left));
      const toMoney = r2(Math.min(l.refund - toDebt, held));
      left = r2(left - toDebt);
      held = r2(held - toMoney);
      l.refund = r2(toDebt + toMoney);
      moneyBack = r2(moneyBack + toMoney);
    }
    if (left === owed) continue;
    debtReduced = r2(debtReduced + owed - left);
    await tx.transaction.update({ where: { id: saleId }, data: { amountRemaining: left, ...(left <= 0 && { status: 'completed' }) } });
  }
  return { moneyBack, debtReduced };
}

/**
 * Writes the return (type "return") for lines taken back: stock comes back (a damaged product is then written off),
 * the refund is recorded with the given payments, and the cash part of it leaves the drawer.
 */
export async function writeReturn(
  tx: Tx,
  auth: AuthContext,
  o: {
    storeId: string | null;
    lines: ReturnLine[];
    customerId: string | null;
    reason: string | null;
    payments: { method: string; amount: number; reference?: string | null }[];
    /** Part of the refund that lowered the customer's debt instead of being given back: no money moves for it. */
    debtReduced?: number;
    number?: string;
    /** Set when the return is the first half of a product exchange. */
    exchangeId?: string;
    /**
     * Damaged products are kept in the shop's defective stock (at their cost, no loss yet) instead of being written off
     * at once: a manager later puts them back on sale or writes them off (lib/defective.ts). Product exchanges do this.
     */
    keepDefective?: boolean;
  },
) {
  // A damaged product written off at once does not come back: its cost stays a cost of sales (the loss). Kept in
  // defective stock (exchanges), or resellable, or a device (quarantined): the cost comes back like any return.
  const writtenOffNow = (l: ReturnLine) => l.condition === 'damaged' && !l.soldUnitId && !o.keepDefective;
  const reversedCost = (l: ReturnLine) => (writtenOffNow(l) ? 0 : l.cost);
  const refundTotal = r2(o.lines.reduce((s, l) => s + l.refund, 0));
  const totalCost = r2(o.lines.reduce((s, l) => s + reversedCost(l), 0));
  const payments = o.payments.filter((p) => p.amount > 0);
  const transaction = await tx.transaction.create({
    data: {
      tenantId: auth.tenantId,
      storeId: o.storeId,
      cashierId: auth.userId,
      customerId: o.customerId,
      transactionNumber: o.number ?? makeRef('RET'),
      type: 'return',
      status: 'completed',
      subtotal: refundTotal,
      totalAmount: refundTotal,
      amountPaid: r2(refundTotal - (o.debtReduced ?? 0)),
      notes: o.debtReduced ? `Dette du client réduite de ${o.debtReduced.toFixed(2)} DH` : null,
      totalCost,
      // The sale's profit is lost, but the goods are back: net effect = cost taken back − refund.
      totalProfit: r2(totalCost - refundTotal),
      originalTransactionId: o.lines[0]?.originalTx ?? null,
      returnReason: o.reason || null,
      exchangeId: o.exchangeId ?? null,
      items: {
        create: o.lines.map((l) => ({
          productId: l.productId,
          soldUnitId: l.soldUnitId,
          productName: l.name,
          sku: l.sku,
          quantity: l.quantity,
          unitPrice: r2(l.refund / l.quantity),
          costPrice: r2(reversedCost(l) / l.quantity),
          totalPrice: l.refund,
          profit: r2(reversedCost(l) - l.refund),
          originalItemId: l.originalItemId,
          returnCondition: l.condition,
          // Damaged: a product is written off at once, a device is kept aside (quarantined) until a manager decides.
          // Damaged: a device, or a product kept aside (exchange), waits in defective stock for a manager's decision;
          // otherwise a product is written off at once.
          ...(l.condition === 'damaged' && { defectiveStatus: writtenOffNow(l) ? 'written_off' : 'quarantined', defectiveUpdatedAt: new Date() }),
        })),
      },
      payments: payments.length ? { create: payments.map((p) => ({ method: p.method, amount: r2(p.amount), reference: p.reference || null })) } : undefined,
    },
  });
  for (const l of o.lines) {
    if (!l.productId) continue;
    const move = { tenantId: auth.tenantId, productId: l.productId, reference: transaction.transactionNumber, storeId: o.storeId, userId: auth.userId };
    await moveStock(tx, { ...move, delta: l.quantity, type: 'return', notes: 'Retour client' });
    // Damaged: recorded coming back, then written off, so the inventory history shows both.
    // A damaged product never goes back to the sellable stock: written off (casse), or moved to defective stock.
    if (l.condition === 'damaged') {
      await moveStock(tx, {
        ...move,
        delta: -l.quantity,
        type: writtenOffNow(l) ? 'damage' : 'defective',
        notes: `${writtenOffNow(l) ? 'Retour client défectueux' : 'Mis en stock défectueux'}${o.reason ? ` : ${o.reason}` : ''}`,
      });
    }
  }
  const cashOut = r2(payments.filter((p) => p.method === 'cash').reduce((s, p) => s + p.amount, 0));
  if (cashOut > 0) {
    await moveCaisse(tx, {
      tenantId: auth.tenantId,
      storeId: o.storeId,
      delta: -cashOut,
      type: 'return_refund',
      reason: `Remboursement retour - ${transaction.transactionNumber}`,
      transactionId: transaction.id,
      transactionNumber: transaction.transactionNumber,
      userId: auth.userId,
    });
  }
  return { transaction, refundTotal };
}

/**
 * Customer return, linked to the sale line it comes from. The refund is capped at what the customer paid for the
 * returned quantity (worked out here, never taken from the request); a line can only be returned up to what was sold,
 * and the checks are atomic so a double click never refunds twice. The original sale is kept: its lines record the
 * returned quantity. On a sale not fully paid, the refund lowers what is owed on it first (settleRefunds); only the
 * rest is given back, and leaves the drawer only when paid in cash.
 */
export async function processReturn(auth: AuthContext, input: z.infer<typeof returnSchema>) {
  const storeId = await resolveStoreId(auth.tenantId, auth.storeId);
  if (input.refundMethod !== 'cash' && input.refundMethod !== 'card' && !input.refundReference) {
    throw badRequest('Référence requise pour ce mode de remboursement');
  }
  // The sales concerned, found first so they can be locked before anything is read for good.
  const [units, saleLines] = await Promise.all([
    prisma.soldUnit.findMany({ where: { tenantId: auth.tenantId, id: { in: input.items.map((i) => i.soldUnitId).filter(Boolean) as string[] } }, select: { transactionId: true } }),
    prisma.transactionItem.findMany({
      where: { id: { in: input.items.map((i) => i.transactionItemId).filter(Boolean) as string[] }, transaction: { tenantId: auth.tenantId } },
      select: { transactionId: true },
    }),
  ]);
  const saleIds = [...units, ...saleLines].map((x) => x.transactionId).filter(Boolean) as string[];
  return transactionWithRetry(async (tx) => {
    await lockSales(tx, auth.tenantId, saleIds);
    const taken = await takeBack(tx, auth, input.items, input.reason);
    // A device sold on another sale in the meantime: that sale is not locked, so start again.
    if (taken.lines.some((l) => !saleIds.includes(l.originalTx!))) throw conflict('Cette vente vient de changer, réessayez');
    const { moneyBack, debtReduced } = await settleRefunds(tx, taken.lines);
    const { transaction } = await writeReturn(tx, auth, {
      storeId,
      lines: taken.lines,
      customerId: input.customerId || taken.customerId,
      reason: input.reason || null,
      payments: [{ method: input.refundMethod, amount: moneyBack, reference: input.refundReference }],
      debtReduced,
    });
    return { transaction, moneyBack, debtReduced };
  });
}
