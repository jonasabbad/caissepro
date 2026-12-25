<script setup>
import { useMoney } from '@/composables/useMoney';
const money = useMoney();
import { dt, intlLocale } from '@/i18n';
import { computed, ref } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { useI18n } from 'vue-i18n';
import { useMutation, useQuery, useQueryClient } from '@tanstack/vue-query';
import {
  ArrowLeftIcon,
  ArrowsRightLeftIcon,
  BanknotesIcon,
  CheckCircleIcon,
  CreditCardIcon,
  DevicePhoneMobileIcon,
  DocumentTextIcon,
  ExclamationCircleIcon,
  PhoneIcon,
  PrinterIcon,
  ShieldCheckIcon,
  UserIcon,
  XMarkIcon,
} from '@heroicons/vue/24/outline';
import { transactionsApi } from '@/api/transactions';
import { useAuthStore } from '@/stores/auth';
import { formatCurrency } from '@/utils/format';
import { can } from '@/utils/permissions';
import ReceiptModal from '@/components/pos/ReceiptModal.vue';
import { saleWarranty } from '@/utils/warranty';

const { t, te } = useI18n();
const route = useRoute();
const router = useRouter();
const auth = useAuthStore();
const queryClient = useQueryClient();

const id = computed(() => route.params.id);
const { data: tx, isLoading, refetch } = useQuery({ queryKey: ['transaction', id], queryFn: () => transactionsApi.getById(id.value) });

const remaining = computed(() => Number(tx.value?.amountRemaining) || 0);
const canCollect = computed(() => !!tx.value && remaining.value > 0 && (tx.value.status === 'partial' || tx.value.status === 'pending'));

// Collect the balance of a credit sale / reservation
const showPayment = ref(false);
const form = ref({ amount: 0, method: 'cash', reference: '' });
const paymentError = ref(null);
const resetForm = () => {
  form.value = { amount: 0, method: 'cash', reference: '' };
  paymentError.value = null;
};
const pay = useMutation({
  mutationFn: () => transactionsApi.addPayment(id.value, { method: form.value.method, amount: form.value.amount, reference: form.value.reference || undefined }),
  onSuccess: () => {
    queryClient.invalidateQueries({ queryKey: ['transaction', id] });
    queryClient.invalidateQueries({ queryKey: ['transactions'] });
    queryClient.invalidateQueries({ queryKey: ['dashboard'] });
    showPayment.value = false;
    resetForm();
    refetch();
  },
  onError: (e) => (paymentError.value = e?.response?.data?.message || e?.message || t('transactions.paymentError')),
});
function openPayment() {
  resetForm();
  form.value.amount = remaining.value;
  showPayment.value = true;
}
function submitPayment() {
  paymentError.value = null;
  if (!form.value.amount || form.value.amount <= 0) {
    paymentError.value = t('transactions.invalidAmount');
    return;
  }
  if (form.value.method !== 'cash' && !form.value.reference?.trim()) {
    paymentError.value = t('transactions.referenceRequired');
    return;
  }
  pay.mutate();
}
const METHODS = computed(() => [
  { value: 'cash', label: t('payment.cash'), icon: '💵' },
  { value: 'card', label: t('repairs.payment.methods.card'), icon: '💳' },
  { value: 'bank_transfer', label: t('payment.transfer'), icon: '🏦' },
  { value: 'check', label: t('payment.check'), icon: '📝' },
]);
const METHOD_KEY = { cash: 'payment.cash', card: 'repairs.payment.methods.card', bank_transfer: 'payment.transfer', check: 'payment.check', credit: 'payment.credit', mobile_money: 'refunds.methods.mobile_money', exchange: 'exchanges.credit' };
// A paid sale can be exchanged (an item back, another one out) by whoever may take returns at the till.
const canExchange = computed(
  () => tx.value && ['sale', 'credit', 'exchange'].includes(tx.value.type) && tx.value.status !== 'cancelled' && Number(tx.value.amountRemaining) <= 0 && can(auth.currentUser, 'refunds', 'create'),
);
const methodLabel = (m) => (METHOD_KEY[m] ? t(METHOD_KEY[m]) : m);

