import { computed, onBeforeUnmount, onMounted, reactive } from 'vue';
import { claimPhone, phoneScannerApi } from '@/api/scanner';
import { forgetAll, keepStorage, loadSecret, saveSecret } from './deviceStore';
import { CART_KEY, PENDING_KEY } from './mobileCart';

/**
 * The paired phone's connection to CaissePro (CaissePro Mobile, `/scanner`).
 * - The device secret is the only credential; it is kept on the phone (mobile/deviceStore.js) and survives closing the
 *   app, locking or restarting the phone. Each launch reconnects with it, without sign-in or QR code.
 * - Only the server can end a pairing: revoked from a computer, expired (180 days without use), the account that
 *   authorized it deactivated, or "Disconnect this phone". A network failure never does: the phone shows "offline",
 *   keeps everything and reconnects by itself (growing delays, and at once when the network or the app comes back).
 * - While the app is open the session is refreshed every 30 s: computers online, a revocation noticed quickly, and
 *   the 180-day authorization moved forward.
 */
const REASONS = {
  DEVICE_REVOKED: 'revoked',
  DEVICE_EXPIRED: 'expired',
  DEVICE_UNKNOWN: 'unknown',
  USER_DISABLED: 'userDisabled',
  PAIRING_USED: 'qrUsed',
  PAIRING_EXPIRED: 'qrExpired',
  PAIRING_INVALID: 'qrInvalid',
};
export const reasonOf = (e) => REASONS[e?.response?.data?.error] || null;
export const isNetworkError = (e) => !e?.response;
const HEARTBEAT_MS = 30_000;
const RETRY_MS = [2_000, 4_000, 8_000, 15_000, 30_000];

/** The one-time pairing code in a QR code's link (…/scanner#p=CODE), or the code itself. */
export function pairingCode(text) {
  const raw = String(text || '').trim();
  const m = raw.match(/[#&?](?:p|t)=([A-Za-z0-9_-]{20,100})/);
  if (m) return m[1];
  return /^[A-Za-z0-9_-]{20,100}$/.test(raw) ? raw : '';
}

/** "iPhone", "Android · Pixel 7": a default name for this phone (renamable on the computer). */
export function phoneName(ua = navigator.userAgent) {
  if (/iPhone/.test(ua)) return 'iPhone';
  if (/iPad/.test(ua)) return 'iPad';
  const m = ua.match(/Android [\d.]+; ([^;)]+?)(?: Build|\))/);
  if (m && !/^K$/.test(m[1])) return `Android · ${m[1].trim()}`.slice(0, 40);
  return /Android/.test(ua) ? 'Android' : '';
}

export function useDeviceSession() {
  const state = reactive({
    status: 'loading', // loading | unpaired | online | offline
    session: null,
    notice: '', // i18n key under scan.phoneApp.reasons (or 'paired')
    pairing: false,
  });
  let api = null;
  let heartbeat = 0;
  let retryTimer = 0;
  let attempt = 0;
  let connecting = null;

  const paired = computed(() => state.status === 'online' || state.status === 'offline');
  const canSell = computed(() => !!state.session?.pos);
  /** Why Mobile POS is off: 'off' (this phone's Sales switch, on a computer) or 'account' (the pairing account cannot sell). */
  const salesReason = computed(() => (canSell.value ? null : state.session?.sales === 'account' ? 'account' : 'off'));

  function schedule() {
    clearTimeout(retryTimer);
    retryTimer = setTimeout(connect, RETRY_MS[Math.min(attempt, RETRY_MS.length - 1)]);
    attempt++;
  }
  function beat() {
    clearInterval(heartbeat);
    heartbeat = setInterval(() => document.visibilityState === 'visible' && connect(), HEARTBEAT_MS);
  }

  /** Reconnects with the saved secret. Returns true when connected. */
  function connect() {
    if (connecting) return connecting;
    connecting = (async () => {
      const token = await loadSecret();
      if (!token) {
        state.status = 'unpaired';
        return false;
      }
      api = api || phoneScannerApi(token);
      try {
        state.session = await api.session();
        state.status = 'online';
        attempt = 0;
        clearTimeout(retryTimer);
        return true;
      } catch (e) {
        if (e?.response?.status === 401) {
          await forget(reasonOf(e) || 'unknown');
          return false;
        }
        state.status = 'offline'; // kept paired: the network, not the pairing, failed
        schedule();
        return false;
      }
    })().finally(() => (connecting = null));
    return connecting;
  }

  /** Exchanges a one-time pairing code (QR code) for this phone's own secret. */
  async function claim(text) {
    const code = pairingCode(text);
    if (!code) {
      state.notice = 'qrInvalid';
      return false;
    }
    state.pairing = true;
    try {
      const r = await claimPhone(code, phoneName());
      api = null;
      await saveSecret(r.token);
      state.notice = 'paired';
      return await connect();
    } catch (e) {
      state.notice = isNetworkError(e) ? 'qrOffline' : reasonOf(e) || 'qrInvalid';
      return false;
    } finally {
      state.pairing = false;
    }
  }

  /** The pairing ended on the server (or "Disconnect"): nothing of it stays on the phone. */
  async function forget(reason = '') {
    api = null;
    state.session = null;
    state.status = 'unpaired';
    state.notice = reason;
    await forgetAll([CART_KEY, PENDING_KEY]);
  }

  async function disconnect() {
    await api?.disconnect().catch(() => undefined);
    await forget('');
  }

  /**
   * For callers using the API: a 401 means the pairing ended (forgotten here); a 403 DEVICE_NO_SALES that sales
   * were withdrawn (session refreshed); a network error means offline (retry scheduled). Returns true when the error
   * was one of those.
   */
  async function handleError(e) {
    if (e?.response?.status === 403 && e.response.data?.error === 'DEVICE_NO_SALES') {
      // Sales withdrawn on a computer: still paired, back to Scanner mode.
      state.notice = 'salesOff';
      await connect();
      return true;
    }
    if (e?.response?.status === 401) {
      await forget(reasonOf(e) || 'unknown');
      return true;
    }
    if (isNetworkError(e)) {
      state.status = 'offline';
      schedule();
      return true;
    }
    return false;
  }

  const onVisible = () => document.visibilityState === 'visible' && paired.value && connect();
  const onOnline = () => paired.value && connect();
  onMounted(() => {
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('online', onOnline);
    window.addEventListener('pageshow', onVisible); // back from the iOS app switcher (page kept in memory)
    beat();
    keepStorage();
  });
  onBeforeUnmount(() => {
    document.removeEventListener('visibilitychange', onVisible);
    window.removeEventListener('online', onOnline);
    window.removeEventListener('pageshow', onVisible);
    clearInterval(heartbeat);
    clearTimeout(retryTimer);
  });

  return { state, paired, canSell, salesReason, connect, claim, forget, disconnect, handleError, api: () => api };
}
