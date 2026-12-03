<script setup>
import { computed, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import { useRoute } from 'vue-router';
import { useQuery, useQueryClient } from '@tanstack/vue-query';
import { ArrowLeftIcon, ArrowPathIcon, BanknotesIcon, DocumentTextIcon, XCircleIcon } from '@heroicons/vue/24/outline';
import { refundsApi } from '@/api/refunds';
import { apiErrorMessage } from '@/api/http';
import { formatCurrency, formatDateTime, round2 } from '@/utils/format';
import ConfirmModal from '@/components/ui/ConfirmModal.vue';
import Toast from '@/components/ui/Toast.vue';

/** One supplier return: what went back, what the supplier settled (refund, credit note, replacement) and what is left. */
const { t } = useI18n();
const route = useRoute();
const qc = useQueryClient();
const money = (v) => formatCurrency(v);
const id = computed(() => String(route.params.id));

const { data: r, isLoading, error } = useQuery({ queryKey: ['supplier-return', id], queryFn: () => refundsApi.supplierReturn(id.value) });
const settled = computed(() => !!r.value && (Number(r.value.refundedAmount) > 0 || Number(r.value.creditedAmount) > 0 || Number(r.value.replacedValue) > 0));
const open = computed(() => !!r.value && r.value.status !== 'cancelled' && r.value.outstanding > 0);
const statusBadge = { settled: 'bg-success-50 text-success-700', partial: 'bg-amber-50 text-amber-700', pending: 'bg-danger-50 text-danger-700', cancelled: 'bg-gray-100 text-gray-500' };

const toast = ref({ show: false, message: '', type: 'success' });
const notify = (message, type = 'success') => (toast.value = { show: true, message, type });
const refresh = (data) => {
  qc.setQueryData(['supplier-return', id], data);
  for (const k of ['refunds-summary', 'refunds-history', 'supplier-return-source']) qc.invalidateQueries({ queryKey: [k] });
};

// ── Settle ──
const mode = ref(''); // refund | credit_note | replacement
const amount = ref(0);
const method = ref('cash');
const reference = ref('');
const replace = ref([]);
const formError = ref('');
const saving = ref(false);
function start(kind) {
  mode.value = kind;
  formError.value = '';
  amount.value = r.value.outstanding;
  method.value = 'cash';
  reference.value = '';
  replace.value = r.value.items.filter((i) => i.quantity > i.replacedQuantity).map((i) => ({ itemId: i.id, name: i.productName, device: !!i.soldUnitId, oldImei: i.imei, max: i.quantity - i.replacedQuantity, unitCost: Number(i.unitCost), quantity: 0, imei: '' }));
}
const replaceValue = computed(() => round2(replace.value.reduce((s, x) => s + x.unitCost * (x.quantity || 0), 0)));
async function settle() {
  formError.value = '';
  let payload;
  if (mode.value === 'replacement') {
    const items = replace.value.filter((x) => x.quantity > 0).map((x) => ({ itemId: x.itemId, quantity: x.quantity, imei: x.imei.trim() || null }));
    if (!items.length) return (formError.value = t('refunds.detail.errors.noItem'));
    payload = { kind: 'replacement', items };
  } else {
    if (!(Number(amount.value) > 0)) return (formError.value = t('refunds.detail.errors.amount'));
    if (mode.value === 'credit_note' && !reference.value.trim()) return (formError.value = t('refunds.detail.errors.creditNumber'));
    if (mode.value === 'refund' && method.value !== 'cash' && method.value !== 'card' && !reference.value.trim()) return (formError.value = t('refunds.detail.errors.reference'));
    payload = { kind: mode.value, amount: Number(amount.value), ...(mode.value === 'refund' && { method: method.value }), reference: reference.value.trim() || null };
  }
  saving.value = true;
  try {
    refresh(await refundsApi.settle(id.value, payload));
    notify(t(`refunds.detail.saved.${mode.value}`));
    mode.value = '';
  } catch (e) {
    formError.value = apiErrorMessage(e);
  } finally {
    saving.value = false;
  }
}

// ── Cancel ──
const cancelOpen = ref(false);
const cancelling = ref(false);
async function cancelReturn() {
  cancelling.value = true;
  try {
    refresh(await refundsApi.cancel(id.value));
    notify(t('refunds.detail.cancelled'));
  } catch (e) {
    notify(apiErrorMessage(e), 'error');
  } finally {
    cancelling.value = false;
    cancelOpen.value = false;
  }
}
</script>

<template>
  <div class="mx-auto max-w-5xl space-y-6">
    <div v-if="isLoading" class="card p-10 text-center"><div class="mx-auto h-8 w-8 animate-spin rounded-full border-b-2 border-gray-900" /></div>
    <div v-else-if="error" class="card border-danger-200 bg-danger-50 p-4 text-sm text-danger-700" role="alert">{{ apiErrorMessage(error) }}</div>
    <template v-else-if="r">
      <div class="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
        <div class="flex items-start gap-3">
          <RouterLink to="/app/refunds" class="btn-secondary btn-sm mt-1 inline-flex items-center gap-1" :aria-label="t('common.back')"><ArrowLeftIcon class="h-4 w-4" /></RouterLink>
          <div>
            <div class="flex flex-wrap items-center gap-2">
              <h1 class="font-mono text-2xl font-bold text-gray-900">{{ r.number }}</h1>
              <span :class="['rounded-full px-2.5 py-0.5 text-xs font-medium', statusBadge[r.status]]">{{ t(`refunds.status.${r.status}`) }}</span>
            </div>
            <p class="text-sm text-gray-500">
              {{ t('refunds.detail.subtitle', { supplier: r.supplier?.name || '—', date: formatDateTime(r.createdAt) }) }}
              <template v-if="r.createdByName"> · {{ r.createdByName }}</template>
            </p>
            <p class="mt-1 text-sm">
              <RouterLink v-if="r.order" :to="`/app/supplier-orders/${r.order.id}`" class="font-mono text-primary-600 hover:underline">{{ r.order.orderNumber }}</RouterLink>
              <RouterLink v-if="r.invoice" :to="`/app/supplier-invoices/${r.invoice.id}`" class="ms-2 font-mono text-primary-600 hover:underline">{{ r.invoice.number }}</RouterLink>
            </p>
          </div>
        </div>
        <div v-if="open" class="flex flex-wrap gap-2">
          <button type="button" class="btn-primary inline-flex items-center gap-2" @click="start('refund')"><BanknotesIcon class="h-5 w-5" /> {{ t('refunds.detail.actions.refund') }}</button>
          <button type="button" class="btn-secondary inline-flex items-center gap-2" @click="start('credit_note')"><DocumentTextIcon class="h-5 w-5" /> {{ t('refunds.detail.actions.credit_note') }}</button>
          <button type="button" class="btn-secondary inline-flex items-center gap-2" @click="start('replacement')"><ArrowPathIcon class="h-5 w-5" /> {{ t('refunds.detail.actions.replacement') }}</button>
          <button v-if="!settled" type="button" class="btn-secondary inline-flex items-center gap-2 text-danger-600" @click="cancelOpen = true"><XCircleIcon class="h-5 w-5" /> {{ t('refunds.detail.actions.cancel') }}</button>
        </div>
      </div>

      <div class="grid grid-cols-2 gap-4 lg:grid-cols-5">
        <div v-for="k in ['totalValue', 'refundedAmount', 'creditedAmount', 'replacedValue']" :key="k" class="card p-4">
          <p class="text-sm text-gray-500">{{ t(`refunds.detail.figures.${k}`) }}</p>
          <p class="text-lg font-bold tabular-nums text-gray-900">{{ money(r[k]) }}</p>
        </div>
        <div :class="['card col-span-2 p-4 lg:col-span-1', r.outstanding > 0 ? 'ring-1 ring-danger-200' : '']">
          <p class="text-sm text-gray-500">{{ t('refunds.detail.figures.outstanding') }}</p>
          <p :class="['text-lg font-bold tabular-nums', r.outstanding > 0 ? 'text-danger-700' : 'text-success-700']">{{ money(r.outstanding) }}</p>
        </div>
      </div>

      <!-- Settle form -->
      <section v-if="mode" class="card space-y-4 border-primary-200 p-5">
        <h2 class="font-semibold text-gray-900">{{ t(`refunds.detail.forms.${mode}`) }}</h2>
        <template v-if="mode !== 'replacement'">
          <div class="grid grid-cols-1 gap-4 sm:grid-cols-3">
            <div>
              <label for="st-amount" class="label">{{ t('refunds.detail.amount') }}</label>
              <input id="st-amount" v-model.number="amount" type="number" min="0" :max="r.outstanding" step="0.01" class="input" />
              <p class="mt-1 text-xs text-gray-500">{{ t('refunds.detail.max', { amount: money(r.outstanding) }) }}</p>
            </div>
            <div v-if="mode === 'refund'">
              <label for="st-method" class="label">{{ t('refunds.customerForm.method') }}</label>
              <select id="st-method" v-model="method" class="input">
                <option v-for="m in ['cash', 'card', 'bank_transfer', 'check']" :key="m" :value="m">{{ t(`refunds.methods.${m}`) }}</option>
              </select>
              <p class="mt-1 text-xs text-gray-500">{{ method === 'cash' ? t('refunds.detail.cashHint') : '' }}</p>
            </div>
            <div>
              <label for="st-ref" class="label">{{ mode === 'credit_note' ? t('refunds.detail.creditNumber') : t('refunds.customerForm.reference') }}{{ mode === 'credit_note' ? ' *' : '' }}</label>
              <input id="st-ref" v-model="reference" type="text" maxlength="120" class="input" />
            </div>
          </div>
          <p v-if="mode === 'credit_note'" class="text-sm text-gray-500">{{ t('refunds.detail.creditHint') }}</p>
        </template>
        <template v-else>
          <ul class="divide-y divide-gray-100 rounded-lg border border-gray-100">
            <li v-for="x in replace" :key="x.itemId" class="flex flex-col gap-2 px-4 py-3 sm:flex-row sm:items-center sm:justify-between">
              <div class="min-w-0">
                <p class="text-gray-900">{{ x.name }}</p>
                <p v-if="x.oldImei" class="font-mono text-xs text-gray-500">{{ t('refunds.detail.replaces', { imei: x.oldImei }) }}</p>
              </div>
              <div class="flex items-center gap-2">
                <template v-if="x.device">
                  <label class="flex items-center gap-2 text-sm"><input v-model="x.quantity" type="checkbox" :true-value="1" :false-value="0" class="h-4 w-4 rounded border-gray-300" /> {{ t('refunds.detail.received') }}</label>
                  <input v-model="x.imei" type="text" inputmode="numeric" maxlength="40" class="input w-48 py-1 font-mono" :placeholder="t('refunds.detail.newImei')" :disabled="!x.quantity" :aria-label="t('refunds.detail.newImei')" />
                </template>
                <template v-else>
                  <input v-model.number="x.quantity" type="number" min="0" :max="x.max" class="input w-20 py-1 text-end" :aria-label="x.name" />
                  <span class="text-xs text-gray-500">/ {{ x.max }}</span>
                </template>
                <span class="w-24 text-end tabular-nums">{{ money(x.unitCost * (x.quantity || 0)) }}</span>
              </div>
            </li>
          </ul>
          <p class="text-sm text-gray-500">{{ t('refunds.detail.replacementHint', { value: money(replaceValue) }) }}</p>
        </template>
        <p v-if="formError" class="text-sm text-danger-600" role="alert">{{ formError }}</p>
        <div class="flex justify-end gap-2">
          <button type="button" class="btn-secondary" :disabled="saving" @click="mode = ''">{{ t('common.cancel') }}</button>
          <button type="button" class="btn-primary" :disabled="saving" @click="settle">{{ t('common.save') }}</button>
        </div>
      </section>

      <section class="card overflow-hidden">
        <h2 class="border-b border-gray-100 px-5 py-3 font-semibold text-gray-900">{{ t('refunds.detail.items') }}</h2>
        <div class="overflow-x-auto">
          <table class="w-full min-w-[600px] text-sm">
            <thead class="bg-gray-50">
              <tr>
                <th class="px-4 py-3 text-start font-medium text-gray-500">{{ t('refunds.customerForm.product') }}</th>
                <th class="px-4 py-3 text-end font-medium text-gray-500">{{ t('refunds.supplierForm.qty') }}</th>
                <th class="px-4 py-3 text-end font-medium text-gray-500">{{ t('refunds.detail.unitCost') }}</th>
                <th class="px-4 py-3 text-end font-medium text-gray-500">{{ t('refunds.history.amount') }}</th>
                <th class="px-4 py-3 text-end font-medium text-gray-500">{{ t('refunds.detail.replacedQty') }}</th>
              </tr>
            </thead>
            <tbody class="divide-y divide-gray-100">
              <tr v-for="i in r.items" :key="i.id">
                <td class="px-4 py-2.5">
                  <p class="text-gray-900">{{ i.productName }}</p>
                  <RouterLink v-if="i.soldUnitId" :to="`/app/sold-units/${i.soldUnitId}/edit`" class="font-mono text-xs text-primary-600 hover:underline">{{ i.imei || t('refunds.detail.device') }}</RouterLink>
                </td>
                <td class="px-4 py-2.5 text-end tabular-nums">{{ i.quantity }}</td>
                <td class="px-4 py-2.5 text-end tabular-nums">{{ money(i.unitCost) }}</td>
                <td class="px-4 py-2.5 text-end tabular-nums">{{ money(i.total) }}</td>
                <td class="px-4 py-2.5 text-end tabular-nums">{{ i.replacedQuantity || '—' }}</td>
              </tr>
            </tbody>
          </table>
        </div>
        <div class="space-y-1 border-t border-gray-100 px-5 py-3 text-sm">
          <p>
            <span class="text-gray-500">{{ t('refunds.supplierForm.reason') }} :</span> <span class="text-gray-900">{{ r.reason }}</span>
          </p>
          <p v-if="r.notes" class="whitespace-pre-line text-gray-600">{{ r.notes }}</p>
          <p v-if="r.status === 'cancelled'" class="text-gray-500">{{ t('refunds.detail.cancelledOn', { date: formatDateTime(r.cancelledAt) }) }}<template v-if="r.cancelReason"> — {{ r.cancelReason }}</template></p>
        </div>
      </section>

      <section class="card overflow-hidden">
        <h2 class="border-b border-gray-100 px-5 py-3 font-semibold text-gray-900">{{ t('refunds.detail.trail') }}</h2>
        <ul class="divide-y divide-gray-100 text-sm">
          <li class="flex flex-wrap justify-between gap-2 px-5 py-3">
            <span>{{ t('refunds.detail.created', { n: r.items.reduce((s, i) => s + i.quantity, 0) }) }}</span>
            <span class="text-gray-500">{{ formatDateTime(r.createdAt) }}<template v-if="r.createdByName"> · {{ r.createdByName }}</template></span>
          </li>
          <li v-for="s in r.settlements" :key="s.id" class="flex flex-wrap justify-between gap-2 px-5 py-3">
            <span>
              <span class="font-medium">{{ t(`refunds.settlementKinds.${s.kind}`) }}</span> · <span class="tabular-nums">{{ money(s.amount) }}</span>
              <template v-if="s.method"> · {{ t(`refunds.methods.${s.method}`) }}</template>
              <template v-if="s.reference"> · <span class="font-mono">{{ s.reference }}</span></template>
            </span>
            <span class="text-gray-500">{{ formatDateTime(s.at) }}<template v-if="s.userName"> · {{ s.userName }}</template></span>
          </li>
        </ul>
      </section>
    </template>

    <ConfirmModal
      :show="cancelOpen"
      :title="t('refunds.detail.cancelTitle')"
      :message="t('refunds.detail.cancelText')"
      :confirm-text="t('refunds.detail.actions.cancel')"
      :cancel-text="t('common.back')"
      :loading="cancelling"
      @confirm="cancelReturn"
      @cancel="cancelOpen = false"
    />
    <Toast :show="toast.show" :message="toast.message" :type="toast.type" @close="toast.show = false" />
  </div>
</template>
