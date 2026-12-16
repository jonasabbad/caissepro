import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { prisma, transactionWithRetry, type Tx } from './prisma.js';
import { badRequest, conflict, notFound } from './errors.js';
import { num, parseJson, r2, serialize } from './serialize.js';
import { makeRef } from './refs.js';
import { moveStock } from './stock.js';
import { moveCaisse } from './caisse.js';
import { lockInvoice, lockOrder } from './orderMoney.js';
import { resolveStoreId } from './tenant.js';
import { cleanImei, createUnit } from '../routes/soldUnits.js';
import type { AuthContext } from './auth.js';
import { moveDeviceDisposition } from './defective.js';

/**
 * Supplier returns (purchase returns). Goods go back to the supplier at their original purchase cost:
 *  - products leave the stock (an inventory movement "return"), devices are marked returned to the supplier (their
 *    record and IMEI stay, they are just no longer in stock);
 *  - nothing is income or expense: the stock was never a cost (see docs/accounting.md), so a return only lowers the
 *    inventory value and what we owe the supplier;
 *  - the supplier settles it by refunding money, a credit note or replacement goods; what is not settled is owed to us.
 * One return per click (row locks on the order / invoice / return), and never more than was received, minus what was
 * already returned.
 */

interface UnitDetail {
  soldUnitId?: string;
}

export interface Settlement {
  id: string;
  kind: 'refund' | 'credit_note' | 'replacement';
  amount: number;
  method?: string | null;
  reference?: string | null;
  quantity?: number;
  at: string;
  userId: string;
}

export const outstandingOf = (r: { totalValue: unknown; refundedAmount: unknown; creditedAmount: unknown; replacedValue: unknown; status: string }) =>
  r.status === 'cancelled' ? 0 : r2(Math.max(0, num(r.totalValue) - num(r.refundedAmount) - num(r.creditedAmount) - num(r.replacedValue)));

/** What a return still takes off the supplier balance: its value, less the money and goods the supplier gave back. */
export const balanceEffectOf = (r: { totalValue: unknown; refundedAmount: unknown; replacedValue: unknown; status: string }) =>
  r.status === 'cancelled' ? 0 : r2(num(r.totalValue) - num(r.refundedAmount) - num(r.replacedValue));

const statusOf = (r: { totalValue: unknown; refundedAmount: unknown; creditedAmount: unknown; replacedValue: unknown }) => {
  const settled = num(r.refundedAmount) + num(r.creditedAmount) + num(r.replacedValue);
  if (settled <= 0) return 'pending';
  return settled >= num(r.totalValue) - 0.005 ? 'settled' : 'partial';
};

async function returnedBy(tenantId: string, key: 'orderItemId' | 'invoiceItemId', ids: string[], db: Tx | typeof prisma = prisma) {
  const rows = ids.length
    ? await db.supplierReturnItem.findMany({ where: { [key]: { in: ids }, supplierReturn: { tenantId, status: { not: 'cancelled' } } }, select: { [key]: true, quantity: true } as any })
    : [];
  const out = new Map<string, number>();
  for (const r of rows as any[]) out.set(r[key], (out.get(r[key]) ?? 0) + r.quantity);
  return out;
}

export interface SourceUnit {
  id: string;
  imei: string | null;
  serialNumber: string | null;
  storage: string | null;
  color: string | null;
  purchasePrice: number;
  state: 'available' | 'sold' | 'reserved' | 'returned';
}
export interface SourceLine {
  key: string; // orderItemId or invoiceItemId
  kind: 'product' | 'device';
  productId: string | null;
  productName: string;
  unitCost: number;
  received: number;
  returned: number;
  returnable: number;
  stock: number | null;
  units: SourceUnit[];
}

/**
 * A purchase that goods can be returned from, with what can still go back per line. An invoice made from an order is
 * read through its order (the order holds what was received and the devices); `invoiceId` is kept for the link.
 */
