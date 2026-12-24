import { round2 } from '@/utils/format';

/**
 * Mobile POS cart around the POS's own cart store (stores/cart.js: lines, box pricing, stock limits, price changes,
 * totals), plus what a phone needs on top:
 * - the unfinished cart is kept on the phone and restored at the next launch (same paired device only);
 * - a checkout is written down before it is sent ("pending", with its requestId). If the answer never arrives (network
 *   lost, app closed, phone locked), the same request is sent again at the next chance: the server records a sale once
 *   per requestId and gives the first answer back, so a sale is never made twice. While a checkout is pending the cart
 *   cannot change.
 */
export const CART_KEY = 'caissepro_mobile_cart';
export const PENDING_KEY = 'caissepro_mobile_pending';
const CART_VERSION = 1;
const MAX_AGE_MS = 7 * 86400_000; // an older unfinished cart is not restored (prices and stock have moved on)

/** What is kept of the cart: its lines and TVA choice, for this paired phone. */
export function cartSnapshot(cart, deviceId, now = Date.now()) {
  return { v: CART_VERSION, deviceId, savedAt: now, items: cart.items, applyTva: cart.applyTva, taxRate: cart.taxRate };
}

/** Puts a kept cart back; false when there is none, it belongs to another pairing, or it is too old. */
export function restoreCart(cart, snap, deviceId, now = Date.now()) {
  if (!snap || snap.v !== CART_VERSION || snap.deviceId !== deviceId || !Array.isArray(snap.items)) return false;
  if (now - Number(snap.savedAt || 0) > MAX_AGE_MS) return false;
  cart.clear();
  cart.items = snap.items;
  cart.setApplyTva(!!snap.applyTva);
  if (Number.isFinite(snap.taxRate)) cart.setTaxRate(snap.taxRate);
  return snap.items.length > 0;
}

/**
 * The checkout request for this cart: a direct sale paid by one method. Cash may be more than the total (the change
 * is given back and never recorded); any other method pays the total exactly.
 */
export function checkoutPayload(cart, { method = 'cash', received, employeeId, requestId }) {
  const base = cart.getCheckoutPayload();
  const total = round2(cart.total);
  const paid = method === 'cash' && Number(received) > total ? round2(Number(received)) : total;
  return {
    ...base,
    discountAmount: base.discountAmount || undefined,
    type: 'sale',
    employeeId: employeeId || undefined,
    payments: [{ method, amount: paid }],
    requestId,
  };
}

/** Change to give back for a cash payment (0 otherwise, or when not enough was received). */
export const changeDue = (total, method, received) => (method === 'cash' && Number(received) > total ? round2(Number(received) - total) : 0);

/** Whether the amount received covers the total (non-cash methods always pay the total). */
export const paymentCovers = (total, method, received) => method !== 'cash' || received === '' || received == null || Number(received) >= round2(total) - 0.004;

/** Network trouble (no answer, timeout, server unreachable): the checkout may or may not have been recorded. */
export const isUncertain = (e) => !e?.response || e.response.status >= 500 || e.code === 'ECONNABORTED';

/** A new request id for a checkout attempt (the sale's id on the server). */
export const newRequestId = () =>
  globalThis.crypto?.randomUUID?.() ??
  'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    return (c === 'x' ? r : (r & 0x3) | 0x8).toString(16);
  });
