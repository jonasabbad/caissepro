import { isoDate } from '@/utils/format';

/** Periods of the Profit & Loss page, as { from, to } calendar days (YYYY-MM-DD). Weeks start on Monday. */
export const PNL_PRESETS = ['today', 'thisWeek', 'thisMonth', 'lastMonth', 'thisYear'];

export function presetRange(preset, now = new Date()) {
  const y = now.getFullYear();
  const m = now.getMonth();
  const today = new Date(y, m, now.getDate());
  switch (preset) {
    case 'today':
      return { from: isoDate(today), to: isoDate(today) };
    case 'thisWeek': {
      const monday = new Date(today);
      monday.setDate(today.getDate() - ((today.getDay() + 6) % 7));
      return { from: isoDate(monday), to: isoDate(today) };
    }
    case 'lastMonth':
      return { from: isoDate(new Date(y, m - 1, 1)), to: isoDate(new Date(y, m, 0)) };
    case 'thisYear':
      return { from: isoDate(new Date(y, 0, 1)), to: isoDate(today) };
    case 'thisMonth':
    default:
      return { from: isoDate(new Date(y, m, 1)), to: isoDate(today) };
  }
}

/** Each row's share of a total, as a whole percentage (0 when there is no total). */
export const shareOf = (amount, total) => (total > 0 ? Math.round((Math.max(0, amount) / total) * 100) : 0);