export async function returnSource(tenantId: string, ref: { orderId?: string | null; invoiceId?: string | null }, db: Tx | typeof prisma = prisma) {
  let invoice = ref.invoiceId
    ? await db.supplierInvoice.findFirst({ where: { id: ref.invoiceId, tenantId }, include: { items: { orderBy: { position: 'asc' } } } })
    : null;
  if (ref.invoiceId && !invoice) throw notFound('Supplier invoice', ref.invoiceId);
  const orderId = ref.orderId ?? invoice?.supplierOrderId ?? null;
  const order = orderId ? await db.supplierOrder.findFirst({ where: { id: orderId, tenantId }, include: { items: true } }) : null;
  if (orderId && !order) throw notFound('Supplier order', orderId);
  if (order && !invoice) invoice = await db.supplierInvoice.findFirst({ where: { tenantId, supplierOrderId: order.id, status: { not: 'cancelled' } }, include: { items: { orderBy: { position: 'asc' } } } });
  if (order?.status === 'cancelled' || (!order && invoice?.status !== 'confirmed')) throw badRequest('Ce document ne peut pas faire l’objet d’un retour');

  const lines: SourceLine[] = [];
  if (order) {
    const returned = await returnedBy(tenantId, 'orderItemId', order.items.map((i) => i.id), db);
    const productIds = order.items.map((i) => i.productId).filter(Boolean) as string[];
    const products = new Map((await db.product.findMany({ where: { tenantId, id: { in: productIds } }, select: { id: true, stockQuantity: true } })).map((p) => [p.id, p]));
    for (const item of order.items) {
      const back = returned.get(item.id) ?? 0;
      if (item.itemType === 'unit') {
        const ids = parseJson<UnitDetail[]>(item.unitDetails, []).map((d) => d.soldUnitId).filter(Boolean) as string[];
        const units = ids.length ? await db.soldUnit.findMany({ where: { tenantId, id: { in: ids } }, orderBy: { createdAt: 'asc' } }) : [];
        const shaped: SourceUnit[] = units.map((u) => ({
          id: u.id,
          imei: u.imei,
          serialNumber: u.serialNumber,
          storage: u.storage,
          color: u.color,
          purchasePrice: r2(num(u.purchasePrice)),
          state: u.returnedToSupplierAt ? 'returned' : u.soldAt ? 'sold' : u.reservedAt ? 'reserved' : 'available',
        }));
        lines.push({
          key: item.id,
          kind: 'device',
          productId: null,
          productName: item.productName,
          unitCost: r2(num(item.unitCost)),
          received: units.length,
          returned: back,
          returnable: shaped.filter((u) => u.state === 'available').length,
          stock: null,
          units: shaped,
        });
        continue;
      }
      const product = item.productId ? products.get(item.productId) : undefined;
      const left = Math.max(0, item.quantityReceived - back);
      lines.push({
        key: item.id,
        kind: 'product',
        productId: product ? item.productId : null,
        productName: item.productName,
        unitCost: r2(num(item.unitCost)),
        received: item.quantityReceived,
        returned: back,
        returnable: product ? Math.min(left, Math.max(0, product.stockQuantity)) : 0,
        stock: product ? product.stockQuantity : null,
        units: [],
      });
    }
  } else if (invoice) {
    const returned = await returnedBy(tenantId, 'invoiceItemId', invoice.items.map((i) => i.id), db);
    const productIds = invoice.items.map((i) => i.productId).filter(Boolean) as string[];
    const products = new Map((await db.product.findMany({ where: { tenantId, id: { in: productIds } }, select: { id: true, stockQuantity: true } })).map((p) => [p.id, p]));
    for (const item of invoice.items) {
      const back = returned.get(item.id) ?? 0;
      const product = item.productId ? products.get(item.productId) : undefined;
      const left = Math.max(0, item.quantityReceived - back);
      lines.push({
        key: item.id,
        kind: 'product',
        productId: product ? item.productId : null,
        productName: item.productName,
        unitCost: r2(num(item.unitCost)),
        received: item.quantityReceived,
        returned: back,
        returnable: product ? Math.min(left, Math.max(0, product.stockQuantity)) : 0,
        stock: product ? product.stockQuantity : null,
        units: [],
      });
    }
  }
  const supplierId = order?.supplierId ?? invoice!.supplierId;
  const supplier = await db.supplier.findFirst({ where: { id: supplierId, tenantId }, select: { id: true, name: true } });
  return {
    order: order ? { id: order.id, number: order.orderNumber, status: order.status, date: order.orderedAt.toISOString() } : null,
    invoice: invoice ? { id: invoice.id, number: invoice.number, status: invoice.status, supplierRef: invoice.supplierRef, date: invoice.invoiceDate.toISOString() } : null,
    supplier,
    lines,
  };
}

