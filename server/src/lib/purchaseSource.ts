import type { SoldUnit } from '@prisma/client';
import { z } from 'zod';
import { prisma, type Prisma, type Tx } from './prisma.js';
import { badRequest } from './errors.js';
import { num, r2 } from './serialize.js';
import { makeRef } from './refs.js';
import { lockOrder, orderInvoices } from './orderMoney.js';

/**
 * Where a phone or device was bought. None of it is required to add stock:
 * - supplier: a real purchase. The device is recorded in a supplier order exactly as if it had been ordered and received
 *   there: a new purchase (one received order for the devices added together), or one more device in an existing
 *   received purchase of that supplier that is not invoiced yet. Its cost is added to the order total and to what is
 *   left to pay the supplier (same balances, payments, invoice, history and reports as any supplier order).
 * - other: bought elsewhere (a person, a shop…): its cost and an optional description; no supplier transaction.
 * - unknown: not recorded — no supplier, order, date or cost is stored or shown.
 */
export const PURCHASE_SOURCES = ['supplier', 'other', 'unknown'] as const;
export type PurchaseSource = (typeof PURCHASE_SOURCES)[number];

export const purchaseFields = {
  purchaseSource: z.enum(PURCHASE_SOURCES).optional(),
  purchaseNote: z.string().trim().max(191, 'Description trop longue (191 caractères max.)').optional().nullable(),
  purchasedAt: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}/, 'Date d’achat invalide')
    .optional()
    .nullable(),
};

type PurchaseInput = {
  purchaseSource?: PurchaseSource;
  purchaseNote?: string | null;
  purchasedAt?: string | null;
  supplierId?: string | null;
  supplierOrderId?: string | null;
  purchasePrice?: number;
};

/** A supplier purchase to record once the device exists: a new order, or one more device in `orderId`. */
export type PurchaseRecord = { supplierId: string; orderId: string | null; date: Date | null };

/** Source shown for a device; devices added before the source was recorded get it from what they hold. */
export function sourceOf(u: Pick<SoldUnit, 'purchaseSource' | 'supplierId' | 'supplierOrderId' | 'tradeInAt' | 'purchasePrice'>): PurchaseSource | 'trade_in' {
  if (u.tradeInAt) return 'trade_in';
  if (u.purchaseSource) return u.purchaseSource as PurchaseSource;
  if (u.supplierOrderId || u.supplierId) return 'supplier';
  return Number(u.purchasePrice) > 0 ? 'other' : 'unknown';
}

/** A device listed in its order's lines (received there, or purchased from the Add device form): its purchase record. */
export async function receivedWithOrder(unit: Pick<SoldUnit, 'id' | 'supplierOrderId'>, db: Tx | typeof prisma = prisma) {
  if (!unit.supplierOrderId) return false;
  return !!(await db.supplierOrderItem.findFirst({ where: { supplierOrderId: unit.supplierOrderId, unitDetails: { contains: unit.id } }, select: { id: true } }));
}

/**
 * Whether more devices can be added to this order from the Add device form: an order of the business, fully received
 * (so nothing ordered is still waiting to be received — that is done from the order) and not invoiced yet (its invoice
 * is the complete purchase). Throws the reason otherwise.
 */
async function assertCanAddTo(tenantId: string, orderId: string, supplierId: string | null, db: Tx | typeof prisma = prisma) {
  const order = await db.supplierOrder.findFirst({ where: { id: orderId, tenantId }, select: { id: true, supplierId: true, status: true } });
  if (!order) throw badRequest('Commande fournisseur introuvable');
  if (supplierId && supplierId !== order.supplierId) throw badRequest('Cette commande n’est pas de ce fournisseur');
  if (order.status !== 'received') throw badRequest('Seul un achat entièrement réceptionné peut recevoir d’autres appareils : réceptionnez cette commande depuis sa page');
  if ((await orderInvoices(tenantId, [order.id], db)).has(order.id)) throw badRequest('Cet achat est déjà facturé : enregistrez un nouvel achat');
  return order;
}

/**
 * Checks the purchase part of a device form. Returns the columns to store and, for a supplier purchase, what to record
 * (see recordSupplierPurchase). Without `purchaseSource` (older clients) only the supplier / order links are checked
 * and kept as sent; nothing is recorded.
 */