const formatLong = (d) =>
  new Date(d).toLocaleDateString(intlLocale(), { weekday: 'long', day: '2-digit', month: 'long', year: 'numeric', hour: '2-digit', minute: '2-digit' });
const STATUS_BADGE = { completed: 'badge-success', pending: 'badge-warning', partial: 'badge-info', cancelled: 'badge-danger', refunded: 'badge-danger' };
const conditionLabel = (c) => (te(`soldUnits.conditions.${c}`) ? t(`soldUnits.conditions.${c}`) : c);
const CONDITION_CLASS = {
  new: 'bg-green-100 text-green-800',
  new_no_box: 'bg-green-100 text-green-800',
  grade_a_plus: 'bg-blue-100 text-blue-800',
  grade_a: 'bg-teal-100 text-teal-800',
  grade_b: 'bg-amber-100 text-amber-800',
  grade_c: 'bg-gray-100 text-gray-800',
};
const conditionClass = (c) => CONDITION_CLASS[c] || 'bg-gray-100 text-gray-700';

// The trade-in note duplicates the trade-in card, so it is hidden there.
const showNotes = computed(() => tx.value?.notes && !(tx.value.type === 'exchange' && tx.value.tradeInUnit && tx.value.notes.startsWith('Reprise:')));

const showReceipt = ref(false);
const receiptItems = computed(() =>
  (tx.value?.items || []).map((i) => ({ id: i.id, name: i.productName, retailPrice: Number(i.unitPrice), quantity: i.quantity, total: Number(i.totalPrice), warranty: saleWarranty(i) })),
);
const receiptCustomer = computed(() => (tx.value?.customer ? `${tx.value.customer.firstName} ${tx.value.customer.lastName || ''}`.trim() : undefined));
const receiptMethod = computed(() => tx.value?.payments?.[0]?.method || 'cash');
// A plain customer return prints as a return slip (what was refunded and how), never as "payment received".
const returnReceipt = computed(() => {
  const x = tx.value;
  if (!x || x.type !== 'return' || x.exchange) return {};
  const lines = [];
  if (x.originalTransactionId) lines.push(dt('doc.customerReturn.original', { number: x.originalNumber || '' }));
  if (x.returnReason) lines.push(dt('doc.customerReturn.reason', { reason: x.returnReason }));
  for (const p of x.payments || []) lines.push(dt('doc.customerReturn.refunded', { amount: formatCurrency(p.amount), method: dt(`doc.methods.${p.method}`) }));
  return { title: dt('doc.customerReturn.title'), docLabel: dt('doc.customerReturn.docLabel'), extraLines: lines, hidePayment: true };
});
/** Half of a product exchange: its receipt is the exchange's (both sides and the difference), not this record alone. */
function print() {
  if (!tx.value) return;
  if (tx.value.exchange) router.push(`/app/exchanges/${tx.value.exchange.id}?print=1`);
  else showReceipt.value = true;
}
const typeText = (x) => (x.exchange ? t(`transactions.exchangeRole.${x.exchange.role}`) : t(`transactions.type.${x.type}`));
const receiptChange = computed(() => {
  if (!tx.value) return 0;
  const paid = Number(tx.value.amountPaid) || 0;
  const total = Number(tx.value.totalAmount) || 0;
  return paid > total ? paid - total : 0;
});
</script>

