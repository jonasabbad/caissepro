import { createHash } from 'node:crypto';
import type { FastifyRequest } from 'fastify';
import { prisma } from './prisma.js';
import { HttpError } from './errors.js';

/**
 * Authorized phones (CaissePro Mobile, `/scanner`). A phone is paired once with a one-time QR code shown on a signed-in
 * computer and keeps its own device secret (32 random bytes; only the SHA-256 is stored). It never has a password or
 * a user session of its own:
 * - every phone may look codes up and send them to a computer (routes/scanner.ts);
 * - a phone allowed to sell (`canSell`, chosen when paired, changeable or withdrawn from a computer) may also use the
 *   few POS routes listed in DEVICE_POS_ROUTES, as the user who authorized it: that user's roles, module permissions,
 *   seller mode, discount limits and cost visibility apply, read fresh on every request (lib/auth.ts).
 * The authorization lasts 180 days after the last use; it ends when revoked (computer or phone), when the user who
 * authorized it is deactivated, or when the phone forgets its secret.
 */
export const DEVICE_HEADER = 'x-scanner-device';
export const DEVICE_TTL_MS = 180 * 86400_000;
export const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

/**
 * The only regular routes a selling phone reaches with its device secret (everything else still needs a signed-in
 * account): product search and barcode lookup, the sellers a sale can be credited to, the business settings the till
 * reads (taxes, payment methods), and the POS checkout itself (same code, checks and idempotency as the computer).
 */
const DEVICE_POS_ROUTES = new Set([
  'GET /api/v1/products',
  'GET /api/v1/products/barcode/:code',
  'GET /api/v1/scan/:code',
  'GET /api/v1/employees/sellable',
  'GET /api/v1/settings/tenant',
  'POST /api/v1/checkout/preview',
  'POST /api/v1/checkout',
]);
export const isDevicePosRoute = (method: string, routeUrl: string | undefined) => !!routeUrl && DEVICE_POS_ROUTES.has(`${method.toUpperCase()} ${routeUrl}`);

const deviceError = (message: string, code: string) => new HttpError(401, message, code);

/** The phone behind the device header, refused when unknown, revoked, expired or its user is deactivated. */
export async function deviceFromToken(token: unknown) {
  if (typeof token !== 'string' || token.length < 20) throw deviceError('Téléphone non reconnu', 'DEVICE_UNKNOWN');
  const device = await prisma.scannerDevice.findUnique({ where: { tokenHash: sha256(token) } });
  if (!device) throw deviceError('Téléphone non reconnu', 'DEVICE_UNKNOWN');
  if (device.revokedAt) throw deviceError('L’accès de ce téléphone a été retiré', 'DEVICE_REVOKED');
  if (device.expiresAt <= new Date()) throw deviceError('L’autorisation de ce téléphone a expiré', 'DEVICE_EXPIRED');
  const user = await prisma.user.findUnique({ where: { id: device.userId }, include: { tenant: { select: { status: true, plan: true, subscriptionExpiresAt: true } } } });
  if (!user || !user.isActive || user.tenantId !== device.tenantId) throw deviceError('Le compte qui a autorisé ce téléphone est désactivé', 'USER_DISABLED');
  return { device, user };
}
export const phoneDevice = (req: FastifyRequest) => deviceFromToken(req.headers[DEVICE_HEADER]);

/** Marks the phone as seen and moves its expiry forward. */
export const touchDevice = (id: string, extra: Record<string, unknown> = {}) =>
  prisma.scannerDevice.update({ where: { id }, data: { lastSeenAt: new Date(), expiresAt: new Date(Date.now() + DEVICE_TTL_MS), ...extra } });

/** The store a selling phone's sales go to: the one chosen when it was paired, if it still belongs to the business. */
export async function deviceStoreId(device: { storeId: string | null; tenantId: string }, fallback: string | null) {
  if (!device.storeId) return fallback;
  const store = await prisma.store.findFirst({ where: { id: device.storeId, tenantId: device.tenantId }, select: { id: true } });
  return store?.id ?? fallback;
}
