import { dt } from '@/i18n';

/** Money paid on a completed (or delivered) and paid repair that has not been given back yet; 0 when none can be. */
export function refundableAmount(repair) {
  if (!repair?.realizedAt || !['completed', 'delivered'].includes(repair.status)) return 0;
  const left = Number(repair.amountPaid || 0) - Number(repair.amountRefunded || 0);
  return Math.max(0, Math.round(left * 100) / 100);
}

/**
 * A repair can be deleted only while no money moved for it: not paid (a paid one is refunded instead) and no cost paid
 * from the drawer (that one is cancelled). The server checks the same and the permission.
 */
export function canDeleteRepair(repair) {
  if (!repair || Number(repair.amountPaid || 0) > 0) return false;
  return !(repair.expenses || []).some((e) => e.paidFromDrawer && Number(e.amount) > 0);
}

/** Finished repairs can be reopened (the same problem again), unless a reopening of it is still open. */
export function canReopenRepair(repair) {
  if (!repair || !['completed', 'delivered'].includes(repair.status)) return false;
  return !(repair.reopenedAs || []).some((x) => x.status === 'pending' || x.status === 'in_progress');
}

/** Today in the shop's time zone, as the date field wants it (YYYY-MM-DD). */
export function localDay(d = new Date()) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

const person = (u) => (u ? `${u.firstName} ${u.lastName || ''}`.trim() : undefined);

/** Receipt of a repair refund, for the receipt window (same printer and layout as the repair ticket). */
export function refundReceiptProps(repair, refund, storeName) {
  const amount = Number(refund.amount) || 0;
  const extraLines = [
    dt('doc.repairRefund.repair', { number: repair.repairNumber }),
    dt('doc.repairRefund.method', { method: dt(`doc.repairRefund.methods.${refund.method}`) }),
  ];
  if (refund.reference) extraLines.push(dt('doc.repairRefund.reference', { value: refund.reference }));
  extraLines.push(dt('doc.repairRefund.reason', { value: refund.reason }));
  return {
    transactionNumber: refund.refundNumber,
    date: refund.refundedAt,
    title: dt('doc.repairRefund.title'),
    docLabel: dt('doc.repairRefund.docLabel'),
    items: [{ id: refund.id, name: repair.deviceDescription, retailPrice: amount, quantity: 1, total: amount }],
    subtotal: amount,
    tax: 0,
    total: amount,
    amountPaid: 0,
    change: 0,
    paymentMethod: refund.method,
    hidePayment: true,
    extraLines,
    customerName: repair.customer ? person(repair.customer) : undefined,
    storeName: storeName || 'CaissePro',
    cashierName: person(refund.processedBy),
    footerNote: dt('doc.repairRefund.footer'),
  };
}
