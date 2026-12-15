<script setup>
import { useMoney } from '@/composables/useMoney';
import { etaOf, formatEta } from '@/utils/repairEta';
import { faultsText } from '@/utils/repairFaults';
const money = useMoney();
import { intlLocale } from '@/i18n';
import { computed, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { useQuery } from '@tanstack/vue-query';
import {
  CheckCircleIcon,
  ClockIcon,
  EyeIcon,
  MagnifyingGlassIcon,
  PlusIcon,
  PrinterIcon,
  QrCodeIcon,
  TruckIcon,
  WrenchScrewdriverIcon,
  XCircleIcon,
} from '@heroicons/vue/24/outline';
import { repairersApi, repairsApi } from '@/api/repairs';
import { useAuthStore } from '@/stores/auth';
import { formatCurrency } from '@/utils/format';
import { printRepairLabel, repairReceiptProps } from '@/utils/repairPrint';
import ReceiptModal from '@/components/pos/ReceiptModal.vue';
import Toast from '@/components/ui/Toast.vue';
import Pagination from '@/components/ui/Pagination.vue';

const { t } = useI18n();
const auth = useAuthStore();
const query = ref('');
const status = ref('');
const repairerId = ref('');
const paymentStatus = ref('');
const refundStatus = ref('');
const { data: repairers } = useQuery({ queryKey: ['repairers-all'], queryFn: () => repairersApi.getAll() });
// One page at a time; the search waits for a short pause in typing instead of asking the server at every key.
const page = ref(1);
const search = ref('');
let searchTimer = null;
watch(query, (v) => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => (search.value = v.trim()), 300);
});
watch([search, status, repairerId, paymentStatus, refundStatus], () => (page.value = 1));
const { data: repairsPage, isLoading } = useQuery({
  queryKey: ['repairs', search, status, repairerId, paymentStatus, refundStatus, page],
  queryFn: () =>
    repairsApi.getPage({ query: search.value || undefined, status: status.value || undefined, repairerId: repairerId.value || undefined, paymentStatus: paymentStatus.value || undefined, refundStatus: refundStatus.value || undefined, page: page.value }),
  placeholderData: (prev) => prev,
});
const repairs = computed(() => repairsPage.value?.repairs || []);
const meta = computed(() => repairsPage.value?.meta || { total: 0, totalPages: 1, activeCount: 0 });
const REFUND_BADGE = { partially_refunded: 'bg-amber-100 text-amber-700', refunded: 'bg-purple-100 text-purple-700' };
const PAY_BADGE = { unpaid: 'bg-red-100 text-red-700', partial: 'bg-amber-100 text-amber-700', paid: 'bg-emerald-100 text-emerald-700' };

// Expected completion of open repairs (day, and time when one was given), late in red.
const openEta = (r) => (['pending', 'in_progress'].includes(r.status) ? etaOf(r) : null);
const formatDay = (d) => new Date(d).toLocaleDateString(intlLocale(), { day: '2-digit', month: 'short', year: 'numeric' });
const STATUS = {
  pending: { cls: 'badge-warning', icon: ClockIcon },
  in_progress: { cls: 'badge-info', icon: WrenchScrewdriverIcon },
  completed: { cls: 'badge-success', icon: CheckCircleIcon },
  delivered: { cls: 'badge-secondary', icon: TruckIcon },
  cancelled: { cls: 'badge-danger', icon: XCircleIcon },
};
const activeCount = computed(() => meta.value.activeCount);

const showTicket = ref(false);
const ticketRepair = ref(null);
const ticketProps = computed(() => (ticketRepair.value ? repairReceiptProps(ticketRepair.value, auth.storeName) : null));
async function openTicket(r) {
  ticketRepair.value = await repairsApi.getById(r.id).catch(() => r);
  showTicket.value = true;
}
const labelError = ref(false);
async function printLabel(r) {
  try {
    await printRepairLabel(await repairsApi.getById(r.id).catch(() => r), auth.storeName);
  } catch (e) {
    console.error('Label print failed:', e);
    labelError.value = true;
  }
}
</script>

