<script setup>
import { computed, nextTick, onMounted, ref } from 'vue';
import { focusForScan } from '@/utils/scanFocus';
import { useRoute, useRouter } from 'vue-router';
import { useI18n } from 'vue-i18n';
import { useMutation, useQuery, useQueryClient } from '@tanstack/vue-query';
import {
  ArrowLeftIcon,
  ComputerDesktopIcon,
  CubeIcon,
  DevicePhoneMobileIcon,
  DeviceTabletIcon,
  PlusIcon,
  QrCodeIcon,
  TrashIcon,
  XMarkIcon,
} from '@heroicons/vue/24/outline';
import { suppliersApi } from '@/api/suppliers';
import { productsApi } from '@/api/products';
import { supplierOrdersApi } from '@/api/supplierOrders';
import { formatCurrency } from '@/utils/format';
import { apiErrorMessage } from '@/api/http';
import { useBarcodeScanner } from '@/composables/useBarcodeScanner';
import { usePhoneScanHandler } from '@/composables/usePhoneScanner';
import { addProductLine, findByCode, hasTypedDevices, lineTotal, lineValid, linesPayload, looksLikeCode, maxQuantity, orderLimitIssue, orderToLines, searchProducts } from '@/utils/supplierOrderLines';
import SearchableSelect from '@/components/ui/SearchableSelect.vue';
import ConfirmModal from '@/components/ui/ConfirmModal.vue';
import DeviceUnitItemForm from '@/components/supplier-orders/DeviceUnitItemForm.vue';

const { t } = useI18n();
const route = useRoute();
const router = useRouter();
const queryClient = useQueryClient();

const order = ref({ supplierId: '', notes: '' });
const items = ref([]);

// ── Editing a draft (same screen): its supplier, notes and lines, saved over the draft ──
const editId = computed(() => route.params.id || '');
const editing = ref(null); // the draft being edited, once loaded
onMounted(async () => {
  if (!editId.value) return;
  try {
    const o = await supplierOrdersApi.getById(editId.value);
    if (o.status !== 'draft' || hasTypedDevices(o)) {
      warn(o.status !== 'draft' ? t('supplierOrders.edit.notDraft') : t('supplierOrders.edit.devicesLocked'));
      return router.replace(`/app/supplier-orders/${o.id}`);
    }
    order.value = { supplierId: o.supplierId, notes: o.notes || '' };
    items.value = orderToLines(o);
    editing.value = o;
  } catch (e) {
    warn(apiErrorMessage(e, t('common.error')));
  }
});
const deviceOpen = ref(false);
const deviceType = ref(null);
const alert = ref({ show: false, message: '' });
const warn = (message) => (alert.value = { show: true, message });

const DEVICE_TYPES = [
  { value: 'phone', label: () => t('soldUnits.deviceTypes.phone.name'), icon: DevicePhoneMobileIcon },
  { value: 'tablet', label: () => t('soldUnits.deviceTypes.tablet.name'), icon: DeviceTabletIcon },
  { value: 'laptop', label: () => t('soldUnits.deviceTypes.laptop.name'), icon: ComputerDesktopIcon },
  { value: 'macbook', label: () => t('soldUnits.deviceTypes.macbook.name'), icon: ComputerDesktopIcon },
];

const { data: suppliers } = useQuery({ queryKey: ['suppliers'], queryFn: () => suppliersApi.getAll() });
const supplierOptions = computed(() => (suppliers.value?.suppliers || []).map((s) => ({ value: s.id, label: s.name })));
const { data: products } = useQuery({ queryKey: ['products', 'order-picker'], queryFn: () => productsApi.getAll({ limit: 500 }) });
const productList = computed(() => products.value?.products || []);
const total = computed(() => Math.round(items.value.reduce((s, i) => s + lineTotal(i), 0) * 100) / 100);
const allValid = computed(() => items.value.every(lineValid));
const limitIssue = computed(() => orderLimitIssue(items.value));

