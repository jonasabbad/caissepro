<script setup>
import { computed } from 'vue';
import { useI18n } from 'vue-i18n';
import { InformationCircleIcon, WrenchScrewdriverIcon } from '@heroicons/vue/24/outline';
import { formatImei } from '@/api/soldUnits';
import { formatCurrency } from '@/utils/format';

/**
 * A device in stock at the till (one card = one phone). A tap sells it (or handles its reservation), in both modes.
 *  - quick: model, storage, end of the IMEI, price;
 *  - detailed: full IMEI, reference, specs, reservation, and a button that opens the full details.
 */
const props = defineProps({
  unit: { type: Object, required: true },
  detailed: { type: Boolean, default: true },
  repairs: { type: Number, default: 0 },
  inCart: { type: Boolean, default: false },
});
const emit = defineEmits(['select', 'details']);
const { t } = useI18n();

const name = computed(() => `${props.unit.brand} ${props.unit.model}`);
const code = computed(() => props.unit.imei || props.unit.serialNumber || '');
const shortCode = computed(() => (code.value.length > 6 ? `…${code.value.slice(-6)}` : code.value));
const reserved = computed(() => !!props.unit.reservedAt);
const condition = computed(() => (props.unit.condition ? t(`soldUnits.conditions.${props.unit.condition}`) : ''));
const tags = computed(() => [props.unit.storage, props.unit.ram && `${props.unit.ram} RAM`, props.unit.color, props.unit.batteryHealth && `🔋 ${props.unit.batteryHealth}%`].filter(Boolean));
const frame = computed(() => [
  'relative flex overflow-hidden rounded-lg border transition-all',
  reserved.value ? 'bg-purple-50 hover:bg-purple-100 border-purple-200 hover:border-purple-400' : 'bg-blue-50 hover:bg-blue-100 border-blue-200 hover:border-blue-500',
  props.inCart && '!border-gray-900 ring-1 ring-gray-900',
]);
const focusRing = 'focus:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-black';
</script>

<template>
  <div :class="frame" :data-testid="detailed ? 'pos-unit-detailed' : 'pos-unit-quick'">
    <!-- Quick -->
    <button v-if="!detailed" type="button" :class="['flex min-h-[5.25rem] w-full min-w-0 flex-col p-2.5 text-start', focusRing]" :title="`${name} · ${code}`" @click="emit('select')">
      <span class="line-clamp-2 break-words text-sm font-medium leading-5 text-gray-900">{{ name }} <span v-if="unit.storage" class="whitespace-nowrap text-gray-600">{{ unit.storage }}</span></span>
      <span class="mt-auto flex flex-wrap items-baseline justify-between gap-x-2 pt-1">
        <span class="whitespace-nowrap text-sm font-bold text-gray-900">{{ formatCurrency(unit.salePrice) }}</span>
        <span class="font-mono text-[11px] text-gray-500" dir="ltr">{{ shortCode }}</span>
      </span>
      <span v-if="reserved" class="mt-1 truncate text-[11px] font-semibold text-purple-700">{{ t('reservation.title') }} · {{ unit.reservedByCustomer?.firstName }}</span>
    </button>

    <!-- Detailed -->
    <template v-else>
      <button type="button" :class="['flex w-full min-w-0 flex-col p-3 text-start', focusRing]" @click="emit('select')">
        <span class="line-clamp-2 break-words pe-9 text-sm font-medium text-gray-900">{{ name }}</span>
        <span v-if="reserved || repairs" class="mt-1 flex flex-wrap gap-1">
          <span v-if="reserved" class="rounded-full bg-purple-500 px-2 py-0.5 text-xs font-medium text-white">{{ t('reservation.title') }}</span>
          <span v-if="repairs" class="flex items-center gap-1 rounded-full bg-amber-500 px-2 py-0.5 text-xs font-medium text-white" :title="t('repairs.repairHistory')"><WrenchScrewdriverIcon class="h-3 w-3" /> {{ repairs }}</span>
        </span>
        <span class="mt-1 truncate font-mono text-xs text-gray-500"><bdi dir="ltr">{{ unit.imei ? formatImei(unit.imei) : unit.serialNumber }}</bdi></span>
        <span v-if="unit.ref" class="truncate font-mono text-[11px] text-gray-400"><bdi dir="ltr">{{ unit.ref }}</bdi></span>
        <span class="mt-2 flex flex-wrap items-center gap-1">
          <span v-for="tag in tags" :key="tag" class="rounded bg-gray-200 px-1.5 py-0.5 text-xs text-gray-600"><bdi>{{ tag }}</bdi></span>
          <span v-if="condition" :class="['rounded px-1.5 py-0.5 text-xs', reserved ? 'bg-purple-100 text-purple-700' : 'bg-blue-100 text-blue-700']">{{ condition }}</span>
        </span>
        <span class="mt-auto pt-2 font-bold text-black">{{ formatCurrency(unit.salePrice) }}</span>
        <span v-if="reserved" class="mt-2 block border-t border-purple-200 pt-2 text-xs text-purple-700">
          <span class="block">{{ t('reservation.reservedBy') }}: {{ unit.reservedByCustomer?.firstName }} {{ unit.reservedByCustomer?.lastName }}</span>
          <span v-if="unit.reservationDeposit" class="block">{{ t('reservation.deposit') }}: {{ formatCurrency(Number(unit.reservationDeposit)) }}</span>
        </span>
      </button>
      <button
        type="button"
        :class="['absolute end-1 top-1 flex h-9 w-9 items-center justify-center rounded-full text-gray-500 hover:bg-white hover:text-gray-900', focusRing]"
        :aria-label="t('pos.seeDetails', { name })"
        :title="t('pos.seeDetails', { name })"
        @click="emit('details')"
      >
        <InformationCircleIcon class="h-5 w-5" />
      </button>
    </template>
  </div>
</template>
