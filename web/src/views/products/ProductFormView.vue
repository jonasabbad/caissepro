<script setup>
import { useMoney } from '@/composables/useMoney';
const money = useMoney();
import { DEVICE_CATEGORY_SLUGS } from '@/config/categories';
import { computed, nextTick, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { useI18n } from 'vue-i18n';
import { useMutation, useQuery, useQueryClient } from '@tanstack/vue-query';
import { ArrowLeftIcon } from '@heroicons/vue/24/outline';
import { productsApi, categoriesApi, accessoryCatalogApi, brandsApi } from '@/api/products';
import { useActivity } from '@/composables/useActivity';
import Toast from '@/components/ui/Toast.vue';
import { useAuthStore } from '@/stores/auth';
import { formatCurrency, hasManagerRole } from '@/utils/format';
import { brandKey, dropHidden, dropRepeat, inferTemplate, isShown, MAX_OPTION_LENGTH, mergeName, nameContains, normalizeOption, optionsOf, suggestedName, switchSpecs, TEMPLATE_SPEC } from '@/utils/quickAdd';
import { specLabel, specValue } from '@/utils/productSpecs';
import ProductImageInput from '@/components/products/ProductImageInput.vue';
import ScanButton from '@/components/scan/ScanButton.vue';
import BrandSelect from '@/components/products/BrandSelect.vue';
import { usePhoneScanHandler } from '@/composables/usePhoneScanner';
import { WARRANTY_MAX, WARRANTY_UNITS, warrantyLength } from '@/utils/warranty';

const { t, locale } = useI18n();
const route = useRoute();
const router = useRouter();
const queryClient = useQueryClient();
const { activityType } = useActivity();
const auth = useAuthStore();

const showVariants = computed(() => activityType.value !== 'phone_seller');
const isClothing = computed(() => activityType.value === 'clothing');

const SIZE_GROUPS = [
  { key: 'letters', sizes: ['XXS', 'XS', 'S', 'M', 'L', 'XL', 'XXL', '3XL', '4XL', '5XL', 'Taille unique'] },
  { key: 'numbers', sizes: ['34', '36', '38', '40', '42', '44', '46', '48', '50', '52', '54', '56'] },
  { key: 'jeans', sizes: ['W26', 'W27', 'W28', 'W29', 'W30', 'W31', 'W32', 'W33', 'W34', 'W36', 'W38', 'W40'] },
  { key: 'shoes', sizes: ['35', '36', '37', '38', '39', '40', '41', '42', '43', '44', '45', '46'] },
  {
    key: 'kids',
    sizes: ['0-3 mois', '3-6 mois', '6-12 mois', '12-18 mois', '2 ans', '3 ans', '4 ans', '5 ans', '6 ans', '8 ans', '10 ans', '12 ans', '14 ans', '16 ans'],
  },
];
const ALL_SIZES = [...new Set(SIZE_GROUPS.flatMap((g) => g.sizes))];
// Labels shown for the stored (French) clothing values.
const COLOR_KEYS = { "Noir": 'noir', "Blanc": 'blanc', "Écru": 'ecru', "Crème": 'creme', "Beige": 'beige', "Camel": 'camel', "Marron": 'marron', "Chocolat": 'chocolat', "Gris": 'gris', "Gris clair": 'grisClair', "Anthracite": 'anthracite', "Bleu": 'bleu', "Bleu ciel": 'bleuCiel', "Bleu marine": 'bleuMarine', "Bleu jean": 'bleuJean', "Turquoise": 'turquoise', "Vert": 'vert', "Vert olive": 'vertOlive', "Kaki": 'kaki', "Vert bouteille": 'vertBouteille', "Rouge": 'rouge', "Bordeaux": 'bordeaux', "Rose": 'rose', "Rose poudré": 'rosePoudre', "Fuchsia": 'fuchsia', "Violet": 'violet', "Lilas": 'lilas', "Orange": 'orange', "Corail": 'corail', "Jaune": 'jaune', "Moutarde": 'moutarde', "Doré": 'dore', "Argenté": 'argente', "Multicolore": 'multicolore', "Imprimé": 'imprime' };
const colorLabel = (c) => (COLOR_KEYS[c] ? t(`products.colorNames.${COLOR_KEYS[c]}`) : c);
function sizeLabel(s) {
  const m = /^(\d+(?:-\d+)?) (mois|ans)$/.exec(s || '');
  return m ? t(m[2] === 'mois' ? 'products.sizeMonths' : 'products.sizeYears', { n: m[1] }) : s;
}
const COLORS = [
  'Noir', 'Blanc', 'Écru', 'Crème', 'Beige', 'Camel', 'Marron', 'Chocolat', 'Gris', 'Gris clair', 'Anthracite', 'Bleu', 'Bleu ciel',
  'Bleu marine', 'Bleu jean', 'Turquoise', 'Vert', 'Vert olive', 'Kaki', 'Vert bouteille', 'Rouge', 'Bordeaux', 'Rose', 'Rose poudré',
  'Fuchsia', 'Violet', 'Lilas', 'Orange', 'Corail', 'Jaune', 'Moutarde', 'Doré', 'Argenté', 'Multicolore', 'Imprimé',
];
const STORAGE_OPTIONS = ['32GB', '64GB', '128GB', '256GB', '512GB', '1TB'];

const productId = computed(() => route.params.id);
const isEdit = computed(() => !!productId.value);
// An account without the finance permission enters a cost when it adds a product, but never sees or changes it after.
const hideCost = computed(() => isEdit.value && !money.value);
const fromReceive = route.query.from === 'receive';

const emptyVariants = () => ({ brand: '', model: '', storage: '', color: '', condition: '' });
const form = ref({
  name: '',
  barcode: '',
  costPrice: 0,
  retailPrice: 0,
  stockQuantity: 0,
  minStockLevel: 5,
  categoryId: '',
  brandId: null, // optional
  sku: '',
  imageUrl: '',
  variants: emptyVariants(),
  // Warranty (Garantie): a length in days / months / years, or none (empty).
  warrantyValue: null,
  warrantyUnit: 'month',
});
if (!isEdit.value && typeof route.query.barcode === 'string' && route.query.barcode) form.value.barcode = route.query.barcode;

// A scanned or typed barcode that already belongs to another product: shown with a link instead of creating a duplicate
// (the server refuses duplicates as well).
const barcodeOwner = ref(null);
async function checkBarcode() {
  const code = (form.value.barcode || '').trim();
  barcodeOwner.value = null;
  if (!code) return;
  const p = await productsApi.getByBarcode(code).catch(() => null);
  if (p && p.id !== productId.value) barcodeOwner.value = p;
}
// A paired phone's scans go through the same handler.
usePhoneScanHandler((code) => onBarcodeScan(code));
function onBarcodeScan(code) {
  form.value.barcode = code;
  checkBarcode();
}
if (!isEdit.value && form.value.barcode) checkBarcode();
// Opened again with another scanned barcode while already on this form.
watch(
  () => route.query.barcode,
  (code) => {
    if (isEdit.value || typeof code !== 'string' || !code || code === form.value.barcode) return;
    form.value.barcode = code;
    checkBarcode();
  },
);

const packEnabled = ref(false);
const pack = ref({ packSize: 10, packCostPrice: 0, packRetailPrice: 0 });
const initialBoxes = ref(0);
const initialPieces = ref(0);
const errors = ref({});
const saving = ref(false);
const toast = ref({ show: false, message: '', type: 'error' });

const { data: product, isLoading } = useQuery({
  queryKey: ['product', productId],
  queryFn: () => productsApi.getById(productId.value),
  enabled: isEdit,
});
const { data: categories } = useQuery({ queryKey: ['categories'], queryFn: () => categoriesApi.getAll() });
// Quick "New category": created in the database, added to every category list and selected here.
const canManageCategories = computed(() => hasManagerRole(auth.currentUser?.roles));
const newCategory = ref(null);
const creatingCategory = ref(false);
const categoryError = ref('');
async function createCategory() {
  const name = (newCategory.value || '').trim();
  categoryError.value = '';
  if (!name) return (categoryError.value = t('validation.required'));
  creatingCategory.value = true;
  try {
    const c = await categoriesApi.create({ name });
    await queryClient.invalidateQueries({ queryKey: ['categories'] });
    form.value.categoryId = c.id; // the accessory type already chosen stays: the category is the user's own
    newCategory.value = null;
  } catch (e) {
    categoryError.value = e.response?.data?.message || t('common.genericError');
  } finally {
    creatingCategory.value = false;
  }
}
const PHONE_CATEGORY_SLUGS = DEVICE_CATEGORY_SLUGS;
const visibleCategories = computed(() => {
  if (!categories.value) return [];
  return activityType.value === 'phone_seller' ? categories.value.filter((c) => !PHONE_CATEGORY_SLUGS.includes(c.slug || '')) : categories.value;
});

// ── Quick add (accessories): rules in utils/quickAdd.js ──
const { data: templates } = useQuery({ queryKey: ['accessory-catalog'], queryFn: () => accessoryCatalogApi.getTemplates(), staleTime: Infinity });
const selectedCategory = computed(() => visibleCategories.value.find((c) => c.id === form.value.categoryId) || null);
const categoryTemplates = computed(() => (templates.value || []).filter((tpl) => tpl.categorySlugs.includes(selectedCategory.value?.slug || '')));
// The types of the category; all of them while no category is chosen (the type then chooses it) or when it has none.
const templateChoices = computed(() => {
  if (categoryTemplates.value.length) return categoryTemplates.value;
  return ['phone_seller', 'retail'].includes(activityType.value || '') ? templates.value || [] : [];
});
const showQuickAdd = computed(() => templateChoices.value.length > 0);
const templateKey = ref('');
const selectedTemplate = computed(() => templates.value?.find((tpl) => tpl.key === templateKey.value) || null);
// Options offered now: the cable type only once "Avec câble" is chosen.
const shownAttributes = computed(() => (selectedTemplate.value?.attributes || []).filter((attr) => isShown(attr, form.value.variants)));

// The chosen brand goes in the name too ("Chargeur Anker 20W").
const { data: brandData } = useQuery({ queryKey: ['brands'], queryFn: () => brandsApi.getAll() });
const brandName = computed(() => (brandData.value?.brands || []).find((b) => b.id === form.value.brandId)?.name || '');
const generatedName = computed(() => suggestedName(selectedTemplate.value, form.value.variants, brandName.value));
const lastGeneratedName = ref(''); // what Quick add last wrote (or would have) in the name
const nameFollows = computed(() => nameContains(form.value.name, generatedName.value));
function applyName() {
  const next = generatedName.value;
  // An existing product keeps its name when its type is unselected.
  // The brand is said once, even when an older name already had it (made with the former "Marque" option).
  if (next || !isEdit.value) form.value.name = dropRepeat(mergeName(form.value.name, lastGeneratedName.value, next), brandName.value);
  lastGeneratedName.value = next;
}
function useGeneratedName() {
  form.value.name = generatedName.value;
  lastGeneratedName.value = generatedName.value;
}
function chooseTemplate(key) {
  const to = templates.value?.find((tpl) => tpl.key === key) || null;
  form.value.variants = switchSpecs(form.value.variants, selectedTemplate.value, to);
  templateKey.value = to?.key || '';
  otherFor.value = '';
  if (to && !form.value.categoryId) form.value.categoryId = visibleCategories.value.find((c) => to.categorySlugs.includes(c.slug))?.id || '';
  applyName();
}
function toggleAttribute(key, value) {
  form.value.variants[key] = form.value.variants[key] === value ? '' : value;
  // "Sans câble" after "Avec câble": the cable type goes too.
  form.value.variants = dropHidden(selectedTemplate.value, form.value.variants);
  if (otherFor.value && !shownAttributes.value.some((a) => a.key === otherFor.value)) otherFor.value = '';
  applyName();
}
// An option that is not in the list: typed once, then offered on the next products.
const otherFor = ref('');
const otherValue = ref('');
const otherInput = ref(null);
function openOther(key) {
  otherFor.value = otherFor.value === key ? '' : key;
  otherValue.value = '';
  if (otherFor.value) nextTick(() => otherInput.value?.[0]?.focus());
}
function addOther(attr) {
  const v = normalizeOption(attr, otherValue.value);
  if (!v) return;
  form.value.variants[attr.key] = v;
  otherFor.value = '';
  applyName();
}
/** Another category: its own type when there is only one. A built-in category without types has no use for the chosen one. */
function onCategoryChange() {
  const list = categoryTemplates.value;
  if (list.some((tpl) => tpl.key === templateKey.value)) return;
  if (list.length) chooseTemplate(list.length === 1 ? list[0].key : '');
  else if (templateKey.value && (!selectedCategory.value || selectedCategory.value.builtIn)) chooseTemplate('');
}

watch(
  product,
  (p) => {
    if (!p) return;
    form.value = {
      name: p.name,
      barcode: p.barcode || '',
      costPrice: Number(p.costPrice),
      retailPrice: Number(p.retailPrice),
      stockQuantity: p.stockQuantity,
      minStockLevel: p.minStockLevel,
      categoryId: p.categoryId || '',
      brandId: p.brandId || null,
      sku: p.sku || '',
      imageUrl: p.imageUrl || '',
      variants: { ...emptyVariants(), ...p.variants },
      warrantyValue: p.warrantyValue || null,
      warrantyUnit: p.warrantyUnit || 'month',
    };
    packEnabled.value = Number(p.packSize) >= 2;
    pack.value = {
      packSize: Number(p.packSize) || 10,
      packCostPrice: Number(p.packCostPrice) || 0,
      packRetailPrice: Number(p.packRetailPrice) || 0,
    };
  },
  { immediate: true },
);

// A product made with the former Quick add "Marque" option (speakers, earphones) and no brand yet: that brand is
// selected when it exists in Brands (none is created); saving then records it as the product's brand.
let legacyBrandFor = '';
watch(
  [product, brandData],
  () => {
    const p = product.value;
    if (!isEdit.value || !p || p.id !== productId.value || !brandData.value || legacyBrandFor === p.id) return;
    legacyBrandFor = p.id;
    const old = p.variants?.marque;
    if (p.brandId || !old) return;
    form.value.brandId = brandData.value.brands.find((b) => brandKey(b.name) === brandKey(old))?.id || null;
  },
  { immediate: true },
);

// Once everything is loaded: an existing product shows the type and options it was saved with (its name is not touched).
let quickAddReady = false;
watch(productId, () => {
  quickAddReady = false;
  templateKey.value = '';
  lastGeneratedName.value = '';
});
watch(
  [templates, categories, product],
  () => {
    if (quickAddReady || !templates.value || !categories.value || (isEdit.value && product.value?.id !== productId.value)) return;
    quickAddReady = true;
    if (!isEdit.value) return onCategoryChange();
    templateKey.value = inferTemplate(templates.value, selectedCategory.value?.slug || '', product.value)?.key || '';
    lastGeneratedName.value = generatedName.value;
  },
  { immediate: true },
);

// ── Pack pricing ──
const packUnitCost = computed(() => {
  if (!packEnabled.value) return null;
  const { packSize, packCostPrice } = pack.value;
  return packSize >= 2 && packCostPrice > 0 ? Math.round((packCostPrice / packSize) * 100) / 100 : null;
});
watch(packUnitCost, (v) => v != null && (form.value.costPrice = v));
const packBoxPrice = computed(() =>
  !packEnabled.value || pack.value.packSize < 2
    ? 0
    : pack.value.packRetailPrice > 0
      ? pack.value.packRetailPrice
      : Math.round(pack.value.packSize * form.value.retailPrice * 100) / 100,
);
const packBoxMargin = computed(() =>
  packBoxPrice.value > 0 && pack.value.packCostPrice > 0 ? Math.round((packBoxPrice.value - pack.value.packCostPrice) * 100) / 100 : 0,
);
const initialTotalPieces = computed(() => initialBoxes.value * pack.value.packSize + initialPieces.value);

// ── Clothing size × colour matrix (new products only) ──
const useMatrix = computed(() => isClothing.value && !isEdit.value);
const selectedSizes = ref([]);
const selectedColors = ref([]);
const customSize = ref('');
const customColor = ref('');
const matrixStock = ref({});
const customSizes = computed(() => selectedSizes.value.filter((s) => !ALL_SIZES.includes(s)));
const sizeOrder = computed(() => [...ALL_SIZES, ...selectedSizes.value.filter((s) => !ALL_SIZES.includes(s))]);
const colorOrder = computed(() => [...COLORS, ...selectedColors.value.filter((c) => !COLORS.includes(c))]);
const toggleIn = (list, v) => {
  const i = list.indexOf(v);
  if (i === -1) list.push(v);
  else list.splice(i, 1);
};
function addCustomSize() {
  const v = customSize.value.trim();
  if (v && !selectedSizes.value.includes(v)) selectedSizes.value.push(v);
  customSize.value = '';
}
function addCustomColor() {
  const v = customColor.value.trim();
  if (v && !selectedColors.value.includes(v)) selectedColors.value.push(v);
  customColor.value = '';
}
const matrixSizes = computed(() => {
  const list = sizeOrder.value.filter((s) => selectedSizes.value.includes(s));
  return list.length ? list : [''];
});
const matrixColors = computed(() => {
  const list = colorOrder.value.filter((c) => selectedColors.value.includes(c));
  return list.length ? list : [''];
});
const hasMatrix = computed(() => useMatrix.value && (selectedSizes.value.length > 0 || selectedColors.value.length > 0));
const matrixCount = computed(() => (hasMatrix.value ? matrixSizes.value.length * matrixColors.value.length : 0));
const cellKey = (color, size) => `${color}|${size}`;

const margin = computed(() => (form.value.retailPrice > 0 ? form.value.retailPrice - form.value.costPrice : 0));
const marginPercent = computed(() => (form.value.retailPrice > 0 ? ((margin.value / form.value.retailPrice) * 100).toFixed(1) : '0.0'));

// Warranty presets; any other length is typed in below.
const WARRANTY_PRESETS = [[3, 'month'], [6, 'month'], [12, 'month'], [24, 'month']];
const warrantyChoices = computed(() => [
  { key: 'none', value: null, unit: form.value.warrantyUnit, label: t('products.warranty.none'), active: !(form.value.warrantyValue > 0) },
  ...WARRANTY_PRESETS.map(([value, unit]) => ({
    key: `${value}-${unit}`,
    value,
    unit,
    label: warrantyLength(value, unit, t, locale.value),
    active: form.value.warrantyValue === value && form.value.warrantyUnit === unit,
  })),
]);
function setWarranty(value, unit) {
  form.value.warrantyValue = value;
  form.value.warrantyUnit = unit;
  delete errors.value.warrantyValue;
}

const saveMutation = useMutation({
  mutationFn: async (values) => {
    const variants = {};
    for (const [k, v] of Object.entries(values.variants)) if (v != null && v !== '') variants[k] = v;
    // The type is recorded with the specs: editing shows it again, and its new options are offered next time.
    if (showQuickAdd.value) {
      if (selectedTemplate.value) variants[TEMPLATE_SPEC] = selectedTemplate.value.key;
      else delete variants[TEMPLATE_SPEC];
      // The brand chosen in Brands replaces the former "Marque" spec, so the product does not show two brands.
      if (values.brandId) delete variants.marque;
    }
    const payload = {
      ...values,
      imageUrl: values.imageUrl || null,
      variants: Object.keys(variants).length > 0 ? variants : isEdit.value ? null : undefined, // null: all specs removed
      packSize: packEnabled.value ? pack.value.packSize : null,
      packCostPrice: packEnabled.value ? pack.value.packCostPrice : null,
      packRetailPrice: packEnabled.value && pack.value.packRetailPrice > 0 ? pack.value.packRetailPrice : null,
      stockQuantity: !isEdit.value && packEnabled.value ? initialTotalPieces.value : values.stockQuantity,
      // Both or neither: no length means no warranty.
      warrantyValue: values.warrantyValue > 0 ? values.warrantyValue : null,
      warrantyUnit: values.warrantyValue > 0 ? values.warrantyUnit : null,
    };
    if (isEdit.value) return productsApi.update(productId.value, payload);
    if (hasMatrix.value) {
      const group = crypto.randomUUID();
      const list = [];
      for (const color of matrixColors.value) {
        for (const size of matrixSizes.value) {
          const qty = Math.max(0, Math.floor(Number(matrixStock.value[cellKey(color, size)]) || 0));
          list.push({
            ...payload,
            barcode: undefined,
            name: [values.name.trim(), color, size].filter(Boolean).join(' – '),
            variants: { ...variants, ...(color ? { color } : {}), ...(size ? { size } : {}), group },
            stockQuantity: qty,
          });
        }
      }
      return productsApi.createMany(list);
    }
    return productsApi.create(payload);
  },
  onSuccess: () => {
    queryClient.invalidateQueries({ queryKey: ['products'] });
    queryClient.invalidateQueries({ queryKey: ['accessory-catalog'] });
    queryClient.invalidateQueries({ queryKey: ['brands'] }); // product counts per brand
    router.push(fromReceive ? '/app/products/receive' : '/app/products');
  },
  onError: (e) => {
    if (e.response?.data?.errors) errors.value = e.response.data.errors;
    const msg = e.response?.data?.message;
    if (msg) toast.value = { show: true, message: msg, type: 'error' };
  },
});

function validate() {
  const e = {};
  if (!form.value.name.trim()) e.name = t('validation.required');
  if (!form.value.categoryId) e.categoryId = t('validation.required');
  if (!hideCost.value && form.value.costPrice < 0) e.costPrice = t('validation.positive');
  if (form.value.retailPrice <= 0) e.retailPrice = t('validation.positive');
  if (!hideCost.value && form.value.retailPrice < form.value.costPrice) e.retailPrice = t('validation.priceTooLow');
  const w = form.value.warrantyValue;
  if (w !== null && w !== '' && (!Number.isInteger(w) || w < 1 || w > WARRANTY_MAX[form.value.warrantyUnit])) e.warrantyValue = t('products.warranty.invalid', { max: WARRANTY_MAX[form.value.warrantyUnit] });
  if (packEnabled.value) {
    if (!Number.isInteger(pack.value.packSize) || pack.value.packSize < 2) e.packSize = t('validation.positive');
    if (!hideCost.value && pack.value.packCostPrice <= 0) e.packCostPrice = t('validation.positive');
  }
  errors.value = e;
  const valid = Object.keys(e).length === 0;
  if (!valid) toast.value = { show: true, message: t('errors.formValidation'), type: 'error' };
  return valid;
}

async function submit() {
  if (!validate()) return;
  saving.value = true;
  try {
    await saveMutation.mutateAsync(form.value);
  } finally {
    saving.value = false;
  }
}

const chip = (active) =>
  ['rounded-lg border px-3 py-1.5 text-sm', active ? 'border-primary-500 bg-primary-50 font-medium text-primary-700' : 'border-gray-200 text-gray-600 hover:border-gray-300'];
</script>

<template>
  <div class="max-w-7xl sm:px-6 lg:px-8">
    <div class="mb-6 flex items-center gap-4">
      <RouterLink to="/app/products" class="rounded-lg p-2 hover:bg-gray-100"><ArrowLeftIcon class="h-5 w-5" /></RouterLink>
      <h1 class="text-2xl font-bold text-gray-900">{{ isEdit ? t('products.edit') : t('products.add') }}</h1>
    </div>

    <div v-if="isLoading" class="card p-8 text-center text-gray-500">{{ t('common.loading') }}</div>

    <form v-else class="grid grid-cols-1 gap-6 lg:grid-cols-2" @submit.prevent="submit">
      <div class="space-y-6">
        <!-- General -->
        <div class="card space-y-4 p-6">
          <h2 class="border-b pb-2 text-lg font-semibold text-gray-900">{{ t('products.basicInfo') }}</h2>
          <div class="space-y-4">
            <div>
              <label class="label">{{ t('products.name') }} *</label>
              <input v-model="form.name" type="text" :class="['input', { 'input-error': errors.name }]" />
              <p v-if="errors.name" class="mt-1 text-sm text-danger-600">{{ errors.name }}</p>
            </div>
            <div>
              <label class="label">{{ t('products.category') }} *</label>
              <select v-model="form.categoryId" :class="['input', { 'input-error': errors.categoryId }]" @change="onCategoryChange">
                <option value="">{{ t('products.noCategory') }}</option>
                <option v-for="c in visibleCategories" :key="c.id" :value="c.id">{{ c.name }}</option>
              </select>
              <p v-if="errors.categoryId" class="mt-1 text-sm text-danger-600">{{ errors.categoryId }}</p>
              <div v-if="canManageCategories" class="mt-1">
                <div v-if="newCategory !== null" class="flex items-center gap-2">
                  <input v-model="newCategory" type="text" maxlength="80" class="input py-1.5 text-sm" :placeholder="t('categoryAdmin.namePlaceholder')" :aria-label="t('categoryAdmin.name')" @keydown.enter.prevent="createCategory" />
                  <button type="button" class="btn-primary btn-sm" :disabled="creatingCategory" @click="createCategory">{{ t('common.add') }}</button>
                  <button type="button" class="btn-secondary btn-sm" @click="newCategory = null">{{ t('common.cancel') }}</button>
                </div>
                <button v-else type="button" class="text-sm font-medium text-primary-600 hover:underline" @click="newCategory = ''">+ {{ t('categoryAdmin.quickAdd') }}</button>
                <p v-if="categoryError" class="mt-1 text-sm text-danger-600">{{ categoryError }}</p>
              </div>
            </div>
            <!-- With Quick add shown, the brand is chosen there (one brand field per page). -->
            <div v-if="!showQuickAdd">
              <label class="label">{{ t('brands.field') }}</label>
              <BrandSelect v-model="form.brandId" />
            </div>
            <ProductImageInput v-model="form.imageUrl" :name="form.name" />
            <p v-if="hasMatrix" class="text-sm text-gray-500">{{ t('products.variantBarcodeHint') }}</p>
            <div v-else>
              <label class="label">{{ t('products.barcode') }}</label>
              <div class="flex gap-2">
                <input v-model="form.barcode" type="text" class="input font-mono" dir="ltr" @keydown.enter.prevent @change="checkBarcode" />
                <ScanButton :title="t('scan.button')" @scan="onBarcodeScan" />
              </div>
              <p v-if="barcodeOwner" class="mt-1 rounded-lg bg-warning-50 p-2 text-sm text-warning-900" role="alert">
                {{ t('scan.barcodeTaken', { name: barcodeOwner.name }) }}
                <RouterLink :to="`/app/products/${barcodeOwner.id}/edit`" class="font-medium underline">{{ t('scan.openExisting') }}</RouterLink>
              </p>
              <p class="mt-1 text-xs text-gray-500">{{ t('products.barcodeAutoHint') }}</p>
            </div>
          </div>
        </div>

        <!-- Pricing -->
        <div class="card space-y-4 p-6">
          <h2 class="border-b pb-2 text-lg font-semibold text-gray-900">{{ t('products.pricing') }}</h2>
          <div class="space-y-4">
            <div :class="['grid gap-4', hideCost ? 'grid-cols-1' : 'grid-cols-2']">
              <div v-if="!hideCost">
                <label class="label">{{ t('products.costPrice') }} *</label>
                <input
                  v-model.number="form.costPrice"
                  type="number"
                  step="0.01"
                  min="0"
                  :readonly="packEnabled"
                  :class="['input', { 'input-error': errors.costPrice, 'cursor-not-allowed bg-gray-100': packEnabled }]"
                />
                <p v-if="packEnabled" class="mt-1 text-xs text-gray-500">{{ t('products.packUnitCostHint') }}</p>
                <p v-if="errors.costPrice" class="mt-1 text-sm text-danger-600">{{ errors.costPrice }}</p>
              </div>
              <div>
                <label class="label">{{ t('products.retailPrice') }} *</label>
                <input v-model.number="form.retailPrice" type="number" step="0.01" min="0" :class="['input', { 'input-error': errors.retailPrice }]" />
                <p v-if="errors.retailPrice" class="mt-1 text-sm text-danger-600">{{ errors.retailPrice }}</p>
              </div>
            </div>
            <div v-if="!hideCost">
              <label class="label">{{ t('products.margin') }}</label>
              <div class="input flex items-center justify-between bg-gray-50">
                <span class="font-medium text-success-600">{{ formatCurrency(margin) }}</span>
                <span class="text-sm text-gray-500">({{ marginPercent }}%)</span>
              </div>
            </div>
          </div>
        </div>

        <!-- Pack sale -->
        <div class="card space-y-4 p-6">
          <h2 class="border-b pb-2 text-lg font-semibold text-gray-900">{{ t('products.packSale') }}</h2>
          <label class="flex cursor-pointer items-center gap-3">
            <input v-model="packEnabled" type="checkbox" class="h-4 w-4 rounded border-gray-300" />
            <span class="text-sm text-gray-700">{{ t('products.packEnable') }}</span>
          </label>
          <div v-if="packEnabled" class="space-y-4">
            <div class="grid grid-cols-2 gap-4">
              <div>
                <label class="label">{{ t('products.packSize') }} *</label>
                <input v-model.number="pack.packSize" type="number" min="2" step="1" :class="['input', { 'input-error': errors.packSize }]" />
                <p v-if="errors.packSize" class="mt-1 text-sm text-danger-600">{{ errors.packSize }}</p>
              </div>
              <div v-if="!hideCost">
                <label class="label">{{ t('products.packCostPrice') }} *</label>
                <input v-model.number="pack.packCostPrice" type="number" min="0" step="0.01" :class="['input', { 'input-error': errors.packCostPrice }]" />
                <p v-if="errors.packCostPrice" class="mt-1 text-sm text-danger-600">{{ errors.packCostPrice }}</p>
              </div>
            </div>
            <div v-if="!hideCost && packUnitCost != null" class="input bg-gray-50 text-sm text-gray-700">
              {{ t('products.packUnitCost') }} :
              <span class="font-medium text-success-600">{{ formatCurrency(packUnitCost) }} {{ t('products.perPiece') }}</span>
            </div>
            <div>
              <label class="label">{{ t('products.packRetailPrice') }}</label>
              <input
                v-model.number="pack.packRetailPrice"
                type="number"
                min="0"
                step="0.01"
                class="input"
                :placeholder="packBoxPrice > 0 ? `${packBoxPrice}` : ''"
              />
              <p class="mt-1 text-xs text-gray-500">{{ t('products.packRetailHint') }}</p>
            </div>
            <div v-if="packBoxMargin !== 0" class="input flex items-center justify-between bg-gray-50 text-sm">
              <span class="text-gray-500">{{ t('products.packBoxMargin') }} ({{ formatCurrency(packBoxPrice) }})</span>
              <span :class="['font-medium', packBoxMargin >= 0 ? 'text-success-600' : 'text-danger-600']">{{ formatCurrency(packBoxMargin) }}</span>
            </div>
          </div>
        </div>

        <!-- Stock -->
        <div class="card space-y-4 p-6">
          <h2 class="border-b pb-2 text-lg font-semibold text-gray-900">{{ t('products.inventory') }}</h2>
          <div v-if="!isEdit && packEnabled && !hasMatrix" class="space-y-2">
            <div class="grid grid-cols-2 gap-4">
              <div>
                <label class="label">{{ t('products.initialBoxes') }}</label>
                <input v-model.number="initialBoxes" type="number" min="0" step="1" class="input" />
              </div>
              <div>
                <label class="label">{{ t('products.initialPieces') }}</label>
                <input v-model.number="initialPieces" type="number" min="0" step="1" class="input" />
              </div>
            </div>
            <p class="text-sm text-gray-500">= <span class="font-medium text-gray-900">{{ initialTotalPieces }}</span> {{ t('products.totalPieces') }}</p>
          </div>
          <div class="grid grid-cols-2 gap-4">
            <p v-if="hasMatrix" class="self-center text-sm text-gray-500">{{ t('products.variantStockHint') }}</p>
            <div v-else-if="isEdit || !packEnabled">
              <label class="label">{{ t('products.stockQuantity') }}</label>
              <input
                v-model.number="form.stockQuantity"
                type="number"
                min="0"
                :readonly="isEdit"
                :title="isEdit ? t('products.stockReadonlyHint') : ''"
                :class="['input', { 'cursor-not-allowed bg-gray-100': isEdit }]"
              />
              <p v-if="isEdit" class="mt-1 text-xs text-gray-500">{{ t('products.stockReadonlyHint') }}</p>
            </div>
            <div>
              <label class="label">{{ t('products.minStockLevel') }}</label>
              <input v-model.number="form.minStockLevel" type="number" min="0" class="input" />
            </div>
          </div>
        </div>

        <!-- Warranty (Garantie): printed on the receipt under the item, with its end date -->
        <section class="card space-y-4 p-6" :aria-label="t('products.warranty.title')" data-testid="product-warranty">
          <div class="border-b pb-2">
            <h2 class="text-lg font-semibold text-gray-900">{{ t('products.warranty.title') }}</h2>
            <p class="mt-0.5 text-xs text-gray-500">{{ t('products.warranty.hint') }}</p>
          </div>
          <div class="flex flex-wrap gap-2" role="group" :aria-label="t('products.warranty.title')">
            <button
              v-for="c in warrantyChoices"
              :key="c.key"
              type="button"
              :class="[chip(c.active), 'min-h-[2.5rem]']"
              :aria-pressed="c.active"
              :data-testid="`warranty-${c.key}`"
              @click="setWarranty(c.value, c.unit)"
            >
              {{ c.label }}
            </button>
          </div>
          <div class="grid grid-cols-2 gap-4">
            <div>
              <label class="label" for="warranty-value">{{ t('products.warranty.length') }}</label>
              <input
                id="warranty-value"
                v-model.number="form.warrantyValue"
                type="number"
                min="1"
                step="1"
                inputmode="numeric"
                :placeholder="t('products.warranty.none')"
                :class="['input', { 'input-error': errors.warrantyValue }]"
              />
              <p v-if="errors.warrantyValue" class="mt-1 text-sm text-danger-600">{{ errors.warrantyValue }}</p>
            </div>
            <div>
              <label class="label" for="warranty-unit">{{ t('products.warranty.unit') }}</label>
              <select id="warranty-unit" v-model="form.warrantyUnit" class="input">
                <option v-for="u in WARRANTY_UNITS" :key="u" :value="u">{{ t(`products.warranty.units.${u}`) }}</option>
              </select>
            </div>
          </div>
          <p v-if="form.warrantyValue > 0" class="text-sm text-gray-600" data-testid="warranty-preview">
            {{ t('products.warranty.preview', { text: warrantyLength(form.warrantyValue, form.warrantyUnit, t, locale) }) }}
          </p>
        </section>
      </div>

      <div v-if="showVariants || showQuickAdd" :class="['space-y-6', showQuickAdd && 'max-lg:order-first']">
        <!-- Quick add -->
        <section v-if="showQuickAdd" class="card space-y-4 p-4 sm:p-6" :aria-label="t('products.quickAdd')">
          <div class="border-b pb-2">
            <h2 class="text-lg font-semibold text-gray-900">{{ t('products.quickAdd') }}</h2>
            <p class="mt-0.5 text-xs text-gray-500">{{ t('products.quickAddHint') }}</p>
          </div>
          <div v-if="templateChoices.length > 1" role="group" :aria-label="t('products.quickAddTemplate')">
            <p class="label">{{ t('products.quickAddTemplate') }}</p>
            <div class="flex flex-wrap gap-2">
              <button v-for="tpl in templateChoices" :key="tpl.key" type="button" :class="[chip(templateKey === tpl.key), 'min-h-[2.5rem] font-medium']" :aria-pressed="templateKey === tpl.key" @click="chooseTemplate(templateKey === tpl.key ? '' : tpl.key)">
                {{ tpl.label }}
              </button>
            </div>
          </div>
          <div data-testid="quick-add-brand">
            <p class="label">{{ t('brands.field') }}</p>
            <!-- Picking a brand updates the name like an option does (never just from opening a product). -->
            <BrandSelect v-model="form.brandId" class="max-w-sm" @update:model-value="nextTick(applyName)" />
          </div>
          <template v-if="selectedTemplate">
            <div v-for="attr in shownAttributes" :key="attr.key" role="group" :aria-label="specLabel(attr.key, t, attr.label)">
              <p class="label">{{ specLabel(attr.key, t, attr.label) }}</p>
              <div class="flex flex-wrap gap-2">
                <button
                  v-for="opt in optionsOf(attr, form.variants)"
                  :key="opt"
                  type="button"
                  :class="[chip(form.variants[attr.key] === opt), 'min-h-[2.5rem]']"
                  :aria-pressed="form.variants[attr.key] === opt"
                  @click="toggleAttribute(attr.key, opt)"
                >
                  <bdi>{{ specValue(attr.key, opt, t) }}</bdi>
                </button>
                <button v-if="!attr.noOther" type="button" class="min-h-[2.5rem] rounded-lg border border-dashed border-gray-300 px-3 py-1.5 text-sm text-gray-600 hover:border-gray-400" :aria-expanded="otherFor === attr.key" @click="openOther(attr.key)">
                  + {{ t('products.quickAddOther') }}
                </button>
              </div>
              <div v-if="otherFor === attr.key" class="mt-2 flex max-w-sm gap-2">
                <input
                  ref="otherInput"
                  v-model="otherValue"
                  type="text"
                  class="input"
                  :maxlength="MAX_OPTION_LENGTH"
                  :placeholder="t('products.quickAddOtherValue')"
                  :aria-label="`${specLabel(attr.key, t, attr.label)} — ${t('products.quickAddOther')}`"
                  @keydown.enter.prevent="addOther(attr)"
                  @keydown.esc.prevent="otherFor = ''"
                />
                <button type="button" class="btn-primary shrink-0" :disabled="!otherValue.trim()" @click="addOther(attr)">{{ t('common.add') }}</button>
              </div>
            </div>
            <!-- What goes in the name: applied already, or offered when the user wrote their own. -->
            <div :class="['flex flex-wrap items-center justify-between gap-2 rounded-lg border p-3 text-sm', nameFollows ? 'border-success-200 bg-success-50' : 'border-gray-200 bg-gray-50']" aria-live="polite">
              <div class="min-w-0">
                <p class="text-xs text-gray-500">{{ nameFollows ? t('products.quickAddName') : t('products.quickAddSuggested') }}</p>
                <p class="break-words font-medium text-gray-900"><bdi>{{ nameFollows ? form.name : generatedName }}</bdi></p>
              </div>
              <button v-if="!nameFollows" type="button" class="btn-secondary btn-sm shrink-0" @click="useGeneratedName">{{ t('products.quickAddUseName') }}</button>
            </div>
          </template>
        </section>

        <!-- Variants (non-phone activities) -->
        <div v-if="showVariants" class="card space-y-4 p-6">
          <h2 class="border-b pb-2 text-lg font-semibold text-gray-900">{{ t('products.variants') }}</h2>
          <div class="grid grid-cols-2 gap-4">
            <!-- Free-text brand spec: hidden next to Quick add (its Brand dropdown is the one), unless already filled. -->
            <div v-if="!showQuickAdd || form.variants.brand">
              <label class="label">{{ t('products.brand') }}</label>
              <input v-model="form.variants.brand" type="text" class="input" />
            </div>
            <div v-if="isClothing && !useMatrix">
              <label class="label">{{ t('products.size') }}</label>
              <input v-model="form.variants.size" type="text" class="input" list="clothing-sizes" />
              <datalist id="clothing-sizes"><option v-for="s in ALL_SIZES" :key="s" :value="s" /></datalist>
            </div>
            <div v-if="!isClothing">
              <label class="label">{{ t('products.model') }}</label>
              <input v-model="form.variants.model" type="text" class="input" />
            </div>
            <div v-if="!isClothing">
              <label class="label">{{ t('products.storage') }}</label>
              <select v-model="form.variants.storage" class="input">
                <option value="">-</option>
                <option v-for="s in STORAGE_OPTIONS" :key="s" :value="s">{{ s.replace('GB', ' GB').replace('TB', ' TB') }}</option>
              </select>
            </div>
            <div v-if="!useMatrix">
              <label class="label">{{ t('products.color') }}</label>
              <input v-model="form.variants.color" type="text" class="input" list="clothing-colors" />
              <datalist v-if="isClothing" id="clothing-colors"><option v-for="c in COLORS" :key="c" :value="c" /></datalist>
            </div>
            <div v-if="!isClothing" class="col-span-2">
              <label class="label">{{ t('products.condition') }}</label>
              <select v-model="form.variants.condition" class="input">
                <option value="">-</option>
                <option value="new">{{ t('products.conditions.new') }}</option>
                <option value="like_new">{{ t('products.conditions.likeNew') }}</option>
                <option value="excellent">{{ t('products.conditions.excellent') }}</option>
                <option value="good">{{ t('products.conditions.good') }}</option>
                <option value="fair">{{ t('products.conditions.fair') }}</option>
              </select>
            </div>
          </div>

          <template v-if="useMatrix">
            <div>
              <label class="label">{{ t('products.sizes') }}</label>
              <div class="space-y-3">
                <div v-for="g in [...SIZE_GROUPS, ...(customSizes.length ? [{ key: 'custom', sizes: customSizes }] : [])]" :key="g.key">
                  <p class="mb-1.5 text-xs text-gray-500">{{ t(`products.sizeGroups.${g.key}`) }}</p>
                  <div class="flex flex-wrap gap-2">
                    <button v-for="s in g.sizes" :key="s" type="button" :class="chip(selectedSizes.includes(s))" @click="toggleIn(selectedSizes, s)">{{ sizeLabel(s) }}</button>
                  </div>
                </div>
              </div>
              <div class="mt-2 flex gap-2">
                <input v-model="customSize" type="text" class="input" :placeholder="t('products.otherSize')" @keydown.enter.prevent="addCustomSize" />
                <button type="button" class="btn-secondary" @click="addCustomSize">+</button>
              </div>
            </div>
            <div>
              <label class="label">{{ t('products.colors') }}</label>
              <div class="flex flex-wrap gap-2">
                <button v-for="c in colorOrder" :key="c" type="button" :class="chip(selectedColors.includes(c))" @click="toggleIn(selectedColors, c)">{{ colorLabel(c) }}</button>
              </div>
              <div class="mt-2 flex gap-2">
                <input v-model="customColor" type="text" class="input" :placeholder="t('products.otherColor')" @keydown.enter.prevent="addCustomColor" />
                <button type="button" class="btn-secondary" @click="addCustomColor">+</button>
              </div>
            </div>
            <div v-if="hasMatrix">
              <label class="label">{{ t('products.variantStock') }}</label>
              <div class="overflow-x-auto rounded-lg border border-gray-200">
                <table class="min-w-full text-sm">
                  <thead class="bg-gray-50">
                    <tr>
                      <th class="px-3 py-2" />
                      <th v-for="s in matrixSizes" :key="s" class="px-3 py-2 text-center font-medium text-gray-600">{{ sizeLabel(s) || '—' }}</th>
                    </tr>
                  </thead>
                  <tbody>
                    <tr v-for="c in matrixColors" :key="c" class="border-t border-gray-100">
                      <td class="whitespace-nowrap px-3 py-2 font-medium text-gray-700">{{ colorLabel(c) || '—' }}</td>
                      <td v-for="s in matrixSizes" :key="s" class="px-2 py-1.5">
                        <input v-model.number="matrixStock[cellKey(c, s)]" type="number" min="0" step="1" placeholder="0" class="input w-20 text-center" />
                      </td>
                    </tr>
                  </tbody>
                </table>
              </div>
              <p class="mt-2 text-sm text-gray-500">{{ t('products.variantCount', { count: matrixCount }) }}</p>
            </div>
          </template>
        </div>
      </div>

      <div class="flex items-center justify-end gap-4 pt-4 lg:col-span-2">
        <RouterLink to="/app/products" class="btn-secondary">{{ t('common.cancel') }}</RouterLink>
        <button type="submit" class="btn-primary" :disabled="saving">
          {{ saving ? (isEdit ? t('common.updating') : t('common.creating')) : isEdit ? t('common.update') : t('common.create') }}
        </button>
      </div>
    </form>

    <Toast :show="toast.show" :message="toast.message" :type="toast.type" @close="toast.show = false" />
  </div>
</template>
