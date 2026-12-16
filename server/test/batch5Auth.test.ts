// Batch 5: sign-in and sessions (CP-13, H-05, CP-30, H-06, CP-17, CP-38, CP-39). Invented data, local test database.
import { beforeEach, describe, expect, it } from 'vitest';
import bcrypt from 'bcryptjs';
import { client, getApp, newTenant } from './helpers.js';
import { prisma } from '../src/lib/prisma.js';
import { accountFailures, ipFailures, tokenFailures } from '../src/lib/rateLimit.js';
import { secretProblems } from '../src/env.js';
import { demoSeedProblem } from '../src/lib/demoSeed.js';

beforeEach(() => {
  accountFailures.clear();
  ipFailures.clear();
  tokenFailures.clear();
});

async function login(email: string, password: string) {
  const app = await getApp();
  const res = await app.inject({ method: 'POST', url: '/api/v1/auth/login', payload: { email, password } });
  return { status: res.statusCode, body: res.json() };
}

async function refresh(refreshToken: string) {
  const app = await getApp();
  const res = await app.inject({ method: 'POST', url: '/api/v1/auth/refresh', payload: { refreshToken } });
  return { status: res.statusCode, body: res.json() };
}

/** A second account in the same business, signed in; returns its email, password and client. */
async function cashier(t: Awaited<ReturnType<typeof newTenant>>) {
  const email = `cash-${Math.random().toString(36).slice(2, 8)}@test.local`;
  const password = 'Kx9-mP2q-Lw7';
  const created = await t.api.post('/users', { email, password, firstName: 'C', lastName: 'K', roles: ['cashier'] });
  expect(created.status).toBe(201);
  const s = await login(email, password);
  expect(s.status).toBe(200);
  const app = await getApp();
  return { email, password, id: created.body.data.user.id as string, tokens: s.body.data.tokens, api: client(app, s.body.data.tokens.accessToken) };
}

describe('CP-13: a password or role change closes every open session', () => {
  it('changing your own password ends the other sessions at once; this device gets new tokens', async () => {
    const t = await newTenant();
    const other = client(await getApp(), (await login(t.user.email, 'secret123')).body.data.tokens.accessToken);
    expect((await other.get('/auth/me')).status).toBe(200);
    const res = await t.api.post('/settings/change-password', { currentPassword: 'secret123', newPassword: 'Nouveau-Mot-2026' });
    expect(res.status).toBe(200);
    expect((await other.get('/auth/me')).status).toBe(401);
    expect((await t.api.get('/auth/me')).status).toBe(401);
    const fresh = client(await getApp(), res.body.data.tokens.accessToken);
    expect((await fresh.get('/auth/me')).status).toBe(200);
  });

  it('a new password set by the owner ends the account’s open session', async () => {
    const t = await newTenant();
    const c = await cashier(t);
    expect((await c.api.get('/auth/me')).status).toBe(200);
    expect((await t.api.put(`/users/${c.id}`, { password: 'Autre-Mot-2026' })).status).toBe(200);
    expect((await c.api.get('/auth/me')).status).toBe(401);
  });

  it('a role change ends the account’s open session', async () => {
    const t = await newTenant();
    const c = await cashier(t);
    expect((await t.api.put(`/users/${c.id}`, { roles: ['manager'] })).status).toBe(200);
    expect((await c.api.get('/auth/me')).status).toBe(401);
    expect((await refresh(c.tokens.refreshToken)).status).toBe(401);
  });

  it('signing out ends the access token too, not only the refresh token', async () => {
    const t = await newTenant();
    const c = await cashier(t);
    expect((await c.api.post('/auth/logout')).status).toBe(200);
    expect((await c.api.get('/auth/me')).status).toBe(401);
  });
});

