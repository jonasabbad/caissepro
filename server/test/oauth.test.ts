import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { createHash, randomBytes } from 'node:crypto';
import { prisma } from '../src/lib/prisma.js';
import { callLimiter, dailyWriteLimiter, keyFailures, writeLimiter } from '../src/lib/integrations.js';
import { registerLimiter } from '../src/lib/oauth.js';
import { getApp, newTenant } from './helpers.js';

/**
 * AI integrations by OAuth sign-in (ChatGPT MCP connectors): only ChatGPT's return addresses, only the owner of a
 * business that has the module can approve, PKCE, one-time codes, tokens valid on the MCP endpoint only, refresh
 * tokens replaced at each use, and revoking in the dashboard stops everything.
 */
const REDIRECT = 'https://chatgpt.com/connector_platform_oauth_redirect';
const previous = { tenants: process.env.AI_INTEGRATIONS_TENANTS, redirects: process.env.AI_INTEGRATIONS_OAUTH_REDIRECTS };
afterAll(() => {
  process.env.AI_INTEGRATIONS_TENANTS = previous.tenants;
  process.env.AI_INTEGRATIONS_OAUTH_REDIRECTS = previous.redirects;
});
beforeEach(() => {
  delete process.env.AI_INTEGRATIONS_OAUTH_REDIRECTS;
  for (const l of [callLimiter, writeLimiter, dailyWriteLimiter, keyFailures, registerLimiter]) l.clear();
});

async function raw(method: 'GET' | 'POST', url: string, opts: { json?: unknown; form?: Record<string, string>; headers?: Record<string, string> } = {}) {
  const app = await getApp();
  const res = await app.inject({
    method,
    url,
    headers: { ...(opts.form && { 'content-type': 'application/x-www-form-urlencoded' }), ...opts.headers },
    ...(opts.json !== undefined && { payload: opts.json as any }),
    ...(opts.form && { payload: new URLSearchParams(opts.form).toString() }),
  });
  let body: any = null;
  try {
    body = res.json();
  } catch {
    body = res.body;
  }
  return { status: res.statusCode, body, headers: res.headers };
}

const pkce = () => {
  const verifier = randomBytes(32).toString('base64url');
  return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') };
};
const register = (json: unknown = { redirect_uris: [REDIRECT], client_name: 'ChatGPT Atlas' }) => raw('POST', '/api/v1/oauth/register', { json });
const token = (form: Record<string, string>, headers?: Record<string, string>) => raw('POST', '/api/v1/oauth/token', { form, headers });
const mcp = (accessToken: string, method: string, params?: unknown) =>
  raw('POST', '/api/v1/integration/mcp', { json: { jsonrpc: '2.0', id: 1, method, ...(params !== undefined && { params }) }, headers: { authorization: `Bearer ${accessToken}` } });

async function setup(opts: { enable?: boolean; roles?: string[] } = {}) {
  const t = await newTenant(opts.roles ? { roles: opts.roles } : {});
  process.env.AI_INTEGRATIONS_TENANTS = opts.enable === false ? 'someone-else' : `other-shop,${t.tenant.slug}`;
  const resource = (await raw('GET', '/.well-known/oauth-protected-resource')).body?.resource as string;
  const client = (await register()).body;
  const p = pkce();
  const params = (over: Record<string, string> = {}) => ({
    response_type: 'code',
    client_id: client.client_id,
    redirect_uri: REDIRECT,
    code_challenge: p.challenge,
    code_challenge_method: 'S256',
    state: 'st-123',
    scope: 'products:read brands:read products:create',
    resource,
    ...over,
  });
  const approve = async (scopes = ['products:read', 'brands:read', 'categories:read', 'products:create', 'images:write'], over: Record<string, string> = {}) => {
    const r = await t.api.post('/oauth/authorize', { ...params(over), scopes });
    const url = r.body?.data?.redirectUrl ? new URL(r.body.data.redirectUrl) : null;
    return { res: r, url, code: url?.searchParams.get('code') ?? '' };
  };
  const exchange = (code: string, verifier = p.verifier) => token({ grant_type: 'authorization_code', code, redirect_uri: REDIRECT, client_id: client.client_id, code_verifier: verifier, resource });
  const signIn = async (scopes?: string[]) => {
    const { code } = await approve(scopes);
    const r = await exchange(code);
    return { access: r.body.access_token as string, refresh: r.body.refresh_token as string, res: r };
  };
  return { ...t, resource, client, pkce: p, params, approve, exchange, signIn };
}

