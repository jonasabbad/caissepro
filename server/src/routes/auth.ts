import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { prisma } from '../lib/prisma.js';
import {
  authenticate,
  issueTokens,
  revokeUserTokens,
  rotateRefreshToken,
  verifyPassword,
} from '../lib/auth.js';
import { badRequest, unauthorized } from '../lib/errors.js';
import { parseJson } from '../lib/serialize.js';
import { ok, type Req } from '../lib/route.js';
import { effectivePermissions, isOwner } from '../lib/permissions.js';
import { aiIntegrationsEnabled } from '../lib/integrations.js';
import type { Role } from '../lib/auth.js';
import { accountFailures, guarded, ipKey, tokenFailures } from '../lib/rateLimit.js';
import bcrypt from 'bcryptjs';

/** A bcrypt hash of a random value, same cost as real passwords: compared when the email is unknown. */
const DUMMY_HASH = bcrypt.hashSync(Math.random().toString(36), 10);

/** The user object returned by /auth/me: user fields merged with tenant/subscription flags. */
export async function buildProfile(userId: string) {
  const user = await prisma.user.findUniqueOrThrow({ where: { id: userId }, include: { tenant: true } });
  const t = user.tenant;
  const store = user.currentStoreId ? await prisma.store.findUnique({ where: { id: user.currentStoreId } }) : null;
  return {
    id: user.id,
    email: user.email,
    tenantId: user.tenantId,
    roles: parseJson<string[]>(user.roles, []),
    currentStoreId: user.currentStoreId,
    firstName: user.firstName,
    lastName: user.lastName,
    sellerMode: user.sellerMode,
    locale: user.locale,
    phone: user.phone,
    permissions: effectivePermissions({ roles: parseJson<Role[]>(user.roles, []), permissions: user.permissions }),
    // Set by the owner (Sellers page); without it the account has everything its role allows, as before.
    customPermissions: !!user.permissions,
    applyTva: t?.applyTva ?? false,
    activityType: t?.activityType ?? 'phone_seller',
    enabledModules: parseJson<string[]>(t?.enabledModules, ['core']),
    // Settings › AI integrations: the owner of a business named in AI_INTEGRATIONS_TENANTS.
    aiIntegrations: aiIntegrationsEnabled(t) && isOwner(parseJson<Role[]>(user.roles, [])),
    legalStatus: t?.legalStatus ?? null,
    // H-06, owner decision D7: accounts of the business whose sign-in was locked in the last day (admins only).
    lockedAccounts: parseJson<string[]>(user.roles, []).includes('admin') && user.tenantId
      ? (
          await prisma.user.findMany({
            where: { tenantId: user.tenantId, signInLockedAt: { gt: new Date(Date.now() - 86400_000) } },
            select: { email: true, firstName: true, lastName: true, signInLockedAt: true },
            orderBy: { signInLockedAt: 'desc' },
          })
        ).map((u) => ({ email: u.email, name: `${u.firstName} ${u.lastName}`.trim(), lockedAt: u.signInLockedAt!.toISOString() }))
      : undefined,
    tenantStatus: t?.status ?? null,
    subscriptionExpiresAt: t?.subscriptionExpiresAt?.toISOString() ?? null,
    subscriptionPlan: t?.plan ?? '',
    storeName: store?.name ?? t?.name ?? '',
  };
}

const loginSchema = z.object({
  email: z.string().trim().toLowerCase().email(),
  password: z.string().min(1),
  tenantSlug: z.string().optional(),
});

export default async function authRoutes(app: FastifyInstance) {
  app.post('/auth/login', async (req: Req<z.infer<typeof loginSchema>>) => {
    const parsed = loginSchema.safeParse(req.body);
    if (!parsed.success) throw unauthorized('Adresse email ou mot de passe invalide');
    const { email, password } = parsed.data;
    // Brute force: wrong passwords are counted per account and per address (lib/rateLimit.ts).
    const { value: user } = await guarded(req, email, async () => {
      const u = await prisma.user.findUnique({ where: { email } });
      // H-06: the same password work for an unknown email, so the answer time does not tell which emails exist.
      const good = (await verifyPassword(password, u?.passwordHash ?? DUMMY_HASH)) && !!u && u.isActive;
      return { ok: good, value: good ? u : null };
    });
    // H-06: the account is now locked for a while: the business admin sees it (D7).
    if (!user && accountFailures.locked(`acct:${email}`)) {
      await prisma.user.updateMany({ where: { email, OR: [{ signInLockedAt: null }, { signInLockedAt: { lt: new Date(Date.now() - 60_000) } }] }, data: { signInLockedAt: new Date() } });
    }
    if (!user) throw unauthorized('Adresse email ou mot de passe invalide');
    await prisma.user.update({ where: { id: user.id }, data: { lastLoginAt: new Date() } });
    const tokens = await issueTokens(user.id);
    return ok({ user: await buildProfile(user.id), tokens });
  });

  app.post('/auth/refresh', async (req: Req<{ refreshToken?: string }>) => {
    const token = req.body?.refreshToken;
    if (!token) throw badRequest('refreshToken requis');
    const ip = ipKey(req);
    if (ip) tokenFailures.check(ip);
    const { userId, tokens } = await rotateRefreshToken(token).catch((e) => {
      if (ip) tokenFailures.fail(ip);
      throw e;
    });
    return ok({ user: await buildProfile(userId), tokens });
  });

  app.register(async (r) => {
    r.addHook('preHandler', authenticate);

    r.get('/auth/me', async (req) => ok({ user: await buildProfile(req.auth.userId) }));

    r.post('/auth/logout', async (req) => {
      await revokeUserTokens(req.auth.userId);
      return ok({ loggedOut: true });
    });

    // Seller mode: lock the account so it can only sell; unlocking requires the password.
    r.post('/auth/lock', async (req) => {
      await prisma.user.update({ where: { id: req.auth.userId }, data: { sellerMode: true } });
      return ok({ sellerMode: true });
    });

    r.post('/auth/unlock', async (req: Req<{ password?: string }>) => {
      const user = await prisma.user.findUniqueOrThrow({ where: { id: req.auth.userId } });
      const { ok: good } = await guarded(req, user.email, async () => ({
        ok: !!req.body?.password && (await verifyPassword(req.body.password, user.passwordHash)),
        value: null,
      }));
      if (!good) throw unauthorized('Mot de passe incorrect');
      await prisma.user.update({ where: { id: user.id }, data: { sellerMode: false } });
      return ok({ sellerMode: false });
    });

    r.post('/auth/impersonation/stop', async (req) => {
      if (!req.auth.impersonatorId) throw badRequest("Aucune session d'impersonation active");
      const tokens = await issueTokens(req.auth.impersonatorId);
      return ok({ user: await buildProfile(req.auth.impersonatorId), tokens });
    });

    // Account deletion request (processed by a platform admin).
    r.delete('/auth/me', async (req: Req<{ password?: string }>) => {
      const user = await prisma.user.findUniqueOrThrow({ where: { id: req.auth.userId } });
      // The password is required: a token alone (left open on a shared till) must not close the account.
      const { ok: good } = await guarded(req, user.email, async () => ({
        ok: !!req.body?.password && (await verifyPassword(req.body.password, user.passwordHash)),
        value: null,
      }));
      if (!good) throw unauthorized('Mot de passe incorrect');
      await prisma.user.update({ where: { id: user.id }, data: { accountDeletionRequestedAt: new Date() } });
      await revokeUserTokens(user.id);
      return ok({ requested: true });
    });
  });
}
