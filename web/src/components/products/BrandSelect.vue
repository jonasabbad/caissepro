<script setup>
import { computed, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import { useQuery, useQueryClient } from '@tanstack/vue-query';
import { brandsApi } from '@/api/products';
import { apiErrorMessage } from '@/api/http';
import { useAuthStore } from '@/stores/auth';
import { can } from '@/utils/permissions';
import SearchableSelect from '@/components/ui/SearchableSelect.vue';

/**
 * The optional brand of a product, searchable: type to filter the business's brands; a name that is not there yet
 * can be added at once ("Add «…»") and is selected. A name that only differs by case, accents or spaces from an
 * existing brand selects that brand instead of creating a second one (the server refuses duplicates too).
 * v-model is the brand id, or null ("No brand").
 */
const model = defineModel({ type: [String, null], default: null });
const { t } = useI18n();
const queryClient = useQueryClient();
const auth = useAuthStore();
const mayCreate = computed(() => can(auth.currentUser, 'products', 'create'));

const { data, isLoading } = useQuery({ queryKey: ['brands'], queryFn: () => brandsApi.getAll() });
const brands = computed(() => data.value?.brands || []);
const options = computed(() => brands.value.map((b) => ({ value: b.id, label: b.name })));

/** Same rule as the server (routes/brands.ts): case, accents and repeated spaces do not make another brand. */
const brandKey = (s) =>
  String(s || '')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();

const error = ref('');
const saving = ref(false);
async function onChange(value) {
  error.value = '';
  if (!value) return (model.value = null);
  if (brands.value.some((b) => b.id === value)) return (model.value = value);
  // A typed name: an existing brand under another spelling, or a new one.
  const same = brands.value.find((b) => brandKey(b.name) === brandKey(value));
  if (same) return (model.value = same.id);
  saving.value = true;
  try {
    const created = await brandsApi.create(String(value).trim());
    await queryClient.invalidateQueries({ queryKey: ['brands'] });
    model.value = created.id;
  } catch (e) {
    error.value = apiErrorMessage(e);
  } finally {
    saving.value = false;
  }
}
</script>

<template>
  <div data-testid="product-brand">
    <SearchableSelect
      :model-value="model || ''"
      :options="options"
      :placeholder="t('brands.none')"
      :allow-custom="mayCreate"
      fold-accents
      :loading="isLoading || saving"
      :disabled="saving"
      @update:model-value="onChange"
    />
    <p v-if="error" class="mt-1 text-sm text-danger-600">{{ error }}</p>
  </div>
</template>
