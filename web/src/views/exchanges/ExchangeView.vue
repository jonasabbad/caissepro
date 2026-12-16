<script setup>
import { computed, onMounted, ref, watch } from 'vue';
import { focusForScan } from '@/utils/scanFocus';
import { useI18n } from 'vue-i18n';
import { useRoute, useRouter } from 'vue-router';
import { useQuery, useQueryClient } from '@tanstack/vue-query';
import { ArrowLeftIcon, ArrowsRightLeftIcon, MagnifyingGlassIcon, TrashIcon } from '@heroicons/vue/24/outline';
import { exchangesApi } from '@/api/exchanges';
import { productsApi } from '@/api/products';
import { soldUnitsApi } from '@/api/soldUnits';
import { apiErrorMessage } from '@/api/http';
import { employeesApi } from '@/api/employees';
import { useAuthStore } from '@/stores/auth';
import { formatCurrency, formatDateTime, hasManagerRole, round2 } from '@/utils/format';
import ConfirmModal from '@/components/ui/ConfirmModal.vue';
import Toast from '@/components/ui/Toast.vue';

/**
 * Product exchange: the customer brings back item(s) of a paid sale and leaves with other item(s) of the shop.
 * Every amount here is an estimate for the screen; the server recomputes all of it from its own prices and the
 * original sale, and refuses anything inconsistent (see server lib/exchanges.ts).
 */
const { t } = useI18n();
const route = useRoute();
const router = useRouter();
const qc = useQueryClient();
const auth = useAuthStore();
const money = (v) => formatCurrency(v);
const METHODS = ['cash', 'card', 'bank_transfer', 'check', 'mobile_money'];
const REASONS = ['defective', 'incompatible', 'changed_mind', 'other'];
const isPhoneShop = computed(() => auth.activityType === 'phone_seller');

// ── 1. The original sale ──
const wanted = String(route.query.sale || '');
const search = ref(String(route.query.q || ''));
// Opened from a sale (?sale=<id>): that sale is looked up by its id, then picked.
const debounced = ref(search.value.trim() || wanted);
let timer;
watch(search, (v) => {
  clearTimeout(timer);
  timer = setTimeout(() => (debounced.value = v.trim()), 300);
});
const { data: sales, isFetching } = useQuery({ queryKey: ['exchange-sales', debounced], queryFn: () => exchangesApi.searchSales(debounced.value) });

const sale = ref(null);
const lines = ref([]);
function pick(s) {
  sale.value = s;
  lines.value = s.lines.map((l) => ({ ...l, selected: s.lines.length === 1 && l.returnable > 0, qty: Math.min(1, l.returnable) || 0, condition: reason.value === 'defective' ? 'damaged' : 'resellable' }));
}
// A search matching one sale (receipt number, IMEI…) or the sale it was opened from: picked directly.
watch(sales, (list) => {
  if (sale.value || !list) return;
  const hit = wanted && debounced.value === wanted ? list.find((s) => s.id === wanted) : list.length === 1 && debounced.value ? list[0] : null;
  if (hit) pick(hit);
});
const unpaid = computed(() => sale.value && Number(sale.value.amountRemaining) > 0);

// ── 2. What comes back, and why ──
const reason = ref('defective');
const reasonNote = ref('');
watch(reason, (r) => lines.value.forEach((l) => (l.condition = r === 'defective' ? 'damaged' : 'resellable')));
const chosen = computed(() => lines.value.filter((l) => l.selected && l.returnable > 0 && l.qty > 0));
const credit = computed(() => round2(chosen.value.reduce((s, l) => s + l.unitPaid * l.qty, 0)));
function setQty(l, q) {
  l.qty = Math.max(1, Math.min(l.returnable, Math.floor(Number(q) || 1)));
}

