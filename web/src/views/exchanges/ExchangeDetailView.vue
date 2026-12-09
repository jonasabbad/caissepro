<script setup>
import { computed, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { useRoute, useRouter } from 'vue-router';
import { useQuery } from '@tanstack/vue-query';
import { ArrowLeftIcon, ArrowsRightLeftIcon, PrinterIcon } from '@heroicons/vue/24/outline';
import { exchangesApi } from '@/api/exchanges';
import { apiErrorMessage } from '@/api/http';
import { useAuthStore } from '@/stores/auth';
import { formatCurrency, formatDateTime } from '@/utils/format';
import { exchangeReceiptProps } from '@/utils/exchangeReceipt';
import ReceiptModal from '@/components/pos/ReceiptModal.vue';

/** One exchange: what came back, what went out, how the difference was settled; its receipt. */
const { t } = useI18n();
const route = useRoute();
const router = useRouter();
const auth = useAuthStore();
const money = (v) => formatCurrency(v);
const id = computed(() => String(route.params.id));
const { data: ex, isLoading, error } = useQuery({ queryKey: ['exchange', id], queryFn: () => exchangesApi.get(id.value) });

const showReceipt = ref(false);
const receipt = computed(() => (ex.value ? exchangeReceiptProps(ex.value) : null));
// Right after recording it (?print=1) the receipt opens once.
watch(ex, (e) => {
  if (e && route.query.print) {
    showReceipt.value = true;
    router.replace({ query: {} });
  }
});
const person = (p) => (p ? `${p.firstName} ${p.lastName || ''}`.trim() : '—');
const methods = (m) =>
  String(m || '')
    .split('+')
    .filter(Boolean)
    .map((x) => t(`refunds.methods.${x}`))
    .join(' + ');
</script>

<template>
  <div class="mx-auto max-w-4xl space-y-6">
    <div class="flex flex-wrap items-center justify-between gap-3">
      <div class="flex items-center gap-3">
        <button type="button" class="btn-secondary btn-sm inline-flex items-center gap-1" :aria-label="t('common.back')" @click="router.back()"><ArrowLeftIcon class="h-4 w-4" /></button>
        <div>
          <h1 class="flex items-center gap-2 text-2xl font-bold text-gray-900"><ArrowsRightLeftIcon class="h-6 w-6 text-primary-600" /> {{ t('exchanges.detailTitle') }}</h1>
          <p v-if="ex" class="font-mono text-sm text-gray-500"><bdi>{{ ex.exchangeNumber }}</bdi> · <bdi>{{ formatDateTime(ex.createdAt) }}</bdi></p>
        </div>
      </div>
      <button v-if="ex" type="button" class="btn-secondary inline-flex items-center gap-2" @click="showReceipt = true"><PrinterIcon class="h-5 w-5" /> {{ t('common.print') }}</button>
    </div>

    <div v-if="isLoading" class="card p-8 text-center text-gray-400">{{ t('common.loading') }}</div>
    <div v-else-if="error" class="card p-8 text-center text-danger-600" role="alert">{{ apiErrorMessage(error) }}</div>
    <template v-else-if="ex">
      <section class="card grid grid-cols-1 gap-4 p-5 text-sm sm:grid-cols-2">
        <div>
          <p class="text-gray-500">{{ t('exchanges.originalSale') }}</p>
          <RouterLink v-if="ex.original" :to="`/app/transactions/${ex.original.id}`" class="font-mono font-medium text-primary-600 hover:underline">{{ ex.original.transactionNumber }}</RouterLink>
        </div>
        <div>
          <p class="text-gray-500">{{ t('exchanges.customer') }}</p>
          <p class="font-medium text-gray-900">{{ person(ex.customer) }}</p>
        </div>
        <div>
          <p class="text-gray-500">{{ t('exchanges.reason') }}</p>
          <p class="font-medium text-gray-900">{{ t(`exchanges.reasons.${ex.reason}`) }}<span v-if="ex.reasonNote" class="font-normal text-gray-600"> — {{ ex.reasonNote }}</span></p>
        </div>
        <div>
          <p class="text-gray-500">{{ t('exchanges.recordedBy') }}</p>
          <p class="font-medium text-gray-900">{{ person(ex.user) }}<span v-if="ex.employee" class="font-normal text-gray-600"> · {{ t('exchanges.seller') }} {{ person(ex.employee) }}</span></p>
        </div>
      </section>

      <div class="grid grid-cols-1 gap-6 md:grid-cols-2">
        <section class="card overflow-hidden">
          <h2 class="flex items-center justify-between border-b border-gray-100 px-5 py-3 font-semibold text-gray-900">
            {{ t('exchanges.returnedTitle') }}
            <RouterLink v-if="ex.returned" :to="`/app/transactions/${ex.returned.id}`" class="font-mono text-xs font-normal text-primary-600 hover:underline">{{ ex.returned.transactionNumber }}</RouterLink>
          </h2>
          <ul class="divide-y divide-gray-100 text-sm">
            <li v-for="i in ex.returned?.items || []" :key="i.id" class="flex items-start justify-between gap-3 px-5 py-3">
              <span class="min-w-0">
                <span class="block text-gray-900">{{ i.quantity }} × {{ i.productName }}</span>
                <span :class="['text-xs', i.returnCondition === 'damaged' ? 'text-danger-600' : 'text-gray-500']">{{ t(`exchanges.conditions.${i.returnCondition || 'resellable'}`) }}</span>
              </span>
              <span class="shrink-0 tabular-nums">{{ money(i.totalPrice) }}</span>
            </li>
          </ul>
        </section>
        <section class="card overflow-hidden">
          <h2 class="flex items-center justify-between border-b border-gray-100 px-5 py-3 font-semibold text-gray-900">
            {{ t('exchanges.replacementTitle') }}
            <RouterLink v-if="ex.sale" :to="`/app/transactions/${ex.sale.id}`" class="font-mono text-xs font-normal text-primary-600 hover:underline">{{ ex.sale.transactionNumber }}</RouterLink>
          </h2>
          <ul class="divide-y divide-gray-100 text-sm">
            <li v-for="i in ex.sale?.items || []" :key="i.id" class="flex items-start justify-between gap-3 px-5 py-3">
              <span class="min-w-0 text-gray-900">{{ i.quantity }} × {{ i.productName }}</span>
              <span class="shrink-0 tabular-nums">{{ money(i.totalPrice) }}</span>
            </li>
          </ul>
        </section>
      </div>

      <section class="card p-5">
        <dl class="space-y-1.5 text-sm">
          <div class="flex justify-between"><dt class="text-gray-600">{{ t('exchanges.creditLabel') }}</dt><dd class="tabular-nums">{{ money(ex.returnedValue) }}</dd></div>
          <div v-if="ex.discountAmount" class="flex justify-between"><dt class="text-gray-600">{{ t('exchanges.discount') }}</dt><dd class="tabular-nums">−{{ money(ex.discountAmount) }}</dd></div>
          <div class="flex justify-between"><dt class="text-gray-600">{{ t('exchanges.replacementLabel') }}</dt><dd class="tabular-nums">{{ money(ex.replacementTotal) }}</dd></div>
          <div class="flex justify-between border-t border-gray-100 pt-2 text-lg font-bold">
            <dt>{{ ex.balance > 0 ? t('exchanges.collected') : ex.balance < 0 ? t('exchanges.refunded') : t('exchanges.even') }}</dt>
            <dd class="tabular-nums">{{ money(Math.abs(ex.balance)) }}</dd>
          </div>
          <div v-if="ex.settlementMethod" class="flex justify-between text-gray-600">
            <dt>{{ t('exchanges.settledBy') }}</dt>
            <dd>{{ methods(ex.settlementMethod) }}<span v-if="ex.settlementReference"> · {{ ex.settlementReference }}</span></dd>
          </div>
        </dl>
      </section>
    </template>

    <ReceiptModal v-if="receipt" :is-open="showReceipt" v-bind="receipt" :store-name="receipt.storeName || auth.currentUser?.storeName" @close="showReceipt = false" />
  </div>
</template>