export const createReturnSchema = z
  .object({
    supplierOrderId: z.string().optional().nullable(),
    supplierInvoiceId: z.string().optional().nullable(),
    reason: z.string().trim().min(1, 'Motif requis').max(500),
    notes: z.string().trim().max(2000).optional().nullable(),
    items: z
      .array(
        z.object({
          key: z.string().min(1),
          quantity: z.coerce.number().int().min(0).default(0),
          soldUnitIds: z.array(z.string()).max(1000).optional(),
        }),
      )
      .min(1, 'Aucun article à retourner'),
  })
  .refine((b) => b.supplierOrderId || b.supplierInvoiceId, { message: 'Commande ou facture requise' });

export async function createSupplierReturn(auth: AuthContext, input: z.infer<typeof createReturnSchema>) {
  const storeId = await resolveStoreId(auth.tenantId, auth.storeId);
  return transactionWithRetry(async (tx) => {
    // Lock the purchase first: two returns of the same lines at once are applied one after the other.
    let orderId = input.supplierOrderId || null;
    if (!orderId && input.supplierInvoiceId) {
      const inv = await tx.supplierInvoice.findFirst({ where: { id: input.supplierInvoiceId, tenantId: auth.tenantId }, select: { supplierOrderId: true } });
      orderId = inv?.supplierOrderId ?? null;
    }
    if (orderId) await lockOrder(tx, orderId);
    else if (input.supplierInvoiceId) await lockInvoice(tx, input.supplierInvoiceId);
    const source = await returnSource(auth.tenantId, { orderId, invoiceId: input.supplierInvoiceId }, tx);
    const lines = new Map(source.lines.map((l) => [l.key, l]));
    const number = makeRef('RF');
    const items: { orderItemId: string | null; invoiceItemId: string | null; productId: string | null; soldUnitId: string | null; productName: string; imei: string | null; quantity: number; unitCost: number; total: number }[] = [];

    // The same line may be listed twice (CP-26): its quantities are added up, and a device is taken once.
    const asked = new Map<string, number>();
    const takenUnits = new Set<string>();
    for (const want of input.items) {
      const line = lines.get(want.key);
      if (!line) throw badRequest('Ligne introuvable dans ce document');
      const keyField = source.order ? { orderItemId: line.key, invoiceItemId: null } : { orderItemId: null, invoiceItemId: line.key };
      if (line.kind === 'device') {
        for (const unitId of new Set(want.soldUnitIds ?? [])) {
          if (takenUnits.has(unitId)) continue;
          takenUnits.add(unitId);
          const unit = line.units.find((u) => u.id === unitId);
          if (!unit) throw badRequest(`Appareil introuvable sur « ${line.productName} »`);
          if (unit.state !== 'available') throw badRequest(`${unit.imei ?? line.productName} n'est plus en stock (${unit.state})`);
          items.push({ ...keyField, productId: null, soldUnitId: unit.id, productName: line.productName, imei: unit.imei, quantity: 1, unitCost: unit.purchasePrice, total: unit.purchasePrice });
        }
        continue;
      }
      if (!want.quantity) continue;
      if (!line.productId) throw badRequest(`« ${line.productName} » a été supprimé : il ne peut plus être retourné`);
      const total = (asked.get(line.key) ?? 0) + want.quantity;
      asked.set(line.key, total);
      if (total > line.returnable) {
        throw badRequest(`Quantité retournable pour « ${line.productName} » : ${line.returnable} (reçu ${line.received}, déjà retourné ${line.returned}, en stock ${line.stock ?? 0})`);
      }
      items.push({ ...keyField, productId: line.productId, soldUnitId: null, productName: line.productName, imei: null, quantity: want.quantity, unitCost: line.unitCost, total: r2(line.unitCost * want.quantity) });
    }
    if (!items.length) throw badRequest('Aucun article à retourner');

    const totalValue = r2(items.reduce((s, i) => s + i.total, 0));
    const created = await tx.supplierReturn.create({
      data: {
        tenantId: auth.tenantId,
        storeId,
        supplierId: source.supplier!.id,
        number,
        supplierOrderId: source.order?.id ?? null,
        supplierInvoiceId: source.invoice?.id ?? null,
        reason: input.reason,
        notes: input.notes || null,
        totalValue,
        createdBy: auth.userId,
        items: { create: items },
      },
    });
    for (const i of items) {
      if (i.productId) {
        await moveStock(tx, { tenantId: auth.tenantId, productId: i.productId, delta: -i.quantity, type: 'return', reference: number, notes: `Retour fournisseur : ${input.reason}`, storeId, userId: auth.userId });
      } else if (i.soldUnitId) {
        // Atomic: a device sold or reserved in the meantime is not sent back.
        const done = await tx.soldUnit.updateMany({
          where: { id: i.soldUnitId, tenantId: auth.tenantId, soldAt: null, reservedAt: null, returnedToSupplierAt: null },
          data: { returnedToSupplierAt: new Date(), supplierReturnId: created.id },
        });
        if (done.count !== 1) throw conflict(`${i.imei ?? i.productName} n'est plus en stock`);
        // Written off as a loss: its cost is already counted, it cannot also come back as a supplier credit.
        const lost = await tx.transactionItem.count({ where: { soldUnitId: i.soldUnitId, returnCondition: 'damaged', defectiveStatus: 'written_off', transaction: { tenantId: auth.tenantId } } });
        if (lost) throw badRequest(`${i.imei ?? i.productName} a été passé en perte : il ne peut plus être retourné au fournisseur`);
        // A device kept aside after a customer return: it is now with the supplier.
        await moveDeviceDisposition(tx, auth.tenantId, i.soldUnitId, 'quarantined', 'returned_to_supplier', `Retour fournisseur ${number}`);
      }
    }
    return created;
  });
}

