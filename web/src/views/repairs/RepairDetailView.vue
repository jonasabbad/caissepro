<script setup>
import { useMoney } from '@/composables/useMoney';
const money = useMoney();
import { intlLocale } from '@/i18n';
import { computed, ref, watch } from 'vue';
import QRCode from 'qrcode';
import { useRoute, useRouter } from 'vue-router';
import { useI18n } from 'vue-i18n';
import { useMutation, useQuery, useQueryClient } from '@tanstack/vue-query';
import {
  ArrowLeftIcon,
  ArrowPathIcon,
  ArrowUturnLeftIcon,
  ArrowTrendingUpIcon,
  BanknotesIcon,
  CheckCircleIcon,
  ClockIcon,
  CurrencyDollarIcon,
  DevicePhoneMobileIcon,
  PencilSquareIcon,
  PlayIcon,
  PlusIcon,
  PrinterIcon,
  QrCodeIcon,
  TrashIcon,
  TruckIcon,
  WrenchScrewdriverIcon,
  XCircleIcon,
} from '@heroicons/vue/24/outline';
import { repairersApi, repairsApi } from '@/api/repairs';
import { productsApi } from '@/api/products';
import { useAuthStore } from '@/stores/auth';
import { formatCurrency } from '@/utils/format';
import { printRepairLabel, repairReceiptProps, repairTrackingUrl } from '@/utils/repairPrint';
import { etaInputValue, etaOf, formatEta } from '@/utils/repairEta';
import EtaInput from '@/components/repairs/EtaInput.vue';
import FaultMultiSelect from '@/components/repairs/FaultMultiSelect.vue';
import { repairFaultsApi } from '@/api/repairFaults';
import { faultLabel } from '@/utils/repairFaults';
import { can } from '@/utils/permissions';
import { apiErrorMessage } from '@/api/http';
import { canDeleteRepair, canReopenRepair, localDay, refundableAmount, refundReceiptProps } from '@/utils/repairRefund';
import ConfirmModal from '@/components/ui/ConfirmModal.vue';
import Toast from '@/components/ui/Toast.vue';
import ReceiptModal from '@/components/pos/ReceiptModal.vue';

const route = useRoute();
const router = useRouter();
const { t } = useI18n();
const queryClient = useQueryClient();
const auth = useAuthStore();

const id = computed(() => route.params.id);
const { data: repair, isLoading } = useQuery({ queryKey: ['repair', id], queryFn: () => repairsApi.getById(id.value), enabled: computed(() => !!id.value) });
const unitId = computed(() => repair.value?.soldUnitId);
const { data: unitRepairs } = useQuery({
  queryKey: ['repairs-by-unit', unitId],
  queryFn: () => repairsApi.getBySoldUnit(unitId.value),
  enabled: computed(() => !!unitId.value),
});
const otherRepairs = computed(() => (unitRepairs.value || []).filter((r) => r.id !== id.value));

const toast = ref({ show: false, message: '', type: 'success' });
const notify = (message, type = 'success') => (toast.value = { show: true, message, type });
const refresh = () => {
  queryClient.invalidateQueries({ queryKey: ['repair', id.value] });
  queryClient.invalidateQueries({ queryKey: ['repairs'] });
};

const formatWhen = (d) => new Date(d).toLocaleDateString(intlLocale(), { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });
const STATUS = {
  pending: { cls: 'bg-amber-100 text-amber-700', icon: ClockIcon },
  in_progress: { cls: 'bg-blue-100 text-blue-700', icon: WrenchScrewdriverIcon },
  completed: { cls: 'bg-green-100 text-green-700', icon: CheckCircleIcon },
  delivered: { cls: 'bg-gray-100 text-gray-700', icon: TruckIcon },
  cancelled: { cls: 'bg-red-100 text-red-700', icon: XCircleIcon },
};
const closed = computed(() => repair.value?.status === 'cancelled' || repair.value?.status === 'delivered');
// Profit as computed by the server (lib/profit.ts): revenue − parts − technician − other, capitalized for stock devices.
const fin = computed(() => repair.value?.financials);
const margin = computed(() => fin.value?.profit ?? 0);
// Without the finance permission the server sends the parts, labour and other costs but not their total.
const costsOnly = computed(() => Number(fin.value?.partsCost || 0) + Number(fin.value?.laborCost || 0) + Number(fin.value?.otherCost || 0));
const marginPct = computed(() => (!fin.value?.revenue ? 0 : Math.round((margin.value / fin.value.revenue) * 100)));
const PAY_BADGE = { unpaid: 'bg-red-100 text-red-700', partial: 'bg-amber-100 text-amber-700', paid: 'bg-emerald-100 text-emerald-700' };

// Customer payments (deposit / balance).
const PAY_METHODS = ['cash', 'card', 'bank_transfer', 'check'];
const showPayment = ref(false);
const payment = ref({ amount: 0, method: 'cash', reference: '' });
const paymentError = ref('');
function openPayment() {
  // One requestId per opened form: sent twice (double click, slow network), the payment is recorded once.
  payment.value = { amount: fin.value?.amountDue || 0, method: 'cash', reference: '', requestId: crypto.randomUUID() };
  paymentError.value = '';
  showPayment.value = true;
}
const payMut = useMutation({
  mutationFn: () => repairsApi.addPayment(id.value, { ...payment.value, reference: payment.value.reference || undefined }),
  onSuccess: () => {
    refresh();
    showPayment.value = false;
    notify(t('repairs.payment.recorded'));
  },
  onError: (e) => (paymentError.value = e?.response?.data?.message || t('repairs.expenseError')),
});
function submitPayment() {
  paymentError.value = '';
  if (!payment.value.amount || payment.value.amount <= 0) return (paymentError.value = t('repairs.payment.invalidAmount'));
  if (payment.value.method !== 'cash' && !payment.value.reference.trim()) return (paymentError.value = t('repairs.payment.referenceRequired'));
  payMut.mutate();
}


const statusMut = useMutation({
  mutationFn: (s) => repairsApi.updateStatus(id.value, s),
  onSuccess: () => (refresh(), notify(t('repairs.statusUpdated'))),
  onError: (e) => notify(e?.response?.data?.message || t('repairs.statusUpdateError'), 'error'),
});
// An account locked for a seller takes repairs but does not cancel them (the server refuses it too).
const mayCancel = computed(() => !auth.sellerMode);
const actions = computed(() => (actionsFor.value || []).filter((a) => a.status !== 'cancelled' || mayCancel.value));
const actionsFor = computed(() => {
  switch (repair.value?.status) {
    case 'pending':
      return [
        { status: 'in_progress', key: 'startRepair', cls: 'btn-primary', icon: PlayIcon },
        { status: 'cancelled', key: 'cancel', cls: 'btn-ghost text-danger-600 hover:bg-danger-50', icon: XCircleIcon },
      ];
    case 'in_progress':
      return [
        { status: 'completed', key: 'markCompleted', cls: 'btn-success', icon: CheckCircleIcon },
        { status: 'cancelled', key: 'cancel', cls: 'btn-ghost text-danger-600 hover:bg-danger-50', icon: XCircleIcon },
      ];
    case 'completed':
      return [{ status: 'delivered', key: 'markDelivered', cls: 'btn-primary', icon: TruckIcon }];
    default:
      return [];
  }
});

