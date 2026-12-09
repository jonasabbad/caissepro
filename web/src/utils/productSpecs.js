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
};
const CONDITIONS = { new: 'new', like_new: 'likeNew', excellent: 'excellent', good: 'good', fair: 'fair' };

export const specLabel = (key, t, fallback = key) => (LABELS[key] ? t(LABELS[key]) : fallback);

/** A product's specs ready to display: [{ key, label, value }], without empty or technical ones. */
export function productSpecs(variants, t) {
  return Object.entries(variants || {})
    .filter(([k, v]) => !HIDDEN.has(k) && v !== null && v !== undefined && String(v).trim() !== '')
    .map(([key, v]) => ({
      key,
      label: specLabel(key, t),
      value: key === 'condition' && CONDITIONS[v] ? t(`products.conditions.${CONDITIONS[v]}`) : String(v),
    }));
}