export const settleSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('refund'), amount: z.coerce.number().positive(), method: z.enum(['cash', 'card', 'bank_transfer', 'check']).default('cash'), reference: z.string().trim().max(120).optional().nullable() }),
  z.object({ kind: z.literal('credit_note'), amount: z.coerce.number().positive(), reference: z.string().trim().min(1, 'Numéro de l’avoir requis').max(120) }),
  z.object({
    kind: z.literal('replacement'),
    items: z
      .array(
        z.object({
          itemId: z.string(),
          quantity: z.coerce.number().int().min(1).default(1),
          imei: z.string().trim().max(40).optional().nullable().transform((v) => cleanImei(v)),
          serialNumber: z.string().trim().max(60).optional().nullable(),
        }),
      )
      .min(1),
  }),
]);

const lockReturn = (tx: Tx, id: string) => tx.$queryRaw`SELECT id FROM \`SupplierReturn\` WHERE id = ${id} FOR UPDATE`;

/** Records what the supplier gave back. Never more than what is still owed; each one is kept in the audit trail. */
export async function settleSupplierReturn(auth: AuthContext, id: string, input: z.infer<typeof settleSchema>) {
  return transactionWithRetry(async (tx) => {
    await lockReturn(tx, id);
    const r = await tx.supplierReturn.findFirst({ where: { id, tenantId: auth.tenantId }, include: { items: true } });
    if (!r) throw notFound('Supplier return', id);
    if (r.status === 'cancelled') throw badRequest('Ce retour est annulé');
    const owed = outstandingOf(r);
    if (owed <= 0) throw badRequest('Ce retour est déjà réglé');
    const settlements = parseJson<Settlement[]>(r.settlements, []);
    const base = { id: randomUUID(), at: new Date().toISOString(), userId: auth.userId };
    const data: Record<string, unknown> = {};

    if (input.kind === 'refund' || input.kind === 'credit_note') {
      const amount = r2(input.amount);
      if (amount > owed + 0.005) throw badRequest(`Montant supérieur au reste dû par le fournisseur (${owed.toFixed(2)})`);
      if (input.kind === 'refund') {
        if (input.method !== 'cash' && !input.reference) throw badRequest('Référence requise pour ce mode de paiement');
        data.refundedAmount = r2(num(r.refundedAmount) + amount);
        settlements.push({ ...base, kind: 'refund', amount, method: input.method, reference: input.reference || null });
        if (input.method === 'cash') {
          await moveCaisse(tx, { tenantId: auth.tenantId, storeId: r.storeId, delta: amount, type: 'cash_in', reason: `Remboursement fournisseur - ${r.number}`, userId: auth.userId });
        }
      } else {
        data.creditedAmount = r2(num(r.creditedAmount) + amount);
        settlements.push({ ...base, kind: 'credit_note', amount, reference: input.reference });
      }
    } else {
      let value = 0;
      let qty = 0;
      for (const want of input.items) {
        const item = r.items.find((i) => i.id === want.itemId);
        if (!item) throw badRequest('Ligne introuvable dans ce retour');
        const left = item.quantity - item.replacedQuantity;
        if (want.quantity > left) throw badRequest(`« ${item.productName} » : ${left} à remplacer au plus`);
        if (item.productId) {
          await moveStock(tx, { tenantId: auth.tenantId, productId: item.productId, delta: want.quantity, type: 'purchase', reference: r.number, notes: 'Remplacement fournisseur', storeId: r.storeId, userId: auth.userId });
          await tx.supplierReturnItem.update({ where: { id: item.id }, data: { replacedQuantity: item.replacedQuantity + want.quantity } });
        } else if (item.soldUnitId) {
          // The replacement is a new device with its own IMEI, bought at the same cost, from the same purchase.
          const old = await tx.soldUnit.findUniqueOrThrow({ where: { id: item.soldUnitId } });
          // Only a device in stock blocks an IMEI (CP-25); the database key stops two at the same moment.
          if (want.imei && (await tx.soldUnit.count({ where: { tenantId: auth.tenantId, imei: want.imei, soldAt: null, returnedToSupplierAt: null } }))) throw conflict(`IMEI ${want.imei} déjà enregistré`);
          const unit = await createUnit(
            tx,
            { tenantId: auth.tenantId, userId: auth.userId, storeId: r.storeId },
            {
              deviceType: old.deviceType,
              brand: old.brand,
              model: old.model,
              storage: old.storage,
              ram: old.ram,
              color: old.color,
              condition: old.condition,
              imei: want.imei || null,
              serialNumber: want.serialNumber || null,
              purchasePrice: num(old.purchasePrice),
              salePrice: num(old.salePrice),
              notes: `Remplace ${old.imei ?? old.ref} (retour ${r.number})`,
            } as any,
            { productId: old.productId, supplierOrderId: old.supplierOrderId, supplierId: old.supplierId, purchaseSource: old.purchaseSource ?? 'supplier' },
          );
          await tx.supplierReturnItem.update({ where: { id: item.id }, data: { replacedQuantity: 1, replacementUnitId: unit.id } });
        }
        value = r2(value + num(item.unitCost) * want.quantity);
        qty += want.quantity;
      }
      if (value > owed + 0.005) throw badRequest(`Valeur supérieure au reste dû par le fournisseur (${owed.toFixed(2)})`);
      data.replacedValue = r2(num(r.replacedValue) + value);
      settlements.push({ ...base, kind: 'replacement', amount: value, quantity: qty });
    }

    const next = { ...r, ...data } as typeof r;
    const status = statusOf(next);
    return tx.supplierReturn.update({
      where: { id: r.id },
      data: { ...data, settlements: JSON.stringify(settlements), status, settledAt: status === 'settled' ? new Date() : null },
    });
  });
}

