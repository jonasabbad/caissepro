/**
 * Quick add on the product form: an accessory type (cable, charger…) and its options fill in the product's name and
 * specs. Rules kept here, apart from the screen:
 *  - the generated part of the name follows the options; what the user typed is never removed;
 *  - changing the type drops the previous type's specs, so none is saved unseen.
 */

/** Spec holding the accessory type a product was made with (internal: never shown as a spec). */
export const TEMPLATE_SPEC = 'quickAdd';
export const MAX_OPTION_LENGTH = 40;

const clean = (s) => String(s ?? '').trim().replace(/\s+/g, ' ');
const same = (a, b) => a.toLowerCase() === b.toLowerCase();

/** An option offered only after another one (`showIf`): the cable type once "Avec câble" is chosen. */
export const isShown = (attr, specs) => !attr.showIf || specs?.[attr.showIf.key] === attr.showIf.value;

/** The specs without the values of options no longer offered (the cable type after "Sans câble"), so none is saved unseen. */
export function dropHidden(tpl, specs) {
  const out = { ...specs };
  for (const attr of tpl?.attributes ?? []) if (!isShown(attr, out)) delete out[attr.key];
  return out;
}

/**
 * "Câble Anker USB-C 1.5m": the type, the brand (when one is chosen), then the chosen options in the type's order,
 * some worded for the name ("Chargeur 25W avec câble USB-C vers USB-C").
 */
export function suggestedName(tpl, specs, brand = '') {
  if (!tpl) return '';
  const parts = [tpl.label];
  const b = clean(brand);
  if (b && !same(b, tpl.label)) parts.push(b);
  for (const attr of tpl.attributes) {
    if (!isShown(attr, specs)) continue;
    const chosen = clean(specs?.[attr.key]);
    const v = clean(attr.nameAs?.[chosen] ?? chosen);
    // "Incassable" + protection type "Incassable": said once.
    if (attr.inName && v && !parts.some((p) => same(p, v))) parts.push(v);
  }
  return parts.join(' ');
}

/** Where `part` stands in `name` as whole words, or -1. */
function wordsAt(name, part) {
  if (!part) return -1;
  for (let i = name.indexOf(part); i >= 0; i = name.indexOf(part, i + 1)) {
    const before = name[i - 1];
    const after = name[i + part.length];
    if ((before === undefined || /\s/.test(before)) && (after === undefined || /\s/.test(after))) return i;
  }
  return -1;
}
export const nameContains = (name, part) => wordsAt(clean(name), clean(part)) >= 0;

/** Same brand for the Brands module: case, accents and repeated spaces do not count (as on the server). */
export const brandKey = (s) =>
  clean(s)
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();

/**
 * The name with `part` said once: a later repeat, as whole words and in any case, is removed. Keeps "Écouteurs
 * Oraimo Filaire Jack" when an older name already ended with the brand ("… Filaire Jack Oraimo").
 */
export function dropRepeat(name, part) {
  const s = clean(name);
  const p = clean(part);
  const first = wordsAt(s.toLowerCase(), p.toLowerCase());
  if (!p || first < 0) return name;
  let rest = s.slice(first + p.length);
  for (let j = wordsAt(rest.toLowerCase(), p.toLowerCase()); j >= 0; j = wordsAt(rest.toLowerCase(), p.toLowerCase())) {
    rest = rest.slice(0, j) + rest.slice(j + p.length);
  }
  return clean(s.slice(0, first + p.length) + rest);
}

/**
 * The name after the options changed: `last` is what Quick add wrote before, `next` what it would write now.
 *  - empty, or still exactly what Quick add wrote → `next`;
 *  - the user added words around it ("Câble USB-C Anker") → only the generated part changes;
 *  - the user rewrote it → left alone.
 */
export function mergeName(current, last, next) {
  const name = clean(current);
  if (!name || name === last) return next;
  if (!next) return current;
  const i = wordsAt(name, last);
  return i < 0 ? current : name.slice(0, i) + next + name.slice(i + last.length);
}

/** Specs when the type changes: the old type's are dropped, except a value the new type offers too (e.g. 45W). */
export function switchSpecs(specs, from, to) {
  const out = { ...specs };
  for (const attr of from?.attributes ?? []) {
    const kept = to?.attributes.find((a) => a.key === attr.key)?.options.includes(out[attr.key]);
    if (!kept) delete out[attr.key];
  }
  return out;
}

/** A typed option: tidied up, and the listed option when it is the same one ("usb-c" → "USB-C"). */
export function normalizeOption(attr, value) {
  const v = clean(value).slice(0, MAX_OPTION_LENGTH).trim();
  return attr.options.find((o) => same(o, v)) ?? v;
}
/** Options shown for an attribute: the listed ones, plus the current value when it is the user's own. */
export function optionsOf(attr, specs) {
  const v = clean(specs?.[attr.key]);
  return v && !attr.options.includes(v) ? [...attr.options, v] : attr.options;
}

/** The type of a saved product: the one recorded, else the one its name and specs point to. */
export function inferTemplate(templates, categorySlug, product) {
  const specs = product?.variants || {};
  const recorded = templates.find((tpl) => tpl.key === specs[TEMPLATE_SPEC]);
  if (recorded) return recorded;
  const ofCategory = templates.filter((tpl) => tpl.categorySlugs.includes(categorySlug));
  if (ofCategory.length === 1) return ofCategory[0];
  const name = clean(product?.name).toLowerCase();
  const scored = (ofCategory.length ? ofCategory : templates)
    .map((tpl) => ({
      tpl,
      score: (nameContains(name, tpl.label.toLowerCase()) ? 2 : 0) + tpl.attributes.filter((a) => a.options.includes(specs[a.key])).length,
    }))
    .sort((a, b) => b.score - a.score);
  return scored[0]?.score >= 2 && scored[0].score > (scored[1]?.score ?? 0) ? scored[0].tpl : null;
}
