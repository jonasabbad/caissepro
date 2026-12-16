import { afterEach, describe, expect, it, vi } from 'vitest';
import { closeKeyboard, focusForScan } from './scanFocus';

function device(touch) {
  vi.stubGlobal('window', { matchMedia: (q) => ({ matches: touch && q.includes('pointer: coarse') }) });
}
const field = () => ({ focus: vi.fn(), select: vi.fn(), blur: vi.fn() });

describe('scan fields and the on-screen keyboard', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('a computer gets the scan field focused, ready for a hand-held scanner or typing', () => {
    device(false);
    const el = field();
    focusForScan(el, { select: true });
    expect(el.focus).toHaveBeenCalled();
    expect(el.select).toHaveBeenCalled();
  });

  it('a phone gets no automatic focus, so no keyboard over the camera', () => {
    device(true);
    const el = field();
    focusForScan(el);
    expect(el.focus).not.toHaveBeenCalled();
  });

  it('opening the camera on a phone closes a keyboard that was open', () => {
    device(true);
    const el = field();
    vi.stubGlobal('document', { activeElement: el, body: {} });
    closeKeyboard();
    expect(el.blur).toHaveBeenCalled();
  });

  it('on a computer the field keeps its focus', () => {
    device(false);
    const el = field();
    vi.stubGlobal('document', { activeElement: el, body: {} });
    closeKeyboard();
    expect(el.blur).not.toHaveBeenCalled();
  });
});
