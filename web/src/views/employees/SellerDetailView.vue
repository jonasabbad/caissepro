<script setup>
import { computed, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { useRoute, useRouter } from 'vue-router';
import { keepPreviousData, useQuery, useQueryClient } from '@tanstack/vue-query';
import { ArrowLeftIcon, CheckCircleIcon, EnvelopeIcon, KeyIcon, NoSymbolIcon, PencilSquareIcon, ShieldCheckIcon, TrashIcon, UserPlusIcon } from '@heroicons/vue/24/outline';
import { generatePassword, sellersApi } from '@/api/sellers';
import { apiErrorMessage } from '@/api/http';
import { useAuthStore } from '@/stores/auth';
import { can, PERMISSION_ACTIONS } from '@/utils/permissions';
import { formatCurrency, formatDateTime } from '@/utils/format';
import { PNL_PRESETS, presetRange } from '@/utils/pnlPeriod';
import ConfirmModal from '@/components/ui/ConfirmModal.vue';
import Toast from '@/components/ui/Toast.vue';
import SellerFormModal from '@/components/sellers/SellerFormModal.vue';

/** One seller: details, their login (email, password, status, role, permissions) and their activity. */
const { t } = useI18n();
const route = useRoute();
const router = useRouter();
const qc = useQueryClient();
const auth = useAuthStore();
const id = computed(() => String(route.params.id));
const money = (v) => formatCurrency(v);

const preset = ref('thisMonth');
const range = computed(() => presetRange(preset.value));
const { data, isLoading, error, isFetching } = useQuery({
  queryKey: ['seller', id, range],
  queryFn: () => sellersApi.get(id.value, { dateFrom: range.value.from, dateTo: range.value.to }),
  placeholderData: keepPreviousData,
});
const s = computed(() => data.value?.seller);
const act = computed(() => data.value?.activity);
const owner = computed(() => !!data.value?.canManageAccounts);
// A login is the owner's to change — never the owner's own account, nor anyone's own permissions.
const manageable = computed(() => owner.value && !!s.value?.account && !s.value.isOwner && !s.value.isSelf);

const toast = ref({ show: false, message: '', type: 'success' });
const notify = (message, type = 'success') => (toast.value = { show: true, message, type });
const refresh = () => {
  qc.invalidateQueries({ queryKey: ['seller'] });
  qc.invalidateQueries({ queryKey: ['sellers'] });
  qc.invalidateQueries({ queryKey: ['employees'] });
};
async function run(fn, success) {
  busy.value = true;
  try {
    const r = await fn();
    if (success) notify(success);
    refresh();
    return r;
  } catch (e) {
    notify(apiErrorMessage(e), 'error');
    throw e;
  } finally {
    busy.value = false;
  }
}
const busy = ref(false);

// ── Edit ──
const editOpen = ref(false);
function onSaved() {
  editOpen.value = false;
  refresh();
  notify(t('sellers.toast.updated'));
}

// ── Email / password / account (small dialogs) ──
const dialog = ref(''); // email | password | account
const dEmail = ref('');
const dPassword = ref('');
const dRole = ref('cashier');
const dError = ref('');
function open(kind) {
  dialog.value = kind;
  dEmail.value = kind === 'email' ? (s.value.account?.email ?? '') : '';
  dPassword.value = '';
  dRole.value = 'cashier';
  dError.value = '';
}
async function submitDialog() {
  dError.value = '';
  if ((dialog.value === 'email' || dialog.value === 'account') && !/^\S+@\S+\.\S+$/.test(dEmail.value.trim())) return (dError.value = t('sellers.errors.email'));
  if ((dialog.value === 'password' || dialog.value === 'account') && dPassword.value.length < 10) return (dError.value = t('sellers.errors.password'));
  busy.value = true;
  try {
    if (dialog.value === 'email') await sellersApi.changeEmail(s.value.id, dEmail.value.trim());
    else if (dialog.value === 'password') await sellersApi.changePassword(s.value.id, dPassword.value);
    else await sellersApi.createAccount(s.value.id, { email: dEmail.value.trim(), password: dPassword.value, role: dRole.value });
    notify(t(`sellers.toast.${dialog.value}`));
    dialog.value = '';
    refresh();
  } catch (e) {
    dError.value = apiErrorMessage(e);
  } finally {
    busy.value = false;
  }
}

// ── Status / delete ──
const confirmStatus = ref(false);
const confirmDelete = ref(false);
async function toggleStatus() {
  await run(() => sellersApi.setStatus(s.value.id, !s.value.isActive), s.value.isActive ? t('sellers.toast.deactivated') : t('sellers.toast.activated')).catch(() => {});
  confirmStatus.value = false;
}
async function doDelete() {
  try {
    const r = await run(() => sellersApi.remove(s.value.id));
    confirmDelete.value = false;
    if (r.deleted) router.push('/app/employees');
    else notify(t('sellers.toast.keptDeactivated', { n: r.transactions }), 'info');
  } catch {
    confirmDelete.value = false;
  }
}

// ── Permissions ──
const { data: model } = useQuery({ queryKey: ['seller-permission-model'], queryFn: () => sellersApi.permissionModel(), enabled: computed(() => !!s.value?.account) });
const grid = ref({});
const dirty = ref(false);
watch(
  () => s.value?.account?.permissions,
  (p) => {
    grid.value = JSON.parse(JSON.stringify(p || {}));
    dirty.value = false;
  },
  { immediate: true },
);
const ceiling = computed(() => model.value?.ceilings?.[s.value?.account?.role === 'manager' ? 'manager' : 'cashier'] ?? {});
const applies = (m, a) => !!model.value?.moduleActions?.[m]?.includes(a);
const allowedByRole = (m, a) => s.value?.account?.role === 'admin' || !!ceiling.value[m]?.[a];
function toggle(m, a, value) {
  grid.value[m] = { ...(grid.value[m] || {}), [a]: value };
  // Creating, editing or deleting without seeing makes no sense: ticking any gives "view"; unticking "view" takes all.
  if (value && a !== 'view' && applies(m, 'view')) grid.value[m].view = true;
  if (!value && a === 'view') for (const x of PERMISSION_ACTIONS) if (applies(m, x)) grid.value[m][x] = false;
  dirty.value = true;
}
function applyPreset() {
  const preset = model.value?.preset || {};
  const out = {};
  for (const m of model.value?.modules || []) out[m] = Object.fromEntries(model.value.moduleActions[m].map((a) => [a, !!preset[m]?.[a] && allowedByRole(m, a)]));
  grid.value = out;
  dirty.value = true;
}
async function savePermissions(reset = false) {
  await run(() => sellersApi.setPermissions(s.value.id, reset ? null : grid.value), reset ? t('sellers.toast.permissionsReset') : t('sellers.toast.permissions')).catch(() => {});
}
const typeBadge = { sale: 'bg-success-50 text-success-700', credit: 'bg-success-50 text-success-700', exchange: 'bg-success-50 text-success-700', return: 'bg-amber-50 text-amber-700', reservation: 'bg-blue-50 text-blue-700', trade_in: 'bg-blue-50 text-blue-700' };
const canEditProfile = computed(() => can(auth.currentUser, 'sellers', 'edit') && (!s.value?.isOwner || s.value?.isSelf));
</script>

<template>
  <div class="mx-auto max-w-6xl space-y-6">
    <div v-if="isLoading" class="card p-10 text-center"><div class="mx-auto h-8 w-8 animate-spin rounded-full border-b-2 border-gray-900" /></div>
    <div v-else-if="error" class="card border-danger-200 bg-danger-50 p-4 text-sm text-danger-700" role="alert">{{ apiErrorMessage(error) }}</div>
    <template v-else-if="s">
      <!-- Header -->
      <div class="flex flex-col gap-4 lg:flex-row lg:items-start lg:justify-between">
        <div class="flex items-start gap-3">
          <RouterLink to="/app/employees" class="btn-secondary btn-sm mt-1 inline-flex items-center" :aria-label="t('common.back')"><ArrowLeftIcon class="h-4 w-4" /></RouterLink>
          <div class="min-w-0">
            <div class="flex flex-wrap items-center gap-2">
              <h1 class="break-words text-2xl font-bold text-gray-900">{{ s.firstName }} {{ s.lastName }}</h1>
              <span :class="['rounded-full px-2.5 py-0.5 text-xs font-medium', s.isActive ? 'bg-success-50 text-success-700' : 'bg-gray-100 text-gray-600']">{{ s.isActive ? t('employees.active') : t('employees.inactive') }}</span>
              <span v-if="s.account" class="rounded-full bg-gray-100 px-2.5 py-0.5 text-xs font-medium text-gray-700">{{ t(`sellers.roles.${s.account.role}`) }}</span>
            </div>
            <dl class="mt-1 flex flex-wrap gap-x-4 gap-y-1 text-sm text-gray-600">
              <div v-if="s.account"><dt class="sr-only">{{ t('sellers.email') }}</dt><dd class="break-all">{{ s.account.email }}</dd></div>
              <div v-else><dd class="text-gray-400">{{ t('employees.noAccount') }}</dd></div>
              <div v-if="s.phone"><dt class="sr-only">{{ t('employees.phone') }}</dt><dd>{{ s.phone }}</dd></div>
              <div><dt class="sr-only">{{ t('employees.store') }}</dt><dd>{{ s.storeName ?? t('employees.allStores') }}</dd></div>
              <div v-if="s.commissionRate !== null"><dd>{{ t('sellers.commission', { n: s.commissionRate }) }}</dd></div>
              <div v-if="s.account"><dd>{{ t('sellers.lastLogin') }} : {{ s.account.lastLoginAt ? formatDateTime(s.account.lastLoginAt) : t('sellers.never') }}</dd></div>
            </dl>
          </div>
        </div>
        <div class="flex flex-wrap gap-2">
          <button v-if="canEditProfile" type="button" class="btn-secondary inline-flex items-center gap-2" @click="editOpen = true"><PencilSquareIcon class="h-5 w-5" /> {{ t('sellers.edit') }}</button>
          <template v-if="manageable">
            <button type="button" class="btn-secondary inline-flex items-center gap-2" @click="open('email')"><EnvelopeIcon class="h-5 w-5" /> {{ t('sellers.changeEmail') }}</button>
            <button type="button" class="btn-secondary inline-flex items-center gap-2" @click="open('password')"><KeyIcon class="h-5 w-5" /> {{ t('sellers.resetPassword') }}</button>
          </template>
          <button v-if="owner && !s.account && s.employeeId" type="button" class="btn-primary inline-flex items-center gap-2" @click="open('account')"><UserPlusIcon class="h-5 w-5" /> {{ t('sellers.createAccount') }}</button>
          <button v-if="s.account ? manageable : can(auth.currentUser, 'sellers', 'edit')" type="button" class="btn-secondary inline-flex items-center gap-2" @click="confirmStatus = true">
            <NoSymbolIcon v-if="s.isActive" class="h-5 w-5" /><CheckCircleIcon v-else class="h-5 w-5" />
            {{ s.isActive ? t('employees.deactivate') : t('employees.reactivate') }}
          </button>
          <button v-if="s.account ? manageable : can(auth.currentUser, 'sellers', 'delete')" type="button" class="btn-secondary inline-flex items-center gap-2 text-danger-600" @click="confirmDelete = true">
            <TrashIcon class="h-5 w-5" /> {{ t('sellers.delete') }}
          </button>
        </div>
      </div>

      <!-- Activity -->
      <section class="card space-y-4 p-4 sm:p-5" :aria-label="t('sellers.activity.title')">
        <div class="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
          <h2 class="font-semibold text-gray-900">{{ t('sellers.activity.title') }}</h2>
          <div class="flex flex-wrap gap-1 rounded-xl bg-gray-100 p-1" role="group" :aria-label="t('reports.period')">
            <button
              v-for="p in PNL_PRESETS"
              :key="p"
              type="button"
              :class="['rounded-lg px-3 py-1.5 text-sm font-medium', preset === p ? 'bg-white text-gray-900 shadow-sm' : 'text-gray-600 hover:text-gray-900']"
              :aria-pressed="preset === p"
              @click="preset = p"
            >
              {{ t(`profitLoss.periods.${p}`) }}
            </button>
          </div>
        </div>
        <div v-if="act" :class="['grid grid-cols-2 gap-3 lg:grid-cols-5', isFetching && 'opacity-60']">
          <div class="rounded-lg bg-gray-50 p-3">
            <p class="text-xs text-gray-500">{{ t('sellers.activity.sales') }}</p>
            <p class="text-lg font-bold tabular-nums">{{ act.sales.count }}</p>
          </div>
          <div class="rounded-lg bg-gray-50 p-3">
            <p class="text-xs text-gray-500">{{ t('sellers.activity.salesTotal') }}</p>
            <p class="text-lg font-bold tabular-nums">{{ money(act.sales.total) }}</p>
          </div>
          <div class="rounded-lg bg-gray-50 p-3">
            <p class="text-xs text-gray-500">{{ t('sellers.activity.refunds') }}</p>
            <p class="text-lg font-bold tabular-nums">{{ act.refunds.count }} · {{ money(act.refunds.total) }}</p>
          </div>
          <div class="rounded-lg bg-gray-50 p-3">
            <p class="text-xs text-gray-500">{{ t('sellers.activity.transactions') }}</p>
            <p class="text-lg font-bold tabular-nums">{{ act.transactions }}</p>
          </div>
          <div class="rounded-lg bg-gray-50 p-3">
            <p class="text-xs text-gray-500">{{ t('sellers.activity.cancelled') }}</p>
            <p class="text-lg font-bold tabular-nums">{{ act.cancelled }}</p>
          </div>
        </div>
        <div class="overflow-x-auto">
          <table class="w-full min-w-[560px] text-sm">
            <thead class="bg-gray-50">
              <tr>
                <th class="px-3 py-2 text-start font-medium text-gray-500">{{ t('sellers.activity.date') }}</th>
                <th class="px-3 py-2 text-start font-medium text-gray-500">{{ t('sellers.activity.number') }}</th>
                <th class="px-3 py-2 text-start font-medium text-gray-500">{{ t('sellers.activity.type') }}</th>
                <th class="px-3 py-2 text-end font-medium text-gray-500">{{ t('sellers.activity.amount') }}</th>
              </tr>
            </thead>
            <tbody class="divide-y divide-gray-100">
              <tr v-for="r in act?.recent || []" :key="r.id" :class="r.status === 'cancelled' && 'text-gray-400 line-through'">
                <td class="whitespace-nowrap px-3 py-2">{{ formatDateTime(r.date) }}</td>
                <td class="px-3 py-2">
                  <RouterLink v-if="can(auth.currentUser, 'sales', 'view')" :to="`/app/transactions/${r.id}`" class="font-mono text-xs text-primary-600 hover:underline">{{ r.number }}</RouterLink>
                  <span v-else class="font-mono text-xs">{{ r.number }}</span>
                  <span v-if="!r.recordedBySeller" class="ms-1 text-xs text-gray-500">{{ t('sellers.activity.creditedBy') }}</span>
                </td>
                <td class="px-3 py-2"><span :class="['rounded-full px-2 py-0.5 text-xs font-medium', typeBadge[r.type] || 'bg-gray-100 text-gray-600']">{{ t(`sellers.activity.types.${r.type}`) }}</span></td>
                <td class="whitespace-nowrap px-3 py-2 text-end tabular-nums">{{ money(r.amount) }}</td>
              </tr>
              <tr v-if="act && !act.recent.length">
                <td colspan="4" class="px-3 py-8 text-center text-gray-400">{{ t('sellers.activity.none') }}</td>
              </tr>
            </tbody>
          </table>
        </div>
      </section>

      <!-- Permissions -->
      <section v-if="s.account" class="card overflow-hidden" :aria-label="t('sellers.permissions.title')">
        <div class="flex flex-col gap-3 border-b border-gray-100 px-5 py-4 sm:flex-row sm:items-center sm:justify-between">
          <div class="flex items-start gap-2">
            <ShieldCheckIcon class="mt-0.5 h-5 w-5 text-gray-500" />
            <div>
              <h2 class="font-semibold text-gray-900">{{ t('sellers.permissions.title') }}</h2>
              <p class="text-xs text-gray-500">
                <template v-if="s.isOwner">{{ t('sellers.permissions.owner') }}</template>
                <template v-else-if="s.isSelf">{{ t('sellers.permissions.self') }}</template>
                <template v-else-if="!owner">{{ t('sellers.permissions.readOnly') }}</template>
                <template v-else>{{ s.account.customPermissions ? t('sellers.permissions.custom') : t('sellers.permissions.roleDefaults') }}</template>
              </p>
            </div>
          </div>
          <div v-if="manageable" class="flex flex-wrap gap-2">
            <button type="button" class="btn-secondary btn-sm" :disabled="busy" @click="applyPreset">{{ t('sellers.permissions.preset') }}</button>
            <button type="button" class="btn-secondary btn-sm" :disabled="busy || !s.account.customPermissions" @click="savePermissions(true)">{{ t('sellers.permissions.reset') }}</button>
            <button type="button" class="btn-primary btn-sm" :disabled="busy || !dirty" @click="savePermissions()">{{ t('common.save') }}</button>
          </div>
        </div>
        <div class="overflow-x-auto">
          <table class="w-full text-xs sm:min-w-[560px] sm:text-sm">
            <thead class="bg-gray-50">
              <tr>
                <th class="px-3 py-2 text-start font-medium text-gray-500 sm:px-4">{{ t('sellers.permissions.module') }}</th>
                <th v-for="a in PERMISSION_ACTIONS" :key="a" class="px-1 py-2 text-center font-medium text-gray-500 sm:px-4">{{ t(`sellers.permissions.actions.${a}`) }}</th>
              </tr>
            </thead>
            <tbody class="divide-y divide-gray-100">
              <tr v-for="m in model?.modules || []" :key="m">
                <td class="px-3 py-2 text-gray-900 sm:px-4">{{ t(`sellers.permissions.modules.${m}`) }}</td>
                <td v-for="a in PERMISSION_ACTIONS" :key="a" class="px-1 py-2 text-center sm:px-4">
                  <template v-if="applies(m, a)">
                    <input
                      type="checkbox"
                      class="h-4 w-4 rounded border-gray-300 disabled:opacity-40"
                      :checked="!!grid[m]?.[a]"
                      :disabled="!manageable || !allowedByRole(m, a) || busy"
                      :title="allowedByRole(m, a) ? '' : t('sellers.permissions.notForRole')"
                      :aria-label="`${t(`sellers.permissions.modules.${m}`)} — ${t(`sellers.permissions.actions.${a}`)}`"
                      @change="toggle(m, a, $event.target.checked)"
                    />
                  </template>
                  <span v-else class="text-gray-300" aria-hidden="true">—</span>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
        <p v-if="manageable" class="border-t border-gray-100 px-5 py-3 text-xs text-gray-500">{{ t('sellers.permissions.hint') }}</p>
      </section>
    </template>

    <SellerFormModal :show="editOpen" :seller="s" :can-manage-accounts="owner" @close="editOpen = false" @saved="onSaved" />

    <Teleport to="body">
      <div v-if="dialog" class="modal-overlay" @click.self="!busy && (dialog = '')">
        <form class="modal-content max-w-md space-y-4 !overflow-y-auto p-4 sm:p-6" role="dialog" aria-modal="true" novalidate @submit.prevent="submitDialog">
          <h2 class="text-lg font-semibold text-gray-900">{{ t(`sellers.dialogs.${dialog}.title`) }}</h2>
          <p class="text-sm text-gray-500">{{ t(`sellers.dialogs.${dialog}.text`) }}</p>
          <p v-if="dError" class="rounded-lg border border-danger-200 bg-danger-50 p-3 text-sm text-danger-700" role="alert">{{ dError }}</p>
          <div v-if="dialog !== 'password'">
            <label for="dlg-email" class="label">{{ t('sellers.email') }}</label>
            <input id="dlg-email" v-model="dEmail" type="email" class="input" autocomplete="off" />
          </div>
          <div v-if="dialog !== 'email'">
            <label for="dlg-pw" class="label">{{ t('sellers.password') }}</label>
            <input id="dlg-pw" v-model="dPassword" type="text" class="input font-mono" autocomplete="new-password" minlength="10" />
            <button type="button" class="mt-1 inline-flex items-center gap-1 text-xs font-medium text-primary-600 hover:underline" @click="dPassword = generatePassword()">
              <KeyIcon class="h-3.5 w-3.5" /> {{ t('sellers.generate') }}
            </button>
          </div>
          <div v-if="dialog === 'account'">
            <label for="dlg-role" class="label">{{ t('sellers.role') }}</label>
            <select id="dlg-role" v-model="dRole" class="input">
              <option value="cashier">{{ t('sellers.roles.cashier') }}</option>
              <option value="manager">{{ t('sellers.roles.manager') }}</option>
            </select>
          </div>
          <div class="flex justify-end gap-2">
            <button type="button" class="btn-secondary" :disabled="busy" @click="dialog = ''">{{ t('common.cancel') }}</button>
            <button type="submit" class="btn-primary" :disabled="busy">{{ t('common.save') }}</button>
          </div>
        </form>
      </div>
    </Teleport>

    <ConfirmModal
      :show="confirmStatus"
      :type="s?.isActive ? 'warning' : 'success'"
      :title="s?.isActive ? t('employees.deactivate') : t('employees.reactivate')"
      :message="s?.isActive ? t('sellers.deactivateConfirm', { name: `${s?.firstName} ${s?.lastName}`.trim() }) : t('sellers.activateConfirm', { name: `${s?.firstName} ${s?.lastName}`.trim() })"
      :confirm-text="s?.isActive ? t('employees.deactivate') : t('employees.reactivate')"
      :cancel-text="t('common.cancel')"
      :loading="busy"
      @confirm="toggleStatus"
      @cancel="confirmStatus = false"
    />
    <ConfirmModal
      :show="confirmDelete"
      :title="t('sellers.delete')"
      :message="t('sellers.deleteConfirm', { name: `${s?.firstName ?? ''} ${s?.lastName ?? ''}`.trim() })"
      :confirm-text="t('sellers.delete')"
      :cancel-text="t('common.cancel')"
      :loading="busy"
      @confirm="doDelete"
      @cancel="confirmDelete = false"
    />
    <Toast :show="toast.show" :message="toast.message" :type="toast.type" @close="toast.show = false" />
  </div>
</template>
