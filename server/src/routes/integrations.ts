import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { prisma } from '../lib/prisma.js';
import { badRequest, conflict, forbidden, notFound } from '../lib/errors.js';
import { parseJson } from '../lib/serialize.js';
import { authed, ok, type Req } from '../lib/route.js';
import { isOwner } from '../lib/permissions.js';
import { clientIp } from '../lib/rateLimit.js';
import { revokeIntegrationTokens } from '../lib/oauth.js';
import { SCOPES, DEFAULT_SCOPES, MAX_ACTIVE_INTEGRATIONS, assertModule, cleanScopes, newKey, publicBaseUrl, writeAudit } from '../lib/integrations.js';

/**
 * Settings › AI integrations: the owner of the business creates keys for ChatGPT (or another assistant), chooses what
 * each may do, revokes them and reads what they did. Owner only (not a locked account); the key is shown once.
 */
const MAX_ACTIVE = MAX_ACTIVE_INTEGRATIONS;
const createSchema = z.object({
  name: z.string().trim().min(1, 'Le nom est obligatoire').max(80),
  provider: z.enum(['chatgpt', 'mcp', 'other']).default('chatgpt'),
  scopes: z.array(z.string()).max(20).optional(),
  expiresInDays: z.union([z.literal(30), z.literal(90), z.literal(365), z.null()]).optional(),
});
const updateSchema = z.object({ name: z.string().trim().min(1).max(80).optional(), scopes: z.array(z.string()).max(20).optional() });

const present = (i: { id: string; name: string; provider: string; scopes: string; keyPrefix: string; oauthClientId: string | null; status: string; expiresAt: Date | null; lastUsedAt: Date | null; revokedAt: Date | null; createdAt: Date }) => ({
  id: i.id,
  name: i.name,
  provider: i.provider,
  scopes: cleanScopes(parseJson<string[]>(i.scopes, [])),
  keyPrefix: i.keyPrefix,
  // 'oauth': connected by the owner's sign-in (ChatGPT MCP connector), no key to rotate.
  // 'browser': tools of the open CaissePro page (WebMCP), no key either.
  auth: i.oauthClientId ? 'oauth' : i.provider === 'webmcp' ? 'browser' : 'key',
  status: i.status === 'active' && i.expiresAt && i.expiresAt <= new Date() ? 'expired' : i.status,
  expiresAt: i.expiresAt?.toISOString() ?? null,
  lastUsedAt: i.lastUsedAt?.toISOString() ?? null,
  revokedAt: i.revokedAt?.toISOString() ?? null,
  createdAt: i.createdAt.toISOString(),
});

