/** Lines of a supplier order being prepared (New order screen). */

/** Text that is a code to look up (scanned or typed barcode / SKU), not a product name being searched. */
export const looksLikeCode = (text) => /^[A-Za-z0-9-]{4,}$/.test(text) && /\d/.test(text);

/** The product whose barcode or SKU is exactly this code, among those already loaded. */
export function findByCode(products, code) {
  const c = String(code).trim().toLowerCase();
  if (!c) return null;
  return products.find((p) => (p.barcode && p.barcode.toLowerCase() === c) || (p.sku && p.sku.toLowerCase() === c)) ?? null;
}

/** Products matching a search (name, SKU or barcode), best first: those starting with the text, then the others. */
export function searchProducts(products, text, limit = 8) {
  const q = String(text).trim().toLowerCase();
  if (!q) return [];
  const hits = products.filter((p) => [p.name, p.sku, p.barcode].some((v) => v && v.toLowerCase().includes(q)));
  const starts = (p) => [p.name, p.sku, p.barcode].some((v) => v && v.toLowerCase().startsWith(q));
  return [...hits.filter(starts), ...hits.filter((p) => !starts(p))].slice(0, limit);
}

/**
 * Adds a product to the lines: a product already in the order gets its quantity raised (never a second line), a new
 * one is added with its purchase cost and selling price. Returns the line and whether it was already there.
 */
export function addProductLine(items, product, quantity = 1, prices = {}) {
  const existing = items.find((i) => i.itemType !== 'unit' && i.productId === product.id);
  if (existing) {
    existing.quantityOrdered = (Number(existing.quantityOrdered) || 0) + quantity;
    return { line: existing, merged: true };
  }
  const line = {
    itemType: 'product',
    productId: product.id,
    productName: product.name,
    sku: product.sku,
    barcode: product.barcode || null,
    quantityOrdered: quantity,
    unitCost: prices.unitCost ?? (Number(product.costPrice) || 0),
    defaultSalePrice: prices.salePrice ?? (Number(product.retailPrice) || null),
  };
  items.push(line);
  return { line, merged: false };
}

/** Most a line can hold; the server refuses more (server/src/routes/supplierOrders.ts). More devices: several lines. */
export const maxQuantity = (i) => (i.itemType === 'unit' ? 100 : 10000);
/** Most an order can hold, all lines together. */
export const MAX_LINES = 100;
export const MAX_DEVICES = 2000;

/** What is too much in the order as a whole: { key, max } of the message to show, or null. */
export function orderLimitIssue(items) {
  if (items.length > MAX_LINES) return { key: 'supplierOrders.limits.lines', max: MAX_LINES };
  const devices = items.reduce((n, i) => n + (i.itemType === 'unit' ? Number(i.quantityOrdered) || 0 : 0), 0);
  return devices > MAX_DEVICES ? { key: 'supplierOrders.limits.devices', max: MAX_DEVICES } : null;
}

/** Device lines to show open when the order page opens: from the first one, up to `max` devices (a page with more fields than that is slow). */
export function linesToOpen(items, max = 100) {
  const open = [];
  let shown = 0;
  for (const i of items.filter((x) => x.itemType === 'unit')) {
    shown += i.quantity;
    if (open.length && shown > max) break;
    open.push(i.id);
  }
  return open;
}

/** Whether a line can be ordered: a whole quantity from 1 up to the limit, and prices that are numbers of 0 or more. */
export function lineValid(i) {
  const q = Number(i.quantityOrdered);
  const cost = Number(i.unitCost);
  const sale = i.defaultSalePrice;
  return Number.isInteger(q) && q >= 1 && q <= maxQuantity(i) && Number.isFinite(cost) && cost >= 0 && (sale == null || sale === '' || (Number.isFinite(Number(sale)) && Number(sale) >= 0));
}

export const lineTotal = (i) => Math.round((Number(i.quantityOrdered) || 0) * (Number(i.unitCost) || 0) * 100) / 100;

/** The lines as the server takes them (prices as numbers, an empty selling price left out). */
export const linesPayload = (items) =>
  items.map(({ barcode, ...i }) => ({
    ...i,
    quantityOrdered: Number(i.quantityOrdered),
    unitCost: Number(i.unitCost),
    defaultSalePrice: i.defaultSalePrice === '' || i.defaultSalePrice == null ? undefined : Number(i.defaultSalePrice),
  }));

const unitsOf = (i) => {
  if (Array.isArray(i.unitDetails)) return i.unitDetails;
  try {
    return JSON.parse(i.unitDetails || '[]') || [];
  } catch {
    return [];
  }
};
/** A draft whose devices already carry an IMEI or serial number: editing its lines would lose them. */
export const hasTypedDevices = (order) => (order?.items || []).some((i) => i.itemType === 'unit' && unitsOf(i).some((u) => u.imei || u.serialNumber));

/** The lines of a saved draft, as the order screen edits them (the inverse of linesPayload). */
export function orderToLines(order) {
  return (order?.items || []).map((i) => {
    const common = { productName: i.productName, quantityOrdered: i.quantity, unitCost: i.unitCost, defaultSalePrice: i.defaultSalePrice ?? null };
    if (i.itemType !== 'unit') return { itemType: 'product', productId: i.productId, sku: i.sku ?? null, barcode: i.barcode ?? null, ...common };
    const first = unitsOf(i)[0] || {};
    return {
      itemType: 'unit',
      deviceType: i.deviceType,
      brand: i.brand,
      model: i.deviceModel,
      storage: first.storage || undefined,
      color: first.color || undefined,
      condition: first.condition || undefined,
      ...common,
    };
  });
}
