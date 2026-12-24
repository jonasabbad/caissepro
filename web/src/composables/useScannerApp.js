import { computed, ref } from 'vue';
import { promptFor, promptInstall } from '@/pwa/install';

/**
 * CaissePro Scanner as an installable app (PWA). While the scanner page is open it links the scanner manifest and
 * the iPhone home-screen tags, registers the scanner service worker (scope /scanner only), and offers to install:
 * Android / desktop Chrome through the browser's install prompt, iPhone through Share → Add to Home Screen.
 * The rest of CaissePro links its own manifest (CaissePro); on this page it steps aside, and the browser's prompt is
 * only used when it was offered for the scanner manifest (src/pwa/install.js).
 */
const DISMISS_KEY = 'caissepro_scanner_install_dismissed';

const MANIFEST = '/scanner.webmanifest';
const hidden = ref(false);
const canInstall = computed(() => !!promptFor(MANIFEST) && !hidden.value && !dismissed() && !standalone());

const standalone = () => window.matchMedia?.('(display-mode: standalone)').matches || window.navigator.standalone === true;
const isIos = () => /iphone|ipad|ipod/i.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
function dismissed() {
  try {
    return localStorage.getItem(DISMISS_KEY) === '1';
  } catch {
    return false;
  }
}

const HEAD = [
  ['link', { rel: 'manifest', href: '/scanner.webmanifest' }],
  ['link', { rel: 'apple-touch-icon', href: '/scanner-apple-touch-icon.png' }],
  ['meta', { name: 'apple-mobile-web-app-capable', content: 'yes' }],
  ['meta', { name: 'mobile-web-app-capable', content: 'yes' }],
  ['meta', { name: 'apple-mobile-web-app-title', content: 'CaissePro' }],
  ['meta', { name: 'apple-mobile-web-app-status-bar-style', content: 'default' }],
];

export function useScannerApp() {
  const iosHint = ref(false);
  let added = [];
  let themeBefore = null;

  let mainTags = [];
  function attach() {
    // The main app's install tags step aside: a page has one manifest, and the Scanner installs as its own app.
    mainTags = [...document.head.querySelectorAll('[data-main-app]')];
    mainTags.forEach((el) => el.remove());
    // Opened as its own page (scanner.html), the tags are already there.
    const own = !!document.head.querySelector('[data-scanner-app]');
    added = (own ? [] : HEAD).map(([tag, attrs]) => {
      const el = document.createElement(tag);
      Object.entries(attrs).forEach(([k, v]) => el.setAttribute(k, v));
      el.dataset.scannerApp = '';
      document.head.appendChild(el);
      return el;
    });
    const theme = document.querySelector('meta[name="theme-color"]');
    if (theme) (themeBefore = theme.content), (theme.content = '#2554eb');
    document.title = 'CaissePro Mobile';
    navigator.serviceWorker?.register('/scanner-sw.js', { scope: '/scanner' }).catch(() => undefined);
    hidden.value = false;
    iosHint.value = isIos() && !standalone() && !dismissed();
  }
  function detach() {
    added.forEach((el) => el.remove());
    added = [];
    mainTags.forEach((el) => document.head.appendChild(el));
    mainTags = [];
    const theme = document.querySelector('meta[name="theme-color"]');
    if (theme && themeBefore) theme.content = themeBefore;
  }
  async function install() {
    const outcome = await promptInstall(MANIFEST);
    hidden.value = true;
    return outcome;
  }
  function dismiss() {
    try {
      localStorage.setItem(DISMISS_KEY, '1');
    } catch {
      /* shown again next time */
    }
    hidden.value = true;
    iosHint.value = false;
  }
  return { canInstall, iosHint, attach, detach, install, dismiss };
}
