import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const UA = {
  iphoneChrome: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/131.0 Mobile/15E148 Safari/604.1',
  iphoneSafari: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.2 Mobile/15E148 Safari/604.1',
  android: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Mobile Safari/537.36',
  windows: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36',
};
let listeners;
function setup({ ua, standalone = false, platform = 'Win32', touch = 0 }) {
  listeners = {};
  vi.stubGlobal('navigator', { userAgent: ua, platform, maxTouchPoints: touch, standalone: false });
  vi.stubGlobal('window', {
    navigator: globalThis.navigator,
    matchMedia: (q) => ({ matches: standalone && q.includes('standalone') }),
    addEventListener: (type, fn) => (listeners[type] = fn),
  });
  vi.stubGlobal('document', { createElement: () => ({}), querySelector: (sel) => (sel.includes('manifest') ? { getAttribute: () => '/manifest.webmanifest' } : null) });
  vi.stubGlobal('localStorage', { store: {}, getItem(k) { return this.store[k] ?? null; }, setItem(k, v) { this.store[k] = v; } });
}
async function load() {
  vi.resetModules();
  const install = await import('./install');
  install.captureInstallPrompt();
  const { useInstallApp } = await import('./useInstallApp');
  return { install, app: useInstallApp() };
}

describe('Install CaissePro offer', () => {
  beforeEach(() => vi.unstubAllGlobals());
  afterEach(() => vi.unstubAllGlobals());

  it('is never offered on a computer', async () => {
    setup({ ua: UA.windows });
    const { app } = await load();
    expect(app.available.value).toBe(false);
    expect(app.showBanner.value).toBe(false);
  });

  it('gives the Add to Home Screen steps on iPhone (Chrome and Safari)', async () => {
    setup({ ua: UA.iphoneChrome });
    let { app } = await load();
    expect(app.how.value).toBe('ios');
    expect(app.browser.value).toBe('chrome');
    expect(await app.install()).toBe(null);
    expect(app.sheetOpen.value).toBe(true);
    setup({ ua: UA.iphoneSafari });
    ({ app } = await load());
    expect(app.browser.value).toBe('safari');
  });

  it('is hidden inside the installed app', async () => {
    setup({ ua: UA.iphoneChrome, standalone: true });
    const { app } = await load();
    expect(app.available.value).toBe(false);
  });

  it('Android: nothing until the browser offers to install (no shortcut passed off as an app), then its own window', async () => {
    setup({ ua: UA.android });
    const { app } = await load();
    expect(app.how.value).toBe(null);
    expect(app.available.value).toBe(false);
    expect(await app.install()).toBe(null);
    expect(app.sheetOpen.value).toBe(false);
    const prompt = vi.fn();
    listeners.beforeinstallprompt({ preventDefault() {}, prompt, userChoice: Promise.resolve({ outcome: 'accepted' }) });
    expect(app.how.value).toBe('prompt');
    expect(await app.install()).toBe('accepted');
    expect(prompt).toHaveBeenCalled();
    expect(app.available.value).toBe(false);
  });

  it('the banner can be put away for a while; the offer stays available', async () => {
    setup({ ua: UA.android });
    const { app } = await load();
    listeners.beforeinstallprompt({ preventDefault() {}, prompt() {}, userChoice: Promise.resolve({ outcome: 'dismissed' }) });
    expect(app.showBanner.value).toBe(true);
    app.snooze();
    expect(app.showBanner.value).toBe(false);
    expect(app.available.value).toBe(true);
  });
});
