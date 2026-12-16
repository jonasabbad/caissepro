import type { FastifyInstance } from 'fastify';
import { randomInt, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { prisma, Prisma, transactionWithRetry } from '../lib/prisma.js';
import { badRequest, conflict, forbidden, notFound } from '../lib/errors.js';
import { num, r2, serialize, toJson } from '../lib/serialize.js';
import { authed, ok, type Req } from '../lib/route.js';
import { dateRange, pageMeta, pageParams, qBool, qStr } from '../lib/pagination.js';
import { resolveStoreId } from '../lib/tenant.js';
import { isManager } from '../lib/auth.js';
import { isAllowedImageUrl, removeUpload } from '../lib/uploads.js';
import { learnTac, lookupTac } from '../lib/tac.js';
import { learnModelBarcode } from './scan.js';
import { lockPurchase, purchaseFields, recordSupplierPurchase, resolvePurchase, sourceOf } from '../lib/purchaseSource.js';
import { canonicalName, nameKey, nameResolver } from '../lib/deviceNames.js';
import { lockOrder, orderInvoices } from '../lib/orderMoney.js';
import { moveDeviceDisposition } from '../lib/defective.js';
import { soldDeviceLine } from '../lib/sales.js';
import { seesMoney } from '../lib/moneyVisibility.js';

const REF_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';

/** Codes not used by any device of this business yet. */
async function newUnitRefs(db: Prisma.TransactionClient, tenantId: string, count: number) {
  const refs = new Set<string>();
  while (refs.size < count) {
    const tried: string[] = [];
    for (let n = refs.size; n < count; n++) {
      let ref = '';
      for (let i = 0; i < 8; i++) ref += REF_ALPHABET[randomInt(REF_ALPHABET.length)];
      tried.push(ref);
    }
    const taken = new Set((await db.soldUnit.findMany({ where: { tenantId, ref: { in: tried } }, select: { ref: true } })).map((u) => u.ref));
    for (const ref of tried) if (!taken.has(ref)) refs.add(ref);
  }
  return [...refs];
}

const PERSON_SELECT = { id: true, firstName: true, lastName: true, phone: true } as const;

/** Adds supplier / customer / reservation / trade-in party objects to units (no Prisma relations on SoldUnit). */
export async function withUnitRelations<T extends { supplierId: string | null; customerId: string | null; reservedByCustomerId: string | null; tradeInFromCustomerId: string | null }>(units: T[]) {
  const customerIds = [...new Set(units.flatMap((u) => [u.customerId, u.reservedByCustomerId, u.tradeInFromCustomerId]).filter(Boolean))] as string[];
  const supplierIds = [...new Set(units.map((u) => u.supplierId).filter(Boolean))] as string[];
  const [customers, suppliers] = await Promise.all([
    customerIds.length ? prisma.customer.findMany({ where: { id: { in: customerIds } }, select: PERSON_SELECT }) : [],
    supplierIds.length ? prisma.supplier.findMany({ where: { id: { in: supplierIds } }, select: { id: true, name: true, phone: true } }) : [],
  ]);
  const c = new Map(customers.map((x) => [x.id, x]));
  const s = new Map(suppliers.map((x) => [x.id, x]));
  return units.map((u) => ({
    ...u,
    product: null,
    supplier: u.supplierId ? (s.get(u.supplierId) ?? null) : null,
    customer: u.customerId ? (c.get(u.customerId) ?? null) : null,
    reservedByCustomer: u.reservedByCustomerId ? (c.get(u.reservedByCustomerId) ?? null) : null,
    tradeInFromCustomer: u.tradeInFromCustomerId ? (c.get(u.tradeInFromCustomerId) ?? null) : null,
  }));
}

/** Every search word must match one of brand / model / IMEI / serial / ref. */
function searchWhere(query?: string): Prisma.SoldUnitWhereInput {
  const terms = (query ?? '').trim().split(/\s+/).filter(Boolean);
  if (!terms.length) return {};
  return {
    AND: terms.map((t) => ({
      OR: [
        { brand: { contains: t } },
        { model: { contains: t } },
        { imei: { contains: t } },
        { serialNumber: { contains: t } },
        { ref: { contains: t } },
      ],
    })),
  };
}

const unitSchema = z.object({
  deviceType: z.enum(['phone', 'tablet', 'laptop', 'macbook', 'watch']).default('phone'),
  brand: z.string().trim().min(1, 'La marque est obligatoire'),
  model: z.string().trim().min(1, 'Le modèle est obligatoire'),
  storage: z.string().trim().optional().nullable(),
  ram: z.string().trim().optional().nullable(),
  color: z.string().trim().optional().nullable(),
  condition: z.string().default('new'),
  imei: z.string().trim().optional().nullable().transform((v) => (v === undefined ? undefined : cleanImei(v))),
  serialNumber: z.string().trim().optional().nullable(),
  batteryHealth: z.coerce.number().int().min(0).max(100).optional().nullable(),
  chargeCycles: z.coerce.number().int().min(0).optional().nullable(),
  purchasePrice: z.coerce.number().min(0),
  salePrice: z.coerce.number().min(0),
  hasWarranty: z.boolean().optional(),
  warrantyDays: z.coerce.number().int().min(0).optional().nullable(),
  notes: z.string().optional().nullable(),
  accessories: z.array(z.string()).max(50).optional().nullable(),
  imageUrl: z.string().max(500).optional().nullable(),
  boxBarcode: z.string().trim().max(64).optional().nullable(), // retail box EAN / UPC: remembered for the model, not stored on the device
  supplierId: z.string().optional().nullable(),
  supplierOrderId: z.string().optional().nullable(),
  ...purchaseFields,
});
type UnitInput = z.infer<typeof unitSchema>;

/** A device photo must be an image uploaded by this business (see /uploads). */
function checkImage(tenantId: string, url: string | null | undefined) {
  if (url && !isAllowedImageUrl(tenantId, url)) throw badRequest('URL d’image invalide');
}

/**
 * An IMEI as saved: without the spaces, dashes, dots or slashes it was typed or scanned with (CP-25). The database
 * compares IMEIs by their digits as well (SoldUnit.activeImei, migration 20261212150000_cp25_active_imei).
 */
export function cleanImei(v: string | null | undefined) {
  return (v ?? '').replace(/[\s.\-/]/g, '') || null;
}

/**
 * CP-25: one IMEI may be in stock only once per business. "In stock" = not sold and not sent back to the supplier
 * (reserved and defective phones are in stock). Sold and returned devices are history: the same phone bought back
 * gets a new device record, and its earlier records keep their sales, costs and invoices.
 */
const IN_STOCK = { soldAt: null, returnedToSupplierAt: null } as const;

async function assertUniqueImei(tenantId: string, imei: string | null | undefined, exceptId?: string, db: Prisma.TransactionClient = prisma) {
  imei = cleanImei(imei);
  if (!imei) return;
  const clash = await db.soldUnit.findFirst({ where: { tenantId, imei, ...IN_STOCK, ...(exceptId ? { id: { not: exceptId } } : {}) } });
  if (clash) throw conflict(`Device with IMEI ${imei} already exists`);
}

/**
 * Last check before a transaction that added devices is saved: no other device has one of their IMEIs. Unlike a plain
 * read, this one sees (and waits for) a device being added at the same moment by another screen or supplier order; the
 * database stops one of the two, which then starts again (transactionWithRetry) and finds the IMEI taken.
 */
export async function assertImeisAddedOnce(tx: Prisma.TransactionClient, tenantId: string, imeis: string[]) {
  const seen = new Set<string>();
  for (let i = 0; i < imeis.length; i += 500) {
    const rows = await tx.$queryRaw<{ imei: string }[]>`SELECT imei FROM \`SoldUnit\` WHERE tenantId = ${tenantId} AND imei IN (${Prisma.join(imeis.slice(i, i + 500))}) AND soldAt IS NULL AND returnedToSupplierAt IS NULL LOCK IN SHARE MODE`;
    for (const { imei } of rows) {
      if (seen.has(imei)) throw conflict(`Device with IMEI ${imei} already exists`);
      seen.add(imei);
    }
  }
}

/**
 * Undoes the purchase of a device added with a supplier source, before deleting it: its line leaves the order and its
 * cost leaves the order total and left to pay; an order left without lines is cancelled. Refused once the purchase is
 * invoiced or paid beyond what would remain (the supplier transaction is then settled; correct it from the order).
 */
async function removePurchaseLine(tx: Prisma.TransactionClient, tenantId: string, unit: { id: string; supplierOrderId: string | null }) {
  await lockOrder(tx, unit.supplierOrderId!);
  const order = await tx.supplierOrder.findFirst({ where: { id: unit.supplierOrderId!, tenantId }, include: { items: true } });
  const line = order?.items.find((i) => i.quantityOrdered === 1 && (i.unitDetails ?? '').includes(unit.id));
  if (!order || !line) return;
  if ((await orderInvoices(tenantId, [order.id], tx)).has(order.id)) throw badRequest('Cet appareil fait partie d’un achat déjà facturé : il ne peut pas être supprimé');
  const total = r2(num(order.totalAmount) - num(line.totalCost));
  const paid = num(order.amountPaid);
  if (paid > total) throw badRequest('Cet appareil fait partie d’un achat déjà payé : il ne peut pas être supprimé');
  await tx.supplierOrderItem.delete({ where: { id: line.id } });
  const empty = order.items.length === 1;
  await tx.supplierOrder.update({ where: { id: order.id }, data: { totalAmount: total, amountRemaining: r2(total - paid), ...(empty ? { status: 'cancelled' } : {}) } });
}

interface UnitContext {
  tenantId: string;
  userId: string;
  storeId: string | null;
}

/** A new device as stored. */
const unitRow = (ctx: UnitContext, input: UnitInput, names: { brand: string; model: string }, ref: string) => ({
  tenantId: ctx.tenantId,
  storeId: ctx.storeId,
  ref,
  deviceType: input.deviceType,
  brand: names.brand,
  model: names.model,
  storage: input.storage || null,
  ram: input.ram || null,
  color: input.color || null,
  condition: input.condition,
  imei: cleanImei(input.imei),
  serialNumber: input.serialNumber || null,
  batteryHealth: input.batteryHealth ?? null,
  chargeCycles: input.chargeCycles ?? null,
  purchasePrice: r2(input.purchasePrice),
  salePrice: r2(input.salePrice),
  profit: r2(input.salePrice - input.purchasePrice),
  hasWarranty: input.hasWarranty ?? true,
  warrantyDays: input.warrantyDays ?? null,
  notes: input.notes || null,
  accessories: toJson(input.accessories),
  imageUrl: input.imageUrl || null,
  supplierId: input.supplierId || null,
  supplierOrderId: input.supplierOrderId || null,
  createdBy: ctx.userId,
});

/**
 * Adds many devices with a few statements, whatever their number (createUnit needs several per device). The caller
 * checks the IMEIs, and remembers their models with learnTacs once the transaction is saved.
 */
export async function createUnits(tx: Prisma.TransactionClient, ctx: UnitContext, inputs: UnitInput[]) {
  if (!inputs.length) return [];
  const nameOf = await nameResolver(tx, ctx.tenantId);
  const refs = await newUnitRefs(tx, ctx.tenantId, inputs.length);
  const start = Date.now() - inputs.length;
  const rows = inputs.map((input, i) => ({
    ...unitRow(ctx, input, nameOf(input.brand, input.model), refs[i]),
    id: randomUUID(),
    createdAt: new Date(start + i), // one after the other, as if added one by one: the lists are sorted by it
  }));
  for (let i = 0; i < rows.length; i += 500) await tx.soldUnit.createMany({ data: rows.slice(i, i + 500) });
  return rows;
}

export async function createUnit(tx: Prisma.TransactionClient, ctx: UnitContext, input: UnitInput, extra: Partial<Prisma.SoldUnitUncheckedCreateInput> = {}) {
  // A brand / model already known (other case or spacing) keeps its spelling; a new one is thereby added for next time.
  const names = await canonicalName(tx, ctx.tenantId, input.brand, input.model);
  const [ref] = await newUnitRefs(prisma, ctx.tenantId, 1);
  const unit = await tx.soldUnit.create({ data: { ...unitRow(ctx, input, names, ref), ...extra } });
  // Every way a device enters stock one by one (Add device, trade-in at the till): its IMEI not already in stock.
  if (unit.imei) await assertImeisAddedOnce(tx, ctx.tenantId, [unit.imei]);
  // Remembers this TAC → brand / model for the next device with the same model (see lib/tac.ts).
  await learnTac(tx, ctx.tenantId, unit);
  return unit;
}

export default async function soldUnitRoutes(app: FastifyInstance) {
  authed(app);
  const base = '/phone-seller/sold-units';

  app.get(base, async (req: Req<unknown, Record<string, string>>) => {
    const q = req.query;
    const p = pageParams(q, 20);
    // `inStock=true` (used by the repair form) is the same as `sold=false`.
    const sold = qBool(q.sold) ?? (qBool(q.inStock) === true ? false : undefined);
    const created = dateRange(q.startDate, q.endDate);
    const where: Prisma.SoldUnitWhereInput = {
      tenantId: req.auth.tenantId,
      ...(qStr(q.deviceType) ? { deviceType: q.deviceType } : {}),
      ...(qStr(q.brand) ? { brand: q.brand } : {}),
      ...(qStr(q.model) ? { model: q.model } : {}),
      ...(qStr(q.storage) ? { storage: q.storage } : {}),
      ...(qStr(q.condition) ? { condition: q.condition } : {}),
      ...(sold === undefined ? {} : sold ? { soldAt: { not: null } } : { soldAt: null, returnedToSupplierAt: null }),
      ...(created ? { createdAt: created } : {}),
      ...searchWhere(q.query),
    };
    const [total, units] = await Promise.all([
      prisma.soldUnit.count({ where }),
      prisma.soldUnit.findMany({ where, orderBy: { createdAt: 'desc' }, skip: p.skip, take: p.limit }),
    ]);
    return ok({ units: serialize(await withUnitRelations(units)), meta: pageMeta(total, p) });
  });

  app.get(`${base}/filter-options`, async (req: Req<unknown, Record<string, string>>) => {
    const q = req.query;
    const where: Prisma.SoldUnitWhereInput = {
      tenantId: req.auth.tenantId,
      ...(qStr(q.deviceType) ? { deviceType: q.deviceType } : {}),
      ...(qStr(q.brand) ? { brand: q.brand } : {}),
    };
    const rows = await prisma.soldUnit.findMany({ where, select: { model: true, storage: true } });
    const models = [...new Set(rows.map((r) => r.model))].sort();
    const storage = [
      ...new Set(rows.filter((r) => !qStr(q.model) || r.model === q.model).map((r) => r.storage).filter(Boolean)),
    ] as string[];
    return ok({ models, storage });
  });

  app.get(`${base}/inventory`, async (req) => {
    const units = await prisma.soldUnit.findMany({ where: { tenantId: req.auth.tenantId, soldAt: null, returnedToSupplierAt: null, defectiveAt: null }, orderBy: { createdAt: 'desc' } });
    return ok({ units: serialize(await withUnitRelations(units)) });
  });

  app.get(`${base}/reserved`, async (req) => {
    const units = await prisma.soldUnit.findMany({
      where: { tenantId: req.auth.tenantId, soldAt: null, reservedAt: { not: null } },
      orderBy: { reservedAt: 'desc' },
    });
    return ok({ units: serialize(await withUnitRelations(units)), count: units.length });
  });

  app.get(`${base}/sold`, async (req: Req<unknown, Record<string, string>>) => {
    const q = req.query;
    const p = pageParams(q, 50);
    const where: Prisma.SoldUnitWhereInput = {
      tenantId: req.auth.tenantId,
      soldAt: { not: null },
      ...(qStr(q.brand) ? { brand: q.brand } : {}),
      ...(qStr(q.condition) ? { condition: q.condition } : {}),
      ...searchWhere(q.query),
    };
    const [total, units] = await Promise.all([
      prisma.soldUnit.count({ where }),
      prisma.soldUnit.findMany({ where, orderBy: { soldAt: 'desc' }, skip: p.skip, take: p.limit }),
    ]);
    // What the customer actually paid for each phone (default refund amount in POS return mode).
    const lines = await prisma.transactionItem.findMany({
      where: { soldUnitId: { in: units.map((u) => u.id) }, transaction: { type: { not: 'return' } } },
      orderBy: { transaction: { createdAt: 'desc' } },
    });
    const paid = new Map<string, number>();
    for (const l of lines) if (l.soldUnitId && !paid.has(l.soldUnitId)) paid.set(l.soldUnitId, num(l.totalPrice));
    // What is still owed on its sale: a return lowers that first.
    const sales = await prisma.transaction.findMany({
      where: { tenantId: req.auth.tenantId, id: { in: units.map((u) => u.transactionId).filter(Boolean) as string[] } },
      select: { id: true, amountRemaining: true },
    });
    const owed = new Map(sales.map((s) => [s.id, r2(num(s.amountRemaining))]));
    const rows = (await withUnitRelations(units)).map((u) => ({
      ...u,
      paidAmount: (paid.get(u.id) ?? num(u.salePrice)).toFixed(2),
      saleRemaining: owed.get(u.transactionId ?? '') ?? 0,
    }));
    return ok({ units: serialize(rows), meta: pageMeta(total, p) });
  });

  /** Completes a reservation whose balance has been paid: the phone is handed over. */
  app.post(`${base}/:id/complete-reservation`, async (req: Req<unknown, unknown, { id: string }>) => {
    const unit = await prisma.soldUnit.findFirst({ where: { id: req.params.id, tenantId: req.auth.tenantId } });
    if (!unit) throw notFound('Sold unit', req.params.id);
    if (!unit.reservedAt || !unit.reservationTransactionId) throw badRequest("Cet appareil n'est pas réservé");
    const t = await prisma.transaction.findUniqueOrThrow({ where: { id: unit.reservationTransactionId } });
    if (num(t.amountRemaining) > 0) throw badRequest(`Reste à payer sur la réservation : ${num(t.amountRemaining).toFixed(2)} DH`);
    const updated = await prisma.soldUnit.update({
      where: { id: unit.id },
      data: {
        soldAt: new Date(),
        transactionId: t.id,
        customerId: unit.reservedByCustomerId,
        reservedAt: null,
        reservedByCustomerId: null,
        reservationDeposit: null,
        reservationTransactionId: null,
      },
    });
    return ok({ unit: serialize(updated) });
  });

  /**
   * Device identification from a TAC (first 8 IMEI digits; the full IMEI is never sent here). Answers from this
   * business's own devices first, then imported reference TAC data. found: false = fill in by hand.
   */
  app.get(`${base}/tac/:tac`, async (req: Req<unknown, unknown, { tac: string }>) => {
    if (!/^\d{8}$/.test(req.params.tac)) throw badRequest('TAC invalide');
    const device = await lookupTac(req.auth.tenantId, req.params.tac);
    return ok({ found: !!device, device });
  });

  app.get(`${base}/available`, async (req: Req<unknown, Record<string, string>>) => {
    const q = req.query;
    const units = await prisma.soldUnit.findMany({
      where: {
        tenantId: req.auth.tenantId,
        soldAt: null,
        returnedToSupplierAt: null,
        defectiveAt: null, // quarantined after a defective return: not for sale
        ...(qStr(q.brand) ? { brand: q.brand } : {}),
        ...(qStr(q.model) ? { model: q.model } : {}),
        ...(qStr(q.storage) ? { storage: q.storage } : {}),
      },
      orderBy: { createdAt: 'asc' },
    });
    return ok({ units: serialize(await withUnitRelations(units)) });
  });

  app.get(`${base}/:id`, async (req: Req<unknown, unknown, { id: string }>) => {
    const unit = await prisma.soldUnit.findFirst({ where: { id: req.params.id, tenantId: req.auth.tenantId } });
    if (!unit) throw notFound('Sold unit', req.params.id);
    const [full] = await withUnitRelations([unit]);
    return ok({ unit: serialize(full) });
  });

  /**
   * Where a phone or device was bought: supplier, its supplier order and that order's purchase invoice (one invoice
   * per order, shared by every device of the order — never one per device), the purchase date and what this device
   * cost. Read from the device's own supplierId / supplierOrderId / purchasePrice, so it stays after the device is sold.
   */
  app.get(`${base}/:id/purchase`, async (req: Req<unknown, unknown, { id: string }>) => {
    const tenantId = req.auth.tenantId;
    const u = await prisma.soldUnit.findFirst({
      where: { id: req.params.id, tenantId },
      select: {
        supplierId: true,
        supplierOrderId: true,
        purchasePrice: true,
        purchaseSource: true,
        purchaseNote: true,
        purchasedAt: true,
        tradeInAt: true,
        imei: true,
        serialNumber: true,
        createdAt: true,
      },
    });
    if (!u) throw notFound('Sold unit', req.params.id);
    const [supplier, order, invoice] = await Promise.all([
      u.supplierId ? prisma.supplier.findFirst({ where: { id: u.supplierId, tenantId }, select: { id: true, name: true, phone: true } }) : null,
      u.supplierOrderId
        ? prisma.supplierOrder.findFirst({ where: { id: u.supplierOrderId, tenantId }, select: { id: true, orderNumber: true, orderedAt: true, receivedAt: true, status: true } })
        : null,
      u.supplierOrderId
        ? prisma.supplierInvoice.findFirst({
            where: { tenantId, supplierOrderId: u.supplierOrderId, status: { not: 'cancelled' } },
            select: { id: true, number: true, supplierRef: true, invoiceDate: true, status: true, total: true },
          })
        : null,
    ]);
    const source = sourceOf(u);
    // Only what is recorded: a linked order's date (received into stock, else ordered), the date entered, or the
    // trade-in date. Nothing for a source not recorded — and no cost then either.
    const purchaseDate = order ? (order.receivedAt ?? order.orderedAt) : (u.purchasedAt ?? u.tradeInAt ?? null);
    return ok({
      purchase: serialize({
        source,
        note: u.purchaseNote,
        supplier,
        order,
        invoice,
        purchaseDate,
        purchasePrice: source === 'unknown' ? null : u.purchasePrice,
        imei: u.imei,
        serialNumber: u.serialNumber,
        addedAt: u.createdAt,
      }),
    });
  });

  app.post(base, async (req: Req<UnitInput>, reply) => {
    const input = unitSchema.parse(req.body);
    checkImage(req.auth.tenantId, input.imageUrl);
    await assertUniqueImei(req.auth.tenantId, input.imei);
    const storeId = await resolveStoreId(req.auth.tenantId, req.auth.storeId);
    const { data: purchase, record } = await resolvePurchase(req.auth.tenantId, input);
    const unit = await transactionWithRetry(async (tx) => {
      await lockPurchase(tx, record);
      await assertUniqueImei(req.auth.tenantId, input.imei, undefined, tx);
      const { boxBarcode, purchaseSource: _s, purchaseNote: _n, purchasedAt: _d, supplierOrderId: _o, ...rest } = input;
      const unitInput = { ...rest, purchasePrice: purchase.purchasePrice !== undefined ? Number(purchase.purchasePrice) : rest.purchasePrice };
      const ctx = { tenantId: req.auth.tenantId, userId: req.auth.userId, storeId };
      let created = await createUnit(tx, ctx, unitInput, purchase);
      // Supplier: recorded as a real purchase (supplier order line, total, left to pay).
      if (record) created = await recordSupplierPurchase(tx, ctx, created, record);
      await learnModelBarcode(tx, req.auth.tenantId, boxBarcode, created);
      return created;
    });
    reply.status(201);
    return ok({ unit: serialize(unit) });
  });

  app.put(`${base}/:id`, async (req: Req<Partial<UnitInput>, unknown, { id: string }>) => {
    const existing = await prisma.soldUnit.findFirst({ where: { id: req.params.id, tenantId: req.auth.tenantId } });
    if (!existing) throw notFound('Sold unit', req.params.id);
    const input = unitSchema.partial().parse(req.body);
    // An account that cannot see the purchase price cannot change it, nor the purchase it belongs to (its origin,
    // supplier and order): its edit form cannot tell them apart, and changing them would rewrite the cost.
    if (!seesMoney(req)) {
      for (const k of ['purchasePrice', 'purchaseSource', 'purchaseNote', 'purchasedAt', 'supplierId', 'supplierOrderId'] as const) delete input[k];
    }
    checkImage(req.auth.tenantId, input.imageUrl);
    // A sold or returned device is history: its IMEI may be the same as the phone's current device (CP-25).
    const existingInStock = !existing.soldAt && !existing.returnedToSupplierAt;
    if (existingInStock) await assertUniqueImei(req.auth.tenantId, input.imei, existing.id);
    const { data: resolved, record } = await resolvePurchase(req.auth.tenantId, input, existing);
    const { purchasePrice: forcedPrice, ...purchaseData } = resolved;
    const purchase = forcedPrice !== undefined ? Number(forcedPrice) : (input.purchasePrice ?? num(existing.purchasePrice));
    const sale = input.salePrice ?? num(existing.salePrice);
    // A changed brand / model is matched to the known spelling; an unchanged one (any case) is left as it is.
    const brandIn = input.brand ?? existing.brand;
    const modelIn = input.model ?? existing.model;
    const renamed = nameKey(brandIn) !== nameKey(existing.brand) || nameKey(modelIn) !== nameKey(existing.model);
    const names = renamed ? await canonicalName(prisma, req.auth.tenantId, brandIn, modelIn) : null;
    const data: Prisma.SoldUnitUpdateInput = {
      ...(input.deviceType !== undefined && { deviceType: input.deviceType }),
      ...(names && { brand: names.brand, model: names.model }),
      ...(input.storage !== undefined && { storage: input.storage || null }),
      ...(input.ram !== undefined && { ram: input.ram || null }),
      ...(input.color !== undefined && { color: input.color || null }),
      ...(input.condition !== undefined && { condition: input.condition }),
      ...(input.imei !== undefined && { imei: input.imei || null }),
      ...(input.serialNumber !== undefined && { serialNumber: input.serialNumber || null }),
      ...(input.batteryHealth !== undefined && { batteryHealth: input.batteryHealth }),
      ...(input.chargeCycles !== undefined && { chargeCycles: input.chargeCycles }),
      ...(input.hasWarranty !== undefined && { hasWarranty: input.hasWarranty }),
      ...(input.warrantyDays !== undefined && { warrantyDays: input.warrantyDays }),
      ...(input.notes !== undefined && { notes: input.notes || null }),
      ...(input.accessories !== undefined && { accessories: toJson(input.accessories) }),
      ...(input.imageUrl !== undefined && { imageUrl: input.imageUrl || null }),
      ...purchaseData,
      purchasePrice: r2(purchase),
      salePrice: r2(sale),
      profit: r2(sale - purchase - num(existing.repairCost)),
    };
    const unit = await transactionWithRetry(async (tx) => {
      await lockPurchase(tx, record);
      let u = await tx.soldUnit.update({ where: { id: existing.id }, data });
      // Changed to a supplier purchase: recorded like one bought from the Add device form.
      if (record) u = await recordSupplierPurchase(tx, { tenantId: req.auth.tenantId, userId: req.auth.userId, storeId: existing.storeId }, u, record);
      if (input.imei !== undefined || input.brand !== undefined || input.model !== undefined) await learnTac(tx, req.auth.tenantId, u);
      if (u.imei && u.imei !== existing.imei && existingInStock) await assertImeisAddedOnce(tx, req.auth.tenantId, [u.imei]);
      return u;
    });
    // A replaced or removed photo is deleted from storage.
    if (input.imageUrl !== undefined && (input.imageUrl || null) !== existing.imageUrl) await removeUpload(req.auth.tenantId, existing.imageUrl);
    const [full] = await withUnitRelations([unit]);
    return ok({ unit: serialize(full) });
  });

  app.delete(`${base}/:id`, async (req: Req<unknown, unknown, { id: string }>) => {
    const existing = await prisma.soldUnit.findFirst({ where: { id: req.params.id, tenantId: req.auth.tenantId } });
    if (!existing) throw notFound('Sold unit', req.params.id);
    if (existing.soldAt) throw badRequest('Impossible de supprimer un appareil déjà vendu');
    // The customer's deposit is tied to it (CP-27): cancel the reservation first.
    if (existing.reservedAt) throw badRequest('Cet appareil est réservé : annulez la réservation avant de le supprimer');
    if (existing.returnedToSupplierAt) throw badRequest('Cet appareil a été retourné au fournisseur : il reste dans l’historique du retour');
    await prisma.$transaction(async (tx) => {
      // Bought from the Add device form (its own line in a supplier purchase): the purchase line goes with it.
      if (existing.purchaseSource === 'supplier' && existing.supplierOrderId) await removePurchaseLine(tx, req.auth.tenantId, existing);
      await tx.soldUnit.delete({ where: { id: existing.id } });
    });
    await removeUpload(req.auth.tenantId, existing.imageUrl);
    return ok({ deleted: true });
  });

  app.post(`${base}/:id/mark-sold`, async (req: Req<{ transactionId?: string; customerId?: string }, unknown, { id: string }>) => {
    const existing = await prisma.soldUnit.findFirst({ where: { id: req.params.id, tenantId: req.auth.tenantId } });
    if (!existing) throw notFound('Sold unit', req.params.id);
    if (existing.soldAt) throw badRequest('Cet appareil est déjà vendu');
    if (existing.returnedToSupplierAt) throw badRequest('Cet appareil a été retourné au fournisseur');
    if (existing.defectiveAt) throw badRequest('Cet appareil est en quarantaine (retour défectueux)');
    const { transactionId, customerId } = req.body ?? {};
    if (transactionId && !(await prisma.transaction.count({ where: { id: transactionId, tenantId: req.auth.tenantId } }))) throw notFound('Transaction', transactionId);
    if (customerId && !(await prisma.customer.count({ where: { id: customerId, tenantId: req.auth.tenantId } }))) throw notFound('Customer', customerId);
    // Linked to a sale, a device can be refunded on it: only the sale that really contains it.
    if (transactionId && !(await soldDeviceLine(prisma, req.auth.tenantId, existing.id, transactionId))) {
      throw badRequest(`${existing.brand} ${existing.model} n'a pas été vendu sur cette vente`);
    }
    const unit = await prisma.soldUnit.update({
      where: { id: existing.id },
      data: {
        soldAt: new Date(),
        transactionId: transactionId ?? null,
        customerId: customerId ?? null,
        warrantyExpiresAt: existing.hasWarranty && existing.warrantyDays ? new Date(Date.now() + existing.warrantyDays * 86400_000) : null,
      },
    });
    return ok({ unit: serialize(unit) });
  });

  app.post(`${base}/:id/mark-returned`, async (req: Req<unknown, unknown, { id: string }>) => {
    const existing = await prisma.soldUnit.findFirst({ where: { id: req.params.id, tenantId: req.auth.tenantId } });
    if (!existing) throw notFound('Sold unit', req.params.id);
    // Sold at the till: it comes back with a customer return, which also settles the money and the sale.
    if (existing.transactionId && (await soldDeviceLine(prisma, req.auth.tenantId, existing.id, existing.transactionId))) {
      throw badRequest(`${existing.brand} ${existing.model} a été vendu au comptoir : enregistrez un retour client`);
    }
    const unit = await prisma.soldUnit.update({
      where: { id: existing.id },
      data: { soldAt: null, returnedAt: new Date(), transactionId: null, customerId: null, warrantyExpiresAt: null },
    });
    return ok({ unit: serialize(unit) });
  });

  /**
   * A device quarantined after a defective customer return, checked (or repaired) and found working: back on sale.
   * Managers only: it decides that a device sold as faulty can be sold again.
   */
  app.post(`${base}/:id/release-defective`, async (req: Req<unknown, unknown, { id: string }>) => {
    if (!isManager(req.auth.roles)) throw forbidden('Seul un responsable peut remettre en vente un appareil défectueux');
    const existing = await prisma.soldUnit.findFirst({ where: { id: req.params.id, tenantId: req.auth.tenantId } });
    if (!existing) throw notFound('Sold unit', req.params.id);
    if (!existing.defectiveAt) throw badRequest('Cet appareil n’est pas en quarantaine');
    const lost = await prisma.transactionItem.count({ where: { soldUnitId: existing.id, returnCondition: 'damaged', defectiveStatus: 'written_off', transaction: { tenantId: req.auth.tenantId } } });
    if (lost) throw badRequest('Cet appareil a été passé en perte : il ne peut pas être remis en vente');
    const note = `Contrôlé et remis en vente le ${new Date().toLocaleDateString('fr-FR')}`;
    const unit = await prisma.$transaction(async (tx) => {
      await moveDeviceDisposition(tx, req.auth.tenantId, existing.id, 'quarantined', 'released');
      return tx.soldUnit.update({
        where: { id: existing.id },
        data: { defectiveAt: null, defectiveReason: null, notes: existing.notes ? `${existing.notes}
${note}` : note },
      });
    });
    return ok({ unit: serialize(unit) });
  });
}
