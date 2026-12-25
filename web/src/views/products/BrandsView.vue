<script setup>
import { computed, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import { useQuery, useQueryClient } from '@tanstack/vue-query';
import { CheckBadgeIcon, MagnifyingGlassIcon, PencilIcon, PlusIcon, TrashIcon, XMarkIcon } from '@heroicons/vue/24/outline';
import { brandsApi } from '@/api/products';
import { apiErrorMessage } from '@/api/http';
import { useAuthStore } from '@/stores/auth';
import { can } from '@/utils/permissions';
import Toast from '@/components/ui/Toast.vue';

/**
 * Product brands of the business: create, rename, delete. A brand is optional on products; deleting one keeps its
 * products, without a brand. Who may change brands follows the products permissions. Every change refreshes the
 * shared "brands" query, so the product form, the inventory list and the POS update at once.
 */
const { t } = useI18n();
const queryClient = useQueryClient();
const auth = useAuthStore();
const allowed = (action) => can(auth.currentUser, 'products', action);

const { data, isLoading } = useQuery({ queryKey: ['brands'], queryFn: () => brandsApi.getAll() });
const filter = ref('');
const list = computed(() => {
  const q = filter.value.trim().toLowerCase();
  const all = data.value?.brands || [];
  return q ? all.filter((b) => b.name.toLowerCase().includes(q)) : all;
});

const toast = ref({ show: false, message: '', type: 'success' });
const notify = (message, type = 'success') => (toast.value = { show: true, message, type });
const refresh = () => {
  queryClient.invalidateQueries({ queryKey: ['brands'] });
  queryClient.invalidateQueries({ queryKey: ['products'] });
  queryClient.invalidateQueries({ queryKey: ['pos-products'] });
};

// Create / rename
const editor = ref(null); // { id?, name }
const editorError = ref('');
const saving = ref(false);
function openCreate() {
  editor.value = { name: '' };
  editorError.value = '';
}
function openRename(b) {
  editor.value = { id: b.id, name: b.name };
  editorError.value = '';
}
async function saveEditor() {
  const name = editor.value.name.trim();
  if (!name) return (editorError.value = t('validation.required'));
  saving.value = true;
  try {
    if (editor.value.id) await brandsApi.update(editor.value.id, name);
    else await brandsApi.create(name);
    notify(editor.value.id ? t('brands.updated') : t('brands.created'));
    editor.value = null;
    refresh();
  } catch (e) {
    editorError.value = apiErrorMessage(e);
  } finally {
    saving.value = false;
  }
}

// Delete: the products stay, without a brand.
const deleting = ref(null);
const deleteError = ref('');
function askDelete(b) {
  deleteError.value = '';
  deleting.value = b;
}
async function confirmDelete() {
  saving.value = true;
  try {
    await brandsApi.remove(deleting.value.id);
    notify(t('brands.deleted'));
    deleting.value = null;
    refresh();
  } catch (e) {
    deleteError.value = apiErrorMessage(e);
  } finally {
    saving.value = false;
  }
}
</script>

<template>
  <div class="space-y-6">
    <div class="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
      <div>
        <h1 class="text-2xl font-bold text-gray-900">{{ t('brands.title') }}</h1>
        <p class="mt-1 text-sm text-gray-500">{{ t('brands.subtitle') }}</p>
      </div>
      <button v-if="allowed('create')" class="btn-primary inline-flex items-center gap-2 self-start" data-testid="brand-add" @click="openCreate">
        <PlusIcon class="h-5 w-5" /> {{ t('brands.add') }}
      </button>
    </div>

    <div class="card overflow-hidden">
      <div class="flex flex-wrap items-center justify-between gap-3 border-b border-gray-100 px-4 py-3 text-sm">
        <div class="relative w-full sm:w-64">
          <MagnifyingGlassIcon class="absolute start-3 top-1/2 h-4 w-4 -translate-y-1/2 text-gray-400" />
          <input v-model="filter" type="search" class="input ps-9 py-1.5 text-sm" :placeholder="t('brands.search')" />
        </div>
        <RouterLink v-if="data?.withoutBrand" :to="{ path: '/app/products', query: { brand: 'none' } }" class="text-gray-500 hover:text-primary-700 hover:underline">
          {{ t('brands.withoutBrand', { n: data.withoutBrand }) }}
        </RouterLink>
      </div>
      <div v-if="isLoading" class="p-8 text-center text-gray-500">{{ t('common.loading') }}</div>
      <div v-else-if="!list.length" class="p-8 text-center text-gray-500">{{ t('brands.empty') }}</div>
      <ul v-else class="divide-y divide-gray-100" data-testid="brand-list">
        <li v-for="b in list" :key="b.id" class="flex items-center gap-3 px-4 py-3">
          <div class="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-gray-100"><CheckBadgeIcon class="h-5 w-5 text-gray-500" /></div>
          <div class="min-w-0 flex-1">
            <p class="font-medium text-gray-900" dir="auto">{{ b.name }}</p>
            <RouterLink :to="{ path: '/app/products', query: { brand: b.id } }" class="text-xs text-gray-500 hover:text-primary-700 hover:underline">
              {{ t('brands.products', { n: b.productCount }) }}
            </RouterLink>
          </div>
          <div class="flex items-center gap-1">
            <button v-if="allowed('edit')" class="p-2 text-gray-400 hover:text-primary-600" :title="t('common.edit')" :aria-label="t('common.edit')" @click="openRename(b)"><PencilIcon class="h-5 w-5" /></button>
            <button v-if="allowed('delete')" class="p-2 text-gray-400 hover:text-danger-600" :title="t('common.delete')" :aria-label="t('common.delete')" @click="askDelete(b)"><TrashIcon class="h-5 w-5" /></button>
          </div>
        </li>
      </ul>
    </div>

    <Teleport to="body">
      <div v-if="editor" class="modal-overlay" @click.self="editor = null">
        <form class="modal-content max-w-md" @submit.prevent="saveEditor">
          <div class="modal-header">
            <h3 class="text-lg font-bold text-gray-900">{{ editor.id ? t('brands.edit') : t('brands.add') }}</h3>
            <button type="button" class="rounded p-1 hover:bg-gray-100" :aria-label="t('common.close')" @click="editor = null"><XMarkIcon class="h-5 w-5" /></button>
          </div>
          <div class="modal-body">
            <label class="label" for="brand-name">{{ t('brands.name') }} *</label>
            <input id="brand-name" v-model="editor.name" type="text" maxlength="80" dir="auto" :class="['input', editorError && 'input-error']" :placeholder="t('brands.namePlaceholder')" autofocus />
            <p v-if="editorError" class="mt-1 text-sm text-danger-600">{{ editorError }}</p>
          </div>
          <div class="modal-footer">
            <button type="button" class="btn-secondary" @click="editor = null">{{ t('common.cancel') }}</button>
            <button type="submit" class="btn-primary" :disabled="saving">{{ saving ? t('common.saving') : t('common.save') }}</button>
          </div>
        </form>
      </div>

      <div v-if="deleting" class="modal-overlay" @click.self="deleting = null">
        <div class="modal-content max-w-md">
          <div class="modal-header">
            <h3 class="text-lg font-bold text-gray-900">{{ t('common.confirm') }}</h3>
            <button class="rounded p-1 hover:bg-gray-100" :aria-label="t('common.close')" @click="deleting = null"><XMarkIcon class="h-5 w-5" /></button>
          </div>
          <div class="modal-body space-y-2 text-sm text-gray-700">
            <p>{{ t('brands.confirmDelete', { name: deleting.name }) }}</p>
            <p v-if="deleting.productCount">{{ t('brands.deleteKeepsProducts', { n: deleting.productCount }) }}</p>
            <p v-if="deleteError" class="text-danger-600">{{ deleteError }}</p>
          </div>
          <div class="modal-footer">
            <button class="btn-secondary" @click="deleting = null">{{ t('common.cancel') }}</button>
            <button class="btn-danger" :disabled="saving" data-testid="brand-delete-confirm" @click="confirmDelete">{{ t('common.delete') }}</button>
          </div>
        </div>
      </div>
    </Teleport>

    <Toast :show="toast.show" :message="toast.message" :type="toast.type" @close="toast.show = false" />
  </div>
</template>
