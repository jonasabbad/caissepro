import { describe, expect, it } from 'vitest';
import { splitReturn } from './returnSplit';

describe('splitReturn: what a return takes off the debt and what is given back', () => {
  it('a paid sale: everything is given back', () => {
    expect(splitReturn([{ saleId: 'a', owed: 0, refund: 500 }])).toEqual({ debtReduced: 0, moneyBack: 500 });
  });
  it('the debt of the sale first, once for all its lines', () => {
    expect(splitReturn([{ saleId: 'a', owed: 600, refund: 500 }, { saleId: 'a', owed: 600, refund: 500 }])).toEqual({ debtReduced: 600, moneyBack: 400 });
  });
  it('each sale has its own debt', () => {
    expect(splitReturn([{ saleId: 'a', owed: 0, refund: 500 }, { saleId: 'b', owed: 800, refund: 500 }])).toEqual({ debtReduced: 500, moneyBack: 500 });
  });
  it('empty or unreadable amounts count as zero', () => {
    expect(splitReturn([{ saleId: 'a', owed: undefined, refund: '' }])).toEqual({ debtReduced: 0, moneyBack: 0 });
  });
});
