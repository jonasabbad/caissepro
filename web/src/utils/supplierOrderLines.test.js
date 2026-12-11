import { describe, expect, it } from 'vitest';
import { addProductLine, findByCode, lineTotal, lineValid, linesPayload, linesToOpen, orderLimitIssue, looksLikeCode, searchProducts } from './supplierOrderLines';

const cable = { id: 'p1', name: 'Câble USB-C', sku: 'PRD-1', barcode: '6111234567890', costPrice: '12.50', retailPrice: '30.00' };
const coque = { id: 'p2', name: 'Coque iPhone', sku: 'CQ-15', barcode: null, costPrice: '5', retailPrice: '0' };

describe('supplier order lines', () => {
  it('finds a product by its exact barcode or SKU, in any case', () => {
    expect(findByCode([cable, coque], '6111234567890')).toBe(cable);
    expect(findByCode([cable, coque], 'cq-15')).toBe(coque);
    expect(findByCode([cable, coque], '611123')).toBeNull();
  });

  it('tells a scanned code from a name being typed', () => {
    expect(looksLikeCode('6111234567890')).toBe(true);
    expect(looksLikeCode('CQ-15')).toBe(true);
    expect(looksLikeCode('coque')).toBe(false);
    expect(looksLikeCode('coque 15')).toBe(false);
  });

  it('searches by name, SKU or barcode, those starting with the text first', () => {
    expect(searchProducts([coque, cable], 'c').map((p) => p.id)).toEqual(['p2', 'p1']);
    expect(searchProducts([coque, cable], '61112').map((p) => p.id)).toEqual(['p1']);
    expect(searchProducts([coque, cable], '')).toEqual([]);
  });

  it('the same product added again raises its quantity instead of a second line', () => {
    const items = [];
    expect(addProductLine(items, cable).merged).toBe(false);
    expect(addProductLine(items, cable).merged).toBe(true);
    addProductLine(items, cable, 3);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ productId: 'p1', quantityOrdered: 5, unitCost: 12.5, defaultSalePrice: 30 });
  });

  it('a new product comes with the cost, selling price and quantity typed', () => {
    const items = [];
    addProductLine(items, coque, 4, { unitCost: 6, salePrice: 25 });
    expect(items[0]).toMatchObject({ quantityOrdered: 4, unitCost: 6, defaultSalePrice: 25 });
    expect(lineTotal(items[0])).toBe(24);
  });

  it('validates quantity and prices, and sends numbers', () => {
    expect(lineValid({ quantityOrdered: 2, unitCost: 0 })).toBe(true);
    expect(lineValid({ quantityOrdered: 0, unitCost: 5 })).toBe(false);
    expect(lineValid({ quantityOrdered: 1.5, unitCost: 5 })).toBe(false);
    expect(lineValid({ quantityOrdered: 1, unitCost: -1 })).toBe(false);
    expect(lineValid({ quantityOrdered: 1, unitCost: 1, defaultSalePrice: -2 })).toBe(false);
    expect(linesPayload([{ productId: 'p1', barcode: 'x', quantityOrdered: '2', unitCost: '3.5', defaultSalePrice: '' }])).toEqual([
      { productId: 'p1', quantityOrdered: 2, unitCost: 3.5, defaultSalePrice: undefined },
    ]);
  });
});

describe('size limits of a line (same as the server)', () => {
  const line = (itemType, quantityOrdered) => ({ itemType, quantityOrdered, unitCost: 1 });
  it('100 devices, 10,000 pieces', () => {
    expect([line('unit', 100), line('unit', 101), line('product', 10000), line('product', 10001)].map(lineValid)).toEqual([true, false, true, false]);
  });
  it('100 lines and 2,000 devices per order', () => {
    const lines = (n, ...l) => Array.from({ length: n }, () => line(...l));
    expect(orderLimitIssue(lines(100, 'product', 10000))).toBeNull();
    expect(orderLimitIssue(lines(101, 'product', 1))).toEqual({ key: 'supplierOrders.limits.lines', max: 100 });
    expect(orderLimitIssue([...lines(20, 'unit', '100'), line('product', 5)])).toBeNull();
    expect(orderLimitIssue([...lines(20, 'unit', 100), line('unit', 1)])).toEqual({ key: 'supplierOrders.limits.devices', max: 2000 });
  });
  it('a large order opens its first device lines only', () => {
    const unit = (id, quantity) => ({ id, itemType: 'unit', quantity });
    expect(linesToOpen([unit('a', 2), { id: 'p', itemType: 'product', quantity: 900 }, unit('b', 3)])).toEqual(['a', 'b']);
    expect(linesToOpen([unit('a', 60), unit('b', 60), unit('c', 1)])).toEqual(['a']);
    expect(linesToOpen([unit('a', 300), unit('b', 1)])).toEqual(['a']);
  });
});
