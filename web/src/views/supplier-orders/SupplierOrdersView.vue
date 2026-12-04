<script setup>
import { computed, ref, watch } from 'vue';
import { useRoute } from 'vue-router';
import { useI18n } from 'vue-i18n';
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/vue-query';
import { ArchiveBoxArrowDownIcon, BanknotesIcon, ClipboardDocumentListIcon, DocumentTextIcon, EyeIcon, MagnifyingGlassIcon, PaperAirplaneIcon, PlusIcon, TrashIcon, XMarkIcon } from '@heroicons/vue/24/outline';
import { supplierOrdersApi } from '@/api/supplierOrders';
import { apiErrorMessage } from '@/api/http';
import ConfirmModal from '@/components/ui/ConfirmModal.vue';
import Toast from '@/components/ui/Toast.vue';
import Pagination from '@/components/ui/Pagination.vue';
import { formatCurrency, formatDate, hasManagerRole } from '@/utils/format';
import { useAuthStore } from '@/stores/auth';
import { payBadge, statusInfo } from '@/utils/supplierOrderStatus';

const { t } = useI18n();
const route = useRoute();
const queryClient = useQueryClient();

const search = ref('');
const status = ref('');
const supplierId = computed(() => route.query.supplierId || undefined);

const PAGE_SIZE = 25;
const page = ref(1);
watch([search, status, supplierId], () => (page.value = 1));
// One page of orders; the totals (open orders, left to pay) and "Receive all" cover every order, from the server.
const { data: pageData, isLoading } = useQuery({
  queryKey: ['supplier-orders', search, status, supplierId, page],
  queryFn: () => supplierOrdersApi.getPage({ query: search.value || undefined, status: status.value || undefined, supplierId: supplierId.value, page: page.value, limit: PAGE_SIZE }),
  placeholderData: keepPreviousData,
});
const orders = computed(() => pageData.value?.orders);
const meta = computed(() => pageData.value?.meta || { total: 0, totalPages: 0 });
watch(meta, (m) => {
  if (m.totalPages && page.value > m.totalPages) page.value = m.totalPages;
});

const summary = computed(() => pageData.value?.summary ?? { pending: 0, totalDebt: 0 });

const payOpen = ref(false);
const payOrder = ref(null);
const payAmount = ref(0);
const payRequestId = ref('');
const payError = ref('');
const payInvalid = computed(() => {
  const a = Number(payAmount.value);
  if (!(a > 0)) return t('supplierOrders.payInvalid');
  if (payOrder.value && Math.round(a * 100) > Math.round(payOrder.value.amountRemaining * 100)) return t('supplierOrders.payTooMuch', { amount: formatCurrency(payOrder.value.amountRemaining) });
  return '';
});
function openPay(o) {
  payOrder.value = o;
  payAmount.value = o.amountRemaining;
  payRequestId.value = crypto.randomUUID(); // one payment per form: a repeated submit is not paid twice
  payError.value = '';
  payOpen.value = true;
}
const payMutation = useMutation({
  mutationFn: () => supplierOrdersApi.addPayment(payOrder.value.id, Number(payAmount.value), payRequestId.value),
  onSuccess: () => {
    for (const k of ['supplier-orders', 'supplier-order', 'supplier-invoice', 'suppliers', 'supplier']) queryClient.invalidateQueries({ queryKey: [k] });
    payOpen.value = false;
    toast.value = { show: true, message: t('supplierOrders.toast.paid'), type: 'success' };
  },
  onError: (e) => {
    payError.value = apiErrorMessage(e, t('supplierOrders.toast.payError'));
    queryClient.invalidateQueries({ queryKey: ['supplier-orders'] }); // show the order as it is now
  },
});
function submitPay() {
  if (payInvalid.value || payMutation.isPending.value) return;
  payMutation.mutate();
}
const submitMutation = useMutation({
  mutationFn: (id) => supplierOrdersApi.submit(id),
  onSuccess: () => ['supplier-orders', 'suppliers'].forEach((k) => queryClient.invalidateQueries({ queryKey: [k] })),
});

// ── Receive (one order or all eligible ones) ──
// Submitted orders whose remaining lines are products; devices are added to stock one by one from the order page.
const openLines = (o) => o.items.filter((i) => i.receivedQuantity < i.quantity);
const isOpen = (o) => ['pending', 'partial'].includes(o.status) && openLines(o).length > 0;
const canReceive = (o) => isOpen(o) && openLines(o).every((i) => i.itemType !== 'unit');
const openOrders = computed(() => pageData.value?.openOrders ?? []);
const eligible = computed(() => openOrders.value.filter(canReceive));
const withDevices = computed(() => openOrders.value.filter((o) => isOpen(o) && !canReceive(o)).length);

