import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { prisma } from '../lib/prisma.js';
import { conflict, forbidden, HttpError, notFound } from '../lib/errors.js';
import { authed, ok, type Req } from '../lib/route.js';
import { isOwner } from '../lib/permissions.js';
import { clientIp } from '../lib/rateLimit.js';
import { DEFAULT_SCOPES, MAX_ACTIVE_INTEGRATIONS, assertModule, openContext, writeAudit } from '../lib/integrations.js';
import { TOOLS, errorInfo } from './integrationApi.js';

/**
 * AI integrations in the browser (WebMCP): the open CaissePro page offers the catalog tools to the assistant that
 * drives the browser (ChatGPT). The page calls these addresses with the owner's own session; there is no key, and the
 * assistant only ever receives the result of a tool.
 *
 * Same tools, permissions, limits and activity log as MCP. Everything is decided here, whatever the page says: the
 * business comes from the session, the account must be its owner, the module must be on (AI_INTEGRATIONS_TENANTS) and
 * the owner must have switched browser access on in Settings › AI integrations (an integration of provider "webmcp").
 */
const callSchema = z.object({ tool: z.string().max(60), arguments: z.record(z.string(), z.unknown()).default({}) }).strict();

export default async function webmcpRoutes(app: FastifyInstance) {
  await app.register(async (r) => {
    authed(r);
    r.addHook('preHandler', async (req) => {
      if (!isOwner(req.auth.roles) || req.auth.sellerMode || req.auth.deviceId) throw forbidden('Réservé au propriétaire du compte', 'OWNER_REQUIRED');
      await assertModule(req.auth.tenantId);
    });
    const active = (tenantId: string) => prisma.integration.findFirst({ where: { tenantId, provider: 'webmcp', status: 'active' }, orderBy: { createdAt: 'asc' } });
    const who = (req: Req) => req.auth.impersonatorId ?? req.auth.userId;

    /** The tools the page may offer now (none until the owner switches browser access on). */
    r.get('/webmcp/tools', async (req: Req) => {
      const row = await active(req.auth.tenantId);
      if (!row) return ok({ enabled: false, tools: [] });
      await openContext(req, row);
      const scopes = req.integration!.scopes;
      return ok({
        enabled: true,
        tools: TOOLS.filter((t) => scopes.includes(t.scope)).map((t) => ({ name: t.name, title: t.title, description: t.description, inputSchema: t.inputSchema, readOnly: t.readOnly })),
      });
    });

    /** The owner switches browser access on, with the default permissions (changed or revoked in the list, as others). */
    r.post('/webmcp/enable', async (req: Req) => {
      const tenantId = req.auth.tenantId;
      if (await active(tenantId)) return ok({ enabled: true });
      const MAX_ACTIVE = MAX_ACTIVE_INTEGRATIONS;
      if ((await prisma.integration.count({ where: { tenantId, status: 'active' } })) >= MAX_ACTIVE) throw conflict(`${MAX_ACTIVE} intégrations actives au plus : révoquez-en une`);
      const row = await prisma.integration.create({
        data: { tenantId, name: 'ChatGPT (WebMCP)', provider: 'webmcp', scopes: JSON.stringify(DEFAULT_SCOPES), keyPrefix: 'browser', keyHash: null, createdById: req.auth.userId },
      });
      await writeAudit({ tenantId, integrationId: row.id, action: 'webmcp.enable', statusCode: 200, userId: who(req), ip: clientIp(req), detail: { scopes: DEFAULT_SCOPES } });
      return ok({ enabled: true });
    });

    /** Runs one tool. A photo travels as a data URL, hence the larger body. */
    r.post('/webmcp/call', { bodyLimit: 9 * 1024 * 1024 }, async (req: Req) => {
      const input = callSchema.parse(req.body);
      const tool = TOOLS.find((t) => t.name === input.tool);
      if (!tool) throw notFound('Outil', input.tool);
      const row = await active(req.auth.tenantId);
      if (!row) throw forbidden('Accès par le navigateur désactivé', 'WEBMCP_DISABLED');
      const args: any = input.arguments;
      let statusCode = 200;
      let detail: unknown;
      let entityId: string | null = tool.entity?.(args, null) ?? null;
      try {
        await openContext(req, row);
        const result = await tool.run(req.integration!, args);
        entityId = tool.entity?.(args, result) ?? entityId;
        return ok({ result });
      } catch (e) {
        const info = errorInfo(e);
        statusCode = info.status;
        detail = info.message;
        throw e instanceof HttpError || info.status >= 500 ? e : new HttpError(info.status, info.message);
      } finally {
        await writeAudit({ tenantId: row.tenantId, integrationId: row.id, action: `webmcp:${tool.name}`, method: 'POST', path: '/api/v1/webmcp/call', statusCode, entityId, detail, ip: clientIp(req), userId: who(req) });
      }
    });
  });
}
