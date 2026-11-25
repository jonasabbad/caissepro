<script setup>
import { useI18n } from 'vue-i18n';
import { DevicePhoneMobileIcon } from '@heroicons/vue/24/outline';
import { formatImei } from '@/api/soldUnits';

/**
 * The phones and devices bought on a supplier order, on that order's one purchase invoice — for identification and
 * traceability only: their costs are already the invoice's product lines, so no amount is repeated here.
 * Sold devices stay listed (the invoice keeps its history).
 */
defineProps({ devices: { type: Array, default: () => [] } });
const { t } = useI18n();
const name = (d) => [d.brand, d.model].filter(Boolean).join(' ');
const specs = (d) => [d.storage, d.ram, d.color].filter(Boolean).join(' · ');
const code = (d) => (d.imei ? formatImei(d.imei) : d.serialNumber || '—');
</script>

<template>
  <section class="card overflow-hidden" :aria-label="t('supplierInvoices.devices.title')">
    <header class="flex flex-wrap items-center justify-between gap-2 border-b border-gray-100 px-4 py-3">
      <div class="flex items-center gap-2">
        <DevicePhoneMobileIcon class="h-5 w-5 text-gray-500" />
        <h2 class="font-semibold text-gray-900">{{ t('supplierInvoices.devices.title') }} <span class="text-gray-400">· {{ devices.length }}</span></h2>
      </div>
      <p class="text-xs text-gray-500">{{ t('supplierInvoices.devices.hint') }}</p>
    </header>
    <div class="overflow-x-auto">
      <table class="w-full text-sm">
        <thead class="bg-gray-50 text-xs text-gray-500">
          <tr>
            <th class="px-4 py-2 text-start font-medium">{{ t('supplierInvoices.devices.device') }}</th>
            <th class="px-4 py-2 text-start font-medium">{{ t('supplierInvoices.devices.code') }}</th>
            <th class="px-4 py-2 text-start font-medium">{{ t('supplierInvoices.devices.specs') }}</th>
            <th class="px-4 py-2 text-end font-medium">{{ t('common.status') }}</th>
          </tr>
        </thead>
        <tbody class="divide-y divide-gray-100">
          <tr v-for="d in devices" :key="d.id">
            <td class="px-4 py-2.5">
              <RouterLink :to="`/app/sold-units/${d.id}/edit`" class="font-medium text-gray-900 hover:text-primary-700 hover:underline">{{ name(d) }}</RouterLink>
              <span v-if="d.onInvoiceLines === false" class="ms-2 rounded bg-amber-50 px-1.5 py-0.5 text-[11px] font-medium text-amber-800" :title="t('supplierInvoices.devices.notOnLinesHint')">
                {{ t('supplierInvoices.devices.notOnLines') }}
              </span>
            </td>
            <td class="px-4 py-2.5 font-mono text-xs text-gray-700" dir="ltr">{{ code(d) }}</td>
            <td class="px-4 py-2.5 text-gray-600">{{ specs(d) || '—' }}</td>
            <td class="px-4 py-2.5 text-end">
              <span :class="['rounded-full px-2 py-0.5 text-[11px] font-medium', d.soldAt ? 'bg-gray-100 text-gray-600' : 'bg-success-50 text-success-700']">
                {{ d.soldAt ? t('supplierInvoices.devices.sold') : t('supplierInvoices.devices.inStock') }}
              </span>
            </td>
          </tr>
        </tbody>
      </table>
    </div>
  </section>
</template>
