import axios from 'axios';
import { http } from './http';
import { translateErrorResponse } from '@/utils/serverMessages';
import { localizeReferenceData } from '@/utils/referenceData';

/** Signed-in computer: receive phone scans, authorize and manage phones. */
export const scannerApi = {
  /** This browser as a receiving computer (`id` kept by the browser; created when missing or unknown). */
  async registerScreen(id, name) {
    const { data } = await http.post('/scanner/screens', { id: id || null, name });
    return data.data;
  },
  async renameScreen(id, name) {
    const { data } = await http.patch(`/scanner/screens/${id}`, { name });
    return data.data.screen;
  },
  /** Long poll: the events after `after` (waits up to 25 s for the next one). */
  async events(screenId, after, boot, signal) {
    const { data } = await http.get(`/scanner/screens/${screenId}/events`, { params: { after, boot }, signal, timeout: 40_000 });
    return data.data;
  },
  /** One-time QR code (10 minutes) to authorize a new phone that will send to `screenId` (and sell, with `canSell`). */
  async pair(screenId, canSell = false) {
    const { data } = await http.post('/scanner/pairings', { screenId: screenId || null, canSell });
    return data.data;
  },
  async pairing(id) {
    const { data } = await http.get(`/scanner/pairings/${id}`);
    return data.data;
  },
  async devices() {
    const { data } = await http.get('/scanner/devices');
    return data.data;
  },
  async updateDevice(id, patch) {
    const { data } = await http.patch(`/scanner/devices/${id}`, patch);
    return data.data.device;
  },
  async revokeDevice(id) {
    await http.delete(`/scanner/devices/${id}`);
  },
};

let hintsPromise = null;
/**
 * What this phone's browser tells about the device beyond its User-Agent, so the computer can show its model: on Android
 * Chrome / Edge / Samsung Internet the User-Agent Client Hints (model code, real Android version); everywhere, whether
 * the screen is a touch screen (an iPad's Safari presents itself as a Mac). iPhone browsers give no model: none is sent.
 */
export function deviceHints() {
  hintsPromise ??= (async () => {
    const hints = { touch: (navigator.maxTouchPoints || 0) > 1 };
    try {
      const values = await Promise.race([navigator.userAgentData?.getHighEntropyValues?.(['model', 'platform', 'platformVersion']), new Promise((r) => setTimeout(r, 1500))]);
      if (values?.platform) hints.platform = String(values.platform).slice(0, 20);
      if (values?.model) hints.model = String(values.model).slice(0, 60);
      if (values?.platformVersion) hints.platformVersion = String(values.platformVersion).slice(0, 20);
    } catch {
      /* not offered by this browser */
    }
    return JSON.stringify(hints);
  })();
  return hintsPromise;
}

function phoneClient(headers) {
  const client = axios.create({ baseURL: '/api/v1', headers: { 'Content-Type': 'application/json', ...headers }, timeout: 20_000 });
  client.interceptors.response.use(
    (r) => {
      localizeReferenceData(r.data);
      return r;
    },
    (error) => {
      translateErrorResponse(error?.response?.data);
      return Promise.reject(error);
    },
  );
  return client;
}

/** Exchanges a one-time QR code for this phone's own secret (returned once, kept by the phone). */
export async function claimPhone(code, name) {
  const { data } = await phoneClient({ 'x-scanner-hints': await deviceHints() }).post('/scanner/device/claim', { code, name, userAgent: navigator.userAgent.slice(0, 300) });
  return data.data;
}

/**
 * An authorized phone: no sign-in, only its device secret (sent in a header). It can look codes up, choose the
 * computer its scans go to and send them there; a phone allowed to sell also reaches the POS routes listed on the
 * server (server/src/lib/deviceAuth.ts), as the user who paired it.
 */
export function phoneScannerApi(token) {
  const client = phoneClient({ 'x-scanner-device': token });
  return {
    async session() {
      const { data } = await client.get('/scanner/device/session', { headers: { 'x-scanner-hints': await deviceHints() } });
      return data.data;
    },
    async scan(code, send) {
      const { data } = await client.post('/scanner/device/scan', { code, send });
      return data.data;
    },
    async setTarget(screenId) {
      const { data } = await client.patch('/scanner/device', { screenId });
      return data.data.device;
    },
    async disconnect() {
      await client.post('/scanner/device/disconnect');
    },

    // ── Mobile POS (a phone allowed to sell): the computer's own POS routes, as the user who paired it ──
    /** What CaissePro knows about a scanned code (products, devices), with that user's cost visibility. */
    async lookup(code) {
      const { data } = await client.get(`/scan/${encodeURIComponent(code)}`);
      return data.data;
    },
    async searchProducts(query, limit = 20) {
      const { data } = await client.get('/products', { params: { query, limit, page: 1, sort: 'pos' } });
      return data.data.products;
    },
    async sellers() {
      const { data } = await client.get('/employees/sellable');
      return data.data;
    },
    async settings() {
      const { data } = await client.get('/settings/tenant');
      return data.data;
    },
    /** The POS checkout; `requestId` makes a retry return the first sale instead of selling twice. */
    async checkout(payload) {
      const { data } = await client.post('/checkout', payload, { timeout: 30_000 });
      return data.data.transaction;
    },
  };
}
