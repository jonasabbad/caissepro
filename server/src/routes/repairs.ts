import type { FastifyInstance } from 'fastify';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { prisma, Prisma, transactionWithRetry, type Tx } from '../lib/prisma.js';
import { badRequest, conflict, forbidden, HttpError, notFound } from '../lib/errors.js';
import { num, parseJson, r2, serialize } from '../lib/serialize.js';
import { authed, ok, type Req } from '../lib/route.js';
import { makeRef } from '../lib/refs.js';
import { endOfDay, pageMeta, pageParams, qStr, startOfDay } from '../lib/pagination.js';
import { getTenant, resolveStoreId, tenantSettings } from '../lib/tenant.js';
import { fromLocal, toLocal, zoneOf } from '../lib/localTime.js';
import { moveStock } from '../lib/stock.js';
import { lockDrawer, moveCaisse } from '../lib/caisse.js';
import { assertCashOut } from '../lib/drawerRules.js';
import { refreshRepairFinancials, repairFinancials } from '../lib/profit.js';
import { newTrackingToken } from '../lib/codes.js';
import { reportedFaultsOf, snapshotFaults } from '../lib/repairFaults.js';

const STATUSES = ['pending', 'in_progress', 'completed', 'delivered', 'cancelled'] as const;
type Status = (typeof STATUSES)[number];
/** A device can only have one repair in these states at a time. */
const ACTIVE: Status[] = ['pending', 'in_progress', 'completed'];
const NEXT: Record<Status, Status[]> = {
  pending: ['in_progress', 'cancelled'],
  in_progress: ['completed', 'cancelled'],
  completed: ['delivered'],
  delivered: [],
  cancelled: [],
};
const PAY_METHODS = ['cash', 'card', 'bank_transfer', 'check'] as const;

const money = z.preprocess((v) => (v === '' || v === null ? undefined : v), z.coerce.number().min(0).optional());
const repairSchema = z.object({
  customerId: z.string().min(1, 'Le client est obligatoire'),
  deviceDescription: z.string().trim().min(1, "La description de l'appareil est obligatoire").max(255),
  fixedPrice: money,
  soldUnitId: z.string().optional().nullable(),
  repairerId: z.string().optional().nullable(),
  diagnosticNotes: z.string().optional().nullable(),
  notes: z.string().optional().nullable(),
  /** "YYYY-MM-DD" (a day), "YYYY-MM-DDTHH:mm" (a day and time, on the business's clock) or a full ISO moment (older screens: a day). */
  estimatedCompletionAt: z.string().trim().max(40).optional().nullable(),
  /** Faults the customer reports (ids from the fault catalog), apart from the technician's diagnosis. */
  reportedFaultIds: z.array(z.string().min(1)).max(30, 'Trop de pannes (30 au plus)').optional().nullable(),
});
const expenseSchema = z.object({
  description: z.string().trim().max(255).optional(),
  amount: z.coerce.number().min(0).optional(),
  type: z.enum(['part', 'stock_part', 'labor', 'other']).default('part'),
  productId: z.string().optional().nullable(),
  quantity: z.coerce.number().int().min(1).optional(),
  repairerId: z.string().optional().nullable(),
  paidFromDrawer: z.boolean().optional(),
  /** One per opened form: the same cost sent twice (double click, slow network) is recorded once. */
  requestId: z.string().uuid().optional(),
});
const paymentSchema = z.object({
  amount: z.coerce.number().positive('Montant invalide'),
  method: z.enum(PAY_METHODS).default('cash'),
  reference: z.string().trim().optional().nullable(),
  /** One per opened form: the same payment sent twice is recorded once. */
  requestId: z.string().uuid().optional(),
});

const refundSchema = z.object({
  amount: z.coerce.number().positive('Montant invalide'),
  method: z.enum(PAY_METHODS),
  reference: z.string().trim().max(100).optional().nullable(),
  reason: z.string().trim().min(1, 'Le motif du remboursement est obligatoire').max(500),
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Date invalide').optional(),
  requestId: z.string().uuid().optional(),
});
const reopenSchema = z.object({ notes: z.string().trim().max(2000).optional().nullable(), fixedPrice: money });
/** The business's time zone (Africa/Casablanca unless set otherwise). */
const zoneOfTenant = async (tenantId: string) => zoneOf(tenantSettings(await getTenant(tenantId)).timezone);

/**
 * Expected completion as typed: a day alone is kept without a time (its moment is midday on the business's clock,
 * never shown); a day and time are read on the business's clock. Older screens sent an ISO moment for a day.
 */