// Expenses
const showExpense = ref(false);
const blankExpense = () => ({ description: '', amount: 0, type: 'part', productId: '', quantity: 1, repairerId: '', paidFromDrawer: false, requestId: crypto.randomUUID() });
const expense = ref(blankExpense());
const expenseError = ref('');
function openExpense() {
  expense.value = blankExpense();
  expense.value.repairerId = repair.value?.repairerId || '';
  expenseError.value = '';
  productSearch.value = '';
  showExpense.value = true;
}
const addExpense = useMutation({
  mutationFn: () => {
    const e = expense.value;
    const payload =
      e.type === 'stock_part'
        ? { type: 'stock_part', productId: e.productId, quantity: e.quantity, description: e.description || undefined, requestId: e.requestId }
        : { type: e.type, description: e.description, amount: e.amount, paidFromDrawer: e.paidFromDrawer, requestId: e.requestId, ...(e.type === 'labor' && e.repairerId && { repairerId: e.repairerId }) };
    return repairsApi.addExpense(id.value, payload);
  },
  onSuccess: () => {
    refresh();
    queryClient.invalidateQueries({ queryKey: ['repair-stock-parts'] });
    showExpense.value = false;
    notify(t('repairs.expenseAdded'));
  },
  onError: (err) => (expenseError.value = err?.response?.data?.message || t('repairs.expenseError')),
});
// Stock parts and technicians for the cost form.
const productSearch = ref('');
const { data: stockProducts } = useQuery({
  queryKey: ['repair-stock-parts', productSearch],
  queryFn: async () => (await productsApi.getAll({ query: productSearch.value || undefined, limit: 30 })).products,
  enabled: computed(() => showExpense.value && expense.value.type === 'stock_part'),
});
const { data: technicians } = useQuery({ queryKey: ['repairers-all'], queryFn: () => repairersApi.getAll(), enabled: computed(() => showExpense.value) });
const selectedPart = computed(() => (stockProducts.value || []).find((p) => p.id === expense.value.productId) || null);
function submitExpense() {
  expenseError.value = '';
  if (expense.value.type === 'stock_part' && !expense.value.productId) return (expenseError.value = t('repairs.expenseForm.choosePart'));
  addExpense.mutate();
}
const confirmExpense = ref(null);
const removeExpense = useMutation({
  mutationFn: (expenseId) => repairsApi.removeExpense(id.value, expenseId),
  onSuccess: () => (refresh(), notify(t('repairs.expenseDeleted'))),
  onError: (e) => notify(apiErrorMessage(e, t('repairs.expenseError')), 'error'),
});
function doRemoveExpense() {
  if (confirmExpense.value) removeExpense.mutate(confirmExpense.value);
  confirmExpense.value = null;
}

const confirmDelete = ref(false);
const deleteMut = useMutation({
  mutationFn: () => repairsApi.delete(id.value),
  onSuccess: () => {
    queryClient.invalidateQueries({ queryKey: ['repairs'] });
    router.push('/app/repairs');
  },
  // The server says why (paid → refund it; costs paid from the drawer → cancel it; no permission).
  onError: (e) => notify(apiErrorMessage(e, t('repairs.deleteError')), 'error'),
});
const mayDelete = computed(() => can(auth.currentUser, 'repairs', 'delete'));
const deletable = computed(() => canDeleteRepair(repair.value));

// Refunds: money given back on a completed, paid repair. The repair and its payments stay as they were.
const refundable = computed(() => refundableAmount(repair.value));
const mayRefund = computed(() => can(auth.currentUser, 'refunds', 'create') && refundable.value > 0);
const REFUND_BADGE = { partially_refunded: 'bg-amber-100 text-amber-700', refunded: 'bg-purple-100 text-purple-700' };
const showRefund = ref(false);
const refundForm = ref({});
const refundError = ref('');
const paidDay = computed(() => (repair.value?.realizedAt ? localDay(new Date(repair.value.realizedAt)) : undefined));
function openRefund() {
  // One requestId per opened form: sending it twice (double click, slow network) records one refund.
  refundForm.value = { amount: refundable.value, reason: '', date: localDay(), method: 'cash', reference: '', requestId: crypto.randomUUID() };
  refundError.value = '';
  showRefund.value = true;
}
const refundMut = useMutation({
  mutationFn: () => {
    const f = refundForm.value;
    return repairsApi.refund(id.value, { amount: f.amount, reason: f.reason.trim(), date: f.date, method: f.method, reference: f.reference.trim() || undefined, requestId: f.requestId });
  },
  onSuccess: (data) => {
    refresh();
    queryClient.invalidateQueries({ queryKey: ['refunds-summary'] });
    queryClient.invalidateQueries({ queryKey: ['refunds-history'] });
    showRefund.value = false;
    notify(t('repairs.refund.recorded'));
    if (data?.refund && data?.repair) printRefund(data.refund, data.repair);
  },
  onError: (e) => (refundError.value = apiErrorMessage(e, t('repairs.expenseError'))),
});
function submitRefund() {
  const f = refundForm.value;
  refundError.value = '';
  if (!f.amount || f.amount <= 0) return (refundError.value = t('repairs.refund.errors.amount'));
  if (f.amount > refundable.value + 0.001) return (refundError.value = t('repairs.refund.errors.tooHigh', { amount: formatCurrency(refundable.value) }));
  if (!f.reason.trim()) return (refundError.value = t('repairs.refund.errors.reason'));
  if (!f.date || f.date > localDay() || (paidDay.value && f.date < paidDay.value)) return (refundError.value = t('repairs.refund.errors.date'));
  refundMut.mutate();
}
const refundTicket = ref(null);
function printRefund(refund, r = repair.value) {
  refundTicket.value = refundReceiptProps(r, refund, auth.storeName);
}
const personName = (u) => (u ? `${u.firstName} ${u.lastName || ''}`.trim() : '');

// Reopening: the customer is back with the same problem → a new repair linked to this one.
const mayReopen = computed(() => can(auth.currentUser, 'repairs', 'create') && canReopenRepair(repair.value));
const showReopen = ref(false);
const reopenForm = ref({ fixedPrice: 0, notes: '' });
const reopenError = ref('');
function openReopen() {
  reopenForm.value = { fixedPrice: 0, notes: '' };
  reopenError.value = '';
  showReopen.value = true;
}
const reopenMut = useMutation({
  mutationFn: () => repairsApi.reopen(id.value, { fixedPrice: Number(reopenForm.value.fixedPrice) || 0, notes: reopenForm.value.notes.trim() || undefined }),
  onSuccess: (r) => {
    refresh();
    showReopen.value = false;
    notify(t('repairs.reopen.done'));
    router.push(`/app/repairs/${r.id}`);
  },
  onError: (e) => (reopenError.value = apiErrorMessage(e, t('repairs.expenseError'))),
});