describe('H-05: a refresh token works once', () => {
  it('used again, it is refused and every session of the account is closed', async () => {
    const t = await newTenant();
    const c = await cashier(t);
    const first = await refresh(c.tokens.refreshToken);
    expect(first.status).toBe(200);
    expect((await refresh(c.tokens.refreshToken)).status).toBe(401);
    // The session that came from the first use is closed too: the token may have been stolen.
    const next = client(await getApp(), first.body.data.tokens.accessToken);
    expect((await next.get('/auth/me')).status).toBe(401);
    expect((await refresh(first.body.data.tokens.refreshToken)).status).toBe(401);
  });

  it('two uses at the same moment: only one succeeds', async () => {
    const t = await newTenant();
    const c = await cashier(t);
    const both = await Promise.all([refresh(c.tokens.refreshToken), refresh(c.tokens.refreshToken)]);
    expect(both.filter((r) => r.status === 200).length).toBeLessThanOrEqual(1);
  });
});

describe('CP-30: one password rule everywhere', () => {
  const weak = ['court12', 'Abcdef123', 'password123', 'azertyuiop', '1234567890'];
  it('new accounts: under 10 characters or very common is refused', async () => {
    const t = await newTenant();
    for (const password of weak) {
      const res = await t.api.post('/users', { email: `w-${password}@test.local`, password, firstName: 'W', lastName: 'K', roles: ['cashier'] });
      expect(res.status, password).toBe(400);
    }
    const okRes = await t.api.post('/users', { email: 'strong@x-test.local', password: 'Kx9-mP2q-Lw7', firstName: 'S', lastName: 'K', roles: ['cashier'] });
    expect(okRes.status).toBe(201);
  });

  it('own password change and seller accounts follow the same rule', async () => {
    const t = await newTenant();
    expect((await t.api.post('/settings/change-password', { currentPassword: 'secret123', newPassword: 'password123' })).status).toBe(400);
    expect((await t.api.post('/settings/change-password', { currentPassword: 'secret123', newPassword: 'court' })).status).toBe(400);
    const seller = await t.api.post('/sellers', { firstName: 'Vendeur', lastName: 'Un', account: { email: 'v1@x-test.local', password: 'azertyuiop' } });
    expect(seller.status).toBe(400);
  });

  it('an existing short password keeps working', async () => {
    const t = await newTenant(); // its password is 9 characters, set before the rule
    expect((await login(t.user.email, 'secret123')).status).toBe(200);
  });
});

describe('H-06: sign-in does not reveal which emails exist, and a lock is shown to the admin', () => {
  it('an unknown email costs the same password work as a wrong password', async () => {
    const t = await newTenant();
    await prisma.user.update({ where: { id: t.user.id }, data: { passwordHash: await bcrypt.hash('secret123', 10) } });
    const time = async (email: string) => {
      const s = performance.now();
      await login(email, 'wrong-password');
      return performance.now() - s;
    };
    const known: number[] = [];
    const unknown: number[] = [];
    for (let i = 0; i < 3; i++) {
      known.push(await time(t.user.email));
      unknown.push(await time(`nobody-${i}@invalid.test`));
    }
    const median = (a: number[]) => a.sort((x, y) => x - y)[1];
    expect(median(unknown)).toBeGreaterThan(median(known) * 0.5);
  });

  it('a locked account appears for the business admin', async () => {
    const t = await newTenant();
    const c = await cashier(t);
    for (let i = 0; i < 10; i++) await login(c.email, 'wrong-password');
    expect((await login(c.email, c.password)).status).toBe(429);
    const me = await t.api.get('/auth/me');
    expect(me.body.data.user.lockedAccounts.map((a: { email: string }) => a.email)).toContain(c.email);
    // The cashier does not see the list.
    accountFailures.clear();
    const c2 = await login(c.email, c.password);
    expect(c2.body.data.user.lockedAccounts).toBeUndefined();
  });
});