function readEta(raw: string | null | undefined, zone: string): { estimatedCompletionAt: Date | null; estimatedHasTime: boolean } | undefined {
  if (raw === undefined) return undefined;
  if (raw === null || raw === '') return { estimatedCompletionAt: null, estimatedHasTime: false };
  const valid = (d: string) => {
    const x = new Date(`${d}T00:00:00Z`);
    return !Number.isNaN(x.getTime()) && x.toISOString().slice(0, 10) === d;
  };
  let m = /^(\d{4}-\d{2}-\d{2})$/.exec(raw);
  if (m && valid(m[1]!)) return { estimatedCompletionAt: fromLocal(m[1]!, '12:00', zone), estimatedHasTime: false };
  m = /^(\d{4}-\d{2}-\d{2})[T ]([01]\d|2[0-3]):([0-5]\d)$/.exec(raw);
  if (m && valid(m[1]!)) return { estimatedCompletionAt: fromLocal(m[1]!, `${m[2]}:${m[3]}`, zone), estimatedHasTime: true };
  const legacy = new Date(raw);
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/.test(raw) && !Number.isNaN(legacy.getTime())) return { estimatedCompletionAt: legacy, estimatedHasTime: false };
  throw badRequest('Date prévue de fin invalide');
}

/** Expected completion on the business's clock: day, time (null when only a day was given) and whether it is late. */
export function etaView(r: { estimatedCompletionAt: Date | null; estimatedHasTime: boolean; status: string }, zone: string, now = new Date()) {
  if (!r.estimatedCompletionAt) return null;
  const at = toLocal(r.estimatedCompletionAt, zone);
  const open = r.status === 'pending' || r.status === 'in_progress';
  const late = open && (r.estimatedHasTime ? r.estimatedCompletionAt < now : at.date < toLocal(now, zone).date);
  return { date: at.date, time: r.estimatedHasTime ? at.time : null, late };
}

/** First statement of a transaction: everything done to one repair happens one at a time, each seeing the one before. */
async function lockRepair(tx: Tx, id: string) {
  await tx.$queryRaw`SELECT id FROM \`Repair\` WHERE id = ${id} FOR UPDATE`;
  return tx.repair.findUniqueOrThrow({ where: { id }, include: { expenses: true } });
}

/** An account locked for a seller at the till takes repairs but never cancels one (see permissions.ts, seller mode). */
function assertMayCancel(req: Req) {
  if (req.auth.sellerMode) throw forbidden('Compte verrouillé en mode vendeur', 'SELLER_MODE');
}

const localDay = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

interface RepairPayment {
  id: string;
  amount: number;
  method: string;
  reference?: string | null;
  paidAt: string;
  userId: string;
}

const userSelect = { id: true, firstName: true, lastName: true, email: true } as const;
type RepairRow = Prisma.RepairGetPayload<{ include: { expenses: true } }>;

async function present(rows: RepairRow[]) {
  const ids = (k: 'customerId' | 'repairerId' | 'soldUnitId' | 'createdBy') => [...new Set(rows.map((r) => r[k]).filter(Boolean))] as string[];
  const productIds = [...new Set(rows.flatMap((r) => r.expenses.map((e) => e.productId)).filter(Boolean))] as string[];
  const expenseRepairerIds = rows.flatMap((r) => r.expenses.map((e) => e.repairerId)).filter(Boolean) as string[];
  const repairIds = rows.map((r) => r.id);
  const [customers, repairers, units, products, refunds, reopenedFrom, reopenedAs] = await Promise.all([
    prisma.customer.findMany({ where: { id: { in: ids('customerId') } } }),
    prisma.repairer.findMany({ where: { id: { in: [...new Set([...ids('repairerId'), ...expenseRepairerIds])] } } }),
    prisma.soldUnit.findMany({ where: { id: { in: ids('soldUnitId') } } }),
    prisma.product.findMany({ where: { id: { in: productIds } }, select: { id: true, name: true, sku: true } }),
    prisma.repairRefund.findMany({ where: { repairId: { in: repairIds } }, orderBy: { createdAt: 'asc' } }),
    prisma.repair.findMany({ where: { id: { in: rows.map((r) => r.reopenedFromId).filter(Boolean) as string[] } }, select: { id: true, repairNumber: true, status: true } }),
    prisma.repair.findMany({ where: { reopenedFromId: { in: repairIds } }, select: { id: true, repairNumber: true, status: true, reopenedFromId: true }, orderBy: { receivedAt: 'asc' } }),
  ]);
  const zone = rows.length ? await zoneOfTenant(rows[0]!.tenantId) : 'Africa/Casablanca';
  const users = await prisma.user.findMany({ where: { id: { in: [...new Set([...ids('createdBy'), ...(refunds.map((x) => x.createdBy).filter(Boolean) as string[])])] } }, select: userSelect });
  const by = <T extends { id: string }>(list: T[]) => new Map(list.map((x) => [x.id, x]));
  const [c, rp, u, us, pr, rf] = [by(customers), by(repairers), by(units), by(users), by(products), by(reopenedFrom)];
  return rows.map((r) =>
    serialize({
      ...r,
      payments: parseJson<RepairPayment[]>(r.payments, []),
      reportedFaults: reportedFaultsOf(r.reportedFaults),
      expenses: [...r.expenses]
        .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
        .map((e) => ({ ...e, product: e.productId ? (pr.get(e.productId) ?? null) : null, repairer: e.repairerId ? (rp.get(e.repairerId) ?? null) : null })),
      financials: repairFinancials(r, r.expenses),
      estimatedCompletion: etaView(r, zone),
      customer: r.customerId ? (c.get(r.customerId) ?? null) : null,
      repairer: r.repairerId ? (rp.get(r.repairerId) ?? null) : null,
      soldUnit: r.soldUnitId ? (u.get(r.soldUnitId) ?? null) : null,
      creator: r.createdBy ? (us.get(r.createdBy) ?? null) : null,
      refunds: refunds.filter((x) => x.repairId === r.id).map((x) => ({ ...x, processedBy: x.createdBy ? (us.get(x.createdBy) ?? null) : null })),
      reopenedFrom: r.reopenedFromId ? (rf.get(r.reopenedFromId) ?? null) : null,
      reopenedAs: reopenedAs.filter((x) => x.reopenedFromId === r.id).map(({ reopenedFromId: _, ...x }) => x),
    }),
  );
}

