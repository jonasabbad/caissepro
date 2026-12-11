<script setup>
import { computed, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { keepPreviousData, useQuery } from '@tanstack/vue-query';
import VueApexCharts from 'vue3-apexcharts';
import {
  ArchiveBoxIcon,
  ArrowTrendingDownIcon,
  ArrowTrendingUpIcon,
  BanknotesIcon,
  CalculatorIcon,
  InformationCircleIcon,
  MagnifyingGlassIcon,
  ReceiptPercentIcon,
  ScaleIcon,
  ShoppingCartIcon,
} from '@heroicons/vue/24/outline';
import { http, apiErrorMessage } from '@/api/http';
import { intlLocale } from '@/i18n';
import { formatCurrency, formatDate } from '@/utils/format';
import { tokenColor } from '@/utils/theme';
import { PNL_PRESETS, presetRange, shareOf } from '@/utils/pnlPeriod';
import { DEVICES_CATEGORY } from '@/utils/reportCategories';

/**
 * Profit & Loss: how much the business actually earned or lost over a period, on the app's accounting rules
 * (server lib/profitLoss.ts): revenue from completed sales net of refunds and realized repairs, cost of the goods
 * actually sold, operating expenses once. Supplier purchases are shown apart: they go to stock, not to the result.
 */
const { t, tm, rt } = useI18n();

// ── Period ──
const preset = ref('thisMonth');
const custom = ref(presetRange('thisMonth'));
const range = computed(() => (preset.value === 'custom' ? custom.value : presetRange(preset.value)));
const validRange = computed(() => !!range.value.from && !!range.value.to && range.value.from <= range.value.to);

const { data, isLoading, isFetching, error } = useQuery({
  queryKey: ['profit-loss', range],
  queryFn: async () => (await http.get('/reports/profit-loss', { params: { dateFrom: range.value.from, dateTo: range.value.to } })).data.data,
  enabled: validRange,
  placeholderData: keepPreviousData,
});
const s = computed(() => data.value?.summary);
const isLoss = computed(() => (s.value?.netProfit ?? 0) < 0);
const hasActivity = computed(() => !!s.value && (s.value.salesCount || s.value.repairsCount || s.value.expensesCount || s.value.refunds || s.value.purchases));
const money = (v) => formatCurrency(v);
const pct = (v) => new Intl.NumberFormat(intlLocale(), { maximumFractionDigits: 1 }).format(v ?? 0);

const cards = computed(() => {
  const x = s.value;
  if (!x) return [];
  return [
    {
      key: 'revenue',
      icon: BanknotesIcon,
      value: x.revenue,
      hint: [x.refunds ? t('profitLoss.cards.revenueHint', { refunds: money(x.refunds) }) : '', x.exchangesCount ? t('profitLoss.cards.exchangesHint', { n: x.exchangesCount }) : '']
        .filter(Boolean)
        .join(' · '),
      tone: 'neutral',
    },
    { key: 'cogs', icon: ShoppingCartIcon, value: x.costOfSales, hint: t('profitLoss.cards.cogsHint'), tone: 'neutral' },
    { key: 'grossProfit', icon: CalculatorIcon, value: x.grossProfit, hint: t('profitLoss.cards.grossHint', { pct: pct(x.grossMargin) }), tone: x.grossProfit < 0 ? 'loss' : 'profit' },
    { key: 'expenses', icon: ReceiptPercentIcon, value: x.expenses, hint: t('profitLoss.cards.expensesHint', { n: x.expensesCount }), tone: 'neutral' },
    { key: 'netProfit', icon: ScaleIcon, value: x.netProfit, hint: t('profitLoss.cards.netHint', { pct: pct(x.netMargin) }), tone: x.netProfit < 0 ? 'loss' : 'profit' },
    { key: 'purchases', icon: ArchiveBoxIcon, value: x.purchases, hint: t('profitLoss.cards.purchasesHint'), tone: 'info' },
  ];
});
const toneCls = {
  neutral: { icon: 'bg-gray-100 text-gray-600', value: 'text-gray-900' },
  profit: { icon: 'bg-success-50 text-success-600', value: 'text-success-700' },
  loss: { icon: 'bg-danger-50 text-danger-600', value: 'text-danger-700' },
  info: { icon: 'bg-blue-50 text-blue-600', value: 'text-gray-900' },
};

// ── Breakdown ──
const sections = computed(() => {
  const d = data.value;
  if (!d) return [];
  const rows = (list, prefix) => list.map((r) => ({ ...r, label: t(`profitLoss.${prefix}.${r.key}`) }));
  return [
    { key: 'income', title: t('profitLoss.breakdown.income'), rows: rows(d.income, 'income'), total: d.summary.revenue, tone: 'text-success-700' },
    { key: 'costs', title: t('profitLoss.breakdown.costs'), rows: rows(d.costs, 'costs'), total: d.summary.costOfSales, tone: 'text-gray-900' },
    { key: 'expenses', title: t('profitLoss.breakdown.expenses'), rows: d.expenses.map((r) => ({ ...r, label: t(`expenses.categories.${r.key}`) })), total: d.summary.expenses, tone: 'text-danger-700' },
  ];
});
const purchaseRows = computed(() =>
  (data.value?.purchases.byCategory || []).reduce(
    (acc, r) => {
      if (r.key === DEVICES_CATEGORY) acc.devices += r.amount;
      else acc.products += r.amount;
      return acc;
    },
    { devices: 0, products: 0 },
  ),
);

// ── Charts ──
const monthLabel = (m) => new Date(`${m}-01T00:00:00`).toLocaleDateString(intlLocale(), { month: 'short', year: '2-digit' });
const trend = computed(() => data.value?.trend || []);
const axis = () => ({ labels: { style: { colors: tokenColor('neutral-500'), fontSize: '12px' }, formatter: (v) => (Math.abs(v) >= 1000 ? `${(v / 1000).toFixed(1)}K` : Number(v).toFixed(0)) } });
const base = () => ({
  chart: { fontFamily: "'Inter Variable', Inter, 'IBM Plex Sans Arabic', system-ui, sans-serif", toolbar: { show: false }, animations: { enabled: true, speed: 500 } },
  dataLabels: { enabled: false },
  grid: { borderColor: tokenColor('neutral-200'), strokeDashArray: 4, xaxis: { lines: { show: false } } },
  xaxis: { categories: trend.value.map((m) => monthLabel(m.month)), labels: { style: { colors: tokenColor('neutral-500'), fontSize: '12px' } }, axisBorder: { show: false }, axisTicks: { show: false } },
  yaxis: axis(),
  tooltip: { shared: true, intersect: false, y: { formatter: money } },
  legend: { position: 'top', horizontalAlign: 'left', fontSize: '13px', fontWeight: 600, markers: { size: 6, strokeWidth: 0 } },
});
const barOptions = computed(() => ({
  ...base(),
  chart: { ...base().chart, type: 'bar' },
  colors: [tokenColor('brand-600'), tokenColor('neutral-400'), tokenColor('danger-500')],
  plotOptions: { bar: { columnWidth: '60%', borderRadius: 3 } },
}));
const barSeries = computed(() => [
  { name: t('profitLoss.charts.revenue'), data: trend.value.map((m) => m.revenue) },
  { name: t('profitLoss.charts.costOfSales'), data: trend.value.map((m) => m.costOfSales) },
  { name: t('profitLoss.charts.expenses'), data: trend.value.map((m) => m.expenses) },
]);
const lineOptions = computed(() => ({
  ...base(),
  chart: { ...base().chart, type: 'line' },
  colors: [tokenColor('brand-600'), tokenColor('success-500')],
  stroke: { curve: 'smooth', width: 3 },
  markers: { size: 4, strokeWidth: 0, hover: { size: 6 } },
  annotations: { yaxis: [{ y: 0, borderColor: tokenColor('neutral-400'), strokeDashArray: 0 }] },
}));
const lineSeries = computed(() => [
  { name: t('profitLoss.charts.grossProfit'), data: trend.value.map((m) => m.grossProfit) },
  { name: t('profitLoss.charts.netProfit'), data: trend.value.map((m) => m.netProfit) },
]);
const expenseRows = computed(() => (data.value?.expenses || []).filter((e) => e.amount > 0));
const donutOptions = computed(() => ({
  chart: { type: 'donut', fontFamily: "'Inter Variable', Inter, 'IBM Plex Sans Arabic', system-ui, sans-serif" },
  labels: expenseRows.value.map((e) => t(`expenses.categories.${e.key}`)),
  colors: ['brand-600', 'success-500', 'warning-500', 'danger-500', 'brand-300', 'success-300', 'warning-300', 'danger-300', 'neutral-500', 'brand-800', 'neutral-300'].map((c) => tokenColor(c)),
  legend: { position: 'bottom', fontSize: '12px' },
  dataLabels: { enabled: true, formatter: (v) => `${Math.round(v)}%` },
  tooltip: { y: { formatter: money } },
  plotOptions: { pie: { donut: { size: '62%', labels: { show: true, total: { show: true, label: t('profitLoss.breakdown.total'), formatter: () => money(s.value?.expenses ?? 0) } } } } },
}));
const donutSeries = computed(() => expenseRows.value.map((e) => e.amount));

// ── Detailed records ──
const TYPES = ['sale', 'return', 'exchange', 'write_off', 'repair', 'repair_refund', 'expense', 'purchase', 'supplier_return'];
const search = ref('');
const debounced = ref('');
let timer;
watch(search, (v) => {
  clearTimeout(timer);
  timer = setTimeout(() => (debounced.value = v.trim()), 300);
});
const type = ref('');
const page = ref(1);
watch([range, debounced, type], () => (page.value = 1));
const { data: entries, isFetching: entriesLoading } = useQuery({
  queryKey: ['profit-loss-entries', range, debounced, type, page],
  queryFn: async () =>
    (
      await http.get('/reports/profit-loss/entries', {
        params: { dateFrom: range.value.from, dateTo: range.value.to, query: debounced.value || undefined, type: type.value || undefined, page: page.value, limit: 25 },
      })
    ).data.data,
  enabled: validRange,
  placeholderData: keepPreviousData,
});
const typeBadge = {
  sale: 'bg-success-50 text-success-700',
  return: 'bg-amber-50 text-amber-700',
  exchange: 'bg-indigo-50 text-indigo-700',
  write_off: 'bg-orange-50 text-orange-700',
  repair: 'bg-purple-50 text-purple-700',
  repair_refund: 'bg-rose-50 text-rose-700',
  expense: 'bg-danger-50 text-danger-700',
  purchase: 'bg-blue-50 text-blue-700',
  supplier_return: 'bg-blue-50 text-blue-700',
};
const categoryLabel = (e) => (e.type === 'expense' ? t(`expenses.categories.${e.category}`) : t(`profitLoss.cats.${e.category}`));
const signed = (v) => (v > 0 ? formatCurrency(v, 'DH', '+') : v < 0 ? formatCurrency(Math.abs(v), 'DH', '−') : formatCurrency(0));
const methodLines = computed(() => (tm('profitLoss.method.lines') || []).map((l) => (typeof l === 'string' ? l : rt(l))));
</script>

<template>
  <div class="space-y-6">
    <!-- Header + period -->
    <div class="flex flex-col gap-4 lg:flex-row lg:items-end lg:justify-between">
      <div>
        <h1 class="text-2xl font-bold text-gray-900">{{ t('profitLoss.title') }}</h1>
        <p class="text-sm text-gray-500">{{ t('profitLoss.subtitle') }}</p>
      </div>
      <div class="flex flex-col gap-2 sm:items-end">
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
          <label class="text-gray-500" for="pl-from">{{ t('profitLoss.from') }}</label>
          <input id="pl-from" v-model="custom.from" type="date" class="input w-auto py-1.5" :max="custom.to || undefined" />
          <label class="text-gray-500" for="pl-to">{{ t('profitLoss.to') }}</label>
          <input id="pl-to" v-model="custom.to" type="date" class="input w-auto py-1.5" :min="custom.from || undefined" />
        </div>
        <p v-else class="text-xs text-gray-500">{{ formatDate(range.from) }} – {{ formatDate(range.to) }}</p>
      </div>
    </div>

    <div v-if="error" class="card border-danger-200 bg-danger-50 p-4 text-sm text-danger-700" role="alert">{{ apiErrorMessage(error, t('profitLoss.error')) }}</div>

    <div v-if="isLoading" class="card p-10 text-center text-gray-500">
      <div class="mx-auto h-8 w-8 animate-spin rounded-full border-b-2 border-gray-900" />
    </div>

    <template v-else-if="data">
      <div :class="['space-y-6 transition-opacity', isFetching && 'opacity-60']">
        <!-- The answer: earned or lost -->
        <section
          :class="['card flex flex-col gap-3 p-5 sm:flex-row sm:items-center sm:justify-between', isLoss ? 'border-danger-200 bg-danger-50/60' : 'border-success-200 bg-success-50/60']"
          aria-live="polite"
        >
          <div class="flex items-center gap-4">
            <div :class="['flex h-12 w-12 shrink-0 items-center justify-center rounded-full', isLoss ? 'bg-danger-100 text-danger-600' : 'bg-success-100 text-success-600']">
              <ArrowTrendingDownIcon v-if="isLoss" class="h-6 w-6" />
              <ArrowTrendingUpIcon v-else class="h-6 w-6" />
            </div>
            <div>
              <p :class="['text-sm font-semibold', isLoss ? 'text-danger-800' : 'text-success-800']">{{ isLoss ? t('profitLoss.result.loss') : t('profitLoss.result.profit') }}</p>
              <p :class="['text-3xl font-bold tabular-nums', isLoss ? 'text-danger-700' : 'text-success-700']">{{ signed(s.netProfit) }}</p>
            </div>
          </div>
          <p class="text-sm text-gray-600">
            <template v-if="hasActivity">{{ t('profitLoss.result.ofRevenue', { pct: pct(s.netMargin) }) }}</template>
            <template v-else>{{ t('profitLoss.result.noActivity') }}</template>
          </p>
        </section>

        <!-- Summary cards -->
        <div class="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-3">
          <div v-for="c in cards" :key="c.key" :class="['card p-4', c.key === 'netProfit' && (c.value < 0 ? 'ring-1 ring-danger-200' : 'ring-1 ring-success-200')]">
            <div class="flex items-start gap-3">
              <div :class="['flex h-10 w-10 shrink-0 items-center justify-center rounded-lg', toneCls[c.tone].icon]"><component :is="c.icon" class="h-5 w-5" /></div>
              <div class="min-w-0">
                <p class="text-sm text-gray-500">{{ t(`profitLoss.cards.${c.key}`) }}</p>
                <p :class="['truncate text-xl font-bold tabular-nums', toneCls[c.tone].value]">{{ c.key === 'netProfit' || c.key === 'grossProfit' ? signed(c.value) : money(c.value) }}</p>
                <p v-if="c.hint" class="text-xs text-gray-500">{{ c.hint }}</p>
              </div>
            </div>
          </div>
        </div>

        <!-- Breakdown -->
        <div class="grid grid-cols-1 gap-4 xl:grid-cols-3">
          <section v-for="sec in sections" :key="sec.key" class="card overflow-hidden" :aria-label="sec.title">
            <div class="flex items-center justify-between border-b border-gray-100 px-5 py-3">
              <h2 class="font-semibold text-gray-900">{{ sec.title }}</h2>
              <span :class="['font-semibold tabular-nums', sec.tone]">{{ money(sec.total) }}</span>
            </div>
            <ul v-if="sec.rows.length" class="divide-y divide-gray-50">
              <li v-for="r in sec.rows" :key="r.key" class="px-5 py-2.5">
                <div class="flex items-baseline justify-between gap-3 text-sm">
                  <span :class="r.amount ? 'text-gray-700' : 'text-gray-400'">{{ r.label }}</span>
                  <span :class="['whitespace-nowrap font-medium tabular-nums', r.amount ? 'text-gray-900' : 'text-gray-400']">{{ money(r.amount) }}</span>
                </div>
                <div v-if="r.amount > 0" class="mt-1 flex items-center gap-2">
                  <div class="h-1.5 flex-1 overflow-hidden rounded-full bg-gray-100"><div class="h-full rounded-full bg-primary-500" :style="{ width: `${shareOf(r.amount, sec.total)}%` }" /></div>
                  <span class="w-9 text-end text-xs text-gray-500">{{ shareOf(r.amount, sec.total) }}%</span>
                </div>
              </li>
            </ul>
            <p v-else class="px-5 py-6 text-center text-sm text-gray-400">{{ t('profitLoss.breakdown.none') }}</p>
          </section>
        </div>

        <!-- Purchases: stock, not the result -->
        <section class="card flex flex-col gap-3 border-blue-100 bg-blue-50/40 p-5 md:flex-row md:items-start md:justify-between">
          <div class="flex gap-3">
            <InformationCircleIcon class="mt-0.5 h-5 w-5 shrink-0 text-blue-600" />
            <div>
              <h2 class="font-semibold text-gray-900">{{ t('profitLoss.purchases.title') }}</h2>
              <p class="mt-1 max-w-2xl text-sm text-gray-600">{{ t('profitLoss.purchases.text', { total: money(data.purchases.total), n: data.purchases.count }) }}</p>
            </div>
          </div>
          <dl v-if="data.purchases.total" class="grid shrink-0 grid-cols-2 gap-x-6 gap-y-1 text-sm md:grid-cols-1">
            <div class="flex justify-between gap-6"><dt class="text-gray-500">{{ t('profitLoss.purchases.devices') }}</dt><dd class="font-medium tabular-nums">{{ money(purchaseRows.devices) }}</dd></div>
            <div class="flex justify-between gap-6"><dt class="text-gray-500">{{ t('profitLoss.purchases.products') }}</dt><dd class="font-medium tabular-nums">{{ money(purchaseRows.products) }}</dd></div>
            <div v-if="data.purchases.adjustment" class="flex justify-between gap-6"><dt class="text-gray-500">{{ t('profitLoss.purchases.adjustment') }}</dt><dd class="font-medium tabular-nums">{{ money(data.purchases.adjustment) }}</dd></div>
            <div v-if="data.purchases.returns" class="flex justify-between gap-6"><dt class="text-gray-500">{{ t('profitLoss.purchases.returns') }}</dt><dd class="font-medium tabular-nums">−{{ money(data.purchases.returns) }}</dd></div>
          </dl>
        </section>

        <!-- Charts -->
        <div class="grid grid-cols-1 gap-4 xl:grid-cols-2">
          <section class="card p-5" :aria-label="t('profitLoss.charts.revenueVsExpenses')">
            <h2 class="font-semibold text-gray-900">{{ t('profitLoss.charts.revenueVsExpenses') }}</h2>
            <p class="text-xs text-gray-500">{{ t('profitLoss.charts.monthly') }}</p>
            <VueApexCharts type="bar" height="290" :options="barOptions" :series="barSeries" />
          </section>
          <section class="card p-5" :aria-label="t('profitLoss.charts.profits')">
            <h2 class="font-semibold text-gray-900">{{ t('profitLoss.charts.profits') }}</h2>
            <p class="text-xs text-gray-500">{{ t('profitLoss.charts.monthly') }}</p>
            <VueApexCharts type="line" height="290" :options="lineOptions" :series="lineSeries" />
          </section>
          <section class="card p-5 xl:col-span-2" :aria-label="t('profitLoss.charts.expensesByCategory')">
            <h2 class="font-semibold text-gray-900">{{ t('profitLoss.charts.expensesByCategory') }}</h2>
            <div v-if="expenseRows.length" class="mx-auto max-w-md"><VueApexCharts type="donut" height="300" :options="donutOptions" :series="donutSeries" /></div>
            <p v-else class="py-10 text-center text-sm text-gray-400">{{ t('profitLoss.charts.noExpenses') }}</p>
          </section>
        </div>
      </div>

      <!-- Detailed records -->
      <section class="card overflow-hidden" :aria-label="t('profitLoss.entries.title')">
        <div class="flex flex-col gap-3 border-b border-gray-100 px-5 py-4 md:flex-row md:items-center md:justify-between">
          <h2 class="font-semibold text-gray-900">{{ t('profitLoss.entries.title') }}</h2>
          <div class="flex flex-col gap-2 sm:flex-row">
            <div class="relative">
              <MagnifyingGlassIcon class="pointer-events-none absolute start-3 top-1/2 h-4 w-4 -translate-y-1/2 text-gray-400" />
              <input v-model="search" type="search" class="input ps-9 sm:w-72" :placeholder="t('profitLoss.entries.search')" :aria-label="t('profitLoss.entries.search')" />
            </div>
            <select v-model="type" class="input sm:w-48" :aria-label="t('profitLoss.entries.type')">
              <option value="">{{ t('profitLoss.entries.allTypes') }}</option>
              <option v-for="ty in TYPES" :key="ty" :value="ty">{{ t(`profitLoss.types.${ty}`) }}</option>
            </select>
          </div>
        </div>
        <div :class="['overflow-x-auto transition-opacity', entriesLoading && 'opacity-60']">
          <table class="w-full min-w-[860px] text-sm">
            <thead class="bg-gray-50">
              <tr>
                <th class="px-4 py-3 text-start font-medium text-gray-500">{{ t('profitLoss.entries.date') }}</th>
                <th class="px-4 py-3 text-start font-medium text-gray-500">{{ t('profitLoss.entries.type') }}</th>
                <th class="px-4 py-3 text-start font-medium text-gray-500">{{ t('profitLoss.entries.description') }}</th>
                <th class="px-4 py-3 text-start font-medium text-gray-500">{{ t('profitLoss.entries.category') }}</th>
                <th class="px-4 py-3 text-end font-medium text-gray-500">{{ t('profitLoss.entries.income') }}</th>
                <th class="px-4 py-3 text-end font-medium text-gray-500">{{ t('profitLoss.entries.expense') }}</th>
                <th class="px-4 py-3 text-end font-medium text-gray-500">{{ t('profitLoss.entries.impact') }}</th>
              </tr>
            </thead>
            <tbody class="divide-y divide-gray-100">
              <tr v-for="e in entries?.entries || []" :key="`${e.type}-${e.id}`" class="hover:bg-gray-50/60">
                <td class="whitespace-nowrap px-4 py-2.5 text-gray-600">{{ formatDate(e.date) }}</td>
                <td class="px-4 py-2.5"><span :class="['whitespace-nowrap rounded-full px-2 py-0.5 text-xs font-medium', typeBadge[e.type]]">{{ t(`profitLoss.types.${e.type}`) }}</span></td>
                <td class="max-w-xs px-4 py-2.5">
                  <RouterLink v-if="e.type === 'exchange'" :to="`/app/exchanges/${e.id}`" class="font-mono text-xs text-primary-600 hover:underline">{{ e.reference }}</RouterLink>
                  <p v-else-if="e.reference" class="font-mono text-xs text-gray-500">{{ e.reference }}</p>
                  <p class="truncate text-gray-900" :title="e.description">{{ e.description }}</p>
                </td>
                <td class="whitespace-nowrap px-4 py-2.5 text-gray-600">{{ categoryLabel(e) }}</td>
                <td :class="['whitespace-nowrap px-4 py-2.5 text-end tabular-nums', e.income < 0 ? 'text-amber-700' : 'text-gray-900']">{{ e.income ? signed(e.income) : '—' }}</td>
                <td class="whitespace-nowrap px-4 py-2.5 text-end tabular-nums">
                  <span v-if="e.expense" class="text-gray-900">{{ money(e.expense) }}</span>
                  <span v-else-if="e.stock > 0" class="text-xs italic text-blue-700">{{ t('profitLoss.entries.stock', { amount: money(e.stock) }) }}</span>
                  <span v-else-if="e.stock < 0" class="text-xs italic text-blue-700">{{ t('profitLoss.entries.stockOut', { amount: money(-e.stock) }) }}</span>
                  <span v-else class="text-gray-400">—</span>
                </td>
                <td :class="['whitespace-nowrap px-4 py-2.5 text-end font-semibold tabular-nums', e.profitImpact > 0 ? 'text-success-700' : e.profitImpact < 0 ? 'text-danger-700' : 'text-gray-400']">
                  {{ signed(e.profitImpact) }}
                </td>
              </tr>
              <tr v-if="entries && !entries.entries.length">
                <td colspan="7" class="px-4 py-10 text-center text-gray-400">{{ t('profitLoss.entries.none') }}</td>
              </tr>
            </tbody>
            <tfoot v-if="entries?.entries.length" class="border-t border-gray-200 bg-gray-50 font-semibold">
              <tr>
                <td colspan="4" class="px-4 py-3">{{ t('profitLoss.entries.totals', { n: entries.meta.total }) }}</td>
                <td class="whitespace-nowrap px-4 py-3 text-end tabular-nums">{{ signed(entries.totals.income) }}</td>
                <td class="whitespace-nowrap px-4 py-3 text-end tabular-nums">{{ money(entries.totals.expense) }}</td>
                <td :class="['whitespace-nowrap px-4 py-3 text-end tabular-nums', entries.totals.profitImpact < 0 ? 'text-danger-700' : 'text-success-700']">{{ signed(entries.totals.profitImpact) }}</td>
              </tr>
            </tfoot>
          </table>
        </div>
        <div v-if="entries && entries.meta.totalPages > 1" class="flex items-center justify-between border-t border-gray-100 px-5 py-3 text-sm">
          <span class="text-gray-500">{{ t('profitLoss.entries.pageOf', { page: entries.meta.page, total: entries.meta.totalPages }) }}</span>
          <div class="flex gap-2">
            <button type="button" class="btn-secondary btn-sm" :disabled="page <= 1" @click="page--">{{ t('common.previous') }}</button>
            <button type="button" class="btn-secondary btn-sm" :disabled="page >= entries.meta.totalPages" @click="page++">{{ t('common.next') }}</button>
          </div>
        </div>
      </section>

      <!-- Method -->
      <section class="card p-5 text-sm text-gray-600">
        <h2 class="mb-2 font-semibold text-gray-900">{{ t('profitLoss.method.title') }}</h2>
        <ul class="list-disc space-y-1 ps-5">
          <li v-for="(l, i) in methodLines" :key="i">{{ l }}</li>
          <li>{{ t('profitLoss.method.exchanges') }}</li>
          <li>{{ t('profitLoss.method.writeOffs') }}</li>
        </ul>
      </section>
    </template>
  </div>
</template>
