import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { authed, ok, type Req } from '../lib/route.js';
import { endOfDay, pageMeta, pageParams, qStr, startOfDay } from '../lib/pagination.js';
import { forbidden } from '../lib/errors.js';
import { isManager } from '../lib/auth.js';
import { DEFECTIVE_STATUSES, defectiveItems, setDisposition } from '../lib/defective.js';

/**
 * Defective / damaged items brought back by customers (returns and exchanges), lib/defective.ts. Managers only, like
 * the returns & refunds page (permission "refunds", lib/permissions.ts); always within the signed-in business.
 */
export default async function defectiveRoutes(app: FastifyInstance) {
  authed(app);

  app.get('/defective-items', async (req: Req<unknown, Record<string, string>>) => {
    if (!isManager(req.auth.roles)) throw forbidden('Accès refusé');
    const q = req.query;
    const page = pageParams(q, 25);
    const { rows, totals } = await defectiveItems(req.auth.tenantId, {
      status: DEFECTIVE_STATUSES.includes(q.status as never) ? q.status : null,
      kind: qStr(q.kind),
      source: qStr(q.source),
      storeId: qStr(q.storeId),
      from: qStr(q.dateFrom) ? startOfDay(q.dateFrom) : null,
      to: qStr(q.dateTo) ? endOfDay(q.dateTo) : null,
      query: qStr(q.query),
    });
    return ok({ rows: rows.slice(page.skip, page.skip + page.limit), totals, meta: pageMeta(rows.length, page) });
  });

  const dispositionSchema = z.object({ status: z.enum(DEFECTIVE_STATUSES), note: z.string().trim().max(500).optional().nullable() });

  app.post('/defective-items/:id/disposition', async (req: Req<unknown, unknown, { id: string }>) => {
    if (!isManager(req.auth.roles)) throw forbidden('Seul un responsable peut décider du sort d’un article défectueux');
    const line = await setDisposition(req.auth, req.params.id, dispositionSchema.parse(req.body));
    return ok({ item: { id: line.id, status: line.defectiveStatus, statusAt: line.defectiveUpdatedAt, note: line.defectiveNote } });
  });
}
