import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { prisma } from '../lib/prisma.js';
import { badRequest, conflict, forbidden, HttpError } from '../lib/errors.js';
import { parseJson } from '../lib/serialize.js';
import { authed, ok, type Req } from '../lib/route.js';
import { isOwner } from '../lib/permissions.js';
import { clientIp } from '../lib/rateLimit.js';
import {
  DEFAULT_SCOPES,
  MAX_ACTIVE_INTEGRATIONS,
  SCOPES,
  aiIntegrationsEnabled,
  assertModule,
  cleanScopes,
  hashKey,
  keyFailures,
  publicBaseUrl,
  writeAudit,
} from '../lib/integrations.js';
import {
  ACCESS_TTL_S,
  CODE_TTL_S,
  OAuthError,
  authorizationServerMetadata,
  isAllowedRedirect,
  issueTokens,
  mcpResource,
  newSecret,
  oauthAvailable,
  pkceMatches,
  protectedResourceMetadata,
  registerLimiter,
  revokeFamily,
  sameHash,
  MCP_PATH,
} from '../lib/oauth.js';

/** Discovery documents, at the root of the site (outside /api/v1): ChatGPT reads them before anything else. */
export async function oauthWellKnownRoutes(app: FastifyInstance) {
  const guard = async (_req: FastifyRequest, reply: any) => {
    if (!oauthAvailable()) return reply.status(404).send({ error: 'not_found' });
  };
  for (const url of ['/.well-known/oauth-protected-resource', `/.well-known/oauth-protected-resource${MCP_PATH}`])
    app.get(url, { preHandler: guard }, async (req) => protectedResourceMetadata(req));
  for (const url of ['/.well-known/oauth-authorization-server', `/.well-known/oauth-authorization-server${MCP_PATH}`])
    app.get(url, { preHandler: guard }, async (req) => authorizationServerMetadata(req));
}

// ─── The authorization request (checked before and after the owner's consent) ───
const authorizeParams = z.object({
  response_type: z.string().max(20),
  client_id: z.string().max(64),
  redirect_uri: z.string().max(500),
  code_challenge: z.string().max(128),
  code_challenge_method: z.string().max(10).optional(),
  state: z.string().max(1000).optional(),
  scope: z.string().max(1000).optional(),
  resource: z.string().max(500).optional(),
});
type AuthorizeParams = z.infer<typeof authorizeParams>;

async function checkRequest(req: FastifyRequest, raw: unknown) {
  const parsed = authorizeParams.safeParse(raw);
  if (!parsed.success) throw badRequest('Demande de connexion invalide');
  const q = parsed.data;
  const client = /^[0-9a-f-]{36}$/.test(q.client_id) ? await prisma.oAuthClient.findUnique({ where: { id: q.client_id } }) : null;
  if (!client) throw badRequest('Application inconnue : reconnectez-la depuis ChatGPT');
  // The return address must be one the client registered, and still on the allow-list.
  if (!parseJson<string[]>(client.redirectUris, []).includes(q.redirect_uri) || !isAllowedRedirect(q.redirect_uri)) throw badRequest('Adresse de retour non autorisée');
  if (q.response_type !== 'code') throw badRequest('Demande de connexion invalide');
  if (q.code_challenge_method !== 'S256' || !/^[A-Za-z0-9_-]{43}$/.test(q.code_challenge)) throw badRequest('PKCE S256 obligatoire');
  const resource = q.resource ?? mcpResource(req);
  if (resource !== mcpResource(req)) throw badRequest('Ressource demandée inconnue');
  const requested = cleanScopes((q.scope ?? '').split(/\s+/).filter(Boolean));
  return { q, client, resource, requested };
}

function back(req: FastifyRequest, redirectUri: string, params: Record<string, string | undefined>) {
  const u = new URL(redirectUri);
  for (const [k, v] of Object.entries(params)) if (v !== undefined) u.searchParams.set(k, v);
  u.searchParams.set('iss', publicBaseUrl(req));
  return u.toString();
}