// ── 3. What the customer takes instead ──
const pickerQuery = ref('');
const pickerDebounced = ref('');
let pTimer;
watch(pickerQuery, (v) => {
  clearTimeout(pTimer);
  pTimer = setTimeout(() => (pickerDebounced.value = v.trim()), 250);
});
const { data: productHits } = useQuery({
  queryKey: ['exchange-products', pickerDebounced],
  queryFn: () => productsApi.getAll({ query: pickerDebounced.value, limit: 8 }).then((r) => r.products),
  enabled: computed(() => pickerDebounced.value.length > 0),
});
const { data: unitHits } = useQuery({
  queryKey: ['exchange-units', pickerDebounced],
  queryFn: () => soldUnitsApi.getAll({ query: pickerDebounced.value, inStock: true, limit: 8 }).then((r) => r.units),
  enabled: computed(() => isPhoneShop.value && pickerDebounced.value.length > 0),
});
const replacements = ref([]);
const returnedUnitIds = computed(() => new Set(chosen.value.map((l) => l.soldUnitId).filter(Boolean)));
function addProduct(p) {
  const hit = replacements.value.find((r) => r.productId === p.id);
  if (hit) hit.quantity = Math.min(hit.stock, hit.quantity + 1);
  else replacements.value.push({ key: `p-${p.id}`, productId: p.id, name: p.name, sku: p.sku, unitPrice: Number(p.retailPrice) || 0, quantity: 1, stock: p.stockQuantity });
  pickerQuery.value = '';
}
function addUnit(u) {
  if (replacements.value.some((r) => r.soldUnitId === u.id)) return;
  replacements.value.push({ key: `u-${u.id}`, soldUnitId: u.id, name: `${u.brand} ${u.model}`, sku: u.imei || u.serialNumber || u.ref, unitPrice: Number(u.salePrice) || 0, quantity: 1, stock: 1 });
  pickerQuery.value = '';
}
const setReplacementQty = (r, q) => (r.quantity = Math.max(1, Math.min(r.stock, Math.floor(Number(q) || 1))));
const discount = ref(0);
const replacementSubtotal = computed(() => round2(replacements.value.reduce((s, r) => s + r.unitPrice * r.quantity, 0)));
const taxRate = computed(() => Number(sale.value?.taxRate) || 0);
const replacementTotal = computed(() => {
  const base = Math.max(0, replacementSubtotal.value - (Number(discount.value) || 0));
  return round2(base + (base * taxRate.value) / 100);
});
const balance = computed(() => round2(replacementTotal.value - credit.value));

// ── Seller credited with the replacement sale: a seller's own account is itself; a manager picks (the original
// sale's seller by default), as at the till.
const isManager = computed(() => hasManagerRole(auth.currentUser?.roles));
const { data: sellable } = useQuery({ queryKey: ['sellable-employees'], queryFn: () => employeesApi.getSellable(), enabled: isManager });
const sellers = computed(() => sellable.value?.employees || []);
const employeeId = ref('');
watch([sale, sellers], () => {
  if (!employeeId.value) employeeId.value = sale.value?.employeeId || '';
});
const needsSeller = computed(() => isManager.value && sellers.value.length > 0);

// ── 4. The difference ──
const method = ref('cash');
const received = ref(null);
const reference = ref('');
const refundMethod = ref('cash');
const refundReference = ref('');
const change = computed(() => (method.value === 'cash' && balance.value > 0 ? Math.max(0, round2((Number(received.value) || 0) - balance.value)) : 0));
const needsRef = (m) => m !== 'cash' && m !== 'card';

