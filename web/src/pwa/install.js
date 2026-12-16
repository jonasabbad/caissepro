import { ref } from 'vue';

/**
 * Installing CaissePro as an app (PWA). The browser offers its install prompt once (`beforeinstallprompt`, Chrome and
 * Edge on Android and computers), possibly before any screen is shown: it is kept here with the manifest that was
 * linked then, so the main app installs CaissePro and the Scanner page installs CaissePro Scanner, never the other.
 * iPhone and iPad have no such prompt: the app is added from the browser's Share menu (see InstallAppBanner).
 */
export const installEvent = ref(null);
export const installedNow = ref(false);
let manifestOfEvent = null;

const manifestHref = () => document.querySelector('link[rel="manifest"]')?.getAttribute('href') || null;

export function captureInstallPrompt() {
  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    installEvent.value = e;
    manifestOfEvent = manifestHref();
  });
  window.addEventListener('appinstalled', () => {
    installEvent.value = null;
    installedNow.value = true;
  });
}

/** The browser's prompt, when it was offered for this manifest. */
export const promptFor = (href) => (installEvent.value && manifestOfEvent === href ? installEvent.value : null);

/** Shows the browser's own install window; 'accepted' / 'dismissed', or null when there was none. */
export async function promptInstall(href) {
  const e = promptFor(href);
  if (!e) return null;
  e.prompt();
  const choice = await e.userChoice.catch(() => null);
  installEvent.value = null;
  if (choice?.outcome === 'accepted') installedNow.value = true;
  return choice?.outcome ?? null;
}

/** Running as the installed app (home-screen icon), not in a browser tab. */
export const isStandalone = () =>
  !!(window.matchMedia?.('(display-mode: standalone)').matches || window.matchMedia?.('(display-mode: fullscreen)').matches || window.matchMedia?.('(display-mode: minimal-ui)').matches || window.navigator.standalone === true);

const ua = () => navigator.userAgent || '';
export const isIos = () => /iphone|ipad|ipod/i.test(ua()) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
export const isAndroid = () => /android/i.test(ua());
/** Phones and tablets only: the install offer is never shown on a computer. */
export const isMobileDevice = () => isIos() || isAndroid();
/** Which browser on iPhone / iPad: the Share button is not in the same place. */
export function iosBrowser() {
  const u = ua();
  if (/CriOS/i.test(u)) return 'chrome';
  if (/EdgiOS/i.test(u)) return 'edge';
  if (/FxiOS/i.test(u)) return 'firefox';
  return 'safari';
}