// ─── Token endpoint helpers ─────────────────────────────────────────────────
async function clientOf(req: FastifyRequest, body: Record<string, unknown>) {
  let id = typeof body.client_id === 'string' ? body.client_id : '';
  let secret = typeof body.client_secret === 'string' ? body.client_secret : '';
  const header = req.headers.authorization;
  if (header?.startsWith('Basic ')) {
    const [a = '', b = ''] = Buffer.from(header.slice(6), 'base64').toString('utf8').split(':');
    try {
      id = decodeURIComponent(a);
      secret = decodeURIComponent(b);
    } catch {
      throw new OAuthError('invalid_client', 'Bad client credentials', 401);
    }
  }
  const client = /^[0-9a-f-]{36}$/.test(id) ? await prisma.oAuthClient.findUnique({ where: { id } }) : null;
  if (!client) throw new OAuthError('invalid_client', 'Unknown client', 401);
  if (client.authMethod !== 'none' && !(secret && client.clientSecretHash && sameHash(hashKey(secret), client.clientSecretHash)))
    throw new OAuthError('invalid_client', 'Bad client credentials', 401);
  return client;
}

/** The integration behind a code or token must still be active, in a business that has the module. */
async function liveIntegration(integrationId: string, tenantId: string) {
  const row = await prisma.integration.findFirst({ where: { id: integrationId, tenantId } });
  if (!row || row.status !== 'active') throw new OAuthError('invalid_grant', 'Integration revoked');
  const tenant = await prisma.tenant.findUnique({ where: { id: tenantId }, select: { id: true, slug: true } });
  if (!aiIntegrationsEnabled(tenant)) throw new OAuthError('invalid_grant', 'Integration not available');
  return row;
}

const registerSchema = z.object({
  redirect_uris: z.array(z.string()).min(1).max(5),
  client_name: z.string().max(200).optional(),
  token_endpoint_auth_method: z.string().max(40).optional(),
  grant_types: z.array(z.string()).optional(),
  response_types: z.array(z.string()).optional(),
});

