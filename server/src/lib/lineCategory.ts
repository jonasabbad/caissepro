/**
 * Phones and devices (phones, tablets, laptops, MacBooks, watches — everything tracked one by one with an IMEI or
 * serial) form ONE category in invoices and reports: "Phones & devices". Every other line keeps its product category.
 */
export const DEVICES_CATEGORY = '__devices__';
export const UNCATEGORIZED = 'uncategorized';

type OrderLine = { itemType: string; brand: string | null; deviceModel: string | null; productName: string };

/** Whether a supplier-order line is a phone/device line (received one by one). */
export const isDeviceOrderLine = (l: Pick<OrderLine, 'itemType'>) => l.itemType === 'unit' || l.itemType === 'device';

/** The names an order's phone/device lines carry on its invoice (see from-order), to recognise them there. */
export function deviceLineNames(orderLines: OrderLine[]) {
  const names = new Set<string>();
  for (const l of orderLines.filter(isDeviceOrderLine)) {
    names.add(l.productName.trim());
    const n = [l.brand, l.deviceModel].filter(Boolean).join(' ').trim();
    if (n) names.add(n);
  }
  return names;
}

/** An invoice line is a phone/device line when it is one of its order's device lines (not a stocked product). */
export const isDeviceInvoiceLine = (line: { productId: string | null; productName: string }, names: Set<string>) =>
  !line.productId && names.has(line.productName.trim());

export type CategoryRow = { key: string; quantity: number; amount: number };

/**
 * Adds up lines per category. `adjustment` is what the documents' totals hold beyond their lines (discounts, tax,
 * charges): reported on its own row so the categories always add up to the report's total, never counted twice.
 */
export function byCategory(lines: { key: string; quantity: number; amount: number }[], total: number, r2: (n: number) => number) {
  const m = new Map<string, CategoryRow>();
  for (const l of lines) {
    const e = m.get(l.key) ?? { key: l.key, quantity: 0, amount: 0 };
    e.quantity += l.quantity;
    e.amount = r2(e.amount + l.amount);
    m.set(l.key, e);
  }
  const rows = [...m.values()].sort((a, b) => (a.key === DEVICES_CATEGORY ? -1 : b.key === DEVICES_CATEGORY ? 1 : b.amount - a.amount));
  const adjustment = r2(total - rows.reduce((s, r) => s + r.amount, 0));
  return { rows, adjustment };
}