const invalid = computed(() => {
  if (!sale.value) return t('exchanges.errors.noSale');
  if (unpaid.value) return t('exchanges.errors.unpaid');
  if (!chosen.value.length) return t('exchanges.errors.noReturn');
  if (reason.value === 'other' && !reasonNote.value.trim()) return t('exchanges.errors.reasonNote');
  if (!replacements.value.length) return t('exchanges.errors.noReplacement');
  if (replacements.value.some((r) => r.soldUnitId && returnedUnitIds.value.has(r.soldUnitId))) return t('exchanges.errors.sameDevice');
  if ((Number(discount.value) || 0) < 0 || (Number(discount.value) || 0) > replacementSubtotal.value) return t('exchanges.errors.discount');
  if (balance.value > 0) {
    if (method.value === 'cash' && (Number(received.value) || 0) < balance.value) return t('exchanges.errors.notEnough');
    if (needsRef(method.value) && !reference.value.trim()) return t('exchanges.errors.reference');
  }
  if (balance.value < 0 && needsRef(refundMethod.value) && !refundReference.value.trim()) return t('exchanges.errors.reference');
  if (needsSeller.value && !employeeId.value) return t('exchanges.errors.seller');
  return '';
});
const tried = ref(false);
const confirmOpen = ref(false);
const saving = ref(false);
const toast = ref({ show: false, message: '', type: 'success' });
function ask() {
  tried.value = true;
  if (!invalid.value) confirmOpen.value = true;
}
const confirmText = computed(() =>
  balance.value > 0
    ? t('exchanges.confirm.collect', { amount: money(balance.value), method: t(`refunds.methods.${method.value}`) })
    : balance.value < 0
      ? t('exchanges.confirm.refund', { amount: money(-balance.value), method: t(`refunds.methods.${refundMethod.value}`) })
      : t('exchanges.confirm.even'),
);
async function submit() {
  saving.value = true;
  try {
    const ex = await exchangesApi.create({
      originalTransactionId: sale.value.id,
      reason: reason.value,
      reasonNote: reasonNote.value.trim() || null,
      returnItems: chosen.value.map((l) => ({ transactionItemId: l.soldUnitId ? null : l.transactionItemId, soldUnitId: l.soldUnitId, quantity: l.qty, condition: l.condition })),
      replacementItems: replacements.value.map((r) => (r.soldUnitId ? { soldUnitId: r.soldUnitId, quantity: 1 } : { productId: r.productId, quantity: r.quantity })),
      discountAmount: Number(discount.value) || 0,
      employeeId: needsSeller.value ? employeeId.value : null,
      payments: balance.value > 0 ? [{ method: method.value, amount: method.value === 'cash' ? Number(received.value) || 0 : balance.value, reference: reference.value.trim() || null }] : [],
      refundMethod: refundMethod.value,
      refundReference: refundReference.value.trim() || null,
    });
    confirmOpen.value = false;
    for (const k of ['transactions', 'products', 'sold-units', 'pos-units', 'refunds-summary', 'refunds-history', 'exchange-sales', 'caisse', 'profit-loss']) qc.invalidateQueries({ queryKey: [k] });
    router.push(`/app/exchanges/${ex.id}?print=1`);
  } catch (e) {
    confirmOpen.value = false;
    toast.value = { show: true, message: apiErrorMessage(e), type: 'error' };
  } finally {
    saving.value = false;
  }
}
const searchInput = ref(null);
onMounted(() => !wanted && focusForScan(searchInput.value));
</script>