/** /api/v1/oauth/…: client registration, the consent page's calls and the token endpoint. */
export default async function oauthRoutes(app: FastifyInstance) {
  // Public part (no CaissePro session): registration and tokens. Errors in the OAuth format.
  await app.register(async (r) => {
    r.addContentTypeParser('application/x-www-form-urlencoded', { parseAs: 'string', bodyLimit: 16 * 1024 }, (_req, body, done) => {
      done(null, Object.fromEntries(new URLSearchParams(String(body))));
    });
    r.addHook('onRequest', async (_req, reply) => {
      if (!oauthAvailable()) return reply.status(404).send({ error: 'not_found' });
    });
    r.addHook('onSend', async (_req, reply) => {
      reply.header('Cache-Control', 'no-store');
      reply.header('Pragma', 'no-cache');
    });
    r.setErrorHandler((err, _req, reply) => {
      if (err instanceof OAuthError) return reply.status(err.statusCode).send(err.toJSON());
      if (err instanceof HttpError && err.statusCode === 429) {
        const retryAfter = (err as HttpError & { retryAfter?: number }).retryAfter;
        if (retryAfter) reply.header('Retry-After', String(retryAfter));
        return reply.status(429).send({ error: 'slow_down', error_description: 'Too many requests' });
      }
      const status = (err as any).statusCode ?? 500;
      if (status >= 500) r.log.error(err);
      return reply.status(status >= 500 ? 500 : 400).send({ error: status >= 500 ? 'server_error' : 'invalid_request', error_description: status >= 500 ? 'Server error' : 'Invalid request' });
    });

    /** Dynamic client registration (RFC 7591): only allowed return addresses; a client alone grants nothing. */
    r.post('/oauth/register', { bodyLimit: 16 * 1024 }, async (req, reply) => {
      const key = `ip:${clientIp(req)}`;
      registerLimiter.check(key);
      registerLimiter.fail(key);
      const parsed = registerSchema.safeParse(req.body);
      if (!parsed.success) throw new OAuthError('invalid_client_metadata', 'redirect_uris is required');
      const input = parsed.data;
      if (!input.redirect_uris.every(isAllowedRedirect)) throw new OAuthError('invalid_redirect_uri', 'Redirect URI not allowed');
      if (input.grant_types && input.grant_types.some((g) => !['authorization_code', 'refresh_token'].includes(g))) throw new OAuthError('invalid_client_metadata', 'Unsupported grant type');
      if (input.response_types && input.response_types.some((t) => t !== 'code')) throw new OAuthError('invalid_client_metadata', 'Unsupported response type');
      const method = ['client_secret_post', 'client_secret_basic'].includes(input.token_endpoint_auth_method ?? '') ? input.token_endpoint_auth_method! : 'none';
      const secret = method === 'none' ? null : newSecret();
      const name = (input.client_name ?? 'ChatGPT').trim().slice(0, 100) || 'ChatGPT';
      const client = await prisma.oAuthClient.create({
        data: { name, redirectUris: JSON.stringify([...new Set(input.redirect_uris)]), authMethod: method, clientSecretHash: secret ? hashKey(secret) : null },
      });
      return reply.status(201).send({
        client_id: client.id,
        client_id_issued_at: Math.floor(client.createdAt.getTime() / 1000),
        client_name: client.name,
        redirect_uris: parseJson<string[]>(client.redirectUris, []),
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        token_endpoint_auth_method: method,
        ...(secret && { client_secret: secret, client_secret_expires_at: 0 }),
      });
    });

    /** Token endpoint: a code (with its PKCE verifier) or a refresh token for a new pair of tokens. */
    r.post('/oauth/token', { bodyLimit: 16 * 1024 }, async (req) => {
      const ip = clientIp(req);
      keyFailures.check(`ip:${ip}`);
      const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
      try {
        const client = await clientOf(req, body);
        const now = new Date();

        if (body.grant_type === 'authorization_code') {
          const code = typeof body.code === 'string' && body.code.length <= 100 ? await prisma.oAuthCode.findUnique({ where: { codeHash: hashKey(body.code) } }) : null;
          if (!code || code.clientId !== client.id) throw new OAuthError('invalid_grant', 'Invalid code');
          if (code.usedAt) {
            // A code presented twice: whoever has it, every token it gave is withdrawn (RFC 6749 §4.1.2).
            await revokeFamily(code.id);
            throw new OAuthError('invalid_grant', 'Code already used');
          }
          if (code.expiresAt <= now) throw new OAuthError('invalid_grant', 'Code expired');
          if (body.redirect_uri !== code.redirectUri) throw new OAuthError('invalid_grant', 'redirect_uri mismatch');
          if (!pkceMatches(body.code_verifier, code.codeChallenge)) throw new OAuthError('invalid_grant', 'PKCE verification failed');
          if (body.resource !== undefined && body.resource !== code.resource) throw new OAuthError('invalid_target', 'Unknown resource');
          const used = await prisma.oAuthCode.updateMany({ where: { id: code.id, usedAt: null }, data: { usedAt: now } });
          if (used.count !== 1) throw new OAuthError('invalid_grant', 'Code already used');
          const integration = await liveIntegration(code.integrationId, code.tenantId);
          const { access, refresh } = await issueTokens({ family: code.id, clientId: client.id, integrationId: integration.id, tenantId: integration.tenantId, resource: code.resource });
          await writeAudit({ tenantId: integration.tenantId, integrationId: integration.id, action: 'oauth.token', statusCode: 200, ip, detail: { client: client.name } });
          return { access_token: access, token_type: 'Bearer', expires_in: ACCESS_TTL_S, refresh_token: refresh, scope: cleanScopes(parseJson(integration.scopes, [])).join(' ') };
        }

        if (body.grant_type === 'refresh_token') {
          const token = typeof body.refresh_token === 'string' && body.refresh_token.length <= 100 ? await prisma.oAuthToken.findUnique({ where: { tokenHash: hashKey(body.refresh_token) } }) : null;
          if (!token || token.kind !== 'refresh' || token.clientId !== client.id || token.revokedAt) throw new OAuthError('invalid_grant', 'Invalid refresh token');
          if (token.usedAt) {
            // A refresh token used twice was copied: the whole sign-in is withdrawn; the owner must approve again.
            await revokeFamily(token.family);
            await writeAudit({ tenantId: token.tenantId, integrationId: token.integrationId, action: 'oauth.refresh_reuse', statusCode: 400, ip, detail: { client: client.name } });
            throw new OAuthError('invalid_grant', 'Refresh token already used');
          }
          if (token.expiresAt <= now) throw new OAuthError('invalid_grant', 'Refresh token expired');
          if (body.resource !== undefined && body.resource !== token.resource) throw new OAuthError('invalid_target', 'Unknown resource');
          const used = await prisma.oAuthToken.updateMany({ where: { id: token.id, usedAt: null, revokedAt: null }, data: { usedAt: now } });
          if (used.count !== 1) throw new OAuthError('invalid_grant', 'Refresh token already used');
          const integration = await liveIntegration(token.integrationId, token.tenantId);
          const { access, refresh } = await issueTokens({ family: token.family, clientId: client.id, integrationId: integration.id, tenantId: integration.tenantId, resource: token.resource });
          await writeAudit({ tenantId: integration.tenantId, integrationId: integration.id, action: 'oauth.refresh', statusCode: 200, ip });
          return { access_token: access, token_type: 'Bearer', expires_in: ACCESS_TTL_S, refresh_token: refresh, scope: cleanScopes(parseJson(integration.scopes, [])).join(' ') };
        }

        throw new OAuthError('unsupported_grant_type', 'Unsupported grant_type');
      } catch (e) {
        if (e instanceof OAuthError) keyFailures.fail(`ip:${ip}`);
        throw e;
      }
    });
  });

  // The consent page (signed in to CaissePro, owner of a business that has the module).
  await app.register(async (r) => {
    authed(r);
    r.addHook('preHandler', async (req) => {
      if (!isOwner(req.auth.roles) || req.auth.sellerMode || req.auth.deviceId) throw forbidden('Réservé au propriétaire du compte', 'OWNER_REQUIRED');
      await assertModule(req.auth.tenantId);
    });

    /** What the consent page shows: which application, for which business, asking which permissions. */
    r.get('/oauth/authorize/info', async (req: Req<unknown, AuthorizeParams>) => {
      const { client, requested, q } = await checkRequest(req, req.query);
      const tenant = await prisma.tenant.findUnique({ where: { id: req.auth.tenantId }, select: { name: true } });
      const existing = await prisma.integration.findFirst({ where: { tenantId: req.auth.tenantId, oauthClientId: client.id, status: 'active' } });
      return ok({
        client: { name: client.name, redirectHost: new URL(q.redirect_uri).host },
        business: tenant?.name ?? '',
        scopes: SCOPES,
        defaultScopes: DEFAULT_SCOPES,
        requestedScopes: requested,
        currentScopes: existing ? cleanScopes(parseJson(existing.scopes, [])) : null,
      });
    });

    /** The owner approves: an integration (one per connected client) and a one-time code for ChatGPT. */
    r.post('/oauth/authorize', async (req: Req<AuthorizeParams & { scopes?: string[] }>) => {
      const { q, client, resource } = await checkRequest(req, req.body);
      const scopes = cleanScopes((req.body as any)?.scopes);
      if (!scopes.length) throw badRequest('Choisissez au moins une permission');
      const tenantId = req.auth.tenantId;
      const userId = req.auth.impersonatorId ?? req.auth.userId;
      let integration = await prisma.integration.findFirst({ where: { tenantId, oauthClientId: client.id, status: 'active' } });
      if (integration) {
        integration = await prisma.integration.update({ where: { id: integration.id }, data: { scopes: JSON.stringify(scopes) } });
      } else {
        const MAX_ACTIVE = MAX_ACTIVE_INTEGRATIONS;
        if ((await prisma.integration.count({ where: { tenantId, status: 'active' } })) >= MAX_ACTIVE) throw conflict(`${MAX_ACTIVE} intégrations actives au plus : révoquez-en une`);
        integration = await prisma.integration.create({
          data: { tenantId, name: client.name.slice(0, 80), provider: 'chatgpt', scopes: JSON.stringify(scopes), keyPrefix: 'oauth', keyHash: null, oauthClientId: client.id, createdById: req.auth.userId },
        });
      }
      const code = newSecret();
      const row = await prisma.oAuthCode.create({
        data: {
          codeHash: hashKey(code),
          clientId: client.id,
          integrationId: integration.id,
          tenantId,
          redirectUri: q.redirect_uri,
          codeChallenge: q.code_challenge,
          resource,
          expiresAt: new Date(Date.now() + CODE_TTL_S * 1000),
        },
      });
      await writeAudit({ tenantId, integrationId: integration.id, action: 'oauth.authorize', statusCode: 200, userId, ip: clientIp(req), entityId: row.id, detail: { client: client.name, scopes } });
      return ok({ redirectUrl: back(req, q.redirect_uri, { code, state: q.state }) });
    });

    /** The owner refuses: ChatGPT is told so (access_denied); nothing is created. */
    r.post('/oauth/authorize/deny', async (req: Req<AuthorizeParams>) => {
      const { q } = await checkRequest(req, req.body);
      return ok({ redirectUrl: back(req, q.redirect_uri, { error: 'access_denied', state: q.state }) });
    });
  });
}
