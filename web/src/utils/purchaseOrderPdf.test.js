import { describe, expect, it } from 'vitest';
import { lineDetails, orderSheet, purchaseOrderFileName, purchaseOrderPdfBlob, whatsappNumber } from './purchaseOrderPdf';
import { hasTypedDevices, linesPayload, orderToLines } from './supplierOrderLines';

const order = {
  id: 'o1',
  orderNumber: 'PO-ABC123',
  status: 'draft',
  supplierName: 'Grossiste Casa',
  supplierPhone: '0612345678',
  orderedAt: '2026-12-25T10:00:00Z',
  notes: 'Livraison avant samedi',
  items: [
    {
      id: 'i1',
      itemType: 'product',
      productId: 'p1',
      productName: 'Chargeur Samsung 25W avec câble USB-C vers USB-C',
      sku: 'PRD-1',
      barcode: '6111234567890',
      specs: { quickAdd: 'chargeur', puissance: '25W', cableInclus: 'Avec câble', cableType: 'USB-C vers USB-C' },
      quantity: 5,
      receivedQuantity: 0,
      unitCost: 45,
      orderedUnitCost: null,
      defaultSalePrice: 90,
    },
    {
      id: 'i2',
      itemType: 'product',
      productId: 'p2',
      productName: 'Coque iPhone 15',
      sku: 'CQ-15',
      barcode: null,
      specs: null,
      quantity: 10,
      receivedQuantity: 7,
      unitCost: 12, // received at 12, ordered at 10
      orderedUnitCost: 10,
    },
    {
      id: 'i3',
      itemType: 'unit',
      productName: 'Apple iPhone 15',
      deviceType: 'phone',
      brand: 'Apple',
      deviceModel: 'iPhone 15',
      quantity: 2,
      receivedQuantity: 0,
      unitCost: 7000,
      defaultSalePrice: 8500,
      unitDetails: [{ storage: '128 GB', color: 'Noir', condition: 'new' }, { storage: '128 GB', color: 'Noir', condition: 'new' }],
    },
  ],
};

describe('purchase order (BON DE COMMANDE)', () => {
  it('lists what was ordered: quantities and prices as ordered, and the grand total', () => {
    const sheet = orderSheet(order);
    expect(sheet.lines.map((l) => [l.quantity, l.unitPrice, l.total])).toEqual([
      [5, 45, 225],
      [10, 10, 100],
      [2, 7000, 14000],
    ]);
    expect([sheet.quantity, sheet.total]).toEqual([17, 14325]);
  });

  it('names each line with its reference and specs (the brand is already in the name)', () => {
    const t = (k, n) => (n ? `${k}:${JSON.stringify(n)}` : k);
    expect(lineDetails(order.items[0], t)).toBe(
      'doc.purchaseOrder.reference:{"value":"6111234567890"} · products.specs.puissance : 25W · products.specs.cableInclus : products.specs.cableWith · products.specs.cableType : USB-C vers USB-C',
    );
    expect(lineDetails(order.items[1], t)).toBe('doc.purchaseOrder.reference:{"value":"CQ-15"}');
    expect(lineDetails(order.items[2], t)).toBe('128 GB · Noir · soldUnits.conditions.new');
  });

  it('makes an A4 PDF, with or without prices', async () => {
    const read = async (blob) => new TextDecoder('latin1').decode(await blob.arrayBuffer());
    const store = { name: 'Electro 36', phone: '0522000000', address: 'Bd Zerktouni, Casablanca', ice: '001234567000089' };
    const priced = await read(await purchaseOrderPdfBlob(order, store, { withPrices: true }));
    expect(priced.startsWith('%PDF')).toBe(true);
    for (const text of ['BON DE COMMANDE', 'PO-ABC123', 'Grossiste Casa', 'Electro 36', 'ICE: 001234567000089', 'Prix unitaire', 'TOTAL', 'MAD', 'Livraison avant samedi', 'Page 1/1']) {
      expect(priced).toContain(text);
    }
    expect(priced).toMatch(/\/MediaBox \[0 0 595\.2\d+ 841\.8\d+\]/); // A4
    const bare = await read(await purchaseOrderPdfBlob(order, store, { withPrices: false }));
    expect(bare).toContain('BON DE COMMANDE');
    expect(bare).toContain('Chargeur Samsung 25W');
    expect(bare).not.toContain('Prix unitaire');
    expect(bare).not.toContain('MAD');
  });

  it('a long order runs over several pages, numbered', async () => {
    const many = { ...order, items: Array.from({ length: 45 }, (_, n) => ({ ...order.items[0], id: `x${n}`, productName: `Produit ${n + 1}` })) };
    const pdf = new TextDecoder('latin1').decode(await (await purchaseOrderPdfBlob(many, { name: 'S' })).arrayBuffer());
    const pages = pdf.match(/Page (\d+)\/(\d+)/g);
    const count = Number(pages[0].split('/')[1]);
    expect(count).toBeGreaterThanOrEqual(3);
    expect(pages).toEqual(Array.from({ length: count }, (_, i) => `Page ${i + 1}/${count}`));
    expect(pdf.match(/\/Type \/Page\b/g)).toHaveLength(count);
    expect(pdf).toContain('Produit 45');
  });

  it('is named after the order, and WhatsApp gets the number in international form', () => {
    expect(purchaseOrderFileName(order)).toBe('Bon-de-commande-PO-ABC123.pdf');
    expect(whatsappNumber('06 12 34 56 78')).toBe('212612345678');
    expect(whatsappNumber('+212 6 12 34 56 78')).toBe('212612345678');
    expect(whatsappNumber('00212612345678')).toBe('212612345678');
    expect(whatsappNumber('0522-000001')).toBe('212522000001');
    expect(whatsappNumber('')).toBe('');
  });
});

describe('editing a draft order', () => {
  it('its lines come back as the order screen edits them, and are saved the same', () => {
    const lines = orderToLines(order);
    expect(lines[0]).toMatchObject({ itemType: 'product', productId: 'p1', quantityOrdered: 5, unitCost: 45, defaultSalePrice: 90 });
    expect(lines[2]).toMatchObject({ itemType: 'unit', brand: 'Apple', model: 'iPhone 15', storage: '128 GB', color: 'Noir', condition: 'new', quantityOrdered: 2, unitCost: 7000 });
    expect(linesPayload(lines)[0]).not.toHaveProperty('barcode');
  });

  it('is not edited once its devices carry an IMEI or serial number', () => {
    expect(hasTypedDevices(order)).toBe(false);
    const typed = { items: [{ ...order.items[2], unitDetails: JSON.stringify([{ imei: '356789012345678' }, {}]) }] };
    expect(hasTypedDevices(typed)).toBe(true);
  });
});
