/**
 * Expected completion of a repair, as the server gives it on the business's clock (Africa/Casablanca by default):
 * `estimatedCompletion` = { date: 'YYYY-MM-DD', time: 'HH:mm' | null, late }. A repair given a day only (all repairs
 * saved before times existed) has no time: none is ever made up for it.
 */
import { ltr } from '@/i18n';

/** The day and time of a repair's expected completion, or null. */
export function etaOf(repair) {
  if (repair?.estimatedCompletion?.date) return repair.estimatedCompletion;
  if (!repair?.estimatedCompletionAt) return null;
  // An answer from an older server: the day only, as the browser sees it.
  const d = new Date(repair.estimatedCompletionAt);
  return { date: `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`, time: null, late: false };
}

/** The value the picker works with: 'YYYY-MM-DD' or 'YYYY-MM-DDTHH:mm' (what the API takes), '' when none. */
export const etaInputValue = (repair) => {
  const e = etaOf(repair);
  return e ? (e.time ? `${e.date}T${e.time}` : e.date) : '';
};

/**
 * "sam. 20 déc. 2026 · 17:30" in the given locale, the time in 24 hours. The day is formatted as a calendar day
 * (never shifted by the browser's time zone); `style: 'numeric'` gives 20/12/2026 for tickets, `'long'` the weekday
 * and month in full.
 */
export function formatEta(eta, locale, { weekday = false, style = 'medium', wrap = ltr } = {}) {
  if (!eta?.date) return '';
  const [y, m, d] = eta.date.split('-').map(Number);
  const opts =
    style === 'numeric'
      ? { day: '2-digit', month: '2-digit', year: 'numeric' }
      : style === 'long'
        ? { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' }
        : { day: '2-digit', month: 'short', year: 'numeric' };
  const day = new Intl.DateTimeFormat(locale, { timeZone: 'UTC', ...(weekday && { weekday: 'short' }), ...opts }).format(new Date(Date.UTC(y, m - 1, d, 12)));
  return eta.time ? `${day} · ${wrap(eta.time)}` : day;
}