export default async function integrationRoutes(app: FastifyInstance) {
  authed(app);
  app.addHook('preHandler', async (req) => {
    if (!isOwner(req.auth.roles) || req.auth.sellerMode || req.auth.deviceId) throw forbidden('Réservé au propriétaire du compte', 'OWNER_REQUIRED');
    await assertModule(req.auth.tenantId);
  });
  const own = async (tenantId: string, id: string) => {
    const row = await prisma.integration.findFirst({ where: { id, tenantId } });
    if (!row) throw notFound('Intégration', id);
    return row;
  };
  const who = (req: Req) => req.auth.impersonatorId ?? req.auth.userId;

  app.get('/integrations', async (req: Req) => {
    const rows = await prisma.integration.findMany({ where: { tenantId: req.auth.tenantId }, orderBy: { createdAt: 'desc' } });
    const base = publicBaseUrl(req);
    return ok({
      integrations: rows.map(present),
      scopes: SCOPES,
      defaultScopes: DEFAULT_SCOPES,
      endpoints: { rest: `${base}/api/v1/integration`, openapi: `${base}/api/v1/integration/openapi.json`, mcp: `${base}/api/v1/integration/mcp` },
    });
  });

  app.post('/integrations', async (req: Req<z.infer<typeof createSchema>>) => {
    const input = createSchema.parse(req.body);
    const tenantId = req.auth.tenantId;
    if ((await prisma.integration.count({ where: { tenantId, status: 'active' } })) >= MAX_ACTIVE) throw conflict(`${MAX_ACTIVE} intégrations actives au plus : révoquez-en une`);
    const scopes = input.scopes ? cleanScopes(input.scopes) : DEFAULT_SCOPES;
    if (!scopes.length) throw badRequest('Choisissez au moins une permission');
    const { key, prefix, hash } = newKey();
    const row = await prisma.integration.create({
      data: {
        tenantId,
        name: input.name,
        provider: input.provider,
        scopes: JSON.stringify(scopes),
        keyPrefix: prefix,
        keyHash: hash,
        createdById: req.auth.userId,
        expiresAt: input.expiresInDays ? new Date(Date.now() + input.expiresInDays * 86400_000) : null,
      },
    });
    await writeAudit({ tenantId, integrationId: row.id, action: 'key.create', statusCode: 200, userId: who(req), ip: clientIp(req), detail: { name: row.name, scopes } });
    // The only time the key is ever shown.
    return ok({ integration: present(row), key });
  });

  app.put('/integrations/:id', async (req: Req<z.infer<typeof updateSchema>, unknown, { id: string }>) => {
    const input = updateSchema.parse(req.body);
    const row = await own(req.auth.tenantId, req.params.id);
    if (row.status !== 'active') throw badRequest('Intégration révoquée : créez-en une nouvelle');
    const scopes = input.scopes ? cleanScopes(input.scopes) : undefined;
    if (scopes && !scopes.length) throw badRequest('Choisissez au moins une permission');
    const updated = await prisma.integration.update({
      where: { id: row.id },
      data: { ...(input.name && { name: input.name }), ...(scopes && { scopes: JSON.stringify(scopes) }) },
    });
    await writeAudit({
      tenantId: row.tenantId,
      integrationId: row.id,
      action: 'key.update',
      statusCode: 200,
      userId: who(req),
      ip: clientIp(req),
      detail: { before: { name: row.name, scopes: parseJson(row.scopes, []) }, after: { name: updated.name, scopes: parseJson(updated.scopes, []) } },
    });
    return ok({ integration: present(updated) });
  });

  /** A new key for the same integration; the old key stops working at once. */
  app.post('/integrations/:id/rotate', async (req: Req<unknown, unknown, { id: string }>) => {
    const row = await own(req.auth.tenantId, req.params.id);
    if (row.status !== 'active') throw badRequest('Intégration révoquée : créez-en une nouvelle');
    if (!row.keyHash) throw badRequest('Cette intégration n’a pas de clé');
    const { key, prefix, hash } = newKey();
    const updated = await prisma.integration.update({ where: { id: row.id }, data: { keyPrefix: prefix, keyHash: hash } });
    await writeAudit({ tenantId: row.tenantId, integrationId: row.id, action: 'key.rotate', statusCode: 200, userId: who(req), ip: clientIp(req), detail: { oldPrefix: row.keyPrefix, newPrefix: prefix } });
    return ok({ integration: present(updated), key });
  });

  app.post('/integrations/:id/revoke', async (req: Req<unknown, unknown, { id: string }>) => {
    const row = await own(req.auth.tenantId, req.params.id);
    if (row.status === 'revoked') return ok({ integration: present(row) });
    const updated = await prisma.integration.update({ where: { id: row.id }, data: { status: 'revoked', revokedAt: new Date(), revokedById: who(req) } });
    await revokeIntegrationTokens(row.id);
    await writeAudit({ tenantId: row.tenantId, integrationId: row.id, action: 'key.revoke', statusCode: 200, userId: who(req), ip: clientIp(req) });
    return ok({ integration: present(updated) });
  });

  app.get('/integrations/audit', async (req: Req<unknown, { integrationId?: string; limit?: string; before?: string }>) => {
    const limit = Math.min(200, Math.max(1, Number(req.query.limit) || 50));
    const before = req.query.before ? new Date(req.query.before) : null;
    const rows = await prisma.integrationAuditLog.findMany({
      where: {
        tenantId: req.auth.tenantId,
        ...(req.query.integrationId && { integrationId: String(req.query.integrationId) }),
        ...(before && !Number.isNaN(before.getTime()) && { createdAt: { lt: before } }),
      },
      orderBy: { createdAt: 'desc' },
      take: limit,
    });
    const names = new Map((await prisma.integration.findMany({ where: { tenantId: req.auth.tenantId }, select: { id: true, name: true } })).map((i) => [i.id, i.name]));
    return ok({
      entries: rows.map((r) => ({
        id: r.id,
        integrationId: r.integrationId,
        integrationName: names.get(r.integrationId) ?? null,
        action: r.action,
        method: r.method,
        path: r.path,
        statusCode: r.statusCode,
        outcome: r.outcome,
        entityId: r.entityId,
        detail: r.detail,
        ip: r.ip,
        byUser: !!r.userId,
        createdAt: r.createdAt.toISOString(),
      })),
    });
  });
}