// Inline edits
const editingPrice = ref(false);
const priceDraft = ref(undefined);
function startPrice() {
  priceDraft.value = Number(repair.value?.fixedPrice) || undefined;
  editingPrice.value = true;
}
const priceMut = useMutation({
  mutationFn: () => repairsApi.update(id.value, { fixedPrice: Number(priceDraft.value) || 0 }),
  onSuccess: () => {
    refresh();
    editingPrice.value = false;
    notify(t('repairs.priceUpdated'));
  },
  onError: (e) => notify(apiErrorMessage(e, t('repairs.expenseError')), 'error'),
});
// Reported problems (what the customer said), edited in place with the fault picker; apart from the diagnosis.
const editingFaults = ref(false);
const faultsDraft = ref([]);
const { data: faultCatalog, isLoading: faultsLoading } = useQuery({
  queryKey: ['repair-faults'],
  queryFn: () => repairFaultsApi.catalog(),
  enabled: editingFaults,
  staleTime: 60_000,
});
function startFaults() {
  faultsDraft.value = [...(repair.value?.reportedFaults || [])];
  editingFaults.value = true;
}
async function addCustomFault(name) {
  const f = await repairFaultsApi.addCustom(name);
  queryClient.invalidateQueries({ queryKey: ['repair-faults'] });
  return f;
}
const faultsMut = useMutation({
  mutationFn: () => repairsApi.update(id.value, { reportedFaultIds: faultsDraft.value.map((f) => f.id) }),
  onSuccess: () => {
    refresh();
    editingFaults.value = false;
    notify(t('repairFaults.settings.saved'));
  },
  onError: (e) => notify(apiErrorMessage(e, t('repairs.expenseError')), 'error'),
});
const editingDiag = ref(false);
const diagDraft = ref('');
function startDiag() {
  diagDraft.value = repair.value?.diagnosticNotes || '';
  editingDiag.value = true;
}
// ── Customer tracking: QR code of the public status page, estimated completion date ──
const trackingUrl = computed(() => (repair.value?.trackingToken ? repairTrackingUrl(repair.value) : ''));
const trackingQr = ref('');
watch(trackingUrl, async (u) => (trackingQr.value = u ? await QRCode.toDataURL(u, { width: 320, margin: 1 }).catch(() => '') : ''), { immediate: true });
const linkCopied = ref(false);
async function copyTrackingLink() {
  try {
    await navigator.clipboard.writeText(trackingUrl.value);
    linkCopied.value = true;
    setTimeout(() => (linkCopied.value = false), 2000);
  } catch {
    /* clipboard unavailable */
  }
}
const editingEta = ref(false);
const etaDraft = ref('');
function startEta() {
  etaDraft.value = etaInputValue(repair.value);
  editingEta.value = true;
}
const etaMut = useMutation({
  // A day, or a day and time, on the business's clock (the server reads it in the business's time zone).
  mutationFn: () => repairsApi.update(id.value, { estimatedCompletionAt: etaDraft.value || null }),
  onSuccess: () => {
    refresh();
    editingEta.value = false;
    notify(t('repairs.eta.updated'));
  },
  onError: (e) => notify(e?.response?.data?.message || t('repairs.expenseError'), 'error'),
});
const etaLabel = computed(() => formatEta(etaOf(repair.value), intlLocale(), { weekday: true }));
// Late as the server sees it on the business's clock: past the time, or past the day when only a day was given.
const etaLate = computed(() => !!etaOf(repair.value)?.late);

const diagMut = useMutation({
  mutationFn: () => repairsApi.update(id.value, { diagnosticNotes: diagDraft.value }),
  onSuccess: () => {
    queryClient.invalidateQueries({ queryKey: ['repair', id.value] });
    editingDiag.value = false;
    notify(t('repairs.diagnosticUpdated'));
  },
  onError: (e) => notify(apiErrorMessage(e, t('repairs.expenseError')), 'error'),
});

const showTicket = ref(false);
const ticketProps = computed(() => (repair.value ? repairReceiptProps(repair.value, auth.storeName) : null));
async function printLabel() {
  if (!repair.value) return;
  try {
    await printRepairLabel(repair.value, auth.storeName);
  } catch (e) {
    console.error('Label print failed:', e);
    notify(t('repairs.expenseError'), 'error');
  }
}
</script>