describe('OAuth for AI integrations: discovery', () => {
  it('no discovery while the module is off everywhere; the documents ChatGPT needs once it is on', async () => {
    process.env.AI_INTEGRATIONS_TENANTS = '';
    expect((await raw('GET', '/.well-known/oauth-protected-resource')).status).toBe(404);
    expect((await raw('GET', '/.well-known/oauth-authorization-server')).status).toBe(404);
    expect((await register()).status).toBe(404);

    process.env.AI_INTEGRATIONS_TENANTS = 'some-shop';
    const pr = await raw('GET', '/.well-known/oauth-protected-resource/api/v1/integration/mcp');
    expect(pr.status).toBe(200);
    expect(pr.body.resource).toMatch(/\/api\/v1\/integration\/mcp$/);
    const as = await raw('GET', '/.well-known/oauth-authorization-server');
    expect(as.body.issuer).toBe(pr.body.authorization_servers[0]);
    expect(as.body.code_challenge_methods_supported).toEqual(['S256']);
    expect(as.body.authorization_endpoint).toBe(`${as.body.issuer}/oauth/authorize`);
    expect(as.body.registration_endpoint).toBe(`${as.body.issuer}/api/v1/oauth/register`);
    expect(as.body.grant_types_supported).toEqual(['authorization_code', 'refresh_token']);

    // The MCP endpoint, called with no token, points to that document.
    const r = await raw('POST', '/api/v1/integration/mcp', { json: { jsonrpc: '2.0', id: 1, method: 'tools/list' } });
    expect(r.status).toBe(401);
    expect(r.headers['www-authenticate']).toContain('resource_metadata="');
    expect(r.headers['www-authenticate']).toContain('/.well-known/oauth-protected-resource/api/v1/integration/mcp');
  });
});

describe('OAuth for AI integrations: public addresses', () => {
  it('are https behind the host proxy, whatever protocol the app itself sees', async () => {
    process.env.AI_INTEGRATIONS_TENANTS = 'some-shop';
    const headers = { host: 'shop.example.ma' };
    expect((await raw('GET', '/.well-known/oauth-protected-resource', { headers })).body.resource).toBe('https://shop.example.ma/api/v1/integration/mcp');
    expect((await raw('GET', '/.well-known/oauth-authorization-server', { headers })).body.issuer).toBe('https://shop.example.ma');
    const local = await raw('GET', '/.well-known/oauth-authorization-server', { headers: { host: 'localhost:3002' } });
    expect(local.body.issuer).toBe('http://localhost:3002');
  });
});

describe('OAuth for AI integrations: client registration', () => {
  it('only ChatGPT return addresses; a client secret only when asked for', async () => {
    process.env.AI_INTEGRATIONS_TENANTS = 'some-shop';
    for (const bad of ['https://evil.example/cb', 'http://chatgpt.com/connector_platform_oauth_redirect', 'https://chatgpt.com.evil.example/connector_platform_oauth_redirect', 'https://chatgpt.com/connector/oauth/../x', 'https://chatgpt.com/connector/oauth/'])
      expect((await register({ redirect_uris: [bad] })).body.error).toBe('invalid_redirect_uri');
    expect((await register({ client_name: 'x' })).body.error).toBe('invalid_client_metadata');
    expect((await register({ redirect_uris: [REDIRECT], grant_types: ['client_credentials'] })).body.error).toBe('invalid_client_metadata');

    const ok = await register({ redirect_uris: [REDIRECT, 'https://chatgpt.com/connector/oauth/abc_123'], client_name: 'ChatGPT' });
    expect(ok.status).toBe(201);
    expect(ok.body.token_endpoint_auth_method).toBe('none');
    expect(ok.body.client_secret).toBeUndefined();
    expect(ok.headers['cache-control']).toBe('no-store');

    const secret = await register({ redirect_uris: [REDIRECT], token_endpoint_auth_method: 'client_secret_basic' });
    expect(secret.body.client_secret).toMatch(/^[A-Za-z0-9_-]{40,}$/);
    const stored = await prisma.oAuthClient.findUnique({ where: { id: secret.body.client_id } });
    expect(stored?.clientSecretHash).not.toBe(secret.body.client_secret);
  });

  it('registrations are limited per address', async () => {
    process.env.AI_INTEGRATIONS_TENANTS = 'some-shop';
    for (let i = 0; i < 20; i++) expect((await register()).status).toBe(201);
    const r = await register();
    expect(r.status).toBe(429);
    expect(r.headers['retry-after']).toBeTruthy();
  });
});

