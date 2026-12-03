<script setup>
import { computed, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { useRoute, useRouter } from 'vue-router';
import { useQuery, useQueryClient } from '@tanstack/vue-query';
import { ArrowLeftIcon, MagnifyingGlassIcon, TruckIcon } from '@heroicons/vue/24/outline';
import { refundsApi } from '@/api/refunds';
import { apiErrorMessage } from '@/api/http';
import { formatCurrency, formatDate, round2 } from '@/utils/format';
import ConfirmModal from '@/components/ui/ConfirmModal.vue';
import Toast from '@/components/ui/Toast.vue';

/**
 * Supplier return: pick the purchase order or invoice, what goes back (products by quantity, devices one by one by
 * IMEI), and why. Valued at the original purchase cost. Stock leaves on save; the supplier settles it afterwards.
 */
const { t } = useI18n();
const route = useRoute();
const router = useRouter();
const qc = useQueryClient();
const money = (v) => formatCurrency(v);

const picked = ref(route.query.orderId ? { type: 'order', id: String(route.query.orderId) } : route.query.invoiceId ? { type: 'invoice', id: String(route.query.invoiceId) } : null);

const search = ref('');
const debounced = ref('');
let timer;
watch(search, (v) => {
  clearTimeout(timer);
  timer = setTimeout(() => (debounced.value = v.trim()), 300);
});
const { data: sources, isFetching: sourcesLoading } = useQuery({
  queryKey: ['supplier-return-sources', debounced],
  queryFn: () => refundsApi.supplierSources(debounced.value),
  enabled: computed(() => !picked.value),
});

const lines = ref([]);
const {
  data: source,
  isLoading: sourceLoading,
  error: sourceError,
} = useQuery({
  queryKey: ['supplier-return-source', picked],
  queryFn: () => refundsApi.supplierSource(picked.value.type === 'order' ? { orderId: picked.value.id } : { invoiceId: picked.value.id }),
  enabled: computed(() => !!picked.value),
});
watch(
  source,
  (s) => {
    lines.value = (s?.lines || []).map((l) => ({ ...l, qty: 0, unitIds: [] }));
  },
  { immediate: true },
);
const lineValue = (l) => (l.kind === 'device' ? round2(l.units.filter((u) => l.unitIds.includes(u.id)).reduce((s, u) => s + u.purchasePrice, 0)) : round2(l.unitCost * (l.qty || 0)));
const total = computed(() => round2(lines.value.reduce((s, l) => s + lineValue(l), 0)));
const count = computed(() => lines.value.reduce((s, l) => s + (l.kind === 'device' ? l.unitIds.length : l.qty || 0), 0));
const clampQty = (l) => (l.qty = Math.max(0, Math.min(l.returnable, Math.floor(Number(l.qty) || 0))));

const reason = ref('');
const notes = ref('');
const invalid = computed(() => (!count.value ? t('refunds.supplierForm.errors.noItem') : !reason.value.trim() ? t('refunds.supplierForm.errors.reason') : ''));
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
    const r = await refundsApi.createSupplierReturn({
      supplierOrderId: source.value.order?.id ?? null,
      supplierInvoiceId: source.value.invoice?.id ?? null,
      reason: reason.value.trim(),
      notes: notes.value.trim() || null,
      items: lines.value.filter((l) => (l.kind === 'device' ? l.unitIds.length : l.qty > 0)).map((l) => ({ key: l.key, quantity: l.kind === 'device' ? 0 : l.qty, soldUnitIds: l.unitIds })),
    });
    for (const k of ['refunds-summary', 'refunds-history', 'supplier-return-source', 'supplier-order', 'products', 'sold-units']) qc.invalidateQueries({ queryKey: [k] });
    router.push(`/app/refunds/supplier/${r.id}`);
  } catch (e) {
    confirmOpen.value = false;
    toast.value = { show: true, message: apiErrorMessage(e), type: 'error' };
  } finally {
    saving.value = false;
  }
}
</script>

