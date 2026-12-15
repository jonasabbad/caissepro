/**
 * Labels of the repair fault catalog. Default categories and faults have a `code`, translated here (fr, ar, en);
 * a name the business typed (custom, or a renamed default) is shown as typed.
 */
import { i18n } from '@/i18n';

const t = (key) => i18n.global.t(key);
const te = (key) => i18n.global.te(key) || i18n.global.te(key, 'fr');

export const faultLabel = (f) => (f?.name ? f.name : f?.code && te(`repairFaults.items.${f.code}`) ? t(`repairFaults.items.${f.code}`) : f?.code || '');
export const faultCategoryLabel = (c) => (c?.name ? c.name : c?.code && te(`repairFaults.categories.${c.code}`) ? t(`repairFaults.categories.${c.code}`) : c?.code || '');

const uiLocale = () => {
  const l = i18n.global.locale;
  return typeof l === 'string' ? l : l?.value;
};
/** The faults of a repair as one line: "Écran cassé, Port de charge endommagé" (Arabic uses its own comma "،"). */
export const faultsText = (list, label = faultLabel, locale = uiLocale()) =>
  (list || [])
    .map(label)
    .filter(Boolean)
    .join(String(locale || '').startsWith('ar') ? '، ' : ', ');

/** Compares labels ignoring case, accents and extra spaces (search, and "already in the list"). */
export const foldText = (s) =>
  String(s ?? '')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLocaleLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
