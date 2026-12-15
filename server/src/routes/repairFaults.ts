import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { prisma } from '../lib/prisma.js';
import { badRequest, forbidden, notFound } from '../lib/errors.js';
import { serialize } from '../lib/serialize.js';
import { authed, ok, type Req } from '../lib/route.js';
import { actsAsManager } from '../lib/auth.js';
import { ensureFaultCatalog } from '../lib/repairFaults.js';

/**
 * Repair fault catalog of the business (pannes signalées), offered on the repair form and managed in Settings.
 * Everyone who takes repairs reads it and may add a custom fault while taking one; arranging the catalog (categories,
 * names, enabling, archiving, order) is for a manager, on their own account (not locked for a seller).
 */
const name = z.string().trim().min(1, 'Le nom est obligatoire').max(80, 'Nom trop long (80 caractères au plus)');
const sameName = (a: string | null, b: string) => (a ?? '').trim().toLocaleLowerCase('fr') === b.trim().toLocaleLowerCase('fr');

export default async function repairFaultRoutes(app: FastifyInstance) {
  authed(app);

  const managersOnly = (req: Req) => {
    if (!actsAsManager(req.auth)) throw forbidden('Seul un responsable peut modifier le catalogue des pannes', 'MANAGER_REQUIRED');
  };
  const category = async (tenantId: string, id: string) => {
    const c = await prisma.repairFaultCategory.findFirst({ where: { id, tenantId } });
    if (!c) throw notFound('Fault category', id);
    return c;
  };
  const fault = async (tenantId: string, id: string) => {
    const f = await prisma.repairFault.findFirst({ where: { id, tenantId } });
    if (!f) throw notFound('Fault', id);
    return f;
  };
  const nextOrder = async (where: { tenantId: string; categoryId?: string }, model: 'category' | 'fault') => {
    const agg =
      model === 'category'
        ? await prisma.repairFaultCategory.aggregate({ where, _max: { sortOrder: true } })
        : await prisma.repairFault.aggregate({ where, _max: { sortOrder: true } });
    return (agg._max.sortOrder ?? 0) + 10;
  };

  /**
   * The catalog by category, in order. Without ?all only what the repair form offers (enabled, not archived);
   * with ?all=1 everything, for Settings.
   */
  app.get('/repair-faults', async (req: Req<unknown, Record<string, string>>) => {
    const tenantId = req.auth.tenantId;
    await ensureFaultCatalog(tenantId);
    const all = req.query.all === '1' || req.query.all === 'true';
    const categories = await prisma.repairFaultCategory.findMany({
      where: { tenantId, ...(!all && { archivedAt: null }) },
      orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }],
      include: {
        faults: {
          where: all ? {} : { archivedAt: null, enabled: true },
          orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }],
        },
      },
    });
    return ok({ categories: serialize(categories) });
  });

  /**
   * A fault the catalog does not have, typed on the repair form. Kept in the catalog (marked custom) so it can be
   * chosen again; the same name typed twice gives the same fault back (an archived one is brought back).
   */
  app.post('/repair-faults/custom', async (req: Req<{ name: string; categoryId?: string }>, reply) => {
    const tenantId = req.auth.tenantId;
    const body = z.object({ name, categoryId: z.string().optional().nullable() }).parse(req.body ?? {});
    await ensureFaultCatalog(tenantId);
    const existing = (await prisma.repairFault.findMany({ where: { tenantId, name: { not: null } } })).find((f) => sameName(f.name, body.name));
    if (existing) {
      const f = existing.archivedAt || !existing.enabled ? await prisma.repairFault.update({ where: { id: existing.id }, data: { archivedAt: null, enabled: true } }) : existing;
      return ok({ fault: serialize(f) });
    }
    const cat = body.categoryId
      ? await category(tenantId, body.categoryId)
      : ((await prisma.repairFaultCategory.findFirst({ where: { tenantId, code: 'other', archivedAt: null } })) ??
        (await prisma.repairFaultCategory.findFirst({ where: { tenantId, archivedAt: null }, orderBy: { sortOrder: 'desc' } })));
    if (!cat) throw badRequest('Aucune catégorie de pannes');
    const f = await prisma.repairFault.create({
      data: { tenantId, categoryId: cat.id, name: body.name, isCustom: true, sortOrder: await nextOrder({ tenantId, categoryId: cat.id }, 'fault'), createdBy: req.auth.userId },
    });
    reply.status(201);
    return ok({ fault: serialize(f) });
  });

  // ── Settings (managers) ──
  app.post('/repair-faults/categories', async (req: Req<{ name: string }>, reply) => {
    managersOnly(req);
    const tenantId = req.auth.tenantId;
    const body = z.object({ name }).parse(req.body ?? {});
    const c = await prisma.repairFaultCategory.create({ data: { tenantId, name: body.name, sortOrder: await nextOrder({ tenantId }, 'category') } });
    reply.status(201);
    return ok({ category: serialize(c) });
  });

  /** Rename (an empty name gives a default category its standard, translated name back) or archive / restore. */
  app.patch('/repair-faults/categories/:id', async (req: Req<Record<string, unknown>, unknown, { id: string }>) => {
    managersOnly(req);
    const c = await category(req.auth.tenantId, req.params.id);
    const body = z.object({ name: z.string().trim().max(80).optional().nullable(), archived: z.boolean().optional() }).parse(req.body ?? {});
    if (body.name !== undefined && !body.name && !c.code) throw badRequest('Le nom est obligatoire');
    const updated = await prisma.repairFaultCategory.update({
      where: { id: c.id },
      data: {
        ...(body.name !== undefined && { name: body.name || null }),
        ...(body.archived !== undefined && { archivedAt: body.archived ? (c.archivedAt ?? new Date()) : null }),
      },
    });
    return ok({ category: serialize(updated) });
  });

  app.post('/repair-faults', async (req: Req<{ name: string; categoryId: string }>, reply) => {
    managersOnly(req);
    const tenantId = req.auth.tenantId;
    const body = z.object({ name, categoryId: z.string().min(1) }).parse(req.body ?? {});
    const cat = await category(tenantId, body.categoryId);
    if ((await prisma.repairFault.findMany({ where: { tenantId, name: { not: null }, archivedAt: null } })).some((f) => sameName(f.name, body.name))) {
      throw badRequest('Cette panne existe déjà');
    }
    const f = await prisma.repairFault.create({
      data: { tenantId, categoryId: cat.id, name: body.name, isCustom: true, sortOrder: await nextOrder({ tenantId, categoryId: cat.id }, 'fault'), createdBy: req.auth.userId },
    });
    reply.status(201);
    return ok({ fault: serialize(f) });
  });

  /** Rename (empty: back to the standard name of a default fault), move, enable / disable, archive / restore. */
  app.patch('/repair-faults/:id', async (req: Req<Record<string, unknown>, unknown, { id: string }>) => {
    managersOnly(req);
    const tenantId = req.auth.tenantId;
    const f = await fault(tenantId, req.params.id);
    const body = z
      .object({
        name: z.string().trim().max(80).optional().nullable(),
        categoryId: z.string().optional(),
        enabled: z.boolean().optional(),
        archived: z.boolean().optional(),
      })
      .parse(req.body ?? {});
    if (body.name !== undefined && !body.name && !f.code) throw badRequest('Le nom est obligatoire');
    const cat = body.categoryId && body.categoryId !== f.categoryId ? await category(tenantId, body.categoryId) : null;
    const updated = await prisma.repairFault.update({
      where: { id: f.id },
      data: {
        ...(body.name !== undefined && { name: body.name || null }),
        ...(cat && { categoryId: cat.id, sortOrder: await nextOrder({ tenantId, categoryId: cat.id }, 'fault') }),
        ...(body.enabled !== undefined && { enabled: body.enabled }),
        ...(body.archived !== undefined && { archivedAt: body.archived ? (f.archivedAt ?? new Date()) : null }),
      },
    });
    return ok({ fault: serialize(updated) });
  });

  /** New order: the categories in order, and for each category its faults in order. Ids of another business are refused. */
  app.put('/repair-faults/order', async (req: Req<Record<string, unknown>>) => {
    managersOnly(req);
    const tenantId = req.auth.tenantId;
    const body = z
      .object({ categories: z.array(z.string()).max(200).optional(), faults: z.record(z.string(), z.array(z.string()).max(500)).optional() })
      .parse(req.body ?? {});
    const catIds = [...(body.categories ?? []), ...Object.keys(body.faults ?? {})];
    const faultIds = Object.values(body.faults ?? {}).flat();
    const [cats, faults] = await Promise.all([
      prisma.repairFaultCategory.count({ where: { tenantId, id: { in: [...new Set(catIds)] } } }),
      prisma.repairFault.findMany({ where: { tenantId, id: { in: [...new Set(faultIds)] } }, select: { id: true, categoryId: true } }),
    ]);
    if (cats !== new Set(catIds).size || faults.length !== new Set(faultIds).size) throw notFound('Fault');
    const catOf = new Map(faults.map((f) => [f.id, f.categoryId]));
    for (const [catId, ids] of Object.entries(body.faults ?? {})) if (ids.some((id) => catOf.get(id) !== catId)) throw badRequest('Ordre invalide');
    await prisma.$transaction([
      ...(body.categories ?? []).map((id, i) => prisma.repairFaultCategory.update({ where: { id }, data: { sortOrder: (i + 1) * 10 } })),
      ...Object.values(body.faults ?? {}).flatMap((ids) => ids.map((id, i) => prisma.repairFault.update({ where: { id }, data: { sortOrder: (i + 1) * 10 } }))),
    ]);
    return ok({ ordered: true });
  });
}
