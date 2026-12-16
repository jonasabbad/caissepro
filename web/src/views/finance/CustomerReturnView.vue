<script setup>
import { computed, onMounted, ref, watch } from 'vue';
import { focusForScan } from '@/utils/scanFocus';
import { useI18n } from 'vue-i18n';
import { useRoute, useRouter } from 'vue-router';
import { useQuery, useQueryClient } from '@tanstack/vue-query';
import { ArrowLeftIcon, ArrowUturnLeftIcon, MagnifyingGlassIcon } from '@heroicons/vue/24/outline';
import { refundsApi } from '@/api/refunds';
import { apiErrorMessage } from '@/api/http';
import { formatCurrency, formatDateTime, round2 } from '@/utils/format';
import { splitReturn } from '@/utils/returnSplit';
import ConfirmModal from '@/components/ui/ConfirmModal.vue';
import Toast from '@/components/ui/Toast.vue';

/**
 * Customer return: find the original sale (receipt number, product, barcode or IMEI), pick what comes back, how much
 * is refunded and how. The server caps every refund at what was paid and never lets a line be returned twice; on a sale
 * not fully paid, what is still owed goes down first and only the rest is given back.
 */
const { t } = useI18n();
const route = useRoute();
const router = useRouter();
const qc = useQueryClient();
const money = (v) => formatCurrency(v);
const METHODS = ['cash', 'card', 'bank_transfer', 'check', 'mobile_money'];

const search = ref(String(route.query.q || ''));
const debounced = ref(search.value.trim());
let timer;
watch(search, (v) => {
  clearTimeout(timer);
  timer = setTimeout(() => (debounced.value = v.trim()), 300);
});
const { data: sales, isFetching } = useQuery({
  queryKey: ['refund-sales', debounced],
  queryFn: () => refundsApi.searchSales(debounced.value),
});

const sale = ref(null);
const lines = ref([]);
function pick(s) {
  sale.value = s;
  lines.value = s.lines.map((l) => ({
    ...l,
    selected: s.lines.length === 1 && l.returnable > 0,
    qty: Math.min(1, l.returnable) || 0,
    refund: round2(l.unitPaid * Math.min(1, l.returnable)),
    condition: 'resellable',
  }));
}
// Typing a receipt number or scanning an IMEI that matches one sale opens it directly.
watch(sales, (list) => {
  if (!sale.value && list?.length === 1 && debounced.value) pick(list[0]);
});
const maxRefund = (l) => round2(l.unitPaid * (l.qty || 0));
function setQty(l, q) {
  l.qty = Math.max(1, Math.min(l.returnable, Math.floor(Number(q) || 1)));
  l.refund = maxRefund(l);
}

