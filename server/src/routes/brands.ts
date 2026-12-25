import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { prisma, Prisma } from '../lib/prisma.js';
import { badRequest, conflict, notFound } from '../lib/errors.js';
import { serialize } from '../lib/serialize.js';
import { authed, ok, type Req } from '../lib/route.js';

/**
 * Product brands of a business (Anker, Samsung, Baseus…). A brand is optional on every product. Deleting a brand never
 * deletes products: they are left without a brand. Who may create, rename or delete brands follows the products
 * permissions (lib/permissions.ts).
 */
const nameSchema = z.object({ name: z.string().trim().min(1, 'Le nom est obligatoire').max(80) });

/** Two names that only differ by case, accents or spaces are the same brand. */
const key = (s: string) => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/\s+/g, ' ').trim().toLowerCase();

async function clash(tenantId: string, name: string, exceptId?: string) {
  const all = await prisma.brand.findMany({ where: { tenantId }, select: { id: true, name: true } });
  return all.find((b) => b.id !== exceptId && key(b.name) === key(name));
}

export async function assertBrandUsable(tenantId: string, brandId: string | null | undefined, db: Prisma.TransactionClient | typeof prisma = prisma) {
  if (!brandId) return;
  const b = await db.brand.findFirst({ where: { id: brandId, tenantId }, select: { id: true } });
  if (!b) throw badRequest('Marque introuvable');
}

export default async function brandRoutes(app: FastifyInstance) {
  authed(app);

  /** Every brand, by name, with its number of products (archived ones excepted) and the number of products without one. */
  app.get('/brands', async (req: Req) => {
    const tenantId = req.auth.tenantId;
    const [brands, counts, withoutBrand] = await Promise.all([
      prisma.brand.findMany({ where: { tenantId }, orderBy: { name: 'asc' } }),
      prisma.product.groupBy({ by: ['brandId'], where: { tenantId, brandId: { not: null }, status: { not: 'archived' } }, _count: { _all: true } }),
      prisma.product.count({ where: { tenantId, brandId: null, status: { not: 'archived' } } }),
    ]);
    const byId = new Map(counts.map((c) => [c.brandId, c._count._all]));
    const list = brands
      .map((b) => ({ ...b, productCount: byId.get(b.id) ?? 0 }))
      .sort((a, b) => a.name.localeCompare(b.name, 'fr', { sensitivity: 'base' }));
    return ok({ brands: serialize(list), withoutBrand });
  });

  app.post('/brands', async (req: Req<z.infer<typeof nameSchema>>, reply) => {
    const { name } = nameSchema.parse(req.body);
    const same = await clash(req.auth.tenantId, name);
    if (same) throw conflict(`La marque « ${same.name} » existe déjà`);
    const created = await prisma.brand.create({ data: { tenantId: req.auth.tenantId, name } });
    reply.status(201);
    return ok({ brand: serialize({ ...created, productCount: 0 }) });
  });

  app.put('/brands/:id', async (req: Req<z.infer<typeof nameSchema>, unknown, { id: string }>) => {
    const b = await prisma.brand.findFirst({ where: { id: req.params.id, tenantId: req.auth.tenantId } });
    if (!b) throw notFound('Brand', req.params.id);
    const { name } = nameSchema.parse(req.body);
    const same = await clash(req.auth.tenantId, name, b.id);
    if (same) throw conflict(`La marque « ${same.name} » existe déjà`);
    const updated = await prisma.brand.update({ where: { id: b.id }, data: { name } });
    return ok({ brand: serialize(updated) });
  });

  /** Deletes a brand; its products (archived ones too) stay, without a brand. */
  app.delete('/brands/:id', async (req: Req<unknown, unknown, { id: string }>) => {
    const b = await prisma.brand.findFirst({ where: { id: req.params.id, tenantId: req.auth.tenantId } });
    if (!b) throw notFound('Brand', req.params.id);
    const cleared = await prisma.$transaction(async (tx) => {
      const { count } = await tx.product.updateMany({ where: { tenantId: req.auth.tenantId, brandId: b.id }, data: { brandId: null } });
      await tx.brand.delete({ where: { id: b.id } });
      return count;
    });
    return ok({ deleted: true, productsWithoutBrand: cleared });
  });
}
