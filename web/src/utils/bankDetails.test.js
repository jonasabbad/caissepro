import { describe, expect, it } from 'vitest';
import { seesBank, isAccountOwner } from './permissions';
import { companyFromSettings } from './invoicePdf';

/** Batch 2 (owner's decision): bank settings for the owner and allowed managers; invoices print them for everyone. */
describe('bank details', () => {
  const owner = { roles: ['admin'], permissions: null };
  const allowed = { roles: ['manager'], permissions: { bank: { view: true }, settings: { view: true, edit: true } } };
  const manager = { roles: ['manager'], permissions: { settings: { view: true, edit: true } } };
  const cashierTicked = { roles: ['cashier'], permissions: { bank: { view: true } } };

  it('the settings show them to the owner and the managers given "bank details" only', () => {
    expect(seesBank(owner)).toBe(true);
    expect(seesBank(allowed)).toBe(true);
    expect(seesBank(manager)).toBe(false);
    expect(seesBank(cashierTicked)).toBe(false);
    expect(seesBank({ ...owner, sellerMode: true })).toBe(false);
    expect(seesBank(null)).toBe(false);
  });

  it('only the owner may change them', () => {
    expect(isAccountOwner(owner)).toBe(true);
    expect(isAccountOwner(allowed)).toBe(false);
  });

  it('an invoice printed by a seller still carries the RIB, from the invoice issuer details', () => {
    const settings = { storePhone: '0522', settings: { businessInfo: { ice: '001' } } }; // a seller's settings: no bank
    const issuer = { rib: '011780000012345678901234', bankName: 'CIH Bank', accountHolder: 'Boutique', accountNumber: '123' };
    expect(companyFromSettings(settings, issuer)).toMatchObject({ ice: '001', phone: '0522', ...issuer });
    expect(companyFromSettings(settings).rib).toBe('');
  });
});