<template>
  <div class="mx-auto max-w-5xl space-y-6">
    <div class="flex items-center gap-3">
      <RouterLink to="/app/refunds" class="btn-secondary btn-sm inline-flex items-center gap-1" :aria-label="t('common.back')"><ArrowLeftIcon class="h-4 w-4" /></RouterLink>
      <div>
        <h1 class="text-2xl font-bold text-gray-900">{{ t('refunds.supplierForm.title') }}</h1>
        <p class="text-sm text-gray-500">{{ t('refunds.supplierForm.subtitle') }}</p>
      </div>
    </div>

    <!-- 1. The purchase -->
    <section class="card p-5">
      <h2 class="mb-3 font-semibold text-gray-900">{{ t('refunds.supplierForm.step1') }}</h2>
      <template v-if="!picked">
        <div class="relative">
          <MagnifyingGlassIcon class="pointer-events-none absolute start-3 top-1/2 h-5 w-5 -translate-y-1/2 text-gray-400" />
          <input v-model="search" type="search" class="input ps-10" :placeholder="t('refunds.supplierForm.searchPlaceholder')" :aria-label="t('refunds.supplierForm.searchPlaceholder')" />
        </div>
        <ul :class="['mt-3 divide-y divide-gray-100 rounded-lg border border-gray-100', sourcesLoading && 'opacity-60']">
          <li v-for="s in sources || []" :key="`${s.type}-${s.id}`">
            <button type="button" class="flex w-full items-center justify-between gap-3 px-4 py-3 text-start hover:bg-gray-50" @click="picked = { type: s.type, id: s.id }">
              <span class="min-w-0">
                <span class="font-mono text-sm font-medium text-gray-900">{{ s.number }}</span>
                <span class="ms-2 rounded-full bg-gray-100 px-2 py-0.5 text-xs text-gray-600">{{ t(`refunds.sourceTypes.${s.type}`) }}</span>
                <span class="block truncate text-sm text-gray-600">{{ s.supplierName }} · {{ formatDate(s.date) }}</span>
              </span>
              <span class="shrink-0 font-semibold tabular-nums">{{ money(s.total) }}</span>
            </button>
          </li>
          <li v-if="sources && !sources.length" class="px-4 py-8 text-center text-sm text-gray-400">{{ t('refunds.supplierForm.noSource') }}</li>
        </ul>
      </template>
      <div v-else-if="source" class="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-gray-50 px-4 py-3 text-sm">
        <span>
          <span class="font-medium text-gray-900">{{ source.supplier?.name }}</span>
          <RouterLink v-if="source.order" :to="`/app/supplier-orders/${source.order.id}`" class="ms-2 font-mono text-primary-600 hover:underline">{{ source.order.number }}</RouterLink>
          <RouterLink v-if="source.invoice" :to="`/app/supplier-invoices/${source.invoice.id}`" class="ms-2 font-mono text-primary-600 hover:underline">{{ source.invoice.number }}</RouterLink>
        </span>
        <button type="button" class="text-sm font-medium text-primary-600 hover:underline" @click="picked = null">{{ t('refunds.supplierForm.otherSource') }}</button>
      </div>
      <div v-if="sourceError" class="mt-3 rounded-lg bg-danger-50 p-3 text-sm text-danger-700" role="alert">{{ apiErrorMessage(sourceError) }}</div>
      <div v-if="picked && sourceLoading" class="py-6 text-center"><div class="mx-auto h-6 w-6 animate-spin rounded-full border-b-2 border-gray-900" /></div>
    </section>

    <!-- 2. What goes back -->
    <section v-if="source" class="card overflow-hidden">
      <h2 class="border-b border-gray-100 px-5 py-3 font-semibold text-gray-900">{{ t('refunds.supplierForm.step2') }}</h2>
      <ul class="divide-y divide-gray-100">
        <li v-for="l in lines" :key="l.key" class="px-5 py-4">
          <div class="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
            <div class="min-w-0">
              <p class="font-medium text-gray-900">{{ l.productName }}</p>
              <p class="text-xs text-gray-500">
                {{ t('refunds.supplierForm.lineInfo', { received: l.received, returned: l.returned, cost: money(l.unitCost) }) }}
                <template v-if="l.kind === 'product' && l.stock !== null"> · {{ t('refunds.supplierForm.inStock', { n: l.stock }) }}</template>
              </p>
              <p v-if="l.kind === 'product' && !l.productId" class="text-xs text-danger-600">{{ t('refunds.supplierForm.deleted') }}</p>
            </div>
            <div v-if="l.kind === 'product'" class="flex shrink-0 items-center gap-2">
              <label :for="`q-${l.key}`" class="text-sm text-gray-500">{{ t('refunds.supplierForm.qty') }}</label>
              <input :id="`q-${l.key}`" v-model.number="l.qty" type="number" min="0" :max="l.returnable" class="input w-20 py-1 text-end" :disabled="!l.returnable" @change="clampQty(l)" />
              <span class="text-xs text-gray-500">/ {{ l.returnable }}</span>
              <span class="w-24 text-end font-medium tabular-nums">{{ money(lineValue(l)) }}</span>
            </div>
            <span v-else class="shrink-0 text-end font-medium tabular-nums">{{ money(lineValue(l)) }}</span>
          </div>
          <div v-if="l.kind === 'device'" class="mt-3 grid grid-cols-1 gap-2 sm:grid-cols-2">
            <label
              v-for="u in l.units"
              :key="u.id"
              :class="['flex items-center gap-3 rounded-lg border px-3 py-2 text-sm', u.state === 'available' ? 'cursor-pointer border-gray-200 hover:bg-gray-50' : 'border-gray-100 bg-gray-50 text-gray-400']"
            >
              <input v-model="l.unitIds" type="checkbox" :value="u.id" class="h-4 w-4 rounded border-gray-300" :disabled="u.state !== 'available'" :aria-label="u.imei || u.serialNumber || l.productName" />
              <span class="min-w-0 flex-1">
                <span class="block font-mono">{{ u.imei || u.serialNumber || '—' }}</span>
                <span class="text-xs">{{ [u.storage, u.color].filter(Boolean).join(' · ') }}</span>
              </span>
              <span class="text-end">
                <span class="block tabular-nums">{{ money(u.purchasePrice) }}</span>
                <span v-if="u.state !== 'available'" class="text-xs">{{ t(`refunds.unitStates.${u.state}`) }}</span>
              </span>
            </label>
            <p v-if="!l.units.length" class="text-sm text-gray-400">{{ t('refunds.supplierForm.noDevices') }}</p>
          </div>
        </li>
        <li v-if="!lines.length" class="px-5 py-8 text-center text-sm text-gray-400">{{ t('refunds.supplierForm.nothing') }}</li>
      </ul>
    </section>

    <!-- 3. Why -->
    <section v-if="source" class="card space-y-4 p-5">
      <div>
        <label for="sr-reason" class="label">{{ t('refunds.supplierForm.reason') }} *</label>
        <input id="sr-reason" v-model="reason" type="text" maxlength="500" class="input" :placeholder="t('refunds.supplierForm.reasonPlaceholder')" />
      </div>
      <div>
        <label for="sr-notes" class="label">{{ t('refunds.supplierForm.notes') }}</label>
        <textarea id="sr-notes" v-model="notes" rows="2" maxlength="2000" class="input" />
      </div>
      <p class="rounded-lg bg-blue-50/60 p-3 text-sm text-gray-600">{{ t('refunds.supplierForm.hint') }}</p>
      <div class="flex flex-col gap-3 border-t border-gray-100 pt-4 sm:flex-row sm:items-center sm:justify-between">
        <p class="text-lg">
          {{ t('refunds.supplierForm.total', { n: count }) }} <span class="font-bold tabular-nums">{{ money(total) }}</span>
        </p>
        <div class="flex flex-col items-stretch gap-1 sm:items-end">
          <button type="button" class="btn-primary inline-flex items-center justify-center gap-2" :disabled="saving" @click="ask"><TruckIcon class="h-5 w-5" /> {{ t('refunds.supplierForm.submit') }}</button>
          <p v-if="tried && invalid" class="text-sm text-danger-600" role="alert">{{ invalid }}</p>
        </div>
      </div>
    </section>

    <ConfirmModal
      :show="confirmOpen"
      type="warning"
      :title="t('refunds.supplierForm.confirmTitle')"
      :message="t('refunds.supplierForm.confirmText', { n: count, total: money(total), supplier: source?.supplier?.name || '' })"
      :confirm-text="t('refunds.supplierForm.submit')"
      :cancel-text="t('common.cancel')"
      :loading="saving"
      @confirm="submit"
      @cancel="confirmOpen = false"
    />
    <Toast :show="toast.show" :message="toast.message" :type="toast.type" @close="toast.show = false" />
  </div>
</template>
