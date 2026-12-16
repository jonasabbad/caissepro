/**
 * Where scanning puts the cursor. On a computer, scan fields are focused so a hand-held scanner or the keyboard can
 * type straight in. On a touch screen without a mouse (phone, tablet), focusing a field opens the on-screen keyboard
 * over the camera and the results: nothing is focused there, the keyboard opens only when the field is tapped.
 * Hand-held scanners keep working without a focused field (useBarcodeScanner listens on the whole page).
 */
export const touchOnly = () => typeof window !== 'undefined' && !!window.matchMedia?.('(hover: none) and (pointer: coarse)').matches;

/** Focus a scan / search field, on computers only. */
export function focusForScan(el, { select = false } = {}) {
  if (!el || touchOnly()) return;
  el.focus();
  if (select) el.select?.();
}

/** On a touch screen, close the keyboard (the camera is opening, or a code was just scanned). */
export function closeKeyboard() {
  if (!touchOnly()) return;
  const el = document.activeElement;
  if (el && el !== document.body && typeof el.blur === 'function') el.blur();
}