// ── Scan / search bar ──
// A scan (reader or Enter) adds the product straight away; the same product again raises its quantity. An unknown
// barcode opens the quick creation with the barcode filled in. Typing a name lists matching products to click.
const scanInput = ref(null);
const query = ref('');
const flash = ref(null); // { key, message, warn? }
const suggestions = computed(() => (query.value.trim() ? searchProducts(productList.value, query.value) : []));
const focusScan = () => nextTick(() => focusForScan(scanInput.value));
onMounted(focusScan);
const lineKey = (i) => i.productId || `${i.brand}-${i.model}-${items.value.indexOf(i)}`;
let flashTimer;
function showAdded(line, merged) {
  flash.value = { key: lineKey(line), message: merged ? t('supplierOrders.scan.plusOne', { name: line.productName, n: line.quantityOrdered }) : t('supplierOrders.scan.added', { name: line.productName }) };
  clearTimeout(flashTimer);
  flashTimer = setTimeout(() => (flash.value = null), 2500);
}
function addProduct(p, qty = 1, prices) {
  const { line, merged } = addProductLine(items.value, p, qty, prices);
  showAdded(line, merged);
  query.value = '';
  focusScan();
}

const looking = ref(false);
async function handleCode(raw) {
  const code = String(raw).trim();
  if (!code || looking.value) return;
  let p = findByCode(productList.value, code);
  if (!p && looksLikeCode(code)) {
    looking.value = true;
    try {
      p = await productsApi.getByBarcode(code); // beyond the products loaded here
    } catch {
      p = null; // unknown barcode (404)
    } finally {
      looking.value = false;
    }
  }
  if (p) return addProduct(p);
  if (looksLikeCode(code)) return openQuick({ barcode: code });
  if (suggestions.value.length === 1) return addProduct(suggestions.value[0]);
  if (!suggestions.value.length) openQuick({ name: code });
}
function onEnter() {
  handleCode(query.value);
}
// Scans one after another (a reader or a phone in continuous mode): each waits for the one before, none is dropped.
let queue = Promise.resolve();
const enqueue = (code) => (queue = queue.then(() => handleCode(code)).catch(() => undefined));
// A hand-held reader works even when the cursor is not in the scan field (not while typing in another field).
useBarcodeScanner((code) => !quickOpen.value && !deviceOpen.value && enqueue(code));
// A paired phone in Scanner mode: while this page is open its scans come here only (never to the POS cart), added
// like a reader's scan; nothing to click. While a new product or a device is being entered, the scan is not used.
usePhoneScanHandler((code) => {
  if (quickOpen.value || deviceOpen.value) {
    flash.value = { key: null, message: t('supplierOrders.scan.finishFirst', { code }), warn: true };
    clearTimeout(flashTimer);
    flashTimer = setTimeout(() => (flash.value = null), 4000);
    return;
  }
  enqueue(code);
});

// ── Quick product creation (unknown barcode, or a new product) ──
const quickOpen = ref(false);
const quickName = ref(null);
const quick = ref({ barcode: '', name: '', costPrice: 0, retailPrice: 0, quantity: 1 });
const quickError = ref('');
function openQuick(prefill = {}) {
  quick.value = { barcode: prefill.barcode || '', name: prefill.name || '', costPrice: 0, retailPrice: 0, quantity: 1 };
  quickError.value = prefill.barcode ? t('supplierOrders.scan.unknown', { code: prefill.barcode }) : '';
  quickOpen.value = true;
  query.value = '';
  deviceOpen.value = false;
  nextTick(() => quickName.value?.focus());
}
function closeQuick() {
  quickOpen.value = false;
  quickError.value = '';
  focusScan();
}
const quickValid = computed(() => {
  const q = quick.value;
  return !!q.name.trim() && Number(q.costPrice) >= 0 && Number(q.retailPrice) >= 0 && Number.isInteger(Number(q.quantity)) && Number(q.quantity) >= 1;
});
const createProduct = useMutation({
  mutationFn: () =>
    productsApi.create({
      name: quick.value.name.trim(),
      barcode: quick.value.barcode.trim() || undefined,
      costPrice: Number(quick.value.costPrice) || 0,
      retailPrice: Number(quick.value.retailPrice) || 0,
      stockQuantity: 0, // the stock comes in when the order is received
    }),
  onSuccess: (p) => {
    queryClient.invalidateQueries({ queryKey: ['products'] });
    addProduct(p, Number(quick.value.quantity), { unitCost: Number(quick.value.costPrice) || 0, salePrice: Number(quick.value.retailPrice) || null });
    quickOpen.value = false;
    quickError.value = '';
  },
  onError: (e) => (quickError.value = apiErrorMessage(e, t('common.error'))),
});
function submitQuick() {
  if (quickValid.value && !createProduct.isPending.value) createProduct.mutate();
}