/** A return entered by mistake: the goods come back into stock. Only while the supplier has settled nothing. */
export async function cancelSupplierReturn(auth: AuthContext, id: string, reason?: string | null) {
  return transactionWithRetry(async (tx) => {
    await lockReturn(tx, id);
    const r = await tx.supplierReturn.findFirst({ where: { id, tenantId: auth.tenantId }, include: { items: true } });
    if (!r) throw notFound('Supplier return', id);
    if (r.status === 'cancelled') throw badRequest('Ce retour est déjà annulé');
    if (num(r.refundedAmount) || num(r.creditedAmount) || num(r.replacedValue)) throw badRequest('Le fournisseur a déjà réglé une partie de ce retour : il ne peut plus être annulé');
    for (const i of r.items) {
      if (i.productId) {
        const exists = await tx.product.count({ where: { id: i.productId, tenantId: auth.tenantId } });
        if (exists) await moveStock(tx, { tenantId: auth.tenantId, productId: i.productId, delta: i.quantity, type: 'return', reference: r.number, notes: 'Annulation retour fournisseur', storeId: r.storeId, userId: auth.userId });
      }
    }
    for (const i of r.items) if (i.soldUnitId) await moveDeviceDisposition(tx, auth.tenantId, i.soldUnitId, 'returned_to_supplier', 'quarantined');
    await tx.soldUnit.updateMany({ where: { tenantId: auth.tenantId, supplierReturnId: r.id }, data: { returnedToSupplierAt: null, supplierReturnId: null } });
    return tx.supplierReturn.update({ where: { id: r.id }, data: { status: 'cancelled', cancelledAt: new Date(), cancelReason: reason || null } });
  });
}

