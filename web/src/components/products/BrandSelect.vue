<script setup>
import { computed, nextTick, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import { useQuery, useQueryClient } from '@tanstack/vue-query';
import { PlusIcon } from '@heroicons/vue/24/outline';
import { brandsApi } from '@/api/products';
import { apiErrorMessage } from '@/api/http';
import { useAuthStore } from '@/stores/auth';
import { can } from '@/utils/permissions';

/**
 * The optional brand of a product: "No brand", one of the business's brands, or a new one typed here (created at once
 * and selected). v-model is the brand id, or null.
 */
const model = defineModel({ type: [String, null], default: null });
const { t } = useI18n();
const queryClient = useQueryClient();
const auth = useAuthStore();
const mayCreate = computed(() => can(auth.currentUser, 'products', 'create'));

const { data } = useQuery({ queryKey: ['brands'], queryFn: () => brandsApi.getAll() });
const brands = computed(() => data.value?.brands || []);

const adding = ref(false);
const name = ref('');
const error = ref('');
const saving = ref(false);
const input = ref(null);
function startAdding() {
  adding.value = true;
  name.value = '';
  error.value = '';
  nextTick(() => input.value?.focus());
}
async function add() {
  const n = name.value.trim();
  if (!n || saving.value) return;
  saving.value = true;
  try {
    const b = await brandsApi.create(n);
    await queryClient.invalidateQueries({ queryKey: ['brands'] });
    model.value = b.id;
    adding.value = false;
  } catch (e) {
    error.value = apiErrorMessage(e);
  } finally {
    saving.value = false;
  }
}
</script>

<template>
  <div>
    <div v-if="!adding" class="flex gap-2">
      <select :value="model ?? ''" class="input" data-testid="product-brand" @change="model = $event.target.value || null">
        <option value="">{{ t('brands.none') }}</option>
        <option v-for="b in brands" :key="b.id" :value="b.id">{{ b.name }}</option>
      </select>
      <button v-if="mayCreate" type="button" class="btn-secondary inline-flex shrink-0 items-center gap-1 px-3" :title="t('brands.newBrand')" data-testid="product-brand-new" @click="startAdding">
        <PlusIcon class="h-4 w-4" /> <span class="hidden sm:inline">{{ t('brands.newBrand') }}</span>
      </button>
    </div>
    <div v-else class="flex gap-2">
      <input
        ref="input"
        v-model="name"
        type="text"
        maxlength="80"
        dir="auto"
        :class="['input', error && 'input-error']"
        :placeholder="t('brands.namePlaceholder')"
        data-testid="product-brand-name"
        @keydown.enter.prevent="add"
        @keydown.esc.prevent="adding = false"
      />
      <button type="button" class="btn-primary shrink-0 px-3" :disabled="!name.trim() || saving" @click="add">{{ t('brands.create') }}</button>
      <button type="button" class="btn-secondary shrink-0 px-3" @click="adding = false">{{ t('common.cancel') }}</button>
    </div>
    <p v-if="error" class="mt-1 text-sm text-danger-600">{{ error }}</p>
  </div>
</template>