/**
 * Device cost from repairs: only legacy repairs (costsCapitalized) still add their costs to the device. Since
 * 2026-10-17 a repair's costs stay in the repair's own profit, so they are not counted again when the device is sold.
 */
async function syncUnitRepairCost(tx: Tx, soldUnitId: string | null | undefined) {
  if (!soldUnitId) return;
  const unit = await tx.soldUnit.findUnique({ where: { id: soldUnitId } });
  if (!unit) return;
  const repairs = await tx.repair.findMany({ where: { soldUnitId, status: { not: 'cancelled' }, costsCapitalized: true }, select: { totalCost: true } });
  const repairCost = r2(repairs.reduce((s, r) => s + num(r.totalCost), 0));
  await tx.soldUnit.update({
    where: { id: unit.id },
    data: { repairCost, profit: r2(num(unit.salePrice) - num(unit.purchasePrice) - repairCost) },
  });
}

async function recomputeTotal(tx: Tx, repairId: string) {
  const expenses = await tx.repairExpense.findMany({ where: { repairId } });
  const repair = await tx.repair.update({ where: { id: repairId }, data: { totalCost: r2(expenses.reduce((s, e) => s + num(e.amount), 0)) } });
  await syncUnitRepairCost(tx, repair.soldUnitId);
  await refreshRepairFinancials(tx, repairId);
}

/** Removes an expense and undoes its side effects: stock parts go back to inventory, drawer payments are put back. */
async function undoExpense(tx: Tx, repair: { id: string; tenantId: string; storeId: string | null; repairNumber: string }, expenseId: string, userId: string, reason: string) {
  const e = await tx.repairExpense.findUniqueOrThrow({ where: { id: expenseId } });
  if (e.type === 'stock_part' && e.productId && e.quantity) {
    await moveStock(tx, {
      tenantId: repair.tenantId,
      productId: e.productId,
      delta: e.quantity,
      type: 'return',
      reference: repair.repairNumber,
      notes: reason,
      storeId: repair.storeId,
      userId,
    });
  }
  if (e.paidFromDrawer && num(e.amount) > 0) {
    await moveCaisse(tx, { tenantId: repair.tenantId, storeId: repair.storeId, delta: num(e.amount), type: 'cash_in', reason: `Annulation dépense - ${repair.repairNumber}`, userId });
  }
  await tx.repairExpense.delete({ where: { id: e.id } });
}