describe('OAuth for AI integrations: consent', () => {
  it('the owner sees which application asks for which permissions, approves, and the dashboard lists it', async () => {
    const s = await setup();
    const info = await s.api.get(`/oauth/authorize/info?${new URLSearchParams(s.params())}`);
    expect(info.status).toBe(200);
    expect(info.body.data.client).toEqual({ name: 'ChatGPT Atlas', redirectHost: 'chatgpt.com' });
    expect(info.body.data.requestedScopes).toEqual(['products:read', 'brands:read', 'products:create']);
    expect(info.body.data.currentScopes).toBeNull();

    const { url, code } = await s.approve(['products:read', 'brands:read']);
    expect(url!.origin + url!.pathname).toBe(REDIRECT);
    expect(url!.searchParams.get('state')).toBe('st-123');
    expect(url!.searchParams.get('iss')).toBeTruthy();
    expect(code.length).toBeGreaterThan(40);

    const list = await s.api.get('/integrations');
    const row = list.body.data.integrations.find((i: any) => i.auth === 'oauth');
    expect(row).toMatchObject({ name: 'ChatGPT Atlas', scopes: ['products:read', 'brands:read'], status: 'active', keyPrefix: 'oauth' });
    expect((await s.api.post(`/integrations/${row.id}/rotate`)).status).toBe(400);

    // Approving again (reconnecting) updates the same integration instead of adding one.
    await s.approve(['products:read']);
    const again = (await s.api.get('/integrations')).body.data.integrations.filter((i: any) => i.auth === 'oauth');
    expect(again).toHaveLength(1);
    expect(again[0].scopes).toEqual(['products:read']);
    const audit = await prisma.integrationAuditLog.findMany({ where: { integrationId: row.id, action: 'oauth.authorize' } });
    expect(audit).toHaveLength(2);
    expect(audit[0].userId).toBeTruthy();
  });

  it('refusing sends ChatGPT access_denied and creates nothing', async () => {
    const s = await setup();
    const r = await s.api.post('/oauth/authorize/deny', s.params());
    const url = new URL(r.body.data.redirectUrl);
    expect(url.searchParams.get('error')).toBe('access_denied');
    expect(url.searchParams.get('state')).toBe('st-123');
    expect(await prisma.integration.count({ where: { tenantId: s.tenant.id } })).toBe(0);
  });

  it('only for the owner of a business that has the module; the request must be exact', async () => {
    const off = await setup({ enable: false });
    // The module is on for another business only: discovery works, but this owner cannot approve anything.
    process.env.AI_INTEGRATIONS_TENANTS = 'someone-else';
    expect((await off.api.get(`/oauth/authorize/info?${new URLSearchParams(off.params())}`)).status).toBe(404);
    expect((await off.api.post('/oauth/authorize', { ...off.params(), scopes: ['products:read'] })).status).toBe(404);

    const manager = await setup({ roles: ['manager'] });
    expect((await manager.api.post('/oauth/authorize', { ...manager.params(), scopes: ['products:read'] })).status).toBe(403);

    const s = await setup();
    const bad = async (over: Record<string, string>) => (await s.api.post('/oauth/authorize', { ...s.params(over), scopes: ['products:read'] })).status;
    expect(await bad({ redirect_uri: 'https://chatgpt.com/connector/oauth/other' })).toBe(400); // not registered by this client
    expect(await bad({ code_challenge_method: 'plain' })).toBe(400);
    expect(await bad({ resource: 'https://elsewhere.example/mcp' })).toBe(400);
    expect(await bad({ response_type: 'token' })).toBe(400);
    expect(await bad({ client_id: '00000000-0000-0000-0000-000000000000' })).toBe(400);
    expect((await s.api.post('/oauth/authorize', { ...s.params(), scopes: [] })).status).toBe(400);
    // No session at all.
    expect((await raw('POST', '/api/v1/oauth/authorize', { json: { ...s.params(), scopes: ['products:read'] } })).status).toBe(401);
  });
});

