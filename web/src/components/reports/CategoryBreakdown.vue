<script setup>
import { computed } from 'vue';
import { useI18n } from 'vue-i18n';
import { formatCurrency } from '@/utils/format';
import { categoryLabel } from '@/utils/reportCategories';

/**
 * A report's amounts by category. Phones and devices of every type are one row ("Phones & devices"); discounts, tax
 * and charges get their own row so the rows always add up to the report's total.
 */
const props = defineProps({
  rows: { type: Array, default: () => [] },
  adjustment: { type: Number, default: 0 },
  total: { type: Number, default: 0 },
  hint: { type: String, default: '' },
});
const { t } = useI18n();
const share = (amount) => (props.total > 0 ? Math.max(0, Math.round((amount / props.total) * 100)) : 0);
const hasRows = computed(() => props.rows.length > 0);
</script>

<template>
  <section class="card overflow-hidden" :aria-label="t('reports.categories.byCategory')">
    <div class="border-b border-gray-100 px-5 py-4">
      <h3 class="font-semibold text-gray-900">{{ t('reports.categories.byCategory') }}</h3>
      <p v-if="hint" class="text-xs text-gray-500">{{ hint }}</p>
    </div>
    <div v-if="hasRows" class="overflow-x-auto">
      <table class="w-full text-sm tabular-nums">
        <thead class="bg-gray-50">
          <tr>
            <th class="px-4 py-3 text-start font-medium text-gray-500">{{ t('reports.categories.category') }}</th>
            <th class="px-4 py-3 text-end font-medium text-gray-500">{{ t('reports.quantity') }}</th>
            <th class="px-4 py-3 text-end font-medium text-gray-500">{{ t('reports.amount') }}</th>
            <th class="w-40 px-4 py-3 text-end font-medium text-gray-500">{{ t('reports.categories.share') }}</th>
          </tr>
        </thead>
        <tbody class="divide-y divide-gray-100">
          <tr v-for="c in rows" :key="c.key" :class="c.key === '__devices__' && 'bg-blue-50/40'">
            <td class="px-4 py-3">
              <p class="font-medium text-gray-900">{{ categoryLabel(c, t) }}</p>
              <p v-if="c.key === '__devices__'" class="text-xs text-gray-500">{{ t('reports.categories.devicesHint') }}</p>
            </td>
            <td class="px-4 py-3 text-end">{{ c.quantity }}</td>
            <td class="whitespace-nowrap px-4 py-3 text-end font-semibold">{{ formatCurrency(c.amount) }}</td>
            <td class="px-4 py-3">
              <div class="flex items-center justify-end gap-2">
                <div class="h-2 w-20 overflow-hidden rounded-full bg-gray-100"><div class="h-full rounded-full bg-primary-500" :style="{ width: `${Math.min(100, share(c.amount))}%` }" /></div>
                <span class="w-9 text-end text-xs text-gray-500">{{ share(c.amount) }}%</span>
              </div>
            </td>
          </tr>
          <tr v-if="adjustment">
            <td class="px-4 py-3 text-gray-600">{{ t('reports.categories.adjustment') }}</td>
            <td class="px-4 py-3" />
            <td class="whitespace-nowrap px-4 py-3 text-end text-gray-600">{{ formatCurrency(adjustment) }}</td>
            <td class="px-4 py-3" />
          </tr>
        </tbody>
        <tfoot class="border-t border-gray-200 bg-gray-50 font-semibold">
          <tr>
            <td class="px-4 py-3">{{ t('reports.categories.total') }}</td>
            <td class="px-4 py-3" />
            <td class="whitespace-nowrap px-4 py-3 text-end">{{ formatCurrency(total) }}</td>
            <td class="px-4 py-3" />
          </tr>
        </tfoot>
      </table>
    </div>
    <div v-else class="p-8 text-center text-gray-400">{{ t('reports.noData') }}</div>
  </section>
</template>
