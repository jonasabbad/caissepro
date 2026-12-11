import type { FastifyRequest } from 'fastify';
import { forbidden } from './errors.js';
import { actsAsManager } from './auth.js';
import { can, effectivePermissions, isOwner, type Action } from './permissions.js';

/**
 * Who may move the shop's cash (the owner's decision of 2026-12-11):
 *  - reading or moving the drawer needs the till (pos) permission;
 *  - a seller takes out at most SELLER_CASH_LIMIT DH at a time (withdrawal, repair cost paid from the drawer);
 *  - above that, and correcting the counted balance: a manager or the owner, on their own account (not locked for a
 *    seller at the till).
 */
export const SELLER_CASH_LIMIT = 200;

/** The drawer needs the till: `view` to read it, `create` to put cash in or take it out. */
export function assertTill(req: FastifyRequest, action: Extract<Action, 'view' | 'create'>) {
  const user = (req as any).user as { permissions: string | null } | undefined;
  if (isOwner(req.auth.roles)) return;
  if (can(effectivePermissions({ roles: req.auth.roles, permissions: user?.permissions ?? null }), 'pos', action)) return;
  throw forbidden('Vous n’avez pas l’autorisation pour cette action', 'PERMISSION');
}

/** Cash leaving the drawer by hand: above the seller limit, only a manager. */
export function assertCashOut(req: FastifyRequest, amount: number) {
  if (amount <= SELLER_CASH_LIMIT || actsAsManager(req.auth)) return;
  throw forbidden(`Au-delà de ${SELLER_CASH_LIMIT} DH, une sortie de caisse doit être faite par un responsable`, 'MANAGER_REQUIRED');
}

/** Correcting the counted balance: only a manager. */
export function assertCountCorrection(req: FastifyRequest) {
  if (actsAsManager(req.auth)) return;
  throw forbidden('Seul un responsable peut corriger le solde de la caisse', 'MANAGER_REQUIRED');
}