<template>
  <div class="space-y-6">
    <div class="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
      <div>
        <h1 class="text-2xl font-bold text-gray-900">{{ t('repairs.title') }}</h1>
        <p class="text-gray-500 text-sm mt-1">{{ activeCount }} {{ t('repairs.activeRepairs') }}</p>
      </div>
      <RouterLink to="/app/repairs/new" class="btn-primary inline-flex items-center gap-2 self-start"><PlusIcon class="w-5 h-5" /> {{ t('repairs.newRepair') }}</RouterLink>
    </div>

    <div class="card p-4">
      <div class="flex flex-col sm:flex-row gap-4">
        <div class="relative flex-1 max-w-md">
          <MagnifyingGlassIcon class="absolute start-3 top-1/2 -translate-y-1/2 w-5 h-5 text-gray-400" />
          <input v-model="query" type="text" :placeholder="t('repairs.searchPlaceholder')" class="input ps-10" />
        </div>
        <select v-model="status" class="input sm:w-auto">
          <option value="">{{ t('repairs.allStatus') }}</option>
          <option v-for="s in Object.keys(STATUS)" :key="s" :value="s">{{ t(`repairs.status.${s}`) }}</option>
        </select>
        <select v-model="repairerId" class="input sm:w-auto">
          <option value="">{{ t('reports.allTechnicians') }}</option>
          <option v-for="r in repairers || []" :key="r.id" :value="r.id">{{ r.name }}</option>
        </select>
        <select v-model="paymentStatus" class="input sm:w-auto">
          <option value="">{{ t('repairs.payment.allStatus') }}</option>
          <option v-for="p in ['unpaid', 'partial', 'paid']" :key="p" :value="p">{{ t(`repairs.payment.status.${p}`) }}</option>
        </select>
        <select v-model="refundStatus" class="input sm:w-auto" :aria-label="t('repairs.allRefundStatus')">
          <option value="">{{ t('repairs.allRefundStatus') }}</option>
          <option v-for="p in ['partially_refunded', 'refunded']" :key="p" :value="p">{{ t(`repairs.refundStatus.${p}`) }}</option>
        </select>
      </div>
    </div>

    <div class="card overflow-hidden">
      <div v-if="isLoading" class="p-8 text-center text-gray-500">{{ t('common.loading') }}</div>
      <div v-else-if="!repairs?.length" class="p-8 text-center text-gray-500">
        <WrenchScrewdriverIcon class="w-12 h-12 mx-auto mb-3 text-gray-300" />
        <p>{{ t('repairs.noRepairs') }}</p>
      </div>
      <div v-else class="overflow-x-auto">
        <table class="w-full">
          <thead class="bg-gray-50 border-b border-gray-200">
            <tr>
              <th class="px-4 py-3 text-start text-sm font-medium text-gray-500">{{ t('repairs.table.repair') }}</th>
              <th class="px-4 py-3 text-start text-sm font-medium text-gray-500">{{ t('repairs.table.client') }}</th>
              <th class="px-4 py-3 text-start text-sm font-medium text-gray-500">{{ t('repairs.table.device') }}</th>
              <th class="px-4 py-3 text-start text-sm font-medium text-gray-500">{{ t('repairs.table.repairer') }}</th>
              <th class="px-4 py-3 text-start text-sm font-medium text-gray-500">{{ t('repairs.table.status') }}</th>
              <th class="px-4 py-3 text-start text-sm font-medium text-gray-500">{{ t('repairs.payment.title') }}</th>
              <th class="px-4 py-3 text-end text-sm font-medium text-gray-500">{{ t('repairs.table.price') }}</th>
              <th v-if="money" class="px-4 py-3 text-end text-sm font-medium text-gray-500">{{ t('repairs.profit.title') }}</th>
              <th class="px-4 py-3 text-end text-sm font-medium text-gray-500">{{ t('common.actions') }}</th>
            </tr>
          </thead>
          <tbody class="divide-y divide-gray-200">
            <tr v-for="r in repairs" :key="r.id" class="hover:bg-gray-50">
              <td class="px-4 py-3">
                <p class="font-medium text-gray-900 whitespace-nowrap">{{ r.repairNumber }}</p>
                <p class="text-sm text-gray-500">{{ formatDay(r.receivedAt) }}</p>
              </td>
              <td class="px-4 py-3">
                <p class="text-gray-900">{{ r.customer?.firstName }} {{ r.customer?.lastName || '' }}</p>
                <p v-if="r.customer?.phone" class="text-sm text-gray-500">{{ r.customer.phone }}</p>
              </td>
              <td class="px-4 py-3">
                <p class="text-gray-900 truncate max-w-[200px]">{{ r.deviceDescription }}</p>
                <p v-if="r.reportedFaults?.length" class="text-xs text-gray-500 truncate max-w-[200px]" :title="faultsText(r.reportedFaults)">{{ faultsText(r.reportedFaults) }}</p>
              </td>
              <td class="px-4 py-3">
                <p v-if="r.repairer" class="text-gray-900 text-sm">{{ r.repairer.name }}</p>
                <p v-else class="text-gray-400 text-sm">-</p>
              </td>
              <td class="px-4 py-3">
                <span :class="['badge inline-flex items-center gap-1 whitespace-nowrap', STATUS[r.status]?.cls]">
                  <component :is="STATUS[r.status]?.icon" class="w-3.5 h-3.5" /> {{ t(`repairs.status.${r.status}`) }}
                </span>
                <p v-if="openEta(r)" :class="['mt-1 text-xs whitespace-nowrap', openEta(r).late ? 'text-red-700 font-medium' : 'text-gray-500']">
                  {{ t('repairs.eta.short', { date: formatEta(openEta(r), intlLocale()) }) }}
                </p>
              </td>
              <td class="px-4 py-3"><span :class="['px-2 py-0.5 rounded text-xs font-medium whitespace-nowrap', PAY_BADGE[r.paymentStatus]]">{{ t(`repairs.payment.status.${r.paymentStatus}`) }}</span><span v-if="r.refundStatus" :class="['ms-1 px-2 py-0.5 rounded text-xs font-medium whitespace-nowrap', REFUND_BADGE[r.refundStatus]]">{{ t(`repairs.refundStatus.${r.refundStatus}`) }}</span></td>
              <td class="px-4 py-3 text-end font-medium text-gray-900 whitespace-nowrap">{{ formatCurrency(r.fixedPrice) }}</td>
              <td v-if="money" :class="['px-4 py-3 text-end whitespace-nowrap', r.financials?.realized ? (r.financials.profit >= 0 ? 'text-success-700 font-medium' : 'text-danger-700 font-medium') : 'text-gray-400']">
                {{ formatCurrency(r.financials?.profit ?? 0) }}
              </td>
              <td class="px-4 py-3 text-end">
                <div class="flex items-center justify-end gap-2">
                  <RouterLink :to="`/app/repairs/${r.id}`" class="p-2 text-gray-400 hover:text-primary-600" :title="t('repairs.viewDetails')"><EyeIcon class="w-5 h-5" /></RouterLink>
                  <button class="p-2 text-gray-400 hover:text-primary-600" :title="t('common.print')" @click="openTicket(r)"><PrinterIcon class="w-5 h-5" /></button>
                  <button class="p-2 text-gray-400 hover:text-primary-600" :title="t('repairs.printLabel')" @click="printLabel(r)"><QrCodeIcon class="w-5 h-5" /></button>
                </div>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
      <div v-if="meta.totalPages > 1" class="border-t border-gray-100 p-3">
        <Pagination v-model:page="page" :total-pages="meta.totalPages" :total="meta.total" :page-size="20" />
      </div>
    </div>

    <Toast :show="labelError" :message="t('repairs.expenseError')" type="error" @close="labelError = false" />
    <ReceiptModal v-if="ticketProps" v-bind="ticketProps" :is-open="showTicket" @close="showTicket = false" />
  </div>
</template>
