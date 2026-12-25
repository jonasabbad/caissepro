import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import type { FastifyRequest } from 'fastify';
import { prisma } from './prisma.js';
import { HttpError } from './errors.js';
import { FailureLimiter } from './rateLimit.js';
import { SCOPES, publicBaseUrl, hashKey } from './integrations.js';

/**
 * AI integrations by OAuth 2.1 sign-in, for assistants that cannot send an API key (ChatGPT's MCP connectors).
 *
 * 1. ChatGPT reads the discovery documents (/.well-known/…) and registers itself (dynamic client registration).
 *    Only return addresses on the allow-list are accepted (ChatGPT's own, by default).
 * 2. The owner of a business that has the module (AI_INTEGRATIONS_TENANTS) signs in to CaissePro, sees which
 *    permissions are asked and approves them. That creates (or updates) an integration in Settings › AI integrations.
 * 3. ChatGPT exchanges the one-time code (PKCE S256) for an access token (1 hour, MCP endpoint only) and a refresh
 *    token (30 days, replaced at each use). Revoking the integration in the dashboard stops every token at once.
 *
 * The permissions of the integration are read at each call, so a change in the dashboard applies immediately.
 */

export const ACCESS_PREFIX = 'cpa_';
export const REFRESH_PREFIX = 'cpr_';
export const ACCESS_TTL_S = 3600;
export const REFRESH_TTL_S = 30 * 86400;
export const CODE_TTL_S = 600;

const MIN = 60_000;
/** Client registrations per address (they grant nothing, but are stored). */
export const registerLimiter = new FailureLimiter(20, 60 * MIN);

export const MCP_PATH = '/api/v1/integration/mcp';
export const mcpResource = (req: FastifyRequest) => `${publicBaseUrl(req)}${MCP_PATH}`;
export const resourceMetadataUrl = (req: FastifyRequest) => `${publicBaseUrl(req)}/.well-known/oauth-protected-resource${MCP_PATH}`;

/** The module is switched on for at least one business (otherwise the OAuth addresses answer 404). */
export const oauthAvailable = () => !!(process.env.AI_INTEGRATIONS_TENANTS ?? '').trim();

// ─── Return addresses ───────────────────────────────────────────────────────
/**
 * ChatGPT's return addresses (its OAuth documentation). AI_INTEGRATIONS_OAUTH_REDIRECTS replaces the list
 * (comma separated); an entry ending in * accepts one more path segment of letters, digits, - and _.
 */
const DEFAULT_REDIRECTS = ['https://chatgpt.com/connector_platform_oauth_redirect', 'https://chatgpt.com/connector/oauth/*'];
function redirectAllowList() {
  const env = (process.env.AI_INTEGRATIONS_OAUTH_REDIRECTS ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  return env.length ? env : DEFAULT_REDIRECTS;
}
export function isAllowedRedirect(uri: unknown): uri is string {
  if (typeof uri !== 'string' || uri.length > 500) return false;
  let u: URL;
  try {
    u = new URL(uri);
  } catch {
    return false;
  }
  if (u.username || u.password || u.hash) return false;
  const local = u.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(u.hostname);
  if (u.protocol !== 'https:' && !local) return false;
  return redirectAllowList().some((entry) => {
    if (!entry.endsWith('*')) return uri === entry;
    const head = entry.slice(0, -1);
    return uri.startsWith(head) && /^[A-Za-z0-9_-]{1,200}$/.test(uri.slice(head.length));
  });
}

// ─── Secrets ────────────────────────────────────────────────────────────────
export const newSecret = (prefix = '') => prefix + randomBytes(32).toString('base64url');
export const sameHash = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

/** PKCE: BASE64URL(SHA256(verifier)) must equal the challenge sent with the authorization request. */
export function pkceMatches(verifier: unknown, challenge: string) {
  if (typeof verifier !== 'string' || !/^[A-Za-z0-9._~-]{43,128}$/.test(verifier)) return false;
  return sameHash(createHash('sha256').update(verifier, 'ascii').digest('base64url'), challenge);
}

/** An access token and a refresh token for one sign-in (family = the authorization code it came from). */
export async function issueTokens(opts: { family: string; clientId: string; integrationId: string; tenantId: string; resource: string }) {
  const access = newSecret(ACCESS_PREFIX);
  const refresh = newSecret(REFRESH_PREFIX);
  const now = Date.now();
  await prisma.oAuthToken.createMany({
    data: [
      { id: randomUUID(), tokenHash: hashKey(access), kind: 'access', expiresAt: new Date(now + ACCESS_TTL_S * 1000), ...opts },
      { id: randomUUID(), tokenHash: hashKey(refresh), kind: 'refresh', expiresAt: new Date(now + REFRESH_TTL_S * 1000), ...opts },
    ],
  });
  return { access, refresh };
}

export const revokeFamily = (family: string) => prisma.oAuthToken.updateMany({ where: { family, revokedAt: null }, data: { revokedAt: new Date() } });
export const revokeIntegrationTokens = (integrationId: string) => prisma.oAuthToken.updateMany({ where: { integrationId, revokedAt: null }, data: { revokedAt: new Date() } });

/** An OAuth error in the token / registration format (RFC 6749 §5.2, RFC 7591 §3.2.2). */
export class OAuthError extends HttpError {
  constructor(
    public oauthCode: string,
    description: string,
    status = 400,
  ) {
    super(status, description, oauthCode);
  }
  override toJSON() {
    return { error: this.oauthCode, error_description: this.message } as any;
  }
}

// ─── Discovery ──────────────────────────────────────────────────────────────
export function protectedResourceMetadata(req: FastifyRequest) {
  return {
    resource: mcpResource(req),
    authorization_servers: [publicBaseUrl(req)],
    scopes_supported: [...SCOPES],
    bearer_methods_supported: ['header'],
    resource_name: 'CaissePro',
    resource_documentation: `${publicBaseUrl(req)}/api/v1/integration/openapi.json`,
  };
}

export function authorizationServerMetadata(req: FastifyRequest) {
  const base = publicBaseUrl(req);
  return {
    issuer: base,
    authorization_endpoint: `${base}/oauth/authorize`,
    token_endpoint: `${base}/api/v1/oauth/token`,
    registration_endpoint: `${base}/api/v1/oauth/register`,
    scopes_supported: [...SCOPES],
    response_types_supported: ['code'],
    response_modes_supported: ['query'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    token_endpoint_auth_methods_supported: ['none', 'client_secret_post', 'client_secret_basic'],
    code_challenge_methods_supported: ['S256'],
    authorization_response_iss_parameter_supported: true,
    service_documentation: `${base}/api/v1/integration/openapi.json`,
  };
}
