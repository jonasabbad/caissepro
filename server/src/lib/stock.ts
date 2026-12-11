import { Prisma, type Tx } from './prisma.js';
import { badRequest, notFound } from './errors.js';
import { bulkUpdate } from './bulkUpdate.js';

/** available → low_stock (≤ minimum) → out_of_stock (0). Archived products keep their status. */
export function stockStatus(stock: number, minStockLevel: number, current?: string) {
  if (current === 'archived') return 'archived';
  if (stock <= 0) return 'out_of_stock';
  if (stock <= minStockLevel) return 'low_stock';
  return 'available';
}

/** Locks products for a change, always in the same order. To be called before anything else is read. */
export async function lockProducts(tx: Tx, tenantId: string, productIds: string[]) {
  const ids = [...new Set(productIds)];
  if (ids.length) await tx.$queryRaw`SELECT id FROM \`Product\` WHERE tenantId = ${tenantId} AND id IN (${Prisma.join(ids)}) ORDER BY id FOR UPDATE`;
}

export interface StockReceipt {
  productId: string;
  quantity: number;
  costPrice: Prisma.Decimal;
  retailPrice?: Prisma.Decimal | null;
}

/**
 * moveStock for all the lines of a purchase: stock, prices and one movement per line. The products must have been
 * locked first (lockProducts): their quantity cannot change between its reading here and the update.
 */
export async function receiveStock(tx: Tx, tenantId: string, lines: StockReceipt[], m: Pick<MovementInput, 'reference' | 'notes' | 'storeId' | 'userId'>) {
  if (!lines.length) return;
  const ids = [...new Set(lines.map((l) => l.productId))];
  const products = new Map((await tx.product.findMany({ where: { tenantId, id: { in: ids } } })).map((p) => [p.id, p]));
  const start = Date.now() - lines.length;
  const changes = new Map<string, { stockQuantity: number; status: string; costPrice: Prisma.Decimal; retailPrice?: Prisma.Decimal; updatedAt: Date }>();
  const movements: Prisma.InventoryMovementCreateManyInput[] = [];
  for (const [i, l] of lines.entries()) {
    const p = products.get(l.productId);
    if (!p) throw notFound('Product', l.productId);
    const before = changes.get(p.id);
    const previous = before?.stockQuantity ?? p.stockQuantity;
    const next = previous + l.quantity;
    changes.set(p.id, {
      ...before,
      stockQuantity: next,
      status: stockStatus(next, p.minStockLevel, p.status),
      costPrice: l.costPrice,
      updatedAt: new Date(),
      ...(l.retailPrice != null ? { retailPrice: l.retailPrice } : {}),
    });
    movements.push({
      tenantId,
      productId: p.id,
      storeId: m.storeId ?? p.storeId,
      type: 'purchase',
      quantity: l.quantity,
      previousQuantity: previous,
      newQuantity: next,
      reference: m.reference ?? null,
      notes: m.notes ?? null,
      createdBy: m.userId ?? null,
      createdAt: new Date(start + i), // the history keeps the order of the lines
    });
  }
  await bulkUpdate(tx, 'Product', [...changes].map(([id, set]) => ({ id, set })));
  await tx.inventoryMovement.createMany({ data: movements });
}

export interface MovementInput {
  tenantId: string;
  productId: string;
  delta: number;
  type: string;
  reference?: string | null;
  notes?: string | null;
  storeId?: string | null;
  userId?: string | null;
  /** Allow the stock to go below zero (never used by the UI flows; returns of untracked stock). */
  allowNegative?: boolean;
}

/**
 * Applies a stock change and records the inventory movement atomically.
 * Every stock change in the app goes through here so movements always reconcile with stock levels.
 * The change is one conditional increment in the database: two tills taking the last piece at the same moment can
 * never both succeed, and no concurrent change is lost (no read-then-write of the quantity).
 */
export async function moveStock(tx: Tx, m: MovementInput) {
  const guard = m.delta < 0 && !m.allowNegative ? { stockQuantity: { gte: -m.delta } } : {};
  const done = await tx.product.updateMany({ where: { id: m.productId, tenantId: m.tenantId, ...guard }, data: { stockQuantity: { increment: m.delta } } });
  if (done.count !== 1) {
    const current = await tx.product.findFirst({ where: { id: m.productId, tenantId: m.tenantId } });
    if (!current) throw notFound('Product', m.productId);
    throw badRequest(`Stock insuffisant pour « ${current.name} » (disponible : ${current.stockQuantity})`);
  }
  const product = await tx.product.findUniqueOrThrow({ where: { id: m.productId } });
  const next = product.stockQuantity;
  const previous = next - m.delta;
  const status = stockStatus(next, product.minStockLevel, product.status);
  const updated = status === product.status ? product : await tx.product.update({ where: { id: product.id }, data: { status } });
  await tx.inventoryMovement.create({
    data: {
      tenantId: m.tenantId,
      productId: product.id,
      storeId: m.storeId ?? product.storeId,
      type: m.type,
      quantity: m.delta,
      previousQuantity: previous,
      newQuantity: next,
      reference: m.reference ?? null,
      notes: m.notes ?? null,
      createdBy: m.userId ?? null,
    },
  });
  return updated;
}
