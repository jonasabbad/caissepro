<script setup>
import { computed, nextTick, onActivated, onBeforeUnmount, onDeactivated, onMounted, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import {
  ArrowPathIcon,
  ArrowsPointingInIcon,
  ArrowsPointingOutIcon,
  CheckCircleIcon,
  Cog6ToothIcon,
  ComputerDesktopIcon,
  ExclamationTriangleIcon,
  MagnifyingGlassIcon,
  MinusIcon,
  PlusIcon,
  ShoppingCartIcon,
  TrashIcon,
  VideoCameraSlashIcon,
  XMarkIcon,
} from '@heroicons/vue/24/outline';
import { useCartStore } from '@/stores/cart';
import { useBarcodeCamera } from '@/composables/useBarcodeCamera';
import { apiErrorMessage } from '@/api/http';
import { formatCurrency, round2 } from '@/utils/format';
import { lineFigures } from '@/utils/posScan';
import { closeKeyboard } from '@/utils/scanFocus';
import { CART_KEY, PENDING_KEY, cartSnapshot, changeDue, checkoutPayload, isUncertain, newRequestId, paymentCovers, restoreCart } from '@/mobile/mobileCart';
import { loadJson, saveJson } from '@/mobile/deviceStore';
import PackChoiceModal from '@/components/pos/PackChoiceModal.vue';
import CartLinePrice from '@/components/pos/CartLinePrice.vue';

/**
 * Mobile POS (CaissePro Mobile, POS mode), laid out like the POS's own phone cashier (components/pos/PosScanSheet.vue):
 * camera always on at the top, the last scanned product (selling price, cost, stock, this line's price, total and
 * profit), search, the whole cart, and the total with Checkout always at the bottom.
 * It sells as the user who paired the phone: lines, box pricing, stock limits and price changes are the POS's own cart
 * store; the sale is the POS checkout on the server (same prices, stock, limits and permissions). Costs and profit only
 * for an account that may see them. The unfinished cart and a checkout waiting for its answer are kept on the phone
 * (mobile/mobileCart.js).
 */
const props = defineProps({
  session: { type: Object, required: true },
  api: { type: Function, required: true }, // () => phone API (api/scanner.js)
  handleError: { type: Function, required: true }, // 401 → pairing ended, 403 → sales off, network → offline
  online: { type: Boolean, default: true },
});
const emit = defineEmits(['scanner', 'settings']);
const { t } = useI18n();
const cart = useCartStore();
const deviceId = computed(() => props.session.device.id);
const money = computed(() => !!props.session.pos?.seesMoney);

// ── Cart kept on the phone ──
const pending = ref(loadJson(PENDING_KEY)); // { requestId, payload, change, startedAt }: a checkout not yet confirmed
restoreCart(cart, loadJson(CART_KEY), deviceId.value);
watch(
  () => [cart.items, cart.applyTva, cart.taxRate],
  () => saveJson(CART_KEY, cart.isEmpty ? null : cartSnapshot(cart, deviceId.value)),
  { deep: true },
);
const locked = computed(() => !!pending.value);

// ── Business settings and sellers ──
const methods = ref(['cash', 'card']);
const sellers = ref([]);
const sellerId = ref(cart.selectedEmployeeId || '');
const picksSeller = computed(() => !!props.session.pos?.picksSeller && sellers.value.length > 0);
async function loadSetup() {
  try {
    const [s, e] = await Promise.all([props.api().settings(), props.session.pos?.picksSeller ? props.api().sellers() : null]);
    const list = (s?.settings?.defaultPaymentMethods || []).filter((m) => m !== 'credit');
    if (list.length) methods.value = list.includes('cash') ? list : ['cash', ...list];
    if (cart.isEmpty) {
      cart.setApplyTva(!!s?.applyTva);
      if (Number.isFinite(Number(s?.settings?.taxRate))) cart.setTaxRate(Number(s.settings.taxRate));
    }
    if (e) {
      sellers.value = e.employees || [];
      if (!sellers.value.some((x) => x.id === sellerId.value)) sellerId.value = e.selfEmployeeId || '';
    }
  } catch (err) {
    await props.handleError(err);
  }
}

// ── Feedback: problems in a bar under the camera; an added product shows in the "last scanned" card ──
const feedback = ref(null); // { type: 'error' | 'info', text, at }
const announce = ref('');
let feedbackTimer = 0;
function say(type, text) {
  if (type === 'ok') {
    announce.value = text;
    feedback.value = null;
    return;
  }
  feedback.value = { type, text, at: Date.now() };
  clearTimeout(feedbackTimer);
  feedbackTimer = setTimeout(() => (feedback.value = null), type === 'error' ? 6000 : 4000);
}

// ── Last scanned product: follows its live cart line (quantity, edited price, total) ──
const lastLineId = ref(null);
const pulse = ref(0);
function shown(lineId, text, type = 'ok') {
  lastLineId.value = lineId;
  pulse.value = Date.now();
  say(type, text);
}
const lastLine = computed(() => cart.items.find((i) => i.productId === lastLineId.value) ?? null);
const fig = computed(() => lineFigures(lastLine.value, cart.items));
const lastCode = computed(() => {
  const p = lastLine.value?.product;
  return lastLine.value?.soldUnit?.imei || p?.barcode || p?.sku || '';
});
const stockTone = computed(() => {
  const f = fig.value;
  if (!f || lastLine.value?.soldUnit) return 'text-gray-900';
  return f.left <= 0 ? 'text-danger-700' : f.left <= 3 ? 'text-warning-700' : 'text-success-700';
});

// ── Adding products ──
const snapshot = (p) => ({
  id: p.id,
  name: p.name,
  sku: p.sku,
  barcode: p.barcode,
  retailPrice: Number(p.retailPrice),
  costPrice: Number(p.costPrice ?? 0),
  stockQuantity: p.stockQuantity,
  variants: p.variants,
  packSize: p.packSize,
  packCostPrice: p.packCostPrice,
  packRetailPrice: p.packRetailPrice,
  imageUrl: p.imageUrl,
});
const inCartOf = (id) => cart.items.filter((i) => !i.soldUnit && (i.realProductId ?? i.productId) === id).reduce((s, i) => s + i.quantity, 0);
const packProduct = ref(null);
const qtyOf = (lineId) => cart.items.find((i) => i.productId === lineId)?.quantity ?? 0;

function addProduct(p) {
  if (locked.value) return say('info', t('scan.mobile.pendingLocked'));
  if (Number(p.stockQuantity) - inCartOf(p.id) <= 0) {
    const device = p.variants?.brand && p.variants?.model;
    return say('error', Number(p.stockQuantity) <= 0 ? `${p.name} — ${t('pos.outOfStockLong')}${device ? ` ${t('scan.mobile.scanImei')}` : ''}` : t('pos.noStockLeft', { name: p.name }));
  }
  if (Number(p.packSize) > 1) return (packProduct.value = p);
  cart.addItem(snapshot(p));
  shown(p.id, t('pos.scanSheet.added', { name: p.name, n: qtyOf(p.id) }));
}
function packUnit() {
  const p = packProduct.value;
  packProduct.value = null;
  cart.addItem(snapshot(p));
  shown(p.id, t('pos.scanSheet.added', { name: p.name, n: qtyOf(p.id) }));
}
function packBox() {
  const p = packProduct.value;
  packProduct.value = null;
  if (cart.addPackItem(snapshot(p))) shown(`pack-${p.id}`, t('pos.scanSheet.added', { name: p.name, n: qtyOf(`pack-${p.id}`) }));
  else say('error', t('pos.noStockLeft', { name: p.name }));
}
function addUnit(u) {
  if (locked.value) return say('info', t('scan.mobile.pendingLocked'));
  const name = `${u.brand} ${u.model}`;
  if (u.soldAt) return say('error', t('scan.mobile.unitSold', { name }));
  const existing = cart.items.find((i) => i.soldUnitId === u.id);
  if (existing) return shown(existing.productId, t('scan.mobile.alreadyInCart', { name }), 'info');
  cart.addItem(
    {
      id: `unit-${u.id}`,
      name,
      sku: u.imei || u.serialNumber || u.id,
      barcode: u.imei,
      retailPrice: Number(u.salePrice),
      costPrice: Number(u.purchasePrice ?? 0) + Number(u.repairCost || 0),
      stockQuantity: 1,
      variants: { brand: u.brand, model: u.model, storage: u.storage || '', color: u.color || '' },
    },
    1,
    { id: u.id, imei: u.imei, serialNumber: u.serialNumber, condition: u.condition },
  );
  shown(`unit-${u.id}`, u.reservedAt ? t('scan.mobile.unitReserved', { name }) : t('pos.scanSheet.added', { name, n: 1 }), u.reservedAt ? 'info' : 'ok');
}

// ── Camera: always on while this screen is shown (the same barcode held in view counts once) ──
const video = ref(null);
const looking = ref(false);
const { status, error: cameraError, start, stop, submit } = useBarcodeCamera(video, onCode, { continuous: true });
const cameraProblem = computed(() => status.value === 'error');
async function onCode(code) {
  if (locked.value) return say('info', t('scan.mobile.pendingLocked'));
  looking.value = true;
  try {
    const r = await props.api().lookup(code);
    const units = (r.units || []).filter((u) => !u.soldAt);
    if (units.length === 1) addUnit(units[0]);
    else if (r.products?.length === 1) addProduct(r.products[0]);
    else if (r.products?.length > 1) {
      query.value = code;
      results.value = r.products;
    } else if (r.units?.length) say('error', t('scan.mobile.unitSold', { name: `${r.units[0].brand} ${r.units[0].model}` }));
    else say('error', t('pos.scanSheet.unknown', { code }));
  } catch (e) {
    if (!(await props.handleError(e))) say('error', apiErrorMessage(e));
    else if (!e?.response) say('error', t('scan.phone.offline'));
  } finally {
    looking.value = false;
  }
}

// Camera size: big to aim, small to see more of the cart (remembered on this phone, as on the POS).
const COMPACT_KEY = 'pos_scan_camera_compact';
const compact = ref(loadJson(COMPACT_KEY, 0) === 1);
function toggleCompact() {
  compact.value = !compact.value;
  saveJson(COMPACT_KEY, compact.value ? 1 : 0);
}

// Locked phone, other app or Scanner mode: the camera is released, and opened again when coming back.
let active = true;
function resume() {
  if (active && document.visibilityState === 'visible' && status.value !== 'scanning' && status.value !== 'starting') start();
}
function onVisibility() {
  if (document.visibilityState === 'hidden') stop();
  else resume();
}
onDeactivated(() => ((active = false), stop()));
onActivated(() => ((active = true), resume()));

// ── Search ──
const query = ref('');
const results = ref([]);
const searching = ref(false);
let searchTimer = 0;
let searchSeq = 0;
watch(query, (q) => {
  clearTimeout(searchTimer);
  const text = q.trim();
  if (text.length < 2) {
    results.value = [];
    searching.value = false;
    return;
  }
  searching.value = true;
  searchTimer = setTimeout(async () => {
    const seq = ++searchSeq;
    try {
      const list = await props.api().searchProducts(text, 8);
      if (seq === searchSeq) results.value = list;
    } catch (e) {
      if (seq === searchSeq) results.value = [];
      if (!(await props.handleError(e))) say('error', apiErrorMessage(e));
    } finally {
      if (seq === searchSeq) searching.value = false;
    }
  }, 250);
});
// Enter: a product whose barcode / SKU is exactly what was typed, else the code is looked up like a scan.
function submitSearch() {
  const text = query.value.trim();
  if (!text) return;
  const exact = results.value.find((p) => p.barcode === text || p.sku === text);
  if (exact) return pick(exact);
  if (results.value.length === 1) return pick(results.value[0]);
  submit(text); // a code typed or sent by a Bluetooth scanner
  query.value = '';
}
function pick(p) {
  addProduct(p);
  query.value = '';
  results.value = [];
}

// ── Cart ──
const lines = computed(() => [...cart.items].reverse()); // last scanned first
const shownQty = (item) => (item.saleMode === 'pack' ? item.quantity / (item.packSize || 1) : item.quantity);
const signed = (n) => formatCurrency(n, 'DH', n > 0 ? '+' : '');

// ── Checkout ──
const sheet = ref(false);
const method = ref('cash');
const received = ref('');
const paying = ref(false);
const payError = ref('');
const done = ref(null); // { number, total, change }
const total = computed(() => round2(cart.total));
const change = computed(() => changeDue(total.value, method.value, received.value));
const covers = computed(() => paymentCovers(total.value, method.value, received.value));
const needsSeller = computed(() => picksSeller.value && !sellerId.value);

function openCheckout() {
  if (cart.isEmpty || locked.value) return;
  payError.value = '';
  received.value = '';
  method.value = methods.value[0] || 'cash';
  closeKeyboard();
  sheet.value = true;
}
async function send(p) {
  paying.value = true;
  payError.value = '';
  try {
    const tx = await props.api().checkout(p.payload);
    // Recorded (now, or by an earlier attempt that lost its answer): the cart is finished.
    done.value = { number: tx.transactionNumber, total: Number(tx.totalAmount), change: p.change ?? 0 };
    pending.value = null;
    saveJson(PENDING_KEY, null);
    cart.clear();
    saveJson(CART_KEY, null);
    lastLineId.value = null;
    sheet.value = false;
  } catch (e) {
    if (e?.response?.status === 401) {
      await props.handleError(e);
    } else if (isUncertain(e)) {
      // No answer: the sale may be recorded. It stays pending and is sent again with the same id (never sold twice).
      payError.value = t('scan.mobile.uncertain');
      if (!e?.response) await props.handleError(e);
    } else {
      // Refused (stock, price limit, seller…): nothing recorded; the cart can be corrected.
      pending.value = null;
      saveJson(PENDING_KEY, null);
      payError.value = apiErrorMessage(e);
    }
  } finally {
    paying.value = false;
  }
}
function confirmCheckout() {
  if (paying.value || !covers.value || needsSeller.value) return;
  if (picksSeller.value) cart.setSelectedEmployee(sellerId.value);
  const payload = checkoutPayload(cart, { method: method.value, received: received.value, employeeId: picksSeller.value ? sellerId.value : null, requestId: newRequestId() });
  pending.value = { requestId: payload.requestId, payload, change: change.value, startedAt: Date.now() };
  saveJson(PENDING_KEY, pending.value);
  send(pending.value);
}
const retryPending = () => pending.value && send(pending.value);
/** Gives up on a checkout whose answer never came (after checking the sales list on a computer). */
function abandonPending() {
  pending.value = null;
  saveJson(PENDING_KEY, null);
  payError.value = '';
}
// Back online: a pending checkout is sent again by itself.
watch(
  () => props.online,
  (on) => on && pending.value && !paying.value && send(pending.value),
);

onMounted(async () => {
  loadSetup();
  document.addEventListener('visibilitychange', onVisibility);
  if (pending.value && props.online) send(pending.value);
  await nextTick();
  closeKeyboard();
  resume();
});
onBeforeUnmount(() => {
  document.removeEventListener('visibilitychange', onVisibility);
  clearTimeout(feedbackTimer);
  clearTimeout(searchTimer);
});
const methodLabel = (m) => t(`refunds.methods.${m}`);
</script>

<template>
  <section class="flex h-[100dvh] w-full flex-col overflow-hidden bg-gray-50" :aria-label="t('pos.scanSheet.title')" data-testid="mobile-pos">
    <!-- Header -->
    <header class="shrink-0 border-b border-gray-100 bg-white" style="padding-top: env(safe-area-inset-top)">
      <div class="flex h-12 items-center justify-between gap-1 ps-3 pe-2">
        <h1 class="flex min-w-0 items-center gap-1.5 text-base font-semibold text-gray-900">
          <span class="h-2 w-2 shrink-0 rounded-full" :class="online ? 'bg-success-500' : 'animate-pulse bg-warning-500'" :title="online ? t('scan.mobile.online') : t('scan.mobile.reconnecting')" data-testid="mobile-connection-dot" />
          <span class="truncate">{{ t('pos.scanSheet.title') }}</span>
        </h1>
        <div class="flex shrink-0 items-center">
          <button
            type="button"
            class="inline-flex h-9 items-center gap-1 rounded-full border border-gray-200 px-2.5 text-xs font-semibold text-gray-700 hover:bg-gray-50"
            :title="t('pos.scanSheet.backToScannerHint')"
            data-testid="mobile-mode-scanner"
            @click="emit('scanner')"
          >
            <ComputerDesktopIcon class="h-4 w-4" /> {{ t('pos.scanSheet.backToScanner') }}
          </button>
          <button
            type="button"
            class="inline-flex h-11 w-10 items-center justify-center rounded-full text-gray-500 hover:bg-gray-100"
            :aria-label="compact ? t('pos.scanSheet.cameraBigger') : t('pos.scanSheet.cameraSmaller')"
            :title="compact ? t('pos.scanSheet.cameraBigger') : t('pos.scanSheet.cameraSmaller')"
            :aria-pressed="compact"
            @click="toggleCompact"
          >
            <ArrowsPointingOutIcon v-if="compact" class="h-5 w-5" />
            <ArrowsPointingInIcon v-else class="h-5 w-5" />
          </button>
          <button type="button" class="inline-flex h-11 w-10 items-center justify-center rounded-full text-gray-500 hover:bg-gray-100" :aria-label="t('scan.mobile.settings')" data-testid="mobile-settings" @click="emit('settings')">
            <Cog6ToothIcon class="h-6 w-6" />
          </button>
        </div>
      </div>
    </header>

    <!-- Connection notices (offline, sales turned off…) -->
    <slot name="notices" />

    <!-- Camera: stays on, always in view -->
    <div dir="ltr" :class="['relative shrink-0 bg-black transition-[height] duration-200 ease-out motion-reduce:transition-none', compact ? 'h-24' : 'h-[24dvh] min-h-[9rem]']">
      <video ref="video" class="h-full w-full object-cover" muted playsinline />
      <div v-if="status === 'scanning'" :class="['pointer-events-none absolute top-1/2 -translate-y-1/2 rounded-xl border-2 border-white/80', compact ? 'inset-x-6 h-14' : 'inset-x-10 h-24']">
        <div class="absolute inset-x-2 top-1/2 h-0.5 bg-danger-500/80" />
      </div>
      <div v-if="status === 'starting'" class="absolute inset-0 flex items-center justify-center text-sm text-white/80" dir="auto">
        <ArrowPathIcon class="me-2 h-5 w-5 animate-spin" /> {{ t('scan.starting') }}
      </div>
      <div v-if="cameraProblem" class="absolute inset-0 flex flex-col items-center justify-center gap-1.5 p-3 text-center text-sm text-white" role="alert">
        <VideoCameraSlashIcon v-if="!compact" class="h-7 w-7 text-white/70" />
        <p dir="auto">{{ t(`scan.errors.${cameraError}`) }}</p>
        <p class="text-xs text-white/70" dir="auto">{{ t('pos.scanSheet.useSearch') }}</p>
        <button v-if="cameraError !== 'insecure'" type="button" class="btn-secondary btn-sm" @click="start">{{ t('common.retry') }}</button>
      </div>
      <p v-if="status === 'scanning' && !compact" class="pointer-events-none absolute inset-x-0 bottom-2 text-center text-xs text-white/80" dir="auto">{{ t('pos.scanSheet.aim') }}</p>
      <div v-if="looking" class="absolute end-2 top-2 rounded-full bg-black/60 p-1.5"><ArrowPathIcon class="h-4 w-4 animate-spin text-white" /></div>
    </div>

    <!-- Unknown code, out of stock, sale waiting… -->
    <div aria-live="assertive" class="shrink-0">
      <div
        v-if="feedback"
        :key="feedback.at"
        :class="['flex items-start gap-2 px-4 py-2.5 text-sm font-medium', feedback.type === 'error' ? 'bg-danger-50 text-danger-700' : 'bg-warning-50 text-warning-800']"
        data-testid="mobile-pos-message"
      >
        <ExclamationTriangleIcon class="mt-0.5 h-5 w-5 shrink-0" />
        <span class="min-w-0 break-words">{{ feedback.text }}</span>
      </div>
    </div>
    <p class="sr-only" aria-live="polite">{{ announce }}</p>

    <!-- Scrolls under the camera: sale result, last scanned product, search, cart -->
    <div class="min-h-0 flex-1 overflow-y-auto overscroll-contain">
      <!-- Sale recorded -->
      <section v-if="done" class="mx-3 mt-3 rounded-2xl border border-success-200 bg-success-50 p-3 text-success-900" role="status" data-testid="mobile-pos-done">
        <div class="flex items-start justify-between gap-3">
          <div class="min-w-0">
            <p class="flex items-center gap-1.5 font-semibold"><CheckCircleIcon class="h-5 w-5" /> {{ t('scan.mobile.saleDone') }}</p>
            <p class="mt-0.5 font-mono text-xs" dir="ltr">{{ done.number }}</p>
          </div>
          <p class="shrink-0 text-xl font-bold tabular-nums">{{ formatCurrency(done.total) }}</p>
        </div>
        <p v-if="done.change > 0" class="mt-1 text-sm font-semibold">{{ t('scan.mobile.giveChange', { amount: formatCurrency(done.change) }) }}</p>
        <button type="button" class="btn-secondary btn-sm mt-2" @click="done = null">{{ t('scan.mobile.newSale') }}</button>
      </section>

      <!-- A checkout waiting for its answer -->
      <section v-if="pending && !sheet" class="mx-3 mt-3 rounded-2xl border border-warning-200 bg-warning-50 p-3 text-sm text-warning-900" role="alert" data-testid="mobile-pos-pending">
        <p class="flex items-center gap-1.5 font-semibold"><ExclamationTriangleIcon class="h-5 w-5" /> {{ t('scan.mobile.pendingTitle') }}</p>
        <p class="mt-1">{{ t('scan.mobile.pendingHint') }}</p>
        <div class="mt-2 flex gap-2">
          <button type="button" class="btn-primary btn-sm" :disabled="paying" @click="retryPending"><ArrowPathIcon class="h-4 w-4" :class="paying && 'animate-spin'" /> {{ t('common.retry') }}</button>
          <button type="button" class="btn-secondary btn-sm" :disabled="paying" @click="abandonPending">{{ t('scan.mobile.abandon') }}</button>
        </div>
        <p class="mt-1 text-xs">{{ t('scan.mobile.abandonHint') }}</p>
      </section>

      <!-- Last scanned product -->
      <Transition name="scan-card">
        <article v-if="lastLine && fig" :key="pulse" class="mx-3 mt-3 rounded-2xl border border-gray-200 bg-white p-3 shadow-sm" :aria-label="t('pos.scanSheet.lastScanned')" data-testid="mobile-pos-last">
          <div class="flex items-start justify-between gap-3">
            <div class="min-w-0">
              <p class="text-[11px] font-medium uppercase tracking-wide text-gray-500">{{ t('pos.scanSheet.lastScanned') }}</p>
              <p class="mt-0.5 text-base font-semibold leading-snug text-gray-900">{{ lastLine.saleMode === 'pack' ? t('pos.packLineName', { name: lastLine.product.name, size: lastLine.packSize }) : lastLine.product.name }}</p>
              <p v-if="lastCode" class="truncate font-mono text-xs text-gray-500" dir="ltr">{{ lastCode }}</p>
            </div>
            <div class="shrink-0 rounded-xl bg-gray-900 px-3 py-1.5 text-center text-white">
              <p class="text-[10px] font-medium uppercase tracking-wide text-white/70">{{ t('pos.scanSheet.inCart') }}</p>
              <p class="text-xl font-bold leading-tight tabular-nums">× {{ fig.quantity }}</p>
            </div>
          </div>

          <dl :class="['mt-3 grid gap-2', money ? 'grid-cols-2' : 'grid-cols-1']">
            <!-- Selling price: blue -->
            <div class="rounded-xl border border-primary-200 bg-primary-50 px-3 py-2">
              <dt class="text-xs font-semibold text-primary-700">{{ fig.perBox ? t('pos.scanSheet.sellingPriceBox', { n: fig.perBox }) : t('pos.scanSheet.sellingPrice') }}</dt>
              <dd class="mt-0.5 text-xl font-bold tabular-nums text-primary-900">{{ formatCurrency(fig.sellingPrice) }}</dd>
            </div>
            <!-- Cost: orange, never mistaken for the price -->
            <div v-if="money" class="rounded-xl border border-orange-200 bg-orange-50 px-3 py-2">
              <dt class="text-xs font-semibold text-orange-700">{{ fig.perBox ? t('pos.scanSheet.costBox', { n: fig.perBox }) : t('pos.scanSheet.cost') }}</dt>
              <dd class="mt-0.5 text-xl font-bold tabular-nums text-orange-800">{{ formatCurrency(fig.cost) }}</dd>
            </div>
          </dl>

          <!-- Stock: its own card -->
          <div class="mt-2 flex items-center justify-between gap-3 rounded-xl border border-gray-200 bg-gray-50 px-3 py-2">
            <p class="text-xs font-semibold text-gray-600">{{ t('pos.scanSheet.stock') }}</p>
            <p v-if="lastLine.soldUnit" class="text-sm font-semibold text-gray-900">{{ t('pos.scanSheet.device') }}</p>
            <p v-else class="text-end text-sm">
              <span class="font-semibold text-gray-900">{{ t('pos.scanSheet.inStock', { n: fig.stock }) }}</span>
              <span :class="['block text-xs font-medium', stockTone]">{{ t('pos.scanSheet.stockLeft', { n: fig.left }) }}</span>
            </p>
          </div>

          <!-- This line: price for this sale (editable), total, profit -->
          <div class="mt-2 flex items-end justify-between gap-3 border-t border-gray-100 pt-2">
            <CartLinePrice v-if="!locked" :item="lastLine" />
            <p v-else class="mt-1 text-sm tabular-nums text-gray-600">{{ formatCurrency(lastLine.unitPrice) }}</p>
            <div class="shrink-0 text-end">
              <p class="text-lg font-bold tabular-nums text-gray-900">{{ formatCurrency(fig.total) }}</p>
              <p v-if="money" :class="['text-xs font-medium tabular-nums', fig.profit >= 0 ? 'text-success-700' : 'text-danger-700']">{{ t('pos.profit') }} {{ signed(fig.profit) }}</p>
            </div>
          </div>
        </article>
      </Transition>

      <!-- Search (name, barcode or SKU; a Bluetooth scanner types here too) -->
      <div class="relative px-3 pt-3">
        <form role="search" @submit.prevent="submitSearch">
          <label for="mobile-pos-search" class="sr-only">{{ t('pos.scanSheet.searchLabel') }}</label>
          <div class="relative">
            <MagnifyingGlassIcon class="pointer-events-none absolute start-3 top-1/2 h-5 w-5 -translate-y-1/2 text-gray-400" />
            <input
              id="mobile-pos-search"
              v-model="query"
              type="search"
              enterkeyhint="search"
              autocomplete="off"
              class="input h-11 bg-white ps-10 text-base"
              :disabled="locked"
              :placeholder="t('pos.scanSheet.searchPlaceholder')"
              data-testid="mobile-pos-search"
            />
          </div>
        </form>
        <ul
          v-if="query.trim().length >= 2"
          class="absolute inset-x-3 top-full z-10 mt-1 max-h-64 overflow-y-auto rounded-xl border border-gray-200 bg-white py-1 shadow-lg"
          role="listbox"
          :aria-label="t('pos.scanSheet.searchLabel')"
          data-testid="mobile-pos-results"
        >
          <li v-if="searching" class="px-3 py-3 text-sm text-gray-500">{{ t('common.loading') }}</li>
          <li v-else-if="!results.length" class="px-3 py-3 text-sm text-gray-500">{{ t('pos.scanSheet.noResults') }}</li>
          <li v-for="p in searching ? [] : results" :key="p.id" role="option" :aria-selected="false">
            <button type="button" class="flex w-full items-center justify-between gap-3 px-3 py-2.5 text-start hover:bg-gray-50 active:bg-gray-100" @click="pick(p)">
              <span class="min-w-0">
                <span class="block truncate text-sm font-medium text-gray-900">{{ p.name }}</span>
                <span class="block truncate text-xs text-gray-500" dir="ltr">{{ p.barcode || p.sku }}</span>
              </span>
              <span class="shrink-0 text-end">
                <span class="block text-sm font-semibold text-primary-700">{{ formatCurrency(Number(p.retailPrice)) }}</span>
                <span v-if="money && p.costPrice != null" class="block text-xs text-orange-700">{{ t('pos.scanSheet.cost') }} {{ formatCurrency(Number(p.costPrice)) }}</span>
                <span :class="['block text-xs', Number(p.stockQuantity) > 0 ? 'text-gray-500' : 'text-danger-600']">{{ t('scan.stock', { n: p.stockQuantity }) }}</span>
              </span>
            </button>
          </li>
        </ul>
      </div>

      <!-- Cart -->
      <div v-if="cart.isEmpty" class="flex flex-col items-center justify-center gap-1 px-6 py-10 text-center text-gray-400">
        <ShoppingCartIcon class="h-10 w-10" />
        <p class="text-sm font-medium">{{ t('pos.scanSheet.empty') }}</p>
      </div>
      <section v-else class="mx-3 my-3 overflow-hidden rounded-2xl border border-gray-200 bg-white" :aria-label="t('pos.cart')">
        <h2 class="border-b border-gray-100 px-3 py-2 text-xs font-semibold uppercase tracking-wide text-gray-500">{{ t('pos.scanSheet.cartTitle', { n: cart.itemCount }) }}</h2>
        <ul class="divide-y divide-gray-100">
          <li
            v-for="item in lines"
            :key="item.productId"
            :class="['px-3 py-3 transition-colors duration-300 motion-reduce:transition-none', item.productId === lastLineId && 'bg-primary-50/40']"
            data-testid="mobile-pos-line"
          >
            <div class="flex items-start justify-between gap-3">
              <div class="min-w-0 flex-1">
                <p class="text-sm font-medium leading-snug text-gray-900">{{ item.saleMode === 'pack' ? t('pos.packLineName', { name: item.product.name, size: item.packSize }) : item.product.name }}</p>
                <p v-if="item.soldUnit" class="truncate font-mono text-xs text-gray-500" dir="ltr">{{ item.soldUnit.imei || item.soldUnit.serialNumber }}</p>
                <CartLinePrice v-if="!locked" :item="item" />
                <p v-else class="mt-1 text-sm tabular-nums text-gray-600">{{ formatCurrency(item.unitPrice) }}</p>
              </div>
              <div class="shrink-0 text-end">
                <p class="text-base font-bold tabular-nums text-gray-900">{{ formatCurrency(item.total) }}</p>
                <p v-if="money" :class="['text-xs tabular-nums', item.profit >= 0 ? 'text-success-600' : 'text-danger-600']">{{ signed(item.profit) }}</p>
              </div>
            </div>
            <div class="mt-2 flex items-center justify-between">
              <div v-if="!item.soldUnit" class="flex items-center gap-1">
                <button
                  type="button"
                  class="inline-flex h-10 w-10 items-center justify-center rounded-lg border border-gray-200 bg-white active:bg-gray-100 disabled:opacity-40"
                  :disabled="locked"
                  :aria-label="t('pos.scanSheet.less', { name: item.product.name })"
                  @click="cart.updateItemQuantity(item.productId, item.quantity - 1)"
                >
                  <MinusIcon class="h-4 w-4" />
                </button>
                <span class="w-10 text-center text-base font-semibold tabular-nums" aria-live="polite">{{ shownQty(item) }}</span>
                <button
                  type="button"
                  class="inline-flex h-10 w-10 items-center justify-center rounded-lg border border-gray-200 bg-white active:bg-gray-100 disabled:opacity-40"
                  :disabled="locked"
                  :aria-label="t('pos.scanSheet.more', { name: item.product.name })"
                  data-testid="mobile-pos-more"
                  @click="cart.updateItemQuantity(item.productId, item.quantity + 1)"
                >
                  <PlusIcon class="h-4 w-4" />
                </button>
              </div>
              <span v-else class="text-xs text-gray-500">{{ t('pos.uniqueItem') }}</span>
              <button
                type="button"
                class="inline-flex h-10 w-10 items-center justify-center rounded-lg text-gray-400 hover:text-danger-600 active:bg-gray-100 disabled:opacity-40"
                :disabled="locked"
                :aria-label="t('pos.scanSheet.remove', { name: item.product.name })"
                @click="cart.removeItem(item.productId)"
              >
                <TrashIcon class="h-5 w-5" />
              </button>
            </div>
          </li>
        </ul>
      </section>
    </div>

    <!-- Totals + checkout, always in view -->
    <footer class="shrink-0 border-t border-gray-200 bg-white px-4 pb-[max(0.75rem,env(safe-area-inset-bottom))] pt-2.5 shadow-[0_-4px_12px_-6px_rgb(0_0_0/0.15)]">
      <dl class="flex flex-wrap items-center gap-x-4 gap-y-0.5 text-xs text-gray-600">
        <div class="flex gap-1"><dt>{{ t('pos.subtotal') }}</dt><dd class="font-semibold tabular-nums text-gray-900">{{ formatCurrency(cart.subtotal) }}</dd></div>
        <div v-if="cart.taxAmount > 0" class="flex gap-1"><dt>{{ t('pos.tax') }}</dt><dd class="font-semibold tabular-nums text-gray-900">{{ formatCurrency(cart.taxAmount) }}</dd></div>
        <div v-if="money" class="flex gap-1">
          <dt>{{ t('pos.profit') }}</dt>
          <dd :class="['font-semibold tabular-nums', cart.totalProfit >= 0 ? 'text-success-700' : 'text-danger-700']">{{ signed(cart.totalProfit) }}</dd>
        </div>
      </dl>
      <div class="mt-2 flex items-center gap-3">
        <div class="min-w-0 flex-1">
          <p class="text-[11px] font-medium uppercase tracking-wide text-gray-500">{{ t('pos.total') }} · {{ t('pos.scanSheet.items', { n: cart.itemCount }) }}</p>
          <p class="truncate text-3xl font-bold leading-tight tabular-nums text-gray-900" aria-live="polite" data-testid="mobile-pos-total">{{ formatCurrency(total) }}</p>
        </div>
        <button type="button" class="btn-primary h-12 shrink-0 px-6 text-base" :disabled="cart.isEmpty || locked" data-testid="mobile-pos-checkout" @click="openCheckout">{{ t('pos.checkout') }}</button>
      </div>
    </footer>

    <!-- Payment sheet -->
    <Teleport to="body">
      <div v-if="sheet" class="fixed inset-0 z-50 flex items-end bg-black/40" @click.self="!paying && !pending && (sheet = false)">
        <div class="mx-auto w-full max-w-lg rounded-t-2xl bg-white p-4" style="padding-bottom: max(1rem, env(safe-area-inset-bottom))" role="dialog" :aria-label="t('scan.mobile.checkout')" data-testid="mobile-pos-sheet">
          <div class="flex items-center justify-between">
            <p class="text-lg font-bold text-gray-900">{{ t('scan.mobile.checkout') }}</p>
            <button type="button" class="rounded p-1" :disabled="paying || !!pending" :aria-label="t('common.close')" @click="sheet = false"><XMarkIcon class="h-5 w-5" /></button>
          </div>
          <p class="mt-1 text-3xl font-bold tabular-nums">{{ formatCurrency(total) }}</p>

          <label v-if="picksSeller" class="mt-3 block text-sm">
            <span class="label">{{ t('scan.mobile.seller') }} *</span>
            <select v-model="sellerId" class="input h-12" :disabled="!!pending" data-testid="mobile-pos-seller">
              <option value="" disabled>{{ t('scan.mobile.chooseSeller') }}</option>
              <option v-for="s in sellers" :key="s.id" :value="s.id">{{ s.firstName }} {{ s.lastName }}</option>
            </select>
          </label>

          <p class="label mt-3">{{ t('scan.mobile.method') }}</p>
          <div class="grid grid-cols-3 gap-2" role="group" :aria-label="t('scan.mobile.method')">
            <button v-for="m in methods" :key="m" type="button" :class="['h-11 rounded-lg border text-sm font-medium', method === m ? 'border-primary-600 bg-primary-50 text-primary-800' : 'border-gray-200 text-gray-700']" :aria-pressed="method === m" :disabled="!!pending" @click="method = m">
              {{ methodLabel(m) }}
            </button>
          </div>

          <label v-if="method === 'cash'" class="mt-3 block text-sm">
            <span class="label">{{ t('scan.mobile.received') }}</span>
            <input v-model="received" type="text" inputmode="decimal" class="input h-12 text-end text-lg tabular-nums" :placeholder="formatCurrency(total)" :disabled="!!pending" data-testid="mobile-pos-received" />
            <span v-if="change > 0" class="mt-1 block text-end font-semibold text-gray-900">{{ t('scan.mobile.change', { amount: formatCurrency(change) }) }}</span>
            <span v-else-if="!covers" class="mt-1 block text-end text-danger-700">{{ t('scan.mobile.notEnough') }}</span>
          </label>

          <p v-if="payError" class="mt-3 rounded-lg bg-danger-50 p-3 text-sm text-danger-700" role="alert">{{ payError }}</p>
          <div v-if="pending" class="mt-3 grid grid-cols-2 gap-2">
            <button type="button" class="btn-primary h-12 justify-center" :disabled="paying" @click="retryPending"><ArrowPathIcon class="h-5 w-5" :class="paying && 'animate-spin'" /> {{ t('common.retry') }}</button>
            <button type="button" class="btn-secondary h-12 justify-center" :disabled="paying" @click="sheet = false">{{ t('common.close') }}</button>
          </div>
          <button v-else type="button" class="btn-primary mt-4 h-14 w-full justify-center text-lg" :disabled="paying || !covers || needsSeller" data-testid="mobile-pos-confirm" @click="confirmCheckout">
            <ArrowPathIcon v-if="paying" class="h-5 w-5 animate-spin" />
            {{ t('scan.mobile.confirm', { amount: formatCurrency(total) }) }}
          </button>
        </div>
      </div>
    </Teleport>

    <PackChoiceModal :is-open="!!packProduct" :product="packProduct" :units-in-cart="packProduct ? inCartOf(packProduct.id) : 0" @close="packProduct = null" @unit="packUnit" @pack="packBox" />
  </section>
</template>

<style scoped>
.scan-card-enter-active {
  transition:
    opacity 180ms ease-out,
    transform 180ms ease-out;
}
.scan-card-enter-from {
  opacity: 0;
  transform: translateY(4px);
}
.scan-card-leave-active {
  display: none;
}
@media (prefers-reduced-motion: reduce) {
  .scan-card-enter-active {
    transition: none;
  }
}
</style>
