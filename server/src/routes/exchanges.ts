import type { FastifyInstance } from 'fastify';
import { authed, ok, type Req } from '../lib/route.js';
import { qStr } from '../lib/pagination.js';
import { exchangeSchema, loadExchange, processExchange } from '../lib/exchanges.js';
import { actionLimit } from '../lib/rateLimit.js';
import { returnableSales } from './refunds.js';

/**
 * Product exchanges at the till (lib/exchanges.ts). Allowed to whoever may take returns at the till (permission
 * "refunds: create", see lib/permissions.ts), a locked till included; always within the signed-in business.
 */
export default async function exchangeRoutes(app: FastifyInstance) {
  authed(app);

  /** Sales that still have something to exchange (receipt number, product, barcode, IMEI). */
  app.get('/exchanges/sales', async (req: Req<unknown, Record<string, string>>) => ok(await returnableSales(req.auth.tenantId, qStr(req.query.query))));

  app.post('/exchanges', async (req: Req, reply) => {
    // A handful per minute is plenty at a till; a script hammering the endpoint is stopped.
    actionLimit(`exchange:${req.auth.userId}`);
    const input = exchangeSchema.parse(req.body);
    const { exchange, cashIn, cashOut } = await processExchange(req.auth, input);
    if (cashIn > 0 || cashOut > 0) reply.header('x-cash-drawer', 'open');
    reply.status(201);
    return ok({ exchange: await loadExchange(req.auth.tenantId, exchange.id) });
  });

  app.get('/exchanges/:id', async (req: Req<unknown, unknown, { id: string }>) => ok({ exchange: await loadExchange(req.auth.tenantId, req.params.id) }));
}
