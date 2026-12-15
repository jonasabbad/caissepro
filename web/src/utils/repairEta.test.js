import { describe, expect, it } from 'vitest';
import { etaInputValue, etaOf, formatEta } from './repairEta';

describe('repair expected completion', () => {
  it('shows the day, and the time in 24 hours only when one was given', () => {
    expect(formatEta({ date: '2026-12-20', time: '17:30' }, 'fr-MA', { style: 'numeric' })).toBe('20/12/2026 · 17:30');
    expect(formatEta({ date: '2026-12-20', time: null }, 'fr-MA', { style: 'numeric' })).toBe('20/12/2026');
    expect(formatEta({ date: '2026-12-20', time: '08:05' }, 'en-GB', { style: 'numeric' })).toBe('20/12/2026 · 08:05');
  });

  it('gives the picker its value back, and older answers (no estimatedCompletion) as a day only', () => {
    expect(etaInputValue({ estimatedCompletion: { date: '2026-12-20', time: '17:30' } })).toBe('2026-12-20T17:30');
    expect(etaInputValue({ estimatedCompletion: { date: '2026-12-20', time: null } })).toBe('2026-12-20');
    expect(etaInputValue({})).toBe('');
    expect(etaOf({ estimatedCompletionAt: '2026-10-20T12:00:00.000Z' })?.time).toBeNull();
  });
});
