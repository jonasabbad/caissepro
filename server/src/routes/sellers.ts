import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { prisma } from '../lib/prisma.js';
import { badRequest, conflict, forbidden, notFound } from '../lib/errors.js';
import { num, parseJson, r2 } from '../lib/serialize.js';
import { authed, ok, type Req } from '../lib/route.js';
import { newPassword } from '../lib/passwordPolicy.js';
import { hashPassword, revokeUserTokens, type AuthContext, type Role } from '../lib/auth.js';
import { endOfDay, pageMeta, pageParams, qStr, startOfDay } from '../lib/pagination.js';
import { ACTIONS, MODULE_ACTIONS, MODULES, SELLER_PRESET, cleanPermissions, effectivePermissions, isOwner, roleCeiling } from '../lib/permissions.js';
import { tenantLimits, tenantUsage } from './subscriptions.js';

/**
 * Sellers: the people who work in the shop. A seller is the seller record sales are credited to (Employee), usually
 * with their own login (User: own email, own password, role, permissions). Built on those two existing tables, so the
 * till, the reports and the owner account keep working as before.
 *
 * Who may do what:
 *  - viewing, adding and editing sellers needs the "sellers" permission (managers have it);
 *  - anything about a login — creating it, its email, password, role, status, permissions, deleting it — is the
 *    owner's (admin) alone; nobody changes their own permissions, role or status, and the owner account cannot be
 *    restricted, deactivated or deleted from here.
 */

const ROLE = z.enum(['cashier', 'manager']);
const password = newPassword;
const email = z.string().trim().toLowerCase().email('Email invalide');
const profile = {
  firstName: z.string().trim().min(1, 'Le prénom est obligatoire').max(80),
  lastName: z.string().trim().max(80).optional().default(''),
  phone: z
    .string()
    .trim()
    .max(30)
    .regex(/^[+0-9 ().-]*$/, 'Numéro de téléphone invalide')
    .optional()
    .nullable(),
  storeId: z.string().optional().nullable(),
  commissionRate: z.coerce.number().min(0).max(100).optional().nullable(),
};
const accountSchema = z.object({ email, password, role: ROLE.default('cashier'), permissions: z.record(z.string(), z.any()).refine((r) => Object.keys(r).length <= 100, 'Trop de permissions').optional().nullable() });
const createSchema = z.object({ ...profile, account: accountSchema.optional().nullable() });
const updateSchema = z.object({ ...profile, firstName: profile.firstName.optional(), lastName: z.string().trim().max(80).optional(), role: ROLE.optional() });

const ownerOnly = (auth: AuthContext) => {
  if (!isOwner(auth.roles)) throw forbidden('Seul le propriétaire du compte peut gérer les accès des vendeurs');
};

type Row = Awaited<ReturnType<typeof listRows>>[number];

