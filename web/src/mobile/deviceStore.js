/**
 * What CaissePro Mobile keeps on the phone between launches: the device secret (pairing), the chosen mode, and the
 * unfinished cart / pending checkout (utils/mobileCart.js).
 *
 * The secret is the phone's only credential (no password, no session): losing it means pairing again, so it is kept
 * twice, in localStorage and in IndexedDB, and the browser is asked to keep this site's storage (persist()). Either copy
 * restores the other. On iPhone each place has its own storage: the app added to the Home Screen does not share it
 * with Safari, which is why the app pairs by scanning the QR code itself (see ScannerView).
 */
const SECRET_KEY = 'caissepro_scanner_device';
const MODE_KEY = 'caissepro_mobile_mode';
// 12-hour links of the first version, and the old phone-cashier mode (it opened the computer's POS at /app/pos).
const OLD_KEYS = ['caissepro_scanner_token', 'phone_scanner_token', 'caissepro_scanner_mode'];
const DB_NAME = 'caissepro-mobile';
const STORE = 'kv';

function ls(fn, fallback) {
  try {
    return fn(globalThis.localStorage);
  } catch {
    return fallback; // private mode, or storage refused
  }
}

function idb() {
  return new Promise((resolve, reject) => {
    if (!globalThis.indexedDB) return reject(new Error('no indexedDB'));
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}
async function idbGet(key) {
  const db = await idb();
  return new Promise((resolve, reject) => {
    const r = db.transaction(STORE, 'readonly').objectStore(STORE).get(key);
    r.onsuccess = () => resolve(r.result ?? null);
    r.onerror = () => reject(r.error);
  }).finally(() => db.close());
}
async function idbSet(key, value) {
  const db = await idb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, 'readwrite');
    if (value == null) tx.objectStore(STORE).delete(key);
    else tx.objectStore(STORE).put(value, key);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  }).finally(() => db.close());
}

/** The saved device secret ('' when not paired); a copy found in only one place is written back to the other. */
export async function loadSecret() {
  ls((s) => OLD_KEYS.forEach((k) => s.removeItem(k)));
  const fromLs = ls((s) => s.getItem(SECRET_KEY) || '', '');
  const fromDb = await idbGet(SECRET_KEY).catch(() => null);
  const secret = fromLs || fromDb || '';
  if (secret && !fromLs) ls((s) => s.setItem(SECRET_KEY, secret));
  if (secret && !fromDb) await idbSet(SECRET_KEY, secret).catch(() => undefined);
  return secret;
}

/** Saves (or, with '', forgets) the device secret in both places. */
export async function saveSecret(secret) {
  ls((s) => (secret ? s.setItem(SECRET_KEY, secret) : s.removeItem(SECRET_KEY)));
  await idbSet(SECRET_KEY, secret || null).catch(() => undefined);
  if (secret) await keepStorage();
}

/** Asks the browser not to clear this site's storage on its own (granted to installed apps on Android and iOS). */
export async function keepStorage() {
  try {
    if (navigator.storage?.persist && !(await navigator.storage.persisted())) return await navigator.storage.persist();
    return true;
  } catch {
    return false;
  }
}

/** 'pos' or 'scanner': the mode the phone was in, restored at the next launch. */
export const loadMode = () => ls((s) => (s.getItem(MODE_KEY) === 'scanner' ? 'scanner' : s.getItem(MODE_KEY) === 'pos' ? 'pos' : ''), '');
export const saveMode = (mode) => ls((s) => s.setItem(MODE_KEY, mode));

/** JSON values kept on the phone (cart, pending checkout). */
export const loadJson = (key, fallback = null) =>
  ls((s) => {
    const raw = s.getItem(key);
    if (!raw) return fallback;
    try {
      return JSON.parse(raw);
    } catch {
      return fallback;
    }
  }, fallback);
export const saveJson = (key, value) => ls((s) => (value == null ? s.removeItem(key) : s.setItem(key, JSON.stringify(value))));

/** Forgets everything this phone kept for CaissePro Mobile (after "Disconnect this phone" or a revocation). */
export async function forgetAll(keys = []) {
  await saveSecret('');
  ls((s) => [MODE_KEY, ...keys].forEach((k) => s.removeItem(k)));
}