const receiveTargets = ref([]);
const receiveBulk = ref(false);
function askReceive(list, bulk) {
  receiveTargets.value = list;
  receiveBulk.value = bulk;
}
const receiveMessage = computed(() => {
  const list = receiveTargets.value;
  if (!receiveBulk.value) return list[0] ? t('supplierOrders.receiveOneConfirm', { number: list[0].orderNumber }) : '';
  const names = list.slice(0, 6).map((o) => o.orderNumber).join(', ') + (list.length > 6 ? ', …' : '');
  const msg = t('supplierOrders.receiveAllConfirm', { n: list.length, list: names });
  return withDevices.value ? `${msg} ${t('supplierOrders.receiveAllDevicesNote', { n: withDevices.value })}` : msg;
});
const toast = ref({ show: false, message: '', type: 'success' });
const receiveMutation = useMutation({
  mutationFn: (ids) => supplierOrdersApi.receiveAll(ids),
  onSuccess: ({ received, skipped }) => {
    receiveTargets.value = [];
    for (const k of ['supplier-orders', 'supplier-order', 'suppliers', 'supplier', 'products', 'pos-products', 'inventory-movements', 'dashboard']) queryClient.invalidateQueries({ queryKey: [k] });
    const parts = [received.length && t('supplierOrders.toast.receivedAll', { n: received.length }), skipped.length && t('supplierOrders.toast.receivedSkipped', { n: skipped.length })];
    toast.value = { show: true, message: parts.filter(Boolean).join(' · ') || t('supplierOrders.receiveAllNone'), type: received.length ? 'success' : 'error' };
  },
  onError: (e) => {
    receiveTargets.value = [];
    toast.value = { show: true, message: apiErrorMessage(e, t('supplierOrders.toast.receiveError')), type: 'error' };
  },
});
const confirmReceive = () => !receiveMutation.isPending.value && receiveTargets.value.length && receiveMutation.mutate(receiveTargets.value.map((o) => o.id));

// ── Delete (only an order nothing has happened to: no stock, payment or invoice; managers only) ──
const auth = useAuthStore();
const isManager = computed(() => hasManagerRole(auth.currentUser?.roles));
const deleteTarget = ref(null);
const deleteMutation = useMutation({
  mutationFn: (id) => supplierOrdersApi.remove(id),
  onSuccess: () => {
    deleteTarget.value = null;
    // Its stock, devices and cash were undone with it.
    for (const k of ['supplier-orders', 'suppliers', 'supplier', 'supplier-invoices', 'products', 'pos-products', 'sold-units', 'inventory-movements', 'caisse', 'dashboard', 'profit-loss']) queryClient.invalidateQueries({ queryKey: [k] });
    toast.value = { show: true, message: t('supplierOrders.remove.done'), type: 'success' };
  },
  onError: (e) => {
    deleteTarget.value = null;
    queryClient.invalidateQueries({ queryKey: ['supplier-orders'] });
    toast.value = { show: true, message: apiErrorMessage(e, t('supplierOrders.remove.error')), type: 'error' };
  },
});
const th = 'px-4 py-3 text-start text-sm font-medium text-gray-500';
</script>