describe('CP-17: an expired or suspended business is checked on every request', () => {
  it('expired: reading works, changes are refused, renewing stays possible', async () => {
    const t = await newTenant({ plan: 'professionnel' });
    await prisma.tenant.update({ where: { id: t.tenant.id }, data: { subscriptionExpiresAt: new Date(Date.now() - 86400_000) } });
    expect((await t.api.get('/products')).status).toBe(200);
    const create = await t.api.post('/products', { name: 'Coque', retailPrice: 50, costPrice: 20 });
    expect(create.status).toBe(403);
    expect(create.body.error).toBe('SUBSCRIPTION_EXPIRED');
    expect((await t.api.get('/subscriptions/status')).status).toBe(200);
    expect((await t.api.get('/auth/me')).status).toBe(200);
    expect((await t.api.post('/auth/logout')).status).toBe(200);
  });

  it('status "expired" set by the platform counts too, even with a later date', async () => {
    const t = await newTenant();
    await prisma.tenant.update({ where: { id: t.tenant.id }, data: { status: 'expired' } });
    expect((await t.api.post('/products', { name: 'Coque', retailPrice: 50, costPrice: 20 })).status).toBe(403);
  });

  it('suspended: only the account and the notice', async () => {
    const t = await newTenant();
    await prisma.tenant.update({ where: { id: t.tenant.id }, data: { status: 'suspended' } });
    const list = await t.api.get('/products');
    expect(list.status).toBe(403);
    expect(list.body.error).toBe('SUBSCRIPTION_BLOCKED');
    expect((await t.api.get('/auth/me')).status).toBe(200);
    expect((await t.api.get('/subscriptions/status')).status).toBe(200);
  });

  it('same rule as the web app: a lifetime plan, no plan, or no end date is never expired', async () => {
    const life = await newTenant({ plan: 'lifetime' });
    await prisma.tenant.update({ where: { id: life.tenant.id }, data: { subscriptionExpiresAt: new Date(Date.now() - 86400_000) } });
    expect((await life.api.post('/products', { name: 'Coque', retailPrice: 50, costPrice: 20 })).status).toBe(200);
    const noPlan = await newTenant();
    await prisma.tenant.update({ where: { id: noPlan.tenant.id }, data: { subscriptionExpiresAt: new Date(Date.now() - 86400_000) } });
    expect((await noPlan.api.post('/products', { name: 'Coque', retailPrice: 50, costPrice: 20 })).status).toBe(200);
  });

  it('cancelled is treated like suspended, as in the web app', async () => {
    const t = await newTenant();
    await prisma.tenant.update({ where: { id: t.tenant.id }, data: { status: 'cancelled' } });
    expect((await t.api.get('/products')).status).toBe(403);
    expect((await t.api.get('/subscriptions/plans')).status).toBe(200);
  });

  it('no end date (first-start business) is never expired', async () => {
    const t = await newTenant();
    await prisma.tenant.update({ where: { id: t.tenant.id }, data: { subscriptionExpiresAt: null } });
    expect((await t.api.post('/products', { name: 'Coque', retailPrice: 50, costPrice: 20 })).status).toBe(200);
  });
});

describe('CP-38: no public fallback secret', () => {
  it('outside tests, a missing secret stops the start', () => {
    expect(secretProblems({ NODE_ENV: 'development' }).length).toBeGreaterThan(0);
    expect(secretProblems({}).length).toBeGreaterThan(0);
    expect(secretProblems({ NODE_ENV: 'test' })).toEqual([]);
  });
  it('production refuses short or example values; development only warns', () => {
    const good = 'x'.repeat(40);
    expect(secretProblems({ NODE_ENV: 'production', JWT_SECRET: 'change-me-please-change-me-please-xx', JWT_REFRESH_SECRET: good }).length).toBe(1);
    expect(secretProblems({ NODE_ENV: 'production', JWT_SECRET: good, JWT_REFRESH_SECRET: good })).toEqual([]);
    expect(secretProblems({ NODE_ENV: 'development', JWT_SECRET: 'short', JWT_REFRESH_SECRET: 'short' })).toEqual([]);
  });
});

describe('CP-39: the demo set-up never runs on a real installation', () => {
  it('refuses in production, and without the explicit flag', () => {
    expect(demoSeedProblem({ NODE_ENV: 'production', ALLOW_DEMO_SEED: '1' })).toBeTruthy();
    expect(demoSeedProblem({ NODE_ENV: 'development' })).toBeTruthy();
    expect(demoSeedProblem({ NODE_ENV: 'development', ALLOW_DEMO_SEED: '1' })).toBeNull();
  });
});