export async function resolvePurchase(
  tenantId: string,
  input: PurchaseInput,
  existing?: Pick<SoldUnit, 'id' | 'supplierOrderId' | 'supplierId' | 'purchaseSource' | 'purchasePrice'>,
): Promise<{ data: Partial<Prisma.SoldUnitUncheckedCreateInput>; record: PurchaseRecord | null }> {
  if (existing && (await receivedWithOrder(existing))) {
    // Its order is its purchase: origin and cost belong to the order (its total, left to pay, invoice).
    const sameOrder = (input.supplierOrderId ?? existing.supplierOrderId) === existing.supplierOrderId;
    const stillSupplier = input.purchaseSource === undefined || input.purchaseSource === 'supplier';
    const sameSupplier = !input.supplierId || input.supplierId === existing.supplierId;
    if (!sameOrder || !stillSupplier || !sameSupplier) throw badRequest('Cet appareil a été reçu avec sa commande fournisseur : son origine ne peut pas être changée');
    if (input.purchasePrice !== undefined && r2(input.purchasePrice) !== r2(num(existing.purchasePrice)))
      throw badRequest('Le coût de cet appareil fait partie de sa commande fournisseur : il ne peut pas être modifié ici');
    return { data: {}, record: null };
  }

  const source = input.purchaseSource;
  let supplierId = input.supplierId || null;
  const supplierOrderId = input.supplierOrderId || null;

  const date = input.purchasedAt ? new Date(`${input.purchasedAt.slice(0, 10)}T12:00:00.000Z`) : null;
  if (date && (Number.isNaN(date.getTime()) || date.getTime() > Date.now() + 86400_000)) throw badRequest('Date d’achat invalide');

  if (source === undefined) {
    // Older clients: links only, checked.
    if (supplierOrderId) {
      const order = await prisma.supplierOrder.findFirst({ where: { id: supplierOrderId, tenantId }, select: { supplierId: true, status: true } });
      if (!order) throw badRequest('Commande fournisseur introuvable');
      if (order.status === 'draft' || order.status === 'cancelled') throw badRequest('Cette commande fournisseur ne peut pas être liée (brouillon ou annulée)');
      if (supplierId && supplierId !== order.supplierId) throw badRequest('Cette commande n’est pas de ce fournisseur');
      supplierId = order.supplierId;
    }
    if (supplierId && !(await prisma.supplier.findFirst({ where: { id: supplierId, tenantId }, select: { id: true } }))) throw badRequest('Fournisseur introuvable');
    return {
      data: {
        ...(input.supplierId !== undefined || supplierOrderId ? { supplierId } : {}),
        ...(input.supplierOrderId !== undefined ? { supplierOrderId } : {}),
      },
      record: null,
    };
  }

  if (source === 'supplier') {
    if (supplierOrderId) supplierId = (await assertCanAddTo(tenantId, supplierOrderId, supplierId)).supplierId;
    if (!supplierId) throw badRequest('Choisissez le fournisseur');
    if (!(await prisma.supplier.findFirst({ where: { id: supplierId, tenantId }, select: { id: true } }))) throw badRequest('Fournisseur introuvable');
    const cost = input.purchasePrice ?? (existing ? num(existing.purchasePrice) : 0);
    if (!(cost > 0)) throw badRequest('Indiquez le coût d’achat payé au fournisseur');
    // An existing device already recorded as bought from this supplier (before purchases were recorded) is left as it
    // is unless it is added to a purchase: editing it must not buy it a second time.
    const alreadyThisSupplier = existing && !supplierOrderId && existing.supplierId === supplierId && sourceOf({ ...existing, tradeInAt: null }) === 'supplier';
    if (alreadyThisSupplier) return { data: { purchaseSource: source, purchaseNote: null }, record: null };
    return {
      data: { purchaseSource: source, supplierId, supplierOrderId: null, purchaseNote: null, purchasedAt: null },
      record: { supplierId, orderId: supplierOrderId, date },
    };
  }
  if (source === 'other') {
    return { data: { purchaseSource: source, supplierId: null, supplierOrderId: null, purchaseNote: input.purchaseNote || null, purchasedAt: date }, record: null };
  }
  return { data: { purchaseSource: source, supplierId: null, supplierOrderId: null, purchaseNote: null, purchasedAt: null, purchasePrice: 0 }, record: null };
}

/**
 * Records a supplier purchase for a device that was just saved, inside the caller's transaction (which must have
 * locked `record.orderId` first, see lockPurchase): the device becomes a received line of a supplier order — a new
 * order dated `record.date` (or now), or one more line of the existing one — and its cost is added to the order total
 * and left to pay. Exactly what receiving a device from a supplier order produces; no separate invoice or payment.
 */
export async function recordSupplierPurchase(tx: Tx, ctx: { tenantId: string; userId: string; storeId: string | null }, unit: SoldUnit, record: PurchaseRecord) {
  const cost = r2(num(unit.purchasePrice));
  const line = {
    itemType: 'unit',
    productName: `${unit.brand} ${unit.model}`,
    quantityOrdered: 1,
    quantityReceived: 1,
    unitCost: cost,
    totalCost: cost,
    deviceType: unit.deviceType,
    brand: unit.brand,
    deviceModel: unit.model,
    defaultSalePrice: unit.salePrice,
    unitDetails: JSON.stringify([
      {
        imei: unit.imei ?? undefined,
        serialNumber: unit.serialNumber ?? undefined,
        storage: unit.storage ?? undefined,
        color: unit.color ?? undefined,
        condition: unit.condition,
        purchasePrice: cost,
        salePrice: num(unit.salePrice),
        addedToInventory: true,
        soldUnitId: unit.id,
      },
    ]),
  };
  let orderId: string;
  if (record.orderId) {
    const order = await assertCanAddTo(ctx.tenantId, record.orderId, record.supplierId, tx); // re-checked under the lock
    const current = await tx.supplierOrder.findUniqueOrThrow({ where: { id: order.id }, select: { totalAmount: true, amountRemaining: true } });
    await tx.supplierOrderItem.create({ data: { supplierOrderId: order.id, ...line } });
    await tx.supplierOrder.update({
      where: { id: order.id },
      data: { totalAmount: r2(num(current.totalAmount) + cost), amountRemaining: r2(num(current.amountRemaining) + cost) },
    });
    orderId = order.id;
  } else {
    const when = record.date ?? new Date();
    const order = await tx.supplierOrder.create({
      data: {
        tenantId: ctx.tenantId,
        storeId: ctx.storeId,
        supplierId: record.supplierId,
        orderNumber: makeRef('PO'),
        status: 'received',
        totalAmount: cost,
        amountRemaining: cost,
        orderedAt: when,
        receivedAt: when,
        createdBy: ctx.userId,
        items: { create: [line] },
      },
    });
    orderId = order.id;
  }
  return tx.soldUnit.update({ where: { id: unit.id }, data: { supplierId: record.supplierId, supplierOrderId: orderId, purchasedAt: null } });
}

/** First statement of a transaction recording into an existing purchase: waits for any other change to that order. */
export async function lockPurchase(tx: Tx, record: PurchaseRecord | null) {
  if (record?.orderId) await lockOrder(tx, record.orderId);
}
