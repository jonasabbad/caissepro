import { beforeEach, describe, expect, it } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { useCartStore } from '@/stores/cart';
import { CART_KEY, cartSnapshot, changeDue, checkoutPayload, isUncertain, newRequestId, paymentCovers, restoreCart } from './mobileCart';
import { forgetAll, loadJson, loadSecret, saveJson, saveSecret } from './deviceStore';
import { pairingCode, phoneName } from './useDeviceSession';

const cable = () => ({ id: 'p-cable', name: 'Câble USB-C', sku: 'CAB-1', barcode: '6111000000017', retailPrice: 50, costPrice: 20, stockQuantity: 10 });
const box = () => ({ id: 'p-box', name: 'Piles AA', sku: 'AA', barcode: '611', retailPrice: 5, costPrice: 2, stockQuantity: 40, packSize: 4, packRetailPrice: 18 });

describe('Mobile POS cart kept on the phone', () => {
  let cart;
  beforeEach(() => {
    localStorage.clear();
    setActivePinia(createPinia());
    cart = useCartStore();
  });

  it('comes back after the app is closed, with edited prices and box lines', () => {
    cart.addItem(cable(), 2);
    cart.updateItemPrice('p-cable', '45');
    cart.addPackItem(box());
    cart.setApplyTva(true);
    saveJson(CART_KEY, cartSnapshot(cart, 'dev-1'));

    setActivePinia(createPinia()); // a new launch
    const again = useCartStore();
    expect(restoreCart(again, loadJson(CART_KEY), 'dev-1')).toBe(true);
    expect(again.items.map((i) => [i.productId, i.quantity, i.unitPrice])).toEqual([
      ['p-cable', 2, 45],
      ['pack-p-box', 4, 4.5],
    ]);
    expect(again.applyTva).toBe(true);
    expect(again.subtotal).toBe(108);
  });

  it('is not restored for another pairing, nor after a week', () => {
    cart.addItem(cable());
    const snap = cartSnapshot(cart, 'dev-1', Date.now());
    expect(restoreCart(cart, snap, 'dev-2')).toBe(false);
    expect(restoreCart(cart, { ...snap, savedAt: Date.now() - 8 * 86400_000 }, 'dev-1')).toBe(false);
    expect(restoreCart(cart, null, 'dev-1')).toBe(false);
  });

  it('builds a direct-sale checkout with its request id', () => {
    cart.addItem(cable(), 2);
    const cash = checkoutPayload(cart, { method: 'cash', received: '150', employeeId: 'emp-1', requestId: 'r-1' });
    expect(cash).toMatchObject({ type: 'sale', employeeId: 'emp-1', requestId: 'r-1', payments: [{ method: 'cash', amount: 150 }], taxRate: 0 });
    expect(cash.items).toEqual([{ productId: 'p-cable', quantity: 2, unitPrice: 50, discount: 0, soldUnitId: undefined }]);
    // Card pays the total exactly; cash with nothing typed pays the total.
    expect(checkoutPayload(cart, { method: 'card', received: '500', requestId: 'r-2' }).payments).toEqual([{ method: 'card', amount: 100 }]);
    expect(checkoutPayload(cart, { method: 'cash', received: '', requestId: 'r-3' }).payments).toEqual([{ method: 'cash', amount: 100 }]);
  });

  it('box lines are sent as boxes', () => {
    cart.addPackItem(box());
    expect(checkoutPayload(cart, { requestId: 'r' }).items).toEqual([{ productId: 'p-box', quantity: 4, unitPrice: 4.5, discount: 0, soldUnitId: undefined, saleMode: 'pack' }]);
  });

  it('change, cover and uncertain answers', () => {
    expect(changeDue(100, 'cash', '150')).toBe(50);
    expect(changeDue(100, 'card', '150')).toBe(0);
    expect(paymentCovers(100, 'cash', '90')).toBe(false);
    expect(paymentCovers(100, 'cash', '')).toBe(true);
    expect(paymentCovers(100, 'card', '1')).toBe(true);
    expect(isUncertain({ code: 'ERR_NETWORK' })).toBe(true); // no answer at all
    expect(isUncertain({ response: { status: 502 } })).toBe(true);
    expect(isUncertain({ response: { status: 400 } })).toBe(false); // refused: nothing recorded
    expect(newRequestId()).toMatch(/^[0-9a-f-]{36}$/);
    expect(newRequestId()).not.toBe(newRequestId());
  });
});

describe('Pairing on the phone', () => {
  it('reads the one-time code from the QR code link or the code alone', () => {
    const code = 'AbCdEfGhIjKlMnOpQrStUvWxYz012345';
    expect(pairingCode(`https://caissepro.example/scanner#p=${code}`)).toBe(code);
    expect(pairingCode(code)).toBe(code);
    expect(pairingCode('https://caissepro.example/scanner')).toBe('');
    expect(pairingCode('6111000000017')).toBe(''); // a product barcode is not a pairing code
  });

  it('names the phone', () => {
    expect(phoneName('Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)')).toBe('iPhone');
    expect(phoneName('Mozilla/5.0 (Linux; Android 14; Pixel 7) AppleWebKit')).toBe('Android · Pixel 7');
  });

  it('keeps the device secret and forgets everything on disconnect', async () => {
    localStorage.clear();
    await saveSecret('secret-1');
    saveJson(CART_KEY, { v: 1 });
    expect(await loadSecret()).toBe('secret-1');
    await forgetAll([CART_KEY]);
    expect(await loadSecret()).toBe('');
    expect(loadJson(CART_KEY)).toBe(null);
  });
});
