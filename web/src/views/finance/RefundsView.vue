<script setup>
import { computed, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { useRouter } from 'vue-router';
import { keepPreviousData, useQuery } from '@tanstack/vue-query';
import { ArrowUturnLeftIcon, ArrowsRightLeftIcon, BanknotesIcon, ExclamationTriangleIcon, ClockIcon, InformationCircleIcon, MagnifyingGlassIcon, TruckIcon, UserIcon } from '@heroicons/vue/24/outline';
import { refundsApi } from '@/api/refunds';
import { apiErrorMessage } from '@/api/http';
import { formatCurrency, formatDate } from '@/utils/format';
import { PNL_PRESETS, presetRange } from '@/utils/pnlPeriod';

/**
 * Refund management: what was refunded to customers, what went back to suppliers and what they still owe us.
 * Customer refunds lower revenue (and give back the cost of what returned to stock); supplier returns only move stock
 * value and the supplier balance (server lib/supplierReturns.ts).
 */
const { t } = useI18n();
const router = useRouter();
const money = (v) => formatCurrency(v);

const preset = ref('thisMonth');
const custom = ref(presetRange('thisMonth'));
const range = computed(() => (preset.value === 'custom' ? custom.value : presetRange(preset.value)));
const validRange = computed(() => !!range.value.from && !!range.value.to && range.value.from <= range.value.to);
const params = computed(() => ({ dateFrom: range.value.from, dateTo: range.value.to }));

const { data: summary, isLoading, error } = useQuery({
  queryKey: ['refunds-summary', params],
  queryFn: () => refundsApi.summary(params.value),
  enabled: validRange,
  placeholderData: keepPreviousData,
});

const cards = computed(() => {
  const s = summary.value;
  if (!s) return [];
  return [
    {
      key: 'customer',
      icon: UserIcon,
      // Repair refunds are money given back to customers too (no goods come back).
      value: s.customer.refunded + (s.repairs?.refunded || 0),
      // Product exchanges are counted apart: their items' value went to the replacement, not back to the customer.
      hint: [
        t('refunds.cards.customerHint', { n: s.customer.count, items: s.customer.items, damaged: s.customer.damagedItems }),
        s.customer.exchanges ? t('refunds.cards.exchangesHint', { n: s.customer.exchanges, credit: money(s.customer.exchangeCredit) }) : '',
        s.repairs?.count ? t('refunds.cards.repairsHint', { n: s.repairs.count, amount: money(s.repairs.refunded) }) : '',
      ]
        .filter(Boolean)
        .join(' · '),
      tone: 'bg-amber-50 text-amber-600',
    },
    { key: 'supplier', icon: TruckIcon, value: s.supplier.value, hint: t('refunds.cards.supplierHint', { n: s.supplier.count }), tone: 'bg-blue-50 text-blue-600' },
    {
      key: 'received',
      icon: BanknotesIcon,
      value: s.supplier.refundsReceived,
      hint: t('refunds.cards.receivedHint', { credit: money(s.supplier.creditNotes), replaced: money(s.supplier.replaced) }),
      tone: 'bg-success-50 text-success-600',
    },
    { key: 'pending', icon: ClockIcon, value: s.pending.amount, hint: t('refunds.cards.pendingHint', { n: s.pending.count }), tone: s.pending.amount > 0 ? 'bg-danger-50 text-danger-600' : 'bg-gray-100 text-gray-500' },
  ];
});
const methodRows = computed(() => {
  const by = { ...(summary.value?.customer.byMethod || {}) };
  for (const [m, v] of Object.entries(summary.value?.repairs?.byMethod || {})) by[m] = Math.round(((by[m] || 0) + v) * 100) / 100;
  return Object.entries(by).filter(([, v]) => v);
});

// ── History ──
const search = ref('');
const debounced = ref('');
let timer;
watch(search, (v) => {
  clearTimeout(timer);
  timer = setTimeout(() => (debounced.value = v.trim()), 300);
});
const kind = ref('');
const status = ref('');
const page = ref(1);
watch([range, debounced, kind, status], () => (page.value = 1));
const STATUSES = ['refunded', 'exchanged', 'pending', 'partial', 'settled', 'open', 'cancelled'];
const { data: history, isFetching: historyLoading } = useQuery({
  queryKey: ['refunds-history', params, debounced, kind, status, page],
  queryFn: () => refundsApi.history({ ...params.value, query: debounced.value || undefined, kind: kind.value || undefined, status: status.value || undefined, page: page.value, limit: 25 }),
  enabled: validRange,
  placeholderData: keepPreviousData,
});
const statusBadge = {
  refunded: 'bg-success-50 text-success-700',
  exchanged: 'bg-purple-50 text-purple-700',
  settled: 'bg-success-50 text-success-700',
  partial: 'bg-amber-50 text-amber-700',
  pending: 'bg-danger-50 text-danger-700',
  cancelled: 'bg-gray-100 text-gray-500',
};
const typeBadge = { return: 'bg-amber-50 text-amber-700', exchange: 'bg-purple-50 text-purple-700', supplier_return: 'bg-blue-50 text-blue-700', repair: 'bg-rose-50 text-rose-700' };
const open = (r) =>
  router.push(r.type === 'repair' ? `/app/repairs/${r.source.id}` : r.exchange ? `/app/exchanges/${r.exchange.id}` : r.kind === 'customer' ? `/app/transactions/${r.id}` : `/app/refunds/supplier/${r.id}`);
const sourceLink = (s) =>
  s.type === 'sale' ? `/app/transactions/${s.id}` : s.type === 'repair' ? `/app/repairs/${s.id}` : s.type === 'order' ? `/app/supplier-orders/${s.id}` : `/app/supplier-invoices/${s.id}`;
</script>

<template>
  <div class="space-y-6">
    <div class="flex flex-col gap-4 lg:flex-row lg:items-end lg:justify-between">
      <div>
        <h1 class="text-2xl font-bold text-gray-900">{{ t('refunds.title') }}</h1>
        <p class="text-sm text-gray-500">{{ t('refunds.subtitle') }}</p>
      </div>
      <div class="flex flex-wrap gap-2">
        <RouterLink to="/app/refunds/customer/new" class="btn-primary inline-flex items-center gap-2"><ArrowUturnLeftIcon class="h-5 w-5" /> {{ t('refunds.newCustomer') }}</RouterLink>
        <RouterLink to="/app/refunds/supplier/new" class="btn-secondary inline-flex items-center gap-2"><TruckIcon class="h-5 w-5" /> {{ t('refunds.newSupplier') }}</RouterLink>
        <RouterLink to="/app/defective-items" class="btn-secondary inline-flex items-center gap-2"><ExclamationTriangleIcon class="h-5 w-5" /> {{ t('defective.title') }}</RouterLink>
      </div>
    </div>

    <div class="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
      <div class="flex flex-wrap gap-1 rounded-xl bg-gray-100 p-1" role="group" :aria-label="t('reports.period')">
        <button
          v-for="p in [...PNL_PRESETS, 'custom']"
          :key="p"
          type="button"
          :class="['rounded-lg px-3 py-1.5 text-sm font-medium transition-colors', preset === p ? 'bg-white text-gray-900 shadow-sm' : 'text-gray-600 hover:text-gray-900']"
          :aria-pressed="preset === p"
          @click="preset = p"
        >
          {{ t(`profitLoss.periods.${p}`) }}
        </button>
      </div>
      <div v-if="preset === 'custom'" class="flex flex-wrap items-center gap-2 text-sm">
        <label class="text-gray-500" for="rf-from">{{ t('profitLoss.from') }}</label>
        <input id="rf-from" v-model="custom.from" type="date" class="input w-auto py-1.5" :max="custom.to || undefined" />
        <label class="text-gray-500" for="rf-to">{{ t('profitLoss.to') }}</label>
        <input id="rf-to" v-model="custom.to" type="date" class="input w-auto py-1.5" :min="custom.from || undefined" />
      </div>
      <p v-else class="text-xs text-gray-500">{{ formatDate(range.from) }} – {{ formatDate(range.to) }}</p>
    </div>

    <div v-if="error" class="card border-danger-200 bg-danger-50 p-4 text-sm text-danger-700" role="alert">{{ apiErrorMessage(error) }}</div>
    <div v-if="isLoading" class="card p-10 text-center text-gray-500"><div class="mx-auto h-8 w-8 animate-spin rounded-full border-b-2 border-gray-900" /></div>

    <template v-else-if="summary">
      <div class="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4">
        <div v-for="c in cards" :key="c.key" class="card p-4">
          <div class="flex items-start gap-3">
            <div :class="['flex h-10 w-10 shrink-0 items-center justify-center rounded-lg', c.tone]"><component :is="c.icon" class="h-5 w-5" /></div>
            <div class="min-w-0">
              <p class="text-sm text-gray-500">{{ t(`refunds.cards.${c.key}`) }}</p>
              <p class="truncate text-xl font-bold tabular-nums text-gray-900">{{ money(c.value) }}</p>
              <p class="text-xs text-gray-500">{{ c.hint }}</p>
            </div>
          </div>
        </div>
      </div>

      <section class="card flex flex-col gap-3 border-blue-100 bg-blue-50/40 p-5 md:flex-row md:items-start md:justify-between">
        <div class="flex gap-3">
          <InformationCircleIcon class="mt-0.5 h-5 w-5 shrink-0 text-blue-600" />
          <p class="max-w-3xl text-sm text-gray-600">{{ t('refunds.howItCounts') }}</p>
        </div>
        <dl v-if="methodRows.length" class="grid shrink-0 grid-cols-2 gap-x-6 gap-y-1 text-sm md:grid-cols-1">
          <div v-for="[m, v] in methodRows" :key="m" class="flex justify-between gap-6">
            <dt class="text-gray-500">{{ t(`refunds.methods.${m}`) }}</dt>
            <dd class="font-medium tabular-nums">{{ money(v) }}</dd>
          </div>
        </dl>
      </section>
    </template>

    <section class="card overflow-hidden" :aria-label="t('refunds.history.title')">
      <div class="flex flex-col gap-3 border-b border-gray-100 px-5 py-4 lg:flex-row lg:items-center lg:justify-between">
        <h2 class="font-semibold text-gray-900">{{ t('refunds.history.title') }}</h2>
        <div class="flex flex-col gap-2 sm:flex-row">
          <div class="relative">
            <MagnifyingGlassIcon class="pointer-events-none absolute start-3 top-1/2 h-4 w-4 -translate-y-1/2 text-gray-400" />
            <input v-model="search" type="search" class="input ps-9 sm:w-64" :placeholder="t('refunds.history.search')" :aria-label="t('refunds.history.search')" />
          </div>
          <select v-model="kind" class="input sm:w-44" :aria-label="t('refunds.history.kind')">
            <option value="">{{ t('refunds.history.allKinds') }}</option>
            <option value="return">{{ t('refunds.types.return') }}</option>
            <option value="exchange">{{ t('refunds.types.exchange') }}</option>
            <option value="supplier">{{ t('refunds.types.supplier_return') }}</option>
            <option value="repair">{{ t('refunds.types.repair') }}</option>
          </select>
          <select v-model="status" class="input sm:w-44" :aria-label="t('refunds.history.status')">
            <option value="">{{ t('refunds.history.allStatuses') }}</option>
            <option v-for="s in STATUSES" :key="s" :value="s">{{ t(`refunds.status.${s}`) }}</option>
          </select>
        </div>
      </div>
      <div :class="['overflow-x-auto transition-opacity', historyLoading && 'opacity-60']">
        <table class="w-full min-w-[920px] text-sm">
          <thead class="bg-gray-50">
            <tr>
              <th class="px-4 py-3 text-start font-medium text-gray-500">{{ t('refunds.history.date') }}</th>
              <th class="px-4 py-3 text-start font-medium text-gray-500">{{ t('refunds.history.kind') }}</th>
              <th class="px-4 py-3 text-start font-medium text-gray-500">{{ t('refunds.history.party') }}</th>
              <th class="px-4 py-3 text-start font-medium text-gray-500">{{ t('refunds.history.items') }}</th>
              <th class="px-4 py-3 text-start font-medium text-gray-500">{{ t('refunds.history.source') }}</th>
              <th class="px-4 py-3 text-end font-medium text-gray-500">{{ t('refunds.history.amount') }}</th>
              <th class="px-4 py-3 text-end font-medium text-gray-500">{{ t('refunds.history.outstanding') }}</th>
              <th class="px-4 py-3 text-start font-medium text-gray-500">{{ t('refunds.history.status') }}</th>
            </tr>
          </thead>
          <tbody class="divide-y divide-gray-100">
            <tr v-for="r in history?.rows || []" :key="`${r.kind}-${r.id}`" class="cursor-pointer hover:bg-gray-50/60" tabindex="0" @click="open(r)" @keydown.enter="open(r)">
              <td class="whitespace-nowrap px-4 py-2.5 text-gray-600">
                {{ formatDate(r.date) }}
                <p class="font-mono text-xs text-gray-400">{{ r.number }}</p>
              </td>
              <td class="px-4 py-2.5">
                <span :class="['inline-flex items-center gap-1 whitespace-nowrap rounded-full px-2 py-0.5 text-xs font-medium', typeBadge[r.type]]">
                  <ArrowsRightLeftIcon v-if="r.type === 'exchange'" class="h-3.5 w-3.5" />{{ t(`refunds.types.${r.type}`) }}
                </span>
                <p v-if="r.exchange" class="mt-1 font-mono text-xs text-purple-700">{{ r.exchange.number }}</p>
              </td>
              <td class="max-w-[10rem] truncate px-4 py-2.5 text-gray-900">{{ r.party || '—' }}</td>
              <td class="max-w-xs px-4 py-2.5">
                <p class="truncate text-gray-900" :title="r.items">{{ r.items }}</p>
                <p v-if="r.reason" class="truncate text-xs text-gray-500" :title="r.reason">{{ r.reason }}</p>
                <p v-if="r.damaged" class="text-xs text-danger-600">{{ t('refunds.history.damaged', { n: r.damaged }) }}</p>
              </td>
              <td class="whitespace-nowrap px-4 py-2.5">
                <RouterLink v-if="r.source" :to="sourceLink(r.source)" class="font-mono text-xs text-primary-600 hover:underline" @click.stop>{{ r.source.number }}</RouterLink>
                <span v-else class="text-gray-400">—</span>
                <p v-if="r.exchange?.saleNumber" class="text-xs text-gray-500">
                  → <RouterLink :to="`/app/transactions/${r.exchange.saleId}`" class="font-mono text-primary-600 hover:underline" @click.stop>{{ r.exchange.saleNumber }}</RouterLink>
                </p>
              </td>
              <td class="whitespace-nowrap px-4 py-2.5 text-end tabular-nums">
                {{ money(r.amount) }}
                <p v-if="r.exchange" class="text-xs text-gray-500">{{ r.refunded > 0 ? t('refunds.history.refundedPart', { amount: money(r.refunded), method: t(`refunds.methods.${r.method}`) }) : t('refunds.history.noMoneyBack') }}</p>
                <p v-else-if="r.method" class="text-xs text-gray-500">{{ t(`refunds.methods.${r.method}`) }}</p>
              </td>
              <td :class="['whitespace-nowrap px-4 py-2.5 text-end tabular-nums', r.outstanding > 0 ? 'font-semibold text-danger-700' : 'text-gray-400']">{{ r.outstanding > 0 ? money(r.outstanding) : '—' }}</td>
              <td class="px-4 py-2.5"><span :class="['whitespace-nowrap rounded-full px-2 py-0.5 text-xs font-medium', statusBadge[r.status]]">{{ t(`refunds.status.${r.status}`) }}</span></td>
            </tr>
            <tr v-if="history && !history.rows.length">
              <td colspan="8" class="px-4 py-10 text-center text-gray-400">{{ t('refunds.history.none') }}</td>
            </tr>
          </tbody>
          <tfoot v-if="history?.rows.length" class="border-t border-gray-200 bg-gray-50 font-semibold">
            <tr>
              <td colspan="5" class="px-4 py-3">{{ t('refunds.history.totals', { n: history.meta.total }) }}</td>
              <td class="whitespace-nowrap px-4 py-3 text-end tabular-nums">{{ money(history.totals.amount) }}</td>
              <td class="whitespace-nowrap px-4 py-3 text-end tabular-nums">{{ money(history.totals.outstanding) }}</td>
              <td />
            </tr>
          </tfoot>
        </table>
      </div>
      <div v-if="history && history.meta.totalPages > 1" class="flex items-center justify-between border-t border-gray-100 px-5 py-3 text-sm">
        <span class="text-gray-500">{{ t('profitLoss.entries.pageOf', { page: history.meta.page, total: history.meta.totalPages }) }}</span>
        <div class="flex gap-2">
          <button type="button" class="btn-secondary btn-sm" :disabled="page <= 1" @click="page--">{{ t('common.previous') }}</button>
          <button type="button" class="btn-secondary btn-sm" :disabled="page >= history.meta.totalPages" @click="page++">{{ t('common.next') }}</button>
        </div>
      </div>
    </section>
  </div>
</template>
