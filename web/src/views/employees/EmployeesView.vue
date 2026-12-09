<script setup>
import { computed, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { useRouter } from 'vue-router';
import { keepPreviousData, useQuery, useQueryClient } from '@tanstack/vue-query';
import { CheckCircleIcon, EyeIcon, MagnifyingGlassIcon, NoSymbolIcon, PencilSquareIcon, PlusIcon, TrashIcon } from '@heroicons/vue/24/outline';
import { sellersApi } from '@/api/sellers';
import { apiErrorMessage } from '@/api/http';
import { useAuthStore } from '@/stores/auth';
import { can } from '@/utils/permissions';
import { formatDateTime } from '@/utils/format';
import ConfirmModal from '@/components/ui/ConfirmModal.vue';
import Toast from '@/components/ui/Toast.vue';
import SellerFormModal from '@/components/sellers/SellerFormModal.vue';

/**
 * Sellers: everyone who works in the shop, with their own login (email, password, role, permissions) or, as before,
 * just a name to credit sales to. The owner manages logins; managers manage the seller records.
 */
const { t } = useI18n();
const router = useRouter();
const qc = useQueryClient();
const auth = useAuthStore();
const allowed = (action) => can(auth.currentUser, 'sellers', action);

const search = ref('');
const debounced = ref('');
let timer;
watch(search, (v) => {
  clearTimeout(timer);
  timer = setTimeout(() => (debounced.value = v.trim()), 300);
});
const status = ref('');
const role = ref('');
const params = computed(() => ({ query: debounced.value || undefined, status: status.value || undefined, role: role.value || undefined, limit: 200 }));
const { data, isLoading, isFetching, error } = useQuery({ queryKey: ['sellers', params], queryFn: () => sellersApi.list(params.value), placeholderData: keepPreviousData });
const sellers = computed(() => data.value?.sellers ?? []);
const canManageAccounts = computed(() => !!data.value?.canManageAccounts);
const refresh = () => {
  qc.invalidateQueries({ queryKey: ['sellers'] });
  qc.invalidateQueries({ queryKey: ['seller'] });
  qc.invalidateQueries({ queryKey: ['employees'] });
};

const toast = ref({ show: false, message: '', type: 'success' });
const notify = (message, type = 'success') => (toast.value = { show: true, message, type });

// Add / edit
const formOpen = ref(false);
const editing = ref(null);
const openCreate = () => ((editing.value = null), (formOpen.value = true));
const openEdit = (s) => ((editing.value = s), (formOpen.value = true));
function onSaved(s) {
  const created = !editing.value;
  formOpen.value = false;
  refresh();
  notify(created ? t('sellers.toast.created') : t('sellers.toast.updated'));
  if (created && s.account) router.push(`/app/employees/${s.id}`);
}

// Rows the signed-in account may change: a login is the owner's to change, never their own or the owner's.
const editableStatus = (s) => (s.account ? canManageAccounts.value && !s.isOwner && !s.isSelf : allowed('edit'));
const deletable = (s) => (s.account ? canManageAccounts.value && !s.isOwner && !s.isSelf : allowed('delete'));

// Activate / deactivate
const statusTarget = ref(null);
const busy = ref(false);
async function toggleStatus() {
  const s = statusTarget.value;
  busy.value = true;
  try {
    await sellersApi.setStatus(s.id, !s.isActive);
    notify(s.isActive ? t('sellers.toast.deactivated') : t('sellers.toast.activated'));
    refresh();
  } catch (e) {
    notify(apiErrorMessage(e), 'error');
  } finally {
    busy.value = false;
    statusTarget.value = null;
  }
}

// Delete
const deleteTarget = ref(null);
async function doDelete() {
  busy.value = true;
  try {
    const r = await sellersApi.remove(deleteTarget.value.id);
    notify(r.deleted ? t('sellers.toast.deleted') : t('sellers.toast.keptDeactivated', { n: r.transactions }), r.deleted ? 'success' : 'info');
    refresh();
  } catch (e) {
    notify(apiErrorMessage(e), 'error');
  } finally {
    busy.value = false;
    deleteTarget.value = null;
  }
}

const roleBadge = { admin: 'bg-purple-50 text-purple-700', manager: 'bg-blue-50 text-blue-700', cashier: 'bg-amber-50 text-amber-700' };
</script>

<template>
  <div class="space-y-6">
    <div class="flex flex-col justify-between gap-4 sm:flex-row sm:items-start">
      <div>
        <h1 class="text-2xl font-bold text-gray-900">{{ t('employees.title') }}</h1>
        <p class="mt-1 text-sm text-gray-500">{{ t('sellers.subtitle') }}</p>
      </div>
      <button v-if="allowed('create')" type="button" class="btn-primary inline-flex items-center gap-2 self-start" @click="openCreate"><PlusIcon class="h-5 w-5" /> {{ t('sellers.add') }}</button>
    </div>

    <div v-if="data" class="grid grid-cols-2 gap-3 sm:grid-cols-4">
      <div class="card p-4">
        <p class="text-sm text-gray-500">{{ t('sellers.counts.total') }}</p>
        <p class="text-xl font-bold tabular-nums">{{ data.counts.total }}</p>
      </div>
      <div class="card p-4">
        <p class="text-sm text-gray-500">{{ t('sellers.counts.active') }}</p>
        <p class="text-xl font-bold tabular-nums">{{ data.counts.active }}</p>
      </div>
      <div class="card p-4">
        <p class="text-sm text-gray-500">{{ t('sellers.counts.withAccount') }}</p>
        <p class="text-xl font-bold tabular-nums">{{ data.counts.withAccount }}</p>
      </div>
      <div class="card p-4">
        <p class="text-sm text-gray-500">{{ t('sellers.counts.seats') }}</p>
        <p class="text-xl font-bold tabular-nums">{{ data.seats.used }}<template v-if="data.seats.max !== null"> / {{ data.seats.max }}</template></p>
      </div>
    </div>

    <section class="card overflow-hidden">
      <div class="flex flex-col gap-2 border-b border-gray-100 p-4 sm:flex-row">
        <div class="relative flex-1">
          <MagnifyingGlassIcon class="pointer-events-none absolute start-3 top-1/2 h-4 w-4 -translate-y-1/2 text-gray-400" />
          <input v-model="search" type="search" class="input ps-9" :placeholder="t('sellers.search')" :aria-label="t('sellers.search')" />
        </div>
        <select v-model="status" class="input sm:w-44" :aria-label="t('employees.status')">
          <option value="">{{ t('sellers.filters.allStatuses') }}</option>
          <option value="active">{{ t('employees.active') }}</option>
          <option value="inactive">{{ t('employees.inactive') }}</option>
        </select>
        <select v-model="role" class="input sm:w-48" :aria-label="t('sellers.role')">
          <option value="">{{ t('sellers.filters.allRoles') }}</option>
          <option value="admin">{{ t('sellers.roles.admin') }}</option>
          <option value="manager">{{ t('sellers.roles.manager') }}</option>
          <option value="cashier">{{ t('sellers.roles.cashier') }}</option>
          <option value="none">{{ t('employees.noAccount') }}</option>
        </select>
      </div>

      <div v-if="error" class="p-4 text-sm text-danger-700" role="alert">{{ apiErrorMessage(error) }}</div>
      <div v-else-if="isLoading" class="p-10 text-center"><div class="mx-auto h-8 w-8 animate-spin rounded-full border-b-2 border-gray-900" /></div>
      <div v-else-if="!sellers.length" class="p-10 text-center">
        <p class="font-medium text-gray-900">{{ debounced || status || role ? t('sellers.noMatch') : t('employees.empty') }}</p>
        <p v-if="!debounced && !status && !role" class="mt-1 text-sm text-gray-500">{{ t('sellers.emptyHint') }}</p>
      </div>
      <div v-else :class="['overflow-x-auto transition-opacity', isFetching && 'opacity-60']">
        <!-- Phones: each seller is a block (name and status, account, shop and last login, actions); a table from 768px. -->
        <table class="block w-full text-sm md:min-w-[820px] md:[display:table]">
          <thead class="hidden bg-gray-50 md:table-header-group">
            <tr>
              <th class="px-4 py-3 text-start font-medium text-gray-500">{{ t('employees.seller') }}</th>
              <th class="px-4 py-3 text-start font-medium text-gray-500">{{ t('employees.account') }}</th>
              <th class="px-4 py-3 text-start font-medium text-gray-500">{{ t('employees.store') }}</th>
              <th class="px-4 py-3 text-start font-medium text-gray-500">{{ t('sellers.lastLogin') }}</th>
              <th class="px-4 py-3 text-start font-medium text-gray-500">{{ t('employees.status') }}</th>
              <th class="px-4 py-3"><span class="sr-only">{{ t('sellers.actions') }}</span></th>
            </tr>
          </thead>
          <tbody class="block divide-y divide-gray-100 md:table-row-group">
            <tr v-for="s in sellers" :key="s.id" :class="['grid grid-cols-[minmax(0,1fr)_auto] gap-x-3 gap-y-2 p-4 md:table-row', !s.isActive && 'opacity-60']">
              <td class="min-w-0 break-words md:px-4 md:py-3">
                <RouterLink :to="`/app/employees/${s.id}`" class="font-medium text-gray-900 hover:underline">{{ s.firstName }} {{ s.lastName }}</RouterLink>
                <span v-if="s.isSelf" class="ms-1 text-xs text-gray-500">({{ t('sellers.you') }})</span>
                <p v-if="s.phone" class="text-xs text-gray-500">{{ s.phone }}</p>
              </td>
              <td class="order-1 col-span-2 min-w-0 md:px-4 md:py-3">
                <template v-if="s.account">
                  <p class="break-all text-gray-700 md:max-w-[16rem] md:truncate">{{ s.account.email }}</p>
                  <span :class="['mt-0.5 inline-block rounded-full px-2 py-0.5 text-xs font-medium', roleBadge[s.account.role]]">{{ t(`sellers.roles.${s.account.role}`) }}</span>
                </template>
                <span v-else class="text-xs text-gray-400">{{ t('employees.noAccount') }}</span>
              </td>
              <td class="order-1 col-span-2 text-xs text-gray-600 md:px-4 md:py-3 md:text-sm"><span class="text-gray-500 md:hidden">{{ t('employees.store') }} : </span>{{ s.storeName ?? t('employees.allStores') }}</td>
              <td class="order-1 col-span-2 text-xs text-gray-600 md:whitespace-nowrap md:px-4 md:py-3 md:text-sm"><span class="text-gray-500 md:hidden">{{ t('sellers.lastLogin') }} : </span>{{ s.account?.lastLoginAt ? formatDateTime(s.account.lastLoginAt) : '—' }}</td>
              <td class="md:px-4 md:py-3">
                <span :class="['inline-flex rounded-full px-2 py-0.5 text-xs font-medium', s.isActive ? 'bg-success-50 text-success-700' : 'bg-gray-100 text-gray-600']">{{ s.isActive ? t('employees.active') : t('employees.inactive') }}</span>
              </td>
              <td class="order-1 col-span-2 md:px-4 md:py-3">
                <div class="flex items-center justify-end gap-1">
                  <RouterLink :to="`/app/employees/${s.id}`" class="rounded p-2.5 hover:bg-gray-100 md:p-1.5" :title="t('sellers.view')" :aria-label="t('sellers.view')"><EyeIcon class="h-4 w-4 text-gray-500" /></RouterLink>
                  <button v-if="allowed('edit') && (!s.isOwner || s.isSelf)" type="button" class="rounded p-2.5 hover:bg-gray-100 md:p-1.5" :title="t('sellers.edit')" :aria-label="t('sellers.edit')" @click="openEdit(s)">
                    <PencilSquareIcon class="h-4 w-4 text-gray-500" />
                  </button>
                  <button
                    v-if="editableStatus(s)"
                    type="button"
                    class="rounded p-2.5 hover:bg-gray-100 md:p-1.5"
                    :title="s.isActive ? t('employees.deactivate') : t('employees.reactivate')"
                    :aria-label="s.isActive ? t('employees.deactivate') : t('employees.reactivate')"
                    @click="statusTarget = s"
                  >
                    <NoSymbolIcon v-if="s.isActive" class="h-4 w-4 text-gray-500" /><CheckCircleIcon v-else class="h-4 w-4 text-success-600" />
                  </button>
                  <button v-if="deletable(s)" type="button" class="rounded p-2.5 hover:bg-danger-50 md:p-1.5" :title="t('sellers.delete')" :aria-label="t('sellers.delete')" @click="deleteTarget = s">
                    <TrashIcon class="h-4 w-4 text-danger-600" />
                  </button>
                </div>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </section>

    <SellerFormModal :show="formOpen" :seller="editing" :can-manage-accounts="canManageAccounts" @close="formOpen = false" @saved="onSaved" />
    <ConfirmModal
      :show="!!statusTarget"
      :type="statusTarget?.isActive ? 'warning' : 'success'"
      :title="statusTarget?.isActive ? t('employees.deactivate') : t('employees.reactivate')"
      :message="statusTarget?.isActive ? t('sellers.deactivateConfirm', { name: `${statusTarget.firstName} ${statusTarget.lastName}`.trim() }) : t('sellers.activateConfirm', { name: `${statusTarget?.firstName ?? ''} ${statusTarget?.lastName ?? ''}`.trim() })"
      :confirm-text="statusTarget?.isActive ? t('employees.deactivate') : t('employees.reactivate')"
      :cancel-text="t('common.cancel')"
      :loading="busy"
      @confirm="toggleStatus"
      @cancel="statusTarget = null"
    />
    <ConfirmModal
      :show="!!deleteTarget"
      :title="t('sellers.delete')"
      :message="t('sellers.deleteConfirm', { name: `${deleteTarget?.firstName ?? ''} ${deleteTarget?.lastName ?? ''}`.trim() })"
      :confirm-text="t('sellers.delete')"
      :cancel-text="t('common.cancel')"
      :loading="busy"
      @confirm="doDelete"
      @cancel="deleteTarget = null"
    />
    <Toast :show="toast.show" :message="toast.message" :type="toast.type" @close="toast.show = false" />
  </div>
</template>
