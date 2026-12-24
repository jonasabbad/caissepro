import { createHash, randomBytes } from 'node:crypto';
import jwt from 'jsonwebtoken';
import bcrypt from 'bcryptjs';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { prisma } from './prisma.js';
import { forbidden, unauthorized } from './errors.js';
import { parseJson } from './serialize.js';
import { checkPermission } from './permissions.js';
import { DEVICE_HEADER, deviceFromToken, deviceStoreId, isDevicePosRoute, touchDevice } from './deviceAuth.js';

// No fallback value (CP-38): env.ts stops the start when the secret is missing; tests set their own.
const ACCESS_SECRET = process.env.JWT_SECRET ?? '';
const ACCESS_TTL_SECONDS = 60 * 60 * 8;
const REFRESH_TTL_DAYS = 30;

export type Role = 'super_admin' | 'admin' | 'manager' | 'cashier' | 'viewer';

export interface AuthContext {
  userId: string;
  tenantId: string;
  storeId: string | null;
  roles: Role[];
  impersonatorId?: string;
  /** Locked for a seller at the till ("Verrouiller"): treated as a seller, whatever the role. */
  sellerMode?: boolean;
  /** Set when the request comes from a paired phone selling as its user (CaissePro Mobile, lib/deviceAuth.ts). */
  deviceId?: string;
}

declare module 'fastify' {
  interface FastifyRequest {
    auth: AuthContext;
  }
}

export const hashPassword = (pw: string) => bcrypt.hash(pw, 10);
export const verifyPassword = (pw: string, hash: string) => bcrypt.compare(pw, hash);

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

export async function issueTokens(userId: string, extra: { impersonatorId?: string } = {}) {
  if (!ACCESS_SECRET) throw new Error('JWT_SECRET is not set');
  // sv: the account's session version; raising it ends every token made before (CP-13).
  const { sessionVersion } = await prisma.user.findUniqueOrThrow({ where: { id: userId }, select: { sessionVersion: true } });
  const accessToken = jwt.sign({ sub: userId, sv: sessionVersion, ...extra }, ACCESS_SECRET, { expiresIn: ACCESS_TTL_SECONDS });
  const refreshToken = randomBytes(48).toString('base64url');
  await prisma.refreshToken.create({
    data: {
      userId,
      tokenHash: sha256(refreshToken),
      expiresAt: new Date(Date.now() + REFRESH_TTL_DAYS * 86400_000),
    },
  });
  return { accessToken, refreshToken, expiresIn: ACCESS_TTL_SECONDS };
}

/**
 * A refresh token works once (H-05). It is closed with a conditional update, so two uses at the same moment cannot
 * both pass. A token that comes back after use may have been stolen: every session of the account ends.
 */
export async function rotateRefreshToken(refreshToken: string) {
  const row = await prisma.refreshToken.findUnique({ where: { tokenHash: sha256(refreshToken) } });
  if (!row || row.expiresAt < new Date()) throw unauthorized('Session expirée');
  const { count } = await prisma.refreshToken.updateMany({ where: { id: row.id, revokedAt: null }, data: { revokedAt: new Date() } });
  if (count !== 1) {
    await revokeUserTokens(row.userId);
    throw unauthorized('Session expirée');
  }
  return { userId: row.userId, tokens: await issueTokens(row.userId) };
}

/** Ends every session of the account: refresh tokens closed, access tokens refused from now on (CP-13). */
export async function revokeUserTokens(userId: string) {
  await prisma.refreshToken.updateMany({ where: { userId, revokedAt: null }, data: { revokedAt: new Date() } });
  await prisma.user.updateMany({ where: { id: userId }, data: { sessionVersion: { increment: 1 } } });
}

/** Fastify preHandler: verifies the bearer token and loads the user. */
export async function authenticate(req: FastifyRequest) {
  const header = req.headers.authorization;
  if (!header && req.headers[DEVICE_HEADER] && isDevicePosRoute(req.method, req.routeOptions?.url)) return authenticateDevice(req);
  if (!header?.startsWith('Bearer ')) throw unauthorized();
  let payload: { sub: string; sv?: number; impersonatorId?: string };
  try {
    payload = jwt.verify(header.slice(7), ACCESS_SECRET) as typeof payload;
  } catch {
    throw unauthorized('Token invalide ou expiré');
  }
  const user = await prisma.user.findUnique({ where: { id: payload.sub }, include: { tenant: { select: { status: true, plan: true, subscriptionExpiresAt: true } } } });
  // A token made before the last password, role change or sign out (or before session versions existed) is refused.
  if (!user || !user.isActive || payload.sv !== user.sessionVersion) throw unauthorized();
  if (user.tenant && !payload.impersonatorId) checkSubscription(req, user.tenant);
  req.auth = {
    userId: user.id,
    tenantId: user.tenantId ?? '',
    storeId: user.currentStoreId,
    roles: parseJson<Role[]>(user.roles, []),
    impersonatorId: payload.impersonatorId,
    sellerMode: user.sellerMode,
  };
  (req as any).user = user;
  // Per-account module permissions (lib/permissions.ts): every API route, checked on the server.
  checkPermission(req, { roles: req.auth.roles, permissions: user.permissions, sellerMode: user.sellerMode });
}