function addDevice(item) {
  items.value.push(item);
  deviceOpen.value = false;
  deviceType.value = null;
  focusScan();
}
function openDevice() {
  deviceOpen.value = true;
  deviceType.value = null;
  quickOpen.value = false;
}

const lineLabel = (i) => (i.itemType === 'unit' ? [i.brand, i.model, i.storage].filter(Boolean).join(' ') : i.productName);
const belowCost = (i) => i.defaultSalePrice !== '' && i.defaultSalePrice != null && Number(i.defaultSalePrice) > 0 && Number(i.defaultSalePrice) < Number(i.unitCost);

const createOrder = useMutation({
  mutationFn: () => {
    const payload = { supplierId: order.value.supplierId, items: linesPayload(items.value), notes: order.value.notes || (editId.value ? null : undefined) };
    return editId.value ? supplierOrdersApi.update(editId.value, payload) : supplierOrdersApi.create(payload);
  },
  onSuccess: (created) => {
    queryClient.invalidateQueries({ queryKey: ['supplier-orders'] });
    queryClient.invalidateQueries({ queryKey: ['suppliers'] });
    if (editId.value) {
      queryClient.invalidateQueries({ queryKey: ['supplier-order'] });
      return router.push(`/app/supplier-orders/${created.id}?saved=1`);
    }
    // Devices are then registered one by one (IMEI, storage, colour…) on the order page, opened on them.
    if (items.value.some((i) => i.itemType === 'unit')) router.push(`/app/supplier-orders/${created.id}?devices=1`);
    else router.push('/app/supplier-orders');
  },
  onError: (e) => warn(apiErrorMessage(e, t('common.error'))),
});
function submit() {
  if (!order.value.supplierId) return warn(t('suppliers.selectSupplierRequired'));
  if (items.value.length === 0) return warn(t('suppliers.addProductRequired'));
  if (!allValid.value) return warn(t('supplierOrders.scan.invalidLines'));
  if (limitIssue.value) return warn(t(limitIssue.value.key, { max: limitIssue.value.max }));
  createOrder.mutate();
}
</script>

