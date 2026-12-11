import { describe, it, expect } from 'vitest';
import { canDeleteRepair, canReopenRepair, refundableAmount, refundReceiptProps } from './repairRefund.js';

const paid = { status: 'completed', realizedAt: '2026-12-10T12:00:00.000Z', amountPaid: '170.00', amountRefunded: '0.00', expenses: [], reopenedAs: [] };

describe('repair refunds in the website', () => {
  it('refunds only what was paid on a finished, paid repair, and not given back yet', () => {
    expect(refundableAmount(paid)).toBe(170);
    expect(refundableAmount({ ...paid, amountRefunded: '100.00' })).toBe(70);
    expect(refundableAmount({ ...paid, amountRefunded: '170.00' })).toBe(0);
    expect(refundableAmount({ ...paid, status: 'delivered' })).toBe(170);
    expect(refundableAmount({ ...paid, realizedAt: null })).toBe(0); // deposit on an unfinished repair
    expect(refundableAmount({ ...paid, status: 'in_progress' })).toBe(0);
  });

  it('deletes only a repair without money: never a paid one, never one with a cost paid from the drawer', () => {
    expect(canDeleteRepair(paid)).toBe(false);
    expect(canDeleteRepair({ ...paid, amountPaid: '0.00' })).toBe(true);
    expect(canDeleteRepair({ ...paid, amountPaid: '0', expenses: [{ paidFromDrawer: true, amount: '30.00' }] })).toBe(false);
    expect(canDeleteRepair({ ...paid, amountPaid: '0', expenses: [{ paidFromDrawer: false, amount: '30.00' }] })).toBe(true);
  });

  it('reopens a finished repair once at a time', () => {
    expect(canReopenRepair(paid)).toBe(true);
    expect(canReopenRepair({ ...paid, status: 'in_progress' })).toBe(false);
    expect(canReopenRepair({ ...paid, reopenedAs: [{ id: 'r2', status: 'pending' }] })).toBe(false);
    expect(canReopenRepair({ ...paid, reopenedAs: [{ id: 'r2', status: 'completed' }] })).toBe(true);
  });

  it('prints the refund: its number, amount, repair, method, reason and who gave it back', () => {
    const repair = { ...paid, repairNumber: 'REP-1', deviceDescription: 'Galaxy A52', customer: { firstName: 'Client', lastName: 'Essai' } };
    const refund = { id: 'f1', refundNumber: 'RRF-1', amount: '170.00', method: 'cash', reason: 'Le problème est revenu', refundedAt: '2026-12-11T10:00:00.000Z', processedBy: { firstName: 'Vend', lastName: '' } };
    const p = refundReceiptProps(repair, refund, 'Boutique');
    expect([p.transactionNumber, p.total, p.items[0].name, p.customerName, p.cashierName, p.storeName]).toEqual(['RRF-1', 170, 'Galaxy A52', 'Client Essai', 'Vend', 'Boutique']);
    expect(p.extraLines.join(' | ')).toContain('REP-1');
    expect(p.extraLines.join(' | ')).toContain('Le problème est revenu');
  });
});