const reason = ref('');
const method = ref('cash');
const reference = ref('');
const needsReference = computed(() => method.value !== 'cash' && method.value !== 'card');
const chosen = computed(() => lines.value.filter((l) => l.selected && l.returnable > 0 && l.qty > 0));
const total = computed(() => round2(chosen.value.reduce((s, l) => s + Math.min(Number(l.refund) || 0, maxRefund(l)), 0)));
const split = computed(() => splitReturn([{ saleId: sale.value?.id, owed: sale.value?.amountRemaining, refund: total.value }]));
const invalid = computed(() => {
  if (!chosen.value.length) return t('refunds.customerForm.errors.noItem');
  if (chosen.value.some((l) => Number(l.refund) < 0 || Number(l.refund) > maxRefund(l) + 0.001)) return t('refunds.customerForm.errors.refundTooHigh');
  if (!reason.value.trim()) return t('refunds.customerForm.errors.reason');
  if (needsReference.value && !reference.value.trim()) return t('refunds.customerForm.errors.reference');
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
async function submit() {
  saving.value = true;
  try {
    const tx = await refundsApi.customerReturn({
      customerId: sale.value.customerId,
      reason: reason.value.trim(),
      refundMethod: method.value,
      refundReference: reference.value.trim() || null,
      items: chosen.value.map((l) => ({
        transactionItemId: l.soldUnitId ? null : l.transactionItemId,
        soldUnitId: l.soldUnitId,
        originalTransactionId: sale.value.id,
        productName: l.productName,
        quantity: l.qty,
        refundAmount: Number(l.refund) || 0,
        condition: l.condition,
      })),
    });
    confirmOpen.value = false;
    for (const k of ['refunds-summary', 'refunds-history', 'refund-sales', 'transactions', 'profit-loss']) qc.invalidateQueries({ queryKey: [k] });
    router.push(`/app/transactions/${tx.id}`);
  } catch (e) {
    confirmOpen.value = false;
    toast.value = { show: true, message: apiErrorMessage(e), type: 'error' };
  } finally {
    saving.value = false;
  }
}
const searchInput = ref(null);
onMounted(() => focusForScan(searchInput.value));
</script>

<template>
  <div class="mx-auto max-w-5xl space-y-6">
    <div class="flex items-center gap-3">
      <RouterLink to="/app/refunds" class="btn-secondary btn-sm inline-flex items-center gap-1" :aria-label="t('common.back')"><ArrowLeftIcon class="h-4 w-4" /></RouterLink>
      <div>
        <h1 class="text-2xl font-bold text-gray-900">{{ t('refunds.customerForm.title') }}</h1>
        <p class="text-sm text-gray-500">{{ t('refunds.customerForm.subtitle') }}</p>
      </div>
    </div>

    <!-- 1. The original sale -->
    <section class="card p-5">
      <h2 class="mb-3 font-semibold text-gray-900">{{ t('refunds.customerForm.step1') }}</h2>
      <div class="relative">
        <MagnifyingGlassIcon class="pointer-events-none absolute start-3 top-1/2 h-5 w-5 -translate-y-1/2 text-gray-400" />
        <input
          ref="searchInput"
          v-model="search"
          type="search"
          class="input ps-10"
          :placeholder="t('refunds.customerForm.searchPlaceholder')"
          :aria-label="t('refunds.customerForm.searchPlaceholder')"
          @input="sale = null"
        />
      </div>
      <ul v-if="!sale" :class="['mt-3 divide-y divide-gray-100 rounded-lg border border-gray-100', isFetching && 'opacity-60']">
        <li v-for="s in sales || []" :key="s.id">
          <button type="button" class="flex w-full flex-col gap-1 px-4 py-3 text-start hover:bg-gray-50 sm:flex-row sm:items-center sm:justify-between" @click="pick(s)">
            <span>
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
        <li v-if="sales && !sales.length" class="px-4 py-8 text-center text-sm text-gray-400">{{ t('refunds.customerForm.noSale') }}</li>
      </ul>
      <div v-else class="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-lg bg-gray-50 px-4 py-3 text-sm">
        <span>
          <RouterLink :to="`/app/transactions/${sale.id}`" class="font-mono font-medium text-primary-600 hover:underline">{{ sale.transactionNumber }}</RouterLink>
          <span class="ms-2 text-gray-500">{{ formatDateTime(sale.createdAt) }}</span>
          <span v-if="sale.customerName" class="ms-2 text-gray-700">· {{ sale.customerName }}</span>
        </span>
        <button type="button" class="text-sm font-medium text-primary-600 hover:underline" @click="sale = null">{{ t('refunds.customerForm.otherSale') }}</button>
      </div>
    </section>

    <!-- 2. What comes back -->
    <section v-if="sale" class="card overflow-hidden">
      <h2 class="border-b border-gray-100 px-5 py-3 font-semibold text-gray-900">{{ t('refunds.customerForm.step2') }}</h2>
      <div class="overflow-x-auto">
        <table class="w-full min-w-[760px] text-sm">
          <thead class="bg-gray-50">
            <tr>
              <th class="w-10 px-4 py-3" />
              <th class="px-4 py-3 text-start font-medium text-gray-500">{{ t('refunds.customerForm.product') }}</th>
              <th class="px-4 py-3 text-end font-medium text-gray-500">{{ t('refunds.customerForm.sold') }}</th>
              <th class="px-4 py-3 text-end font-medium text-gray-500">{{ t('refunds.customerForm.qty') }}</th>
              <th class="px-4 py-3 text-end font-medium text-gray-500">{{ t('refunds.customerForm.refund') }}</th>
              <th class="px-4 py-3 text-start font-medium text-gray-500">{{ t('refunds.customerForm.condition') }}</th>
            </tr>
          </thead>
          <tbody class="divide-y divide-gray-100">
            <tr v-for="l in lines" :key="l.transactionItemId" :class="l.returnable ? '' : 'bg-gray-50/60 text-gray-400'">
              <td class="px-4 py-2.5"><input v-model="l.selected" type="checkbox" class="h-4 w-4 rounded border-gray-300" :disabled="!l.returnable" :aria-label="l.productName" /></td>
              <td class="px-4 py-2.5">
                <p :class="l.returnable ? 'text-gray-900' : ''">{{ l.productName }}</p>
                <p v-if="l.imei" class="font-mono text-xs text-gray-500">{{ l.imei }}</p>
                <p v-if="!l.returnable" class="text-xs">{{ t('refunds.customerForm.alreadyReturned') }}</p>
                <p v-else-if="l.returnedQuantity" class="text-xs text-amber-700">{{ t('refunds.customerForm.partlyReturned', { n: l.returnedQuantity }) }}</p>
              </td>
              <td class="whitespace-nowrap px-4 py-2.5 text-end tabular-nums">
                {{ l.quantity }} × {{ money(l.unitPaid) }}
                <p class="text-xs text-gray-500">{{ t('refunds.customerForm.returnable', { n: l.returnable }) }}</p>
              </td>
              <td class="px-4 py-2.5 text-end">
                <input
                  v-if="!l.soldUnitId && l.returnable > 1"
                  :value="l.qty"
                  type="number"
                  min="1"
                  :max="l.returnable"
                  class="input w-20 py-1 text-end"
                  :disabled="!l.selected"
                  :aria-label="t('refunds.customerForm.qty')"
                  @change="setQty(l, $event.target.value)"
                />
                <span v-else class="tabular-nums">{{ l.returnable ? 1 : 0 }}</span>
              </td>
              <td class="px-4 py-2.5 text-end">
                <input v-model.number="l.refund" type="number" min="0" :max="maxRefund(l)" step="0.01" class="input w-28 py-1 text-end" :disabled="!l.selected" :aria-label="t('refunds.customerForm.refund')" />
                <p v-if="l.selected" class="text-xs text-gray-500">{{ t('refunds.customerForm.max', { amount: money(maxRefund(l)) }) }}</p>
              </td>
              <td class="px-4 py-2.5">
                <select v-model="l.condition" class="input py-1" :disabled="!l.selected" :aria-label="t('refunds.customerForm.condition')">
                  <option value="resellable">{{ t('refunds.conditions.resellable') }}</option>
                  <option value="damaged">{{ t('refunds.conditions.damaged') }}</option>
                </select>
                <p v-if="l.selected && l.condition === 'damaged'" class="mt-1 max-w-[14rem] text-xs text-gray-500">{{ l.soldUnitId ? t('refunds.conditions.damagedDevice') : t('refunds.conditions.damagedProduct') }}</p>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </section>

    <!-- 3. Refund -->
    <section v-if="sale" class="card space-y-4 p-5">
      <h2 class="font-semibold text-gray-900">{{ t('refunds.customerForm.step3') }}</h2>
      <div>
        <label for="cr-reason" class="label">{{ t('refunds.customerForm.reason') }} *</label>
        <input id="cr-reason" v-model="reason" type="text" maxlength="500" class="input" :placeholder="t('refunds.customerForm.reasonPlaceholder')" />
      </div>
      <div class="grid grid-cols-1 gap-4 sm:grid-cols-2">
        <div>
          <label for="cr-method" class="label">{{ t('refunds.customerForm.method') }}</label>
          <select id="cr-method" v-model="method" class="input">
            <option v-for="m in METHODS" :key="m" :value="m">{{ t(`refunds.methods.${m}`) }}</option>
          </select>
          <p class="mt-1 text-xs text-gray-500">{{ method === 'cash' ? t('refunds.customerForm.cashHint') : t('refunds.customerForm.otherHint') }}</p>
        </div>
        <div v-if="needsReference">
          <label for="cr-ref" class="label">{{ t('refunds.customerForm.reference') }} *</label>
          <input id="cr-ref" v-model="reference" type="text" maxlength="120" class="input" />
        </div>
      </div>
      <div class="flex flex-col gap-3 border-t border-gray-100 pt-4 sm:flex-row sm:items-center sm:justify-between">
        <p class="text-lg">
          {{ t('refunds.customerForm.total') }} <span class="font-bold tabular-nums">{{ money(split.moneyBack) }}</span>
          <span v-if="split.debtReduced > 0" class="block text-sm text-gray-600">{{ t('returnMode.debtReduced') }}: {{ money(split.debtReduced) }}</span>
        </p>
        <div class="flex flex-col items-stretch gap-1 sm:items-end">
          <button type="button" class="btn-primary inline-flex items-center justify-center gap-2" :disabled="saving" @click="ask">
            <ArrowUturnLeftIcon class="h-5 w-5" /> {{ t('refunds.customerForm.submit') }}
          </button>
          <p v-if="tried && invalid" class="text-sm text-danger-600" role="alert">{{ invalid }}</p>
        </div>
      </div>
    </section>

    <ConfirmModal
      :show="confirmOpen"
      type="warning"
      :title="t('refunds.customerForm.confirmTitle')"
      :message="(split.debtReduced > 0 ? `${t('returnMode.debtReduced')}: ${money(split.debtReduced)}. ` : '') + t('refunds.customerForm.confirmText', { total: money(split.moneyBack), method: t(`refunds.methods.${method}`), n: chosen.length })"
      :confirm-text="t('refunds.customerForm.submit')"
      :cancel-text="t('common.cancel')"
      :loading="saving"
      @confirm="submit"
      @cancel="confirmOpen = false"
    />
    <Toast :show="toast.show" :message="toast.message" :type="toast.type" @close="toast.show = false" />
  </div>
</template>
