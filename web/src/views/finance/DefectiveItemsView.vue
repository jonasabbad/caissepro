<script setup>
import { computed, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/vue-query';
import { ArrowsRightLeftIcon, ArrowUturnLeftIcon, ExclamationTriangleIcon, MagnifyingGlassIcon, TruckIcon } from '@heroicons/vue/24/outline';
import { defectiveApi } from '@/api/defective';
import { storesApi } from '@/api/misc';
import { apiErrorMessage } from '@/api/http';
import { formatCurrency, formatDate } from '@/utils/format';
import { PNL_PRESETS, presetRange } from '@/utils/pnlPeriod';
import Toast from '@/components/ui/Toast.vue';

/**
 * Defective / damaged items: every item a customer brought back marked damaged, from a plain return or a product
 * exchange, and what became of it — kept aside (quarantined device), back on sale, written off (a loss) or sent back to
 * the supplier. Values are at cost. Managers decide (server lib/defective.ts).
 */
const { t } = useI18n();
const qc = useQueryClient();
const money = (v) => formatCurrency(v);

const STATUSES = ['quarantined', 'released', 'written_off', 'returned_to_supplier'];
const statusBadge = {
  quarantined: 'bg-amber-50 text-amber-700',
  released: 'bg-success-50 text-success-700',
  written_off: 'bg-danger-50 text-danger-700',
  returned_to_supplier: 'bg-blue-50 text-blue-700',
};

// ── Filters ──
const preset = ref('all');
const custom = ref(presetRange('thisMonth'));
const range = computed(() => (preset.value === 'all' ? { from: null, to: null } : preset.value === 'custom' ? custom.value : presetRange(preset.value)));
const status = ref('');
const kind = ref('');
const source = ref('');
const storeId = ref('');
const search = ref('');
const debounced = ref('');
let timer;
watch(search, (v) => {
  clearTimeout(timer);
  timer = setTimeout(() => (debounced.value = v.trim()), 300);
});
const page = ref(1);
watch([range, status, kind, source, storeId, debounced], () => (page.value = 1));

const { data: stores } = useQuery({ queryKey: ['stores'], queryFn: () => storesApi.getAll(), staleTime: 300_000 });
const params = computed(() => ({
  dateFrom: range.value.from || undefined,
  dateTo: range.value.to || undefined,
  status: status.value || undefined,
  kind: kind.value || undefined,
  source: source.value || undefined,
  storeId: storeId.value || undefined,
  query: debounced.value || undefined,
  page: page.value,
  limit: 25,
}));
const { data, isLoading, isFetching, error } = useQuery({
  queryKey: ['defective-items', params],
  queryFn: () => defectiveApi.list(params.value),
  placeholderData: keepPreviousData,
});
const totals = computed(() => data.value?.totals);

// ── Decisions ──
/** What a manager can do with an item, by its kind and current status (the server checks the same rules). */
const actionsOf = (r) =>
  r.kind === 'device'
    ? r.status === 'quarantined'
      ? ['released', 'written_off']
      : []
    : r.status === 'written_off'
      ? ['returned_to_supplier']
      : r.status === 'returned_to_supplier'
        ? ['written_off']
        : [];
const dialog = ref(null); // { row, status }
const note = ref('');
const toast = ref({ show: false, message: '', type: 'success' });
const decide = useMutation({
  mutationFn: () => defectiveApi.setDisposition(dialog.value.row.id, { status: dialog.value.status, note: note.value || null }),
  onSuccess: () => {
    toast.value = { show: true, message: t('defective.saved'), type: 'success' };
    dialog.value = null;
    for (const k of ['defective-items', 'sold-units', 'profit-loss', 'profit-loss-entries']) qc.invalidateQueries({ queryKey: [k] });
  },
  onError: (e) => (toast.value = { show: true, message: apiErrorMessage(e), type: 'error' }),
});
function ask(row, next) {
  dialog.value = { row, status: next };
  note.value = '';
}
</script>

<template>
  <div class="space-y-6">
    <div class="flex flex-col gap-4 lg:flex-row lg:items-end lg:justify-between">
      <div>
        <h1 class="flex items-center gap-2 text-2xl font-bold text-gray-900"><ExclamationTriangleIcon class="h-6 w-6 text-amber-600" /> {{ t('defective.title') }}</h1>
        <p class="text-sm text-gray-500">{{ t('defective.subtitle') }}</p>
      </div>
      <div class="flex flex-wrap gap-2">
        <RouterLink to="/app/refunds" class="btn-secondary inline-flex items-center gap-2"><ArrowUturnLeftIcon class="h-5 w-5" /> {{ t('nav.refunds') }}</RouterLink>
        <RouterLink to="/app/refunds/supplier/new" class="btn-secondary inline-flex items-center gap-2"><TruckIcon class="h-5 w-5" /> {{ t('refunds.newSupplier') }}</RouterLink>
      </div>
    </div>

    <div class="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
      <div class="flex flex-wrap gap-1 rounded-xl bg-gray-100 p-1" role="group" :aria-label="t('reports.period')">
        <button
          v-for="p in ['all', ...PNL_PRESETS, 'custom']"
          :key="p"
          type="button"
          :class="['rounded-lg px-3 py-1.5 text-sm font-medium transition-colors', preset === p ? 'bg-white text-gray-900 shadow-sm' : 'text-gray-600 hover:text-gray-900']"
          :aria-pressed="preset === p"
          @click="preset = p"
        >
          {{ p === 'all' ? t('defective.allTime') : t(`profitLoss.periods.${p}`) }}
        </button>
      </div>
      <div v-if="preset === 'custom'" class="flex flex-wrap items-center gap-2 text-sm">
        <label class="text-gray-500" for="df-from">{{ t('profitLoss.from') }}</label>
        <input id="df-from" v-model="custom.from" type="date" class="input w-auto py-1.5" :max="custom.to || undefined" />
        <label class="text-gray-500" for="df-to">{{ t('profitLoss.to') }}</label>
        <input id="df-to" v-model="custom.to" type="date" class="input w-auto py-1.5" :min="custom.from || undefined" />
      </div>
    </div>

    <div v-if="error" class="card border-danger-200 bg-danger-50 p-4 text-sm text-danger-700" role="alert">{{ apiErrorMessage(error) }}</div>

    <!-- Totals: by disposition, at cost. A card filters the list. -->
    <div v-if="totals" class="grid grid-cols-2 gap-3 lg:grid-cols-5">
      <button
        type="button"
        :class="['card p-4 text-start transition-shadow hover:shadow-md', !status && 'ring-2 ring-primary-500']"
        :aria-pressed="!status"
        @click="status = ''"
      >
        <p class="text-sm text-gray-500">{{ t('defective.total') }}</p>
        <p class="text-xl font-bold tabular-nums text-gray-900">{{ money(totals.value) }}</p>
        <p class="text-xs text-gray-500">{{ t('defective.itemsCount', { n: totals.quantity }) }}</p>
      </button>
      <button
        v-for="s in STATUSES"
        :key="s"
        type="button"
        :class="['card p-4 text-start transition-shadow hover:shadow-md', status === s && 'ring-2 ring-primary-500']"
        :aria-pressed="status === s"
        @click="status = status === s ? '' : s"
      >
        <span :class="['rounded-full px-2 py-0.5 text-xs font-medium', statusBadge[s]]">{{ t(`defective.status.${s}`) }}</span>
        <p class="mt-2 text-xl font-bold tabular-nums text-gray-900">{{ money(totals.byStatus[s].value) }}</p>
        <p class="text-xs text-gray-500">{{ t('defective.itemsCount', { n: totals.byStatus[s].quantity }) }}</p>
      </button>
    </div>

    <section class="card overflow-hidden" :aria-label="t('defective.listTitle')">
      <div class="flex flex-col gap-3 border-b border-gray-100 px-5 py-4 xl:flex-row xl:items-center xl:justify-between">
        <h2 class="font-semibold text-gray-900">{{ t('defective.listTitle') }}</h2>
        <div class="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:flex">
          <div class="relative">
            <MagnifyingGlassIcon class="pointer-events-none absolute start-3 top-1/2 h-4 w-4 -translate-y-1/2 text-gray-400" />
            <input v-model="search" type="search" class="input ps-9 lg:w-56" :placeholder="t('defective.search')" :aria-label="t('defective.search')" />
          </div>
          <select v-model="status" class="input lg:w-44" :aria-label="t('defective.statusLabel')">
            <option value="">{{ t('defective.allStatuses') }}</option>
            <option v-for="s in STATUSES" :key="s" :value="s">{{ t(`defective.status.${s}`) }}</option>
          </select>
          <select v-model="kind" class="input lg:w-40" :aria-label="t('defective.kindLabel')">
            <option value="">{{ t('defective.allKinds') }}</option>
            <option value="products">{{ t('defective.kinds.products') }}</option>
            <option value="devices">{{ t('defective.kinds.devices') }}</option>
          </select>
          <select v-model="source" class="input lg:w-40" :aria-label="t('defective.sourceLabel')">
            <option value="">{{ t('defective.allSources') }}</option>
            <option value="return">{{ t('defective.sources.return') }}</option>
            <option value="exchange">{{ t('defective.sources.exchange') }}</option>
          </select>
          <select v-if="(stores?.length || 0) > 1" v-model="storeId" class="input lg:w-40" :aria-label="t('defective.storeLabel')">
            <option value="">{{ t('defective.allStores') }}</option>
            <option v-for="st in stores" :key="st.id" :value="st.id">{{ st.name }}</option>
          </select>
        </div>
      </div>

      <div v-if="isLoading" class="p-10 text-center text-gray-500"><div class="mx-auto h-8 w-8 animate-spin rounded-full border-b-2 border-gray-900" /></div>
      <div v-else :class="['overflow-x-auto transition-opacity', isFetching && 'opacity-60']">
        <table class="w-full min-w-[980px] text-sm">
          <thead class="bg-gray-50">
            <tr>
              <th class="px-4 py-3 text-start font-medium text-gray-500">{{ t('defective.cols.date') }}</th>
              <th class="px-4 py-3 text-start font-medium text-gray-500">{{ t('defective.cols.item') }}</th>
              <th class="px-4 py-3 text-start font-medium text-gray-500">{{ t('defective.cols.source') }}</th>
              <th class="px-4 py-3 text-start font-medium text-gray-500">{{ t('defective.cols.customer') }}</th>
              <th class="px-4 py-3 text-end font-medium text-gray-500">{{ t('defective.cols.qty') }}</th>
              <th class="px-4 py-3 text-end font-medium text-gray-500">{{ t('defective.cols.value') }}</th>
              <th class="px-4 py-3 text-start font-medium text-gray-500">{{ t('defective.cols.status') }}</th>
              <th class="px-4 py-3 text-end font-medium text-gray-500"><span class="sr-only">{{ t('defective.cols.actions') }}</span></th>
            </tr>
          </thead>
          <tbody class="divide-y divide-gray-100">
            <tr v-for="r in data?.rows || []" :key="r.id" class="align-top">
              <td class="whitespace-nowrap px-4 py-3 text-gray-600">
                {{ formatDate(r.date) }}
                <p v-if="r.store" class="text-xs text-gray-400">{{ r.store }}</p>
              </td>
              <td class="max-w-xs px-4 py-3">
                <RouterLink v-if="r.soldUnitId" :to="`/app/sold-units/${r.soldUnitId}/edit`" class="font-medium text-gray-900 hover:underline">{{ r.productName }}</RouterLink>
                <p v-else class="font-medium text-gray-900">{{ r.productName }}</p>
                <p v-if="r.imei || r.sku" class="font-mono text-xs text-gray-500">{{ r.imei || r.sku }}</p>
                <p v-if="r.reason" class="truncate text-xs text-gray-500" :title="r.reason">{{ r.reason }}</p>
              </td>
              <td class="whitespace-nowrap px-4 py-3">
                <span :class="['inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs font-medium', r.source === 'exchange' ? 'bg-indigo-50 text-indigo-700' : 'bg-amber-50 text-amber-700']">
                  <ArrowsRightLeftIcon v-if="r.source === 'exchange'" class="h-3.5 w-3.5" />{{ t(`defective.sources.${r.source}`) }}
                </span>
                <p class="mt-1 font-mono text-xs">
                  <RouterLink v-if="r.exchange" :to="`/app/exchanges/${r.exchange.id}`" class="text-primary-600 hover:underline">{{ r.exchange.number }}</RouterLink>
                  <RouterLink v-else :to="`/app/transactions/${r.returnTransaction.id}`" class="text-primary-600 hover:underline">{{ r.returnTransaction.number }}</RouterLink>
                </p>
                <p v-if="r.originalSale" class="text-xs text-gray-500">
                  {{ t('defective.fromSale') }} <RouterLink :to="`/app/transactions/${r.originalSale.id}`" class="font-mono text-primary-600 hover:underline">{{ r.originalSale.number }}</RouterLink>
                </p>
              </td>
              <td class="max-w-[10rem] truncate px-4 py-3 text-gray-700">{{ r.customer || '—' }}</td>
              <td class="whitespace-nowrap px-4 py-3 text-end tabular-nums">{{ r.quantity }}</td>
              <td class="whitespace-nowrap px-4 py-3 text-end tabular-nums">
                {{ money(r.value) }}
                <p class="text-xs text-gray-500">{{ t('defective.refundValue', { amount: money(r.refundValue) }) }}</p>
              </td>
              <td class="px-4 py-3">
                <span :class="['whitespace-nowrap rounded-full px-2 py-0.5 text-xs font-medium', statusBadge[r.status]]">{{ t(`defective.status.${r.status}`) }}</span>
                <p class="mt-1 text-xs text-gray-400">{{ formatDate(r.statusAt) }}</p>
                <p v-if="r.note" class="max-w-[12rem] truncate text-xs text-gray-500" :title="r.note">{{ r.note }}</p>
              </td>
              <td class="whitespace-nowrap px-4 py-3 text-end">
                <div class="flex flex-col items-end gap-1">
                  <button v-for="a in actionsOf(r)" :key="a" type="button" class="btn-secondary btn-sm" @click="ask(r, a)">{{ t(`defective.actions.${a}`) }}</button>
                  <RouterLink v-if="r.kind === 'device' && r.status === 'quarantined'" to="/app/refunds/supplier/new" class="text-xs text-primary-600 hover:underline">
                    {{ t('defective.actions.toSupplier') }}
                  </RouterLink>
                </div>
              </td>
            </tr>
            <tr v-if="data && !data.rows.length">
              <td colspan="8" class="px-4 py-10 text-center text-gray-400">{{ t('defective.none') }}</td>
            </tr>
          </tbody>
        </table>
      </div>
      <div v-if="data && data.meta.totalPages > 1" class="flex items-center justify-between border-t border-gray-100 px-5 py-3 text-sm">
        <span class="text-gray-500">{{ t('profitLoss.entries.pageOf', { page: data.meta.page, total: data.meta.totalPages }) }}</span>
        <div class="flex gap-2">
          <button type="button" class="btn-secondary btn-sm" :disabled="page <= 1" @click="page--">{{ t('common.previous') }}</button>
          <button type="button" class="btn-secondary btn-sm" :disabled="page >= data.meta.totalPages" @click="page++">{{ t('common.next') }}</button>
        </div>
      </div>
    </section>

    <p class="text-xs text-gray-500">{{ t('defective.howItCounts') }}</p>

    <Teleport to="body">
      <div v-if="dialog" class="modal-overlay" @click.self="dialog = null">
        <form class="modal-content max-w-md p-6" @submit.prevent="decide.mutate()">
          <h3 class="text-lg font-semibold text-gray-900">{{ t(`defective.actions.${dialog.status}`) }}</h3>
          <p class="mt-1 text-sm text-gray-600">{{ dialog.row.productName }}<span v-if="dialog.row.imei" class="font-mono"> · {{ dialog.row.imei }}</span></p>
          <p class="mt-3 rounded-lg bg-gray-50 p-3 text-sm text-gray-700">{{ t(`defective.confirm.${dialog.status}`, { amount: money(dialog.row.value) }) }}</p>
          <label for="df-note" class="mt-4 block text-sm font-medium text-gray-700">{{ t('defective.note') }}</label>
          <textarea id="df-note" v-model="note" rows="2" maxlength="500" class="input mt-1" :placeholder="t('defective.notePlaceholder')" />
          <div class="mt-5 flex justify-end gap-2">
            <button type="button" class="btn-secondary" :disabled="decide.isPending.value" @click="dialog = null">{{ t('common.cancel') }}</button>
            <button type="submit" class="btn-primary" :disabled="decide.isPending.value">{{ t('common.confirm') }}</button>
          </div>
        </form>
      </div>
    </Teleport>
    <Toast :show="toast.show" :message="toast.message" :type="toast.type" @close="toast.show = false" />
  </div>
</template>
