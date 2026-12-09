import type { FastifyInstance } from 'fastify';
import { accessoryTemplates } from '../lib/accessoryCatalog.js';
import { authed, ok } from '../lib/route.js';

/** Reference data: accessory quick-add templates (categories: routes/categories.ts). */
export default async function referenceRoutes(app: FastifyInstance) {
  authed(app);

  app.get('/accessory-catalog', async (req) => ok({ templates: await accessoryTemplates(req.auth.tenantId) }));
}
