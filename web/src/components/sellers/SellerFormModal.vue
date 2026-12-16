<script setup>
import { computed, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { useQuery } from '@tanstack/vue-query';
import { EyeIcon, EyeSlashIcon, KeyIcon, XMarkIcon } from '@heroicons/vue/24/outline';
import { generatePassword, sellersApi } from '@/api/sellers';
import { storesApi } from '@/api/misc';
import { apiErrorMessage } from '@/api/http';

/**
 * Add or edit a seller. Adding can create the seller's own login (email, password, role) — the owner only; the new
 * login starts with the seller preset of permissions, changed afterwards on the seller's page.
 */
const props = defineProps({
  show: Boolean,
  seller: { type: Object, default: null }, // null = new
  canManageAccounts: Boolean,
});
const emit = defineEmits(['close', 'saved']);
const { t } = useI18n();

const { data: stores } = useQuery({ queryKey: ['stores'], queryFn: () => storesApi.getAll() });
const multiStore = computed(() => (stores.value?.length ?? 0) > 1);

const form = ref({});
const withAccount = ref(true);
const showPassword = ref(false);
const error = ref('');
const saving = ref(false);
watch(
  () => [props.show, props.seller],
  () => {
    if (!props.show) return;
    const s = props.seller;
    form.value = {
      firstName: s?.firstName ?? '',
      lastName: s?.lastName ?? '',
      phone: s?.phone ?? '',
      storeId: s?.storeId ?? null,
      commissionRate: s?.commissionRate ?? '',
      role: s?.account?.role === 'manager' ? 'manager' : 'cashier',
      email: '',
      password: '',
    };
    withAccount.value = props.canManageAccounts;
    showPassword.value = false;
    error.value = '';
  },
  { immediate: true },
);
const editing = computed(() => !!props.seller);
const roleEditable = computed(() => editing.value && props.canManageAccounts && props.seller?.account && !props.seller.isOwner && !props.seller.isSelf);

function validate() {
  const f = form.value;
  if (!f.firstName.trim()) return t('sellers.errors.firstName');
  if (f.phone && !/^[+0-9 ().-]{6,30}$/.test(f.phone.trim())) return t('sellers.errors.phone');
  if (f.commissionRate !== '' && f.commissionRate !== null && (Number(f.commissionRate) < 0 || Number(f.commissionRate) > 100)) return t('sellers.errors.commission');
  if (!editing.value && withAccount.value) {
    if (!/^\S+@\S+\.\S+$/.test(f.email.trim())) return t('sellers.errors.email');
    if (f.password.length < 10) return t('sellers.errors.password');
  }
  return '';
}

async function save() {
  error.value = validate();
  if (error.value) return;
  const f = form.value;
  const profile = {
    firstName: f.firstName.trim(),
    lastName: f.lastName.trim(),
    phone: f.phone.trim() || null,
    storeId: f.storeId || null,
    commissionRate: f.commissionRate === '' || f.commissionRate === null ? null : Number(f.commissionRate),
  };
  saving.value = true;
  try {
    const seller = editing.value
      ? await sellersApi.update(props.seller.id, { ...profile, ...(roleEditable.value && f.role !== props.seller.account.role && { role: f.role }) })
      : await sellersApi.create({ ...profile, account: withAccount.value ? { email: f.email.trim(), password: f.password, role: f.role } : null });
    emit('saved', seller);
  } catch (e) {
    error.value = apiErrorMessage(e);
  } finally {
    saving.value = false;
  }
}
function generate() {
  form.value.password = generatePassword();
  showPassword.value = true;
}
</script>

<template>
  <Teleport to="body">
    <div v-if="show" class="modal-overlay" @click.self="!saving && emit('close')">
      <div class="modal-content max-w-xl" role="dialog" aria-modal="true" :aria-label="editing ? t('sellers.edit') : t('sellers.add')">
        <form class="min-h-0 space-y-4 overflow-y-auto overscroll-contain p-4 sm:p-6" novalidate @submit.prevent="save">
          <div class="flex items-center justify-between">
            <h2 class="text-lg font-semibold text-gray-900">{{ editing ? t('sellers.edit') : t('sellers.add') }}</h2>
            <button type="button" class="rounded p-1 hover:bg-gray-100" :aria-label="t('common.cancel')" @click="emit('close')"><XMarkIcon class="h-5 w-5 text-gray-500" /></button>
          </div>
          <p v-if="error" class="rounded-lg border border-danger-200 bg-danger-50 p-3 text-sm text-danger-700" role="alert">{{ error }}</p>

          <div class="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <div>
              <label for="sf-first" class="label">{{ t('employees.firstName') }} *</label>
              <input id="sf-first" v-model="form.firstName" class="input" autocomplete="off" maxlength="80" />
            </div>
            <div>
              <label for="sf-last" class="label">{{ t('employees.lastName') }}</label>
              <input id="sf-last" v-model="form.lastName" class="input" autocomplete="off" maxlength="80" />
            </div>
            <div>
              <label for="sf-phone" class="label">{{ t('employees.phone') }}</label>
              <input id="sf-phone" v-model="form.phone" type="tel" inputmode="tel" class="input" autocomplete="off" maxlength="30" />
            </div>
            <div>
              <label for="sf-commission" class="label">{{ t('employees.commissionRate') }}</label>
              <input id="sf-commission" v-model="form.commissionRate" type="number" min="0" max="100" step="0.5" class="input" />
            </div>
            <div v-if="multiStore" class="sm:col-span-2">
              <label for="sf-store" class="label">{{ t('employees.store') }}</label>
              <select id="sf-store" v-model="form.storeId" class="input">
                <option :value="null">{{ t('employees.allStores') }}</option>
                <option v-for="s in stores" :key="s.id" :value="s.id">{{ s.name }}</option>
              </select>
            </div>
            <div v-if="roleEditable" class="sm:col-span-2">
              <label for="sf-role-edit" class="label">{{ t('sellers.role') }}</label>
              <select id="sf-role-edit" v-model="form.role" class="input">
                <option value="cashier">{{ t('sellers.roles.cashier') }}</option>
                <option value="manager">{{ t('sellers.roles.manager') }}</option>
              </select>
              <p class="mt-1 text-xs text-gray-500">{{ t('sellers.roleHint') }}</p>
            </div>
          </div>

          <!-- Login (new seller) -->
          <fieldset v-if="!editing && canManageAccounts" class="space-y-3 rounded-lg border border-gray-200 p-4">
            <label class="flex items-center gap-2 text-sm font-medium text-gray-900">
              <input v-model="withAccount" type="checkbox" class="h-4 w-4 rounded border-gray-300" />
              {{ t('sellers.withAccount') }}
            </label>
            <p class="text-xs text-gray-500">{{ withAccount ? t('sellers.withAccountHint') : t('sellers.withoutAccountHint') }}</p>
            <div v-if="withAccount" class="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <div class="sm:col-span-2">
                <label for="sf-email" class="label">{{ t('sellers.email') }} *</label>
                <input id="sf-email" v-model="form.email" type="email" class="input" autocomplete="off" />
              </div>
              <div>
                <label for="sf-password" class="label">{{ t('sellers.password') }} *</label>
                <div class="relative">
                  <input id="sf-password" v-model="form.password" :type="showPassword ? 'text' : 'password'" class="input pe-10" autocomplete="new-password" minlength="10" />
                  <button type="button" class="absolute end-2 top-1/2 -translate-y-1/2 p-1 text-gray-500 hover:text-gray-700" :aria-label="t('sellers.showPassword')" @click="showPassword = !showPassword">
                    <EyeSlashIcon v-if="showPassword" class="h-4 w-4" /><EyeIcon v-else class="h-4 w-4" />
                  </button>
                </div>
                <button type="button" class="mt-1 inline-flex items-center gap-1 text-xs font-medium text-primary-600 hover:underline" @click="generate"><KeyIcon class="h-3.5 w-3.5" /> {{ t('sellers.generate') }}</button>
              </div>
              <div>
                <label for="sf-role" class="label">{{ t('sellers.role') }}</label>
                <select id="sf-role" v-model="form.role" class="input">
                  <option value="cashier">{{ t('sellers.roles.cashier') }}</option>
                  <option value="manager">{{ t('sellers.roles.manager') }}</option>
                </select>
              </div>
            </div>
          </fieldset>

          <div class="flex justify-end gap-2">
            <button type="button" class="btn-secondary" :disabled="saving" @click="emit('close')">{{ t('common.cancel') }}</button>
            <button type="submit" class="btn-primary inline-flex items-center gap-2" :disabled="saving">
              <span v-if="saving" class="h-4 w-4 animate-spin rounded-full border-2 border-white/40 border-t-white" />
              {{ t('common.save') }}
            </button>
          </div>
        </form>
      </div>
    </div>
  </Teleport>
</template>