/** Every seller record (with its login if any) and every team login without a seller record (the owner, say). */
async function listRows(tenantId: string, currentUserId: string) {
  const [employees, users, stores] = await Promise.all([
    prisma.employee.findMany({ where: { tenantId }, orderBy: [{ isActive: 'desc' }, { firstName: 'asc' }] }),
    prisma.user.findMany({ where: { tenantId } }),
    prisma.store.findMany({ where: { tenantId }, select: { id: true, name: true } }),
  ]);
  const usersById = new Map(users.map((u) => [u.id, u]));
  const storeName = (id: string | null) => (id ? (stores.find((s) => s.id === id)?.name ?? null) : null);
  const account = (u: (typeof users)[number] | undefined) => {
    if (!u) return null;
    const roles = parseJson<Role[]>(u.roles, []);
    return {
      id: u.id,
      email: u.email,
      roles,
      role: isOwner(roles) ? 'admin' : roles.includes('manager') ? 'manager' : 'cashier',
      isActive: u.isActive,
      lastLoginAt: u.lastLoginAt?.toISOString() ?? null,
      customPermissions: !!u.permissions && !isOwner(roles),
      permissions: effectivePermissions({ roles, permissions: u.permissions }),
    };
  };
  const linked = new Set(employees.map((e) => e.userId).filter(Boolean));
  const rows = [
    ...employees.map((e) => {
      const u = e.userId ? usersById.get(e.userId) : undefined;
      const acc = account(u);
      return {
        id: e.id,
        employeeId: e.id as string | null,
        userId: acc?.id ?? null,
        firstName: e.firstName,
        lastName: e.lastName,
        phone: e.phone ?? u?.phone ?? null,
        storeId: e.storeId,
        storeName: storeName(e.storeId),
        commissionRate: e.commissionRate === null ? null : num(e.commissionRate),
        // A seller with a login is active when both are; deactivating does both.
        isActive: e.isActive && (acc ? acc.isActive : true),
        account: acc,
        isOwner: acc?.role === 'admin',
        isSelf: acc?.id === currentUserId,
        createdAt: e.createdAt.toISOString(),
      };
    }),
    ...users
      .filter((u) => !linked.has(u.id))
      .map((u) => {
        const acc = account(u)!;
        return {
          id: u.id,
          employeeId: null as string | null,
          userId: u.id,
          firstName: u.firstName,
          lastName: u.lastName,
          phone: u.phone,
          storeId: u.currentStoreId,
          storeName: storeName(u.currentStoreId),
          commissionRate: null as number | null,
          isActive: u.isActive,
          account: acc,
          isOwner: acc.role === 'admin',
          isSelf: u.id === currentUserId,
          createdAt: u.createdAt.toISOString(),
        };
      }),
  ];
  return rows;
}

async function findRow(tenantId: string, currentUserId: string, id: string) {
  const row = (await listRows(tenantId, currentUserId)).find((r) => r.id === id || r.employeeId === id || r.userId === id);
  if (!row) throw notFound('Seller', id);
  return row;
}

async function assertStore(tenantId: string, storeId?: string | null) {
  if (storeId && !(await prisma.store.findFirst({ where: { id: storeId, tenantId } }))) throw badRequest('Magasin introuvable');
}
async function assertEmailFree(address: string, exceptUserId?: string) {
  const other = await prisma.user.findUnique({ where: { email: address }, select: { id: true } });
  if (other && other.id !== exceptUserId) throw conflict('Un utilisateur avec cet email existe déjà');
}
async function assertSeat(tenantId: string) {
  const [usage, limits] = await Promise.all([tenantUsage(tenantId), tenantLimits(tenantId)]);
  if (limits.maxUsers != null && usage.users >= limits.maxUsers) throw forbidden(`Limite d'utilisateurs atteinte pour votre plan (${limits.maxUsers})`, 'PLAN_LIMIT');
}
/** The account being managed: never the owner's own, never the owner account. */
function assertManageable(row: Row, auth: AuthContext) {
  if (!row.account) throw badRequest('Ce vendeur n’a pas de compte de connexion');
  if (row.isSelf) throw forbidden('Vous ne pouvez pas modifier vos propres accès');
  if (row.isOwner) throw forbidden('Le compte propriétaire ne peut pas être modifié ici');
  void auth;
}