/**
 * A paired phone allowed to sell (CaissePro Mobile), on one of the few POS routes it may use: the request runs as the
 * user who authorized the phone, exactly as if that user were signed in (same subscription check, roles, module
 * permissions, seller mode and cost visibility), in the store chosen when the phone was paired.
 */
async function authenticateDevice(req: FastifyRequest) {
  const { device, user } = await deviceFromToken(req.headers[DEVICE_HEADER]);
  if (!device.canSell) throw forbidden('Ce téléphone n’est pas autorisé à vendre : autorisez-le depuis un ordinateur', 'DEVICE_NO_SALES');
  if (user.tenant) checkSubscription(req, user.tenant);
  req.auth = {
    userId: user.id,
    tenantId: user.tenantId ?? '',
    storeId: await deviceStoreId(device, user.currentStoreId),
    roles: parseJson<Role[]>(user.roles, []),
    sellerMode: user.sellerMode,
    deviceId: device.id,
  };
  (req as any).user = user;
  checkPermission(req, { roles: req.auth.roles, permissions: user.permissions, sellerMode: user.sellerMode });
  // Seen now (at most once a minute: the list on the computers shows it; the expiry moves forward).
  if (!device.lastSeenAt || Date.now() - device.lastSeenAt.getTime() > 60_000) await touchDevice(device.id);
}

/**
 * CP-17, owner decision D1, same rule as the web app (stores/subscription.js): a suspended or cancelled business only
 * reaches its account and the subscription pages; an expired one reads and exports but changes nothing. A lifetime
 * plan, no plan or no end date never expires. Platform staff signed in as the business are not limited.
 */
export type SubscriptionState = 'ok' | 'expired' | 'blocked';
export function subscriptionState(t: { status: string; plan: string; subscriptionExpiresAt: Date | null }, now = new Date()): SubscriptionState {
  if (t.plan === 'lifetime') return 'ok';
  if (t.status === 'suspended' || t.status === 'cancelled') return 'blocked';
  if (t.status === 'expired') return 'expired';
  if (t.plan && t.subscriptionExpiresAt && t.subscriptionExpiresAt < now) return 'expired';
  return 'ok';
}
const ALWAYS_OPEN = /^\/api\/v1\/(auth\/|subscriptions\/|tenant\/announcements\/)/;
function checkSubscription(req: FastifyRequest, tenant: { status: string; plan: string; subscriptionExpiresAt: Date | null }) {
  const state = subscriptionState(tenant);
  if (state === 'ok') return;
  const url = req.url.split('?')[0];
  if (ALWAYS_OPEN.test(url)) return;
  if (state === 'blocked') throw forbidden('Abonnement suspendu : contactez le support', 'SUBSCRIPTION_BLOCKED');
  if (req.method === 'GET' || req.method === 'HEAD' || url === '/api/v1/settings/change-password') return;
  throw forbidden('Abonnement expiré : consultation seule. Renouvelez-le pour continuer', 'SUBSCRIPTION_EXPIRED');
}

export const isManager = (roles: Role[]) => roles.some((r) => r === 'admin' || r === 'manager');

/** A manager or the owner using their own account, not locked for a seller at the till. */
export const actsAsManager = (auth: Pick<AuthContext, 'roles' | 'sellerMode'>) => isManager(auth.roles) && !auth.sellerMode;

export function requireRoles(...allowed: Role[]) {
  return async (req: FastifyRequest, _reply: FastifyReply) => {
    if (!req.auth.roles.some((r) => allowed.includes(r))) throw forbidden();
  };
}

/**
 * Seller mode ("Verrouiller"): while the account is locked only selling-related
 * operations are allowed. Anything else answers 403 { error: "SELLER_MODE" }.
 */
export function blockInSellerMode() {
  return async (req: FastifyRequest) => {
    const user = (req as any).user;
    if (user?.sellerMode) throw forbidden('Compte verrouillé en mode vendeur', 'SELLER_MODE');
  };
}
