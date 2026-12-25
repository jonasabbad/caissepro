import { docIntlLocale, dt } from '@/i18n';

/**
 * Warranty (Garantie): a length in days, months or years. Products carry one (optional), IMEI devices their own in
 * days; each sale line keeps the warranty it was sold with and its last day (warrantyExpiresAt), so receipts and
 * reprints show what was sold, whatever the product says today.
 */
export const WARRANTY_UNITS = ['day', 'month', 'year'];
export const WARRANTY_MAX = { day: 3650, month: 120, year: 10 };

/** "12 mois", "1 an", "3 أشهر": the grammatical number of the language (Arabic has one, two, few, many). */
export function warrantyLength(value, unit, translate = dt, locale = docIntlLocale()) {
  const form = new Intl.PluralRules(locale).select(value);
  return translate(`doc.warranty.units.${unit}.${['one', 'two', 'few', 'many'].includes(form) ? form : 'other'}`, { n: value });
}

/**
 * Warranty fields a cart line carries, from a product ({ warrantyValue, warrantyUnit }) or an IMEI device
 * ({ hasWarranty, warrantyDays }): the same rules the server applies when the sale is saved.
 */
export function warrantyFields(p) {
  if (!p) return { warrantyValue: null, warrantyUnit: null };
  if ('hasWarranty' in p || 'warrantyDays' in p) {
    const days = Number(p.warrantyDays);
    return p.hasWarranty && days > 0 ? { warrantyValue: days, warrantyUnit: 'day' } : { warrantyValue: null, warrantyUnit: null };
  }
  const value = Number(p.warrantyValue);
  return value > 0 && WARRANTY_UNITS.includes(p.warrantyUnit) ? { warrantyValue: value, warrantyUnit: p.warrantyUnit } : { warrantyValue: null, warrantyUnit: null };
}

/** The warranty shown on a cart line, or null (nothing shown): { value, unit }. */
export function cartWarranty(product) {
  const { warrantyValue, warrantyUnit } = warrantyFields(product);
  return warrantyValue ? { value: warrantyValue, unit: warrantyUnit } : null;
}

/** The warranty of a sale line, or null: { value, unit, until }. */
export const saleWarranty = (line) =>
  line && Number(line.warrantyValue) > 0 && WARRANTY_UNITS.includes(line.warrantyUnit) ? { value: Number(line.warrantyValue), unit: line.warrantyUnit, until: line.warrantyExpiresAt || null } : null;

const warrantyDate = (d) => new Date(d).toLocaleDateString(docIntlLocale(), { day: '2-digit', month: '2-digit', year: 'numeric' });

/** The receipt lines under an item: "Garantie : 12 mois", "Valable jusqu'au : 16/12/2027". None without a warranty. */
export function warrantyLines(w) {
  if (!w) return [];
  return [dt('doc.warranty.length', { length: warrantyLength(w.value, w.unit) }), ...(w.until ? [dt('doc.warranty.until', { date: warrantyDate(w.until) })] : [])];
}

/**
 * The POS receipt is built from the cart: each cart line takes the warranty saved on its sale line (same product or
 * device, same box / piece mode), so the first ticket shows exactly what a reprint will.
 */
export function withSaleWarranties(lines, saleItems = []) {
  const left = [...saleItems];
  const box = (mode) => mode === 'pack';
  return lines.map((l) => {
    const at = left.findIndex((s) => (l.soldUnitId ? s.soldUnitId === l.soldUnitId : s.productId === l.productId && box(s.saleMode) === box(l.saleMode)));
    const [match] = at >= 0 ? left.splice(at, 1) : [];
    return { ...l, warranty: saleWarranty(match) };
  });
}
