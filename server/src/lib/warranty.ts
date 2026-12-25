import { z } from 'zod';
import { toLocal, zoneOf } from './localTime.js';
import { getTenant, tenantSettings } from './tenant.js';

/**
 * Warranty (Garantie): a length in days, months or years. Products carry one (optional); devices (IMEI) carry their
 * own in days. A sale line keeps the warranty as it was sold, and the last day it covers.
 */
export const WARRANTY_UNITS = ['day', 'month', 'year'] as const;
export type WarrantyUnit = (typeof WARRANTY_UNITS)[number];
export interface Warranty {
  value: number;
  unit: WarrantyUnit;
}

/** Product form: both set (a warranty), or both empty (none). At most 10 years. */
export const warrantyInput = {
  warrantyValue: z.union([z.coerce.number().int().min(1).max(3650), z.null()]).optional(),
  warrantyUnit: z.union([z.enum(WARRANTY_UNITS), z.null()]).optional(),
};
const MAX_DAYS = { day: 3650, month: 120, year: 10 } as const;
/** The product's warranty columns from the form, or a message when the two do not go together. */
export function warrantyColumns(value: number | null | undefined, unit: WarrantyUnit | null | undefined): { warrantyValue: number | null; warrantyUnit: WarrantyUnit | null } | string {
  if (!value && !unit) return { warrantyValue: null, warrantyUnit: null };
  if (!value || !unit) return 'Indiquez la durée de la garantie et son unité (jours, mois ou années)';
  if (value > MAX_DAYS[unit]) return 'Garantie de 10 ans au plus';
  return { warrantyValue: value, warrantyUnit: unit };
}

export const productWarranty = (p: { warrantyValue: number | null; warrantyUnit: string | null }): Warranty | null =>
  p.warrantyValue && p.warrantyValue > 0 && (WARRANTY_UNITS as readonly string[]).includes(p.warrantyUnit ?? '') ? { value: p.warrantyValue, unit: p.warrantyUnit as WarrantyUnit } : null;
export const deviceWarranty = (u: { hasWarranty: boolean; warrantyDays: number | null }): Warranty | null =>
  u.hasWarranty && u.warrantyDays && u.warrantyDays > 0 ? { value: u.warrantyDays, unit: 'day' } : null;

/**
 * Last day covered: the day of the sale on the business's clocks, plus the length on the calendar (16/12/2026 +
 * 12 months = 16/12/2027; 31/01 + 1 month = 28 or 29/02). Kept at 12:00 UTC of that day, so it reads as the same
 * day in every time zone the shop can be in.
 */
export function warrantyEnd(start: Date, w: Warranty, timeZone: string): Date {
  const [y, m, d] = toLocal(start, timeZone).date.split('-').map(Number) as [number, number, number];
  if (w.unit === 'day') return new Date(Date.UTC(y, m - 1, d + w.value, 12));
  const months = m - 1 + (w.unit === 'year' ? w.value * 12 : w.value);
  const [ty, tm] = [y + Math.floor(months / 12), months % 12];
  const last = new Date(Date.UTC(ty, tm + 1, 0)).getUTCDate();
  return new Date(Date.UTC(ty, tm, Math.min(d, last), 12));
}

/** The business's time zone: the day of a sale is the day its clocks show. */
export const businessZone = async (tenantId: string) => zoneOf(tenantSettings(await getTenant(tenantId)).timezone);

/** The warranty columns of a sale line; `start` null: not handed over yet (a reservation), no end date yet. */
export const lineWarranty = (w: Warranty | null, start: Date | null, timeZone: string) =>
  w ? { warrantyValue: w.value, warrantyUnit: w.unit, warrantyExpiresAt: start ? warrantyEnd(start, w, timeZone) : null } : { warrantyValue: null, warrantyUnit: null, warrantyExpiresAt: null };
