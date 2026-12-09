<script setup>
import { computed } from 'vue';
import { useI18n } from 'vue-i18n';
import { InformationCircleIcon, MinusIcon, PlusIcon } from '@heroicons/vue/24/outline';
import ProductImage from '@/components/products/ProductImage.vue';
import { formatCurrency } from '@/utils/format';
import { productSpecs } from '@/utils/productSpecs';

/**
 * A product of the till's catalogue. A tap on the card adds it, in both modes.
 *  - quick: compact (name, price, stock), with a "−" beside the products already in the cart;
 *  - detailed: photo, reference, specs, box price, and a button that opens the full details.
 */
const props = defineProps({
  product: { type: Object, required: true },
  detailed: { type: Boolean, default: true },
  inCart: { type: Number, default: 0 }, // pieces in the cart, boxes included
  singles: { type: Number, default: 0 }, // pieces on the line sold by the piece (what "−" lowers)
  disabled: { type: Boolean, default: false },
});
const emit = defineEmits(['select', 'decrease', 'details']);
const { t } = useI18n();

const stock = computed(() => Number(props.product.stockQuantity));
const out = computed(() => stock.value <= 0);
const low = computed(() => !out.value && stock.value <= (props.product.minStockLevel ?? 5));
const stockClass = computed(() => (out.value ? 'text-red-600' : low.value ? 'text-amber-600' : 'text-emerald-600'));
const stockText = computed(() => (out.value ? t('pos.outOfStock') : low.value ? t('pos.lowStockShort', { n: stock.value }) : t('pos.inStockShort', { n: stock.value })));
const specs = computed(() => (props.detailed ? productSpecs(props.product.variants, t) : []));
const packSize = computed(() => Number(props.product.packSize) || 0);
const packPrice = computed(() => Number(props.product.packRetailPrice) || packSize.value * Number(props.product.retailPrice));
const frame = computed(() => [
  'relative overflow-hidden rounded-xl border bg-white shadow-sm transition-all',
  props.inCart ? 'border-gray-900 ring-1 ring-gray-900' : 'border-gray-200',
  !props.disabled && 'hover:border-gray-900 hover:shadow-md',
]);
const focusRing = 'focus:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-black';
</script>