<template>
  <div class="space-y-6">
    <div class="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
      <div>
        <h1 class="text-2xl font-bold text-gray-900">{{ t('supplierOrders.title') }}</h1>
        <p class="text-sm text-gray-500">
          {{ summary.pending }} {{ t('supplierOrders.ordersInProgress') }} -
          <span class="font-medium text-danger-600">{{ formatCurrency(summary.totalDebt) }}</span> {{ t('supplierOrders.toPay') }}
        </p>
      </div>
      <div class="flex flex-wrap items-center gap-2">
        <button
          type="button"
          class="btn-secondary inline-flex items-center gap-2"
          :disabled="!eligible.length || receiveMutation.isPending.value"
          :title="eligible.length ? t('supplierOrders.receiveAll') : t('supplierOrders.receiveAllNone')"
          @click="askReceive(eligible, true)"
        >
          <ArchiveBoxArrowDownIcon class="h-5 w-5" /> {{ t('supplierOrders.receiveAll') }}
          <span v-if="eligible.length" class="rounded-full bg-gray-100 px-1.5 text-xs font-semibold text-gray-700">{{ eligible.length }}</span>
        </button>
        <RouterLink to="/app/supplier-orders/new" class="btn-primary inline-flex items-center gap-2"><PlusIcon class="h-5 w-5" /> {{ t('supplierOrders.newOrder') }}</RouterLink>
      </div>
    </div>

    <div class="card p-4">
      <div class="flex flex-col gap-4 sm:flex-row">
        <div class="relative flex-1">
          <MagnifyingGlassIcon class="absolute start-3 top-1/2 h-5 w-5 -translate-y-1/2 text-gray-400" />
          <input v-model="search" type="text" :placeholder="t('supplierOrders.searchPlaceholder')" class="input ps-10" />
        </div>
        <select v-model="status" class="input w-auto">
          <option value="">{{ t('supplierOrders.allStatus') }}</option>
          <option v-for="s in ['draft', 'pending', 'partial', 'received', 'cancelled']" :key="s" :value="s">{{ t(`supplierOrders.status.${s}`) }}</option>
        </select>
      </div>
    </div>

    <div class="card overflow-hidden">
      <div v-if="isLoading" class="p-8 text-center text-gray-500">{{ t('common.loading') }}</div>
      <div v-else-if="orders?.length" class="overflow-x-auto">
        <table class="w-full">
          <thead class="border-b border-gray-200 bg-gray-50">
            <tr>
              <th :class="th">{{ t('supplierOrders.order') }}</th>
              <th :class="th">{{ t('supplierOrders.supplier') }}</th>
              <th :class="th">{{ t('supplierOrders.statusHeader') }}</th>
              <th :class="th">{{ t('supplierOrders.amount') }}</th>
              <th :class="th">{{ t('supplierOrders.remaining') }}</th>
              <th :class="[th, 'text-end']">{{ t('common.actions') }}</th>
            </tr>
          </thead>
          <tbody class="divide-y divide-gray-200">
            <tr v-for="o in orders" :key="o.id" class="hover:bg-gray-50">
              <td class="px-4 py-3">
                <p class="font-medium text-gray-900">{{ o.orderNumber }}</p>
                <p class="text-sm text-gray-500">{{ formatDate(o.createdAt) }}</p>
              </td>
              <td class="px-4 py-3">
                <p class="text-gray-900">{{ o.supplierName }}</p>
                <p class="text-sm text-gray-500">{{ o.items.length }} {{ t('supplierOrders.articles') }}</p>
              </td>
              <td class="px-4 py-3">
                <span :class="['badge inline-flex items-center gap-1', statusInfo(o.status).badge]">
                  <component :is="statusInfo(o.status).icon" class="h-3.5 w-3.5" /> {{ t(statusInfo(o.status).labelKey) }}
                </span>
              </td>
              <td class="px-4 py-3 font-medium">{{ formatCurrency(o.totalAmount) }}</td>
              <td class="px-4 py-3">
                <span :class="o.amountRemaining > 0 ? 'font-medium text-danger-600' : 'text-gray-400'">{{ o.amountRemaining > 0 ? formatCurrency(o.amountRemaining) : '-' }}</span>
                <span v-if="o.status !== 'draft' && o.status !== 'cancelled'" :class="['mt-0.5 block w-fit rounded-full px-2 py-0.5 text-[11px] font-medium', payBadge(o.paymentStatus).cls]">{{ t(payBadge(o.paymentStatus).key) }}</span>
              </td>
              <td class="px-4 py-3">
                <div class="flex items-center justify-end gap-1">
                  <RouterLink :to="`/app/supplier-orders/${o.id}`" class="inline-block p-2 text-gray-400 hover:text-primary-600" :title="t('supplierOrders.viewDetails')">
                    <EyeIcon class="h-5 w-5" />
                  </RouterLink>
                  <button
                    v-if="canReceive(o)"
                    class="p-2 text-gray-400 hover:text-success-600 disabled:opacity-40"
                    :title="t('supplierOrders.receiveAction')"
                    :aria-label="`${t('supplierOrders.receiveAction')} ${o.orderNumber}`"
                    :disabled="receiveMutation.isPending.value"
                    @click="askReceive([o], false)"
                  >
                    <ArchiveBoxArrowDownIcon class="h-5 w-5" />
                  </button>
                  <button v-if="o.status === 'draft'" class="p-2 text-gray-400 hover:text-primary-600" :title="t('supplierOrders.submitOrder')" @click="submitMutation.mutate(o.id)">
                    <PaperAirplaneIcon class="h-5 w-5" />
                  </button>
                  <button
                    v-if="o.amountRemaining > 0 && o.status !== 'cancelled' && o.status !== 'draft'"
                    class="p-2 text-gray-400 hover:text-success-600"
                    :title="t('supplierOrders.addPayment')"
                    @click="openPay(o)"
                  >
                    <BanknotesIcon class="h-5 w-5" />
                  </button>
                  <RouterLink
                    v-if="o.invoice"
                    :to="`/app/supplier-invoices/${o.invoice.id}`"
                    class="p-2 text-gray-400 hover:text-primary-600"
                    :title="t('supplierInvoices.invoicedAs', { number: o.invoice.number })"
                    :aria-label="t('supplierInvoices.invoicedAs', { number: o.invoice.number })"
                  >
                    <DocumentTextIcon class="h-5 w-5" />
                  </RouterLink>
                  <button
                    v-if="isManager"
                    type="button"
                    class="p-2 text-gray-400 hover:text-danger-600 disabled:cursor-not-allowed disabled:opacity-30 disabled:hover:text-gray-400"
                    :disabled="!!o.deleteBlockedBy || deleteMutation.isPending.value"
                    :title="o.deleteBlockedBy ? t(`supplierOrders.remove.blocked.${o.deleteBlockedBy}`) : t('supplierOrders.remove.action')"
                    :aria-label="`${t('supplierOrders.remove.action')} ${o.orderNumber}`"
                    @click="deleteTarget = o"
                  >
                    <TrashIcon class="h-5 w-5" />
                  </button>
                </div>
              </td>
            </tr>
          </tbody>
        </table>
        <div v-if="meta.totalPages > 1" class="border-t border-gray-200 p-4">
          <Pagination v-model:page="page" :total-pages="meta.totalPages" :total="meta.total" :page-size="PAGE_SIZE" />
        </div>
      </div>
      <div v-else class="p-8 text-center text-gray-500">
        <ClipboardDocumentListIcon class="mx-auto mb-3 h-12 w-12 text-gray-300" />
        <p>{{ t('supplierOrders.noOrders') }}</p>
      </div>
    </div>

    <Teleport to="body">
      <div v-if="payOpen" class="modal-overlay" @click.self="payOpen = false">
        <div class="modal-content max-w-sm">
          <div class="modal-header">
            <h3 class="text-lg font-bold text-gray-900">{{ t('supplierOrders.addPayment') }}</h3>
            <button class="rounded p-1 hover:bg-gray-100" @click="payOpen = false"><XMarkIcon class="h-5 w-5" /></button>
          </div>
          <form @submit.prevent="submitPay">
            <div class="modal-body space-y-4">
              <p v-if="payOrder" class="text-sm text-gray-600">
                {{ payOrder.orderNumber }} · {{ t('supplierOrders.remaining') }} <span class="font-semibold text-gray-900">{{ formatCurrency(payOrder.amountRemaining) }}</span>
              </p>
              <div>
                <label for="order-pay-amount" class="label">{{ t('supplierOrders.paymentAmount') }}</label>
                <input
                  id="order-pay-amount"
                  v-model.number="payAmount"
                  type="number"
                  step="0.01"
                  min="0.01"
                  :max="payOrder?.amountRemaining"
                  class="input text-lg font-medium"
                  :aria-invalid="!!payInvalid"
                  required
                />
                <p v-if="payInvalid" class="mt-1 text-xs text-danger-600">{{ payInvalid }}</p>
              </div>
              <p v-if="payError" class="rounded-lg border border-danger-200 bg-danger-50 px-3 py-2 text-sm text-danger-700" role="alert">{{ payError }}</p>
            </div>
            <div class="modal-footer">
              <button type="button" class="btn-secondary" @click="payOpen = false">{{ t('common.cancel') }}</button>
              <button type="submit" class="btn-primary" :disabled="payMutation.isPending.value || !!payInvalid">
                {{ payMutation.isPending.value ? t('common.saving') : t('common.save') }}
              </button>
            </div>
          </form>
        </div>
      </div>
    </Teleport>

    <ConfirmModal
      :show="receiveTargets.length > 0"
      :title="receiveBulk ? t('supplierOrders.receiveAllTitle') : t('supplierOrders.receiveTitle')"
      :message="receiveMessage"
      :confirm-text="receiveBulk ? t('supplierOrders.receiveAll') : t('supplierOrders.receiveAction')"
      :cancel-text="t('common.cancel')"
      :loading="receiveMutation.isPending.value"
      type="success"
      @confirm="confirmReceive"
      @cancel="receiveTargets = []"
    />
    <ConfirmModal
      :show="!!deleteTarget"
      :title="deleteTarget ? t('supplierOrders.remove.title', { number: deleteTarget.orderNumber }) : ''"
      :message="deleteTarget ? t('supplierOrders.remove.confirm', { number: deleteTarget.orderNumber, amount: formatCurrency(deleteTarget.totalAmount), supplier: deleteTarget.supplierName }) : ''"
      :confirm-text="t('supplierOrders.remove.action')"
      :cancel-text="t('common.cancel')"
      type="danger"
      :loading="deleteMutation.isPending.value"
      @confirm="deleteTarget && !deleteMutation.isPending.value && deleteMutation.mutate(deleteTarget.id)"
      @cancel="deleteTarget = null"
    />
    <Toast :show="toast.show" :message="toast.message" :type="toast.type" @close="toast.show = false" />
  </div>
</template>
