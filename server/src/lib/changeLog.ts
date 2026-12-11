import type { FastifyRequest } from 'fastify';
import { prisma, type Tx } from './prisma.js';
import { forbidden } from './errors.js';
import { actsAsManager } from './auth.js';

export type ChangeEntity = 'transaction' | 'invoice';

/** Records who changed what on a sale or an invoice. Entries are only ever added. */
export async function logChange(
  db: Tx | typeof prisma,
  req: FastifyRequest,
  entry: { entityType: ChangeEntity; entityId: string; action: string; field?: string; oldValue?: unknown; newValue?: unknown },
) {
  const text = (v: unknown) => (v === undefined || v === null ? null : String(v));
  await db.changeLog.create({
    data: {
      tenantId: req.auth.tenantId,
      entityType: entry.entityType,
      entityId: entry.entityId,
      action: entry.action,
      field: entry.field ?? null,
      oldValue: text(entry.oldValue),
      newValue: text(entry.newValue),
      userId: req.auth.impersonatorId ?? req.auth.userId,
    },
  });
}

/** The history of one sale or invoice, newest first, with the name of who made each change. Managers only. */
export async function changeHistory(req: FastifyRequest, entityType: ChangeEntity, entityId: string) {
  if (!actsAsManager(req.auth)) throw forbidden('Accès refusé', 'MANAGER_REQUIRED');
  const rows = await prisma.changeLog.findMany({ where: { tenantId: req.auth.tenantId, entityType, entityId }, orderBy: { createdAt: 'desc' } });
  const ids = [...new Set(rows.map((r) => r.userId).filter((x): x is string => !!x))];
  const users = await prisma.user.findMany({ where: { id: { in: ids } }, select: { id: true, firstName: true, lastName: true } });
  const name = new Map(users.map((u) => [u.id, `${u.firstName ?? ''} ${u.lastName ?? ''}`.trim()]));
  return rows.map((r) => ({
    id: r.id,
    action: r.action,
    field: r.field,
    oldValue: r.oldValue,
    newValue: r.newValue,
    createdAt: r.createdAt,
    user: r.userId ? { id: r.userId, name: name.get(r.userId) ?? '' } : null,
  }));
}
