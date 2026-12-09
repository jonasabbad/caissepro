import { prisma, Prisma } from './prisma.js';
import { badRequest, conflict, notFound } from './errors.js';
import { num, r2 } from './serialize.js';
import type { AuthContext } from './auth.js';
import { moveStock } from './stock.js';

/**
 * Defective / damaged items: every line a customer brought back marked "damaged", from a plain return or a product
 * exchange, with what became of it (its disposition):
 *  - quarantined: in the shop's defective stock — a device, or a product brought back in an exchange — kept out of
 *    sale, at its cost (no loss), waiting for a decision;
 *  - released: checked (or repaired) and put back on sale (a product goes back to the sellable stock);
 *  - written_off: a loss — of a plain return's damaged product at once; of an item in defective stock, its cost
 *    becomes a cost of the period it is written off in (it had come back with the return);
 *  - returned_to_supplier: sent back to the supplier (a device through a supplier return; a product, already out of
 *    stock, only marked so).
 */
export const DEFECTIVE_STATUSES = ['quarantined', 'released', 'written_off', 'returned_to_supplier'] as const;
export type DefectiveStatus = (typeof DEFECTIVE_STATUSES)[number];

type Tx = Prisma.TransactionClient;

/** Moves a device's damaged return lines from one disposition to another (supplier return sent / cancelled). */
export async function moveDeviceDisposition(tx: Tx, tenantId: string, soldUnitId: string, from: DefectiveStatus, to: DefectiveStatus, note?: string) {
  await tx.transactionItem.updateMany({
    where: { soldUnitId, returnCondition: 'damaged', defectiveStatus: from, transaction: { tenantId, type: 'return' } },
    data: { defectiveStatus: to, defectiveUpdatedAt: new Date(), ...(note && { defectiveNote: note }) },
  });
}

export interface DefectiveFilters {
  status?: string | null;
  kind?: string | null; // products | devices
  source?: string | null; // return | exchange
  storeId?: string | null;
  from?: Date | null;
  to?: Date | null;
  query?: string | null;
}

