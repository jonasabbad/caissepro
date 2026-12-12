import type { Tx } from './prisma.js';
import { num, r2 } from './serialize.js';

export type CaisseType = 'cash_in' | 'cash_out' | 'sale' | 'return_refund' | 'reservation_refund' | 'adjustment';
/** Types that put money into the drawer; every other type (except adjustments, which are signed) takes it out. */
export const INFLOW_TYPES: CaisseType[] = ['cash_in', 'sale'];

/**
 * Cash drawer ledger. Every cash movement (cash sale, refund, debt payment, supplier payment, manual cash in/out,
 * count adjustment) updates the store's caisseBalance and appends a CaisseMovement row.
 * `delta` is the signed change of the balance; the row stores a positive amount except for adjustments.
 */
/**
 * Locks the store's drawer row until the transaction ends. Called as the first statement of a cash transaction, it
 * makes two cash operations of the same store wait for each other instead of failing on a write conflict.
 */
export async function lockDrawer(tx: Tx, storeId: string | null | undefined) {
  if (storeId) await tx.$queryRaw`SELECT id FROM \`Store\` WHERE id = ${storeId} FOR UPDATE`;
}

export async function moveCaisse(
  tx: Tx,
  m: {
    tenantId: string;
    storeId: string | null;
    delta: number;
    type: CaisseType;
    reason?: string | null;
    transactionId?: string | null;
    transactionNumber?: string | null;
    userId?: string | null;
  },
) {
  if (!m.storeId || !m.delta) return null;
  // Added to the balance as it is in the database, not to a value read earlier: two tills paying at the same moment
  // can never overwrite each other's cash (security finding CP-34). The update keeps the row locked until the end of
  // the transaction, so the balance read just after it is exact.
  const delta = r2(m.delta);
  const changed = await tx.$executeRaw`UPDATE \`Store\` SET caisseBalance = caisseBalance + ${delta} WHERE id = ${m.storeId}`;
  if (!changed) return null;
  const store = await tx.store.findUniqueOrThrow({ where: { id: m.storeId }, select: { id: true, caisseBalance: true } });
  const after = num(store.caisseBalance);
  const before = r2(after - delta);
  return tx.caisseMovement.create({
    data: {
      tenantId: m.tenantId,
      storeId: store.id,
      type: m.type,
      amount: m.type === 'adjustment' ? r2(m.delta) : r2(Math.abs(m.delta)),
      balanceBefore: before,
      balanceAfter: after,
      reason: m.reason ?? null,
      transactionId: m.transactionId ?? null,
      transactionNumber: m.transactionNumber ?? null,
      createdBy: m.userId ?? null,
    },
  });
}
