import { TEMPLATE_SPEC } from './quickAdd';

/** Technical keys stored with the specs, never shown. */
const HIDDEN = new Set(['group', TEMPLATE_SPEC]);
/** Specs are stored under French keys (accessories) or English ones (devices, clothing); labels are translated. */
const LABELS = {
  brand: 'products.brand',
  marque: 'products.brand',
  model: 'products.model',
  storage: 'products.storage',
  size: 'products.size',
  color: 'products.color',
  condition: 'products.condition',
  modele: 'products.specs.modele',
  type: 'products.specs.type',
  connecteur: 'products.specs.connecteur',
  longueur: 'products.specs.longueur',
  puissance: 'products.specs.puissance',
  capacite: 'products.specs.capacite',
  connectivite: 'products.specs.connectivite',
  cableInclus: 'products.specs.cableInclus',
  cableType: 'products.specs.cableType',
};
/** Values stored in French by Quick add and shown in the user's language. */
const VALUES = { cableInclus: { 'Sans câble': 'products.specs.cableNone', 'Avec câble': 'products.specs.cableWith' } };
const CONDITIONS = { new: 'new', like_new: 'likeNew', excellent: 'excellent', good: 'good', fair: 'fair' };

export const specLabel = (key, t, fallback = key) => (LABELS[key] ? t(LABELS[key]) : fallback);
/** A spec value in the user's language, when it is one of the words Quick add stores ("Avec câble"). */
export const specValue = (key, value, t) => (VALUES[key]?.[value] ? t(VALUES[key][value]) : String(value));

/** A product's specs ready to display: [{ key, label, value }], without empty or technical ones. */
export function productSpecs(variants, t) {
  return Object.entries(variants || {})
    .filter(([k, v]) => !HIDDEN.has(k) && v !== null && v !== undefined && String(v).trim() !== '')
    .map(([key, v]) => ({
      key,
      label: specLabel(key, t),
      value: key === 'condition' && CONDITIONS[v] ? t(`products.conditions.${CONDITIONS[v]}`) : specValue(key, v, t),
    }));
}