<template>
  <!-- Quick -->
  <div v-if="!detailed" :class="[...frame, 'flex min-h-[5.25rem]']" data-testid="pos-product-quick">
    <button
      type="button"
      :disabled="disabled"
      :aria-label="`${product.name} — ${formatCurrency(product.retailPrice)}`"
      :title="product.name"
      :class="['flex min-w-0 flex-1 flex-col p-2.5 text-start active:bg-gray-50', focusRing, disabled && 'cursor-not-allowed opacity-60']"
      @click="emit('select')"
    >
      <span class="line-clamp-2 break-words text-sm font-medium leading-5 text-gray-900">{{ product.name }}</span>
      <span class="mt-auto flex flex-wrap items-baseline justify-between gap-x-2 pt-1">
        <span class="whitespace-nowrap text-sm font-bold text-gray-900">{{ formatCurrency(product.retailPrice) }}</span>
        <span :class="['flex items-center gap-1 text-[11px] font-medium', stockClass]" :title="stockText"><span class="h-1.5 w-1.5 rounded-full bg-current" />{{ out ? t('pos.outOfStock') : stock }}</span>
      </span>
    </button>
    <button
      v-if="singles > 0"
      type="button"
      :class="['flex w-11 shrink-0 flex-col items-center justify-center gap-1 border-s border-gray-200 bg-gray-50 text-gray-800 hover:bg-gray-100', focusRing]"
      :aria-label="t('pos.scanSheet.less', { name: product.name })"
      :title="t('pos.scanSheet.less', { name: product.name })"
      @click="emit('decrease')"
    >
      <span class="text-sm font-bold tabular-nums"><bdi dir="ltr">×{{ inCart }}</bdi></span>
      <MinusIcon class="h-4 w-4" />
    </button>
    <span v-else-if="inCart" class="flex w-11 shrink-0 items-center justify-center border-s border-gray-200 bg-gray-50 text-sm font-bold tabular-nums"><bdi dir="ltr">×{{ inCart }}</bdi></span>
  </div>

  <!-- Detailed -->
  <div v-else :class="[...frame, 'group flex flex-col']" data-testid="pos-product-detailed">
    <button
      type="button"
      :disabled="disabled"
      :aria-label="`${product.name} — ${formatCurrency(product.retailPrice)}`"
      :title="product.name"
      :class="['flex flex-1 flex-col text-start', focusRing, disabled ? 'cursor-not-allowed' : 'active:scale-[0.98]']"
      @click="emit('select')"
    >
      <span class="relative block aspect-square w-full overflow-hidden border-b border-gray-100 bg-white">
        <span :class="['block h-full w-full', out && 'opacity-50 grayscale']"><ProductImage :src="product.imageUrl" :name="product.name" /></span>
        <span v-if="out" class="absolute inset-0 m-auto h-fit w-fit rounded-md bg-gray-900/85 px-2.5 py-1 text-xs font-semibold text-white">{{ t('pos.outOfStockLong') }}</span>
        <span v-if="inCart" class="absolute start-2 top-2 flex h-7 min-w-7 items-center justify-center rounded-full bg-black px-2 text-xs font-bold text-white shadow-md"><bdi dir="ltr">×{{ inCart }}</bdi></span>
        <span v-if="!out" class="absolute bottom-2 end-2 flex h-8 w-8 items-center justify-center rounded-full bg-white/95 text-gray-800 shadow-md ring-1 ring-black/5 transition-colors group-hover:bg-black group-hover:text-white"><PlusIcon class="h-4 w-4" /></span>
      </span>
      <span class="flex w-full flex-1 flex-col p-3">
        <span class="line-clamp-2 min-h-[2.5rem] break-words text-sm font-semibold leading-5 text-gray-900">{{ product.name }}</span>
        <span v-if="product.category?.name" class="mt-0.5 truncate text-[11px] leading-4 text-gray-500">{{ product.category.name }}</span>
        <span class="truncate font-mono text-[11px] leading-4 text-gray-400"><bdi>{{ product.sku }}</bdi></span>
        <span v-if="specs.length" class="mt-1.5 flex flex-wrap gap-1">
          <span v-for="s in specs.slice(0, 3)" :key="s.key" class="max-w-full truncate rounded bg-gray-100 px-1.5 py-0.5 text-[11px] leading-4 text-gray-700" :title="`${s.label}: ${s.value}`"><bdi>{{ s.value }}</bdi></span>
          <span v-if="specs.length > 3" class="rounded bg-gray-100 px-1.5 py-0.5 text-[11px] leading-4 text-gray-500">+{{ specs.length - 3 }}</span>
        </span>
        <span class="mt-auto truncate whitespace-nowrap pt-2 text-base font-bold leading-tight text-gray-900">{{ formatCurrency(product.retailPrice) }}</span>
        <span v-if="packSize > 1" class="truncate text-[11px] leading-4 text-gray-500">{{ t('pos.boxOf', { n: packSize }) }} · {{ formatCurrency(packPrice) }}</span>
        <span :class="['mt-1 flex items-center gap-1 truncate text-[11px] font-medium leading-4', stockClass]"><span class="h-1.5 w-1.5 shrink-0 rounded-full bg-current" />{{ stockText }}</span>
      </span>
    </button>
    <button
      type="button"
      :class="['absolute end-1.5 top-1.5 flex h-9 w-9 items-center justify-center rounded-full bg-white/95 text-gray-600 shadow-sm ring-1 ring-black/5 hover:text-gray-900', focusRing]"
      :aria-label="t('pos.seeDetails', { name: product.name })"
      :title="t('pos.seeDetails', { name: product.name })"
      @click="emit('details')"
    >
      <InformationCircleIcon class="h-5 w-5" />
    </button>
  </div>
</template>