<template>
  <div class="mx-auto max-w-5xl space-y-6">
    <div class="flex items-center gap-3">
      <button type="button" class="btn-secondary btn-sm inline-flex items-center gap-1" :aria-label="t('common.back')" @click="router.back()"><ArrowLeftIcon class="h-4 w-4" /></button>
      <div>
        <h1 class="text-2xl font-bold text-gray-900">{{ t('exchanges.title') }}</h1>
        <p class="text-sm text-gray-500">{{ t('exchanges.subtitle') }}</p>
      </div>
    </div>

    <!-- 1. The original sale -->
    <section class="card p-5">
      <h2 class="mb-3 font-semibold text-gray-900">{{ t('exchanges.step1') }}</h2>
      <div class="relative">
        <MagnifyingGlassIcon class="pointer-events-none absolute start-3 top-1/2 h-5 w-5 -translate-y-1/2 text-gray-400" />
        <input ref="searchInput" v-model="search" type="search" class="input ps-10" :placeholder="t('exchanges.searchSale')" :aria-label="t('exchanges.searchSale')" @input="sale = null" />
      </div>
      <ul v-if="!sale" :class="['mt-3 divide-y divide-gray-100 rounded-lg border border-gray-100', isFetching && 'opacity-60']">
        <li v-for="s in sales || []" :key="s.id">
          <button type="button" class="flex w-full flex-col gap-1 px-4 py-3 text-start hover:bg-gray-50 sm:flex-row sm:items-center sm:justify-between" @click="pick(s)">
            <span class="min-w-0">
              <span class="font-mono text-sm font-medium text-gray-900">{{ s.transactionNumber }}</span>
              <span class="ms-2 text-xs text-gray-500">{{ formatDateTime(s.createdAt) }}</span>
              <span class="block truncate text-sm text-gray-600">{{ s.lines.map((l) => l.productName).join(', ') }}</span>
            </span>
            <span class="shrink-0 text-sm sm:text-end">
              <span class="font-semibold tabular-nums">{{ money(s.totalAmount) }}</span>
              <span v-if="s.customerName" class="block text-xs text-gray-500">{{ s.customerName }}</span>
            </span>
          </button>
        </li>
        <li v-if="sales && !sales.length" class="px-4 py-8 text-center text-sm text-gray-400">{{ t('exchanges.noSale') }}</li>
      </ul>
      <div v-else class="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-lg bg-gray-50 px-4 py-3 text-sm">
        <span>
          <RouterLink :to="`/app/transactions/${sale.id}`" class="font-mono font-medium text-primary-600 hover:underline">{{ sale.transactionNumber }}</RouterLink>
          <span class="ms-2 text-gray-500">{{ formatDateTime(sale.createdAt) }}</span>
          <span v-if="sale.customerName" class="ms-2 text-gray-700">· {{ sale.customerName }}</span>
        </span>
        <button type="button" class="text-sm font-medium text-primary-600 hover:underline" @click="sale = null">{{ t('exchanges.otherSale') }}</button>
      </div>
      <p v-if="unpaid" class="mt-3 rounded-lg bg-amber-50 p-3 text-sm text-amber-800" role="alert">{{ t('exchanges.errors.unpaid') }}</p>
    </section>

    <!-- 2. What comes back -->
    <section v-if="sale && !unpaid" class="card overflow-hidden">
      <div class="flex flex-col gap-3 border-b border-gray-100 px-5 py-3 sm:flex-row sm:items-end sm:justify-between">
        <h2 class="font-semibold text-gray-900">{{ t('exchanges.step2') }}</h2>
        <div class="flex flex-col gap-2 sm:flex-row sm:items-end">
          <div>
            <label for="ex-reason" class="label">{{ t('exchanges.reason') }} *</label>
            <select id="ex-reason" v-model="reason" class="input py-1.5">
              <option v-for="r in REASONS" :key="r" :value="r">{{ t(`exchanges.reasons.${r}`) }}</option>
            </select>
          </div>
          <div>
            <label for="ex-note" class="label">{{ t('exchanges.reasonNote') }}{{ reason === 'other' ? ' *' : '' }}</label>
            <input id="ex-note" v-model="reasonNote" type="text" maxlength="500" class="input py-1.5" :placeholder="t('exchanges.reasonNotePlaceholder')" />
          </div>
        </div>
      </div>
      <div class="overflow-x-auto">
        <table class="w-full min-w-[680px] text-sm">
          <thead class="bg-gray-50">
            <tr>
              <th class="w-10 px-4 py-3" />
              <th class="px-4 py-3 text-start font-medium text-gray-500">{{ t('exchanges.item') }}</th>
              <th class="px-4 py-3 text-end font-medium text-gray-500">{{ t('exchanges.paid') }}</th>
              <th class="px-4 py-3 text-end font-medium text-gray-500">{{ t('exchanges.qty') }}</th>
              <th class="px-4 py-3 text-start font-medium text-gray-500">{{ t('exchanges.condition') }}</th>
            </tr>
          </thead>
          <tbody class="divide-y divide-gray-100">
            <tr v-for="l in lines" :key="l.transactionItemId" :class="l.returnable ? '' : 'bg-gray-50/60 text-gray-400'">
              <td class="px-4 py-2.5"><input v-model="l.selected" type="checkbox" class="h-4 w-4 rounded border-gray-300" :disabled="!l.returnable" :aria-label="l.productName" /></td>
              <td class="px-4 py-2.5">
                <p :class="l.returnable ? 'text-gray-900' : ''">{{ l.productName }}</p>
                <p v-if="l.imei" class="font-mono text-xs text-gray-500">{{ l.imei }}</p>
                <p v-if="!l.returnable" class="text-xs">{{ t('exchanges.alreadyReturned') }}</p>
              </td>
              <td class="whitespace-nowrap px-4 py-2.5 text-end tabular-nums">{{ money(l.unitPaid) }}</td>
              <td class="px-4 py-2.5 text-end">
                <input v-if="!l.soldUnitId && l.returnable > 1" :value="l.qty" type="number" min="1" :max="l.returnable" class="input w-20 py-1 text-end" :disabled="!l.selected" :aria-label="t('exchanges.qty')" @change="setQty(l, $event.target.value)" />
                <span v-else class="tabular-nums">{{ l.returnable ? 1 : 0 }}</span>
              </td>
              <td class="px-4 py-2.5">
                <select v-model="l.condition" class="input py-1" :disabled="!l.selected" :aria-label="t('exchanges.condition')">
                  <option value="resellable">{{ t('exchanges.conditions.resellable') }}</option>
                  <option value="damaged">{{ t('exchanges.conditions.damaged') }}</option>
                </select>
                <p v-if="l.selected && l.condition === 'damaged'" class="mt-1 max-w-[16rem] text-xs text-gray-500">{{ l.soldUnitId ? t('exchanges.conditions.damagedDevice') : t('exchanges.conditions.damagedProduct') }}</p>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </section>

    <!-- 3. Replacement -->
    <section v-if="sale && !unpaid" class="card p-5">
      <h2 class="mb-3 font-semibold text-gray-900">{{ t('exchanges.step3') }}</h2>
      <div class="relative">
        <MagnifyingGlassIcon class="pointer-events-none absolute start-3 top-1/2 h-5 w-5 -translate-y-1/2 text-gray-400" />
        <input v-model="pickerQuery" type="search" class="input ps-10" :placeholder="isPhoneShop ? t('exchanges.searchReplacementPhone') : t('exchanges.searchReplacement')" :aria-label="t('exchanges.searchReplacement')" />
      </div>
      <ul v-if="pickerDebounced && ((productHits || []).length || (unitHits || []).length)" class="mt-2 max-h-72 divide-y divide-gray-100 overflow-y-auto rounded-lg border border-gray-100">
        <li v-for="p in productHits || []" :key="`p-${p.id}`">
          <button type="button" class="flex w-full items-center justify-between gap-3 px-4 py-2.5 text-start hover:bg-gray-50 disabled:opacity-50" :disabled="p.stockQuantity <= 0" @click="addProduct(p)">
            <span class="min-w-0">
              <span class="block truncate text-gray-900">{{ p.name }}</span>
              <span class="text-xs text-gray-500">{{ p.stockQuantity > 0 ? t('exchanges.inStock', { n: p.stockQuantity }) : t('exchanges.outOfStock') }}</span>
            </span>
            <span class="shrink-0 font-medium tabular-nums">{{ money(p.retailPrice) }}</span>
          </button>
        </li>
        <li v-for="u in unitHits || []" :key="`u-${u.id}`">
          <button type="button" class="flex w-full items-center justify-between gap-3 px-4 py-2.5 text-start hover:bg-gray-50 disabled:opacity-50" :disabled="!!u.defectiveAt || !!u.reservedAt || returnedUnitIds.has(u.id)" @click="addUnit(u)">
            <span class="min-w-0">
              <span class="block truncate text-gray-900">{{ u.brand }} {{ u.model }} <span v-if="u.storage" class="text-gray-500">· {{ u.storage }}</span></span>
              <span class="font-mono text-xs text-gray-500">{{ u.imei || u.serialNumber || u.ref }}</span>
              <span v-if="u.defectiveAt" class="ms-2 text-xs text-danger-600">{{ t('exchanges.quarantined') }}</span>
              <span v-else-if="u.reservedAt" class="ms-2 text-xs text-amber-700">{{ t('exchanges.reserved') }}</span>
            </span>
            <span class="shrink-0 font-medium tabular-nums">{{ money(u.salePrice) }}</span>
          </button>
        </li>
      </ul>
      <div v-if="replacements.length" class="mt-4 overflow-x-auto">
        <table class="w-full min-w-[560px] text-sm">
          <tbody class="divide-y divide-gray-100">
            <tr v-for="(r, i) in replacements" :key="r.key">
              <td class="py-2.5 pe-3">
                <p class="text-gray-900">{{ r.name }}</p>
                <p v-if="r.sku" class="font-mono text-xs text-gray-500">{{ r.sku }}</p>
              </td>
              <td class="whitespace-nowrap py-2.5 text-end tabular-nums text-gray-600">{{ money(r.unitPrice) }}</td>
              <td class="py-2.5 text-end">
                <input v-if="r.productId && r.stock > 1" :value="r.quantity" type="number" min="1" :max="r.stock" class="input ms-auto w-20 py-1 text-end" :aria-label="t('exchanges.qty')" @change="setReplacementQty(r, $event.target.value)" />
                <span v-else class="tabular-nums">× 1</span>
              </td>
              <td class="whitespace-nowrap py-2.5 ps-3 text-end font-medium tabular-nums">{{ money(r.unitPrice * r.quantity) }}</td>
              <td class="w-10 py-2.5 text-end">
                <button type="button" class="rounded p-1 text-gray-400 hover:bg-gray-100 hover:text-danger-600" :aria-label="t('common.delete')" @click="replacements.splice(i, 1)"><TrashIcon class="h-4 w-4" /></button>
              </td>
            </tr>
          </tbody>
        </table>
        <div class="mt-3 flex items-center justify-end gap-2">
          <label for="ex-discount" class="text-sm text-gray-600">{{ t('exchanges.discount') }}</label>
          <input id="ex-discount" v-model.number="discount" type="number" min="0" :max="replacementSubtotal" step="0.01" class="input w-28 py-1 text-end" />
        </div>
      </div>
      <p v-else class="mt-3 text-sm text-gray-400">{{ t('exchanges.noReplacement') }}</p>
    </section>

    <!-- 4. The difference -->
    <section v-if="sale && !unpaid" class="card space-y-4 p-5">
      <h2 class="font-semibold text-gray-900">{{ t('exchanges.step4') }}</h2>
      <dl class="space-y-1.5 text-sm">
        <div class="flex justify-between"><dt class="text-gray-600">{{ t('exchanges.creditLabel') }}</dt><dd class="tabular-nums">{{ money(credit) }}</dd></div>
        <div class="flex justify-between"><dt class="text-gray-600">{{ t('exchanges.replacementLabel') }}</dt><dd class="tabular-nums">{{ money(replacementTotal) }}</dd></div>
        <div class="flex justify-between border-t border-gray-100 pt-2 text-lg font-bold">
          <dt :class="balance > 0 ? 'text-primary-700' : balance < 0 ? 'text-danger-700' : 'text-gray-900'">
            {{ balance > 0 ? t('exchanges.toCollect') : balance < 0 ? t('exchanges.toRefund') : t('exchanges.even') }}
          </dt>
          <dd class="tabular-nums">{{ money(Math.abs(balance)) }}</dd>
        </div>
      </dl>
      <p v-if="taxRate" class="text-xs text-gray-500">{{ t('exchanges.taxHint', { rate: taxRate }) }}</p>

      <div v-if="balance > 0" class="grid grid-cols-1 gap-4 sm:grid-cols-3">
        <div>
          <label for="ex-method" class="label">{{ t('exchanges.collectMethod') }}</label>
          <select id="ex-method" v-model="method" class="input">
            <option v-for="m in METHODS" :key="m" :value="m">{{ t(`refunds.methods.${m}`) }}</option>
          </select>
        </div>
        <div v-if="method === 'cash'">
          <label for="ex-received" class="label">{{ t('exchanges.received') }} *</label>
          <input id="ex-received" v-model.number="received" type="number" min="0" step="0.01" class="input" :placeholder="balance.toFixed(2)" />
          <p v-if="change > 0" class="mt-1 text-sm text-gray-600">{{ t('exchanges.change', { amount: money(change) }) }}</p>
        </div>
        <div v-if="needsRef(method)">
          <label for="ex-ref" class="label">{{ t('exchanges.reference') }} *</label>
          <input id="ex-ref" v-model="reference" type="text" maxlength="120" class="input" />
        </div>
      </div>
      <div v-else-if="balance < 0" class="grid grid-cols-1 gap-4 sm:grid-cols-2">
        <div>
          <label for="ex-refund" class="label">{{ t('exchanges.refundMethod') }}</label>
          <select id="ex-refund" v-model="refundMethod" class="input">
            <option v-for="m in METHODS" :key="m" :value="m">{{ t(`refunds.methods.${m}`) }}</option>
          </select>
          <p class="mt-1 text-xs text-gray-500">{{ refundMethod === 'cash' ? t('exchanges.cashOutHint') : t('exchanges.otherHint') }}</p>
        </div>
        <div v-if="needsRef(refundMethod)">
          <label for="ex-rref" class="label">{{ t('exchanges.reference') }} *</label>
          <input id="ex-rref" v-model="refundReference" type="text" maxlength="120" class="input" />
        </div>
      </div>

      <div v-if="needsSeller" class="max-w-xs">
        <label for="ex-seller" class="label">{{ t('exchanges.sellerLabel') }} *</label>
        <select id="ex-seller" v-model="employeeId" class="input">
          <option value="" disabled>{{ t('exchanges.chooseSeller') }}</option>
          <option v-for="e in sellers" :key="e.id" :value="e.id">{{ `${e.firstName} ${e.lastName || ''}`.trim() }}</option>
        </select>
      </div>

      <div class="flex flex-col items-stretch gap-1 border-t border-gray-100 pt-4 sm:items-end">
        <button type="button" class="btn-primary inline-flex items-center justify-center gap-2" :disabled="saving" @click="ask">
          <ArrowsRightLeftIcon class="h-5 w-5" /> {{ t('exchanges.submit') }}
        </button>
        <p v-if="tried && invalid" class="text-sm text-danger-600" role="alert">{{ invalid }}</p>
      </div>
    </section>

    <ConfirmModal
      :show="confirmOpen"
      type="warning"
      :title="t('exchanges.confirm.title')"
      :message="confirmText"
      :confirm-text="t('exchanges.submit')"
      :cancel-text="t('common.cancel')"
      :loading="saving"
      @confirm="submit"
      @cancel="confirmOpen = false"
    />
    <Toast :show="toast.show" :message="toast.message" :type="toast.type" @close="toast.show = false" />
  </div>
</template>