<template>
  <div class="max-w-7xl space-y-6">
    <div class="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
      <div class="flex items-center gap-4">
        <button class="p-2 hover:bg-gray-100 rounded-lg" @click="router.back()"><ArrowLeftIcon class="w-5 h-5 text-gray-600" /></button>
        <div>
          <h1 class="text-2xl font-bold text-gray-900 font-mono">{{ tx?.transactionNumber || '...' }}</h1>
          <p class="text-sm text-gray-500 capitalize">{{ tx ? formatLong(tx.createdAt) : '...' }}</p>
        </div>
      </div>
      <div class="flex items-center gap-3">
        <span v-if="tx" :class="['badge text-sm', STATUS_BADGE[tx.status] || 'badge-secondary']">{{ t(`transactions.status.${tx.status}`) }}</span>
        <RouterLink v-if="canExchange" :to="`/app/exchanges/new?sale=${tx.id}`" class="btn-secondary inline-flex items-center gap-2">
          <ArrowsRightLeftIcon class="w-5 h-5" /> {{ t('exchanges.exchangeItem') }}
        </RouterLink>
        <button class="btn-secondary inline-flex items-center gap-2" @click="print"><PrinterIcon class="w-5 h-5" /> {{ t('common.print') }}</button>
      </div>
    </div>

    <div v-if="canCollect && tx" class="bg-amber-50 border border-amber-200 rounded-xl p-4">
      <div class="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div class="flex items-center gap-3">
          <div class="w-12 h-12 rounded-full bg-amber-100 flex items-center justify-center"><BanknotesIcon class="w-6 h-6 text-amber-600" /></div>
          <div>
            <p class="font-semibold text-amber-900">{{ t('transactions.remainingBanner') }}</p>
            <p class="text-2xl font-bold text-amber-700">{{ formatCurrency(remaining) }}</p>
          </div>
        </div>
        <button class="btn-primary inline-flex items-center gap-2" @click="openPayment"><BanknotesIcon class="w-5 h-5" /> {{ t('transactions.collectPayment') }}</button>
      </div>
    </div>

    <div v-if="isLoading" class="card p-8 text-center">
      <div class="animate-spin rounded-full h-8 w-8 border-b-2 border-black mx-auto" />
      <p class="text-gray-500 mt-2">{{ t('common.loading') }}</p>
    </div>

    <template v-else-if="tx">
      <!-- Half of a product exchange: what it is and the records it is tied to. -->
      <section v-if="tx.exchange" class="card border-indigo-200 bg-indigo-50/50 p-4">
        <div class="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div class="flex items-start gap-3">
            <ArrowsRightLeftIcon class="mt-0.5 h-5 w-5 shrink-0 text-indigo-600" />
            <div class="text-sm">
              <p class="font-semibold text-indigo-900">{{ t(`transactions.exchangeBanner.${tx.exchange.role}`, { number: tx.exchange.number }) }}</p>
              <p class="mt-1 flex flex-wrap gap-x-4 gap-y-1 text-gray-700">
                <span>{{ t('transactions.exchangeBanner.originalLabel') }} <RouterLink :to="`/app/transactions/${tx.exchange.original.id}`" class="font-mono text-primary-600 hover:underline">{{ tx.exchange.original.number }}</RouterLink></span>
                <span v-if="tx.exchange.role === 'replacement'">{{ t('transactions.exchangeBanner.returnedLabel') }} <RouterLink :to="`/app/transactions/${tx.exchange.returned.id}`" class="font-mono text-primary-600 hover:underline">{{ tx.exchange.returned.number }}</RouterLink></span>
                <span v-else>{{ t('transactions.exchangeBanner.replacementLabel') }} <RouterLink :to="`/app/transactions/${tx.exchange.replacement.id}`" class="font-mono text-primary-600 hover:underline">{{ tx.exchange.replacement.number }}</RouterLink></span>
              </p>
              <p class="mt-1 text-xs text-gray-500">{{ t(`transactions.exchangeBanner.${tx.exchange.role}Hint`) }}</p>
            </div>
          </div>
          <RouterLink :to="`/app/exchanges/${tx.exchange.id}`" class="btn-secondary btn-sm shrink-0 font-mono">{{ tx.exchange.number }}</RouterLink>
        </div>
      </section>
      <section v-if="tx.exchangesFrom?.length" class="card p-4 text-sm">
        <p class="mb-2 flex items-center gap-2 font-medium text-gray-900"><ArrowsRightLeftIcon class="h-4 w-4 text-indigo-600" /> {{ t('transactions.exchangesFrom') }}</p>
        <ul class="space-y-1">
          <li v-for="e in tx.exchangesFrom" :key="e.id" class="flex flex-wrap items-center gap-x-3 text-gray-700">
            <RouterLink :to="`/app/exchanges/${e.id}`" class="font-mono text-primary-600 hover:underline">{{ e.number }}</RouterLink>
            <span>→ <RouterLink :to="`/app/transactions/${e.replacement.id}`" class="font-mono text-primary-600 hover:underline">{{ e.replacement.number }}</RouterLink></span>
            <span class="text-gray-500">{{ e.balance > 0 ? t('exchanges.collected') : e.balance < 0 ? t('exchanges.refunded') : t('exchanges.even') }}<template v-if="e.balance"> {{ formatCurrency(Math.abs(e.balance)) }}</template></span>
          </li>
        </ul>
      </section>

      <div class="grid grid-cols-1 md:grid-cols-3 gap-4">
        <div class="card p-4">
          <div class="flex items-center gap-3">
            <div class="w-10 h-10 bg-gray-100 rounded-lg flex items-center justify-center"><UserIcon class="w-5 h-5 text-gray-500" /></div>
            <div>
              <p class="text-sm text-gray-500">{{ t('transactions.customer') }}</p>
              <RouterLink v-if="tx.customer" :to="`/app/customers/${tx.customer.id}`" class="font-medium text-gray-900 hover:underline">
                {{ tx.customer.firstName }} {{ tx.customer.lastName }}
              </RouterLink>
              <p v-else class="font-medium text-gray-900">{{ t('transactions.walkIn') }}</p>
              <p v-if="tx.employee" class="text-xs text-stone-500 mt-0.5">{{ t('employees.seller') }}: {{ tx.employee.firstName }} {{ tx.employee.lastName }}</p>
            </div>
          </div>
        </div>
        <div class="card p-4">
          <div class="flex items-center gap-3">
            <div class="w-10 h-10 bg-gray-100 rounded-lg flex items-center justify-center"><DocumentTextIcon class="w-5 h-5 text-gray-500" /></div>
            <div>
              <p class="text-sm text-gray-500">{{ t('transactions.typeLabel') }}</p>
              <p class="font-medium text-gray-900">{{ typeText(tx) }}</p>
            </div>
          </div>
        </div>
        <div class="card p-4">
          <div class="flex items-center gap-3">
            <div class="w-10 h-10 bg-gray-100 rounded-lg flex items-center justify-center"><CreditCardIcon class="w-5 h-5 text-gray-500" /></div>
            <div>
              <p class="text-sm text-gray-500">{{ t('transactions.paid') }}</p>
              <p class="font-medium text-gray-900">{{ formatCurrency(tx.amountPaid) }}</p>
            </div>
          </div>
        </div>
      </div>

      <div v-if="(tx.status === 'partial' || tx.type === 'reservation') && tx.amountRemaining > 0" class="grid grid-cols-1 md:grid-cols-3 gap-4">
        <div class="card p-4">
          <div class="flex items-center gap-3">
            <div class="w-10 h-10 bg-gray-100 rounded-lg flex items-center justify-center"><BanknotesIcon class="w-5 h-5 text-gray-500" /></div>
            <div><p class="text-sm text-gray-500">{{ t('transactions.totalAmount') }}</p><p class="font-semibold text-gray-900">{{ formatCurrency(tx.totalAmount) }}</p></div>
          </div>
        </div>
        <div class="card p-4">
          <div class="flex items-center gap-3">
            <div class="w-10 h-10 bg-success-50 rounded-lg flex items-center justify-center"><CheckCircleIcon class="w-5 h-5 text-success-600" /></div>
            <div><p class="text-sm text-gray-500">{{ t('transactions.amountPaid') }}</p><p class="font-semibold text-success-600">{{ formatCurrency(tx.amountPaid) }}</p></div>
          </div>
        </div>
        <div class="card p-4">
          <div class="flex items-center gap-3">
            <div class="w-10 h-10 bg-danger-50 rounded-lg flex items-center justify-center"><ExclamationCircleIcon class="w-5 h-5 text-danger-600" /></div>
            <div><p class="text-sm text-gray-500">{{ t('payment.amountDue') }}</p><p class="font-semibold text-danger-600">{{ formatCurrency(tx.amountRemaining) }}</p></div>
          </div>
        </div>
      </div>

      <div v-if="tx.type === 'return' && tx.returnReason" class="card p-4 text-sm">
        <span class="text-gray-500">{{ t('refunds.customerForm.reason') }} :</span> <span class="text-gray-900">{{ tx.returnReason }}</span>
      </div>

      <div v-if="showNotes" class="card p-4">
        <p class="text-sm text-gray-600">{{ tx.notes }}</p>
        <div v-if="tx.type === 'return' && tx.amountRemaining < 0" class="mt-3 p-3 bg-success-50 rounded-lg">
          <p class="text-sm font-medium text-success-700">{{ t('transactions.customerCredit', { amount: formatCurrency(Math.abs(tx.amountRemaining)) }) }}</p>
          <p class="text-xs text-success-600">{{ t('transactions.dueToCustomer') }}</p>
        </div>
      </div>

      <div class="card overflow-hidden">
        <div class="p-4 border-b border-gray-200"><h2 class="font-semibold text-gray-900">{{ t('transactions.items') }}</h2></div>
        <div class="overflow-x-auto">
          <table class="w-full">
            <thead class="bg-gray-50">
              <tr>
                <th class="px-4 py-3 text-start text-sm font-medium text-gray-500">{{ t('reports.product') }}</th>
                <th class="px-4 py-3 text-end text-sm font-medium text-gray-500">{{ t('reports.price') }}</th>
                <th class="px-4 py-3 text-end text-sm font-medium text-gray-500">{{ t('pos.quantity') }}</th>
                <th class="px-4 py-3 text-end text-sm font-medium text-gray-500">{{ t('pos.total') }}</th>
              </tr>
            </thead>
            <tbody class="divide-y divide-gray-200">
              <tr v-for="item in tx.items" :key="item.id">
                <td class="px-4 py-3">
                  <p class="font-medium text-gray-900">{{ item.productName }}</p>
                  <span v-if="item.returnCondition === 'damaged'" class="mt-0.5 inline-block rounded-full bg-danger-50 px-2 py-0.5 text-xs font-medium text-danger-700">{{ t('refunds.conditions.damaged') }}</span>
                  <p v-if="!item.soldUnit" class="text-sm text-gray-500">{{ item.sku }}</p>
                  <div v-else class="mt-1 space-y-1">
                    <p class="text-xs text-gray-500 font-mono">
                      <span v-if="item.soldUnit.imei">IMEI: {{ item.soldUnit.imei }}</span>
                      <span v-else-if="item.soldUnit.serialNumber">S/N: {{ item.soldUnit.serialNumber }}</span>
                    </p>
                    <p v-if="item.soldUnit.storage || item.soldUnit.ram || item.soldUnit.color" class="text-xs text-gray-500">
                      <span v-if="item.soldUnit.storage">{{ item.soldUnit.storage }}</span>
                      <span v-if="item.soldUnit.ram"> · {{ item.soldUnit.ram }} RAM</span>
                      <span v-if="item.soldUnit.color"> · {{ item.soldUnit.color }}</span>
                    </p>
                    <div class="flex flex-wrap items-center gap-2">
                      <span :class="['inline-flex items-center px-2 py-0.5 rounded text-xs font-medium', conditionClass(item.soldUnit.condition)]">
                        {{ conditionLabel(item.soldUnit.condition) }}
                      </span>
                      <span v-if="item.soldUnit.batteryHealth != null" class="text-xs text-gray-500">Batterie: {{ item.soldUnit.batteryHealth }}%</span>
                      <span v-if="item.soldUnit.hasWarranty && item.soldUnit.warrantyDays" class="inline-flex items-center gap-1 text-xs text-green-700">
                        <ShieldCheckIcon class="w-3 h-3" /> Garantie {{ item.soldUnit.warrantyDays }}j
                      </span>
                    </div>
                  </div>
                </td>
                <td class="px-4 py-3 text-end text-gray-600 whitespace-nowrap">{{ formatCurrency(item.unitPrice) }}</td>
                <td class="px-4 py-3 text-end text-gray-600">{{ item.quantity }}</td>
                <td class="px-4 py-3 text-end font-medium text-gray-900 whitespace-nowrap">{{ formatCurrency(item.totalPrice) }}</td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>

      <div v-if="tx.type === 'exchange' && tx.tradeInUnit" class="card p-4">
        <div class="flex items-center gap-2 mb-4">
          <ArrowsRightLeftIcon class="w-5 h-5 text-gray-500" />
          <h2 class="font-semibold text-gray-900">{{ t('tradeIn.deviceDetails') }}</h2>
        </div>
        <div class="flex items-start justify-between gap-4">
          <div class="flex items-start gap-3">
            <div class="w-10 h-10 bg-gray-100 rounded-lg flex items-center justify-center"><DevicePhoneMobileIcon class="w-5 h-5 text-gray-500" /></div>
            <div>
              <RouterLink :to="`/app/sold-units/${tx.tradeInUnit.id}`" class="font-medium text-gray-900 hover:underline">{{ tx.tradeInUnit.brand }} {{ tx.tradeInUnit.model }}</RouterLink>
              <p v-if="tx.tradeInUnit.storage || tx.tradeInUnit.color" class="text-sm text-gray-500">
                <span v-if="tx.tradeInUnit.storage">{{ tx.tradeInUnit.storage }}</span><span v-if="tx.tradeInUnit.color"> · {{ tx.tradeInUnit.color }}</span>
              </p>
              <p v-if="tx.tradeInUnit.imei" class="text-xs text-gray-500 font-mono">IMEI: {{ tx.tradeInUnit.imei }}</p>
              <div class="mt-1">
                <span :class="['inline-flex items-center px-2 py-0.5 rounded text-xs font-medium', conditionClass(tx.tradeInUnit.condition)]">
                  {{ conditionLabel(tx.tradeInUnit.condition) }}
                </span>
              </div>
            </div>
          </div>
          <div class="text-end">
            <p class="text-sm text-gray-500">{{ t('tradeIn.tradeInValue') }}</p>
            <p class="text-lg font-bold text-green-700">{{ formatCurrency(tx.tradeInUnit.tradeInValue) }}</p>
          </div>
        </div>
        <div v-if="tx.tradeInUnit.tradeInFromCustomer" class="mt-4 pt-4 border-t border-gray-100 flex items-center gap-3">
          <UserIcon class="w-4 h-4 text-gray-400" />
          <span class="text-sm text-gray-700">{{ tx.tradeInUnit.tradeInFromCustomer.firstName }} {{ tx.tradeInUnit.tradeInFromCustomer.lastName }}</span>
          <a
            v-if="tx.tradeInUnit.tradeInFromCustomer.phone"
            :href="`tel:${tx.tradeInUnit.tradeInFromCustomer.phone}`"
            class="inline-flex items-center gap-1 text-sm text-primary-600 hover:text-primary-800"
          >
            <PhoneIcon class="w-3.5 h-3.5" /> {{ tx.tradeInUnit.tradeInFromCustomer.phone }}
          </a>
        </div>
      </div>

      <div class="card p-4">
        <div class="space-y-2">
          <div class="flex justify-between text-sm"><span class="text-gray-500">{{ t('pos.subtotal') }}</span><span class="font-medium">{{ formatCurrency(tx.subtotal) }}</span></div>
          <div v-if="tx.taxAmount > 0" class="flex justify-between text-sm"><span class="text-gray-500">{{ t('pos.tax') }} (20%)</span><span class="font-medium">{{ formatCurrency(tx.taxAmount) }}</span></div>
          <div v-if="Number(tx.discountAmount) > 0" class="flex justify-between text-sm">
            <span class="text-gray-500">{{ t('pos.discount') }}</span><span class="font-medium text-danger-600">{{ formatCurrency(tx.discountAmount, 'DH', '-') }}</span>
          </div>
          <div v-else-if="Number(tx.discountAmount) < 0" class="flex justify-between text-sm">
            <span class="text-gray-500">{{ t('pos.supplement') }}</span><span class="font-medium text-success-600">{{ formatCurrency(-Number(tx.discountAmount), 'DH', '+') }}</span>
          </div>
          <div class="flex justify-between pt-2 border-t border-gray-200">
            <span class="text-lg font-bold text-gray-900">{{ t('pos.total') }}</span><span class="text-lg font-bold text-gray-900">{{ formatCurrency(tx.totalAmount) }}</span>
          </div>
          <div v-if="money" :class="['flex justify-between text-sm', tx.totalProfit > 0 ? 'text-success-600' : tx.totalProfit < 0 ? 'text-danger-600' : 'text-gray-500']">
            <span>{{ t('pos.profit') }}</span><span class="font-medium">{{ formatCurrency(tx.totalProfit, 'DH', tx.totalProfit > 0 ? '+' : '') }}</span>
          </div>
        </div>
      </div>

      <div v-if="tx.payments?.length" class="card p-4">
        <h2 class="font-semibold text-gray-900 mb-4">{{ t('transactions.payments') }}</h2>
        <div class="space-y-2">
          <div v-for="p in tx.payments" :key="p.id" class="flex items-center justify-between p-3 bg-gray-50 rounded-lg">
            <div class="flex items-center gap-3">
              <CreditCardIcon class="w-5 h-5 text-gray-400" />
              <div>
                <span class="font-medium text-gray-900">{{ methodLabel(p.method) }}</span>
                <p v-if="p.reference" class="text-xs text-gray-500">{{ p.reference }}</p>
              </div>
            </div>
            <span class="font-medium text-gray-900">{{ formatCurrency(p.amount) }}</span>
          </div>
        </div>
      </div>
    </template>

    <ReceiptModal
      v-if="tx"
      :is-open="showReceipt"
      :transaction-number="tx.transactionNumber"
      :items="receiptItems"
      :subtotal="Number(tx.subtotal) || Number(tx.totalAmount)"
      :tax="Number(tx.taxAmount) || 0"
      :total="Number(tx.totalAmount)"
      :amount-paid="Number(tx.amountPaid) || Number(tx.totalAmount)"
      :change="receiptChange"
      :payment-method="receiptMethod"
      :customer-name="receiptCustomer"
      :store-name="auth.storeName || 'CaissePro'"
      :cashier-name="auth.currentUser ? `${auth.currentUser.firstName} ${auth.currentUser.lastName}` : undefined"
      :date="tx.createdAt"
      v-bind="returnReceipt"
      @close="showReceipt = false"
    />

    <Teleport to="body">
      <div v-if="showPayment" class="fixed inset-0 bg-black/50 flex items-center justify-center z-50 p-4" @click.self="showPayment = false">
        <div class="bg-white rounded-xl shadow-xl w-full max-w-md">
          <div class="flex items-center justify-between p-4 border-b">
            <h3 class="text-lg font-bold text-gray-900">{{ t('transactions.collectPayment') }}</h3>
            <button class="p-1 hover:bg-gray-100 rounded" @click="showPayment = false"><XMarkIcon class="w-5 h-5" /></button>
          </div>
          <form @submit.prevent="submitPayment">
            <div class="p-4 space-y-4">
              <div v-if="paymentError" class="flex items-start gap-2 p-3 bg-danger-50 border border-danger-200 rounded-lg">
                <ExclamationCircleIcon class="w-5 h-5 text-danger-600 flex-shrink-0 mt-0.5" />
                <p class="text-sm text-danger-700">{{ paymentError }}</p>
              </div>
              <div class="bg-gray-50 rounded-lg p-4">
                <p class="text-sm text-gray-600 mb-1">{{ t('invoices.transaction') }}</p>
                <p class="font-mono font-medium text-gray-900">{{ tx?.transactionNumber }}</p>
                <div class="flex justify-between text-sm mt-3"><span class="text-gray-500">{{ t('pos.total') }}</span><span>{{ formatCurrency(tx?.totalAmount || 0) }}</span></div>
                <div class="flex justify-between text-sm"><span class="text-gray-500">{{ t('transactions.alreadyPaid') }}</span><span>{{ formatCurrency(tx?.amountPaid || 0) }}</span></div>
                <div class="flex justify-between text-sm mt-1 pt-1 border-t border-gray-200">
                  <span class="text-amber-700 font-medium">{{ t('payment.amountDue') }}</span><span class="font-bold text-amber-700">{{ formatCurrency(remaining) }}</span>
                </div>
              </div>
              <div>
                <label class="block text-sm font-medium text-gray-700 mb-1">{{ t('transactions.amountRequired') }}</label>
                <div class="relative">
                  <input
                    v-model.number="form.amount"
                    type="number"
                    step="0.01"
                    min="0.01"
                    :max="remaining"
                    class="w-full px-3 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-black focus:border-transparent pe-16"
                    required
                  />
                  <span class="absolute end-3 top-1/2 -translate-y-1/2 text-gray-500">DH</span>
                </div>
                <button type="button" class="text-xs text-primary-600 hover:text-primary-800 mt-1" @click="form.amount = remaining">{{ t('transactions.payFull') }}</button>
              </div>
              <div>
                <label class="block text-sm font-medium text-gray-700 mb-1">{{ t('transactions.methodRequired') }}</label>
                <div class="grid grid-cols-2 gap-2">
                  <button
                    v-for="m in METHODS"
                    :key="m.value"
                    type="button"
                    :class="[
                      'p-3 border rounded-lg text-sm font-medium transition-colors flex items-center gap-2',
                      form.method === m.value ? 'border-primary-500 bg-primary-50 text-primary-700' : 'border-gray-200 hover:border-gray-300 text-gray-700',
                    ]"
                    @click="form.method = m.value"
                  >
                    <span>{{ m.icon }}</span><span>{{ m.label }}</span>
                  </button>
                </div>
              </div>
              <div v-if="form.method !== 'cash'">
                <label class="block text-sm font-medium text-gray-700 mb-1">{{ t('transactions.referenceRequiredLabel') }}</label>
                <input
                  v-model="form.reference"
                  type="text"
                  class="w-full px-3 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-black focus:border-transparent"
                  :placeholder="form.method === 'check' ? t('transactions.checkNumber') : t('transactions.txReference')"
                  required
                />
              </div>
              <div v-if="form.amount > 0" :class="['p-4 rounded-lg', form.amount >= remaining ? 'bg-success-50' : 'bg-gray-50']">
                <div class="flex items-center justify-between">
                  <div>
                    <p class="text-sm text-gray-600 mb-1">{{ t('transactions.afterPayment') }}</p>
                    <p :class="['text-xl font-bold', form.amount >= remaining ? 'text-success-600' : 'text-gray-900']">
                      {{ formatCurrency(Math.max(0, remaining - form.amount)) }} <span class="text-sm font-normal">{{ t('transactions.remainingWord') }}</span>
                    </p>
                  </div>
                  <div v-if="form.amount >= remaining" class="text-success-600 font-medium text-sm">{{ t('transactions.willBeComplete') }}</div>
                </div>
              </div>
            </div>
            <div class="flex justify-end gap-3 p-4 border-t">
              <button type="button" class="btn-secondary" @click="showPayment = false">{{ t('common.cancel') }}</button>
              <button type="submit" class="btn-primary" :disabled="pay.isPending.value || !form.amount || form.amount <= 0">
                <span v-if="pay.isPending.value" class="flex items-center gap-2"><span class="animate-spin h-4 w-4 border-2 border-white border-t-transparent rounded-full" /> {{ t('pos.processing') }}</span>
                <span v-else>{{ t('customers.confirmPayment') }}</span>
              </button>
            </div>
          </form>
        </div>
      </div>
    </Teleport>
  </div>
</template>