/** The damaged lines of the business matching the filters, newest first, with their value and disposition. */
export async function defectiveItems(tenantId: string, f: DefectiveFilters) {
  const lines = await prisma.transactionItem.findMany({
    where: {
      returnCondition: 'damaged',
      ...(f.status && { defectiveStatus: f.status }),
      ...(f.kind === 'devices' && { soldUnitId: { not: null } }),
      ...(f.kind === 'products' && { soldUnitId: null }),
      ...(f.query && { OR: [{ productName: { contains: f.query } }, { sku: { contains: f.query } }, { transaction: { transactionNumber: { contains: f.query } } }] }),
      transaction: {
        tenantId,
        type: 'return',
        status: { not: 'cancelled' },
        ...(f.storeId && { storeId: f.storeId }),
        ...(f.source === 'exchange' && { exchangeId: { not: null } }),
        ...(f.source === 'return' && { exchangeId: null }),
        ...((f.from || f.to) && { createdAt: { ...(f.from && { gte: f.from }), ...(f.to && { lte: f.to }) } }),
      },
    },
    include: { transaction: { select: { id: true, transactionNumber: true, createdAt: true, storeId: true, customerId: true, exchangeId: true, originalTransactionId: true, returnReason: true } } },
    orderBy: [{ transaction: { createdAt: 'desc' } }, { id: 'asc' }],
    take: 5000,
  });
  const txs = lines.map((l) => l.transaction);
  const ids = <T,>(xs: (T | null | undefined)[]) => [...new Set(xs.filter(Boolean))] as T[];
  const [originals, units, exchanges, customers, stores] = await Promise.all([
    prisma.transactionItem.findMany({ where: { id: { in: ids(lines.map((l) => l.originalItemId)) } }, select: { id: true, costPrice: true } }),
    prisma.soldUnit.findMany({ where: { tenantId, id: { in: ids(lines.map((l) => l.soldUnitId)) } }, select: { id: true, imei: true, serialNumber: true, brand: true, model: true, defectiveAt: true, returnedToSupplierAt: true, supplierReturnId: true } }),
    prisma.exchange.findMany({ where: { tenantId, id: { in: ids(txs.map((t) => t.exchangeId)) } }, select: { id: true, exchangeNumber: true } }),
    prisma.customer.findMany({ where: { tenantId, id: { in: ids(txs.map((t) => t.customerId)) } }, select: { id: true, firstName: true, lastName: true } }),
    prisma.store.findMany({ where: { tenantId, id: { in: ids(txs.map((t) => t.storeId)) } }, select: { id: true, name: true } }),
  ]);
  const sales = await prisma.transaction.findMany({ where: { tenantId, id: { in: ids(txs.map((t) => t.originalTransactionId)) } }, select: { id: true, transactionNumber: true } });
  const map = <T extends { id: string }>(xs: T[]) => new Map(xs.map((x) => [x.id, x]));
  const [oMap, uMap, eMap, cMap, stMap, sMap] = [map(originals), map(units), map(exchanges), map(customers), map(stores), map(sales)];

  const rows = lines.map((l) => {
    const t = l.transaction;
    const status = (l.defectiveStatus ?? (l.soldUnitId ? 'quarantined' : 'written_off')) as DefectiveStatus;
    const unit = l.soldUnitId ? uMap.get(l.soldUnitId) : undefined;
    // A device's cost came back with the return (its line holds it); a product's is its original sale line's.
    const unitCost = l.soldUnitId ? num(l.costPrice) : num(oMap.get(l.originalItemId ?? '')?.costPrice);
    const ex = t.exchangeId ? eMap.get(t.exchangeId) : undefined;
    const sale = t.originalTransactionId ? sMap.get(t.originalTransactionId) : undefined;
    const customer = t.customerId ? cMap.get(t.customerId) : undefined;
    return {
      id: l.id,
      date: t.createdAt.toISOString(),
      kind: l.soldUnitId ? ('device' as const) : ('product' as const),
      source: ex ? ('exchange' as const) : ('return' as const),
      productName: l.productName,
      sku: l.sku,
      productId: l.productId,
      soldUnitId: l.soldUnitId,
      imei: unit?.imei ?? unit?.serialNumber ?? null,
      quantity: l.quantity,
      unitCost: r2(unitCost),
      value: r2(unitCost * l.quantity),
      refundValue: r2(num(l.totalPrice)),
      status,
      // In the shop's defective stock at its cost (no loss), or already a loss.
      inShop: status === 'quarantined',
      actions: allowedMoves(l, status),
      statusAt: (l.defectiveUpdatedAt ?? t.createdAt).toISOString(),
      note: l.defectiveNote,
      reason: t.returnReason,
      returnTransaction: { id: t.id, number: t.transactionNumber },
      exchange: ex ? { id: ex.id, number: ex.exchangeNumber } : null,
      originalSale: sale ? { id: sale.id, number: sale.transactionNumber } : null,
      customer: customer ? `${customer.firstName} ${customer.lastName ?? ''}`.trim() : null,
      store: t.storeId ? (stMap.get(t.storeId)?.name ?? null) : null,
      supplierReturnId: unit?.supplierReturnId ?? null,
    };
  });

  const totals = { count: rows.length, quantity: 0, value: 0, byStatus: Object.fromEntries(DEFECTIVE_STATUSES.map((s) => [s, { count: 0, quantity: 0, value: 0 }])) as Record<DefectiveStatus, { count: number; quantity: number; value: number }> };
  for (const r of rows) {
    totals.quantity += r.quantity;
    totals.value = r2(totals.value + r.value);
    const b = totals.byStatus[r.status];
    if (b) {
      b.count++;
      b.quantity += r.quantity;
      b.value = r2(b.value + r.value);
    }
  }
  return { rows, totals };
}

/**
 * Changes what became of a damaged line (managers). Allowed moves:
 *  - in defective stock (quarantined), device or product → released (back on sale) or written_off (a loss of its cost);
 *  - product written off at once (plain return) ↔ returned_to_supplier (already out of stock: only its record changes).
 *    A product written off from defective stock stays so: its loss is booked on that date.
 * A device goes back to its supplier through a supplier return (which marks its line), never by hand here.
 * Atomic: two managers deciding at the same moment cannot both apply a move.
 */
