/**
 * What a customer return does to the money, as the server works it out (server/src/lib/sales.ts settleRefunds): what
 * is still owed on each sale goes down first, only the rest is given back. Shown before confirming; the server decides.
 * @param {{ saleId: string, owed: number, refund: number }[]} lines `owed`: what is left to pay on that line's sale
 */
export function splitReturn(lines) {
  const bySale = new Map();
  for (const l of lines) {
    const s = bySale.get(l.saleId) ?? { owed: Math.max(0, Number(l.owed) || 0), refund: 0 };
    s.refund += Number(l.refund) || 0;
    bySale.set(l.saleId, s);
  }
  let debtReduced = 0;
  let moneyBack = 0;
  for (const s of bySale.values()) {
    const toDebt = Math.min(s.refund, s.owed);
    debtReduced += toDebt;
    moneyBack += s.refund - toDebt;
  }
  const cents = (v) => Math.round(v * 100) / 100;
  return { debtReduced: cents(debtReduced), moneyBack: cents(moneyBack) };
}
