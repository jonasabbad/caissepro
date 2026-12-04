import type { FastifyInstance } from 'fastify';
import { prisma, Prisma } from '../lib/prisma.js';
import { serialize } from '../lib/serialize.js';
import { authed, ok, type Req } from '../lib/route.js';
import { dateRange, pageMeta, pageParams, qBool, qStr } from '../lib/pagination.js';

const USER_SELECT = { id: true, email: true, firstName: true, lastName: true } as const;

export default async function inventoryRoutes(app: FastifyInstance) {
  authed(app);

  app.get('/inventory-movements', async (req: Req<unknown, Record<string, string>>) => {
    const q = req.query;
    const type = qStr(q.type);
    const where: Prisma.InventoryMovementWhereInput = {
      tenantId: req.auth.tenantId,
      ...(qStr(q.productId) ? { productId: q.productId } : {}),
      // "transfer" in the filter covers both directions.
      ...(type ? { type: type === 'transfer' ? { in: ['transfer', 'transfer_in', 'transfer_out'] } : type } : {}),
      ...(dateRange(q.dateFrom ?? q.startDate, q.dateTo ?? q.endDate) ? { createdAt: dateRange(q.dateFrom ?? q.startDate, q.dateTo ?? q.endDate) } : {}),
    };
    const movements = await prisma.inventoryMovement.findMany({
      where,
      // The list shows only the product's name and SKU (the full product made each row several times larger).
      include: { product: { select: { id: true, name: true, sku: true } } },
      orderBy: { createdAt: 'desc' },
      take: Math.min(2000, parseInt(q.limit ?? '1000', 10) || 1000),
    });
    const creatorIds = [...new Set(movements.map((m) => m.createdBy).filter(Boolean))] as string[];
    const creators = await prisma.user.findMany({ where: { id: { in: creatorIds } }, select: USER_SELECT });
    const byId = new Map(creators.map((u) => [u.id, u]));
    return ok({
      movements: serialize(movements.map((m) => ({ ...m, creator: m.createdBy ? (byId.get(m.createdBy) ?? null) : null }))),
    });
  });

  /**
   * The Stock movements page, one page at a time: product movements merged with each device's arrival and sale
   * (devices are tracked one by one, not as stock quantities), newest first. Totals cover every matching row, not
   * only the page. Each source is read already sorted and only as far as the page needs.
   */
  app.get('/inventory-movements/feed', async (req: Req<unknown, Record<string, string>>) => {
    const q = req.query;
    const p = pageParams(q, 50, 200);
    const type = qStr(q.type);
    const productId = qStr(q.productId);
    const range = dateRange(q.dateFrom ?? q.startDate, q.dateTo ?? q.endDate);
    const withUnits = qBool(q.withUnits) === true && !productId;
    const tenantId = req.auth.tenantId;

    const stockOn = !type || !UNIT_TYPES.includes(type);
    const entriesOn = withUnits && (!type || type === 'unit_entry');
    const salesOn = withUnits && (!type || type === 'unit_sale');
    const stockWhere: Prisma.InventoryMovementWhereInput = {
      tenantId,
      ...(productId ? { productId } : {}),
      // "transfer" covers both directions; "supplier_order" is stored as a purchase.
      ...(type && stockOn ? { type: type === 'transfer' ? { in: ['transfer', 'transfer_in', 'transfer_out'] } : type === 'supplier_order' ? 'purchase' : type } : {}),
      ...(range ? { createdAt: range } : {}),
    };
    const entryWhere: Prisma.SoldUnitWhereInput = { tenantId, ...(range ? { createdAt: range } : {}) };
    const saleWhere: Prisma.SoldUnitWhereInput = { tenantId, soldAt: range ?? { not: null } };
    const take = p.skip + p.limit;
    const UNIT_SELECT = { id: true, brand: true, model: true, storage: true, color: true, imei: true, serialNumber: true, transactionId: true, createdAt: true, soldAt: true } as const;

    const [stockRows, stockCount, stockIn, stockOut, entries, entryCount, sales, saleCount] = await Promise.all([
      stockOn ? prisma.inventoryMovement.findMany({ where: stockWhere, include: { product: { select: { name: true, sku: true } } }, orderBy: [{ createdAt: 'desc' }, { id: 'asc' }], take }) : [],
      stockOn ? prisma.inventoryMovement.count({ where: stockWhere }) : 0,
      stockOn ? prisma.inventoryMovement.aggregate({ where: { ...stockWhere, quantity: { gt: 0 } }, _sum: { quantity: true } }) : null,
      stockOn ? prisma.inventoryMovement.aggregate({ where: { ...stockWhere, quantity: { lt: 0 } }, _sum: { quantity: true } }) : null,
      entriesOn ? prisma.soldUnit.findMany({ where: entryWhere, select: UNIT_SELECT, orderBy: [{ createdAt: 'desc' }, { id: 'asc' }], take }) : [],
      entriesOn ? prisma.soldUnit.count({ where: entryWhere }) : 0,
      salesOn ? prisma.soldUnit.findMany({ where: saleWhere, select: UNIT_SELECT, orderBy: [{ soldAt: 'desc' }, { id: 'asc' }], take }) : [],
      salesOn ? prisma.soldUnit.count({ where: saleWhere }) : 0,
    ]);

    const creatorIds = [...new Set(stockRows.map((m) => m.createdBy).filter(Boolean))] as string[];
    const creators = new Map((await prisma.user.findMany({ where: { id: { in: creatorIds } }, select: USER_SELECT })).map((u) => [u.id, u]));
    const creatorName = (id: string | null) => {
      const u = id ? creators.get(id) : null;
      if (!u) return null;
      return u.firstName || u.lastName ? `${u.firstName || ''} ${u.lastName || ''}`.trim() : u.email || 'User';
    };
    type Row = { id: string; productId: string | null; productName: string; productSku: string; type: string; quantity: number; previousStock: number; newStock: number; reason: string | null; reference: string | null; createdAt: Date; createdBy: string | null; order: number };
    const unitDetail = (u: (typeof entries)[number]) => (u.storage ? `${u.storage} - ${u.color || ''}` : u.color);
    const rows: Row[] = [
      ...stockRows.map((m) => ({
        id: m.id,
        productId: m.productId,
        productName: m.product?.name || 'Unknown',
        productSku: m.product?.sku || '',
        type: m.type === 'purchase' ? 'supplier_order' : m.type,
        quantity: m.quantity,
        previousStock: m.previousQuantity,
        newStock: m.newQuantity,
        reason: m.notes,
        reference: m.reference,
        createdAt: m.createdAt,
        createdBy: creatorName(m.createdBy),
        order: 0,
      })),
      ...entries.map((u) => ({
        id: `unit-entry-${u.id}`,
        productId: null,
        productName: `${u.brand} ${u.model}`,
        productSku: u.imei || u.serialNumber || '-',
        type: 'unit_entry',
        quantity: 1,
        previousStock: 0,
        newStock: 1,
        reason: unitDetail(u),
        reference: u.imei || u.serialNumber,
        createdAt: u.createdAt,
        createdBy: '',
        order: 1,
      })),
      ...sales.map((u) => ({
        id: `unit-sale-${u.id}`,
        productId: null,
        productName: `${u.brand} ${u.model}`,
        productSku: u.imei || u.serialNumber || '-',
        type: 'unit_sale',
        quantity: -1,
        previousStock: 1,
        newStock: 0,
        reason: unitDetail(u),
        reference: u.transactionId ? 'Transaction' : '',
        createdAt: u.soldAt!,
        createdBy: '',
        order: 2,
      })),
    ];
    rows.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime() || a.order - b.order || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    const total = stockCount + entryCount + saleCount;
    const totalIn = (stockIn?._sum.quantity ?? 0) + entryCount;
    const totalOut = Math.abs(stockOut?._sum.quantity ?? 0) + saleCount;
    return ok({
      movements: rows.slice(p.skip, take).map(({ order: _order, ...r }) => r),
      totals: { entries: totalIn, exits: totalOut, net: totalIn - totalOut },
      meta: pageMeta(total, p),
    });
  });

  /** Product names for the page's product filter (id and name only, newest first, as many as before: 500). */
  app.get('/inventory-movements/products', async (req) => {
    const products = await prisma.product.findMany({
      where: { tenantId: req.auth.tenantId, status: { not: 'archived' } },
      select: { id: true, name: true },
      orderBy: { createdAt: 'desc' },
      take: 500,
    });
    return ok({ products });
  });
}

const UNIT_TYPES = ['unit_entry', 'unit_sale'];