export async function loadSupplierReturn(tenantId: string, id: string) {
  const r = await prisma.supplierReturn.findFirst({ where: { id, tenantId }, include: { items: true } });
  if (!r) throw notFound('Supplier return', id);
  const [supplier, order, invoice, users] = await Promise.all([
    prisma.supplier.findFirst({ where: { id: r.supplierId }, select: { id: true, name: true } }),
    r.supplierOrderId ? prisma.supplierOrder.findFirst({ where: { id: r.supplierOrderId }, select: { id: true, orderNumber: true } }) : null,
    r.supplierInvoiceId ? prisma.supplierInvoice.findFirst({ where: { id: r.supplierInvoiceId }, select: { id: true, number: true, supplierRef: true } }) : null,
    prisma.user.findMany({ where: { tenantId }, select: { id: true, firstName: true, lastName: true } }),
  ]);
  const userName = (uid?: string | null) => {
    const u = users.find((x) => x.id === uid);
    return u ? `${u.firstName} ${u.lastName ?? ''}`.trim() : null;
  };
  return {
    ...serialize<any>(r),
    settlements: parseJson<Settlement[]>(r.settlements, []).map((s) => ({ ...s, userName: userName(s.userId) })),
    outstanding: outstandingOf(r),
    supplier,
    order,
    invoice,
    createdByName: userName(r.createdBy),
  };
}