<template>
  <div class="max-w-4xl space-y-6 px-4 sm:px-6 lg:px-8">
    <div class="flex items-center gap-4">
      <RouterLink :to="editId ? `/app/supplier-orders/${editId}` : '/app/supplier-orders'" class="rounded-lg p-2 hover:bg-gray-100"><ArrowLeftIcon class="h-5 w-5 rtl:rotate-180" /></RouterLink>
      <h1 class="text-2xl font-bold text-gray-900">{{ editId ? t('supplierOrders.edit.title', { number: editing?.orderNumber || '' }) : t('supplierOrders.form.title') }}</h1>
    </div>

    <form class="space-y-6" @submit.prevent>
      <div class="card space-y-4 p-6">
        <h2 class="border-b pb-2 text-lg font-semibold text-gray-900">{{ t('supplierOrders.form.orderInfo') }}</h2>
        <div class="grid grid-cols-1 gap-4 md:grid-cols-2">
          <div>
            <label class="label">{{ t('supplierOrders.supplier') }} *</label>
            <SearchableSelect v-model="order.supplierId" :options="supplierOptions" :placeholder="t('supplierOrders.form.selectSupplier')" />
          </div>
          <div>
            <label class="label">{{ t('supplierOrders.form.notes') }}</label>
            <textarea v-model="order.notes" rows="2" class="input" :placeholder="t('supplierOrders.form.notesPlaceholder')" />
          </div>
        </div>
      </div>

      <div class="card space-y-4 p-6">
        <div class="flex flex-col gap-3 border-b pb-2 sm:flex-row sm:items-center sm:justify-between">
          <h2 class="text-lg font-semibold text-gray-900">{{ t('supplierOrders.form.orderItems') }}</h2>
          <div class="flex gap-2">
            <button
              type="button"
              :disabled="deviceOpen"
              :class="[
                'inline-flex items-center gap-1.5 rounded-lg px-3 py-2 text-sm font-medium transition-colors',
                deviceOpen ? 'cursor-not-allowed bg-blue-100 text-blue-400' : 'bg-blue-600 text-white hover:bg-blue-700',
              ]"
              @click="openDevice"
            >
              <DevicePhoneMobileIcon class="h-4 w-4" /> {{ t('supplierOrders.form.addDevice') }}
            </button>
            <button
              type="button"
              class="inline-flex items-center gap-1.5 rounded-lg bg-gray-100 px-3 py-2 text-sm font-medium text-gray-700 transition-colors hover:bg-gray-200"
              @click="openQuick()"
            >
              <PlusIcon class="h-4 w-4" /> {{ t('supplierOrders.form.createProduct') }}
            </button>
          </div>
        </div>

        <!-- Scan / search: always ready -->
        <div class="relative">
          <QrCodeIcon class="pointer-events-none absolute start-3 top-1/2 h-5 w-5 -translate-y-1/2 text-gray-400" />
          <input
            ref="scanInput"
            v-model="query"
            type="text"
            inputmode="search"
            autocomplete="off"
            class="input ps-10 text-base"
            :placeholder="t('supplierOrders.scan.placeholder')"
            :aria-label="t('supplierOrders.scan.placeholder')"
            @keydown.enter.prevent="onEnter"
            @keydown.esc="query = ''"
          />
          <span v-if="looking" class="absolute end-3 top-1/2 h-4 w-4 -translate-y-1/2 animate-spin rounded-full border-2 border-gray-400 border-t-transparent" />
          <div v-if="query.trim()" class="absolute inset-x-0 top-full z-20 mt-1 max-h-72 overflow-y-auto rounded-lg border border-gray-200 bg-white shadow-lg">
            <button
              v-for="p in suggestions"
              :key="p.id"
              type="button"
              class="flex w-full items-center justify-between gap-3 px-3 py-2.5 text-start hover:bg-gray-50"
              @click="addProduct(p)"
            >
              <div class="min-w-0">
                <p class="truncate font-medium text-gray-900">{{ p.name }}</p>
                <p class="font-mono text-xs text-gray-500">{{ p.barcode || p.sku }}</p>
              </div>
              <div class="shrink-0 text-end text-sm">
                <p class="font-medium text-gray-900">{{ formatCurrency(p.costPrice) }}</p>
                <p class="text-xs text-gray-500">{{ t('products.stock') }}: {{ p.stockQuantity }}</p>
              </div>
            </button>
            <button type="button" class="flex w-full items-center gap-2 border-t border-gray-100 px-3 py-2.5 text-start text-sm font-medium text-primary-700 hover:bg-primary-50" @click="looksLikeCode(query.trim()) ? openQuick({ barcode: query.trim() }) : openQuick({ name: query.trim() })">
              <PlusIcon class="h-4 w-4" /> {{ t('supplierOrders.scan.createNamed', { name: query.trim() }) }}
            </button>
          </div>
        </div>
        <p class="-mt-2 text-xs text-gray-500">{{ t('supplierOrders.scan.hint') }}</p>
        <p v-if="flash" :class="['-mt-2 text-sm font-medium', flash.warn ? 'text-warning-700' : 'text-success-700']" role="status" data-testid="order-scan-flash">{{ flash.message }}</p>

        <!-- Quick product creation -->
        <div v-if="quickOpen" class="space-y-3 rounded-xl border border-primary-200 bg-primary-50/30 p-4" @keydown.enter.prevent="submitQuick">
          <div class="flex items-center justify-between">
            <h3 class="font-semibold text-gray-900">{{ t('supplierOrders.form.newProduct') }}</h3>
            <button type="button" class="rounded p-1 text-gray-400 hover:text-gray-600" :aria-label="t('common.cancel')" @click="closeQuick"><XMarkIcon class="h-5 w-5" /></button>
          </div>
          <p v-if="quickError" class="rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-800" role="alert">{{ quickError }}</p>
          <div class="grid grid-cols-2 gap-3 sm:grid-cols-6">
            <div class="col-span-2">
              <label class="mb-1 block text-sm font-medium text-gray-700" for="q-barcode">{{ t('supplierOrders.scan.barcode') }}</label>
              <input id="q-barcode" v-model="quick.barcode" type="text" class="input font-mono" :placeholder="t('supplierOrders.scan.barcodePlaceholder')" />
            </div>
            <div class="col-span-2 sm:col-span-4">
              <label class="mb-1 block text-sm font-medium text-gray-700" for="q-name">{{ t('supplierOrders.scan.name') }}</label>
              <input id="q-name" ref="quickName" v-model="quick.name" type="text" class="input" :placeholder="t('supplierOrders.form.productNamePlaceholder')" required />
            </div>
            <div class="col-span-1 sm:col-span-2">
              <label class="mb-1 block text-sm font-medium text-gray-700" for="q-cost">{{ t('supplierOrders.scan.cost') }}</label>
              <div class="relative">
                <input id="q-cost" v-model.number="quick.costPrice" type="number" step="0.01" min="0" class="input pe-10" />
                <span class="absolute end-3 top-1/2 -translate-y-1/2 text-sm text-gray-400">DH</span>
              </div>
            </div>
            <div class="col-span-1 sm:col-span-2">
              <label class="mb-1 block text-sm font-medium text-gray-700" for="q-sale">{{ t('supplierOrders.scan.sale') }}</label>
              <div class="relative">
                <input id="q-sale" v-model.number="quick.retailPrice" type="number" step="0.01" min="0" class="input pe-10" />
                <span class="absolute end-3 top-1/2 -translate-y-1/2 text-sm text-gray-400">DH</span>
              </div>
            </div>
            <div class="col-span-2 sm:col-span-2">
              <label class="mb-1 block text-sm font-medium text-gray-700" for="q-qty">{{ t('supplierOrders.scan.qty') }}</label>
              <input id="q-qty" v-model.number="quick.quantity" type="number" min="1" step="1" class="input" />
            </div>
          </div>
          <div class="flex justify-end gap-2">
            <button type="button" class="btn-secondary text-sm" @click="closeQuick">{{ t('common.cancel') }}</button>
            <button type="button" class="btn-primary inline-flex items-center gap-1 text-sm" :disabled="!quickValid || createProduct.isPending.value" @click="submitQuick">
              <PlusIcon class="h-4 w-4" /> {{ createProduct.isPending.value ? t('common.creating') : t('supplierOrders.form.createAndAdd') }}
            </button>
          </div>
        </div>

        <div v-if="deviceOpen && !deviceType" class="space-y-4 rounded-xl border border-blue-200 bg-blue-50/30 p-5">
          <div class="flex items-center justify-between">
            <h3 class="font-semibold text-gray-900">{{ t('supplierOrders.form.addDevice') }}</h3>
            <button type="button" class="rounded p-1 text-gray-400 hover:text-gray-600" @click="deviceOpen = false"><XMarkIcon class="h-5 w-5" /></button>
          </div>
          <p class="text-sm text-gray-500">{{ t('supplierOrders.form.chooseDeviceType') }}</p>
          <div class="grid grid-cols-2 gap-3 md:grid-cols-4">
            <button
              v-for="dt in DEVICE_TYPES"
              :key="dt.value"
              type="button"
              class="flex cursor-pointer flex-col items-center gap-2 rounded-xl border-2 border-gray-200 bg-white p-4 transition-colors hover:border-blue-500 hover:bg-blue-50"
              @click="deviceType = dt.value"
            >
              <component :is="dt.icon" class="h-8 w-8 text-gray-600" />
              <span class="text-sm font-medium text-gray-700">{{ dt.label() }}</span>
            </button>
          </div>
        </div>
        <DeviceUnitItemForm
          v-if="deviceOpen && deviceType"
          :device-type="deviceType"
          @add-item="addDevice"
          @cancel="
            deviceOpen = false;
            deviceType = null;
          "
        />

        <div v-if="items.length === 0 && !deviceOpen && !quickOpen" class="py-8 text-center text-gray-500">
          <p>{{ t('supplierOrders.form.noProducts') }}</p>
          <p class="mt-1 text-sm">{{ t('supplierOrders.form.noProductsHintNew') }}</p>
        </div>

        <div v-if="items.length > 0" class="-mx-2 overflow-x-auto">
          <table class="w-full min-w-[640px] text-sm">
            <thead class="border-b border-gray-200 bg-gray-50">
              <tr>
                <th class="px-2 py-2 text-start font-medium text-gray-500">{{ t('supplierOrders.table.product') }}</th>
                <th class="w-20 px-2 py-2 text-center font-medium text-gray-500">{{ t('supplierOrders.scan.qty') }}</th>
                <th class="w-32 px-2 py-2 text-end font-medium text-gray-500">{{ t('supplierOrders.scan.unitCost') }}</th>
                <th class="w-32 px-2 py-2 text-end font-medium text-gray-500">{{ t('supplierOrders.scan.salePrice') }}</th>
                <th class="w-28 px-2 py-2 text-end font-medium text-gray-500">{{ t('supplierOrders.table.total') }}</th>
                <th class="w-10 px-2 py-2" />
              </tr>
            </thead>
            <tbody class="divide-y divide-gray-100">
              <tr v-for="(item, i) in items" :key="lineKey(item)" :class="['transition-colors', flash?.key === lineKey(item) ? 'bg-success-50' : 'hover:bg-gray-50/50']">
                <td class="px-2 py-2">
                  <div class="flex items-center gap-2">
                    <span v-if="item.itemType === 'unit'" class="inline-flex shrink-0 items-center rounded-full bg-blue-100 px-2 py-0.5 text-xs font-medium text-blue-700">
                      <DevicePhoneMobileIcon class="me-0.5 h-3 w-3" /> {{ t('supplierOrders.form.device') }}
                    </span>
                    <CubeIcon v-else class="h-4 w-4 shrink-0 text-gray-400" />
                    <div class="min-w-0">
                      <p class="truncate font-medium text-gray-900">{{ lineLabel(item) }}</p>
                      <p v-if="item.itemType !== 'unit'" class="font-mono text-xs text-gray-400">{{ item.barcode || item.sku || t('supplierOrders.scan.noBarcode') }}</p>
                      <p v-else-if="item.color || item.condition" class="text-xs text-gray-400">
                        {{ [item.color, item.condition && t(`soldUnits.conditions.${item.condition}`)].filter(Boolean).join(' · ') }}
                      </p>
                    </div>
                  </div>
                </td>
                <td class="px-2 py-2">
                  <input
                    v-model.number="item.quantityOrdered"
                    type="number"
                    min="1"
                    step="1"
                    :max="maxQuantity(item)"
                    class="input w-full px-2 text-center"
                    :aria-label="t('supplierOrders.scan.qty')"
                    :aria-invalid="!(Number.isInteger(item.quantityOrdered) && item.quantityOrdered >= 1 && item.quantityOrdered <= maxQuantity(item))"
                  />
                </td>
                <td class="px-2 py-2">
                  <input v-model.number="item.unitCost" type="number" step="0.01" min="0" class="input w-full px-2 text-end" :aria-label="t('supplierOrders.scan.unitCost')" />
                </td>
                <td class="px-2 py-2">
                  <input v-model.number="item.defaultSalePrice" type="number" step="0.01" min="0" class="input w-full px-2 text-end" :aria-label="t('supplierOrders.scan.salePrice')" />
                  <p v-if="belowCost(item)" class="mt-0.5 text-end text-xs text-amber-600">{{ t('supplierOrders.scan.belowCost') }}</p>
                </td>
                <td class="whitespace-nowrap px-2 py-2 text-end font-medium">{{ formatCurrency(lineTotal(item)) }}</td>
                <td class="px-2 py-2 text-center">
                  <button type="button" class="p-1 text-gray-400 hover:text-danger-600" :aria-label="t('common.delete')" @click="items.splice(i, 1)"><TrashIcon class="h-5 w-5" /></button>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
        <div v-if="items.length > 0" class="flex flex-col items-end gap-1 border-t pt-4">
          <div class="flex items-center gap-4">
            <span class="text-gray-600">{{ t('supplierOrders.form.totalOrder') }}</span>
            <span class="text-xl font-bold text-gray-900">{{ formatCurrency(total) }}</span>
          </div>
          <p v-if="!allValid" class="text-xs text-danger-600">{{ t('supplierOrders.scan.invalidLines') }}</p>
          <p v-if="limitIssue" class="text-xs text-danger-600">{{ t(limitIssue.key, { max: limitIssue.max }) }}</p>
        </div>
      </div>

      <div class="flex justify-end gap-3">
        <RouterLink to="/app/supplier-orders" class="btn-secondary">{{ t('common.cancel') }}</RouterLink>
        <button type="button" class="btn-primary" :disabled="createOrder.isPending.value || items.length === 0 || !allValid || !!limitIssue" @click="submit">
          {{ createOrder.isPending.value ? t('common.creating') : editId ? t('supplierOrders.edit.save') : t('supplierOrders.form.createOrder') }}
        </button>
      </div>
    </form>

    <ConfirmModal
      :show="alert.show"
      :title="t('supplierOrders.form.warning')"
      :message="alert.message"
      confirm-text="OK"
      type="warning"
      :show-cancel="false"
      @confirm="alert.show = false"
      @cancel="alert.show = false"
    />
  </div>
</template>
