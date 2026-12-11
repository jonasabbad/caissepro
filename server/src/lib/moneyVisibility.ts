import type { FastifyRequest } from 'fastify';
import { canSeeFinance } from './permissions.js';

/**
 * Costs, purchase prices, profit and margins are shown only to accounts with the finance permission (managers and the
 * owner; never an account locked for a seller). For every other account they are taken out of the API answers here,
 * once for all routes, so that a new screen or field cannot show them by mistake.
 *
 * Kept where the account's own work needs them:
 *  - supplier pages (suppliers, orders, invoices, returns): whoever may order must see the prices it orders at;
 *  - the phone scanner app (`/scanner`), which already shows the cost only when the owner turned it on.
 * Repair costs (parts, labour) stay visible: the person who records them knows them; the repair profit is removed.
 */
export const MONEY_KEYS = new Set([
  'costPrice',
  'packCostPrice',
  'purchasePrice',
  'repairCost',
  'unitCost',
  'totalCost',
  'costOfSales',
  'capitalizedCost',
  'costsCapitalized',
  'reversedCost',
  'originalCost',
  'costAdjustment',
  'profit',
  'totalProfit',
  'grossProfit',
  'netProfit',
  'realProfit',
  'repairProfit',
  'profitImpact',
  'profitBreakdown',
  'margin',
  'grossMargin',
  'netMargin',
  'stockValueCost',
]);

const KEEP_FOR = /^\/api\/v1\/(suppliers|supplier-orders|supplier-invoices|supplier-returns|scanner)(\/|$|\?)/;

/** A copy of `value` without the money keys, at any depth. Dates and other objects with their own JSON are kept. */
export function withoutMoney<T>(value: T): T {
  if (Array.isArray(value)) return value.map((v) => withoutMoney(v)) as T;
  if (!value || typeof value !== 'object' || value instanceof Date || typeof (value as any).toJSON === 'function') return value;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) if (!MONEY_KEYS.has(k)) out[k] = withoutMoney(v);
  return out as T;
}

/** Whether the signed-in account of this request may see the money figures. */
export function seesMoney(req: FastifyRequest): boolean {
  const user = (req as any).user as { roles: string; permissions: string | null; sellerMode: boolean } | undefined;
  if (!user || !req.auth) return true; // not signed in: public pages carry no figures
  return canSeeFinance({ roles: req.auth.roles, permissions: user.permissions, sellerMode: user.sellerMode });
}

/** Fastify preSerialization hook: removes the money keys from the answer when the account may not see them. */
export async function hideMoney(req: FastifyRequest, _reply: unknown, payload: unknown) {
  if (!payload || typeof payload !== 'object') return payload;
  if (KEEP_FOR.test(req.url) || seesMoney(req)) return payload;
  return withoutMoney(payload);
}