<template>
  <div class="max-w-7xl space-y-6">
    <div v-if="isLoading" class="card p-8 text-center">
      <div class="animate-spin rounded-full h-8 w-8 border-b-2 border-black mx-auto" />
      <p class="text-gray-500 mt-2">{{ t('common.loading') }}</p>
    </div>

    <template v-else-if="repair">
      <div class="flex flex-col lg:flex-row lg:items-center justify-between gap-4">
        <div class="flex items-center gap-4">
          <button class="p-2 hover:bg-gray-100 rounded-lg transition-colors" @click="router.push('/app/repairs')"><ArrowLeftIcon class="w-5 h-5 text-gray-600" /></button>
          <div>
            <div class="flex flex-wrap items-center gap-3">
              <h1 class="text-2xl font-bold text-gray-900">{{ repair.repairNumber }}</h1>
              <span :class="['badge text-sm inline-flex items-center gap-1', STATUS[repair.status]?.cls]">
                <component :is="STATUS[repair.status]?.icon" class="w-3.5 h-3.5" /> {{ t(`repairs.status.${repair.status}`) }}
              </span>
              <span v-if="repair.refundStatus" :class="['badge text-sm', REFUND_BADGE[repair.refundStatus]]">{{ t(`repairs.refundStatus.${repair.refundStatus}`) }}</span>
            </div>
            <p class="text-sm text-gray-500">{{ repair.customer?.firstName }} {{ repair.customer?.lastName || '' }} · {{ formatWhen(repair.receivedAt) }}</p>
            <p v-if="repair.reopenedFrom || repair.reopenedAs?.length" class="text-sm">
              <RouterLink v-if="repair.reopenedFrom" :to="`/app/repairs/${repair.reopenedFrom.id}`" class="text-primary-600 hover:underline">{{ t('repairs.reopen.from', { number: repair.reopenedFrom.repairNumber }) }}</RouterLink>
              <RouterLink v-for="x in repair.reopenedAs || []" :key="x.id" :to="`/app/repairs/${x.id}`" class="ms-2 text-primary-600 hover:underline">{{ t('repairs.reopen.as', { number: x.repairNumber }) }}</RouterLink>
            </p>
          </div>
        </div>
        <div class="flex flex-wrap items-center gap-2">
          <button class="btn-secondary inline-flex items-center gap-2" @click="showTicket = true"><PrinterIcon class="w-4 h-4" /> {{ t('common.print') }}</button>
          <button class="btn-secondary inline-flex items-center gap-2" @click="printLabel"><QrCodeIcon class="w-4 h-4" /> {{ t('repairs.printLabel') }}</button>
          <button v-if="mayRefund" type="button" class="btn-secondary inline-flex items-center gap-2 text-danger-700" @click="openRefund">
            <ArrowUturnLeftIcon class="w-4 h-4" /> {{ t('repairs.refund.button') }}
          </button>
          <button v-if="mayReopen" type="button" class="btn-secondary inline-flex items-center gap-2" @click="openReopen">
            <ArrowPathIcon class="w-4 h-4" /> {{ t('repairs.reopen.button') }}
          </button>
          <RouterLink v-if="!closed" :to="`/app/repairs/${repair.id}/edit`" class="btn-secondary inline-flex items-center gap-2">
            <PencilSquareIcon class="w-4 h-4" /> {{ t('common.edit') }}
          </RouterLink>
          <button
            v-for="a in actions"
            :key="a.status"
            :class="[a.cls, 'inline-flex items-center gap-2']"
            :disabled="statusMut.isPending.value"
            @click="statusMut.mutate(a.status)"
          >
            <component :is="a.icon" class="w-4 h-4" /> {{ t(`repairs.action.${a.key}`) }}
          </button>
        </div>
      </div>

      <div v-if="trackingUrl" class="card flex flex-col gap-4 p-4 sm:flex-row sm:items-center">
        <img v-if="trackingQr" :src="trackingQr" alt="QR" class="h-28 w-28 shrink-0 self-center rounded border" />
        <div class="min-w-0 flex-1">
          <h2 class="font-semibold text-gray-900">{{ t('repairs.tracking.title') }}</h2>
          <p class="mt-1 text-sm text-gray-500">{{ t('repairs.tracking.hint') }}</p>
          <p class="mt-2 truncate font-mono text-xs text-gray-500">{{ trackingUrl }}</p>
          <div class="mt-3 flex flex-wrap gap-2">
            <a :href="trackingUrl" target="_blank" rel="noopener" class="btn-secondary btn-sm">{{ t('repairs.tracking.open') }}</a>
            <button type="button" class="btn-secondary btn-sm" @click="copyTrackingLink">{{ linkCopied ? t('repairs.tracking.copied') : t('repairs.tracking.copy') }}</button>
            <button type="button" class="btn-primary btn-sm inline-flex items-center gap-1.5" @click="showTicket = true"><PrinterIcon class="h-4 w-4" /> {{ t('repairs.tracking.printTicket') }}</button>
          </div>
        </div>
      </div>

      <div class="grid grid-cols-1 md:grid-cols-3 gap-4">
        <div class="card p-4">
          <div class="flex items-center gap-3">
            <div class="w-10 h-10 rounded-full bg-gray-100 flex items-center justify-center shrink-0"><CurrencyDollarIcon class="w-5 h-5 text-gray-600" /></div>
            <div class="flex-1 min-w-0">
              <div class="flex items-center justify-between gap-2">
                <p class="text-sm text-gray-500">{{ t('repairs.fixedPrice') }}</p>
                <button v-if="!editingPrice && !closed && !repair.realizedAt" type="button" class="text-xs text-blue-600 hover:text-blue-800" @click="startPrice">
                  {{ Number(repair.fixedPrice) > 0 ? t('common.edit') : t('common.add') }}
                </button>
              </div>
              <div v-if="editingPrice" class="flex items-center gap-2 mt-1">
                <input v-model.number="priceDraft" type="number" step="0.01" min="0" class="input py-1 text-sm" :placeholder="t('repairs.priceNotSet')" />
                <button type="button" class="btn-sm btn-secondary" @click="editingPrice = false">{{ t('common.cancel') }}</button>
                <button type="button" class="btn-sm btn-primary" :disabled="priceMut.isPending.value" @click="priceMut.mutate()">
                  {{ priceMut.isPending.value ? t('common.saving') : t('common.save') }}
                </button>
              </div>
              <p v-else-if="Number(repair.fixedPrice) > 0" class="text-xl font-bold text-gray-900">{{ formatCurrency(repair.fixedPrice) }}</p>
              <p v-else class="text-xl font-bold text-gray-400">{{ t('repairs.priceNotSet') }}</p>
            </div>
          </div>
        </div>
        <div class="card p-4">
          <div class="flex items-center gap-3">
            <div class="w-10 h-10 rounded-full bg-gray-100 flex items-center justify-center"><BanknotesIcon class="w-5 h-5 text-gray-600" /></div>
            <div>
              <p class="text-sm text-gray-500">{{ t('repairs.totalCost') }}</p>
              <p class="text-xl font-bold text-gray-900">{{ formatCurrency(repair.totalCost ?? costsOnly) }}</p>
            </div>
          </div>
        </div>
        <div v-if="money" class="card p-4">
          <div class="flex items-center gap-3">
            <div :class="['w-10 h-10 rounded-full flex items-center justify-center', margin >= 0 ? 'bg-success-100' : 'bg-danger-100']">
              <ArrowTrendingUpIcon :class="['w-5 h-5', margin >= 0 ? 'text-success-600' : 'text-danger-600']" />
            </div>
            <div>
              <p class="text-sm text-gray-500">{{ t('repairs.profit.title') }}</p>
              <p :class="['text-xl font-bold', margin >= 0 ? 'text-success-600' : 'text-danger-600']">
                {{ formatCurrency(margin) }} <span class="text-sm font-normal">({{ marginPct }}%)</span>
              </p>
              <p :class="['text-xs', fin?.realized ? 'text-success-600' : 'text-gray-400']">{{ fin?.realized ? t('repairs.profit.realized') : t('repairs.profit.notRealized') }}</p>
            </div>
          </div>
        </div>
      </div>

      <!-- Payment and profit breakdown -->
      <div v-if="fin" class="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <div class="card p-5">
          <div class="flex items-center justify-between gap-3 mb-4">
            <div class="flex items-center gap-2">
              <h2 class="font-semibold text-gray-900">{{ t('repairs.payment.title') }}</h2>
              <span :class="['px-2 py-0.5 rounded text-xs font-medium', PAY_BADGE[repair.paymentStatus]]">{{ t(`repairs.payment.status.${repair.paymentStatus}`) }}</span>
            </div>
            <button v-if="repair.status !== 'cancelled' && fin.amountDue > 0 && fin.revenue > 0" class="btn-sm btn-primary inline-flex items-center gap-1.5" @click="openPayment">
              <BanknotesIcon class="w-4 h-4" /> {{ t('repairs.payment.collect') }}
            </button>
          </div>
          <div class="grid grid-cols-3 gap-3 text-sm mb-4">
            <div><p class="text-gray-500">{{ t('repairs.fixedPrice') }}</p><p class="font-semibold">{{ formatCurrency(fin.revenue) }}</p></div>
            <div><p class="text-gray-500">{{ t('repairs.payment.paid') }}</p><p class="font-semibold text-success-600">{{ formatCurrency(fin.amountPaid) }}</p></div>
            <div><p class="text-gray-500">{{ t('repairs.payment.due') }}</p><p :class="['font-semibold', fin.amountDue > 0 ? 'text-danger-600' : 'text-gray-900']">{{ formatCurrency(fin.amountDue) }}</p></div>
          </div>
          <div v-if="repair.payments?.length" class="space-y-2">
            <div v-for="p in repair.payments" :key="p.id" class="flex items-center justify-between p-2.5 bg-gray-50 rounded-lg text-sm">
              <div>
                <span class="font-medium text-gray-900">{{ t(`repairs.payment.methods.${p.method}`) }}</span>
                <span v-if="p.reference" class="text-xs text-gray-500"> · {{ p.reference }}</span>
                <p class="text-xs text-gray-500">{{ formatWhen(p.paidAt) }}</p>
              </div>
              <span class="font-medium">{{ formatCurrency(p.amount) }}</span>
            </div>
          </div>
          <p v-else class="text-sm text-gray-400">{{ t('repairs.payment.none') }}</p>
          <div v-if="repair.refunds?.length" class="mt-4 space-y-2">
            <h3 class="text-sm font-semibold text-gray-900">{{ t('repairs.refund.history') }}</h3>
            <div v-for="f in repair.refunds" :key="f.id" class="flex items-center justify-between gap-3 p-2.5 bg-danger-50 rounded-lg text-sm">
              <div class="min-w-0">
                <span class="font-mono text-xs text-gray-500">{{ f.refundNumber }}</span>
                <span class="font-medium text-gray-900"> · {{ t(`repairs.payment.methods.${f.method}`) }}</span>
                <span v-if="f.reference" class="text-xs text-gray-500"> · {{ f.reference }}</span>
                <p class="truncate text-xs text-gray-600" :title="f.reason">{{ f.reason }}</p>
                <p class="text-xs text-gray-500">{{ formatWhen(f.refundedAt) }}<template v-if="f.processedBy"> · {{ t('repairs.refund.by', { name: personName(f.processedBy) }) }}</template></p>
              </div>
              <div class="flex shrink-0 items-center gap-2">
                <span class="font-medium text-danger-700">{{ formatCurrency(f.amount, 'DH', '−') }}</span>
                <button type="button" class="p-1.5 text-gray-500 hover:text-gray-900" :title="t('repairs.refund.print')" :aria-label="t('repairs.refund.print')" @click="printRefund(f)"><PrinterIcon class="w-4 h-4" /></button>
              </div>
            </div>
          </div>
        </div>

        <div v-if="money" class="card p-5">
          <h2 class="font-semibold text-gray-900 mb-1">{{ t('repairs.profit.breakdown') }}</h2>
          <p class="text-xs text-gray-500 mb-4">{{ t('repairs.profit.formula') }}</p>
          <div class="space-y-2 text-sm">
            <div class="flex justify-between"><span class="text-gray-600">{{ t('repairs.profit.revenue') }}</span><span class="font-medium">{{ formatCurrency(fin.revenue) }}</span></div>
            <div class="flex justify-between"><span class="text-gray-600">{{ t('repairs.profit.parts') }}</span><span class="text-danger-600">{{ formatCurrency(fin.partsCost, 'DH', '−') }}</span></div>
            <div class="flex justify-between border-t border-gray-100 pt-2"><span class="text-gray-700">{{ t('repairs.profit.gross') }}</span><span class="font-medium">{{ formatCurrency(fin.grossProfit) }}</span></div>
            <div class="flex justify-between"><span class="text-gray-600">{{ t('repairs.profit.labor') }}</span><span class="text-danger-600">{{ formatCurrency(fin.laborCost, 'DH', '−') }}</span></div>
            <div class="flex justify-between"><span class="text-gray-600">{{ t('repairs.profit.other') }}</span><span class="text-danger-600">{{ formatCurrency(fin.otherCost, 'DH', '−') }}</span></div>
            <div :class="['flex justify-between border-t border-gray-200 pt-2 font-bold', fin.profit >= 0 ? 'text-success-700' : 'text-danger-700']">
              <span>{{ t('repairs.profit.net') }}</span><span>{{ formatCurrency(fin.profit) }}</span>
            </div>
          </div>
          <p v-if="fin.costsCapitalized" class="mt-3 text-xs text-blue-700 bg-blue-50 rounded-lg p-2.5">
            {{ t('repairs.profit.capitalized', { amount: formatCurrency(fin.capitalizedCost) }) }}
          </p>
        </div>
      </div>

      <div class="card p-5">
        <h2 class="font-semibold text-gray-900 mb-4">{{ t('repairs.repairInfo') }}</h2>
        <div class="grid grid-cols-1 sm:grid-cols-2 gap-4 text-sm">
          <div v-if="repair.customer">
            <span class="text-gray-500">{{ t('repairs.form.client') }}</span>
            <RouterLink :to="`/app/customers/${repair.customer.id}`" class="block mt-0.5 hover:text-primary-600">
              <p class="font-medium text-gray-900">{{ repair.customer.firstName }} {{ repair.customer.lastName || '' }}</p>
              <p v-if="repair.customer.phone" class="text-gray-500">{{ repair.customer.phone }}</p>
            </RouterLink>
          </div>
          <div v-if="repair.repairer">
            <span class="text-gray-500">{{ t('repairs.form.repairer') }}</span>
            <p class="font-medium text-gray-900 mt-0.5">{{ repair.repairer.name }}</p>
            <p v-if="repair.repairer.phone" class="text-gray-500">{{ repair.repairer.phone }}</p>
          </div>
          <div class="sm:col-span-2">
            <span class="text-gray-500">{{ t('repairs.form.deviceDescription') }}</span>
            <p class="font-medium text-gray-900 mt-0.5">{{ repair.deviceDescription }}</p>
          </div>
          <div v-if="repair.soldUnit" class="sm:col-span-2">
            <span class="text-gray-500">{{ t('repairs.form.linkedUnit') }}</span>
            <RouterLink
              :to="`/app/sold-units/${repair.soldUnit.id}/edit`"
              class="flex items-center gap-2 mt-1 p-2 bg-blue-50 border border-blue-200 rounded-lg hover:bg-blue-100 transition-colors w-fit"
            >
              <DevicePhoneMobileIcon class="w-4 h-4 text-blue-600" />
              <span class="font-medium text-blue-900">{{ repair.soldUnit.brand }} {{ repair.soldUnit.model }}</span>
              <span v-if="repair.soldUnit.ref" class="text-blue-600 text-xs">({{ repair.soldUnit.ref }})</span>
            </RouterLink>
          </div>
          <div class="sm:col-span-2">
            <div class="flex items-center justify-between">
              <span class="text-gray-500">{{ t('repairFaults.label') }}</span>
              <button v-if="!editingFaults && !closed" type="button" class="text-xs text-blue-600 hover:text-blue-800" @click="startFaults">
                {{ repair.reportedFaults?.length ? t('common.edit') : t('common.add') }}
              </button>
            </div>
            <div v-if="editingFaults" class="mt-1 space-y-2">
              <FaultMultiSelect id="detail-faults" v-model="faultsDraft" :categories="faultCatalog || []" :loading="faultsLoading" :add-custom="addCustomFault" />
              <div class="flex justify-end gap-2">
                <button type="button" class="btn-sm btn-secondary" @click="editingFaults = false">{{ t('common.cancel') }}</button>
                <button type="button" class="btn-sm btn-primary" :disabled="faultsMut.isPending.value" @click="faultsMut.mutate()">
                  {{ faultsMut.isPending.value ? t('common.saving') : t('common.save') }}
                </button>
              </div>
            </div>
            <ul v-else-if="repair.reportedFaults?.length" class="mt-1 flex flex-wrap gap-1.5">
              <li v-for="f in repair.reportedFaults" :key="f.id" class="rounded-full bg-gray-100 px-3 py-1 text-sm text-gray-800">{{ faultLabel(f) }}</li>
            </ul>
            <p v-else class="text-gray-400 mt-0.5 italic">{{ t('repairFaults.none') }}</p>
          </div>
          <div class="sm:col-span-2">
            <div class="flex items-center justify-between">
              <span class="text-gray-500">{{ t('repairs.form.diagnosticNotes') }}</span>
              <button v-if="!editingDiag && !closed" type="button" class="text-xs text-blue-600 hover:text-blue-800" @click="startDiag">
                {{ repair.diagnosticNotes ? t('common.edit') : t('common.add') }}
              </button>
            </div>
            <div v-if="editingDiag" class="mt-1 space-y-2">
              <textarea v-model="diagDraft" class="input w-full" rows="3" :placeholder="t('repairs.form.diagnosticPlaceholder')" />
              <div class="flex justify-end gap-2">
                <button type="button" class="btn-sm btn-secondary" @click="editingDiag = false">{{ t('common.cancel') }}</button>
                <button type="button" class="btn-sm btn-primary" :disabled="diagMut.isPending.value" @click="diagMut.mutate()">
                  {{ diagMut.isPending.value ? t('common.saving') : t('common.save') }}
                </button>
              </div>
            </div>
            <p v-else-if="repair.diagnosticNotes" class="text-gray-900 mt-0.5 whitespace-pre-line">{{ repair.diagnosticNotes }}</p>
            <p v-else class="text-gray-400 mt-0.5 italic">{{ t('repairs.noDiagnosticNotes') }}</p>
          </div>
          <div v-if="repair.notes" class="sm:col-span-2">
            <span class="text-gray-500">{{ t('repairs.form.notes') }}</span>
            <p class="text-gray-900 mt-0.5">{{ repair.notes }}</p>
          </div>
          <div v-if="!repair.completedAt && repair.status !== 'cancelled'">
            <div class="flex items-center justify-between">
              <span class="text-gray-500">{{ t('repairs.eta.label') }}</span>
              <button v-if="!editingEta" type="button" class="text-xs text-blue-600 hover:text-blue-800" @click="startEta">
                {{ repair.estimatedCompletionAt ? t('common.edit') : t('common.add') }}
              </button>
            </div>
            <div v-if="editingEta" class="mt-1 flex flex-wrap items-center gap-2">
              <EtaInput v-model="etaDraft" compact />
              <button type="button" class="btn-sm btn-secondary" @click="editingEta = false">{{ t('common.cancel') }}</button>
              <button type="button" class="btn-sm btn-primary" :disabled="etaMut.isPending.value" @click="etaMut.mutate()">{{ t('common.save') }}</button>
            </div>
            <p v-else :class="['mt-0.5', repair.estimatedCompletionAt ? 'text-gray-900' : 'text-gray-400 italic']">
              {{ etaLabel || t('repairs.eta.none') }}
              <span v-if="etaLate" class="ms-1 rounded bg-red-100 px-1.5 py-0.5 text-xs font-medium text-red-700">{{ t('repairs.eta.late') }}</span>
            </p>
          </div>
          <div v-if="repair.completedAt">
            <span class="text-gray-500">{{ t('repairs.completedAt') }}</span>
            <p class="text-gray-900 mt-0.5">{{ formatWhen(repair.completedAt) }}</p>
          </div>
          <div v-if="repair.deliveredAt">
            <span class="text-gray-500">{{ t('repairs.deliveredAt') }}</span>
            <p class="text-gray-900 mt-0.5">{{ formatWhen(repair.deliveredAt) }}</p>
          </div>
        </div>
      </div>

      <div class="card overflow-hidden">
        <div class="flex items-center justify-between px-5 py-4 border-b border-gray-100">
          <div class="flex items-center gap-2">
            <h2 class="font-semibold text-gray-900">{{ t('repairs.expenses') }}</h2>
            <span class="text-sm text-gray-500">({{ repair.expenses?.length || 0 }})</span>
          </div>
          <button v-if="!closed" class="btn-sm btn-primary inline-flex items-center gap-1.5" @click="openExpense"><PlusIcon class="w-4 h-4" /> {{ t('repairs.addExpense') }}</button>
        </div>
        <div v-if="repair.expenses?.length" class="divide-y divide-gray-100">
          <div v-for="e in repair.expenses" :key="e.id" class="flex items-center gap-4 px-5 py-3">
            <div class="flex-1 min-w-0">
              <p class="font-medium text-gray-900">
                {{ e.description }}<span v-if="e.type === 'stock_part' && e.quantity" class="text-gray-500 font-normal"> × {{ e.quantity }}</span>
              </p>
              <p class="text-xs text-gray-500">
                {{ t(`repairs.expenseType.${e.type}`) }}
                <template v-if="e.type === 'stock_part' && e.unitCost"> · {{ formatCurrency(e.unitCost) }} / {{ t('repairs.expenseForm.piece') }}</template>
                <template v-if="e.repairer"> · {{ e.repairer.name }}</template>
                <template v-if="e.paidFromDrawer"> · {{ t('repairs.expenseForm.fromDrawer') }}</template>
                · {{ formatWhen(e.createdAt) }}
              </p>
            </div>
            <p class="font-medium text-gray-900 whitespace-nowrap">{{ formatCurrency(e.amount) }}</p>
            <button v-if="!closed" class="p-1.5 text-gray-400 hover:text-danger-600 transition-colors" @click="confirmExpense = e.id"><TrashIcon class="w-4 h-4" /></button>
          </div>
        </div>
        <div v-else class="px-5 py-8 text-center text-gray-500 text-sm"><p>{{ t('repairs.noExpenses') }}</p></div>
      </div>

      <div v-if="otherRepairs.length" class="card overflow-hidden">
        <div class="flex items-center gap-2 px-5 py-4 border-b border-gray-100">
          <ClockIcon class="w-5 h-5 text-gray-500" />
          <h2 class="font-semibold text-gray-900">{{ t('repairs.repairHistory') }}</h2>
          <span class="text-sm text-gray-500">({{ otherRepairs.length }})</span>
        </div>
        <div class="divide-y divide-gray-100">
          <RouterLink v-for="r in otherRepairs" :key="r.id" :to="`/app/repairs/${r.id}`" class="flex items-center justify-between px-5 py-3 hover:bg-gray-50 transition-colors">
            <div>
              <p class="font-medium text-gray-900">{{ r.deviceDescription }}</p>
              <p class="text-xs text-gray-500">{{ r.repairNumber }} · {{ formatWhen(r.receivedAt) }}<template v-if="r.deliveredAt"> → {{ formatWhen(r.deliveredAt) }}</template></p>
            </div>
            <div class="flex items-center gap-3">
              <span class="text-sm font-medium text-gray-900">{{ formatCurrency(r.fixedPrice) }}</span>
              <span :class="['text-xs px-2 py-1 rounded-full', STATUS[r.status]?.cls]">{{ t(`repairs.status.${r.status}`) }}</span>
            </div>
          </RouterLink>
        </div>
      </div>

      <div v-if="mayDelete" class="flex justify-end">
        <button v-if="deletable" class="btn-ghost text-danger-600 hover:bg-danger-50 inline-flex items-center gap-2" @click="confirmDelete = true">
          <TrashIcon class="w-4 h-4" /> {{ t('repairs.deleteRepair') }}
        </button>
        <p v-else class="text-xs text-gray-500">{{ Number(repair.amountPaid) > 0 ? t('repairs.deletePaidHint') : t('repairs.deleteCashHint') }}</p>
      </div>
    </template>

    <Teleport to="body">
      <div v-if="showExpense" class="modal-overlay" @click.self="showExpense = false">
        <div class="modal-content max-w-md">
          <div class="modal-header"><h3 class="text-lg font-bold text-gray-900">{{ t('repairs.addExpense') }}</h3></div>
          <form @submit.prevent="submitExpense">
            <div class="modal-body space-y-4">
              <div v-if="expenseError" class="bg-danger-50 border border-danger-200 rounded-lg p-3 text-sm text-danger-700">{{ expenseError }}</div>
              <div>
                <label class="label">{{ t('repairs.expenseForm.type') }}</label>
                <div class="grid grid-cols-2 gap-2">
                  <button
                    v-for="ty in ['stock_part', 'part', 'labor', 'other']"
                    :key="ty"
                    type="button"
                    :class="['p-2.5 rounded-lg border text-sm text-start', expense.type === ty ? 'border-black bg-gray-100 font-medium' : 'border-gray-200 hover:border-gray-300']"
                    @click="expense.type = ty"
                  >
                    {{ t(`repairs.expenseType.${ty}`) }}
                  </button>
                </div>
              </div>

              <template v-if="expense.type === 'stock_part'">
                <div>
                  <label class="label">{{ t('repairs.expenseForm.part') }}</label>
                  <input v-model="productSearch" type="text" class="input mb-2" :placeholder="t('repairs.expenseForm.searchPart')" />
                  <select v-model="expense.productId" class="input" size="5">
                    <option v-for="p in stockProducts || []" :key="p.id" :value="p.id" :disabled="p.stockQuantity <= 0">
                      {{ p.name }} — {{ t('repairs.expenseForm.inStock', { n: p.stockQuantity }) }}<template v-if="money"> · {{ formatCurrency(p.costPrice) }}</template>
                    </option>
                  </select>
                </div>
                <div :class="['grid gap-3', money ? 'grid-cols-2' : 'grid-cols-1']">
                  <div>
                    <label class="label">{{ t('repairs.expenseForm.quantity') }}</label>
                    <input v-model.number="expense.quantity" type="number" min="1" :max="selectedPart?.stockQuantity" class="input" />
                  </div>
                  <div v-if="money">
                    <label class="label">{{ t('repairs.expenseForm.cost') }}</label>
                    <p class="input bg-gray-50">{{ formatCurrency((Number(selectedPart?.costPrice) || 0) * (expense.quantity || 0)) }}</p>
                  </div>
                </div>
                <p class="text-xs text-gray-500">{{ t('repairs.expenseForm.stockHint') }}</p>
              </template>

              <template v-else>
                <div>
                  <label class="label">{{ t('repairs.expenseForm.description') }}</label>
                  <input v-model="expense.description" type="text" class="input" required maxlength="255" />
                </div>
                <div>
                  <label class="label">{{ t('repairs.expenseForm.amount') }}</label>
                  <div class="relative">
                    <input v-model.number="expense.amount" type="number" step="0.01" min="0" class="input pe-10" required />
                    <span class="absolute end-3 top-1/2 -translate-y-1/2 text-gray-500">DH</span>
                  </div>
                </div>
                <div v-if="expense.type === 'labor'">
                  <label class="label">{{ t('repairs.form.repairer') }}</label>
                  <select v-model="expense.repairerId" class="input">
                    <option value="">{{ t('reports.workshop') }}</option>
                    <option v-for="r in technicians || []" :key="r.id" :value="r.id">{{ r.name }}</option>
                  </select>
                </div>
                <label class="flex items-start gap-2 text-sm cursor-pointer">
                  <input v-model="expense.paidFromDrawer" type="checkbox" class="mt-0.5 rounded" />
                  <span>{{ t('repairs.expenseForm.paidFromDrawer') }}</span>
                </label>
              </template>
            </div>
            <div class="modal-footer">
              <button type="button" class="btn-secondary" @click="showExpense = false">{{ t('common.cancel') }}</button>
              <button type="submit" class="btn-primary" :disabled="addExpense.isPending.value">{{ addExpense.isPending.value ? t('common.saving') : t('common.save') }}</button>
            </div>
          </form>
        </div>
      </div>
    </Teleport>

    <Teleport to="body">
      <div v-if="showPayment" class="modal-overlay" @click.self="showPayment = false">
        <div class="modal-content max-w-md">
          <div class="modal-header"><h3 class="text-lg font-bold text-gray-900">{{ t('repairs.payment.collect') }}</h3></div>
          <form @submit.prevent="submitPayment">
            <div class="modal-body space-y-4">
              <div v-if="paymentError" class="bg-danger-50 border border-danger-200 rounded-lg p-3 text-sm text-danger-700">{{ paymentError }}</div>
              <div class="bg-gray-50 rounded-lg p-3 text-sm space-y-1">
                <div class="flex justify-between"><span class="text-gray-500">{{ t('repairs.fixedPrice') }}</span><span>{{ formatCurrency(fin?.revenue) }}</span></div>
                <div class="flex justify-between"><span class="text-gray-500">{{ t('repairs.payment.paid') }}</span><span>{{ formatCurrency(fin?.amountPaid) }}</span></div>
                <div class="flex justify-between font-semibold"><span>{{ t('repairs.payment.due') }}</span><span class="text-danger-600">{{ formatCurrency(fin?.amountDue) }}</span></div>
              </div>
              <div>
                <label class="label">{{ t('repairs.expenseForm.amount') }}</label>
                <div class="relative">
                  <input v-model.number="payment.amount" type="number" step="0.01" min="0.01" :max="fin?.amountDue" class="input text-lg font-bold pe-10" />
                  <span class="absolute end-3 top-1/2 -translate-y-1/2 text-gray-500">DH</span>
                </div>
              </div>
              <div>
                <label class="label">{{ t('payment.method') }}</label>
                <div class="grid grid-cols-2 gap-2">
                  <button
                    v-for="m in PAY_METHODS"
                    :key="m"
                    type="button"
                    :class="['p-2.5 rounded-lg border text-sm', payment.method === m ? 'border-black bg-gray-100 font-medium' : 'border-gray-200 hover:border-gray-300']"
                    @click="payment.method = m"
                  >
                    {{ t(`repairs.payment.methods.${m}`) }}
                  </button>
                </div>
              </div>
              <div v-if="payment.method !== 'cash'">
                <label class="label">{{ t('repairs.payment.reference') }} *</label>
                <input v-model="payment.reference" type="text" class="input" />
              </div>
              <p class="text-xs text-gray-500">{{ t('repairs.payment.hint') }}</p>
            </div>
            <div class="modal-footer">
              <button type="button" class="btn-secondary" @click="showPayment = false">{{ t('common.cancel') }}</button>
              <button type="submit" class="btn-primary" :disabled="payMut.isPending.value">{{ payMut.isPending.value ? t('common.saving') : t('repairs.payment.confirm') }}</button>
            </div>
          </form>
        </div>
      </div>
    </Teleport>

    <Teleport to="body">
      <div v-if="showRefund" class="modal-overlay" @click.self="showRefund = false">
        <div class="modal-content max-w-md">
          <div class="modal-header"><h3 class="text-lg font-bold text-gray-900">{{ t('repairs.refund.title') }} · {{ repair?.repairNumber }}</h3></div>
          <form @submit.prevent="submitRefund">
            <div class="modal-body space-y-4">
              <div v-if="refundError" class="bg-danger-50 border border-danger-200 rounded-lg p-3 text-sm text-danger-700" role="alert">{{ refundError }}</div>
              <div class="bg-gray-50 rounded-lg p-3 text-sm space-y-1">
                <div class="flex justify-between"><span class="text-gray-500">{{ t('repairs.refund.paid') }}</span><span>{{ formatCurrency(repair?.amountPaid) }}</span></div>
                <div class="flex justify-between"><span class="text-gray-500">{{ t('repairs.refund.refunded') }}</span><span>{{ formatCurrency(repair?.amountRefunded || 0) }}</span></div>
                <div class="flex justify-between font-semibold"><span>{{ t('repairs.refund.left') }}</span><span>{{ formatCurrency(refundable) }}</span></div>
              </div>
              <div>
                <label class="label" for="rr-amount">{{ t('repairs.refund.amount') }}</label>
                <div class="flex gap-2">
                  <input id="rr-amount" v-model.number="refundForm.amount" type="number" step="0.01" min="0.01" :max="refundable" class="input text-lg font-bold" />
                  <button type="button" class="btn-secondary" @click="refundForm.amount = refundable">{{ t('repairs.refund.full') }}</button>
                </div>
              </div>
              <div>
                <label class="label" for="rr-reason">{{ t('repairs.refund.reason') }} *</label>
                <input id="rr-reason" v-model="refundForm.reason" type="text" maxlength="500" class="input" :placeholder="t('repairs.refund.reasonPlaceholder')" />
              </div>
              <div>
                <label class="label" for="rr-date">{{ t('repairs.refund.date') }}</label>
                <input id="rr-date" v-model="refundForm.date" type="date" class="input" :min="paidDay" :max="localDay()" />
                <p class="mt-1 text-xs text-gray-500">{{ t('repairs.refund.dateHint') }}</p>
              </div>
              <div>
                <label class="label">{{ t('repairs.refund.method') }}</label>
                <div class="grid grid-cols-2 gap-2">
                  <button
                    v-for="m in PAY_METHODS"
                    :key="m"
                    type="button"
                    :class="['p-2.5 rounded-lg border text-sm', refundForm.method === m ? 'border-black bg-gray-100 font-medium' : 'border-gray-200 hover:border-gray-300']"
                    :aria-pressed="refundForm.method === m"
                    @click="refundForm.method = m"
                  >
                    {{ t(`repairs.payment.methods.${m}`) }}
                  </button>
                </div>
                <p class="mt-1 text-xs text-gray-500">{{ refundForm.method === 'cash' ? t('repairs.refund.cashHint') : t('repairs.refund.otherHint') }}</p>
              </div>
              <div v-if="refundForm.method !== 'cash'">
                <label class="label" for="rr-ref">{{ t('repairs.refund.reference') }}</label>
                <input id="rr-ref" v-model="refundForm.reference" type="text" maxlength="100" class="input" />
              </div>
              <p class="text-xs text-gray-500">{{ t('repairs.refund.keepsHistory') }}</p>
            </div>
            <div class="modal-footer">
              <button type="button" class="btn-secondary" @click="showRefund = false">{{ t('common.cancel') }}</button>
              <button type="submit" class="btn-danger" :disabled="refundMut.isPending.value">{{ refundMut.isPending.value ? t('common.saving') : t('repairs.refund.confirm') }}</button>
            </div>
          </form>
        </div>
      </div>
    </Teleport>

    <Teleport to="body">
      <div v-if="showReopen" class="modal-overlay" @click.self="showReopen = false">
        <div class="modal-content max-w-md">
          <div class="modal-header"><h3 class="text-lg font-bold text-gray-900">{{ t('repairs.reopen.title') }} · {{ repair?.repairNumber }}</h3></div>
          <form @submit.prevent="reopenMut.mutate()">
            <div class="modal-body space-y-4">
              <div v-if="reopenError" class="bg-danger-50 border border-danger-200 rounded-lg p-3 text-sm text-danger-700" role="alert">{{ reopenError }}</div>
              <p class="text-sm text-gray-600">{{ t('repairs.reopen.text') }}</p>
              <div>
                <label class="label" for="ro-price">{{ t('repairs.reopen.price') }}</label>
                <input id="ro-price" v-model.number="reopenForm.fixedPrice" type="number" step="0.01" min="0" class="input" />
                <p class="mt-1 text-xs text-gray-500">{{ t('repairs.reopen.priceHint') }}</p>
              </div>
              <div>
                <label class="label" for="ro-notes">{{ t('repairs.reopen.notes') }}</label>
                <textarea id="ro-notes" v-model="reopenForm.notes" rows="3" maxlength="2000" class="input" />
              </div>
            </div>
            <div class="modal-footer">
              <button type="button" class="btn-secondary" @click="showReopen = false">{{ t('common.cancel') }}</button>
              <button type="submit" class="btn-primary" :disabled="reopenMut.isPending.value">{{ reopenMut.isPending.value ? t('common.saving') : t('repairs.reopen.confirm') }}</button>
            </div>
          </form>
        </div>
      </div>
    </Teleport>

    <ConfirmModal
      :show="!!confirmExpense"
      :title="t('common.confirm')"
      :message="t('repairs.confirmDeleteExpense')"
      :confirm-text="t('common.confirm')"
      :cancel-text="t('common.cancel')"
      type="danger"
      @confirm="doRemoveExpense"
      @cancel="confirmExpense = null"
    />
    <ConfirmModal
      :show="confirmDelete"
      :title="t('common.confirm')"
      :message="t('repairs.confirmDeleteRepair')"
      :confirm-text="t('common.confirm')"
      :cancel-text="t('common.cancel')"
      type="danger"
      @confirm="(confirmDelete = false), deleteMut.mutate()"
      @cancel="confirmDelete = false"
    />
    <Toast :show="toast.show" :message="toast.message" :type="toast.type" @close="toast.show = false" />
    <ReceiptModal v-if="ticketProps" v-bind="ticketProps" :is-open="showTicket" @close="showTicket = false" />
    <ReceiptModal v-if="refundTicket" v-bind="refundTicket" :is-open="!!refundTicket" @close="refundTicket = null" />
  </div>
</template>
