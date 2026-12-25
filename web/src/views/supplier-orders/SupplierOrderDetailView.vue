<script setup>
import { computed, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { useI18n } from 'vue-i18n';
import { useMutation, useQuery, useQueryClient } from '@tanstack/vue-query';
import {
  ArchiveBoxArrowDownIcon,
  ArrowDownTrayIcon,
  ArrowLeftIcon,
  LockClosedIcon,
  ShareIcon,
  ArrowUturnLeftIcon,
  BanknotesIcon,
  CheckCircleIcon,
  CheckIcon,
  DocumentTextIcon,
  ChevronDownIcon,
  ChevronUpIcon,
  ComputerDesktopIcon,
  CubeIcon,
  CurrencyDollarIcon,
  DevicePhoneMobileIcon,
  PaperAirplaneIcon,
  PencilSquareIcon,
  ShoppingBagIcon,
  TrashIcon,
} from '@heroicons/vue/24/outline';
import { supplierOrdersApi } from '@/api/supplierOrders';
import { supplierInvoicesApi } from '@/api/supplierInvoices';
import { refundsApi } from '@/api/refunds';
import { formatCurrency, formatDate, hasManagerRole } from '@/utils/format';
import { isValidImei } from '@/api/soldUnits';
import { useAuthStore } from '@/stores/auth';
import { apiErrorMessage } from '@/api/http';
import { payBadge, statusInfo } from '@/utils/supplierOrderStatus';
import { hasTypedDevices, linesToOpen } from '@/utils/supplierOrderLines';
import { settingsApi } from '@/api/misc';
import { companyFromSettings } from '@/utils/invoicePdf';
import { downloadFile, purchaseOrderFileName, purchaseOrderPdfBlob, sharePurchaseOrder } from '@/utils/purchaseOrderPdf';
import Toast from '@/components/ui/Toast.vue';
import ConfirmModal from '@/components/ui/ConfirmModal.vue';

const { t } = useI18n();
const route = useRoute();
const router = useRouter();
const queryClient = useQueryClient();
const auth = useAuthStore();
const orderId = computed(() => route.params.id);
const invoicing = ref(false);
async function createInvoice() {
  invoicing.value = true;
  try {
    const inv = await supplierInvoicesApi.fromOrder(orderId.value);
    router.push(`/app/supplier-invoices/${inv.id}/edit`);
  } catch (e) {
    toast.value = { show: true, message: apiErrorMessage(e), type: 'error' };
  } finally {
    invoicing.value = false;
  }
}

const { data: order, isLoading } = useQuery({
  queryKey: ['supplier-order', orderId],
  queryFn: () => supplierOrdersApi.getById(orderId.value),
  enabled: computed(() => !!orderId.value),
});

const toast = ref({ show: false, message: '', type: 'success' });
const notify = (message, type = 'success') => (toast.value = { show: true, message, type });
const refresh = () => {
  queryClient.invalidateQueries({ queryKey: ['supplier-order', orderId.value] });
  queryClient.invalidateQueries({ queryKey: ['supplier-orders'] });
  // Supplier pages show the order count and balance.
  queryClient.invalidateQueries({ queryKey: ['suppliers'] });
  queryClient.invalidateQueries({ queryKey: ['supplier'] });
};

// Per-device rows built from the item's unitDetails: one per device ordered, each filled in on its own (IMEI,
// storage, colour, condition, prices) before it is added to stock. What is typed and not saved yet is kept when the
// order reloads (e.g. after another device was added to stock).
const expanded = ref({});
const unitRows = ref({});
const dirty = ref({}); // itemId → true while edits are not saved
const CONDITIONS = ['new', 'new_no_box', 'grade_a_plus', 'grade_a', 'grade_b', 'grade_c'];
const rowFrom = (item, d) => ({
  imei: d.imei || '',
  serialNumber: d.serialNumber || '',
  storage: d.storage || '',
  color: d.color || '',
  batteryHealth: d.batteryHealth ?? '',
  condition: d.condition || 'grade_a',
  purchasePrice: d.purchasePrice ?? Number(item.unitCost),
  salePrice: d.salePrice ?? (item.defaultSalePrice ? Number(item.defaultSalePrice) : ''),
  addedToInventory: d.addedToInventory || false,
  soldUnitId: d.soldUnitId || undefined,
});
watch(
  order,
  (o) => {
    if (!o) return;
    for (const item of o.items) {
      if (item.itemType !== 'unit') continue;
      const details = item.unitDetails || [];
      const local = unitRows.value[item.id] || [];
      const rows = [];
      for (let i = 0; i < item.quantity; i++) {
        const server = rowFrom(item, details[i] || {});
        rows.push(!server.addedToInventory && dirty.value[item.id] && local[i] ? local[i] : server);
      }
      unitRows.value[item.id] = rows;
    }
  },
  { immediate: true },
);
// Opened from the new order screen: its devices are shown ready to fill in (the first lines of a large order).
const autoOpened = ref(false);
watch(
  order,
  (o) => {
    if (!o || autoOpened.value || !route.query.devices) return;
    autoOpened.value = true;
    for (const id of linesToOpen(o.items)) expanded.value[id] = true;
  },
  { immediate: true },
);
const markDirty = (itemId) => (dirty.value[itemId] = true);

/** How many devices of the order have each IMEI. */
const imeiCounts = computed(() => {
  const counts = new Map();
  for (const rows of Object.values(unitRows.value)) for (const r of rows) if (r.imei.trim()) counts.set(r.imei.trim(), (counts.get(r.imei.trim()) || 0) + 1);
  return counts;
});
/** What may be wrong with a device's IMEI: not 15 valid digits (phones only), or the same IMEI twice in the order. */
function imeiIssue(item, idx) {
  const imei = (unitRows.value[item.id]?.[idx]?.imei || '').trim();
  if (!imei) return '';
  if (imeiCounts.value.get(imei) > 1) return t('supplierOrders.units.imeiTwice');
  if (isPhoneLike(item) && !isValidImei(imei)) return t('supplierOrders.units.imeiInvalid');
  return '';
}
const isPhoneLike = (item) => ['phone', 'tablet', 'watch'].includes(item.deviceType || 'phone');
const toNum = (v) => (v === '' || v == null ? undefined : Number(v));
const unitsPayload = (itemId) =>
  (unitRows.value[itemId] || []).map((r) => ({
    imei: r.imei.trim(),
    serialNumber: r.serialNumber.trim(),
    storage: r.storage.trim(),
    color: r.color.trim(),
    condition: r.condition,
    batteryHealth: toNum(r.batteryHealth),
    purchasePrice: toNum(r.purchasePrice),
    salePrice: toNum(r.salePrice),
  }));
const savingItem = ref(null);
/** Saves the devices' details of a line (also done before adding any of them to stock). */
async function saveItem(itemId, { quiet = false } = {}) {
  if (!dirty.value[itemId]) return true;
  savingItem.value = itemId;
  try {
    await supplierOrdersApi.updateItemUnits(orderId.value, itemId, unitsPayload(itemId));
    dirty.value[itemId] = false;
    if (!quiet) notify(t('supplierOrders.units.saved'));
    refresh();
    return true;
  } catch (e) {
    notify(apiErrorMessage(e, t('supplierOrders.units.saveError')), 'error');
    return false;
  } finally {
    savingItem.value = null;
  }
}
async function saveAll(onLine) {
  const ids = Object.keys(dirty.value).filter((id) => dirty.value[id]);
  for (const [i, id] of ids.entries()) {
    onLine(i, ids.length);
    if (!(await saveItem(id, { quiet: true }))) return false;
  }
  return true;
}
/** A scan in an IMEI field (reader types the code + Enter) moves to the next device's IMEI. */
function nextImeiField(itemId, idx) {
  const next = document.querySelector(`[data-imei="${itemId}-${idx + 1}"]`);
  if (next) next.focus();
}
const isPhone = (item) => item.deviceType === 'phone';
const isCancelled = computed(() => order.value?.status === 'cancelled');
const isDraft = computed(() => order.value?.status === 'draft');

const inventory = computed(() => {
  let total = 0;
  let converted = 0;
  for (const item of order.value?.items || []) {
    if (item.itemType !== 'unit') continue;
    const rows = unitRows.value[item.id] || [];
    total += rows.length;
    converted += rows.filter((r) => r.addedToInventory).length;
  }
  return { total, converted };
});
const hasUnits = computed(() => inventory.value.total > 0);
const canConvertAll = computed(() => !!order.value && !isCancelled.value && inventory.value.converted < inventory.value.total);
const itemProgress = (id) => {
  const rows = unitRows.value[id] || [];
  return { total: rows.length, converted: rows.filter((r) => r.addedToInventory).length };
};
const paidPercent = computed(() =>
  !order.value || order.value.totalAmount <= 0 ? 0 : Math.min(100, Math.round((order.value.amountPaid / order.value.totalAmount) * 100)),
);

const conditionLabel = (c) => t(`soldUnits.conditions.${c}`);

// ── Receive product lines: the quantity that actually came (more or less than ordered) and its actual price ──
const receiveOpen = ref(false);
const receiveItem = ref(null);
const receiveQty = ref(0);
const receivePrice = ref(0);
const receiveClose = ref(false);
const extraOpen = ref(false);
function openReceive(item) {
  receiveItem.value = item;
  receiveQty.value = Math.max(1, item.quantity - item.receivedQuantity);
  receivePrice.value = item.unitCost;
  receiveClose.value = false;
  receiveOpen.value = true;
}
const receipt = computed(() => {
  const item = receiveItem.value;
  if (!item) return null;
  const qty = Number(receiveQty.value) || 0;
  const total = item.receivedQuantity + qty;
  const price = Number(receivePrice.value);
  return {
    total,
    difference: total - item.quantity,
    extra: Math.max(0, total - item.quantity),
    short: total < item.quantity,
    priceOk: receivePrice.value !== '' && Number.isFinite(price) && price >= 0,
    lineTotal: Math.round(total * (Number.isFinite(price) ? price : 0) * 100) / 100,
    valid: Number.isInteger(qty) && qty >= 1 && qty <= 10000,
  };
});
const signed = (n) => (n > 0 ? `+${n}` : n < 0 ? `−${-n}` : '0');
function submitReceive() {
  if (!receipt.value?.valid || !receipt.value.priceOk || receiveMutation.isPending.value) return;
  if (receipt.value.extra > 0) extraOpen.value = true; // more than ordered: asked first
  else receiveMutation.mutate(false);
}
const receiveMutation = useMutation({
  mutationFn: (allowExtra) => {
    const item = receiveItem.value;
    const price = Math.round(Number(receivePrice.value) * 100) / 100;
    const line = { itemId: item.id, quantityReceived: Number(receiveQty.value), expectedReceived: item.receivedQuantity, ...(price !== item.unitCost && { unitCost: price }) };
    return supplierOrdersApi.receive(orderId.value, [line], undefined, { allowExtra, close: receiveClose.value && receipt.value.short });
  },
  onSuccess: () => {
    refresh();
    receiveOpen.value = false;
    extraOpen.value = false;
    notify(t('supplierOrders.toast.received'));
  },
  onError: (e) => {
    extraOpen.value = false;
    if (e?.response?.status === 409) refresh(); // received meanwhile elsewhere: the page shows what is there now
    notify(apiErrorMessage(e, t('supplierOrders.toast.receiveError')), 'error');
  },
});

// ── Close with missing items: what did not come is no longer expected nor owed ──
const closeOpen = ref(false);
const canClose = computed(
  () =>
    !!order.value &&
    ['partial'].includes(order.value.status) &&
    !order.value.closedAt &&
    !order.value.invoice &&
    order.value.items.some((i) => i.receivedQuantity < i.quantity),
);
const closeMutation = useMutation({
  mutationFn: () => supplierOrdersApi.close(orderId.value),
  onSuccess: () => {
    refresh();
    closeOpen.value = false;
    notify(t('supplierOrders.reception.closed'));
  },
  onError: (e) => {
    closeOpen.value = false;
    notify(apiErrorMessage(e, t('common.error')), 'error');
  },
});

// ── Purchase order PDF ("BON DE COMMANDE"): download or share; never confirms the order nor touches the stock ──
const { data: tenantSettings } = useQuery({ queryKey: ['tenant-settings'], queryFn: () => settingsApi.getTenantSettings(), retry: false });
const storeInfo = computed(() => ({ name: tenantSettings.value?.storeName || '', ...companyFromSettings(tenantSettings.value) }));
const withPrices = ref(true);
const pdfBusy = ref('');
async function pdfFile() {
  const blob = await purchaseOrderPdfBlob(order.value, storeInfo.value, { withPrices: withPrices.value });
  return new File([blob], purchaseOrderFileName(order.value), { type: 'application/pdf' });
}
async function downloadPdf() {
  if (!order.value || pdfBusy.value) return;
  pdfBusy.value = 'download';
  try {
    downloadFile(await pdfFile());
  } catch (e) {
    notify(t('supplierOrders.pdf.error'), 'error');
  } finally {
    pdfBusy.value = '';
  }
}
async function sharePdf() {
  if (!order.value || pdfBusy.value) return;
  pdfBusy.value = 'share';
  try {
    const file = await pdfFile();
    const text = t('supplierOrders.pdf.shareText', { number: order.value.orderNumber, store: storeInfo.value.name }).replace(/ – $/, '');
    const how = await sharePurchaseOrder(file, { phone: order.value.supplierPhone, text });
    if (how === 'whatsapp') notify(t('supplierOrders.pdf.whatsapp'));
  } catch (e) {
    notify(t('supplierOrders.pdf.error'), 'error');
  } finally {
    pdfBusy.value = '';
  }
}
const canEdit = computed(() => isDraft.value && !hasTypedDevices(order.value));
// Back from editing the draft.
watch(
  () => route.query.saved,
  (v) => {
    if (!v) return;
    notify(t('supplierOrders.edit.saved'));
    router.replace({ query: { ...route.query, saved: undefined } });
  },
  { immediate: true },
);

const submitMutation = useMutation({
  mutationFn: () => supplierOrdersApi.submit(orderId.value),
  onSuccess: () => {
    refresh();
    notify(t('supplierOrders.toast.submitted'));
  },
  onError: (e) => notify(apiErrorMessage(e, t('supplierOrders.toast.submitError')), 'error'),
});

const cancelOpen = ref(false);
// A paid order: the manager says what happens to the money already paid (given back in cash, or kept as a credit).
const cancelPaid = computed(() => Number(order.value?.amountPaid ?? 0) > 0 && order.value?.paidOn !== 'invoice');
const paidMoney = ref('');
const cancelError = ref('');
const openCancel = () => {
  paidMoney.value = '';
  cancelError.value = '';
  cancelOpen.value = true;
};
const cancelMutation = useMutation({
  mutationFn: () => supplierOrdersApi.cancel(orderId.value, cancelPaid.value ? paidMoney.value : undefined),
  onSuccess: () => {
    cancelOpen.value = false;
    refresh();
    notify(t('supplierOrders.toast.cancelled'));
  },
  onError: (e) => {
    cancelError.value = e?.response?.data?.message || t('common.error');
  },
});

// ── Payment ──
const payOpen = ref(false);
const payAmount = ref(0);
const payRequestId = ref('');
const payError = ref('');
const payInvalid = computed(() => {
  const a = Number(payAmount.value);
  if (!(a > 0)) return t('supplierOrders.payInvalid');
  if (order.value && Math.round(a * 100) > Math.round(order.value.amountRemaining * 100)) return t('supplierOrders.payTooMuch', { amount: formatCurrency(order.value.amountRemaining) });
  return '';
});
const payMutation = useMutation({
  mutationFn: () => supplierOrdersApi.addPayment(orderId.value, Number(payAmount.value), payRequestId.value),
  onSuccess: () => {
    refresh();
    queryClient.invalidateQueries({ queryKey: ['supplier-invoice'] });
    payOpen.value = false;
    notify(t('supplierOrders.toast.paid'));
  },
  // The server says why (e.g. more than what is left), and the order is reloaded as it is now.
  onError: (e) => {
    payError.value = apiErrorMessage(e, t('supplierOrders.toast.payError'));
    refresh();
  },
});
function openPay() {
  if (!order.value) return;
  payAmount.value = order.value.amountRemaining;
  payRequestId.value = crypto.randomUUID(); // one payment per form: a repeated submit is not paid twice
  payError.value = '';
  payOpen.value = true;
}
function submitPay() {
  if (payInvalid.value || payMutation.isPending.value) return;
  payMutation.mutate();
}

// ── Devices to stock ──
const convertingUnit = ref(null);
const convertOne = useMutation({
  mutationFn: ({ itemId, unitIndexes }) => supplierOrdersApi.convertItemUnits(orderId.value, itemId, unitIndexes),
  onSuccess: () => {
    refresh();
    queryClient.invalidateQueries({ queryKey: ['sold-units'] });
    convertingUnit.value = null;
    notify(t('supplierOrders.toast.unitAdded'));
  },
  onError: (e) => {
    convertingUnit.value = null;
    notify(apiErrorMessage(e, t('supplierOrders.toast.convertError')), 'error');
  },
});
async function convertUnit(itemId, index) {
  convertingUnit.value = `${itemId}-${index}`;
  if (!(await saveItem(itemId, { quiet: true }))) return (convertingUnit.value = null);
  convertOne.mutate({ itemId, unitIndexes: [index] });
}
const convertingItem = ref(null);
const convertItem = useMutation({
  mutationFn: ({ itemId, unitIndexes }) => supplierOrdersApi.convertItemUnits(orderId.value, itemId, unitIndexes),
  onSuccess: (res) => {
    refresh();
    queryClient.invalidateQueries({ queryKey: ['sold-units'] });
    convertingItem.value = null;
    notify(t('supplierOrders.toast.unitsAdded', { count: res.converted }));
  },
  onError: (e) => {
    convertingItem.value = null;
    notify(apiErrorMessage(e, t('supplierOrders.toast.convertError')), 'error');
  },
});
async function convertItemUnits(itemId) {
  const indexes = (unitRows.value[itemId] || []).map((r, i) => (r.addedToInventory ? -1 : i)).filter((i) => i >= 0);
  if (!indexes.length) return;
  convertingItem.value = itemId;
  if (!(await saveItem(itemId, { quiet: true }))) return (convertingItem.value = null);
  convertItem.mutate({ itemId, unitIndexes: indexes });
}
// What "Add all to stock" is doing: first the details typed are saved, line by line; then every device is added at once
// (all of them or none, so there is no "half done" to show).
const addingAll = ref(null); // { done, total } lines saved, then { devices }
const convertAll = useMutation({
  mutationFn: async () => {
    const devices = inventory.value.total - inventory.value.converted;
    if (!(await saveAll((done, total) => (addingAll.value = { done, total })))) throw new Error('save');
    addingAll.value = { devices };
    return supplierOrdersApi.convertAllUnits(orderId.value);
  },
  onSettled: () => (addingAll.value = null),
  onSuccess: (res) => {
    refresh();
    queryClient.invalidateQueries({ queryKey: ['sold-units'] });
    notify(t('supplierOrders.toast.unitsAdded', { count: res.converted }));
  },
  onError: (e) => {
    if (e?.message === 'save') return;
    notify(apiErrorMessage(e, t('supplierOrders.toast.convertError')), 'error');
    refresh(); // the connection may have dropped after the devices were added: show the order as it is now
  },
});
const stockBusy = computed(() => convertAll.isPending.value || !!convertingItem.value || !!convertingUnit.value);

// ── Delete (only an order nothing has happened to: no stock, payment or invoice; managers only) ──
const canDelete = computed(() => !!order.value && hasManagerRole(auth.currentUser?.roles));
// Supplier returns made from this order (goods sent back, at their purchase cost).
const canReturn = computed(() => canDelete.value && ['partial', 'received'].includes(order.value.status));
const { data: orderReturns } = useQuery({
  queryKey: ['refunds-history', 'order', orderId],
  queryFn: () => refundsApi.history({ supplierOrderId: orderId.value, limit: 100 }),
  enabled: computed(() => !!orderId.value && hasManagerRole(auth.currentUser?.roles)),
});
const deleteOpen = ref(false);
const deleteMutation = useMutation({
  mutationFn: () => supplierOrdersApi.remove(orderId.value),
  onSuccess: () => {
    deleteOpen.value = false;
    // Its stock, devices and cash were undone with it.
    for (const k of ['supplier-orders', 'suppliers', 'supplier', 'supplier-invoices', 'products', 'pos-products', 'sold-units', 'inventory-movements', 'caisse', 'dashboard', 'profit-loss']) queryClient.invalidateQueries({ queryKey: [k] });
    router.push('/app/supplier-orders');
  },
  onError: (e) => {
    deleteOpen.value = false;
    notify(apiErrorMessage(e, t('supplierOrders.remove.error')), 'error');
    refresh();
  },
});

const spinner = 'h-4 w-4 animate-spin rounded-full border-2 border-white border-t-transparent';
</script>

<template>
  <div class="max-w-7xl space-y-6 px-4 sm:px-6 lg:px-8">
    <div v-if="isLoading" class="card p-8 text-center">
      <div class="mx-auto h-8 w-8 animate-spin rounded-full border-b-2 border-black" />
      <p class="mt-2 text-gray-500">{{ t('common.loading') }}</p>
    </div>

    <template v-else-if="order">
      <div class="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
        <div class="flex items-center gap-4">
          <button class="rounded-lg p-2 transition-colors hover:bg-gray-100" @click="router.push('/app/supplier-orders')">
            <ArrowLeftIcon class="h-5 w-5 text-gray-600 rtl:rotate-180" />
          </button>
          <div>
            <div class="flex items-center gap-3">
              <h1 class="text-2xl font-bold text-gray-900">{{ order.orderNumber }}</h1>
              <span :class="['badge inline-flex items-center gap-1 text-sm', statusInfo(order.status).pill]">
                <component :is="statusInfo(order.status).icon" class="h-3.5 w-3.5" /> {{ t(statusInfo(order.status).labelKey) }}
              </span>
            </div>
            <p class="text-sm text-gray-500">{{ order.supplierName }} · {{ formatDate(order.createdAt) }}</p>
          </div>
        </div>
        <div class="flex flex-wrap items-center gap-2">
          <button v-if="canConvertAll" class="btn-success inline-flex items-center gap-2" :disabled="stockBusy" @click="convertAll.mutate()">
            <span v-if="convertAll.isPending.value" :class="spinner" />
            <ArchiveBoxArrowDownIcon v-else class="h-5 w-5" /> {{ t('supplierOrders.addAllToStock') }}
          </button>
          <!-- Purchase order PDF: also for a draft, to send it before confirming (changes nothing on the order). -->
          <div v-if="!isCancelled" class="flex flex-wrap items-center gap-2" data-testid="po-pdf">
            <label class="inline-flex min-h-[2.5rem] cursor-pointer items-center gap-2 rounded-lg border border-gray-200 bg-white px-3 text-sm text-gray-700">
              <input v-model="withPrices" type="checkbox" class="h-4 w-4 rounded border-gray-300 text-primary-600" />
              {{ t('supplierOrders.pdf.withPrices') }}
            </label>
            <button type="button" class="btn-secondary inline-flex items-center gap-2" :disabled="!!pdfBusy" @click="downloadPdf">
              <span v-if="pdfBusy === 'download'" class="h-4 w-4 animate-spin rounded-full border-2 border-gray-400 border-t-transparent" />
              <ArrowDownTrayIcon v-else class="h-5 w-5" /> {{ t('supplierOrders.pdf.download') }}
            </button>
            <button type="button" class="btn-secondary inline-flex items-center gap-2" :disabled="!!pdfBusy" @click="sharePdf">
              <span v-if="pdfBusy === 'share'" class="h-4 w-4 animate-spin rounded-full border-2 border-gray-400 border-t-transparent" />
              <ShareIcon v-else class="h-5 w-5" /> {{ t('supplierOrders.pdf.share') }}
            </button>
          </div>
          <RouterLink v-if="canEdit" :to="`/app/supplier-orders/${order.id}/edit`" class="btn-secondary inline-flex items-center gap-2">
            <PencilSquareIcon class="h-5 w-5" /> {{ t('supplierOrders.edit.action') }}
          </RouterLink>
          <button v-if="canClose" type="button" class="btn-secondary inline-flex items-center gap-2" @click="closeOpen = true">
            <LockClosedIcon class="h-5 w-5" /> {{ t('supplierOrders.reception.closeAction') }}
          </button>
          <button v-if="order.status === 'draft'" class="btn-primary inline-flex items-center gap-2" :disabled="submitMutation.isPending.value" @click="submitMutation.mutate()">
            <span v-if="submitMutation.isPending.value" :class="spinner" />
            <PaperAirplaneIcon v-else class="h-5 w-5" /> {{ t('supplierOrders.submitOrder') }}
          </button>
          <RouterLink v-if="order.invoice" :to="`/app/supplier-invoices/${order.invoice.id}`" class="btn-secondary inline-flex items-center gap-2">
            <DocumentTextIcon class="h-5 w-5" /> {{ t('supplierInvoices.invoicedAs', { number: order.invoice.number }) }}
          </RouterLink>
          <button v-else-if="order.status !== 'draft' && order.status !== 'cancelled'" class="btn-secondary inline-flex items-center gap-2" :disabled="invoicing" @click="createInvoice">
            <DocumentTextIcon class="h-5 w-5" /> {{ t('supplierInvoices.createFromOrder') }}
          </button>
          <button v-if="(order.status === 'draft' || order.status === 'pending') && !order.invoice" class="btn-secondary text-danger-600" @click="openCancel">
            {{ t('supplierOrders.cancelOrder') }}
          </button>
          <RouterLink v-if="canReturn" :to="`/app/refunds/supplier/new?orderId=${order.id}`" class="btn-secondary inline-flex items-center gap-2">
            <ArrowUturnLeftIcon class="h-5 w-5" /> {{ t('supplierOrders.returns.action') }}
          </RouterLink>
          <button
            v-if="canDelete"
            type="button"
            class="btn-secondary inline-flex items-center gap-2 text-danger-600 disabled:cursor-not-allowed disabled:opacity-50"
            :disabled="!!order.deleteBlockedBy"
            :title="order.deleteBlockedBy ? t(`supplierOrders.remove.blocked.${order.deleteBlockedBy}`) : ''"
            @click="deleteOpen = true"
          >
            <TrashIcon class="h-5 w-5" /> {{ t('supplierOrders.remove.action') }}
          </button>
        </div>
      </div>

      <div v-if="addingAll" class="card border-blue-200 bg-blue-50 p-4" role="status" aria-live="polite">
        <p class="font-semibold text-blue-900">
          {{ addingAll.devices ? t('supplierOrders.progress.adding', { count: addingAll.devices }) : t('supplierOrders.progress.saving', { n: addingAll.done + 1, total: addingAll.total }) }}
        </p>
        <div class="mt-2 h-2 overflow-hidden rounded-full bg-blue-100">
          <div
            :class="['h-full rounded-full bg-blue-600 transition-all motion-reduce:animate-none', addingAll.devices && 'animate-pulse']"
            :style="{ width: addingAll.devices ? '100%' : `${Math.round((addingAll.done / addingAll.total) * 100)}%` }"
          />
        </div>
        <p class="mt-2 text-sm text-blue-800">{{ t('supplierOrders.progress.hint') }}</p>
      </div>

      <p v-if="order.closedAt" class="card flex items-center gap-2 border-gray-200 bg-gray-50 p-4 text-sm text-gray-700" data-testid="order-closed">
        <LockClosedIcon class="h-5 w-5 shrink-0 text-gray-500" /> {{ t('supplierOrders.reception.closedBanner') }}
      </p>

      <!-- Left to pay: always paid from here, before or after the order's invoice -->
      <div v-if="order.amountRemaining > 0 && order.status !== 'cancelled' && order.status !== 'draft'" class="card border-amber-200 bg-amber-50 p-4">
        <div class="flex flex-col items-start justify-between gap-4 sm:flex-row sm:items-center">
          <div class="flex items-center gap-3">
            <div class="flex h-12 w-12 items-center justify-center rounded-full bg-amber-100"><BanknotesIcon class="h-6 w-6 text-amber-600" /></div>
            <div>
              <p class="flex flex-wrap items-center gap-2 font-semibold text-amber-900">
                {{ t('supplierOrders.remainingBanner') }}
                <span :class="['rounded-full px-2 py-0.5 text-xs font-medium', payBadge(order.paymentStatus).cls]">{{ t(payBadge(order.paymentStatus).key) }}</span>
              </p>
              <p class="text-2xl font-bold text-amber-700">{{ formatCurrency(order.amountRemaining) }}</p>
              <p v-if="order.paidOn === 'invoice'" class="text-xs text-amber-800">{{ t('supplierOrders.paidOnInvoice', { number: order.invoice.number }) }}</p>
            </div>
          </div>
          <button class="btn-primary inline-flex items-center gap-2" @click="openPay"><BanknotesIcon class="h-5 w-5" /> {{ t('supplierOrders.addPayment') }}</button>
        </div>
      </div>
      <p v-else-if="order.paymentStatus === 'paid' && order.status !== 'draft' && order.status !== 'cancelled'" class="card flex items-center gap-2 border-success-200 bg-success-50 p-4 text-sm font-medium text-success-800">
        <CheckCircleIcon class="h-5 w-5" /> {{ t('supplierOrders.fullyPaid') }}
      </p>

      <div class="grid grid-cols-1 gap-4 md:grid-cols-3">
        <div class="card p-4">
          <div class="flex items-center gap-3">
            <div class="flex h-10 w-10 items-center justify-center rounded-full bg-gray-100"><CubeIcon class="h-5 w-5 text-gray-600" /></div>
            <div>
              <p class="text-sm text-gray-500">{{ t('supplierOrders.orderTotal') }}</p>
              <p class="text-xl font-bold text-gray-900">{{ formatCurrency(order.totalAmount) }}</p>
            </div>
          </div>
        </div>
        <div class="card p-4">
          <div class="flex items-center gap-3">
            <div :class="['flex h-10 w-10 items-center justify-center rounded-full', paidPercent >= 100 ? 'bg-success-100' : 'bg-gray-100']">
              <CurrencyDollarIcon :class="['h-5 w-5', paidPercent >= 100 ? 'text-success-600' : 'text-gray-600']" />
            </div>
            <div class="flex-1">
              <p class="text-sm text-gray-500">{{ t('supplierOrders.paid') }}</p>
              <p :class="['text-xl font-bold', paidPercent >= 100 ? 'text-success-600' : 'text-gray-900']">{{ formatCurrency(order.amountPaid) }}</p>
            </div>
          </div>
          <div class="mt-3">
            <div class="mb-1 flex justify-between text-xs text-gray-500">
              <span>{{ paidPercent }}%</span><span>{{ formatCurrency(order.totalAmount) }}</span>
            </div>
            <div class="h-1.5 rounded-full bg-gray-100">
              <div
                :class="['h-1.5 rounded-full transition-all duration-500', paidPercent >= 100 ? 'bg-success-500' : paidPercent > 0 ? 'bg-amber-500' : 'bg-gray-300']"
                :style="{ width: `${paidPercent}%` }"
              />
            </div>
          </div>
        </div>
        <div v-if="hasUnits" class="card p-4">
          <div class="flex items-center gap-3">
            <div :class="['flex h-10 w-10 items-center justify-center rounded-full', inventory.converted === inventory.total ? 'bg-success-100' : 'bg-blue-100']">
              <ArchiveBoxArrowDownIcon :class="['h-5 w-5', inventory.converted === inventory.total ? 'text-success-600' : 'text-blue-600']" />
            </div>
            <div class="flex-1">
              <p class="text-sm text-gray-500">{{ t('supplierOrders.inventory') }}</p>
              <p :class="['text-xl font-bold', inventory.converted === inventory.total ? 'text-success-600' : 'text-gray-900']">
                {{ inventory.converted }}/{{ inventory.total }}
              </p>
            </div>
          </div>
          <div class="mt-3">
            <div class="mb-1 flex justify-between text-xs text-gray-500">
              <span>{{ t('supplierOrders.percentInStock', { percent: inventory.total > 0 ? Math.round((inventory.converted / inventory.total) * 100) : 0 }) }}</span>
              <span>{{ t('supplierOrders.unitsCount', { count: inventory.total }) }}</span>
            </div>
            <div class="h-1.5 rounded-full bg-gray-100">
              <div
                :class="['h-1.5 rounded-full transition-all duration-500', inventory.converted === inventory.total ? 'bg-success-500' : 'bg-blue-500']"
                :style="{ width: `${inventory.total > 0 ? (inventory.converted / inventory.total) * 100 : 0}%` }"
              />
            </div>
          </div>
        </div>
        <div v-else class="card p-4">
          <div class="flex items-center gap-3">
            <div class="flex h-10 w-10 items-center justify-center rounded-full bg-gray-100"><ShoppingBagIcon class="h-5 w-5 text-gray-600" /></div>
            <div>
              <p class="text-sm text-gray-500">{{ t('supplierOrders.articles') }}</p>
              <p class="text-xl font-bold text-gray-900">{{ order.items.length }}</p>
            </div>
          </div>
        </div>
      </div>

      <div v-if="order.notes" class="card p-4"><p class="whitespace-pre-line text-sm text-gray-700">{{ order.notes }}</p></div>

      <div class="card overflow-hidden">
        <div class="flex items-center justify-between border-b border-gray-200 px-5 py-4">
          <h2 class="font-semibold text-gray-900">{{ t('supplierOrders.form.orderItems') }}</h2>
          <span class="text-sm text-gray-500">{{ order.items.length }} {{ t('supplierOrders.articles') }}</span>
        </div>
        <div class="divide-y divide-gray-100">
          <div v-for="item in order.items" :key="item.id">
            <div
              :class="['flex flex-wrap items-center gap-x-4 gap-y-2 px-5 py-4 transition-colors sm:flex-nowrap', item.itemType === 'unit' && 'cursor-pointer hover:bg-gray-50']"
              @click="item.itemType === 'unit' && (expanded[item.id] = !expanded[item.id])"
            >
              <div
                v-if="item.itemType === 'unit'"
                :class="['flex h-10 w-10 flex-shrink-0 items-center justify-center rounded-lg', isPhone(item) ? 'bg-blue-50' : 'bg-purple-50']"
              >
                <DevicePhoneMobileIcon v-if="isPhone(item)" class="h-5 w-5 text-blue-600" />
                <ComputerDesktopIcon v-else class="h-5 w-5 text-purple-600" />
              </div>
              <div v-else class="flex h-10 w-10 flex-shrink-0 items-center justify-center rounded-lg bg-gray-50"><CubeIcon class="h-5 w-5 text-gray-400" /></div>
              <div class="min-w-0 flex-1 basis-40">
                <p class="truncate font-medium text-gray-900">{{ item.productName }}</p>
                <p class="text-sm text-gray-500">
                  {{ item.quantity }} x {{ formatCurrency(item.unitCost) }}<span v-if="item.itemType === 'unit' && item.brand"> · {{ item.brand }}</span>
                  <span v-if="item.orderedUnitCost != null && item.orderedUnitCost !== item.unitCost" class="text-xs text-gray-400">
                    ({{ t('supplierOrders.reception.priceWas', { price: formatCurrency(item.orderedUnitCost) }) }})</span
                  >
                </p>
              </div>
              <div v-if="item.itemType === 'unit'" class="hidden sm:block">
                <span
                  :class="[
                    'inline-flex items-center gap-1 rounded-full px-2 py-1 text-xs font-medium',
                    itemProgress(item.id).converted === itemProgress(item.id).total
                      ? 'bg-success-50 text-success-700'
                      : itemProgress(item.id).converted > 0
                        ? 'bg-blue-50 text-blue-700'
                        : 'bg-gray-100 text-gray-600',
                  ]"
                >
                  <CheckCircleIcon v-if="itemProgress(item.id).converted === itemProgress(item.id).total" class="h-3.5 w-3.5" />
                  {{ t('supplierOrders.inStockCount', { done: itemProgress(item.id).converted, total: itemProgress(item.id).total }) }}
                </span>
              </div>
              <div class="ms-auto text-end">
                <p class="font-semibold text-gray-900">{{ formatCurrency(item.total) }}</p>
                <p v-if="item.itemType !== 'unit' && isDraft" class="text-xs text-gray-500">{{ item.receivedQuantity }}/{{ item.quantity }} {{ t('supplierOrders.table.received') }}</p>
                <p v-else-if="item.itemType !== 'unit'" class="text-xs text-gray-500" data-testid="line-reception">
                  {{ t('supplierOrders.reception.line', { ordered: item.quantity, received: item.receivedQuantity }) }}
                  <span
                    v-if="item.receivedQuantity !== item.quantity && (item.receivedQuantity > item.quantity || order.closedAt)"
                    :class="['ms-1 rounded px-1.5 py-0.5 font-semibold', item.receivedQuantity > item.quantity ? 'bg-blue-50 text-blue-700' : 'bg-amber-50 text-amber-700']"
                    ><bdi>{{ signed(item.receivedQuantity - item.quantity) }}</bdi></span
                  >
                </p>
              </div>
              <div v-if="item.itemType !== 'unit' && item.receivedQuantity < item.quantity && !isCancelled && !isDraft && !order.closedAt">
                <button
                  type="button"
                  class="btn-sm inline-flex items-center gap-1.5 rounded-lg border border-primary-200 bg-primary-50 text-primary-700 transition-colors hover:bg-primary-100"
                  @click.stop="openReceive(item)"
                >
                  <ArchiveBoxArrowDownIcon class="h-3.5 w-3.5" /> {{ t('supplierOrders.receiveAction') }}
                </button>
              </div>
              <div v-else-if="item.itemType !== 'unit' && item.receivedQuantity >= item.quantity">
                <span class="inline-flex items-center gap-1 text-xs font-medium text-success-600">
                  <CheckCircleIcon class="h-3.5 w-3.5" /> {{ t('supplierOrders.receivedTag') }}
                </span>
              </div>
              <div v-if="item.itemType === 'unit'">
                <ChevronUpIcon v-if="expanded[item.id]" class="h-5 w-5 text-gray-400" />
                <ChevronDownIcon v-else class="h-5 w-5 text-gray-400" />
              </div>
            </div>
            <Transition
              enter-active-class="transition-all duration-200 ease-out"
              enter-from-class="opacity-0 -translate-y-2"
              enter-to-class="opacity-100 translate-y-0"
              leave-active-class="transition-all duration-150 ease-in"
              leave-from-class="opacity-100 translate-y-0"
              leave-to-class="opacity-0 -translate-y-2"
            >
              <div v-if="item.itemType === 'unit' && expanded[item.id]" class="bg-gray-50/50 px-5 pb-5">
                <p v-if="!isCancelled && (unitRows[item.id] || []).some((r) => !r.addedToInventory)" class="mb-3 pt-1 text-xs text-gray-500">{{ t('supplierOrders.units.hint') }}</p>
                <div class="space-y-3">
                  <div
                    v-for="(u, idx) in unitRows[item.id]"
                    :key="idx"
                    :class="['rounded-lg border p-4 transition-colors', u.addedToInventory ? 'border-success-200 bg-success-50/50' : 'border-gray-200 bg-white']"
                  >
                    <div class="mb-2 flex items-center gap-3">
                      <span
                        :class="[
                          'inline-flex h-6 w-6 items-center justify-center rounded-full text-xs font-bold',
                          u.addedToInventory ? 'bg-success-100 text-success-700' : 'bg-primary-100 text-primary-700',
                        ]"
                      >
                        <CheckIcon v-if="u.addedToInventory" class="h-3.5 w-3.5" />
                        <template v-else>{{ idx + 1 }}</template>
                      </span>
                      <span class="text-sm font-medium text-gray-700">{{ t('supplierOrders.unitN', { n: idx + 1, total: item.quantity }) }}</span>
                      <span v-if="u.addedToInventory" class="inline-flex items-center gap-1 text-xs font-medium text-success-600">
                        <CheckCircleIcon class="h-3.5 w-3.5" /> {{ t('supplierOrders.inStock') }}
                      </span>
                      <div class="flex-1" />
                      <div class="flex items-center gap-2">
                        <button
                          v-if="!u.addedToInventory && !isCancelled"
                          type="button"
                          :disabled="stockBusy"
                          class="btn-sm inline-flex items-center gap-1.5 rounded-lg border border-success-200 bg-success-50 text-success-700 transition-colors hover:bg-success-100 disabled:opacity-50"
                          @click.stop="convertUnit(item.id, idx)"
                        >
                          <span v-if="convertingUnit === `${item.id}-${idx}`" class="h-3.5 w-3.5 animate-spin rounded-full border-2 border-success-600 border-t-transparent" />
                          <ArchiveBoxArrowDownIcon v-else class="h-3.5 w-3.5" /> {{ t('supplierOrders.addToStock') }}
                        </button>
                        <RouterLink
                          v-if="u.addedToInventory && u.soldUnitId"
                          :to="`/app/sold-units/${u.soldUnitId}/edit?type=${item.deviceType || 'phone'}`"
                          class="btn-sm inline-flex items-center gap-1.5 rounded-lg border border-gray-200 bg-white text-gray-700 transition-colors hover:bg-gray-50"
                          @click.stop
                        >
                          <PencilSquareIcon class="h-3.5 w-3.5" /> {{ t('common.edit') }}
                        </RouterLink>
                      </div>
                    </div>
                    <div v-if="!u.addedToInventory && !isCancelled" class="grid grid-cols-2 gap-2 sm:grid-cols-4 lg:grid-cols-8" @click.stop>
                      <div class="col-span-2">
                        <label class="mb-0.5 block text-xs font-medium text-gray-500" :for="`imei-${item.id}-${idx}`">{{ isPhoneLike(item) ? 'IMEI' : t('supplierOrders.units.serial') }}</label>
                        <input
                          v-if="isPhoneLike(item)"
                          :id="`imei-${item.id}-${idx}`"
                          v-model="u.imei"
                          :data-imei="`${item.id}-${idx}`"
                          type="text"
                          inputmode="numeric"
                          maxlength="20"
                          autocomplete="off"
                          :class="['input px-2 py-1.5 font-mono text-sm', imeiIssue(item, idx) && 'border-amber-400']"
                          @input="markDirty(item.id)"
                          @keydown.enter.prevent="nextImeiField(item.id, idx)"
                        />
                        <input
                          v-else
                          :id="`imei-${item.id}-${idx}`"
                          v-model="u.serialNumber"
                          :data-imei="`${item.id}-${idx}`"
                          type="text"
                          maxlength="60"
                          autocomplete="off"
                          class="input px-2 py-1.5 font-mono text-sm"
                          @input="markDirty(item.id)"
                          @keydown.enter.prevent="nextImeiField(item.id, idx)"
                        />
                        <p v-if="imeiIssue(item, idx)" class="mt-0.5 text-xs text-amber-700">{{ imeiIssue(item, idx) }}</p>
                      </div>
                      <div>
                        <label class="mb-0.5 block text-xs font-medium text-gray-500">{{ t('supplierOrders.units.storage') }}</label>
                        <input v-model="u.storage" type="text" maxlength="50" class="input px-2 py-1.5 text-sm" @input="markDirty(item.id)" />
                      </div>
                      <div>
                        <label class="mb-0.5 block text-xs font-medium text-gray-500">{{ t('supplierOrders.units.color') }}</label>
                        <input v-model="u.color" type="text" maxlength="50" class="input px-2 py-1.5 text-sm" @input="markDirty(item.id)" />
                      </div>
                      <div>
                        <label class="mb-0.5 block text-xs font-medium text-gray-500">{{ t('supplierOrders.units.condition') }}</label>
                        <select v-model="u.condition" class="input px-2 py-1.5 text-sm" @change="markDirty(item.id)">
                          <option v-for="c in CONDITIONS" :key="c" :value="c">{{ conditionLabel(c) }}</option>
                        </select>
                      </div>
                      <div>
                        <label class="mb-0.5 block text-xs font-medium text-gray-500">{{ t('supplierOrders.units.battery') }}</label>
                        <input v-model.number="u.batteryHealth" type="number" min="0" max="100" class="input px-2 py-1.5 text-sm" @input="markDirty(item.id)" />
                      </div>
                      <div>
                        <label class="mb-0.5 block text-xs font-medium text-gray-500">{{ t('supplierOrders.units.purchasePrice') }}</label>
                        <input v-model.number="u.purchasePrice" type="number" min="0" step="0.01" class="input px-2 py-1.5 text-sm" @input="markDirty(item.id)" />
                      </div>
                      <div>
                        <label class="mb-0.5 block text-xs font-medium text-gray-500">{{ t('supplierOrders.units.salePrice') }}</label>
                        <input v-model.number="u.salePrice" type="number" min="0" step="0.01" class="input px-2 py-1.5 text-sm" @input="markDirty(item.id)" />
                      </div>
                    </div>
                    <div v-else class="flex flex-wrap gap-x-4 gap-y-1 text-sm text-gray-700">
                      <span v-if="u.imei" class="font-mono"><span class="text-xs font-medium text-gray-400">IMEI</span> {{ u.imei }}</span>
                      <span v-if="u.serialNumber" class="font-mono"><span class="text-xs font-medium text-gray-400">S/N</span> {{ u.serialNumber }}</span>
                      <span v-if="u.storage">{{ u.storage }}</span>
                      <span v-if="u.color">{{ u.color }}</span>
                      <span v-if="u.condition" class="rounded bg-gray-100 px-2 py-0.5 text-xs">{{ conditionLabel(u.condition) }}</span>
                      <span v-if="u.batteryHealth !== '' && u.batteryHealth != null"><span class="text-xs font-medium text-gray-400">{{ t('supplierOrders.batteryShort') }}</span> {{ u.batteryHealth }}%</span>
                      <span v-if="u.purchasePrice"><span class="text-xs font-medium text-gray-400">{{ t('supplierOrders.purchaseShort') }}</span> {{ formatCurrency(u.purchasePrice) }}</span>
                      <span v-if="u.salePrice"><span class="text-xs font-medium text-gray-400">{{ t('supplierOrders.saleShort') }}</span> {{ formatCurrency(u.salePrice) }}</span>
                      <span v-if="!u.imei && !u.serialNumber && !u.condition && !u.batteryHealth" class="text-xs text-gray-400">{{ t('supplierOrders.noUnitDetails') }}</span>
                    </div>
                  </div>
                </div>
                <div v-if="!isCancelled && (unitRows[item.id] || []).some((r) => !r.addedToInventory)" class="mt-3 flex flex-wrap items-center justify-end gap-2">
                  <span v-if="dirty[item.id]" class="text-xs text-amber-700">{{ t('supplierOrders.units.unsaved') }}</span>
                  <button
                    type="button"
                    class="btn-secondary btn-sm inline-flex items-center gap-1.5"
                    :disabled="!dirty[item.id] || savingItem === item.id || stockBusy"
                    @click.stop="saveItem(item.id)"
                  >
                    <CheckIcon class="h-4 w-4" /> {{ savingItem === item.id ? t('supplierOrders.units.saving') : t('supplierOrders.units.save') }}
                  </button>
                  <button
                    type="button"
                    :disabled="stockBusy"
                    class="btn-success btn-sm inline-flex items-center gap-1.5"
                    @click.stop="convertItemUnits(item.id)"
                  >
                    <span v-if="convertingItem === item.id" :class="spinner" />
                    <ArchiveBoxArrowDownIcon v-else class="h-4 w-4" />
                    {{ convertingItem === item.id ? t('supplierOrders.converting') : t('supplierOrders.addAllToStock') }}
                  </button>
                </div>
              </div>
            </Transition>
          </div>
        </div>
      </div>

      <div class="card p-5">
        <div class="ms-auto max-w-xs space-y-2">
          <div class="flex justify-between text-sm">
            <span class="text-gray-500">{{ t('supplierOrders.orderTotal') }}</span>
            <span class="font-medium text-gray-900">{{ formatCurrency(order.totalAmount) }}</span>
          </div>
          <div class="flex justify-between text-sm">
            <span class="text-gray-500">{{ t('supplierOrders.paid') }}</span>
            <span class="font-medium text-success-600">{{ formatCurrency(order.amountPaid) }}</span>
          </div>
          <div v-if="order.amountRemaining < 0" class="flex justify-between border-t border-gray-100 pt-2">
            <span class="font-medium text-gray-700">{{ t('supplierOrders.reception.supplierOwes') }}</span>
            <span class="font-bold text-blue-700">{{ formatCurrency(-order.amountRemaining) }}</span>
          </div>
          <div v-else class="flex justify-between border-t border-gray-100 pt-2">
            <span class="font-medium text-gray-700">{{ t('supplierOrders.remainingToPay') }}</span>
            <span :class="['font-bold', order.amountRemaining > 0 ? 'text-danger-600' : 'text-success-600']">{{ formatCurrency(order.amountRemaining) }}</span>
          </div>
        </div>
      </div>

      <div v-if="order.payments?.length" class="card overflow-hidden">
        <div class="flex items-center gap-2 border-b border-gray-200 px-5 py-4">
          <BanknotesIcon class="h-5 w-5 text-gray-500" />
          <h2 class="font-semibold text-gray-900">{{ t('supplierOrders.paymentHistory') }}</h2>
          <span class="text-sm text-gray-500">({{ order.payments.length }})</span>
        </div>
        <div class="divide-y divide-gray-100">
          <div v-for="p in order.payments" :key="p.id" :class="['flex items-center gap-4 px-5 py-3', p.voided && 'opacity-50']">
            <div class="flex h-8 w-8 items-center justify-center rounded-full bg-success-50"><CurrencyDollarIcon class="h-4 w-4 text-success-600" /></div>
            <div class="flex-1">
              <p :class="['font-medium', p.voided ? 'text-gray-500 line-through' : 'text-gray-900']">{{ formatCurrency(p.amount) }}</p>
              <p class="text-xs text-gray-500">
                {{ formatDate(p.createdAt) }} · {{ t(`supplierInvoices.methods.${p.method || 'cash'}`) }}<span v-if="p.userName"> · {{ p.userName }}</span>
                <span v-if="p.voided" class="font-medium text-danger-600"> · {{ t('supplierInvoices.voided') }}</span>
              </p>
            </div>
            <div v-if="p.note" class="text-sm text-gray-500">{{ p.note }}</div>
          </div>
        </div>
      </div>

      <!-- Supplier returns from this order -->
      <div v-if="orderReturns?.rows.length" class="card">
        <div class="border-b border-gray-200 px-6 py-4">
          <h2 class="text-lg font-semibold text-gray-900">{{ t('supplierOrders.returns.title') }}</h2>
        </div>
        <ul class="divide-y divide-gray-100">
          <li v-for="r in orderReturns.rows" :key="r.id">
            <RouterLink :to="`/app/refunds/supplier/${r.id}`" class="flex flex-col gap-1 px-6 py-3 hover:bg-gray-50 sm:flex-row sm:items-center sm:justify-between">
              <span class="min-w-0">
                <span class="font-mono text-sm font-medium text-gray-900">{{ r.number }}</span>
                <span class="ms-2 text-xs text-gray-500">{{ formatDate(r.date) }}</span>
                <span class="block truncate text-sm text-gray-600">{{ r.items }}</span>
              </span>
              <span class="shrink-0 text-sm sm:text-end">
                <span class="font-semibold tabular-nums">{{ formatCurrency(r.amount) }}</span>
                <span class="block text-xs text-gray-500">{{ t(`refunds.status.${r.status}`) }}<template v-if="r.outstanding > 0"> · {{ t('supplierOrders.returns.owed', { amount: formatCurrency(r.outstanding) }) }}</template></span>
              </span>
            </RouterLink>
          </li>
        </ul>
      </div>
    </template>

    <Teleport to="body">
      <div v-if="payOpen && order" class="modal-overlay" @click.self="payOpen = false">
        <div class="modal-content max-w-md">
          <div class="modal-header"><h3 class="text-lg font-bold text-gray-900">{{ t('supplierOrders.addPayment') }}</h3></div>
          <form @submit.prevent="submitPay">
            <div class="modal-body space-y-4">
              <div class="space-y-2 rounded-lg bg-gray-50 p-4">
                <p class="text-sm text-gray-500">{{ t('supplierOrders.order') }} <span class="font-medium text-gray-900">{{ order.orderNumber }}</span></p>
                <div class="flex justify-between text-sm">
                  <span class="text-gray-500">{{ t('supplierOrders.table.total') }}</span><span class="font-medium">{{ formatCurrency(order.totalAmount) }}</span>
                </div>
                <div class="flex justify-between text-sm">
                  <span class="text-gray-500">{{ t('supplierOrders.paid') }}</span><span class="font-medium text-success-600">{{ formatCurrency(order.amountPaid) }}</span>
                </div>
                <div class="flex justify-between border-t border-gray-200 pt-2 text-sm">
                  <span class="font-medium text-amber-700">{{ t('supplierOrders.remainingToPay') }}</span>
                  <span class="font-bold text-amber-700">{{ formatCurrency(order.amountRemaining) }}</span>
                </div>
              </div>
              <div>
                <label class="label">{{ t('supplierOrders.paymentAmount') }}</label>
                <div class="relative">
                  <input
                    v-model.number="payAmount"
                    type="number"
                    step="0.01"
                    min="0.01"
                    :max="order.amountRemaining"
                    class="input pe-10 text-lg font-medium"
                    :aria-invalid="!!payInvalid"
                    :aria-label="t('supplierOrders.paymentAmount')"
                    required
                  />
                  <span class="absolute end-3 top-1/2 -translate-y-1/2 text-gray-500">DH</span>
                </div>
                <p v-if="payInvalid" class="mt-1 text-xs text-danger-600">{{ payInvalid }}</p>
                <button type="button" class="mt-1 text-xs text-primary-600 hover:text-primary-800" @click="payAmount = order.amountRemaining">
                  {{ t('supplierOrders.payTotal') }}
                </button>
              </div>
              <div v-if="payAmount > 0" :class="['rounded-lg p-4', payAmount >= order.amountRemaining ? 'bg-success-50' : 'bg-gray-50']">
                <div class="flex items-center justify-between">
                  <div>
                    <p class="mb-1 text-sm text-gray-600">{{ t('supplierOrders.afterPayment') }}</p>
                    <p :class="['text-xl font-bold', payAmount >= order.amountRemaining ? 'text-success-600' : 'text-gray-900']">
                      {{ formatCurrency(Math.max(0, order.amountRemaining - payAmount)) }} <span class="text-sm font-normal">{{ t('supplierOrders.remainingWord') }}</span>
                    </p>
                  </div>
                  <CheckCircleIcon v-if="payAmount >= order.amountRemaining" class="h-8 w-8 text-success-500" />
                </div>
              </div>
              <p v-if="payError" class="rounded-lg border border-danger-200 bg-danger-50 px-3 py-2 text-sm text-danger-700" role="alert">{{ payError }}</p>
            </div>
            <div class="modal-footer">
              <button type="button" class="btn-secondary" @click="payOpen = false">{{ t('common.cancel') }}</button>
              <button type="submit" class="btn-primary" :disabled="payMutation.isPending.value || !!payInvalid">
                <span v-if="payMutation.isPending.value" class="flex items-center gap-2"><span :class="spinner" /> {{ t('supplierOrders.processing') }}</span>
                <span v-else>{{ t('supplierOrders.confirmPayment') }}</span>
              </button>
            </div>
          </form>
        </div>
      </div>
    </Teleport>

    <Teleport to="body">
      <div v-if="receiveOpen && receipt && !extraOpen" class="modal-overlay" @click.self="receiveOpen = false">
        <div class="modal-content max-w-md">
          <div class="modal-header"><h3 class="text-lg font-bold text-gray-900">{{ t('supplierOrders.receiveTitle') }}</h3></div>
          <form @submit.prevent="submitReceive">
            <div class="modal-body space-y-4">
              <p class="font-medium text-gray-900">{{ receiveItem?.productName }}</p>
              <div class="grid grid-cols-2 gap-3 text-sm">
                <div class="rounded-lg bg-gray-50 p-3">
                  <p class="text-xs text-gray-500">{{ t('supplierOrders.reception.ordered') }}</p>
                  <p class="text-lg font-semibold text-gray-900">{{ receiveItem.quantity }}</p>
                </div>
                <div class="rounded-lg bg-gray-50 p-3">
                  <p class="text-xs text-gray-500">{{ t('supplierOrders.reception.alreadyReceived') }}</p>
                  <p class="text-lg font-semibold text-gray-900">{{ receiveItem.receivedQuantity }}</p>
                </div>
              </div>
              <div class="grid grid-cols-2 gap-3">
                <div>
                  <label class="label" for="receive-qty">{{ t('supplierOrders.reception.receivedNow') }}</label>
                  <input id="receive-qty" v-model.number="receiveQty" type="number" min="1" max="10000" step="1" inputmode="numeric" class="input text-lg font-medium" required />
                </div>
                <div>
                  <label class="label" for="receive-price">{{ t('supplierOrders.reception.actualPrice') }}</label>
                  <input id="receive-price" v-model.number="receivePrice" type="number" min="0" step="0.01" inputmode="decimal" class="input text-lg font-medium" required />
                  <p v-if="Number(receivePrice) !== receiveItem.unitCost" class="mt-1 text-xs text-gray-500">{{ t('supplierOrders.reception.orderedPrice', { price: formatCurrency(receiveItem.unitCost) }) }}</p>
                </div>
              </div>
              <dl class="space-y-1.5 rounded-lg border border-gray-200 p-3 text-sm" data-testid="receive-summary">
                <div class="flex justify-between">
                  <dt class="text-gray-500">{{ t('supplierOrders.reception.totalReceived') }}</dt>
                  <dd class="font-medium text-gray-900">{{ receipt.total }} / {{ receiveItem.quantity }}</dd>
                </div>
                <div class="flex justify-between">
                  <dt class="text-gray-500">{{ t('supplierOrders.reception.difference') }}</dt>
                  <dd :class="['font-semibold', receipt.difference > 0 ? 'text-blue-700' : receipt.difference < 0 ? 'text-amber-700' : 'text-success-700']">
                    <bdi>{{ signed(receipt.difference) }}</bdi>
                  </dd>
                </div>
                <div class="flex justify-between border-t border-gray-100 pt-1.5">
                  <dt class="text-gray-500">{{ t('supplierOrders.reception.actualTotal') }}</dt>
                  <dd class="font-semibold text-gray-900">{{ formatCurrency(receipt.lineTotal) }}</dd>
                </div>
              </dl>
              <label v-if="receipt.short" class="flex cursor-pointer items-start gap-2 rounded-lg border border-gray-200 p-3 text-sm">
                <input v-model="receiveClose" type="checkbox" class="mt-0.5 h-4 w-4 rounded border-gray-300 text-primary-600" />
                <span>
                  <span class="font-medium text-gray-900">{{ t('supplierOrders.reception.close') }}</span>
                  <span class="block text-xs text-gray-500">{{ t('supplierOrders.reception.closeHint') }}</span>
                </span>
              </label>
            </div>
            <div class="modal-footer">
              <button type="button" class="btn-secondary" @click="receiveOpen = false">{{ t('common.cancel') }}</button>
              <button type="submit" class="btn-primary" :disabled="receiveMutation.isPending.value || !receipt.valid || !receipt.priceOk">
                <span v-if="receiveMutation.isPending.value" class="flex items-center gap-2"><span :class="spinner" /> {{ t('supplierOrders.receiving') }}</span>
                <span v-else>{{ t('common.confirm') }}</span>
              </button>
            </div>
          </form>
        </div>
      </div>
    </Teleport>

    <ConfirmModal
      :show="extraOpen && !!receipt"
      :title="t('supplierOrders.reception.extraTitle')"
      :message="receipt ? t('supplierOrders.reception.extraMessage', { name: receiveItem?.productName, received: receipt.total, ordered: receiveItem?.quantity, extra: receipt.extra }) : ''"
      :confirm-text="t('common.confirm')"
      :cancel-text="t('common.cancel')"
      @confirm="receiveMutation.mutate(true)"
      @cancel="extraOpen = false"
    />
    <ConfirmModal
      :show="closeOpen"
      :title="t('supplierOrders.reception.closeTitle')"
      :message="t('supplierOrders.reception.closeMessage')"
      :confirm-text="t('supplierOrders.reception.closeAction')"
      :cancel-text="t('common.cancel')"
      @confirm="closeMutation.mutate()"
      @cancel="closeOpen = false"
    />
    <ConfirmModal
      :show="cancelOpen && !cancelPaid"
      :title="t('common.confirm')"
      :message="t('supplierOrders.receive.confirmCancel')"
      :confirm-text="t('common.confirm')"
      :cancel-text="t('common.cancel')"
      type="danger"
      @confirm="cancelMutation.mutate()"
      @cancel="cancelOpen = false"
    />
    <Teleport to="body">
      <div v-if="cancelOpen && cancelPaid && order" class="modal-overlay" @click.self="cancelOpen = false">
        <div class="modal-content max-w-md">
          <div class="modal-header"><h3 class="text-lg font-bold text-gray-900">{{ t('supplierOrders.cancelPaid.title') }}</h3></div>
          <form @submit.prevent="cancelMutation.mutate()">
            <div class="modal-body space-y-4">
              <p class="text-sm text-gray-700">{{ t('supplierOrders.cancelPaid.intro', { amount: formatCurrency(order.amountPaid) }) }}</p>
              <fieldset class="space-y-2">
                <legend class="sr-only">{{ t('supplierOrders.cancelPaid.title') }}</legend>
                <label v-for="opt in ['cash_back', 'supplier_credit']" :key="opt" :class="['flex cursor-pointer items-start gap-3 rounded-lg border p-3', paidMoney === opt ? 'border-primary-500 bg-primary-50' : 'border-gray-200']">
                  <input v-model="paidMoney" type="radio" name="paidMoney" :value="opt" class="mt-1" required />
                  <span>
                    <span class="block text-sm font-medium text-gray-900">{{ t(`supplierOrders.cancelPaid.${opt}`) }}</span>
                    <span class="block text-xs text-gray-500">{{ t(`supplierOrders.cancelPaid.${opt}Hint`) }}</span>
                  </span>
                </label>
              </fieldset>
              <p v-if="cancelError" class="rounded-lg border border-danger-200 bg-danger-50 px-3 py-2 text-sm text-danger-700" role="alert">{{ cancelError }}</p>
            </div>
            <div class="modal-footer">
              <button type="button" class="btn-secondary" @click="cancelOpen = false">{{ t('common.cancel') }}</button>
              <button type="submit" class="btn-danger" :disabled="!paidMoney || cancelMutation.isPending.value">{{ t('supplierOrders.cancelOrder') }}</button>
            </div>
          </form>
        </div>
      </div>
    </Teleport>
    <ConfirmModal
      v-if="order"
      :show="deleteOpen"
      :title="t('supplierOrders.remove.title', { number: order.orderNumber })"
      :message="t('supplierOrders.remove.confirm', { number: order.orderNumber, amount: formatCurrency(order.totalAmount), supplier: order.supplierName })"
      :confirm-text="t('supplierOrders.remove.action')"
      :cancel-text="t('common.cancel')"
      type="danger"
      :loading="deleteMutation.isPending.value"
      @confirm="!deleteMutation.isPending.value && deleteMutation.mutate()"
      @cancel="deleteOpen = false"
    />
    <Toast :show="toast.show" :message="toast.message" :type="toast.type" @close="toast.show = false" />
  </div>
</template>