/** Sales credited to the seller, refunds and every transaction they recorded, over a period. */
async function activity(tenantId: string, row: Row, from: Date, to: Date) {
  const mine = [...(row.employeeId ? [{ employeeId: row.employeeId }] : []), ...(row.userId ? [{ cashierId: row.userId }] : [])];
  if (!mine.length) return { sales: { count: 0, total: 0, profit: 0 }, refunds: { count: 0, total: 0 }, cancelled: 0, transactions: 0, recent: [] };
  const inPeriod = { tenantId, createdAt: { gte: from, lte: to } };
  const credited = row.employeeId ? [{ employeeId: row.employeeId }, ...(row.userId ? [{ cashierId: row.userId, employeeId: null }] : [])] : [{ cashierId: row.userId! }];
  const [sales, refunds, cancelled, transactions, recent] = await Promise.all([
    prisma.transaction.aggregate({
      where: { ...inPeriod, type: { in: ['sale', 'credit', 'exchange'] }, status: { not: 'cancelled' }, OR: credited },
      _count: true,
      _sum: { totalAmount: true, totalProfit: true },
    }),
    prisma.transaction.aggregate({ where: { ...inPeriod, type: 'return', status: { not: 'cancelled' }, OR: mine }, _count: true, _sum: { totalAmount: true } }),
    prisma.transaction.count({ where: { ...inPeriod, status: 'cancelled', OR: credited } }),
    prisma.transaction.count({ where: { ...inPeriod, OR: mine } }),
    prisma.transaction.findMany({
      where: { ...inPeriod, OR: mine },
      orderBy: { createdAt: 'desc' },
      take: 50,
      select: { id: true, transactionNumber: true, type: true, status: true, totalAmount: true, createdAt: true, employeeId: true, cashierId: true },
    }),
  ]);
  return {
    sales: { count: sales._count, total: r2(num(sales._sum.totalAmount)), profit: r2(num(sales._sum.totalProfit)) },
    refunds: { count: refunds._count, total: r2(num(refunds._sum.totalAmount)) },
    cancelled,
    transactions,
    recent: recent.map((t) => ({
      id: t.id,
      number: t.transactionNumber,
      type: t.type,
      status: t.status,
      amount: r2(num(t.totalAmount)),
      date: t.createdAt.toISOString(),
      // Recorded by this seller's login, or credited to them by someone else (a manager at the till).
      recordedBySeller: !!row.userId && t.cashierId === row.userId,
    })),
  };
}

