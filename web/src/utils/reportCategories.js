/** Phones, tablets, laptops and watches: one category in invoices and reports (same key as the server). */
export const DEVICES_CATEGORY = '__devices__';

/** The name shown for a category row of a report. */
export function categoryLabel(c, t) {
  if (c.key === DEVICES_CATEGORY) return t('reports.categories.devices');
  if (c.key === 'uncategorized' || !c.name) return t('reports.categories.uncategorized');
  return c.name;
}

/** The same rows as a PDF table (name, quantity, amount), with the adjustment row when there is one. */
export function categoryPdfTable(r, t, money) {
  if (!r?.byCategory?.length) return null;
  const rows = r.byCategory.map((c) => [categoryLabel(c, t), String(c.quantity), money(c.amount)]);
  if (r.categoryAdjustment) rows.push([t('reports.categories.adjustment'), '', money(r.categoryAdjustment)]);
  return { title: t('reports.categories.byCategory'), headers: [t('reports.categories.category'), t('reports.quantity'), t('reports.amount')], rows };
}
