import { computed, ref } from 'vue';
import { installEvent, installedNow, iosBrowser, isIos, isMobileDevice, isStandalone, promptInstall } from './install';

/**
 * "Install CaissePro" on phones and tablets opened in a browser tab: never on a computer, never inside the installed
 * app. `how` says what Install does here:
 *   'prompt'  the browser's own install window (Chrome / Edge / Samsung on Android: a real installed app, WebAPK);
 *   'ios'     iPhone / iPad: the Share menu → Add to Home Screen (Apple has no install window for web pages).
 * On Android nothing is offered until the browser itself offers to install (no shortcut passed off as an app).
 * The banner can be put away for 14 days; the menu entry stays.
 */
const MANIFEST = '/manifest.webmanifest';
const SNOOZE_KEY = 'caissepro_install_snoozed_until';
const SNOOZE_MS = 14 * 86400_000;
const sheetOpen = ref(false);
const snoozedUntil = ref(readSnooze());

function readSnooze() {
  try {
    return Number(localStorage.getItem(SNOOZE_KEY)) || 0;
  } catch {
    return 0;
  }
}

export function useInstallApp() {
  const how = computed(() => {
    void installEvent.value; // re-evaluated when the browser offers its prompt
    if (installedNow.value || isStandalone() || !isMobileDevice()) return null;
    if (isIos()) return 'ios';
    if (installEvent.value && document.querySelector(`link[rel="manifest"][href="${MANIFEST}"]`)) return 'prompt';
    return null;
  });
  const available = computed(() => !!how.value);
  const showBanner = computed(() => available.value && snoozedUntil.value < Date.now());

  async function install() {
    if (how.value === 'prompt') return promptInstall(MANIFEST);
    if (how.value === 'ios') sheetOpen.value = true;
    return null;
  }
  function snooze() {
    snoozedUntil.value = Date.now() + SNOOZE_MS;
    try {
      localStorage.setItem(SNOOZE_KEY, String(snoozedUntil.value));
    } catch {
      /* shown again next visit */
    }
  }
  return { how, available, showBanner, install, snooze, sheetOpen, browser: computed(() => (isIos() ? iosBrowser() : null)) };
}