export default async function sellerRoutes(app: FastifyInstance) {
  authed(app);

  /** The permission model, for the form: modules, their actions, what each role allows, and a starting preset. */
  app.get('/sellers/permission-model', async () =>
    ok({ modules: MODULES, actions: ACTIONS, moduleActions: MODULE_ACTIONS, ceilings: { cashier: roleCeiling(['cashier']), manager: roleCeiling(['manager']) }, preset: SELLER_PRESET }),
  );

  app.get('/sellers', async (req: Req<unknown, Record<string, string>>) => {
    const query = qStr(req.query.query)?.toLowerCase();
    const status = qStr(req.query.status);
    const role = qStr(req.query.role);
    const page = pageParams(req.query, 50);
    const all = await listRows(req.auth.tenantId, req.auth.userId);
    const rows = all.filter(
      (r) =>
        (!query || `${r.firstName} ${r.lastName} ${r.account?.email ?? ''} ${r.phone ?? ''}`.toLowerCase().includes(query)) &&
        (!status || (status === 'active' ? r.isActive : !r.isActive)) &&
        (!role || (role === 'none' ? !r.account : r.account?.role === role)),
    );
    const [usage, limits] = await Promise.all([tenantUsage(req.auth.tenantId), tenantLimits(req.auth.tenantId)]);
    return ok({
      sellers: rows.slice(page.skip, page.skip + page.limit),
      meta: pageMeta(rows.length, page),
      counts: { total: all.length, active: all.filter((r) => r.isActive).length, withAccount: all.filter((r) => r.account).length },
      seats: { used: usage.users, max: limits.maxUsers ?? null },
      canManageAccounts: isOwner(req.auth.roles),
    });
  });

  app.get('/sellers/:id', async (req: Req<unknown, Record<string, string>, { id: string }>) => {
    const row = await findRow(req.auth.tenantId, req.auth.userId, req.params.id);
    const now = new Date();
    const from = startOfDay(qStr(req.query.dateFrom) ?? `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-01`);
    const to = endOfDay(qStr(req.query.dateTo) ?? now);
    if (from > to) throw badRequest('Période invalide');
    return ok({ seller: row, activity: await activity(req.auth.tenantId, row, from, to), canManageAccounts: isOwner(req.auth.roles) });
  });

  /** A new seller; with a login when `account` is given (owner only). */
  app.post('/sellers', async (req: Req, reply) => {
    const body = createSchema.parse(req.body);
    const tenantId = req.auth.tenantId;
    await assertStore(tenantId, body.storeId);
    if (body.account) {
      ownerOnly(req.auth);
      await assertEmailFree(body.account.email);
      await assertSeat(tenantId);
    }
    const created = await prisma.$transaction(async (tx) => {
      const user = body.account
        ? await tx.user.create({
            data: {
              tenantId,
              email: body.account.email,
              passwordHash: await hashPassword(body.account.password),
              firstName: body.firstName,
              lastName: body.lastName,
              phone: body.phone || null,
              roles: JSON.stringify([body.account.role]),
              currentStoreId: body.storeId || (await tx.store.findFirst({ where: { tenantId }, orderBy: { createdAt: 'asc' } }))?.id || null,
              permissions: JSON.stringify(cleanPermissions(body.account.permissions ?? SELLER_PRESET)),
            },
          })
        : null;
      return tx.employee.create({
        data: { tenantId, firstName: body.firstName, lastName: body.lastName, phone: body.phone || null, storeId: body.storeId || null, commissionRate: body.commissionRate ?? null, userId: user?.id ?? null },
      });
    });
    reply.status(201);
    return ok({ seller: await findRow(tenantId, req.auth.userId, created.id) });
  });

  /** Name, phone, store, commission (and the role of the login, owner only). */
  app.put('/sellers/:id', async (req: Req<unknown, unknown, { id: string }>) => {
    const tenantId = req.auth.tenantId;
    const row = await findRow(tenantId, req.auth.userId, req.params.id);
    const body = updateSchema.parse(req.body ?? {});
    await assertStore(tenantId, body.storeId);
    if (body.role) {
      ownerOnly(req.auth);
      assertManageable(row, req.auth);
    }
    if (row.isOwner && !row.isSelf) ownerOnly(req.auth);
    await prisma.$transaction(async (tx) => {
      const names = { ...(body.firstName && { firstName: body.firstName }), ...(body.lastName !== undefined && { lastName: body.lastName }), ...(body.phone !== undefined && { phone: body.phone || null }) };
      if (row.employeeId) {
        await tx.employee.update({
          where: { id: row.employeeId },
          data: { ...names, ...(body.storeId !== undefined && { storeId: body.storeId || null }), ...(body.commissionRate !== undefined && { commissionRate: body.commissionRate }) },
        });
      }
      if (row.userId) {
        await tx.user.update({
          where: { id: row.userId },
          data: { ...names, ...(body.storeId && { currentStoreId: body.storeId }), ...(body.role && { roles: JSON.stringify([body.role]) }) },
        });
      }
    });
    if (body.role && row.userId) await revokeUserTokens(row.userId); // new role: sign in again
    return ok({ seller: await findRow(tenantId, req.auth.userId, row.id) });
  });

  /** Gives a seller without a login their own account. */
  app.post('/sellers/:id/account', async (req: Req<unknown, unknown, { id: string }>, reply) => {
    ownerOnly(req.auth);
    const tenantId = req.auth.tenantId;
    const row = await findRow(tenantId, req.auth.userId, req.params.id);
    if (row.account || !row.employeeId) throw badRequest('Ce vendeur a déjà un compte');
    const body = accountSchema.parse(req.body);
    await assertEmailFree(body.email);
    await assertSeat(tenantId);
    await prisma.$transaction(async (tx) => {
      const user = await tx.user.create({
        data: {
          tenantId,
          email: body.email,
          passwordHash: await hashPassword(body.password),
          firstName: row.firstName,
          lastName: row.lastName,
          phone: row.phone,
          roles: JSON.stringify([body.role]),
          currentStoreId: row.storeId || (await tx.store.findFirst({ where: { tenantId }, orderBy: { createdAt: 'asc' } }))?.id || null,
          permissions: JSON.stringify(cleanPermissions(body.permissions ?? SELLER_PRESET)),
        },
      });
      await tx.employee.update({ where: { id: row.employeeId! }, data: { userId: user.id } });
    });
    reply.status(201);
    return ok({ seller: await findRow(tenantId, req.auth.userId, row.id) });
  });

  app.put('/sellers/:id/email', async (req: Req<{ email: string }, unknown, { id: string }>) => {
    ownerOnly(req.auth);
    const row = await findRow(req.auth.tenantId, req.auth.userId, req.params.id);
    assertManageable(row, req.auth);
    const address = email.parse(req.body?.email);
    await assertEmailFree(address, row.userId!);
    await prisma.user.update({ where: { id: row.userId! }, data: { email: address } });
    return ok({ seller: await findRow(req.auth.tenantId, req.auth.userId, row.id) });
  });

  /** A new password set by the owner; every open session of the seller is closed. */
  app.put('/sellers/:id/password', async (req: Req<{ password: string }, unknown, { id: string }>) => {
    ownerOnly(req.auth);
    const row = await findRow(req.auth.tenantId, req.auth.userId, req.params.id);
    assertManageable(row, req.auth);
    const pw = password.parse(req.body?.password);
    await prisma.user.update({ where: { id: row.userId! }, data: { passwordHash: await hashPassword(pw) } });
    await revokeUserTokens(row.userId!);
    return ok({ seller: await findRow(req.auth.tenantId, req.auth.userId, row.id) });
  });

  /** Active / inactive. A deactivated login can no longer sign in, and its sessions end at once. */
  app.put('/sellers/:id/status', async (req: Req<{ isActive: boolean }, unknown, { id: string }>) => {
    const tenantId = req.auth.tenantId;
    const row = await findRow(tenantId, req.auth.userId, req.params.id);
    const isActive = z.boolean().parse(req.body?.isActive);
    if (row.account) {
      ownerOnly(req.auth);
      assertManageable(row, req.auth);
      if (isActive && !row.account.isActive) await assertSeat(tenantId);
    }
    await prisma.$transaction(async (tx) => {
      if (row.employeeId) await tx.employee.update({ where: { id: row.employeeId }, data: { isActive } });
      if (row.userId) await tx.user.update({ where: { id: row.userId }, data: { isActive } });
    });
    if (!isActive && row.userId) await revokeUserTokens(row.userId);
    return ok({ seller: await findRow(tenantId, req.auth.userId, row.id) });
  });

  /** What the seller's login may do, module by module (null = everything the role allows). */
  app.put('/sellers/:id/permissions', async (req: Req<{ permissions: unknown }, unknown, { id: string }>) => {
    ownerOnly(req.auth);
    const row = await findRow(req.auth.tenantId, req.auth.userId, req.params.id);
    assertManageable(row, req.auth);
    const value = req.body?.permissions === null ? null : JSON.stringify(cleanPermissions(req.body?.permissions));
    await prisma.user.update({ where: { id: row.userId! }, data: { permissions: value } });
    return ok({ seller: await findRow(req.auth.tenantId, req.auth.userId, row.id) });
  });

  /**
   * Deleting is safe: a seller with history (sales, refunds, any transaction) is deactivated instead, so the history
   * keeps its name; one without history is removed, with its login.
   */
  app.delete('/sellers/:id', async (req: Req<unknown, unknown, { id: string }>) => {
    const tenantId = req.auth.tenantId;
    const row = await findRow(tenantId, req.auth.userId, req.params.id);
    if (row.account) {
      ownerOnly(req.auth);
      assertManageable(row, req.auth);
    }
    const mine = [...(row.employeeId ? [{ employeeId: row.employeeId }] : []), ...(row.userId ? [{ cashierId: row.userId }] : [])];
    const history = await prisma.transaction.count({ where: { tenantId, OR: mine } });
    if (history) {
      await prisma.$transaction(async (tx) => {
        if (row.employeeId) await tx.employee.update({ where: { id: row.employeeId }, data: { isActive: false } });
        if (row.userId) await tx.user.update({ where: { id: row.userId }, data: { isActive: false } });
      });
      if (row.userId) await revokeUserTokens(row.userId);
      return ok({ deleted: false, deactivated: true, transactions: history });
    }
    await prisma.$transaction(async (tx) => {
      if (row.employeeId) await tx.employee.delete({ where: { id: row.employeeId } });
      if (row.userId) {
        await tx.refreshToken.deleteMany({ where: { userId: row.userId } });
        await tx.user.delete({ where: { id: row.userId } });
      }
    });
    return ok({ deleted: true, deactivated: false, transactions: 0 });
  });
}