export default async function repairRoutes(app: FastifyInstance) {
  authed(app);

  const load = async (tenantId: string, id: string) => {
    const r = await prisma.repair.findFirst({ where: { id, tenantId }, include: { expenses: true } });
    if (!r) throw notFound('Repair', id);
    return r;
  };
  const one = async (tenantId: string, id: string) => (await present([await load(tenantId, id)]))[0];

  async function assertRefs(tenantId: string, body: Partial<z.infer<typeof repairSchema>>, exceptRepairId?: string) {
    if (body.customerId && !(await prisma.customer.findFirst({ where: { id: body.customerId, tenantId } }))) throw notFound('Customer', body.customerId);
    if (body.repairerId && !(await prisma.repairer.findFirst({ where: { id: body.repairerId, tenantId } }))) throw notFound('Repairer', body.repairerId);
    if (body.soldUnitId) {
      if (!(await prisma.soldUnit.findFirst({ where: { id: body.soldUnitId, tenantId } }))) throw notFound('Sold unit', body.soldUnitId);
      const active = await prisma.repair.findFirst({
        where: { tenantId, soldUnitId: body.soldUnitId, status: { in: ACTIVE }, ...(exceptRepairId && { id: { not: exceptRepairId } }) },
      });
      if (active) throw conflict(`Cet appareil a déjà une réparation en cours (${active.repairNumber})`);
    }
  }

  /** Filters: query, status, repairerId (technician), paymentStatus, dateFrom/dateTo (intake date). */
  app.get('/repairs', async (req: Req<unknown, Record<string, string>>) => {
    const q = req.query;
    const query = qStr(q.query);
    const from = qStr(q.dateFrom ?? q.startDate);
    const to = qStr(q.dateTo ?? q.endDate);
    let where: Prisma.RepairWhereInput = {
      tenantId: req.auth.tenantId,
      ...(qStr(q.status) && { status: q.status }),
      ...(qStr(q.repairerId) && { repairerId: q.repairerId }),
      ...(qStr(q.paymentStatus) && { paymentStatus: q.paymentStatus }),
      ...(qStr(q.refundStatus) && { refundStatus: q.refundStatus }),
      ...((from || to) && { receivedAt: { ...(from && { gte: startOfDay(from) }), ...(to && { lte: endOfDay(to) }) } }),
    };
    if (query) {
      // A repair is found by its number, the device, the customer (name, phone) or the linked device's IMEI / serial.
      const [customers, units] = await Promise.all([
        prisma.customer.findMany({
          where: { tenantId: req.auth.tenantId, OR: [{ firstName: { contains: query } }, { lastName: { contains: query } }, { phone: { contains: query } }] },
          select: { id: true },
          take: 500,
        }),
        query.length >= 4
          ? prisma.soldUnit.findMany({ where: { tenantId: req.auth.tenantId, OR: [{ imei: { contains: query } }, { serialNumber: { contains: query } }] }, select: { id: true }, take: 500 })
          : Promise.resolve([]),
      ]);
      where = {
        ...where,
        OR: [
          { repairNumber: { contains: query } },
          { deviceDescription: { contains: query } },
          { customerId: { in: customers.map((c) => c.id) } },
          ...(units.length ? [{ soldUnitId: { in: units.map((u) => u.id) } }] : []),
        ],
      };
    }
    // With ?page=…, one page plus the totals the list shows; without it, every match (kept for older callers).
    if (q.page !== undefined) {
      const p = pageParams(q, 20, 100);
      const [total, activeCount, rows] = await Promise.all([
        prisma.repair.count({ where }),
        prisma.repair.count({ where: { AND: [where, { status: { in: ['pending', 'in_progress', 'completed'] } }] } }),
        prisma.repair.findMany({ where, include: { expenses: true }, orderBy: { receivedAt: 'desc' }, skip: p.skip, take: p.limit }),
      ]);
      return ok({ repairs: await present(rows), meta: { ...pageMeta(total, p), activeCount } });
    }
    const rows = await prisma.repair.findMany({ where, include: { expenses: true }, orderBy: { receivedAt: 'desc' } });
    return ok({ repairs: await present(rows) });
  });

  /** How many repairs each device has had (POS badges), without loading the repairs themselves. */
  app.get('/repairs/counts-by-unit', async (req) => {
    const groups = await prisma.repair.groupBy({ by: ['soldUnitId'], where: { tenantId: req.auth.tenantId, soldUnitId: { not: null } }, _count: true });
    return ok({ counts: Object.fromEntries(groups.map((g) => [g.soldUnitId!, g._count])) });
  });

  app.get('/repairs/by-unit/:unitId', async (req: Req<unknown, unknown, { unitId: string }>) => {
    const rows = await prisma.repair.findMany({
      where: { tenantId: req.auth.tenantId, soldUnitId: req.params.unitId },
      include: { expenses: true },
      orderBy: { receivedAt: 'desc' },
    });
    return ok({ repairs: await present(rows) });
  });

  app.get('/repairs/:id', async (req: Req<unknown, unknown, { id: string }>) => ok({ repair: await one(req.auth.tenantId, req.params.id) }));

  app.post('/repairs', async (req: Req<z.infer<typeof repairSchema>>, reply) => {
    const body = repairSchema.parse(req.body);
    const eta = readEta(body.estimatedCompletionAt, await zoneOfTenant(req.auth.tenantId));
    await assertRefs(req.auth.tenantId, body);
    const reportedFaults = await snapshotFaults(prisma, req.auth.tenantId, body.reportedFaultIds ?? []);
    const r = await prisma.repair.create({
      data: {
        tenantId: req.auth.tenantId,
        storeId: await resolveStoreId(req.auth.tenantId, req.auth.storeId),
        repairNumber: makeRef('REP'),
        customerId: body.customerId,
        deviceDescription: body.deviceDescription,
        fixedPrice: body.fixedPrice ?? 0,
        soldUnitId: body.soldUnitId || null,
        repairerId: body.repairerId || null,
        diagnosticNotes: body.diagnosticNotes ?? '',
        notes: body.notes ?? '',
        status: 'pending',
        ...(eta ?? { estimatedCompletionAt: null, estimatedHasTime: false }),
        reportedFaults,
        trackingToken: newTrackingToken(),
        createdBy: req.auth.userId,
      },
    });
    reply.status(201);
    return ok({ repair: await one(req.auth.tenantId, r.id) });
  });

  app.put('/repairs/:id', async (req: Req<Partial<z.infer<typeof repairSchema>>, unknown, { id: string }>) => {
    const existing = await load(req.auth.tenantId, req.params.id);
    const body = repairSchema.partial().parse(req.body);
    if (body.soldUnitId !== undefined && body.soldUnitId !== existing.soldUnitId) await assertRefs(req.auth.tenantId, { soldUnitId: body.soldUnitId }, existing.id);
    await assertRefs(req.auth.tenantId, { customerId: body.customerId, repairerId: body.repairerId });
    const eta = readEta(body.estimatedCompletionAt, await zoneOfTenant(req.auth.tenantId));
    await transactionWithRetry(async (tx) => {
      const cur = await lockRepair(tx, existing.id);
      // A delivered or cancelled repair keeps its customer and device: its history (tickets, refunds) points at them.
      const closed = cur.status === 'cancelled' || cur.status === 'delivered';
      if (closed && ((body.customerId !== undefined && body.customerId !== cur.customerId) || (body.soldUnitId !== undefined && (body.soldUnitId || null) !== cur.soldUnitId))) {
        throw badRequest('Réparation clôturée');
      }
      if ('fixedPrice' in body && r2(body.fixedPrice ?? 0) !== r2(num(cur.fixedPrice))) {
        // The price of income already counted (done and paid) or of a cancelled repair no longer changes: the books of
        // that day would change behind the owner's back. Money given back is a refund.
        if (cur.status === 'cancelled') throw badRequest('Réparation annulée');
        if (cur.realizedAt) throw badRequest('Cette réparation est terminée et payée : son prix ne change plus. Faites un remboursement si nécessaire');
        if ((body.fixedPrice ?? 0) < num(cur.amountPaid)) throw badRequest('Le prix ne peut pas être inférieur au montant déjà encaissé');
      }
      await tx.repair.update({
        where: { id: existing.id },
        data: {
          ...(body.customerId !== undefined && { customerId: body.customerId }),
          ...(body.deviceDescription !== undefined && { deviceDescription: body.deviceDescription }),
          ...('fixedPrice' in body && { fixedPrice: body.fixedPrice ?? 0 }),
          ...(body.soldUnitId !== undefined && { soldUnitId: body.soldUnitId || null }),
          ...(body.repairerId !== undefined && { repairerId: body.repairerId || null }),
          ...(body.diagnosticNotes !== undefined && { diagnosticNotes: body.diagnosticNotes ?? '' }),
          ...(body.notes !== undefined && { notes: body.notes ?? '' }),
          ...eta,
          ...(body.reportedFaultIds !== undefined && {
            reportedFaults: await snapshotFaults(tx, req.auth.tenantId, body.reportedFaultIds ?? [], reportedFaultsOf(cur.reportedFaults)),
          }),
        },
      });
      if (body.soldUnitId !== undefined && body.soldUnitId !== existing.soldUnitId) {
        await syncUnitRepairCost(tx, existing.soldUnitId);
        await syncUnitRepairCost(tx, body.soldUnitId);
      }
      await refreshRepairFinancials(tx, existing.id);
    });
    return ok({ repair: await one(req.auth.tenantId, existing.id) });
  });

  /**
   * pending → in_progress → completed → delivered; cancel from pending / in_progress. Completing needs a price.
   * Cancelling is refused once money was taken, and puts unused stock parts back on the shelf.
   */
  app.patch('/repairs/:id/status', async (req: Req<{ status: string }, unknown, { id: string }>) => {
    const existing = await load(req.auth.tenantId, req.params.id);
    const { status } = z.object({ status: z.enum(STATUSES) }).parse(req.body);
    if (status === 'cancelled') assertMayCancel(req);
    // Checked on the repair as the previous click or the payment of another screen left it: a double click never
    // cancels twice (parts put back twice), and a payment never slips into a repair being cancelled.
    await transactionWithRetry(async (tx) => {
      const cur = await lockRepair(tx, existing.id);
      const from = cur.status as Status;
      if (from === status) return; // the same click, sent again
      if (!NEXT[from]?.includes(status)) throw badRequest(`Transition de statut invalide (${from} → ${status})`);
      // A reopened repair redone free of charge (the same problem again) is completed at 0.
      if (status === 'completed' && num(cur.fixedPrice) <= 0 && !cur.reopenedFromId) throw badRequest('Définissez le prix de la réparation avant de la terminer');
      if (status === 'cancelled' && num(cur.amountPaid) > 0) throw badRequest('Remboursez le client avant d’annuler une réparation déjà payée');
      if (status === 'cancelled') {
        for (const e of cur.expenses.filter((x) => x.type === 'stock_part')) {
          await undoExpense(tx, existing, e.id, req.auth.userId, 'Pièce remise en stock (réparation annulée)');
        }
      }
      await tx.repair.update({
        where: { id: existing.id },
        data: {
          status,
          ...(status === 'completed' && { completedAt: new Date() }),
          ...(status === 'delivered' && { deliveredAt: new Date() }),
        },
      });
      await recomputeTotal(tx, existing.id);
    });
    return ok({ repair: await one(req.auth.tenantId, existing.id) });
  });

  /** Customer payment (deposit or balance). Cash goes into the drawer. */
  app.post('/repairs/:id/payments', async (req: Req<z.infer<typeof paymentSchema>, unknown, { id: string }>, reply) => {
    const existing = await load(req.auth.tenantId, req.params.id);
    if (existing.status === 'cancelled') throw badRequest('Réparation annulée');
    const body = paymentSchema.parse(req.body);
    if (body.method !== 'cash' && !body.reference?.trim()) throw badRequest('Référence requise pour ce mode de paiement');
    // The repair is locked first, then read again: what is due and the payments already made are the ones the previous
    // click left, so a double click or two screens never record the same payment twice (CP-20).
    let duplicate = false;
    await transactionWithRetry(async (tx) => {
      await tx.$queryRaw`SELECT id FROM \`Repair\` WHERE id = ${existing.id} FOR UPDATE`;
      if (body.method === 'cash') await lockDrawer(tx, existing.storeId);
      const cur = await tx.repair.findUniqueOrThrow({ where: { id: existing.id } });
      const payments = parseJson<RepairPayment[]>(cur.payments, []);
      // Already recorded: the same form sent twice changes nothing and does not open the drawer again.
      if (body.requestId && payments.some((p) => p.id === body.requestId)) {
        duplicate = true;
        return;
      }
      if (cur.status === 'cancelled') throw badRequest('Réparation annulée');
      const price = num(cur.fixedPrice);
      if (price <= 0) throw badRequest('Définissez le prix de la réparation avant d’encaisser');
      const due = r2(price - num(cur.amountPaid));
      if (due <= 0) throw badRequest('Réparation déjà payée');
      const amount = r2(Math.min(body.amount, due));
      payments.push({ id: body.requestId ?? randomUUID(), amount, method: body.method, reference: body.reference ?? null, paidAt: new Date().toISOString(), userId: req.auth.userId });
      await tx.repair.update({ where: { id: cur.id }, data: { amountPaid: r2(num(cur.amountPaid) + amount), payments: JSON.stringify(payments) } });
      if (body.method === 'cash') {
        await moveCaisse(tx, { tenantId: cur.tenantId, storeId: cur.storeId, delta: amount, type: 'sale', reason: `Paiement réparation - ${cur.repairNumber}`, userId: req.auth.userId });
      }
      await refreshRepairFinancials(tx, cur.id);
    });
    if (body.method === 'cash' && !duplicate) reply.header('x-cash-drawer', 'open');
    return ok({ repair: await one(req.auth.tenantId, existing.id) });
  });

  /**
   * Refund of a completed and paid repair, in full or in part, never more than what was paid and not given back yet.
   * The repair, its payments and the day it became income stay as they were: the refund is a record of its own,
   * counted against repair revenue on its date (today unless an earlier day since the payment is given), and its cash
   * leaves today's drawer. A seller gives back at most the drawer limit in cash; the same form sent twice (requestId)
   * records one refund. Needs the refunds permission, like returns at the till.
   */
  app.post('/repairs/:id/refunds', async (req: Req<z.infer<typeof refundSchema>, unknown, { id: string }>, reply) => {
    const existing = await load(req.auth.tenantId, req.params.id);
    const body = refundSchema.parse(req.body);
    const answer = async (status: number, refundId: string) => {
      reply.status(status);
      return ok({ repair: await one(req.auth.tenantId, existing.id), refund: serialize(await prisma.repairRefund.findUniqueOrThrow({ where: { id: refundId } })) });
    };
    if (body.requestId) {
      const done = await prisma.repairRefund.findUnique({ where: { id: body.requestId } });
      if (done) {
        if (done.repairId !== existing.id || done.tenantId !== req.auth.tenantId) throw conflict('Ce remboursement a déjà été enregistré');
        return answer(200, done.id);
      }
    }
    if (!existing.realizedAt || !['completed', 'delivered'].includes(existing.status) || num(existing.amountPaid) <= 0) {
      throw new HttpError(400, 'Seule une réparation terminée et payée peut être remboursée', 'REPAIR_NOT_REFUNDABLE');
    }
    const today = localDay(new Date());
    const day = body.date ?? today;
    if (day > today) throw badRequest('La date du remboursement ne peut pas être dans le futur');
    if (day < localDay(existing.realizedAt)) throw badRequest('La date du remboursement ne peut pas précéder le paiement de la réparation');
    const refundedAt = day === today ? new Date() : endOfDay(day);
    const amount = r2(body.amount);
    if (body.method === 'cash') assertCashOut(req, amount);
    const refundId = body.requestId ?? randomUUID();
    let duplicate = false;
    await transactionWithRetry(async (tx) => {
      // First statement of the transaction: refunds of one repair go one at a time, each seeing the ones before.
      await tx.$queryRaw`SELECT id FROM \`Repair\` WHERE id = ${existing.id} FOR UPDATE`;
      if (body.requestId && (await tx.repairRefund.findUnique({ where: { id: refundId } }))) {
        duplicate = true;
        return;
      }
      const cur = await tx.repair.findUniqueOrThrow({ where: { id: existing.id } });
      const left = r2(num(cur.amountPaid) - num(cur.amountRefunded));
      if (amount > left + 0.001) {
        throw new HttpError(
          400,
          left > 0 ? `Le remboursement ne peut pas dépasser ${left.toFixed(2)} DH (montant payé non encore remboursé)` : 'Cette réparation est déjà entièrement remboursée',
          'REFUND_TOO_HIGH',
        );
      }
      const refunded = r2(num(cur.amountRefunded) + amount);
      const refundNumber = makeRef('RRF');
      await tx.repairRefund.create({
        data: {
          id: refundId,
          tenantId: cur.tenantId,
          storeId: cur.storeId,
          repairId: cur.id,
          refundNumber,
          amount,
          method: body.method,
          reference: body.reference || null,
          reason: body.reason,
          refundedAt,
          createdBy: req.auth.userId,
        },
      });
      await tx.repair.update({ where: { id: cur.id }, data: { amountRefunded: refunded, refundStatus: refunded >= num(cur.amountPaid) - 0.001 ? 'refunded' : 'partially_refunded' } });
      if (body.method === 'cash') {
        await moveCaisse(tx, {
          tenantId: cur.tenantId,
          storeId: cur.storeId,
          delta: -amount,
          type: 'return_refund',
          reason: `Remboursement réparation - ${cur.repairNumber} (${refundNumber}) : ${body.reason}`,
          transactionNumber: refundNumber,
          userId: req.auth.userId,
        });
      }
    });
    if (duplicate) return answer(200, refundId);
    if (body.method === 'cash') reply.header('x-cash-drawer', 'open');
    return answer(201, refundId);
  });

  /**
   * The customer is back with the same problem: a new repair for the same customer and device, linked to the first
   * one (reopenedFromId). The first repair, its payments, refunds and income stay as they were. The new one is free by
   * default (redone under warranty, completed at 0) or has its own price.
   */
  app.post('/repairs/:id/reopen', async (req: Req<z.infer<typeof reopenSchema>, unknown, { id: string }>, reply) => {
    const existing = await load(req.auth.tenantId, req.params.id);
    if (!['completed', 'delivered'].includes(existing.status)) throw new HttpError(400, 'Seule une réparation terminée ou livrée peut être rouverte', 'REPAIR_NOT_DONE');
    const body = reopenSchema.parse(req.body ?? {});
    // One reopening at a time for a repair: two clicks never open two new repairs.
    const r = await transactionWithRetry(async (tx) => {
      await lockRepair(tx, existing.id);
      const open = await tx.repair.findFirst({
        where: {
          tenantId: req.auth.tenantId,
          status: { in: ['pending', 'in_progress'] },
          OR: [{ reopenedFromId: existing.id }, ...(existing.soldUnitId ? [{ soldUnitId: existing.soldUnitId, id: { not: existing.id } }] : [])],
        },
      });
      if (open) throw conflict(`Une réparation est déjà en cours pour cet appareil (${open.repairNumber})`);
      return tx.repair.create({
        data: {
          tenantId: req.auth.tenantId,
          storeId: existing.storeId ?? (await resolveStoreId(req.auth.tenantId, req.auth.storeId)),
          repairNumber: makeRef('REP'),
          customerId: existing.customerId,
          deviceDescription: existing.deviceDescription,
          fixedPrice: body.fixedPrice ?? 0,
          soldUnitId: existing.soldUnitId,
          repairerId: existing.repairerId,
          diagnosticNotes: existing.diagnosticNotes ?? '',
          notes: body.notes ?? '',
          status: 'pending',
          reopenedFromId: existing.id,
          // The same problem again: the faults the customer reported come along.
          reportedFaults: existing.reportedFaults,
          trackingToken: newTrackingToken(),
          createdBy: req.auth.userId,
        },
      });
    });
    reply.status(201);
    return ok({ repair: await one(req.auth.tenantId, r.id) });
  });

  app.delete('/repairs/:id', async (req: Req<unknown, unknown, { id: string }>) => {
    const existing = await load(req.auth.tenantId, req.params.id);
    await transactionWithRetry(async (tx) => {
      // Checked on the locked repair: a payment or a cost recorded meanwhile is seen, and parts go back once.
      const cur = await lockRepair(tx, existing.id);
      // Money taken or given back stays in the books: a paid repair is refunded, never deleted. A cost paid from the
      // drawer is money that left it: such a repair is cancelled instead (its history stays).
      if (num(cur.amountPaid) > 0) throw new HttpError(400, 'Impossible de supprimer une réparation déjà payée : remboursez-la si nécessaire', 'REPAIR_PAID');
      if (cur.expenses.some((e) => e.paidFromDrawer && num(e.amount) > 0)) {
        throw new HttpError(400, 'Cette réparation a des dépenses payées par la caisse : annulez-la au lieu de la supprimer', 'REPAIR_HAS_CASH');
      }
      if (await tx.repair.findFirst({ where: { reopenedFromId: cur.id }, select: { id: true } })) {
        throw new HttpError(400, 'Cette réparation a été rouverte : elle reste dans l’historique', 'REPAIR_REOPENED');
      }
      for (const e of cur.expenses) await undoExpense(tx, existing, e.id, req.auth.userId, 'Pièce remise en stock (réparation supprimée)');
      await tx.repair.delete({ where: { id: existing.id } });
      await syncUnitRepairCost(tx, existing.soldUnitId);
    });
    return ok({ deleted: true });
  });

  /**
   * Costs: `part` (bought for this job), `stock_part` (taken from inventory: stock decreases, cost = product cost
   * price × quantity), `labor` (technician / external service, optionally linked to a repairer), `other`.
   * `paidFromDrawer` takes the amount out of the cash drawer.
   */
  app.post('/repairs/:id/expenses', async (req: Req<z.infer<typeof expenseSchema>, unknown, { id: string }>, reply) => {
    const existing = await load(req.auth.tenantId, req.params.id);
    if (existing.status === 'cancelled' || existing.status === 'delivered') throw badRequest('Réparation clôturée');
    const body = expenseSchema.parse(req.body);
    // Cash taken from the drawer for a repair follows the drawer rules (200 DH for a seller, more for a manager).
    if (body.type !== 'stock_part' && body.paidFromDrawer && body.amount) assertCashOut(req, body.amount);
    await transactionWithRetry(async (tx) => {
      // One cost at a time per repair; the same form sent twice takes the part out of stock (or the cash out of the
      // drawer) once.
      const cur = await lockRepair(tx, existing.id);
      if (body.requestId) {
        const done = await tx.repairExpense.findUnique({ where: { id: body.requestId } });
        if (done) {
          if (done.repairId !== cur.id) throw conflict('Cette dépense a déjà été enregistrée');
          return;
        }
      }
      if (cur.status === 'cancelled' || cur.status === 'delivered') throw badRequest('Réparation clôturée');
      let data: Prisma.RepairExpenseUncheckedCreateInput;
      if (body.type === 'stock_part') {
        if (!body.productId || !body.quantity) throw badRequest('Choisissez la pièce et la quantité');
        const product = await tx.product.findFirst({ where: { id: body.productId, tenantId: req.auth.tenantId } });
        if (!product) throw notFound('Product', body.productId);
        await moveStock(tx, {
          tenantId: req.auth.tenantId,
          productId: product.id,
          delta: -body.quantity,
          type: 'repair',
          reference: existing.repairNumber,
          notes: 'Pièce utilisée en réparation',
          storeId: existing.storeId,
          userId: req.auth.userId,
        });
        const unitCost = num(product.costPrice);
        data = {
          ...(body.requestId && { id: body.requestId }),
          repairId: existing.id,
          tenantId: req.auth.tenantId,
          type: 'stock_part',
          description: body.description?.trim() || product.name,
          productId: product.id,
          quantity: body.quantity,
          unitCost,
          amount: r2(unitCost * body.quantity),
        };
      } else {
        if (!body.description?.trim()) throw badRequest('La description est obligatoire');
        if (body.amount === undefined) throw badRequest('Le montant est obligatoire');
        if (body.repairerId && !(await tx.repairer.findFirst({ where: { id: body.repairerId, tenantId: req.auth.tenantId } }))) throw notFound('Repairer', body.repairerId);
        data = {
          ...(body.requestId && { id: body.requestId }),
          repairId: existing.id,
          tenantId: req.auth.tenantId,
          type: body.type,
          description: body.description.trim(),
          amount: body.amount,
          repairerId: body.type === 'labor' ? body.repairerId || existing.repairerId || null : null,
          paidFromDrawer: !!body.paidFromDrawer,
        };
        if (body.paidFromDrawer && body.amount > 0) {
          await moveCaisse(tx, {
            tenantId: req.auth.tenantId,
            storeId: existing.storeId,
            delta: -body.amount,
            type: 'cash_out',
            reason: `${body.type === 'labor' ? 'Main d’œuvre' : 'Achat pièce'} - ${existing.repairNumber}`,
            userId: req.auth.userId,
          });
        }
      }
      await tx.repairExpense.create({ data });
      await recomputeTotal(tx, existing.id);
    });
    reply.status(201);
    return ok({ repair: await one(req.auth.tenantId, existing.id) });
  });

  app.delete('/repairs/:id/expenses/:expenseId', async (req: Req<unknown, unknown, { id: string; expenseId: string }>) => {
    const existing = await load(req.auth.tenantId, req.params.id);
    if (existing.status === 'cancelled' || existing.status === 'delivered') throw badRequest('Réparation clôturée');
    const expense = existing.expenses.find((e) => e.id === req.params.expenseId);
    if (!expense) throw notFound('Repair expense', req.params.expenseId);
    await transactionWithRetry(async (tx) => {
      // Removed once: a second click finds it gone and changes nothing (the part goes back to stock once).
      const cur = await lockRepair(tx, existing.id);
      if (!cur.expenses.some((e) => e.id === expense.id)) return;
      if (cur.status === 'cancelled' || cur.status === 'delivered') throw badRequest('Réparation clôturée');
      await undoExpense(tx, existing, expense.id, req.auth.userId, 'Pièce retirée de la réparation');
      await recomputeTotal(tx, existing.id);
    });
    return ok({ repair: await one(req.auth.tenantId, existing.id) });
  });

  // ── Repairers (external technicians) ──
  app.get('/repairers', async (req: Req<unknown, Record<string, string>>) => {
    const query = qStr(req.query.query);
    const repairers = await prisma.repairer.findMany({
      where: { tenantId: req.auth.tenantId, isActive: true, ...(query && { OR: [{ name: { contains: query } }, { phone: { contains: query } }] }) },
      orderBy: { name: 'asc' },
    });
    return ok({ repairers: serialize(repairers) });
  });

  app.post('/repairers', async (req: Req<{ name: string; phone?: string }>, reply) => {
    const body = z.object({ name: z.string().trim().min(1, 'Le nom est obligatoire'), phone: z.string().trim().optional().nullable() }).parse(req.body);
    const repairer = await prisma.repairer.create({ data: { tenantId: req.auth.tenantId, name: body.name, phone: body.phone || null } });
    reply.status(201);
    return ok({ repairer: serialize(repairer) });
  });
}