export async function setDisposition(auth: AuthContext, lineId: string, input: { status: DefectiveStatus; note?: string | null }) {
  return prisma.$transaction(async (tx) => {
    const line = await tx.transactionItem.findFirst({
      where: { id: lineId, returnCondition: 'damaged', transaction: { tenantId: auth.tenantId, type: 'return', status: { not: 'cancelled' } } },
    });
    if (!line) throw notFound('Defective item', lineId);
    const current = (line.defectiveStatus ?? (line.soldUnitId ? 'quarantined' : 'written_off')) as DefectiveStatus;
    const next = input.status;
    if (current === next) throw badRequest('Cet article a déjà ce statut');
    const allowed = allowedMoves(line, current).includes(next);
    if (!allowed) {
      throw badRequest(
        line.soldUnitId && next === 'returned_to_supplier'
          ? 'Un appareil est renvoyé au fournisseur par un retour fournisseur'
          : 'Ce changement de statut n’est pas possible pour cet article',
      );
    }
    const note = input.note?.trim() || null;
    const done = await tx.transactionItem.updateMany({
      where: { id: line.id, OR: [{ defectiveStatus: current }, ...(line.defectiveStatus === null ? [{ defectiveStatus: null }] : [])] },
      data: { defectiveStatus: next, defectiveUpdatedAt: new Date(), defectiveNote: note },
    });
    if (done.count !== 1) throw conflict('Cet article vient d’être modifié : rechargez la page');

    if (!line.soldUnitId && line.productId && next === 'released') {
      // Back to the sellable stock of the shop it came back to.
      const ret = await tx.transaction.findUniqueOrThrow({ where: { id: line.transactionId }, select: { storeId: true, transactionNumber: true } });
      await moveStock(tx, {
        tenantId: auth.tenantId,
        productId: line.productId,
        delta: line.quantity,
        type: 'return',
        reference: ret.transactionNumber,
        notes: `Sorti du stock défectueux, remis en vente${note ? ` : ${note}` : ''}`,
        storeId: ret.storeId,
        userId: auth.userId,
      });
    }
    if (line.soldUnitId) {
      const unit = await tx.soldUnit.findFirst({ where: { id: line.soldUnitId, tenantId: auth.tenantId } });
      if (!unit) throw notFound('Sold unit', line.soldUnitId);
      const stamp = new Date().toLocaleDateString('fr-FR');
      if (next === 'released') {
        // Back on sale: only while it is still the one kept aside (not sold, not sent back meanwhile).
        const ok = await tx.soldUnit.updateMany({
          where: { id: unit.id, defectiveAt: { not: null }, soldAt: null, returnedToSupplierAt: null },
          data: { defectiveAt: null, defectiveReason: null, notes: appendNote(unit.notes, `Contrôlé et remis en vente le ${stamp}${note ? ` : ${note}` : ''}`) },
        });
        if (ok.count !== 1) throw conflict('Cet appareil n’est plus en quarantaine');
      } else {
        // Written off: stays out of sale for good (its quarantine flag is kept), its cost is a loss of today.
        await tx.soldUnit.update({
          where: { id: unit.id },
          data: { defectiveAt: unit.defectiveAt ?? new Date(), notes: appendNote(unit.notes, `Passé en perte le ${stamp}${note ? ` : ${note}` : ''}`) },
        });
      }
    }
    return tx.transactionItem.findUniqueOrThrow({ where: { id: line.id } });
  });
}

/**
 * Decisions still open on a damaged line. Written off at once (plain return), the return took no cost back (its line
 * holds 0): moving it to "returned to supplier" and back changes no figure. Written off from defective stock (cost
 * taken back), or released, it is final. A device goes to its supplier through a supplier return.
 */
function allowedMoves(line: { soldUnitId: string | null; costPrice: unknown }, current: DefectiveStatus): DefectiveStatus[] {
  if (current === 'quarantined') return ['released', 'written_off'];
  const writtenOffAtOnce = !line.soldUnitId && num(line.costPrice) === 0;
  if (!writtenOffAtOnce) return [];
  return current === 'written_off' ? ['returned_to_supplier'] : current === 'returned_to_supplier' ? ['written_off'] : [];
}

const appendNote = (notes: string | null, line: string) => (notes ? `${notes}\n${line}` : line);