describe('OAuth for AI integrations: tokens', () => {
  it('code + PKCE gives tokens that work on the MCP endpoint only, with the approved permissions', async () => {
    const s = await setup();
    const { access, refresh, res } = await s.signIn(['products:read', 'brands:read']);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ token_type: 'Bearer', expires_in: 3600, scope: 'products:read brands:read' });
    expect(access).toMatch(/^cpa_/);
    expect(refresh).toMatch(/^cpr_/);
    expect(res.headers['cache-control']).toBe('no-store');

    const tools = await mcp(access, 'tools/list');
    expect(tools.status).toBe(200);
    const names = tools.body.result.tools.map((t: any) => t.name);
    expect(names).toContain('list_products');
    expect(names).not.toContain('create_product');
    // The same token is refused by the REST API and by the rest of CaissePro.
    expect((await raw('GET', '/api/v1/integration/products', { headers: { authorization: `Bearer ${access}` } })).status).toBe(401);
    expect((await raw('GET', '/api/v1/products', { headers: { authorization: `Bearer ${access}` } })).status).toBe(401);

    // A change of permissions in the dashboard applies to the next call.
    const id = (await s.api.get('/integrations')).body.data.integrations[0].id;
    await s.api.put(`/integrations/${id}`, { scopes: ['products:read', 'products:create'] });
    expect((await mcp(access, 'tools/list')).body.result.tools.map((t: any) => t.name)).toContain('create_product');

    // Only hashes are stored.
    expect(await prisma.oAuthToken.count({ where: { tokenHash: access } })).toBe(0);
  });

  it('a wrong verifier, another client, a used or expired code are refused; a code used twice withdraws its tokens', async () => {
    const s = await setup();
    const { code } = await s.approve();
    expect((await s.exchange(code, pkce().verifier)).body.error).toBe('invalid_grant');
    const other = (await register()).body.client_id;
    expect((await token({ grant_type: 'authorization_code', code, redirect_uri: REDIRECT, client_id: other, code_verifier: s.pkce.verifier })).body.error).toBe('invalid_grant');

    const first = await s.exchange(code);
    expect(first.status).toBe(200);
    expect((await mcp(first.body.access_token, 'ping')).status).toBe(200);
    const replay = await s.exchange(code);
    expect(replay.body.error).toBe('invalid_grant');
    expect((await mcp(first.body.access_token, 'ping')).status).toBe(401);

    const late = await s.approve();
    await prisma.oAuthCode.updateMany({ where: { tenantId: s.tenant.id, usedAt: null }, data: { expiresAt: new Date(Date.now() - 1000) } });
    expect((await s.exchange(late.code)).body.error).toBe('invalid_grant');
    expect((await token({ grant_type: 'password', client_id: s.client.client_id })).body.error).toBe('unsupported_grant_type');
    expect((await token({ grant_type: 'authorization_code', code: 'x', client_id: 'nope' })).status).toBe(401);
  });

  it('refresh tokens are replaced at each use; one used twice withdraws the whole sign-in', async () => {
    const s = await setup();
    const { refresh } = await s.signIn();
    const next = await token({ grant_type: 'refresh_token', refresh_token: refresh, client_id: s.client.client_id });
    expect(next.status).toBe(200);
    expect(next.body.refresh_token).not.toBe(refresh);
    expect((await mcp(next.body.access_token, 'ping')).status).toBe(200);

    const stolen = await token({ grant_type: 'refresh_token', refresh_token: refresh, client_id: s.client.client_id });
    expect(stolen.body.error).toBe('invalid_grant');
    expect((await mcp(next.body.access_token, 'ping')).status).toBe(401);
    expect((await token({ grant_type: 'refresh_token', refresh_token: next.body.refresh_token, client_id: s.client.client_id })).body.error).toBe('invalid_grant');
    expect(await prisma.integrationAuditLog.count({ where: { tenantId: s.tenant.id, action: 'oauth.refresh_reuse' } })).toBe(1);
  });

  it('revoking in the dashboard, or taking the business off the list, stops the tokens', async () => {
    const s = await setup();
    const { access, refresh } = await s.signIn();
    const id = (await s.api.get('/integrations')).body.data.integrations[0].id;
    await s.api.post(`/integrations/${id}/revoke`);
    expect((await mcp(access, 'ping')).status).toBe(401);
    expect((await token({ grant_type: 'refresh_token', refresh_token: refresh, client_id: s.client.client_id })).body.error).toBe('invalid_grant');

    const s2 = await setup();
    const t2 = await s2.signIn();
    process.env.AI_INTEGRATIONS_TENANTS = 'someone-else';
    expect((await mcp(t2.access, 'ping')).status).toBe(404);
    process.env.AI_INTEGRATIONS_TENANTS = 'someone-else,x';
    expect((await token({ grant_type: 'refresh_token', refresh_token: t2.refresh, client_id: s2.client.client_id })).body.error).toBe('invalid_grant');
  });

  it('a client registered with a secret must send it', async () => {
    const s = await setup();
    const c = (await register({ redirect_uris: [REDIRECT], token_endpoint_auth_method: 'client_secret_post' })).body;
    const { code } = await s.approve(undefined, { client_id: c.client_id });
    const base = { grant_type: 'authorization_code', code, redirect_uri: REDIRECT, client_id: c.client_id, code_verifier: s.pkce.verifier };
    expect((await token({ ...base, client_secret: 'wrong' })).status).toBe(401);
    expect((await token(base)).status).toBe(401);
    const basic = Buffer.from(`${c.client_id}:${c.client_secret}`).toString('base64');
    const ok = await token({ grant_type: 'authorization_code', code, redirect_uri: REDIRECT, code_verifier: s.pkce.verifier }, { authorization: `Basic ${basic}` });
    expect(ok.status).toBe(200);
  });
});
