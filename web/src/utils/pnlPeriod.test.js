import { describe, expect, it } from 'vitest';
import { presetRange, shareOf } from './pnlPeriod';

describe('profit & loss periods', () => {
  const wed = new Date(2026, 11, 2, 15, 30); // Wednesday 2 December 2026

  it('gives each preset its calendar days', () => {
    expect(presetRange('today', wed)).toEqual({ from: '2026-12-02', to: '2026-12-02' });
    expect(presetRange('thisWeek', wed)).toEqual({ from: '2026-11-30', to: '2026-12-02' });
    expect(presetRange('thisMonth', wed)).toEqual({ from: '2026-12-01', to: '2026-12-02' });
    expect(presetRange('lastMonth', wed)).toEqual({ from: '2026-11-01', to: '2026-11-30' });
    expect(presetRange('thisYear', wed)).toEqual({ from: '2026-01-01', to: '2026-12-02' });
  });

  it('a Sunday belongs to the week that started on Monday', () => {
    expect(presetRange('thisWeek', new Date(2026, 11, 6))).toEqual({ from: '2026-11-30', to: '2026-12-06' });
  });

  it('last month in January is December of the year before', () => {
    expect(presetRange('lastMonth', new Date(2027, 0, 15))).toEqual({ from: '2026-12-01', to: '2026-12-31' });
  });

  it('shares are whole percentages, 0 without a total', () => {
    expect(shareOf(4500, 5250)).toBe(86);
    expect(shareOf(-50, 5250)).toBe(0);
    expect(shareOf(10, 0)).toBe(0);
  });
});
